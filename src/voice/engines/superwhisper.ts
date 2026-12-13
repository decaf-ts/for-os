import { InternalError } from "@decaf-ts/db-decorators";
import type {
  EngineAvailability,
  EngineContext,
  RecordingSession,
  Transcript,
  VoiceEngine,
} from "../engine-types";

/**
 * Engine wrapper for the [Superwhisper](https://superwhisper.com) macOS
 * app: controls the running app through the official `superwhisper` CLI
 * (`start`/`stop`) and reads the new entry back from its local history.
 * Implements the shared {@link VoiceEngine} contract from
 * {@link module:for-os.voice.engine-types}.
 * @module for-os.voice.engines.superwhisper
 */

type Entry = {
  id?: string;
  text: string;
  timestamp?: number;
};

type SuperwhisperSession = RecordingSession & {
  baselineId?: string;
  baselineText: string;
};

const superwhisperPlatforms: readonly NodeJS.Platform[] = ["darwin"];
const installHint =
  "Install the Superwhisper macOS app (https://superwhisper.com) and its CLI with `npm run voice:engine:superwhisper` (downloads the pinned CLI release and verifies its SHA-256 checksum).";

/** Narrows an unknown value to a plain object (never `null` or an array). */
function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Normalizes a Superwhisper history payload to a list of candidate entries:
 * an array is returned as-is, an object is unwrapped from its common
 * collection keys (`items`, `recordings`, ...), and anything else becomes a
 * single-item list so the caller can still inspect it.
 */
function listValue(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const object = objectValue(value);
  if (!object) return [];
  for (const key of ["items", "recordings", "transcriptions", "history", "data", "results"]) {
    if (Array.isArray(object[key])) return object[key] as unknown[];
  }
  return [object];
}

/** Returns a string field unchanged; any other JSON value is ignored. */
function textValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return undefined;
}

/** Normalizes a string or numeric id to its string form; other values are ignored. */
function idValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

/**
 * Normalizes a Superwhisper timestamp to epoch milliseconds: seconds are
 * scaled by 1000, millisecond values pass through, and parseable date
 * strings are converted with `Date.parse`.
 */
function timestampValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Extracts a transcription entry (text, optional id and timestamp) from a
 * Superwhisper payload, accepting the several field spellings the CLI uses
 * (`raw`, `text`, `rawText`, `transcript`, ...). Nested wrapper objects
 * (`recording`, `entry`, ...) are inspected up to two levels deep.
 * @param {unknown} value raw history/read payload value
 * @param {number} [depth=0] current nesting depth
 * @return {Entry | undefined} the extracted entry, or undefined when none
 */
