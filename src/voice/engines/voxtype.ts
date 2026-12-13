import { join } from "node:path";
import { InternalError } from "@decaf-ts/db-decorators";
import type {
  EngineAvailability,
  EngineContext,
  RecordingSession,
  Transcript,
  VoiceEngine,
} from "../engine-types";

/**
 * Engine wrapper for the [voxtype](https://github.com/peteonrails/voxtype)
 * push-to-talk daemon (Linux and macOS): drives `voxtype record start/stop`
 * in file-output mode and reads the transcript the daemon writes.
 * Implements the shared {@link VoiceEngine} contract from
 * {@link module:for-os.voice.engine-types}.
 * @module for-os.voice.engines.voxtype
 */

type VoxtypeStatus = {
  state: string;
  recording: boolean;
  transcribing: boolean;
};

type VoxtypeSession = RecordingSession & {
  directory: string;
  transcriptFile: string;
  empty: boolean;
};

const voxtypePlatforms: readonly NodeJS.Platform[] = ["linux", "darwin"];
const statusArgs = ["status", "--format", "json", "--extended"] as const;
const installHint =
  "Install voxtype from https://github.com/peteonrails/voxtype (AUR voxtype-bin, the .deb/.rpm release packages, or `brew install --cask voxtype`), then run `voxtype setup systemd` and start the daemon.";

/**
 * Parses the JSON object printed by a voxtype command, tolerating a banner
 * line before the payload by trying the whole output first and then the
 * lines in reverse order.
 * @param {string} stdout captured command stdout
 * @param {string} label command label used in the error message
 * @return {Record<string, unknown>} the parsed JSON object
 * @throws {InternalError} when no candidate parses to a JSON object
 */
function parseJson(stdout: string, label: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Try the next candidate; daemons sometimes print a banner before JSON.
    }
  }
  throw new InternalError(`voxtype ${label} did not return JSON: ${trimmed || "<empty output>"}`);
}

/**
 * Normalizes `voxtype status --format json --extended` output into the
 * daemon's recording/transcribing flags, accepting the several state field
 * names voxtype versions use (`class`, `state`, `status`).
 * @param {string} stdout captured status stdout
 * @return {VoxtypeStatus} the normalized daemon state
 * @throws {InternalError} when the output is not a JSON object
 */
function parseStatus(stdout: string): VoxtypeStatus {
  const value = parseJson(stdout, "status");
  const state = String(value.class ?? value.state ?? value.status ?? "").toLowerCase();
  const recording = value.recording === true || state === "recording";
  const transcribing =
    value.transcribing === true || state === "transcribing" || state === "processing";
  return { state, recording, transcribing };
}

/**
 * Engine for the [voxtype](https://github.com/peteonrails/voxtype)
 * push-to-talk daemon (Linux and macOS). The engine drives the daemon's
 * programmatic CLI: `voxtype record start --file=<tmp>` begins capture in
 * file-output mode — the daemon writes the transcript to that file instead
 * of typing it, so this CLI remains the only paste path — and
 * `voxtype record stop --wait --json --wait-file <tmp>` ends it.
 *
 * Runtime expectations (verified by probe()/prepare()):
 * - the `voxtype` binary must be on PATH;
 * - the daemon must be running (`voxtype setup systemd` plus
 *   `systemctl --user enable --now voxtype`); recording/transcribing
 *   state and idle transitions are polled through
 *   `voxtype status --format json --extended`.
 *
 * stop() exit-code contract for `voxtype record stop --wait`:
 * - `0` — transcription finished and the transcript was written to the
 *   session file;
 * - `3` — empty recording (silence): the session is marked empty and
 *   transcript() returns without polling the file;
 * - `4` — the daemon did not finish transcribing within `--timeout`
 *   (derived from transcriptionTimeoutMs): InternalError with a status
 *   hint;
 * - `2` — the installed voxtype predates 1.1.x and rejects `--wait`:
 *   falls back to a plain `voxtype record stop`, then polls the status
 *   until the daemon is idle.
 * Any other non-zero exit raises InternalError carrying the CLI
 * diagnostics.
 *
 * transcript() then polls the transcript file every pollIntervalMs until
 * transcriptionTimeoutMs has elapsed; nothing readable by the deadline
 * yields an empty transcript. cleanup() removes the temp directory.
 */
export class VoxtypeEngine implements VoiceEngine {
  readonly id = "voxtype" as const;
  readonly label = "voxtype";
  readonly summary =
    "Drives the voxtype daemon through `voxtype record start/stop`; the transcript is read from the daemon's file output";
  readonly platforms = voxtypePlatforms;

  /**
   * @param {number} [pollIntervalMs=250] delay between status/transcript
   * file polls
   * @param {number} [transcriptionTimeoutMs=120000] deadline for
   * transcription waits and idle polling
   */
  constructor(
    private readonly pollIntervalMs = 250,
    private readonly transcriptionTimeoutMs = 120000
  ) {}

