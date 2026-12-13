import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, createReadStream, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Host runtime seam for the voice engines: process spawning and executable
 * probing, temporary-directory and transcript-file IO, and time/sleep
 * primitives. Engines touch the host only through {@link EngineRuntime}
 * (plus the platform/env snapshot in {@link EngineContext}), so unit tests
 * can replace child processes, status polls and transcript files
 * wholesale; {@link createRuntime} wires the real Node.js implementation.
 * @module for-os.voice.runtime
 */

/**
 * Result of one spawned command: captured output streams plus the exit
 * code (`null` when the process was killed by a signal before exiting).
 */
export type CommandResult = {
  /** Standard output, utf8-decoded, capped at 1 MB (trailing bytes kept). */
  stdout: string;
  /** Standard error, utf8-decoded, capped at 1 MB (trailing bytes kept). */
  stderr: string;
  /** Process exit code, or `null` when terminated by a signal. */
  code: number | null;
};

/**
 * Asynchronous spawn seam used by every engine command: runs `name` with
 * `args` (argv-only, never a shell), optionally pipes `input` to stdin,
 * and resolves with the captured streams. Never throws for a non-zero
 * exit; rejects only when the process could not be started.
 * Signature: `function(name, args, input?): Promise<CommandResult>`.
 */
export type RunCommandAsync = (
  name: string,
  args: ReadonlyArray<string>,
  input?: string
) => Promise<CommandResult>;

/**
 * Synchronous executable probe used by engine availability checks: spawns
 * `name --version` with a 5 s timeout. Anything other than a spawn failure
 * (`ENOENT`/`EACCES`) counts as present — a timeout still proves the
 * executable exists and started.
 * Signature: `function(name): boolean`.
 */
export type ProbeCommand = (name: string) => boolean;

/**
 * The only host surface the engines touch, so unit tests can replace
 * child processes, status polls and transcript files wholesale.
 */
export interface EngineRuntime {
  /** Platform snapshot the engines gate their support on. */
  readonly platform: NodeJS.Platform;
  /** Environment snapshot passed to every spawned command. */
  readonly env: NodeJS.ProcessEnv;
  /** Runs an external command and captures its streams (see {@link RunCommandAsync}). */
  run: RunCommandAsync;
  /** Checks an executable is present (see {@link ProbeCommand}). */
  probeCommand: ProbeCommand;
  /**
   * Creates a private temporary directory under `os.tmpdir()` for
   * recording or transcript files.
   * @param {string} prefix directory-name prefix (e.g. `with-ai-voice-`)
   * @return {Promise<string>} absolute path of the created directory
   */
  makeTempDir(prefix: string): Promise<string>;
  /**
   * Reads a utf8 text file, e.g. a daemon-written transcript.
   * @param {string} path absolute file path
   * @return {Promise<string>} file contents
   */
  readTextFile(path: string): Promise<string>;
  /**
   * Checks whether a path exists (poll target for transcript files).
   * @param {string} path absolute file path
   * @return {Promise<boolean>} true when the path is accessible
   */
  fileExists(path: string): Promise<boolean>;
  /**
   * Deletes a file or directory, forcing through missing paths.
   * @param {string} path absolute path to remove
   * @param {Object} [options] `recursive: true` removes directory trees
   * @return {Promise<void>} resolves once the path is gone
   */
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  /**
   * Synchronously deletes a file or directory tree. Intended for
   * process-exit hooks, where asynchronous cleanup cannot run.
   * @param {string} path absolute path to remove
   * @param {Object} [options] `recursive: true` removes directory trees
   */
  removeSync(path: string, options?: { recursive?: boolean }): void;
  /**
   * Registers a synchronous hook that runs once when the Node.js process
   * exits (normal exit or `process.exit`; not SIGKILL/hard crashes — the
   * startup sweep is the backstop for those).
   * @param {Function} hook synchronous cleanup callback
   */
  onExit(hook: () => void): void;
  /**
   * Removes stale voice temp directories left behind by crashed runs:
   * every `os.tmpdir()` entry starting with `prefix` whose modification
   * time is older than `olderThanMs` is removed recursively.
   * @param {string} prefix directory-name prefix (e.g. `with-ai-voice-`)
   * @param {number} olderThanMs minimum age in milliseconds
   * @return {Promise<number>} number of directories removed
   */
  sweepTempDirs(prefix: string, olderThanMs: number): Promise<number>;
  /**
   * Measures a file for integrity checks: streaming size + SHA-256.
   * @param {string} path absolute file path
   * @return {Promise<{size: number, sha256: string}>} size in bytes and
   * hex digest
   */
  hashFile(path: string): Promise<{ size: number; sha256: string }>;
  /** Wall-clock milliseconds since the epoch, used for deadlines. */
  now(): number;
  /**
   * Sleeps between poll iterations.
   * @param {number} ms milliseconds to wait
   * @return {Promise<void>} resolves after the delay
   */
  sleep(ms: number): Promise<void>;
}

