import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ValidationError } from "@decaf-ts/db-decorators";
import { parseConfig, type Config } from "../../../src/voice/config";
import type { RecordingSession } from "../../../src/voice/engine-types";
import type { KeyboardEventLike } from "../../../src/voice/hotkey";
import type { EngineRuntime } from "../../../src/voice/runtime";
import { runVoiceService } from "../../../src/voice/service";
import { acquireInstanceLock } from "../../../src/voice/service-lock";

const triggerKeycode = 57;

const signalBaseline = new Set<unknown>([
  ...process.listeners("SIGINT"),
  ...process.listeners("SIGTERM"),
]);

function voiceConfig(argv: string[] = []): Config {
  const config = parseConfig(argv, {}, "linux");
  if (!config) throw new Error("expected a resolved voice config");
  return config;
}

function fakeRuntime(): EngineRuntime {
  return {
    platform: "linux",
    env: {},
    run: async () => ({ stdout: "", stderr: "", code: 0 }),
    probeCommand: () => true,
    makeTempDir: async (prefix) => `/tmp/${prefix}service-lifecycle`,
    readTextFile: async () => "",
    fileExists: async () => false,
    remove: async () => undefined,
    removeSync: () => undefined,
    onExit: () => undefined,
    sweepTempDirs: async () => 0,
    hashFile: async () => ({ size: 0, sha256: "" }),
    now: () => 1_700_000_000_000,
    sleep: async () => undefined,
  };
}

function fakeEngine(session: RecordingSession = { startedAt: 1_700_000_000_000 }) {
  return {
    id: "voxtype" as const,
    label: "Voxtype",
    summary: "fake engine for service lifecycle tests",
    platforms: ["linux"] as NodeJS.Platform[],
    probe: jest.fn(async () => ({ available: true, detail: "fake ready" })),
    prepare: jest.fn(async () => undefined),
    start: jest.fn(async () => session),
    stop: jest.fn(async () => undefined),
    transcript: jest.fn(async () => ({ text: "hello" })),
    cleanup: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
  };
}

function fakeUiohook() {
  const listeners: {
    keydown: Array<(event: KeyboardEventLike) => void>;
    keyup: Array<(event: KeyboardEventLike) => void>;
  } = { keydown: [], keyup: [] };
  const hooks = {
    on: jest.fn((event: "keydown" | "keyup", listener: (e: KeyboardEventLike) => void) => {
      listeners[event].push(listener);
    }),
    start: jest.fn(),
    stop: jest.fn(),
  };
  return {
    module: { uIOhook: hooks, UiohookKey: { Space: triggerKeycode } },
    hooks,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 50; index++) await Promise.resolve();
}

function newSignalHandler(signal: "SIGINT" | "SIGTERM"): (() => void) | undefined {
  const handlers = process
    .listeners(signal)
    .filter((listener) => !signalBaseline.has(listener));
  return handlers[handlers.length - 1] as (() => void) | undefined;
}

afterEach(() => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalBaseline.has(listener)) {
        process.removeListener(signal, listener as (...args: unknown[]) => void);
      }
    }
  }
  jest.restoreAllMocks();
});

describe("managed voice lifecycle (hermetic)", () => {
  it("reaches ready, stops on SIGTERM and disposes the engine exactly once", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const engine = fakeEngine();
    const uiohook = fakeUiohook();

    const running = runVoiceService(voiceConfig(), "linux", {}, {
      engine,
      runtime: fakeRuntime(),
      loadUiohook: async () => uiohook.module,
    });
    await settle();

    expect(logSpy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n")).toContain(
      "Ready: Ctrl+Shift+Space (toggle) via Voxtype"
    );

    const stop = newSignalHandler("SIGTERM");
    expect(stop).toBeDefined();
    stop?.();
    await running;

    expect(uiohook.hooks.stop).toHaveBeenCalledTimes(1);
    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.dispose).toHaveBeenCalledTimes(1);
  });

  it("refuses a second start while the lock is held and hooks once after release", () => {
    const directory = mkdtempSync(join(tmpdir(), "voice-lifecycle-"));
    const pidFile = join(directory, "voice.pid");
    const hookedPids: number[] = [];

    const start = (pid: number) => {
      const lock = acquireInstanceLock({ pidFile, pid, isAlive: () => true });
      hookedPids.push(pid);
      return lock;
    };

    try {
      const first = start(1111);
      expect(hookedPids).toEqual([1111]);

      let error: unknown;
      try {
        start(2222);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toContain("already running (pid 1111)");
      expect(hookedPids).toEqual([1111]);

      first.release();
      const next = start(3333);
      expect(hookedPids).toEqual([1111, 3333]);

      next.release();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
