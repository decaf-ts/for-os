import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configModule from "../../../src/voice/config";
import type { Config } from "../../../src/voice/config";
import * as outputModule from "../../../src/voice/output";
import { voiceCommand } from "../../../src/commands/voice";

type RunResult = { config: Config; argv: string[] };

type FlagCase = {
  flag: string;
  value: string | (() => string);
  key: keyof Config;
  expected: unknown;
};

describe("voice paste-demo config replay (SAA-1312)", () => {
  let directory: string;
  let originalCwd: string;
  let savedVoiceEnv: NodeJS.ProcessEnv;
  let parseConfigSpy: jest.SpyInstance;
  let pasteTranscriptSpy: jest.SpyInstance;

  beforeEach(() => {
    originalCwd = process.cwd();
    // Isolate from a user's voice.config.json in the package root.
    directory = mkdtempSync(join(tmpdir(), "voice-paste-demo-config-test-"));
    process.chdir(directory);

    savedVoiceEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("VOICE_")) {
        savedVoiceEnv[key] = process.env[key];
        delete process.env[key];
      }
    }

    parseConfigSpy = jest.spyOn(configModule, "parseConfig");
    pasteTranscriptSpy = jest
      .spyOn(outputModule, "pasteTranscript")
      .mockResolvedValue("hi");
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedVoiceEnv)) {
      process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  function writeConfigFile(content: unknown, name = "voice.json"): string {
    const file = join(directory, name);
    writeFileSync(file, JSON.stringify(content));
    return file;
  }

  function lastConfigArgv(): string[] {
    const call = parseConfigSpy.mock.calls.at(-1);
    if (!call)
      throw new Error("expected paste-demo to call through to the config parser");
    return call[0] as string[];
  }

  function lastResolvedConfig(): Config {
    const result = parseConfigSpy.mock.results.at(-1);
    if (!result || result.type !== "return" || !result.value) {
      throw new Error("expected paste-demo to resolve a config");
    }
    return result.value as Config;
  }

  async function runPasteDemo(args: string[]): Promise<RunResult> {
    // Drive the real command tree the way the CLI does; only the config
    // parser call is observed and the clipboard paste is stubbed out.
    await voiceCommand().parseAsync(["paste-demo", "--text", "hi", ...args], {
      from: "user",
    });
    return { config: lastResolvedConfig(), argv: lastConfigArgv() };
  }

  const flagCases: FlagCase[] = [
    {
      flag: "--config",
      value: () => writeConfigFile({ hotkey: "Ctrl+F7" }),
      key: "hotkey",
      expected: "Ctrl+F7",
    },
    { flag: "--engine", value: "voxtype", key: "engine", expected: "voxtype" },
    { flag: "--output", value: "active", key: "output", expected: "active" },
    {
      flag: "--paste-keys",
      value: "shift+insert",
      key: "pasteKeys",
      expected: "shift+insert",
    },
    {
      flag: "--paste-delay-ms",
      value: "250",
      key: "pasteDelayMs",
      expected: 250,
    },
    { flag: "--hotkey", value: "Ctrl+F9", key: "hotkey", expected: "Ctrl+F9" },
    { flag: "--mode", value: "hold", key: "mode", expected: "hold" },
    { flag: "--language", value: "de", key: "language", expected: "de" },
    {
      flag: "--keywords",
      value: "Alpha,Beta",
      key: "keywords",
      expected: ["Alpha", "Beta"],
    },
    { flag: "--backend", value: "alsa", key: "backend", expected: "alsa" },
    { flag: "--device", value: "hw:1,0", key: "device", expected: "hw:1,0" },
    { flag: "--max-seconds", value: "17", key: "maxSeconds", expected: 17 },
  ];

  describe.each(flagCases)("$flag", ({ flag, value, key, expected }) => {
    it(`forwards it to parseConfig and resolves config.${String(key)}`, async () => {
      const raw = typeof value === "function" ? value() : value;
      const { config, argv } = await runPasteDemo([flag, raw]);

      // The exact argv proves the flag survives the parent/child option
      // duplication; a dropped or mistyped mapping resolves the default.
      expect(argv).toEqual([flag, raw]);
      expect((config as Record<string, unknown>)[key]).toEqual(expected);
      if (typeof expected === "number") {
        expect(typeof (config as Record<string, unknown>)[key]).toBe("number");
      }
      if (Array.isArray(expected)) {
        expect(Array.isArray((config as Record<string, unknown>)[key])).toBe(
          true
        );
      }
      expect(argv).not.toContain("--text");
      expect(argv).not.toContain("hi");
    });
  });

  it("replays the whole CONFIG_OPTIONS set in declaration order", async () => {
    const file = writeConfigFile({});

    // Passed deliberately out of declaration order: the command rebuilds the
    // parser argv from CONFIG_OPTIONS, so the order must be normalized.
    const { config, argv } = await runPasteDemo([
      "--max-seconds",
      "17",
      "--device",
      "hw:1,0",
      "--backend",
      "alsa",
      "--keywords",
      "Alpha, Beta ,Gamma",
      "--language",
      "de",
      "--mode",
      "hold",
      "--hotkey",
      "Ctrl+F9",
      "--paste-delay-ms",
      "250",
      "--paste-keys",
      "ctrl+shift+v",
      "--output",
      "active",
      "--no-target-lock",
      "--engine",
      "voxtype",
      "--config",
      file,
    ]);

    expect(argv).toEqual([
      "--config",
      file,
      "--engine",
      "voxtype",
      "--output",
      "active",
      "--target-lock",
      "false",
      "--paste-keys",
      "ctrl+shift+v",
      "--paste-delay-ms",
      "250",
      "--hotkey",
      "Ctrl+F9",
      "--mode",
      "hold",
      "--language",
      "de",
      "--keywords",
      "Alpha, Beta ,Gamma",
      "--backend",
      "alsa",
      "--device",
      "hw:1,0",
      "--max-seconds",
      "17",
    ]);
    expect(config).toEqual({
      engine: "voxtype",
      output: "active",
      targetLock: false,
      pasteKeys: "ctrl+shift+v",
      pasteDelayMs: 250,
      hotkey: "Ctrl+F9",
      mode: "hold",
      language: "de",
      keywords: ["Alpha", "Beta", "Gamma"],
      backend: "alsa",
      device: "hw:1,0",
      maxSeconds: 17,
    });
  });

  it("replays --target-lock through the subcommand", async () => {
    const { config, argv } = await runPasteDemo(["--target-lock"]);

    expect(argv).toEqual(["--target-lock", "true"]);
    expect(config.targetLock).toBe(true);
  });

  it("replays --no-target-lock as --target-lock false through the subcommand", async () => {
    const { config, argv } = await runPasteDemo(["--no-target-lock"]);

    expect(argv).toEqual(["--target-lock", "false"]);
    expect(config.targetLock).toBe(false);
  });

  it("replays --config so the JSON file is loaded before defaults", async () => {
    const file = writeConfigFile({ hotkey: "Ctrl+F7", mode: "hold" });

    const { config, argv } = await runPasteDemo(["--config", file]);

    expect(argv).toEqual(["--config", file]);
    expect(config.hotkey).toBe("Ctrl+F7");
    expect(config.mode).toBe("hold");
  });

  it("does not forward --text and replays defaults when no shared flags are passed", async () => {
    const { config, argv } = await runPasteDemo([]);

    expect(argv).toEqual([]);
    expect(argv).not.toContain("--text");
    expect(argv).not.toContain("hi");
    expect(config).toEqual({
      engine: "native",
      output: "active",
      targetLock: true,
      pasteKeys: "auto",
      pasteDelayMs: 120,
      hotkey: "Ctrl+Shift+Space",
      mode: "toggle",
      language: "en",
      keywords: ["Claude", "Codex", "TypeScript", "Python"],
      backend:
        process.platform === "darwin"
          ? "avfoundation"
          : process.platform === "win32"
            ? "dshow"
            : "pulse",
      maxSeconds: 29,
    });
    expect(config.device).toBeUndefined();
    expect(config).not.toHaveProperty("target");
  });

  it("pastes the literal --text value with the resolved config", async () => {
    await runPasteDemo(["--hotkey", "Ctrl+F9"]);

    expect(pasteTranscriptSpy).toHaveBeenCalledTimes(1);
    expect(pasteTranscriptSpy.mock.calls[0][0]).toBe("hi");
    expect(pasteTranscriptSpy.mock.calls[0][1]).toMatchObject({
      hotkey: "Ctrl+F9",
    });
  });

  it("forwards --output into validation instead of silently defaulting it", async () => {
    await expect(
      voiceCommand().parseAsync(
        ["paste-demo", "--text", "hi", "--output", "tmux"],
        { from: "user" }
      )
    ).rejects.toThrow(/tmux output mode was removed/);

    expect(pasteTranscriptSpy).not.toHaveBeenCalled();
  });
});
