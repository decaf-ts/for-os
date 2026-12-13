import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { parseConfig, type Config } from "../../../src/voice/config";
import type {
  EngineContext,
  RecordingSession,
  Transcript,
} from "../../../src/voice/engine-types";
import { VOICE_WHISTLE_MODEL } from "../../../src/voice/integrity-verify";
import { inputArgs, NativeEngine } from "../../../src/voice/engines/native";
import { loadOptionalModule } from "../../../src/voice/optional";
import type { CommandResult, EngineRuntime } from "../../../src/voice/runtime";
import { inputArgs as serviceInputArgs } from "../../../src/voice/service";

jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process");
  return { ...actual, spawn: jest.fn() };
});

jest.mock("node:fs/promises", () => {
  const actual = jest.requireActual("node:fs/promises");
  return { ...actual, stat: jest.fn() };
});

jest.mock("../../../src/voice/optional", () => ({
  loadOptionalModule: jest.fn(),
}));

const spawnMock = spawn as unknown as jest.Mock;
const statMock = stat as unknown as jest.Mock;
const loadModuleMock = loadOptionalModule as unknown as jest.Mock;

const tempDir = "/tmp/with-ai-native-test";
const recordingFile = join(tempDir, "voice.wav");

type Listener = (value: unknown) => void;

class FakeChild {
  exitCode: number | null = null;
  killed = false;
  readonly stdinWrites: string[] = [];
  readonly stderrListeners: Listener[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  readonly stdin = {
    writable: true,
    write: jest.fn((chunk: string, callback?: (error?: Error) => void) => {
      this.stdinWrites.push(String(chunk));
      callback?.();
      return true;
    }),
  };

  readonly stderr = {
    setEncoding: jest.fn(),
    on: jest.fn((_event: string, listener: Listener) => {
      this.stderrListeners.push(listener);
    }),
  };

  readonly once = jest.fn((event: string, listener: Listener) => {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  });

  readonly kill = jest.fn(() => {
    this.killed = true;
    return true;
  });

  emit(event: "error" | "close", value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value);
  }

  emitStderr(chunk: string): void {
    for (const listener of this.stderrListeners) listener(chunk);
  }
}

function voiceConfig(
  overrides: Partial<Config> = {},
  platform: NodeJS.Platform = "linux"
): Config {
  const base = parseConfig([], {}, platform);
  if (!base) throw new Error("expected a resolved voice config");
  return { ...base, ...overrides };
}

function fakeRuntime(
  options: {
    run?: (name: string, args: readonly string[]) => Promise<CommandResult>;
    probeCommand?: (name: string) => boolean;
    directory?: string;
    hashFile?: (path: string) => Promise<{ size: number; sha256: string }>;
  } = {}
) {
  const calls: Array<{ name: string; args: readonly string[] }> = [];
  const removed: Array<{ path: string; options?: { recursive?: boolean } }> = [];
  const syncRemoved: Array<{ path: string; options?: { recursive?: boolean } }> = [];
  const exitHooks: Array<() => void> = [];
  const sweeps: Array<{ prefix: string; olderThanMs: number }> = [];
  const probed: string[] = [];
  const directory = options.directory ?? tempDir;
  let clock = 1_700_000_000_000;

  const runtime: EngineRuntime = {
    platform: "linux",
    env: {},
    run: async (name, args) => {
      calls.push({ name, args: [...args] });
      return options.run
        ? options.run(name, args)
        : { stdout: "", stderr: "", code: 0 };
    },
    probeCommand: (name) => {
      probed.push(name);
      return options.probeCommand ? options.probeCommand(name) : true;
    },
    makeTempDir: async () => directory,
    readTextFile: async () => "",
    fileExists: async () => false,
    remove: async (path, removeOptions) => {
      removed.push({ path, options: removeOptions });
    },
    removeSync: (path, removeOptions) => {
      syncRemoved.push({ path, options: removeOptions });
    },
    onExit: (hook) => {
      exitHooks.push(hook);
    },
    sweepTempDirs: async (prefix, olderThanMs) => {
      sweeps.push({ prefix, olderThanMs });
      return 0;
    },
    hashFile:
      options.hashFile ??
      (async () => ({
        size: VOICE_WHISTLE_MODEL.size,
        sha256: VOICE_WHISTLE_MODEL.sha256,
      })),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };

  return { runtime, calls, removed, syncRemoved, exitHooks, sweeps, probed, directory };
}

