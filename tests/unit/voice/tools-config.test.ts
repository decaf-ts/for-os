import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseConfig } from "../../../src/voice/config";

describe("voice tools config precedence", () => {
  let directory: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    directory = mkdtempSync(join(tmpdir(), "voice-tools-config-"));
    process.chdir(directory);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(directory, { recursive: true, force: true });
  });

  function writeJson(name: string, value: unknown): string {
    const file = join(directory, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  }

  it("leaves the existing config shape untouched when no tools config is set", () => {
    const config = parseConfig([], {}, "linux");

    expect(config).not.toBeNull();
    expect(config).not.toHaveProperty("toolsConfig");
    expect(Object.keys(config as object)).not.toContain("toolsConfig");
  });

  it("resolves the CLI flag above the environment and the JSON file", () => {
    const file = writeJson("voice.json", { toolsConfig: "from-file.json" });

    const onlyFile = parseConfig(["--config", file], {}, "linux");
    const fileAndEnv = parseConfig(
      ["--config", file],
      { VOICE_TOOLS_CONFIG: "from-env.json" },
      "linux"
    );
    const allLayers = parseConfig(
      ["--config", file, "--tools-config", "from-cli.json"],
      { VOICE_TOOLS_CONFIG: "from-env.json" },
      "linux"
    );

    expect(onlyFile?.toolsConfig).toBe(resolve(directory, "from-file.json"));
    expect(fileAndEnv?.toolsConfig).toBe(resolve(process.cwd(), "from-env.json"));
    expect(allLayers?.toolsConfig).toBe(resolve(process.cwd(), "from-cli.json"));
  });

  it("resolves JSON, environment and CLI paths from their documented anchors", () => {
    const configDirectory = join(directory, "config");
    mkdirSync(configDirectory);
    const file = join(configDirectory, "voice.json");
    writeFileSync(file, JSON.stringify({ toolsConfig: "manifest.json" }));

    const fromFile = parseConfig(["--config", file], {}, "linux");
    const fromEnv = parseConfig(
      ["--config", file],
      { VOICE_TOOLS_CONFIG: "manifest.json" },
      "linux"
    );
    const fromCli = parseConfig(
      ["--config", file, "--tools-config", "manifest.json"],
      { VOICE_TOOLS_CONFIG: "env-manifest.json" },
      "linux"
    );

    expect(fromFile?.toolsConfig).toBe(resolve(configDirectory, "manifest.json"));
    expect(fromEnv?.toolsConfig).toBe(resolve(directory, "manifest.json"));
    expect(fromCli?.toolsConfig).toBe(resolve(directory, "manifest.json"));
  });

  it("keeps absolute CLI, environment and JSON paths absolute", () => {
    const absolute = join(directory, "absolute-manifest.json");
    const file = writeJson("voice.json", { toolsConfig: absolute });

    expect(parseConfig(["--config", file], {}, "linux")?.toolsConfig).toBe(absolute);
    expect(
      parseConfig(["--config", file], { VOICE_TOOLS_CONFIG: absolute }, "linux")?.toolsConfig
    ).toBe(absolute);
    expect(
      parseConfig(["--config", file, "--tools-config", absolute], {}, "linux")?.toolsConfig
    ).toBe(absolute);
  });

  it("ignores an empty environment value and falls through to the file or default", () => {
    const file = writeJson("voice.json", { toolsConfig: "from-file.json" });

    expect(
      parseConfig(["--config", file], { VOICE_TOOLS_CONFIG: "" }, "linux")?.toolsConfig
    ).toBe(resolve(directory, "from-file.json"));
    expect(
      parseConfig(["--config", file], { VOICE_TOOLS_CONFIG: "   " }, "linux")?.toolsConfig
    ).toBe(resolve(directory, "from-file.json"));
    expect(parseConfig([], { VOICE_TOOLS_CONFIG: "   " }, "linux")).not.toHaveProperty(
      "toolsConfig"
    );
    expect(parseConfig([], { VOICE_TOOLS_CONFIG: "" }, "linux")).not.toHaveProperty("toolsConfig");
  });

  it("rejects empty CLI values", () => {
    expect(() => parseConfig(["--tools-config", ""], {}, "linux")).toThrow(
      /Missing value for --tools-config/
    );
    expect(() => parseConfig(["--tools-config="], {}, "linux")).toThrow(
      /Missing value for --tools-config/
    );
    expect(() => parseConfig(["--tools-config"], {}, "linux")).toThrow(
      /Missing value for --tools-config/
    );
  });

  it("rejects empty JSON values with a non-empty path diagnostic", () => {
    const file = writeJson("voice.json", { toolsConfig: "   " });

    expect(() => parseConfig(["--config", file], {}, "linux")).toThrow(
      /toolsConfig must be a non-empty file path/
    );
  });

  it("rejects non-string JSON values", () => {
    for (const value of [42, true, {}, []]) {
      const file = writeJson(`voice-${String(value)}.json`, { toolsConfig: value });
      expect(() => parseConfig(["--config", file], {}, "linux")).toThrow(
        /toolsConfig must be a file path/
      );
    }
  });

  it("accepts toolsConfig as a known JSON key and still rejects unknown keys", () => {
    const accepted = writeJson("accepted.json", {
      toolsConfig: "manifest.json",
      hotkey: "Ctrl+F9",
    });
    const rejected = writeJson("rejected.json", {
      toolsConfig: "manifest.json",
      unknownKey: true,
    });

    expect(parseConfig(["--config", accepted], {}, "linux")?.toolsConfig).toBe(
      resolve(directory, "manifest.json")
    );
    expect(parseConfig(["--config", accepted], {}, "linux")?.hotkey).toBe("Ctrl+F9");
    expect(() => parseConfig(["--config", rejected], {}, "linux")).toThrow(
      /Unknown config key/
    );
  });

  it("does not let the generic VOICE_* loop override an empty tools config", () => {
    const file = writeJson("voice.json", { toolsConfig: "manifest.json" });

    const config = parseConfig(
      ["--config", file],
      { VOICE_TOOLS_CONFIG: "", VOICE_ENGINE: "voxtype" },
      "linux"
    );

    expect(config?.engine).toBe("voxtype");
    expect(config?.toolsConfig).toBe(resolve(directory, "manifest.json"));
  });
});
