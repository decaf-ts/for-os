import { InternalError } from "@decaf-ts/db-decorators";
import { parseConfig, type Config } from "../../../src/voice/config";
import type { RecordingSession } from "../../../src/voice/engine-types";
import type { KeyboardEventLike } from "../../../src/voice/hotkey";
import { pasteTranscript, type RunCommand } from "../../../src/voice/output";
import type { EngineRuntime } from "../../../src/voice/runtime";
import { runVoiceService } from "../../../src/voice/service";

jest.mock("../../../src/voice/output", () => {
  const actual = jest.requireActual("../../../src/voice/output");
  return { ...actual, pasteTranscript: jest.fn() };
});

const pasteMock = pasteTranscript as unknown as jest.Mock;

const triggerKeycode = 57;

const signalBaseline = new Set<unknown>([
  ...process.listeners("SIGINT"),
  ...process.listeners("SIGTERM"),
]);

type Call = { name: string; args: string[]; input?: string };
type RunFake = { calls: Call[]; run: RunCommand & jest.Mock };

function runFake(
  handler: (name: string, args: string[], input?: string) => string = (name, args) =>
    name === "xdotool" && args[0] === "getwindowclassname" ? "gnome-terminal\n" : "42\n"
): RunFake {
  const calls: Call[] = [];
  const run = jest.fn((name: string, args: string[], input?: string) => {
    calls.push({ name, args, input });
    return handler(name, args, input);
  });
  return { calls, run: run as RunCommand & jest.Mock };
}

type EngineFake = {
  id: "voxtype";
  label: string;
  summary: string;
  platforms: NodeJS.Platform[];
  probe: jest.Mock;
  prepare: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
  transcript: jest.Mock;
  cleanup: jest.Mock;
  dispose: jest.Mock;
};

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
    makeTempDir: async (prefix) => `/tmp/${prefix}service-test`,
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

function fakeEngine(
  session: RecordingSession = { startedAt: 1_700_000_000_000 }
): EngineFake {
  return {
    id: "voxtype",
    label: "Voxtype",
    summary: "fake engine for service tests",
    platforms: ["linux"],
    probe: jest.fn(async () => ({ available: true, detail: "fake ready" })),
    prepare: jest.fn(async () => undefined),
    start: jest.fn(async () => session),
    stop: jest.fn(async () => undefined),
    transcript: jest.fn(async () => ({ text: "hello" })),
    cleanup: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
  };
}

type UiohookFake = {
  module: {
    uIOhook: {
      on: jest.Mock;
      start: jest.Mock;
      stop: jest.Mock;
    };
    UiohookKey: Record<string, number>;
  };
  hooks: { on: jest.Mock; start: jest.Mock; stop: jest.Mock };
  listeners: {
    keydown: Array<(event: KeyboardEventLike) => void>;
    keyup: Array<(event: KeyboardEventLike) => void>;
  };
  press: (overrides?: Partial<KeyboardEventLike>) => void;
  release: (overrides?: Partial<KeyboardEventLike>) => void;
};

