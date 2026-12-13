/**
 * Single-instance guard for the voice dictation service. Both the managed
 * service and a manual `for-os voice` run hold the same per-user PID/lock
 * file, so a second process exits with a clear message instead of hooking
 * the global hotkey twice. A stale PID (process gone) is reclaimed
 * automatically.
 * @module for-os.voice.service-lock
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";

/** Handle returned by {@link acquireInstanceLock}; release is idempotent. */
export type InstanceLock = {
  /** PID recorded in the lock file (the current process PID). */
  pid: number;
  /** Absolute lock-file path. */
  file: string;
  /** Removes the lock file only when it still records this process's PID. */
  release(): void;
};

/** Injectable seams for {@link acquireInstanceLock}; all default to real fs/process calls. */
export type InstanceLockDependencies = {
  /** Absolute PID/lock file path. */
  pidFile: string;
  /** PID to record; defaults to `process.pid`. */
  pid?: number;
  /** Process-liveness probe; defaults to {@link isProcessAlive}. */
  isAlive?: (pid: number) => boolean;
  /** Reads a text file; defaults to `fs.readFileSync`. */
  readFile?: (path: string) => string;
  /** Writes a text file with an optional mode; defaults to `fs.writeFileSync`. */
  writeFile?: (path: string, data: string, mode?: number) => void;
  /** Removes a file; defaults to `fs.unlinkSync`. */
  removeFile?: (path: string) => void;
  /** Creates a directory tree; defaults to `fs.mkdirSync`. */
  ensureDir?: (path: string, mode?: number) => void;
};

/**
 * Default liveness probe: signal 0 checks for existence and permission
 * without delivering a signal. `EPERM` means the process exists but belongs
 * to someone else, so it still counts as alive.
 * @param {number} pid process id to probe
 * @return {boolean} true when the process appears to be alive
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reads the PID recorded in a lock file, tolerating a missing or malformed
 * file by returning undefined.
 * @param {string} file absolute lock-file path
 * @param {function(string): string} readFile reader seam
 * @return {number | undefined} the recorded PID, or undefined
 */
function readLockedPid(file: string, readFile: (path: string) => string): number | undefined {
  try {
    const text = readFile(file).trim();
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Acquires the single-instance lock, refusing when another live process
 * already holds it. A lock whose PID is gone is treated as stale and
 * reclaimed. The lock file is written with owner-only permissions.
 * @param {InstanceLockDependencies} dependencies file path and test seams
 * @return {InstanceLock} the held lock plus an idempotent release function
 * @throws {ValidationError} when another live process already holds the lock
 * @throws {InternalError} when the lock file cannot be written
 */
export function acquireInstanceLock(dependencies: InstanceLockDependencies): InstanceLock {
  const pid = dependencies.pid ?? process.pid;
  const readFile = dependencies.readFile ?? ((path) => readFileSync(path, "utf8"));
  const writeFile =
    dependencies.writeFile ??
    ((path, data, mode) => writeFileSync(path, data, { encoding: "utf8", mode }));
  const removeFile = dependencies.removeFile ?? ((path) => unlinkSync(path));
  const ensureDir = dependencies.ensureDir ?? ((path, mode) => mkdirSync(path, { recursive: true, mode }));
  const isAlive = dependencies.isAlive ?? isProcessAlive;

  ensureDir(dirname(dependencies.pidFile), 0o700);

  const existing = readLockedPid(dependencies.pidFile, readFile);
  if (existing !== undefined && existing !== pid && isAlive(existing)) {
    throw new ValidationError(
      `Another for-os voice process is already running (pid ${existing}). ` +
        "Stop it with `for-os voice service stop`, or terminate that process, then retry."
    );
  }

  try {
    writeFile(dependencies.pidFile, `${pid}\n`, 0o600);
  } catch (error) {
    throw new InternalError(
      `Could not write the voice instance lock at ${dependencies.pidFile}: ${String(error)}`
    );
  }

  let released = false;
  return {
    pid,
    file: dependencies.pidFile,
    release: () => {
      if (released) return;
      released = true;
      const current = readLockedPid(dependencies.pidFile, readFile);
      if (current !== pid) return;
      try {
        removeFile(dependencies.pidFile);
      } catch {
        // Already gone or unreadable; the lock is effectively released.
      }
    },
  };
}

/**
 * Reads the PID recorded in the lock file without acquiring it, used by
 * `status` to report the running process.
 * @param {string} file absolute lock-file path
 * @param {function(string): string} [readFile] reader seam
 * @return {number | undefined} the recorded PID, or undefined
 */
export function readInstancePid(
  file: string,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): number | undefined {
  return readLockedPid(file, readFile);
}