  async probe(context: EngineContext): Promise<EngineAvailability> {
    if (!this.platforms.includes(context.platform)) {
      return {
        available: false,
        detail: `voxtype supports Linux and macOS only; ${context.platform} is not supported. Use --engine native instead.`,
      };
    }
    if (!context.runtime.probeCommand("voxtype")) {
      return { available: false, detail: `voxtype is not on PATH. ${installHint}` };
    }
    try {
      const status = await this.readStatus(context);
      return {
        available: true,
        detail: `voxtype daemon is responsive (${status.state || "idle"}).`,
      };
    } catch (error) {
      return {
        available: false,
        detail: `voxtype is installed but its daemon is not responding. Start it with \`systemctl --user enable --now voxtype\` (or \`voxtype setup systemd\`). ${String(
          error
        )}`,
      };
    }
  }

  async prepare(context: EngineContext): Promise<void> {
    await this.readStatus(context);
  }

  async start(context: EngineContext): Promise<VoxtypeSession> {
    const directory = await context.runtime.makeTempDir("with-ai-voxtype-");
    const transcriptFile = join(directory, "transcript.txt");
    // `--file` is voxtype's file output mode: the daemon writes the transcript
    // instead of typing it, so this CLI remains the only paste path.
    const result = await context.runtime
      .run("voxtype", ["record", "start", `--file=${transcriptFile}`, "--no-osd"])
      .catch((error) => {
        throw new InternalError(
          `Could not start voxtype recording. ${installHint} ${String(error)}`
        );
      });
    if (result.code !== 0) {
      await context.runtime.remove(directory, { recursive: true });
      throw new InternalError(
        `voxtype record start failed (exit ${result.code}): ${
          result.stderr.trim() || result.stdout.trim() || "no diagnostic output"
        }`
      );
    }
    return {
      startedAt: context.runtime.now(),
      directory,
      transcriptFile,
      empty: false,
    };
  }

  async stop(context: EngineContext, session: RecordingSession): Promise<void> {
    const voxtype = session as VoxtypeSession;
    const timeoutSeconds = Math.max(1, Math.ceil(this.transcriptionTimeoutMs / 1000));
    const result = await context.runtime
      .run("voxtype", [
        "record",
        "stop",
        "--wait",
        "--json",
        "--wait-file",
        voxtype.transcriptFile,
        "--timeout",
        String(timeoutSeconds),
      ])
      .catch((error) => {
        throw new InternalError(`voxtype record stop could not be started. ${String(error)}`);
      });

    // Exit code 2 is clap rejecting `--wait` on a voxtype older than 1.1.x;
    // fall back to signalling stop and polling status below.
    if (result.code === 2) {
      const fallback = await context.runtime.run("voxtype", ["record", "stop"]);
      if (fallback.code !== 0) {
        throw new InternalError(
          `voxtype record stop failed (exit ${fallback.code}): ${
            fallback.stderr.trim() || fallback.stdout.trim() || "no diagnostic output"
          }`
        );
      }
    } else if (result.code === 3) {
      // Exit 3: empty recording (silence) — mark the session so transcript()
      // skips the (nonexistent) transcript file.
      voxtype.empty = true;
    } else if (result.code === 4) {
      // Exit 4: voxtype gave up transcribing within --timeout.
      throw new InternalError(
        `voxtype did not finish transcribing within ${timeoutSeconds}s. Check \`voxtype status --format json --extended\` and the daemon logs.`
      );
    } else if (result.code !== 0) {
      throw new InternalError(
        `voxtype could not transcribe the recording (exit ${result.code}): ${
          result.stderr.trim() || result.stdout.trim() || "no diagnostic output"
        }`
      );
    }

    await this.waitForIdle(context);
  }

  async transcript(context: EngineContext, session: RecordingSession): Promise<Transcript> {
    const voxtype = session as VoxtypeSession;
    if (voxtype.empty) return { text: "" };
    const deadline = context.runtime.now() + this.transcriptionTimeoutMs;
    while (context.runtime.now() < deadline) {
      if (await context.runtime.fileExists(voxtype.transcriptFile)) {
        const text = await context.runtime.readTextFile(voxtype.transcriptFile);
        if (text.trim()) return { text };
      }
      await context.runtime.sleep(this.pollIntervalMs);
    }
    return { text: "" };
  }

  async cleanup(context: EngineContext, session: RecordingSession): Promise<void> {
    const voxtype = session as VoxtypeSession;
    await context.runtime.remove(voxtype.directory, { recursive: true });
  }

  async dispose(): Promise<void> {
    return Promise.resolve();
  }

  private async readStatus(context: EngineContext): Promise<VoxtypeStatus> {
    const result = await context.runtime.run("voxtype", statusArgs).catch((error) => {
      throw new InternalError(`voxtype status could not be started. ${String(error)}`);
    });
    if (result.code !== 0) {
      throw new InternalError(
        `voxtype status failed (exit ${result.code}): ${
          result.stderr.trim() || "is the daemon running?"
        }`
      );
    }
    return parseStatus(result.stdout);
  }

  private async waitForIdle(context: EngineContext): Promise<void> {
    const deadline = context.runtime.now() + this.transcriptionTimeoutMs;
    while (context.runtime.now() < deadline) {
      const status = await this.readStatus(context);
      if (!status.recording && !status.transcribing) return;
      await context.runtime.sleep(this.pollIntervalMs);
    }
    throw new InternalError(
      `voxtype did not return to idle within ${Math.ceil(
        this.transcriptionTimeoutMs / 1000
      )}s. Check \`voxtype status --format json --extended\` and the daemon logs.`
    );
  }
}