function fakeUiohook(): UiohookFake {
  const listeners: UiohookFake["listeners"] = { keydown: [], keyup: [] };
  const hooks = {
    on: jest.fn((event: "keydown" | "keyup", listener: (e: KeyboardEventLike) => void) => {
      listeners[event].push(listener);
    }),
    start: jest.fn(),
    stop: jest.fn(),
  };
  const event = (overrides: Partial<KeyboardEventLike> = {}): KeyboardEventLike => ({
    keycode: triggerKeycode,
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    ...overrides,
  });
  return {
    module: { uIOhook: hooks, UiohookKey: { Space: triggerKeycode } },
    hooks,
    listeners,
    press: (overrides = {}) => {
      for (const listener of listeners.keydown.slice()) listener(event(overrides));
    },
    release: (overrides = {}) => {
      for (const listener of listeners.keyup.slice()) listener(event(overrides));
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 50; index++) await Promise.resolve();
}

async function boot(
  config: Config,
  engine: EngineFake = fakeEngine(),
  uiohook: UiohookFake = fakeUiohook(),
  run: RunCommand = runFake().run
) {
  const running = runVoiceService(config, "linux", {}, {
    engine,
    runtime: fakeRuntime(),
    loadUiohook: async () => uiohook.module,
    run,
  });
  await settle();
  return { running, engine, uiohook };
}

async function shutdown(running: Promise<void>): Promise<void> {
  const listeners = process
    .listeners("SIGINT")
    .filter((listener) => !signalBaseline.has(listener));
  const handler = listeners[listeners.length - 1];
  if (!handler) throw new Error("voice service did not register a SIGINT handler");
  (handler as () => void)();
  await running;
}

function callOrder(mock: jest.Mock): number {
  return mock.mock.invocationCallOrder[0];
}

let logSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  pasteMock.mockReset();
  pasteMock.mockResolvedValue("hello");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  jest.useRealTimers();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalBaseline.has(listener)) {
        process.removeListener(signal, listener as (...args: unknown[]) => void);
      }
    }
  }
});

