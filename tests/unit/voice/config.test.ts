import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, parseHotkey } from "../../../src/voice/config";

function withConfigFile(
  contents: Record<string, unknown>,
  run: (file: string) => void
): void {
  const directory = mkdtempSync(join(tmpdir(), "voice-config-test-"));
  try {
    const file = join(directory, "settings.json");
    writeFileSync(file, JSON.stringify(contents));
    run(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("voice config hotkey parsing", () => {
  it("parses multi-modifier hotkeys and aliases", () => {
    expect(parseHotkey("Cmd+Shift+Space")).toEqual({
      modifiers: { ctrl: false, alt: false, shift: true, meta: true },
      key: "space",
    });
    expect(parseHotkey("Ctrl+Alt+F8").key).toBe("f8");
    expect(parseHotkey("Control+Option+Return").modifiers).toEqual({
      ctrl: true,
      alt: true,
      shift: false,
      meta: false,
    });
    expect(parseHotkey("Ctrl+Alt+Return").key).toBe("enter");
  });

  it("rejects invalid shortcuts", () => {
    expect(() => parseHotkey("Ctrl+Shift")).toThrow(/exactly one non-modifier/);
    expect(() => parseHotkey("Ctrl+A+B")).toThrow(/exactly one non-modifier/);
    expect(() => parseHotkey("Ctrl+Ctrl+F8")).toThrow(/Duplicate hotkey component/);
    expect(() => parseHotkey("Ctrl++F8")).toThrow(/Empty hotkey component/);
    expect(() => parseHotkey("Ctrl+F25")).toThrow(/Unsupported hotkey key/);
    expect(() => parseHotkey("Ctrl+Hyper+F8")).toThrow(/exactly one non-modifier/);
  });
});

describe("voice config resolution", () => {
  it("supports active mode by default without requiring tmux", () => {
    const config = parseConfig(["--output", "active"], {}, "darwin");

    expect(config).not.toBeNull();
    expect(config?.output).toBe("active");
    expect(config?.pasteKeys).toBe("auto");
    expect(config?.pasteDelayMs).toBe(120);
    expect(config?.hotkey).toBe("Ctrl+Shift+Space");
    expect(config?.mode).toBe("toggle");
    expect(config?.language).toBe("en");
    expect(config?.keywords).toEqual(["Claude", "Codex", "TypeScript", "Python"]);
    expect(config?.backend).toBe("avfoundation");
    expect(config?.maxSeconds).toBe(29);
    expect(config?.targetLock).toBe(true);
    expect(config).not.toHaveProperty("target");
  });

  it("selects a platform default backend and resolves auto", () => {
    expect(parseConfig([], {}, "linux")?.backend).toBe("pulse");
    expect(parseConfig([], {}, "win32")?.backend).toBe("dshow");
    expect(parseConfig(["--backend", "auto"], {}, "linux")?.backend).toBe("pulse");
    expect(parseConfig(["--backend", "auto"], {}, "win32")?.backend).toBe("dshow");
  });

  it("applies env values and lets CLI flags win over them", () => {
    const env = {
      VOICE_OUTPUT: "active",
      VOICE_HOTKEY: "Ctrl+F9",
      VOICE_MODE: "hold",
      VOICE_MAX_SECONDS: "18",
    };

    const fromEnv = parseConfig([], env, "darwin");
    expect(fromEnv?.hotkey).toBe("Ctrl+F9");
    expect(fromEnv?.mode).toBe("hold");
    expect(fromEnv?.maxSeconds).toBe(18);

    const fromCli = parseConfig(["--hotkey", "Alt+F8", "--max-seconds", "20"], env, "darwin");
    expect(fromCli?.hotkey).toBe("Alt+F8");
    expect(fromCli?.maxSeconds).toBe(20);
    expect(fromCli?.mode).toBe("hold");
    expect(fromCli?.output).toBe("active");
  });

  it("applies JSON, then env, then CLI precedence with array keywords", () => {
    withConfigFile(
      {
        output: "tmux",
        target: "%8",
        mode: "hold",
        pasteDelayMs: 300,
        keywords: ["One", "Two"],
        maxSeconds: 14,
      },
      (file) => {
        const config = parseConfig(
          ["--config", file, "--output", "active", "--max-seconds", "20"],
          {
            VOICE_TARGET: "%12",
            VOICE_MAX_SECONDS: "18",
            VOICE_PASTE_DELAY_MS: "250",
          },
          "darwin"
        );

        expect(config?.output).toBe("active");
        expect(config?.maxSeconds).toBe(20);
        expect(config?.pasteDelayMs).toBe(250);
        expect(config?.mode).toBe("hold");
        expect(config?.keywords).toEqual(["One", "Two"]);
        expect(config).not.toHaveProperty("target");
      }
    );
  });

  it("tolerates and ignores a legacy target key in a JSON config", () => {
    withConfigFile({ target: "%42", hotkey: "Ctrl+F7" }, (file) => {
      const config = parseConfig(["--config", file], {}, "darwin");

      expect(config?.hotkey).toBe("Ctrl+F7");
      expect(config).not.toHaveProperty("target");
    });
  });

  it("rejects tmux output with a removal diagnostic", () => {
    expect(() => parseConfig(["--output", "tmux"], {}, "darwin")).toThrow(
      /tmux output mode was removed[\s\S]*not required/i
    );
  });

  it("rejects tmux output coming from a JSON config", () => {
    withConfigFile({ output: "tmux" }, (file) => {
      expect(() => parseConfig(["--config", file], {}, "darwin")).toThrow(
        /tmux output mode was removed/i
      );
    });
  });

  it("rejects invalid output, paste and delay settings", () => {
    expect(() => parseConfig(["--output", "email"], {}, "darwin")).toThrow(/output/);
    expect(() => parseConfig(["--paste-keys", "ctrl+alt+v"], {}, "darwin")).toThrow(
      /paste-keys/
    );
    expect(() => parseConfig(["--paste-delay-ms", "-1"], {}, "darwin")).toThrow(
      /paste-delay-ms/
    );
    expect(() => parseConfig(["--max-seconds", "30"], {}, "darwin")).toThrow(/max-seconds/);
    expect(() => parseConfig(["--mode", "sticky"], {}, "darwin")).toThrow(/mode/);
    expect(() => parseConfig(["--language", "xx"], {}, "darwin")).toThrow(/language/);
    expect(() => parseConfig(["--backend", "wasapi"], {}, "darwin")).toThrow(/backend/);
  });

  it("rejects unknown options, malformed config files and missing values", () => {
    expect(() => parseConfig(["--nope", "1"], {}, "darwin")).toThrow(/Unknown option/);
    expect(() => parseConfig(["--hotkey"], {}, "darwin")).toThrow(/Missing value/);
    expect(parseConfig(["--help"], {}, "darwin")).toBeNull();

    withConfigFile({ unknownKey: true }, (file) => {
      expect(() => parseConfig(["--config", file], {}, "darwin")).toThrow(
        /Unknown config key/
      );
    });
  });
});

describe("voice target lock configuration", () => {
  it("defaults to locking the paste target", () => {
    expect(parseConfig([], {}, "linux")?.targetLock).toBe(true);
  });

  it("accepts --target-lock with and without an explicit boolean", () => {
    expect(parseConfig(["--target-lock"], {}, "linux")?.targetLock).toBe(true);
    expect(parseConfig(["--target-lock", "true"], {}, "linux")?.targetLock).toBe(true);
    expect(parseConfig(["--target-lock", "false"], {}, "linux")?.targetLock).toBe(false);
    expect(parseConfig(["--target-lock=0"], {}, "linux")?.targetLock).toBe(false);
    expect(parseConfig(["--no-target-lock"], {}, "linux")?.targetLock).toBe(false);
  });

  it("reads VOICE_TARGET_LOCK with the boolean aliases", () => {
    for (const value of ["true", "1", "yes", "on", "TRUE"]) {
      expect(parseConfig([], { VOICE_TARGET_LOCK: value }, "linux")?.targetLock).toBe(true);
    }
    for (const value of ["false", "0", "no", "off", "False"]) {
      expect(parseConfig([], { VOICE_TARGET_LOCK: value }, "linux")?.targetLock).toBe(false);
    }
  });

  it("reads JSON targetLock and applies env then CLI precedence", () => {
    withConfigFile({ targetLock: false }, (file) => {
      expect(parseConfig(["--config", file], {}, "linux")?.targetLock).toBe(false);
      expect(
        parseConfig(["--config", file], { VOICE_TARGET_LOCK: "true" }, "linux")?.targetLock
      ).toBe(true);
      expect(
        parseConfig(
          ["--config", file, "--no-target-lock"],
          { VOICE_TARGET_LOCK: "true" },
          "linux"
        )?.targetLock
      ).toBe(false);
    });
  });

  it("rejects an invalid target-lock value from flag, environment and JSON", () => {
    expect(() => parseConfig(["--target-lock", "maybe"], {}, "linux")).toThrow(
      /targetLock must be true or false/
    );
    expect(() => parseConfig([], { VOICE_TARGET_LOCK: "maybe" }, "linux")).toThrow(
      /targetLock must be true or false/
    );
    withConfigFile({ targetLock: "maybe" }, (file) => {
      expect(() => parseConfig(["--config", file], {}, "linux")).toThrow(
        /targetLock must be true or false/
      );
    });
  });
});

describe("voice engine selection", () => {
  it("defaults to the native engine", () => {
    expect(parseConfig([], {}, "linux")?.engine).toBe("native");
    expect(parseConfig([], {}, "darwin")?.engine).toBe("native");
  });

  it("resolves JSON, then env, then CLI precedence for the engine", () => {
    withConfigFile({ engine: "native" }, (file) => {
      const env = { VOICE_ENGINE: "superwhisper" };

      expect(parseConfig(["--config", file], env, "darwin")?.engine).toBe("superwhisper");
      expect(
        parseConfig(["--config", file, "--engine", "voxtype"], env, "darwin")?.engine
      ).toBe("voxtype");
    });
  });

  it("accepts an engine from the JSON config file", () => {
    withConfigFile({ engine: "superwhisper" }, (file) => {
      expect(parseConfig(["--config", file], {}, "darwin")?.engine).toBe(
        "superwhisper"
      );
    });
  });

  it("rejects an unknown engine from a flag or the environment", () => {
    expect(() => parseConfig(["--engine", "bogus"], {}, "linux")).toThrow(
      /--engine must be one of/
    );
    expect(() => parseConfig([], { VOICE_ENGINE: "bogus" }, "linux")).toThrow(
      /--engine must be one of/
    );
  });
});
