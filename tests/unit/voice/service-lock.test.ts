import { dirname } from "node:path";
import { ValidationError } from "@decaf-ts/db-decorators";
import {
  acquireInstanceLock,
  isProcessAlive,
  readInstancePid,
  type InstanceLockDependencies,
} from "../../../src/voice/service-lock";

const pidFile = "/tmp/for-os-lock-test/voice.pid";

type LockHarness = {
  files: Map<string, string>;
  writes: Array<{ path: string; data: string; mode?: number }>;
  dirs: Array<{ path: string; mode?: number }>;
  seams: InstanceLockDependencies;
};

function lockHarness(initial?: string): LockHarness {
  const files = new Map<string, string>();
  if (initial !== undefined) files.set(pidFile, initial);
  const writes: LockHarness["writes"] = [];
  const dirs: LockHarness["dirs"] = [];
  return {
    files,
    writes,
    dirs,
    seams: {
      pidFile,
      readFile: (path) => {
        const value = files.get(path);
        if (value === undefined) throw new Error(`ENOENT: ${path}`);
        return value;
      },
      writeFile: (path, data, mode) => {
        files.set(path, data);
        writes.push({ path, data, mode });
      },
      removeFile: (path) => {
        files.delete(path);
      },
      ensureDir: (path, mode) => {
        dirs.push({ path, mode });
      },
    },
  };
}

describe("acquireInstanceLock", () => {
  it("refuses a second process when the recorded PID is alive", () => {
    const harness = lockHarness("1234\n");
    const isAlive = jest.fn(() => true);

    let error: unknown;
    try {
      acquireInstanceLock({ ...harness.seams, pid: 999, isAlive });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("already running (pid 1234)");
    expect(isAlive).toHaveBeenCalledWith(1234);
    expect(harness.writes).toHaveLength(0);
  });

  it("reclaims a stale lock whose PID is no longer alive", () => {
    const harness = lockHarness("1234\n");
    const isAlive = jest.fn(() => false);

    const lock = acquireInstanceLock({ ...harness.seams, pid: 999, isAlive });

    expect(lock.pid).toBe(999);
    expect(lock.file).toBe(pidFile);
    expect(isAlive).toHaveBeenCalledWith(1234);
    expect(harness.writes).toEqual([{ path: pidFile, data: "999\n", mode: 0o600 }]);
    expect(harness.dirs).toEqual([{ path: dirname(pidFile), mode: 0o700 }]);
  });

  it("accepts an existing lock that already records this PID", () => {
    const harness = lockHarness("999\n");
    const isAlive = jest.fn(() => true);

    const lock = acquireInstanceLock({ ...harness.seams, pid: 999, isAlive });

    expect(lock.pid).toBe(999);
    expect(harness.writes).toHaveLength(1);
  });

  it("treats a malformed lock file as stale", () => {
    const harness = lockHarness("not-a-pid\n");

    const lock = acquireInstanceLock({
      ...harness.seams,
      pid: 999,
      isAlive: () => true,
    });

    expect(lock.pid).toBe(999);
    expect(harness.files.get(pidFile)).toBe("999\n");
  });

  it("writes the lock when the file does not exist yet", () => {
    const harness = lockHarness();

    const lock = acquireInstanceLock({
      ...harness.seams,
      pid: 999,
      isAlive: () => true,
    });

    expect(lock.pid).toBe(999);
    expect(harness.files.get(pidFile)).toBe("999\n");
  });
});

describe("InstanceLock.release", () => {
  it("is idempotent and removes only its own lock", () => {
    const harness = lockHarness();
    const lock = acquireInstanceLock({ ...harness.seams, pid: 111, isAlive: () => true });

    lock.release();
    lock.release();

    expect(harness.files.has(pidFile)).toBe(false);
  });

  it("does not remove a lock that now records another PID", () => {
    const harness = lockHarness();
    const lock = acquireInstanceLock({ ...harness.seams, pid: 111, isAlive: () => true });

    harness.files.set(pidFile, "222\n");
    lock.release();

    expect(harness.files.get(pidFile)).toBe("222\n");
  });
});

describe("readInstancePid", () => {
  it("parses plain-text PID contents", () => {
    expect(readInstancePid(pidFile, () => " 4321\n")).toBe(4321);
  });

  it("returns undefined for malformed, zero, or missing files", () => {
    expect(readInstancePid(pidFile, () => "abc")).toBeUndefined();
    expect(readInstancePid(pidFile, () => "0")).toBeUndefined();
    expect(
      readInstancePid(pidFile, () => {
        throw new Error("ENOENT");
      })
    ).toBeUndefined();
  });
});

describe("isProcessAlive", () => {
  it("recognizes the current process", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("rejects invalid PIDs without probing", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-5)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
  });
});
