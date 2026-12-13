import { stat } from "node:fs/promises";
import { InternalError } from "@decaf-ts/db-decorators";
import {
  inputArgs,
  minimumRecordingBytes,
  startCapture,
  staleRecordingMaxAgeMs,
  stopCapture,
  tempDirPrefix,
  type CaptureSession,
} from "../capture";
import { assertWhistleModelIntegrity, VOICE_WHISTLE_MODEL } from "../integrity-verify";
import type {
  EngineAvailability,
  EngineContext,
  RecordingSession,
  Transcript,
  VoiceEngine,
} from "../engine-types";
import { loadOptionalModule } from "../optional";

/**
 * Built-in engine of the voice command: ffmpeg captures the microphone and
 * the local Whistle model (optional `cactus-needle` package) transcribes
 * the recording — no external app or daemon, audio never leaves the
 * machine. Implements the shared {@link VoiceEngine} contract from
 * {@link module:for-os.voice.engine-types}.
 * @module for-os.voice.engines.native
 */

type WhistleModel = {
  transcribe(
    file: string,
    options: { language?: string; keywords: string[] }
  ): Promise<{ text: string }>;
  close(): Promise<void> | void;
};

type CactusModule = {
  downloadModel(options: { model: string }): Promise<string>;
  createWhistle(options: { modelPath: string }): Promise<WhistleModel>;
};

const nativePlatforms: readonly NodeJS.Platform[] = ["darwin", "linux", "win32"];

export { inputArgs } from "../capture";

/**
 * Default engine: captures microphone audio with ffmpeg and transcribes it
 * locally with the Whistle model loaded from the optional `cactus-needle`
 * package — no external app or daemon, audio never leaves the machine.
 *
 * Runtime expectations (verified by probe()/prepare()):
 * - ffmpeg must be on PATH (installed with the OS package manager);
 * - the optional `cactus-needle` and `uiohook-napi` packages are installed
 *   once with `npm run voice:install`; the first prepare() downloads the
 *   ~17 MB Whistle model.
 *
 * Supported on darwin, linux and win32; the capture backend and device
 * come from the configuration ({@link inputArgs}). A recording is a
 * 16 kHz mono pcm_s16le `voice.wav` in a private temp directory; stop()
 * asks ffmpeg to flush with `q` on stdin and falls back to SIGTERM after
 * 3.5 s. Recordings smaller than 6500 bytes are reported as
 * `skipReason: "too-short"` instead of transcribed. cleanup() removes the
 * temp directory; a process-exit hook removes it when a run crashes
 * mid-recording, and prepare() sweeps recording directories older than
 * 24 h that even the exit hook could not reach (SIGKILL/power loss).
 * dispose() closes the Whistle model.
 */
export class NativeEngine implements VoiceEngine {
  readonly id = "native" as const;
  readonly label = "Native";
  readonly summary =
    "FFmpeg microphone capture + the local Whistle model (cactus-needle); no external app or daemon";
  readonly platforms = nativePlatforms;

  private model: WhistleModel | undefined;

  /** Whether this instance already swept stale recording directories. */
  private sweptStaleRecordings = false;

  async probe(context: EngineContext): Promise<EngineAvailability> {
    if (!this.platforms.includes(context.platform)) {
      return {
        available: false,
        detail: `native capture is not supported on ${context.platform}.`,
      };
    }
    if (!context.runtime.probeCommand("ffmpeg")) {
      return {
        available: false,
        detail:
          "ffmpeg is not on PATH. Install it first (apt install ffmpeg, brew install ffmpeg or winget install ffmpeg), then run `npm run voice:install`.",
      };
    }
    return {
      available: true,
      detail:
        "ffmpeg found. Audio is transcribed locally after `npm run voice:install` installs cactus-needle and uiohook-napi.",
    };
  }

  async prepare(context: EngineContext): Promise<void> {
    inputArgs(context.config);
    // Startup sweep (F4): remove raw recordings left in os.tmpdir() by
    // crashed runs (SIGKILL/power loss skip exit hooks). Runs once per
    // process, long after any live recording could be affected.
    if (!this.sweptStaleRecordings) {
      this.sweptStaleRecordings = true;
      await context.runtime.sweepTempDirs(tempDirPrefix, staleRecordingMaxAgeMs);
    }
    let version;
    try {
      version = await context.runtime.run("ffmpeg", ["-version"]);
    } catch (error) {
      throw new InternalError(
        `ffmpeg is required for the native engine but could not be started. Install ffmpeg and retry. ${String(
          error
        )}`
      );
    }
    if (version.code !== 0) {
      throw new InternalError(
        `ffmpeg is required for the native engine but exited with code ${version.code}: ${version.stderr.trim()}`
      );
    }
    if (this.model) return;
    const cactus = await loadOptionalModule<CactusModule>("cactus-needle");
    console.log("Loading local Whistle model (first run downloads ~17 MB)...");
    const modelPath = await cactus.downloadModel({ model: VOICE_WHISTLE_MODEL.model });
    // Secondary integrity check (F1-full): cactus-needle@0.3.0 verifies the
    // download internally; re-verify against the pin recorded in this
    // repository before handing the file to the model.
    assertWhistleModelIntegrity(await context.runtime.hashFile(modelPath), modelPath);
    this.model = await cactus.createWhistle({ modelPath });
  }

  async start(context: EngineContext): Promise<CaptureSession> {
    return startCapture(context.config, context.runtime);
  }

  async stop(_context: EngineContext, session: RecordingSession): Promise<void> {
    void _context;
    await stopCapture(session as CaptureSession);
  }

  async transcript(context: EngineContext, session: RecordingSession): Promise<Transcript> {
    const native = session as CaptureSession;
    const info = await stat(native.file).catch(() => undefined);
    if (!info || info.size < minimumRecordingBytes) return { text: "", skipReason: "too-short" };
    if (!this.model) {
      throw new InternalError("Native engine model is not loaded; prepare() was not called.");
    }
    const result = await this.model.transcribe(native.file, {
      language: context.config.language,
      keywords: context.config.keywords,
    });
    return { text: result.text };
  }

  async cleanup(context: EngineContext, session: RecordingSession): Promise<void> {
    const native = session as CaptureSession;
    await context.runtime.remove(native.directory, { recursive: true });
  }

  async dispose(): Promise<void> {
    const model = this.model;
    this.model = undefined;
    await model?.close();
  }
}