describe("runVoiceService startup", () => {
  it("probes and prepares the engine before arming the hook", async () => {
    const { running, engine, uiohook } = await boot(voiceConfig());

    expect(engine.probe).toHaveBeenCalledTimes(1);
    expect(engine.prepare).toHaveBeenCalledTimes(1);
    expect(uiohook.hooks.start).toHaveBeenCalledTimes(1);
    expect(engine.probe.mock.invocationCallOrder[0]).toBeLessThan(
      engine.prepare.mock.invocationCallOrder[0]
    );
    expect(engine.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      uiohook.hooks.start.mock.invocationCallOrder[0]
    );

    await shutdown(running);
  });

  it("rejects an unavailable engine without preparing or loading the hook", async () => {
    const engine = fakeEngine();
    engine.probe.mockResolvedValue({
      available: false,
      detail: "ffmpeg is not on PATH",
    });
    const loader = jest.fn(async () => fakeUiohook().module);

    const running = runVoiceService(voiceConfig(), "linux", {}, {
      engine,
      runtime: fakeRuntime(),
      loadUiohook: loader,
    });
    const error = await running.then(
      () => undefined,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toContain(
      'Voice engine "voxtype" is unavailable: ffmpeg is not on PATH'
    );
    expect(engine.prepare).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
  });

  it("rejects when the global hook cannot start and disposes the engine", async () => {
    const engine = fakeEngine();
    const uiohook = fakeUiohook();
    uiohook.hooks.start.mockImplementation(() => {
      throw new Error("uiohook failed");
    });

    const running = runVoiceService(voiceConfig(), "linux", {}, {
      engine,
      runtime: fakeRuntime(),
      loadUiohook: async () => uiohook.module,
    });
    const error = await running.then(
      () => undefined,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toContain("uiohook failed");
    expect(engine.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("runVoiceService toggle mode", () => {
  it("starts on keydown, ignores keyup, and stops with paste on the next keydown", async () => {
    const session = { startedAt: 1_700_000_000_000 };
    const { running, engine, uiohook } = await boot(
      voiceConfig(["--mode", "toggle"]),
      fakeEngine(session)
    );

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);
    expect(engine.stop).not.toHaveBeenCalled();

    uiohook.release();
    await settle();
    expect(engine.stop).not.toHaveBeenCalled();

    uiohook.press();
    await settle();

    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(engine.stop).toHaveBeenCalledWith(expect.anything(), session);
    expect(engine.transcript).toHaveBeenCalledTimes(1);
    expect(engine.cleanup).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ mode: "toggle" }),
      {
        targetWindow: {
          platform: "linux",
          id: "42",
          className: "gnome-terminal",
        },
      }
    );

    await shutdown(running);
  });

  it("ignores a keydown whose modifiers do not match the configured hotkey", async () => {
    const { running, engine, uiohook } = await boot(voiceConfig());

    uiohook.press({ shiftKey: false });
    uiohook.press({ altKey: true });
    uiohook.press({ keycode: 30 });
    await settle();

    expect(engine.start).not.toHaveBeenCalled();

    await shutdown(running);
  });

  it("does not start a second recording when the engine is still starting", async () => {
    const startGate = deferred<RecordingSession>();
    const engine = fakeEngine();
    engine.start.mockReturnValue(startGate.promise);
    const { running, uiohook } = await boot(voiceConfig(), engine);

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);

    uiohook.release();
    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);

    startGate.resolve({ startedAt: 1_700_000_000_000 });
    await settle();
    uiohook.press();
    await settle();
    expect(engine.stop).toHaveBeenCalledTimes(1);

    await shutdown(running);
  });

  it("serializes two queued starts so only one recording begins", async () => {
    const { running, engine, uiohook } = await boot(voiceConfig());

    uiohook.press();
    uiohook.release();
    uiohook.press();
    await settle();

    expect(engine.start).toHaveBeenCalledTimes(1);

    await shutdown(running);
  });
});

describe("runVoiceService target locking", () => {
  it("captures the focused window in start() before the engine starts and forwards it to the paste", async () => {
    const capture = runFake();
    const { running, engine, uiohook } = await boot(
      voiceConfig(["--mode", "toggle"]),
      fakeEngine(),
      fakeUiohook(),
      capture.run
    );

    uiohook.press();
    await settle();

    expect(engine.start).toHaveBeenCalledTimes(1);
    expect(capture.calls).toEqual([
      { name: "xdotool", args: ["getactivewindow"], input: undefined },
      { name: "xdotool", args: ["getwindowclassname", "42"], input: undefined },
    ]);
    expect(capture.run.mock.invocationCallOrder.at(-1)).toBeLessThan(
      engine.start.mock.invocationCallOrder[0]
    );

    uiohook.release();
    uiohook.press();
    await settle();

    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ targetLock: true }),
      {
        targetWindow: {
          platform: "linux",
          id: "42",
          className: "gnome-terminal",
        },
      }
    );
    // The stop/paste path must reuse the handle captured at start, not re-capture.
    expect(capture.calls).toHaveLength(2);

    await shutdown(running);
  });

  it("performs no capture with --no-target-lock and pastes unlocked", async () => {
    const capture = runFake();
    const { running, engine, uiohook } = await boot(
      voiceConfig(["--mode", "toggle", "--no-target-lock"]),
      fakeEngine(),
      fakeUiohook(),
      capture.run
    );

    uiohook.press();
    await settle();

    expect(engine.start).toHaveBeenCalledTimes(1);
    expect(capture.run).not.toHaveBeenCalled();

    uiohook.release();
    uiohook.press();
    await settle();

    expect(pasteMock).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ targetLock: false }),
      { targetWindow: undefined }
    );

    await shutdown(running);
  });

  it("warns and keeps recording plus pasting unlocked when capture fails", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const capture = runFake(() => {
      throw new Error("xdotool: unable to open display");
    });

    try {
      const { running, engine, uiohook } = await boot(
        voiceConfig(["--mode", "toggle"]),
        fakeEngine(),
        fakeUiohook(),
        capture.run
      );

      uiohook.press();
      await settle();

      expect(engine.start).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "Could not lock the paste target window; pasting into the focused window:",
        "xdotool: unable to open display"
      );

      uiohook.release();
      uiohook.press();
      await settle();

      expect(engine.stop).toHaveBeenCalledTimes(1);
      expect(engine.cleanup).toHaveBeenCalledTimes(1);
      expect(pasteMock).toHaveBeenCalledWith(
        "hello",
        expect.objectContaining({ targetLock: true }),
        { targetWindow: undefined }
      );

      await shutdown(running);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("runVoiceService hold mode", () => {
  it("records between keydown and keyup and restarts on the next press", async () => {
    const { running, engine, uiohook } = await boot(
      voiceConfig(["--mode", "hold"])
    );

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);

    uiohook.release();
    await settle();
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledTimes(1);

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(2);

    await shutdown(running);
  });
});