function extractEntry(value: unknown, depth = 0): Entry | undefined {
  const object = objectValue(value);
  if (!object || depth > 2) return undefined;
  const text =
    textValue(object.raw) ??
    textValue(object.text) ??
    textValue(object.rawText) ??
    textValue(object.raw_text) ??
    textValue(object.transcript) ??
    textValue(object.transcription) ??
    textValue(object.content);
  const id =
    idValue(object.id) ??
    idValue(object.uuid) ??
    idValue(object.recordingId) ??
    idValue(object.recording_id) ??
    idValue(object.UID);
  const timestamp =
    timestampValue(object.createdAt) ??
    timestampValue(object.created_at) ??
    timestampValue(object.date) ??
    timestampValue(object.timestamp) ??
    timestampValue(object.startedAt) ??
    timestampValue(object.startTime);
  if (text !== undefined || id !== undefined) return { id, text: text ?? "", timestamp };
  for (const key of ["recording", "entry", "item", "transcription", "result"]) {
    const nested = extractEntry(object[key], depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * Picks the newest entry from a Superwhisper payload: by timestamp when
 * every entry carries one, otherwise the first entry (the CLI renders
 * history newest first).
 * @param {unknown} value raw history/read payload value
 * @return {Entry | undefined} the newest entry, or undefined when empty
 */
function newestEntry(value: unknown): Entry | undefined {
  const entries = listValue(value)
    .map((item) => extractEntry(item))
    .filter((entry): entry is Entry => entry !== undefined);
  if (entries.length === 0) return undefined;
  const timed = entries.filter((entry) => entry.timestamp !== undefined);
  if (timed.length === entries.length) {
    return timed.reduce((latest, entry) =>
      (entry.timestamp as number) > (latest.timestamp as number) ? entry : latest
    );
  }
  // `superwhisper history` renders newest first; use that order when the
  // payload carries no timestamps.
  return entries[0];
}

/**
 * Parses the JSON payload printed by a Superwhisper CLI command, tolerating
 * a diagnostic line before the payload by trying the whole output first and
 * then the lines in reverse order.
 * @param {string} stdout captured command stdout
 * @param {string} label command label used in the error message
 * @return {unknown} the parsed JSON value
 * @throws {InternalError} when no candidate parses as JSON
 */
function parseJson(stdout: string, label: string): unknown {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Keep looking: the CLI may print a diagnostic line before the payload.
    }
  }
  throw new InternalError(
    `superwhisper ${label} did not return JSON: ${trimmed || "<empty output>"}`
  );
}

/**
 * Engine for the [Superwhisper](https://superwhisper.com) macOS app. The
 * engine never captures audio itself: it controls the running app through
 * the official `superwhisper` CLI (`start` / `stop`) and reads the new
 * entry back from the app's local history with `read --raw --json`,
 * polling until a new transcription appears.
 *
 * Runtime expectations (verified by probe()/prepare()):
 * - macOS only — the CLI has no Linux runtime and the Windows app has no
 *   CLI;
 * - the `superwhisper` CLI must be on PATH (installed by
 *   `npm run voice:engine:superwhisper`, the official install script);
 * - the Superwhisper app must be running so `start`/`stop` can control it.
 *
 * New transcriptions are deduplicated against the history baseline
 * captured by start() (newest entry id + raw text); see the dedupe
 * strategy comment above transcript(). A session that yields no new
 * entry within transcriptionTimeoutMs fails with an InternalError
 * suggesting `superwhisper doctor`.
 */
export class SuperwhisperEngine implements VoiceEngine {
  readonly id = "superwhisper" as const;
  readonly label = "Superwhisper";
  readonly summary =
    "Controls the running Superwhisper macOS app and reads the new entry back from its local history";
  readonly platforms = superwhisperPlatforms;

  /** Id of the last transcription this engine delivered (cross-session dedupe). */
  private lastDeliveredId: string | undefined;
  /** Raw text of the last transcription this engine delivered (id-less dedupe). */
  private lastDeliveredText = "";

  /**
   * @param {number} [pollIntervalMs=500] delay between `read --raw --json`
   * polls while waiting for the new transcription
   * @param {number} [transcriptionTimeoutMs=120000] deadline for the
   * transcription to appear before failing
   */
  constructor(
    private readonly pollIntervalMs = 500,
    private readonly transcriptionTimeoutMs = 120000
  ) {}

  async probe(context: EngineContext): Promise<EngineAvailability> {
    if (!this.platforms.includes(context.platform)) {
      const platformHint =
        context.platform === "win32"
          ? "the Windows app has no CLI yet"
          : "there is no Linux app or CLI";
      return {
        available: false,
        detail: `Superwhisper's CLI is macOS-only (${platformHint}). Use --engine native or --engine voxtype on ${context.platform}.`,
      };
    }
    if (!context.runtime.probeCommand("superwhisper")) {
      return {
        available: false,
        detail: `superwhisper is not on PATH. ${installHint} The app must be running for start/stop.`,
      };
    }
    return {
      available: true,
      detail:
        "superwhisper CLI found. The Superwhisper app must be running so `superwhisper start/stop` can control it.",
    };
  }

  async prepare(context: EngineContext): Promise<void> {
    await this.history(context);
  }

  async start(context: EngineContext): Promise<SuperwhisperSession> {
    const baseline = await this.history(context);
    const result = await this.run(context, ["start"]).catch((error) => {
      throw new InternalError(
        `Could not start Superwhisper. Make sure the app is running. ${String(error)}`
      );
    });
    if (result.code !== 0) {
      throw new InternalError(
        `superwhisper start failed (exit ${result.code}): ${
          result.stderr.trim() || result.stdout.trim() || "is the app running?"
        }`
      );
    }
    return {
      startedAt: context.runtime.now(),
      baselineId: baseline?.id,
      baselineText: baseline?.text ?? "",
    };
  }

  async stop(context: EngineContext): Promise<void> {
    const result = await this.run(context, ["stop"]).catch((error) => {
      throw new InternalError(`Could not stop Superwhisper. ${String(error)}`);
    });
    if (result.code !== 0) {
      throw new InternalError(
        `superwhisper stop failed (exit ${result.code}): ${
          result.stderr.trim() || result.stdout.trim() || "is the app running?"
        }`
      );
    }
  }

  // Dedupe strategy: `start` records the newest history entry (id + raw text)
  // before recording. After `stop`, poll `read --raw --json` (the latest
  // entry) until it reports an id different from that baseline. Cross-session
  // repeats are rejected by remembering the last delivered id/text. When the
  // payload has no id, fall back to the text comparison; entries timestamped
  // before the recording started are ignored (2s clock skew allowance).
  async transcript(context: EngineContext, session: RecordingSession): Promise<Transcript> {
    const superwhisper = session as SuperwhisperSession;
    const deadline = context.runtime.now() + this.transcriptionTimeoutMs;
    let lastError: unknown;
    while (context.runtime.now() < deadline) {
      try {
        const entry = await this.readLatest(context);
        if (entry && this.isNew(entry, superwhisper)) {
          const text = entry.text;
          if (text.trim()) {
            this.lastDeliveredId = entry.id;
            this.lastDeliveredText = text;
            return { text };
          }
        }
      } catch (error) {
        lastError = error;
      }
      await context.runtime.sleep(this.pollIntervalMs);
    }
    throw new InternalError(
      `Superwhisper did not return a new transcription within ${Math.ceil(
        this.transcriptionTimeoutMs / 1000
      )}s.${lastError ? ` Last error: ${String(lastError)}` : ""} Check the app and run \`superwhisper doctor\`.`
    );
  }

  async cleanup(): Promise<void> {
    return Promise.resolve();
  }

  async dispose(): Promise<void> {
    return Promise.resolve();
  }

  private async run(context: EngineContext, args: readonly string[]) {
    return context.runtime.run("superwhisper", args).catch((error) => {
      throw new InternalError(`superwhisper ${args[0]} could not be started. ${String(error)}`);
    });
  }

  private async history(context: EngineContext): Promise<Entry | undefined> {
    const result = await this.run(context, ["history", "--json"]).catch((error) => {
      throw new InternalError(`Could not read Superwhisper history. ${String(error)}`);
    });
    if (result.code !== 0) {
      throw new InternalError(
        `superwhisper history failed (exit ${result.code}): ${
          result.stderr.trim() || "open the app once so it creates its database"
        }. Run \`superwhisper doctor\` for diagnostics.`
      );
    }
    return newestEntry(parseJson(result.stdout, "history"));
  }

  private async readLatest(context: EngineContext): Promise<Entry | undefined> {
    const result = await this.run(context, ["read", "--raw", "--json"]);
    if (result.code !== 0) {
      throw new InternalError(
        `superwhisper read failed (exit ${result.code}): ${
          result.stderr.trim() || "no transcription available yet"
        }`
      );
    }
    return newestEntry(parseJson(result.stdout, "read"));
  }

  private isNew(entry: Entry, session: SuperwhisperSession): boolean {
    if (entry.timestamp !== undefined && entry.timestamp < session.startedAt - 2000) {
      return false;
    }
    if (entry.id) {
      if (entry.id === session.baselineId) return false;
      if (entry.id === this.lastDeliveredId) return false;
      return true;
    }
    if (!entry.text.trim()) return false;
    if (entry.text === session.baselineText) return false;
    if (entry.text === this.lastDeliveredText) return false;
    return true;
  }
}
