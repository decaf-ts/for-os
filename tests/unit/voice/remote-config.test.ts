import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ValidationError } from "@decaf-ts/db-decorators";
import { parseConfig } from "../../../src/voice/config";

function withConfigFile(
  contents: Record<string, unknown>,
  run: (file: string) => void
): void {
  const directory = mkdtempSync(join(tmpdir(), "voice-remote-config-test-"));
  try {
    const file = join(directory, "settings.json");
    writeFileSync(file, JSON.stringify(contents));
    run(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("remote voice config (SAA-4458)", () => {
  it("defaults the remote model to whisper-1", () => {
    const config = parseConfig(
      ["--engine", "remote", "--endpoint", "http://localhost:8080"],
      {},
      "linux"
    );

    expect(config).not.toBeNull();
    expect(config?.engine).toBe("remote");
    expect(config?.endpoint).toBe("http://localhost:8080");
    expect(config?.model).toBe("whisper-1");
    expect(config?.apiKey).toBeUndefined();
  });

  it("applies JSON < env < CLI precedence for endpoint, model and apiKey", () => {
    withConfigFile(
      { endpoint: "http://json.local:1111", model: "json-model", apiKey: "json-key" },
      (file) => {
        const env = {
          VOICE_ENDPOINT: "http://env.local:2222",
          VOICE_MODEL: "env-model",
          VOICE_API_KEY: "env-key",
        };

        const fromJson = parseConfig(["--config", file], {}, "linux");
        expect(fromJson?.endpoint).toBe("http://json.local:1111");
        expect(fromJson?.model).toBe("json-model");
        expect(fromJson?.apiKey).toBe("json-key");

        const fromEnv = parseConfig(["--config", file], env, "linux");
        expect(fromEnv?.endpoint).toBe("http://env.local:2222");
        expect(fromEnv?.model).toBe("env-model");
        expect(fromEnv?.apiKey).toBe("env-key");

        const fromCli = parseConfig(
          [
            "--config",
            file,
            "--endpoint",
            "http://cli.local:3333",
            "--model",
            "cli-model",
            "--api-key",
            "cli-key",
          ],
          env,
          "linux"
        );
        expect(fromCli?.endpoint).toBe("http://cli.local:3333");
        expect(fromCli?.model).toBe("cli-model");
        expect(fromCli?.apiKey).toBe("cli-key");
      }
    );
  });

  it("accepts the remote engine from the JSON file with its endpoint", () => {
    withConfigFile(
      { engine: "remote", endpoint: "https://json.local:4443", model: "json-whisper" },
      (file) => {
        const config = parseConfig(["--config", file], {}, "linux");

        expect(config?.engine).toBe("remote");
        expect(config?.endpoint).toBe("https://json.local:4443");
        expect(config?.model).toBe("json-whisper");
      }
    );
  });

  it("requires an endpoint when the engine is remote", () => {
    expect(() => parseConfig(["--engine", "remote"], {}, "linux")).toThrow(
      ValidationError
    );
    expect(() => parseConfig(["--engine", "remote"], {}, "linux")).toThrow(
      /requires --endpoint/
    );

    withConfigFile({ engine: "remote" }, (file) => {
      expect(() => parseConfig(["--config", file], {}, "linux")).toThrow(
        ValidationError
      );
    });
  });

  it("rejects a non-URL endpoint", () => {
    expect(() =>
      parseConfig(
        ["--engine", "remote", "--endpoint", "not a url"],
        {},
        "linux"
      )
    ).toThrow(ValidationError);
    expect(() =>
      parseConfig(
        ["--engine", "remote", "--endpoint", "not a url"],
        {},
        "linux"
      )
    ).toThrow(/absolute http\(s\) URL/);
  });

  it("rejects an endpoint that is not http or https", () => {
    expect(() =>
      parseConfig(
        ["--engine", "remote", "--endpoint", "ftp://localhost:8080"],
        {},
        "linux"
      )
    ).toThrow(ValidationError);
    expect(() =>
      parseConfig(
        ["--engine", "remote", "--endpoint", "ftp://localhost:8080"],
        {},
        "linux"
      )
    ).toThrow(/http or https/);
  });

  it("leaves a local engine config without endpoint, model or apiKey", () => {
    for (const engine of ["native", "voxtype", "superwhisper"] as const) {
      const config = parseConfig(["--engine", engine], {}, "linux");
      expect(config).not.toBeNull();
      expect(config).not.toHaveProperty("endpoint");
      expect(config).not.toHaveProperty("model");
      expect(config).not.toHaveProperty("apiKey");
    }
  });
});
