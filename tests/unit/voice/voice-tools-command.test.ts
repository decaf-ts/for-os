import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import * as configModule from "../../../src/voice/config";
import * as optionalModule from "../../../src/voice/optional";
import * as serviceModule from "../../../src/voice/service";
import * as trayModule from "../../../src/voice/tray";
import { voiceCommand } from "../../../src/commands/voice";

type ToolEntry = {
  name: string;
  description: string;
  module: string;
  arguments: Record<string, unknown>;
  confirmation?: string;
};

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    name: "open_program",
    description: "Open a local program",
    module: "./open-program.mjs",
    arguments: {
      type: "object",
      properties: { program: { type: "string" } },
      required: ["program"],
      additionalProperties: false,
    },
    ...overrides,
  };
}

describe("voice command tool routing", () => {
  let directory: string;
  let originalCwd: string;
  let savedVoiceEnv: NodeJS.ProcessEnv;
  let parseConfigSpy: jest.SpyInstance;
  let runVoiceServiceSpy: jest.SpyInstance;
  let importModuleSpy: jest.SpyInstance;
  let loadOptionalModuleSpy: jest.SpyInstance;
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    originalCwd = process.cwd();
    directory = mkdtempSync(join(tmpdir(), "voice-tools-command-"));
    process.chdir(directory);

    savedVoiceEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("VOICE_")) {
        savedVoiceEnv[key] = process.env[key];
        delete process.env[key];
      }
    }

    parseConfigSpy = jest.spyOn(configModule, "parseConfig");
    runVoiceServiceSpy = jest.spyOn(serviceModule, "runVoiceService").mockResolvedValue(undefined);
    importModuleSpy = jest
      .spyOn(optionalModule, "importLocalModule")
      .mockImplementation(async () => ({
        inputSchema: z.object({ program: z.string() }).strict(),
        execute: jest.fn(),
      }));
    loadOptionalModuleSpy = jest.spyOn(optionalModule, "loadOptionalModule");
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(trayModule, "createVoiceTray").mockResolvedValue({
      active: false,
      setState: () => undefined,
      dispose: () => undefined,
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedVoiceEnv)) {
      process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  function writeModule(name = "open-program.mjs"): void {
    writeFileSync(join(directory, name), "export const inputSchema = {};");
  }

  function writeManifest(name: string, tools: unknown[]): string {
    const file = join(directory, name);
    writeFileSync(file, JSON.stringify({ version: 1, tools }));
    return file;
  }

  function lastConfig(): Record<string, unknown> {
    const call = runVoiceServiceSpy.mock.calls.at(-1);
    if (!call) throw new Error("expected the voice command to call runVoiceService");
    return call[0] as Record<string, unknown>;
  }

  it("replays --tools-config through parseConfig and returns the resolved path", async () => {
    writeModule();
    writeManifest("tools.json", [toolEntry()]);

    await voiceCommand().parseAsync(["--tools-config", "tools.json"], { from: "user" });

    expect(parseConfigSpy.mock.calls.at(-1)?.[0]).toEqual(["--tools-config", "tools.json"]);
    expect(lastConfig().toolsConfig).toBe(resolve(directory, "tools.json"));
  });

  it("resolves VOICE_TOOLS_CONFIG from the working directory", async () => {
    writeModule();
    writeManifest("env-tools.json", [toolEntry()]);
    process.env.VOICE_TOOLS_CONFIG = "env-tools.json";

    await voiceCommand().parseAsync([], { from: "user" });

    expect(lastConfig().toolsConfig).toBe(resolve(directory, "env-tools.json"));
  });

  it("resolves a JSON toolsConfig from the config file directory", async () => {
    const configDirectory = join(directory, "config");
    mkdirSync(configDirectory);
    writeFileSync(join(configDirectory, "open-program.mjs"), "");
    writeFileSync(
      join(configDirectory, "tools.json"),
      JSON.stringify({ version: 1, tools: [toolEntry()] })
    );
    const configFile = join(configDirectory, "voice.json");
    writeFileSync(configFile, JSON.stringify({ toolsConfig: "tools.json" }));

    await voiceCommand().parseAsync(["--config", configFile], { from: "user" });

    expect(lastConfig().toolsConfig).toBe(resolve(configDirectory, "tools.json"));
  });

  it("forwards CLI precedence over the environment and JSON file", async () => {
    writeModule();
    writeManifest("cli-tools.json", [toolEntry()]);
    writeManifest("env-tools.json", [toolEntry()]);
    writeManifest("file-tools.json", [toolEntry()]);
    const configFile = join(directory, "voice.json");
    writeFileSync(configFile, JSON.stringify({ toolsConfig: "file-tools.json" }));
    process.env.VOICE_TOOLS_CONFIG = "env-tools.json";

    await voiceCommand().parseAsync(
      ["--config", configFile, "--tools-config", "cli-tools.json"],
      { from: "user" }
    );

    expect(lastConfig().toolsConfig).toBe(resolve(directory, "cli-tools.json"));
  });

  it("validates the manifest before starting the voice service", async () => {
    writeModule();
    writeManifest("tools.json", [toolEntry()]);

    await voiceCommand().parseAsync(["--tools-config", "tools.json"], { from: "user" });

    expect(importModuleSpy).toHaveBeenCalledTimes(1);
    expect(importModuleSpy).toHaveBeenCalledWith(resolve(directory, "open-program.mjs"));
    expect(runVoiceServiceSpy).toHaveBeenCalledTimes(1);
    expect(importModuleSpy.mock.invocationCallOrder[0]).toBeLessThan(
      runVoiceServiceSpy.mock.invocationCallOrder[0]
    );
  });

  it("rejects a malformed manifest before starting the voice service", async () => {
    writeModule();
    writeManifest("tools.json", [
      toolEntry({
        arguments: {
          type: "object",
          properties: { program: { type: "string", pattern: "^code$" } },
          required: ["program"],
        },
      }),
    ]);

    await expect(
      voiceCommand().parseAsync(["--tools-config", "tools.json"], { from: "user" })
    ).rejects.toThrow(/unsupported schema construct "pattern"/);

    expect(importModuleSpy).not.toHaveBeenCalled();
    expect(runVoiceServiceSpy).not.toHaveBeenCalled();
  });

  it("rejects malformed manifest JSON before starting the voice service", async () => {
    writeFileSync(join(directory, "tools.json"), '{"version": 1, "tools": [');

    await expect(
      voiceCommand().parseAsync(["--tools-config", "tools.json"], { from: "user" })
    ).rejects.toThrow(/malformed JSON/);

    expect(importModuleSpy).not.toHaveBeenCalled();
    expect(runVoiceServiceSpy).not.toHaveBeenCalled();
  });

  it("reports parity diagnostics with console.error without preventing startup", async () => {
    importModuleSpy.mockImplementation(async () => ({
      inputSchema: z.object({ program: z.string() }),
      execute: jest.fn(),
    }));
    writeModule();
    writeManifest("tools.json", [toolEntry()]);

    await voiceCommand().parseAsync(["--tools-config", "tools.json"], { from: "user" });

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('tool "open_program"')
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("tools[0].arguments"));
    expect(runVoiceServiceSpy).toHaveBeenCalledTimes(1);
  });

  it("does not load modules or Needle when no tools config is present", async () => {
    await voiceCommand().parseAsync([], { from: "user" });

    expect(importModuleSpy).not.toHaveBeenCalled();
    expect(loadOptionalModuleSpy).not.toHaveBeenCalled();
    expect(runVoiceServiceSpy).toHaveBeenCalledTimes(1);
    expect(lastConfig()).not.toHaveProperty("toolsConfig");
  });
});
