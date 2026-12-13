import * as engines from "../../../src/voice/engines";
import type { EngineRuntime } from "../../../src/voice/runtime";
import { voiceCommand } from "../../../src/commands/voice";

function fakeRuntime(availableCommands: readonly string[] = []): EngineRuntime {
  const available = new Set(availableCommands);
  return {
    platform: "linux",
    env: {},
    run: async () => ({ stdout: "", stderr: "", code: 0 }),
    probeCommand: (name) => available.has(name),
    makeTempDir: async (prefix) => `/tmp/${prefix}voice-command-test`,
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

function stubEngineContext(runtime: EngineRuntime): void {
  jest.spyOn(engines, "createEngineContext").mockImplementation((config) => ({
    config,
    platform: runtime.platform,
    env: runtime.env,
    runtime,
  }));
}

// Mirrors src/bin/cli.ts: a rejected parseAsync is the CLI's non-zero path.
async function runVoiceEngines(): Promise<void> {
  try {
    await voiceCommand().parseAsync(["engines"], { from: "user" });
  } catch (error) {
    process.exitCode = 1;
    throw error;
  }
}

describe("voice engines exit codes (SAA-1252 regression)", () => {
  let savedExitCode: typeof process.exitCode;
  let savedVoiceEnv: NodeJS.ProcessEnv;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    savedVoiceEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("VOICE_")) {
        savedVoiceEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
    for (const [key, value] of Object.entries(savedVoiceEnv)) {
      process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  it("exits 0 and still prints the full listing when zero engines are available", async () => {
    stubEngineContext(fakeRuntime());

    await runVoiceEngines();

    expect(process.exitCode ?? 0).toBe(0);
    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    for (const id of ["native", "voxtype", "superwhisper"]) {
      expect(output).toContain(id);
    }
    expect(output).toContain("native (unavailable)");
    expect(output).toContain("voxtype (unavailable)");
    expect(output).toContain("superwhisper (unavailable)");
    expect(output).toContain("Select with --engine <id>");
    expect(output).toContain("ffmpeg is not on PATH");
    expect(output).toContain("voxtype is not on PATH");
  });

  it("exits 0 when at least one engine is available", async () => {
    stubEngineContext(fakeRuntime(["ffmpeg"]));

    await runVoiceEngines();

    expect(process.exitCode ?? 0).toBe(0);
    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(output).toContain("native (available)");
    expect(output).toContain("Select with --engine <id>");
  });

  it("exits 1 when the listing itself fails", async () => {
    stubEngineContext(fakeRuntime());
    jest
      .spyOn(engines, "listEngines")
      .mockRejectedValue(new Error("engine listing failed"));

    await expect(runVoiceEngines()).rejects.toThrow("engine listing failed");

    expect(process.exitCode).toBe(1);
  });
});
