import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import type { Config } from "./config";
import type { EngineContext, RecordingSession } from "./engine-types";

/**
 * Shared FFmpeg microphone capture used by the `native` and `remote`
 * engines. Both engines record a 16 kHz mono pcm_s16le WAV through the same
 * process management, crash-path temp hygiene and stop semantics; they
 * differ only in how the finished recording is transcribed (local Whistle
 * model vs. an OpenAI-compatible endpoint).
 * @module for-os.voice.capture
 */

/** Prefix of the private temp directories holding raw recordings. */
export const tempDirPrefix = "with-ai-voice-";

/**
 * Age at which a leftover recording directory is considered stale and
 * swept at startup. Must stay far above the 29 s recording cap so a
 * concurrently running voice service is never interrupted.
 */
export const staleRecordingMaxAgeMs = 24 * 60 * 60 * 1000;

/**
 * Live ffmpeg capture session shared by the engines: the private temp
 * directory and WAV path, the running ffmpeg child, its completion
 * promise and the `requestStop` flush helper.
 */
export type CaptureSession = RecordingSession & {
  directory: string;
  file: string;
  process: ChildProcessWithoutNullStreams;
  done: Promise<void>;
  requestStop: () => void;
};

/**
 * Builds the ffmpeg `-f <backend> -i <device>` input pair for the capture
 * backend configured in {@link Config.backend}. `dshow` requires a device
 * name, prefixed with `audio=` when absent; `avfoundation` defaults to
 * `:0` and pulse/alsa to `default`.
 * @param {Config} config the resolved voice configuration
 * @return {string[]} the ffmpeg input arguments
 * @throws {ValidationError} when `backend` is `dshow` and no `device` is set
 */
export function inputArgs(config: Config): string[] {
  if (config.backend === "dshow") {
    if (!config.device) {
      throw new ValidationError('dshow requires --device "Microphone Name"');
    }
    return [
      "-f",
      "dshow",
      "-i",
      config.device.startsWith("audio=") ? config.device : `audio=${config.device}`,
    ];
  }
  return [
    "-f",
    config.backend,
    "-i",
    config.device ?? (config.backend === "avfoundation" ? ":0" : "default"),
  ];
}

/**
 * Spawns the ffmpeg capture process for one recording: creates a private
 * temp directory, registers a crash-path exit hook that removes it, and
 * starts `ffmpeg` writing a 16 kHz mono pcm_s16le `voice.wav`. Stderr is
 * retained (capped at 4 KB) for diagnostics, and the returned session's
 * `requestStop` flushes ffmpeg with `q` on stdin.
 * @param {Config} config resolved voice configuration (backend, device)
 * @param {object} runtime host runtime seam for temp dirs, spawn and time
 * @return {Promise<CaptureSession>} the live recording session
 * @throws {InternalError} when ffmpeg cannot be spawned
 */
export async function startCapture(
  config: Config,
  runtime: EngineContext["runtime"]
): Promise<CaptureSession> {
  const directory = await runtime.makeTempDir(tempDirPrefix);
  const file = join(directory, "voice.wav");
  // Crash-path hygiene (F4): if the process dies between here and the
  // normal cleanup, the exit hook removes the raw recording synchronously.
  // SIGKILL/hard crashes are covered by the startup sweep in prepare().
  runtime.onExit(() => runtime.removeSync(directory, { recursive: true }));
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostats",
    ...inputArgs(config),
    "-ar",
    "16000",
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le",
    "-y",
    file,
  ];
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    await runtime.remove(directory, { recursive: true });
    throw new InternalError(error as Error);
  }
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  const done = new Promise<void>((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolvePromise()
        : reject(new InternalError(`ffmpeg: ${stderr || `exit ${code}`}`))
    );
  });
  void done.catch(() => undefined);
  return {
    startedAt: runtime.now(),
    directory,
    file,
    process: child,
    done,
    requestStop: () => {
      if (child.exitCode !== null || child.killed || !child.stdin.writable) return;
      child.stdin.write("q\n", (error) => {
        if (error && (error as NodeJS.ErrnoException).code !== "EPIPE") {
          console.error("Stop recorder:", error);
        }
      });
    },
  };
}

/**
 * Stops an active capture session: asks ffmpeg to flush with `q` on stdin
 * and falls back to SIGTERM after 3.5 s. Rejects with {@link InternalError}
 * when ffmpeg exits non-zero.
 * @param {CaptureSession} session session returned by {@link startCapture}
 * @return {Promise<void>} resolves once ffmpeg has exited cleanly
 */
export async function stopCapture(session: CaptureSession): Promise<void> {
  session.requestStop();
  const killTimeout = setTimeout(() => session.process.kill("SIGTERM"), 3500);
  try {
    await session.done;
  } catch (error) {
    throw new InternalError(error as Error);
  } finally {
    clearTimeout(killTimeout);
  }
}

/**
 * Sound floor under which a capture is treated as silence. A 16 kHz mono
 * pcm_s16le WAV shorter than this carries no usable speech.
 */
export const minimumRecordingBytes = 6500;
