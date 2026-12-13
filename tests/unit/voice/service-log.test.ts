import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RotatingLogWriter,
  defaultLogBackups,
  defaultMaxLogBytes,
  rotateLogBySize,
} from "../../../src/voice/service-log";

describe("rotateLogBySize (injected filesystem)", () => {
  const log = "/logs/voice.log";

  it("leaves a missing or small file untouched", () => {
    const rename = jest.fn();
    const remove = jest.fn();

    expect(
      rotateLogBySize(log, { maxBytes: 10 }, {
        exists: () => false,
        size: () => 0,
        rename,
        remove,
      })
    ).toBe(false);

    expect(
      rotateLogBySize(log, { maxBytes: 10 }, {
        exists: () => true,
        size: () => 10,
        rename,
        remove,
      })
    ).toBe(false);

    expect(rename).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("shifts backups before renaming the active file", () => {
    const existing = new Set([log, `${log}.1`, `${log}.2`]);
    const rename = jest.fn();
    const remove = jest.fn();

    const rotated = rotateLogBySize(
      log,
      { maxBytes: 50, backups: 3 },
      {
        exists: (path) => existing.has(path),
        size: () => 100,
        rename,
        remove,
      }
    );

    expect(rotated).toBe(true);
    expect(remove).toHaveBeenCalledWith(`${log}.3`);
    expect(rename.mock.calls).toEqual([
      [`${log}.2`, `${log}.3`],
      [`${log}.1`, `${log}.2`],
      [log, `${log}.1`],
    ]);
  });

  it("skips backup slots that do not exist", () => {
    const existing = new Set([log, `${log}.1`]);
    const rename = jest.fn();

    rotateLogBySize(
      log,
      { maxBytes: 50, backups: 3 },
      { exists: (path) => existing.has(path), size: () => 100, rename, remove: jest.fn() }
    );

    expect(rename.mock.calls).toEqual([
      [`${log}.1`, `${log}.2`],
      [log, `${log}.1`],
    ]);
  });

  it("deletes the active file when no backups are kept", () => {
    const remove = jest.fn();
    const rename = jest.fn();

    const rotated = rotateLogBySize(
      log,
      { maxBytes: 50, backups: 0 },
      { exists: () => true, size: () => 100, rename, remove }
    );

    expect(rotated).toBe(true);
    expect(remove).toHaveBeenCalledWith(log);
    expect(rename).not.toHaveBeenCalled();
  });

  it("treats an unreadable size as no rotation", () => {
    expect(
      rotateLogBySize(log, { maxBytes: 50 }, {
        exists: () => true,
        size: () => {
          throw new Error("EACCES");
        },
        rename: jest.fn(),
        remove: jest.fn(),
      })
    ).toBe(false);
  });
});

describe("RotatingLogWriter", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "voice-log-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("rotates before a write that would exceed maxBytes and shifts backups", () => {
    const file = join(directory, "voice.log");
    const writer = new RotatingLogWriter(file, { maxBytes: 8, backups: 2 });

    writer.write("abcdef");
    expect(readFileSync(file, "utf8")).toBe("abcdef");

    writer.write("ghij");
    expect(readFileSync(file, "utf8")).toBe("ghij");
    expect(readFileSync(`${file}.1`, "utf8")).toBe("abcdef");

    writer.write("klm");
    expect(readFileSync(file, "utf8")).toBe("ghijklm");

    writer.write("nopq");
    expect(readFileSync(file, "utf8")).toBe("nopq");
    expect(readFileSync(`${file}.1`, "utf8")).toBe("ghijklm");
    expect(readFileSync(`${file}.2`, "utf8")).toBe("abcdef");
    expect(existsSync(`${file}.3`)).toBe(false);
  });

  it("formats console-style lines with a trailing newline", () => {
    const file = join(directory, "voice.log");
    const writer = new RotatingLogWriter(file);

    writer.line("hello %s", "world");

    expect(readFileSync(file, "utf8")).toBe("hello world\n");
  });

  it("redirects console output to the log and restores it", () => {
    const file = join(directory, "voice.log");
    const writer = new RotatingLogWriter(file);
    const originalLog = console.log;
    const originalError = console.error;

    const restore = writer.redirectConsole();
    try {
      expect(console.log).not.toBe(originalLog);
      console.log("to-log");
      console.error("error-log");
    } finally {
      restore();
    }

    expect(console.log).toBe(originalLog);
    expect(console.error).toBe(originalError);
    const contents = readFileSync(file, "utf8");
    expect(contents).toContain("to-log\n");
    expect(contents).toContain("error-log\n");
  });
});

describe("log defaults", () => {
  it("exposes a 5 MiB threshold and three backups", () => {
    expect(defaultMaxLogBytes).toBe(5 * 1024 * 1024);
    expect(defaultLogBackups).toBe(3);
  });
});