function contextFor(runtime: EngineRuntime, config = voiceConfig()): EngineContext {
  return { config, platform: "linux", env: {}, runtime };
}

function cactusModel() {
  const model = {
    transcribe: jest.fn(async (): Promise<{ text: string }> => ({ text: "hello" })),
    close: jest.fn(),
  };
  const cactus = {
    downloadModel: jest.fn(async () => "/models/whistle"),
    createWhistle: jest.fn(async () => model),
  };
  loadModuleMock.mockResolvedValue(cactus);
  return { model, cactus };
}

function pendingSession(overrides: Partial<RecordingSession> = {}): RecordingSession {
  return {
    startedAt: 1_700_000_000_000,
    directory: tempDir,
    file: recordingFile,
    ...overrides,
  } as RecordingSession;
}

let logSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  statMock.mockReset();
  spawnMock.mockReset();
  loadModuleMock.mockReset();
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  jest.useRealTimers();
});

describe("native engine inputArgs", () => {
  it("selects the pulse default device", () => {
    expect(
      inputArgs(voiceConfig({ backend: "pulse", device: undefined }))
    ).toEqual(["-f", "pulse", "-i", "default"]);
  });

  it("selects the alsa default device", () => {
    expect(
      inputArgs(voiceConfig({ backend: "alsa", device: undefined }))
    ).toEqual(["-f", "alsa", "-i", "default"]);
  });

  it("selects the first AVFoundation device", () => {
    expect(
      inputArgs(voiceConfig({ backend: "avfoundation", device: undefined }))
    ).toEqual(["-f", "avfoundation", "-i", ":0"]);
  });

  it("uses an explicit device for non-dshow backends", () => {
    expect(
      inputArgs(voiceConfig({ backend: "pulse", device: "hw:1" }))
    ).toEqual(["-f", "pulse", "-i", "hw:1"]);
  });

  it("rejects dshow without a device", () => {
    expect(() =>
      inputArgs(voiceConfig({ backend: "dshow", device: undefined }))
    ).toThrow(ValidationError);
    expect(() =>
      inputArgs(voiceConfig({ backend: "dshow", device: undefined }))
    ).toThrow(/dshow requires --device/);
  });

  it("prefixes a dshow device name with audio=", () => {
    expect(
      inputArgs(voiceConfig({ backend: "dshow", device: "USB Microphone" }))
    ).toEqual(["-f", "dshow", "-i", "audio=USB Microphone"]);
  });

  it("does not double-prefix a dshow device that already says audio=", () => {
    expect(
      inputArgs(voiceConfig({ backend: "dshow", device: "audio=USB Microphone" }))
    ).toEqual(["-f", "dshow", "-i", "audio=USB Microphone"]);
  });

  it("stays reachable through the service re-export", () => {
    expect(serviceInputArgs).toBe(inputArgs);
  });
});

describe("NativeEngine probe", () => {
  it("reports unsupported platforms before checking ffmpeg", async () => {
    const { runtime, probed } = fakeRuntime();
    const availability = await new NativeEngine().probe({
      ...contextFor(runtime),
      platform: "freebsd",
    });

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/not supported on freebsd/);
    expect(probed).toEqual([]);
  });

  it("reports install guidance when ffmpeg is missing", async () => {
    const { runtime } = fakeRuntime({ probeCommand: () => false });
    const availability = await new NativeEngine().probe(contextFor(runtime));

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/ffmpeg is not on PATH/);
    expect(availability.detail).toMatch(/voice:install/);
  });

  it("reports availability and the local-model install step when ffmpeg exists", async () => {
    const { runtime, probed } = fakeRuntime({ probeCommand: () => true });
    const availability = await new NativeEngine().probe(contextFor(runtime));

    expect(availability.available).toBe(true);
    expect(availability.detail).toMatch(/ffmpeg found/);
    expect(availability.detail).toMatch(/cactus-needle/);
    expect(availability.detail).toMatch(/voice:install/);
    expect(probed).toEqual(["ffmpeg"]);
  });
});