/** Capture cap per stream so a chatty daemon cannot exhaust memory. */
const maxCapturedBytes = 1024 * 1024;

/**
 * Production {@link RunCommandAsync}: spawns `name` with argv-only `args`
 * (never a shell), optionally writes `input` to stdin, and captures utf8
 * stdout/stderr capped at {@link maxCapturedBytes} each (trailing bytes
 * kept). Resolves with the exit code; rejects only when the process cannot
 * be started.
 * @param {string} name executable to run
 * @param {ReadonlyArray<string>} args argv arguments
 * @param {NodeJS.ProcessEnv} env environment for the child process
 * @param {string} [input] optional stdin payload
 * @return {Promise<CommandResult>} captured streams and exit code
 */
function spawnRun(
  name: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  input?: string
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolvePromise, reject) => {
    const child = spawn(name, [...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-maxCapturedBytes);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-maxCapturedBytes);
    });
    child.once("error", reject);
    child.once("close", (code) => resolvePromise({ stdout, stderr, code }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/**
 * Production {@link ProbeCommand}: runs `name --version` with a 5 s
 * timeout. A spawn error of `ENOENT`/`EACCES` means the executable is
 * absent; any other outcome (including a timeout) proves it exists.
 * @param {string} name executable to probe
 * @param {NodeJS.ProcessEnv} env environment for the probe process
 * @return {boolean} true when the executable appears to be present
 */
function probeExecutable(name: string, env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync(name, ["--version"], {
    env,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (!result.error) return true;
  const code = (result.error as NodeJS.ErrnoException).code;
  // A timeout still proves the executable exists and started.
  return code !== "ENOENT" && code !== "EACCES";
}

/**
 * Builds the default {@link EngineRuntime} backed by the real Node.js
 * process: async `spawn` with utf8 streams capped at 1 MB per side,
 * synchronous `--version` probing with a 5 s timeout, `fs.mkdtemp` under
 * `os.tmpdir()` plus `fs.rm` cleanup, synchronous removal and exit-hook
 * registration for crash-path temp hygiene, stale temp-directory sweeps,
 * streaming SHA-256 measurement, and wall-clock/timer primitives.
 * @param {NodeJS.Platform} [platform] defaults to `process.platform`
 * @param {NodeJS.ProcessEnv} [env] defaults to `process.env`
 * @return {EngineRuntime} the production runtime
 */
export function createRuntime(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): EngineRuntime {
  return {
    platform,
    env,
    run: (name, args, input) => spawnRun(name, args, env, input),
    probeCommand: (name) => probeExecutable(name, env),
    makeTempDir: (prefix) => fs.mkdtemp(join(tmpdir(), prefix)),
    readTextFile: (path) => fs.readFile(path, "utf8"),
    fileExists: async (path) => {
      try {
        await fs.access(path);
        return true;
      } catch {
        return false;
      }
    },
    remove: (path, options) => fs.rm(path, { recursive: options?.recursive, force: true }),
    removeSync: (path, options) => rmSync(path, { recursive: options?.recursive, force: true }),
    onExit: (hook) => {
      process.once("exit", hook);
    },
    sweepTempDirs: async (prefix, olderThanMs) => {
      const cutoff = Date.now() - olderThanMs;
      let removed = 0;
      let entries: string[];
      try {
        entries = await fs.readdir(tmpdir());
      } catch {
        return 0;
      }
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue;
        const full = join(tmpdir(), entry);
        try {
          const info = await fs.stat(full);
          if (!info.isDirectory()) continue;
          if (info.mtimeMs < cutoff) {
            await fs.rm(full, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          // vanished or unreadable between listing and removal; skip
        }
      }
      return removed;
    },
    hashFile: async (path) => {
      const info = await fs.stat(path);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
      return { size: info.size, sha256: hash.digest("hex") };
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms)),
  };
}