describe("runVoiceService recording cap", () => {
  it("force-stops the recording at maxSeconds", async () => {
    jest.useFakeTimers();
    const { running, engine, uiohook } = await boot(
      voiceConfig(["--mode", "toggle", "--max-seconds", "2"])
    );

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);
    expect(engine.stop).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1999);
    expect(engine.stop).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    await settle();
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(engine.transcript).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledTimes(1);

    await shutdown(running);
  });
});

describe("runVoiceService transcription outcomes", () => {
  it("skips pasting when the engine reports audio that is too short", async () => {
    const engine = fakeEngine();
    engine.transcript.mockResolvedValue({ text: "", skipReason: "too-short" });
    const { running, uiohook } = await boot(voiceConfig(), engine);

    uiohook.press();
    await settle();
    uiohook.release();
    uiohook.press();
    await settle();

    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(engine.cleanup).toHaveBeenCalledTimes(1);
    expect(pasteMock).not.toHaveBeenCalled();
    expect(
      logSpy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n")
    ).toContain("Audio too short; nothing pasted.");

    await shutdown(running);
  });

  it("logs and still cleans up when transcription fails", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const engine = fakeEngine();
    engine.transcript.mockRejectedValue(new Error("model unloaded"));
    const { running, uiohook } = await boot(voiceConfig(), engine);

    uiohook.press();
    await settle();
    uiohook.release();
    uiohook.press();
    await settle();

    expect(pasteMock).not.toHaveBeenCalled();
    expect(engine.cleanup).toHaveBeenCalledTimes(1);
    expect(
      errorSpy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n")
    ).toContain("Recording, transcription, or paste failed");

    errorSpy.mockRestore();
    await shutdown(running);
  });

  it("logs only a bounded preview of the pasted transcript (F4 transcript hygiene)", async () => {
    const longText = "a".repeat(200);
    pasteMock.mockResolvedValue(longText);
    const { running, uiohook } = await boot(voiceConfig());

    uiohook.press();
    await settle();
    uiohook.release();
    uiohook.press();
    await settle();

    expect(pasteMock).toHaveBeenCalledTimes(1);
    const logged = logSpy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n");
    expect(logged).toContain(
      `Pasted to the focused window (not submitted): ${"a".repeat(80)}… (200 characters total)`
    );
    expect(logged).not.toContain("a".repeat(120));

    await shutdown(running);
  });

  it("logs a short transcript in full (within the preview bound)", async () => {
    pasteMock.mockResolvedValue("hello world");
    const { running, uiohook } = await boot(voiceConfig());

    uiohook.press();
    await settle();
    uiohook.release();
    uiohook.press();
    await settle();

    const logged = logSpy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n");
    expect(logged).toContain(
      "Pasted to the focused window (not submitted): hello world"
    );

    await shutdown(running);
  });
});

describe("runVoiceService shutdown", () => {
  it("finalizes an active recording, cleans up and disposes the engine", async () => {
    const session = { startedAt: 1_700_000_000_000 };
    const { running, engine, uiohook } = await boot(
      voiceConfig(),
      fakeEngine(session)
    );

    uiohook.press();
    await settle();
    expect(engine.start).toHaveBeenCalledTimes(1);

    await shutdown(running);

    expect(uiohook.hooks.stop).toHaveBeenCalledTimes(1);
    expect(engine.stop).toHaveBeenCalledWith(expect.anything(), session);
    expect(engine.cleanup).toHaveBeenCalledWith(expect.anything(), session);
    expect(engine.dispose).toHaveBeenCalledTimes(1);
    expect(pasteMock).not.toHaveBeenCalled();
    expect(callOrder(engine.stop)).toBeLessThan(callOrder(engine.cleanup));
    expect(callOrder(engine.cleanup)).toBeLessThan(callOrder(engine.dispose));
  });

  it("ignores hotkeys after shutdown has begun", async () => {
    const { running, engine, uiohook } = await boot(voiceConfig());

    await shutdown(running);
    uiohook.press();
    uiohook.release();
    await settle();

    expect(engine.start).not.toHaveBeenCalled();
  });
});
