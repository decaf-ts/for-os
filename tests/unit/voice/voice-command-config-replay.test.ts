import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configModule from "../../../src/voice/config";
import type { Config } from "../../../src/voice/config";
import * as serviceModule from "../../../src/voice/service";
import * as trayModule from "../../../src/voice/tray";
import { voiceCommand } from "../../../src/commands/voice";

/** Result of one command replay: the resolved config handed to the voice service and the exact argv forwarded to the config parser. */
type RunResult = { config: Config; argv: string[] };

describe("voice command config replay (SAA-1282)", () => {
  let directory: string;
  let originalCwd: string;
  let savedVoiceEnv: NodeJS.ProcessEnv;
  let parseConfigSpy: jest.SpyInstance;
  let runVoiceServiceSpy: jest.SpyInstance;

  beforeEach(() => {
    originalCwd = process.cwd();
    // Isolate from a user's voice.config.json in the package root.
    directory = mkdtempSync(join(tmpdir(), "voice-command-config-test-"));
    process.chdir(directory);

    savedVoiceEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("VOICE_")) {
        savedVoiceEnv[key] = process.env[key];
        delete process.env[key];
      }
    }

    parseConfigSpy = jest.spyOn(configModule, "parseConfig");
    runVoiceServiceSpy = jest
      .spyOn(serviceModule, "runVoiceService")
      .mockResolvedValue(undefined);
    // Keep the suite hermetic: never touch the optional native tray package or
    // its event pump, even on a machine where `npm run voice:install` ran.
    // The stub satisfies the `VoiceTray` handle contract with `active`
    // false and no-op `setState`/`dispose`, so tray wiring stays inert.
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

  /**
   * First argument of the spy's most recent call.
   * @template T expected argument type
   * @param {jest.SpyInstance} spy spy whose latest call is inspected
   * @return {T} the most recent first argument
   */
  function lastCall<T>(spy: jest.SpyInstance): T {
    const call = spy.mock.calls.at(-1);
    if (!call) throw new Error("expected the command to call through to the config parser");
    return call[0] as T;
  }

  /**
   * Runs the `voice` command with the given user-facing argv and captures the
   * replay: the config the action passes to {@link runVoiceService} and the
   * argv the command forwards to {@link parseConfig}.
   * @param {string[]} options argv as typed by the user
   * @return {Promise<RunResult>} resolved config plus forwarded argv
   */
  async function runVoice(options: string[]): Promise<RunResult> {
    await voiceCommand().parseAsync(options, { from: "user" });

    const config = runVoiceServiceSpy.mock.calls.at(-1)?.[0] as Config | undefined;
    if (!config) throw new Error("expected the voice action to receive a resolved config");

    return { config, argv: lastCall<string[]>(parseConfigSpy) };
  }

  /** One entry per replayable CLI flag: the flag under test, a sample value, the config key it must map to and the expected parsed value (and type for numbers). */
  const flagCases: Array<{
    flag: string;
    value: string;
    key: keyof Config;
    expected: unknown;
  }> = [
    { flag: "--engine", value: "voxtype", key: "engine", expected: "voxtype" },
    { flag: "--output", value: "active", key: "output", expected: "active" },
    { flag: "--paste-keys", value: "shift+insert", key: "pasteKeys", expected: "shift+insert" },
    { flag: "--paste-delay-ms", value: "250", key: "pasteDelayMs", expected: 250 },
    { flag: "--hotkey", value: "Ctrl+F9", key: "hotkey", expected: "Ctrl+F9" },
    { flag: "--mode", value: "hold", key: "mode", expected: "hold" },
    { flag: "--language", value: "de", key: "language", expected: "de" },
    { flag: "--keywords", value: "Alpha,Beta", key: "keywords", expected: ["Alpha", "Beta"] },
    { flag: "--backend", value: "alsa", key: "backend", expected: "alsa" },
    { flag: "--device", value: "hw:1,0", key: "device", expected: "hw:1,0" },
    { flag: "--max-seconds", value: "17", key: "maxSeconds", expected: 17 },
  ];

  describe.each(flagCases)("$flag", ({ flag, value, key, expected }) => {
    it(`replays it as config.${String(key)} with the expected value and type`, async () => {
      const { config, argv } = await runVoice([flag, value]);

      // The exact argv proves the flag is forwarded under its own name; a
      // missing or mistyped mapping drops it and resolves to the default.
      expect(argv).toEqual([flag, value]);
      expect((config as Record<string, unknown>)[key]).toEqual(expected);
      if (typeof expected === "number") {
        expect(typeof (config as Record<string, unknown>)[key]).toBe("number");
      }
    });
  });

  it("replays the whole CONFIG_OPTIONS set in declaration order", async () => {
    const { config, argv } = await runVoice([
      "--engine",
      "voxtype",
      "--output",
      "active",
      "--no-target-lock",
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

    expect(argv).toEqual([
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

  it("replays --target-lock through the command", async () => {
    const { config, argv } = await runVoice(["--target-lock"]);

    expect(argv).toEqual(["--target-lock", "true"]);
    expect(config.targetLock).toBe(true);
  });

  it("replays --no-target-lock as --target-lock false through the command", async () => {
    const { config, argv } = await runVoice(["--no-target-lock"]);

    expect(argv).toEqual(["--target-lock", "false"]);
    expect(config.targetLock).toBe(false);
  });

  it("replays --config so the JSON file is loaded before defaults", async () => {
    const file = join(directory, "voice.json");
    writeFileSync(file, JSON.stringify({ hotkey: "Ctrl+F7", mode: "hold" }));

    const { config, argv } = await runVoice(["--config", file]);

    expect(argv).toEqual(["--config", file]);
    expect(config.hotkey).toBe("Ctrl+F7");
    expect(config.mode).toBe("hold");
  });

  it("falls back to parser defaults when no voice flags are passed", async () => {
    const { config, argv } = await runVoice([]);

    expect(argv).toEqual([]);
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

  it("forwards --output into validation instead of silently defaulting it", async () => {
    await expect(runVoice(["--output", "tmux"])).rejects.toThrow(
      /tmux output mode was removed/
    );

    expect(runVoiceServiceSpy).not.toHaveBeenCalled();
  });
});