describe("NativeEngine prepare", () => {
  it("verifies ffmpeg and loads the Whistle model only once", async () => {
    const { cactus, model } = cactusModel();
    const { runtime, calls } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);

    await engine.prepare(context);
    await engine.prepare(context);

    expect(calls).toEqual([
      { name: "ffmpeg", args: ["-version"] },
      { name: "ffmpeg", args: ["-version"] },
    ]);
    expect(cactus.downloadModel).toHaveBeenCalledWith({ model: "whistle" });
    expect(cactus.createWhistle).toHaveBeenCalledWith({
      modelPath: "/models/whistle",
    });
    expect(loadModuleMock).toHaveBeenCalledWith("cactus-needle");
    expect(loadModuleMock).toHaveBeenCalledTimes(1);
    expect(cactus.downloadModel).toHaveBeenCalledTimes(1);
    expect(cactus.createWhistle).toHaveBeenCalledTimes(1);
    expect(model.transcribe).not.toHaveBeenCalled();
  });

  it("sweeps stale recording directories once per engine before probing ffmpeg", async () => {
    cactusModel();
    const { runtime, calls, sweeps } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);

    await engine.prepare(context);
    await engine.prepare(context);

    expect(sweeps).toEqual([
      { prefix: "with-ai-voice-", olderThanMs: 24 * 60 * 60 * 1000 },
    ]);
    expect(sweeps[0].olderThanMs).toBeGreaterThan(30_000);
    expect(calls[0]).toEqual({ name: "ffmpeg", args: ["-version"] });
  });

  it("re-verifies the downloaded Whistle model against the pinned artifact before createWhistle", async () => {
    const { cactus } = cactusModel();
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);

    await engine.prepare(context);

    expect(cactus.downloadModel).toHaveBeenCalledWith({ model: "whistle" });
    expect(cactus.createWhistle).toHaveBeenCalledWith({
      modelPath: "/models/whistle",
    });
  });

  it("fails closed when the downloaded Whistle model does not match the pin", async () => {
    const { cactus } = cactusModel();
    const { runtime } = fakeRuntime({
      hashFile: async () => ({ size: 1, sha256: "0".repeat(64) }),
    });

    await expect(new NativeEngine().prepare(contextFor(runtime))).rejects.toThrow(
      /Whistle model integrity check failed/
    );
    expect(cactus.createWhistle).not.toHaveBeenCalled();
  });

  it("rejects dshow without a device before starting ffmpeg", async () => {
    cactusModel();
    const { runtime, calls } = fakeRuntime();
    const context = contextFor(
      runtime,
      voiceConfig({ backend: "dshow", device: undefined })
    );

    await expect(new NativeEngine().prepare(context)).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(calls).toEqual([]);
    expect(loadModuleMock).not.toHaveBeenCalled();
  });

  it("rejects a non-zero ffmpeg version check with its stderr", async () => {
    cactusModel();
    const { runtime } = fakeRuntime({
      run: async () => ({ stdout: "", stderr: "lib broken", code: 2 }),
    });

    await expect(new NativeEngine().prepare(contextFor(runtime))).rejects.toThrow(
      /exited with code 2: lib broken/
    );
    expect(loadModuleMock).not.toHaveBeenCalled();
  });

  it("rejects when ffmpeg cannot be started at all", async () => {
    cactusModel();
    const { runtime } = fakeRuntime({
      run: async () => {
        throw new Error("spawn ffmpeg ENOENT");
      },
    });

    await expect(new NativeEngine().prepare(contextFor(runtime))).rejects.toThrow(
      /could not be started/
    );
  });
});

describe("NativeEngine start", () => {
  it("spawns ffmpeg with the capture input and a 16k mono WAV output", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { runtime, directory } = fakeRuntime();
    const context = contextFor(
      runtime,
      voiceConfig({ backend: "avfoundation", device: undefined })
    );

    const session = await new NativeEngine().start(context);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostats",
        "-f",
        "avfoundation",
        "-i",
        ":0",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        "-y",
        recordingFile,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    expect(session.startedAt).toBe(1_700_000_000_000);
    expect(
      (session as unknown as { directory: string }).directory
    ).toBe(directory);
  });

  it("removes the temp directory when ffmpeg cannot be spawned", async () => {
    spawnMock.mockImplementation(() => {
      throw new Error("spawn ffmpeg ENOENT");
    });
    const { runtime, removed, directory } = fakeRuntime();

    await expect(
      new NativeEngine().start(contextFor(runtime))
    ).rejects.toBeInstanceOf(InternalError);
    expect(removed).toEqual([
      { path: directory, options: { recursive: true } },
    ]);
  });

  it("registers a process-exit hook that removes the recording directory (F4 crash-path hygiene)", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { runtime, directory, exitHooks, syncRemoved } = fakeRuntime();

    const session = await new NativeEngine().start(contextFor(runtime));

    expect(exitHooks).toHaveLength(1);
    exitHooks[0]();
    expect(syncRemoved).toEqual([
      { path: directory, options: { recursive: true } },
    ]);
    expect(
      (session as unknown as { directory: string }).directory
    ).toBe(directory);
  });
});

