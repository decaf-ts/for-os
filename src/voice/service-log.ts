/**
 * Size-based rotating log for the managed voice service. The managed
 * process owns the log file (the unit/plist does not redirect stdout), so it
 * can rotate the file atomically between writes and keep a bounded number of
 * backups. Console output is routed here only in service mode; foreground
 * `for-os voice` keeps its normal terminal output unchanged.
 * @module for-os.voice.service-log
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";

/** Default rotation threshold (5 MiB). */
export const defaultMaxLogBytes = 5 * 1024 * 1024;

/** Default number of rotated backups kept next to the active log. */
export const defaultLogBackups = 3;

/** Rotation tuning; all fields are optional and have safe defaults. */
export type RotateLogOptions = {
  /** Rotate once the active file would exceed this many bytes. */
  maxBytes?: number;
  /** Number of `voice.log.N` backups to keep. */
  backups?: number;
  /**
   * Rotate regardless of the active file's current size. Used by the writer
   * to rotate *before* an append that would cross the threshold, so the
   * active file never exceeds it. Size-based rotation (the default) is used
   * to trim a log left behind by a previous run.
   */
  force?: boolean;
};

/** Filesystem seams for {@link rotateLogBySize}; default to the real fs. */
export type RotateLogDependencies = {
  /** Whether a path exists; defaults to `fs.existsSync`. */
  exists?: (path: string) => boolean;
  /** Size in bytes of a file; defaults to `fs.statSync(...).size`. */
  size?: (path: string) => number;
  /** Renames a file, replacing any destination; defaults to `fs.renameSync`. */
  rename?: (from: string, to: string) => void;
  /** Removes a file; defaults to `fs.unlinkSync`. */
  remove?: (path: string) => void;
};

/**
 * Rotates `file` into `file.1`, shifting older backups up and removing the
 * oldest beyond `backups`. By default it only rotates when the active file
 * already exceeds `maxBytes`, leaving a missing or small file untouched;
 * `options.force` rotates regardless of size, which the process-owned writer
 * uses to rotate *before* an append that would cross the threshold. The
 * default (size-based) mode is what `service start` uses to trim a log left
 * by a previous run before the new process takes over.
 * @param {string} file absolute log path
 * @param {RotateLogOptions} [options] threshold and backup count
 * @param {RotateLogDependencies} [dependencies] filesystem seams for tests
 * @return {boolean} true when a rotation happened
 */
export function rotateLogBySize(
  file: string,
  options: RotateLogOptions = {},
  dependencies: RotateLogDependencies = {}
): boolean {
  const maxBytes = options.maxBytes ?? defaultMaxLogBytes;
  const backups = Math.max(0, options.backups ?? defaultLogBackups);
  const force = options.force === true;
  const exists = dependencies.exists ?? existsSync;
  const size = dependencies.size ?? ((path) => statSync(path).size);
  const rename = dependencies.rename ?? renameSync;
  const remove = dependencies.remove ?? unlinkSync;

  if (!exists(file)) return false;
  if (!force) {
    let current: number;
    try {
      current = size(file);
    } catch {
      return false;
    }
    if (current <= maxBytes) return false;
  }

  if (backups === 0) {
    try {
      remove(file);
    } catch {
      // already gone
    }
    return true;
  }
  try {
    remove(`${file}.${backups}`);
  } catch {
    // oldest backup absent
  }
  for (let index = backups - 1; index >= 1; index--) {
    if (!exists(`${file}.${index}`)) continue;
    rename(`${file}.${index}`, `${file}.${index + 1}`);
  }
  rename(file, `${file}.1`);
  return true;
}

/**
 * Append-only log writer that rotates by size before each write. Rotation is
 * synchronous with the append and happens before a chunk that would cross
 * the threshold, so the active file stays within `maxBytes` (except for a
 * single chunk larger than the threshold, which cannot be split) and no data
 * is dropped between checks.
 */
export class RotatingLogWriter {
  private size?: number;

  constructor(
    readonly file: string,
    private readonly options: RotateLogOptions = {}
  ) {}

  /** Current active-file size in bytes (lazily read from disk). */
  private currentSize(): number {
    if (this.size !== undefined) return this.size;
    try {
      this.size = statSync(this.file).size;
    } catch {
      this.size = 0;
    }
    return this.size;
  }

  /** Ensures the log directory exists before the first append. */
  private ensureDirectory(): void {
    mkdirSync(dirname(this.file), { recursive: true });
  }

  /**
   * Writes one already-formatted chunk, rotating first when the append would
   * exceed the threshold. Errors are swallowed: logging must never take the
   * dictation service down.
   * @param {string} chunk text to append (a trailing newline is not added)
   */
  write(chunk: string): void {
    const bytes = Buffer.byteLength(chunk);
    try {
      this.ensureDirectory();
      const maxBytes = this.options.maxBytes ?? defaultMaxLogBytes;
      const current = this.currentSize();
      if (current > 0 && current + bytes > maxBytes) {
        if (rotateLogBySize(this.file, { ...this.options, force: true })) {
          this.size = 0;
        }
      }
      appendFileSync(this.file, chunk, { encoding: "utf8", mode: 0o600 });
      this.size = this.currentSize() + bytes;
    } catch {
      // Logging is best-effort and must not break dictation.
    }
  }

  /**
   * Writes one console-style line, formatting extra arguments with
   * `util.format` like `console.log` does.
   * @param {unknown[]} args console arguments
   */
  line(...args: unknown[]): void {
    this.write(`${format(...args)}\n`);
  }

  /**
   * Routes `console.log/info/debug/warn/error` to this writer, returning a
   * restore function. Used only when the process runs as the managed service.
   * @return {function(): void} restores the original console methods
   */
  redirectConsole(): () => void {
    const original = {
      log: console.log,
      info: console.info,
      debug: console.debug,
      warn: console.warn,
      error: console.error,
    };
    const toWriter = (...args: unknown[]) => this.line(...args);
    console.log = toWriter;
    console.info = toWriter;
    console.debug = toWriter;
    console.warn = toWriter;
    console.error = toWriter;
    return () => {
      console.log = original.log;
      console.info = original.info;
      console.debug = original.debug;
      console.warn = original.warn;
      console.error = original.error;
    };
  }
}