describe("NativeEngine stop", () => {
  it("asks ffmpeg to quit with q and leaves the kill timeout unused", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    const session = await engine.start(context);

    const stopping = engine.stop(context, session);

    expect(child.stdinWrites).toEqual(["q\n"]);
    child.emit("close", 0);
    await expect(stopping).resolves.toBeUndefined();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills ffmpeg with SIGTERM when it does not exit within the timeout", async () => {
    jest.useFakeTimers();
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    const session = await engine.start(context);

    const stopping = engine.stop(context, session);

    await jest.advanceTimersByTimeAsync(3499);
    expect(child.kill).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");

    child.emit("close", 0);
    await stopping;
  });

  it("rejects with the captured stderr when ffmpeg exits non-zero", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    const session = await engine.start(context);

    const stopping = engine.stop(context, session);

    child.emitStderr("No such device");
    child.emit("close", 1);

    await expect(stopping).rejects.toBeInstanceOf(InternalError);
    await expect(stopping).rejects.toThrow(/ffmpeg: No such device/);
  });

  it("falls back to the exit code when ffmpeg prints no stderr", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    const session = await engine.start(context);

    const stopping = engine.stop(context, session);

    child.emit("close", 2);

    await expect(stopping).rejects.toThrow(/ffmpeg: exit 2/);
  });
});

describe("NativeEngine transcript", () => {
  it("skips audio below the 6500-byte threshold", async () => {
    const { model } = cactusModel();
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    await engine.prepare(context);
    statMock.mockResolvedValue({ size: 6499 });

    await expect(
      engine.transcript(context, pendingSession())
    ).resolves.toEqual({ text: "", skipReason: "too-short" });
    expect(model.transcribe).not.toHaveBeenCalled();
  });

  it("skips when the recording file is missing", async () => {
    const { model } = cactusModel();
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    await engine.prepare(context);
    statMock.mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    );

    await expect(
      engine.transcript(context, pendingSession())
    ).resolves.toEqual({ text: "", skipReason: "too-short" });
    expect(model.transcribe).not.toHaveBeenCalled();
  });

  it("transcribes at the 6500-byte boundary with the configured language and keywords", async () => {
    const { model } = cactusModel();
    model.transcribe.mockResolvedValue({ text: "dictated text" });
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const config = voiceConfig({ language: undefined, keywords: ["Alpha", "Beta"] });
    const context = contextFor(runtime, config);
    await engine.prepare(context);
    statMock.mockResolvedValue({ size: 6500 });

    const transcript: Transcript = await engine.transcript(
      context,
      pendingSession()
    );

    expect(transcript).toEqual({ text: "dictated text" });
    expect(model.transcribe).toHaveBeenCalledWith(recordingFile, {
      language: undefined,
      keywords: ["Alpha", "Beta"],
    });
  });

  it("rejects a usable recording when prepare() was never called", async () => {
    const { runtime } = fakeRuntime();
    statMock.mockResolvedValue({ size: 9000 });

    await expect(
      new NativeEngine().transcript(contextFor(runtime), pendingSession())
    ).rejects.toThrow(/model is not loaded/);
  });
});

describe("NativeEngine cleanup and dispose", () => {
  it("removes the recording directory recursively", async () => {
    const { runtime, removed, directory } = fakeRuntime();
    const engine = new NativeEngine();

    await engine.cleanup(contextFor(runtime), pendingSession());

    expect(removed).toEqual([
      { path: directory, options: { recursive: true } },
    ]);
  });

  it("closes the loaded model once and clears it", async () => {
    const { model } = cactusModel();
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);
    await engine.prepare(context);

    await engine.dispose();
    await engine.dispose();

    expect(model.close).toHaveBeenCalledTimes(1);
  });

  it("loads and closes the model exactly once across duplicate prepare and dispose calls (SAA-4458)", async () => {
    const { cactus, model } = cactusModel();
    const { runtime } = fakeRuntime();
    const engine = new NativeEngine();
    const context = contextFor(runtime);

    await engine.prepare(context);
    await engine.prepare(context);
    await engine.dispose();
    await engine.dispose();

    expect(cactus.downloadModel).toHaveBeenCalledTimes(1);
    expect(cactus.createWhistle).toHaveBeenCalledTimes(1);
    expect(loadModuleMock).toHaveBeenCalledTimes(1);
    expect(model.close).toHaveBeenCalledTimes(1);
  });
});
