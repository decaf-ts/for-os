import { ValidationError } from "@decaf-ts/db-decorators";
import { parseConfig, type Config } from "../../../src/voice/config";
import { ENGINE_IDS, type EngineId } from "../../../src/voice/engine-types";
import {
  createEngine,
  createEngineContext,
  describeEngines,
  listEngines,
} from "../../../src/voice/engines";
import type { EngineRuntime } from "../../../src/voice/runtime";

function configFor(platform: NodeJS.Platform = "linux"): Config {
  const config = parseConfig([], {}, platform);
  if (!config) throw new Error("expected a resolved voice config");
  return config;
}

function fakeRuntime(
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    commands?: string[];
  } = {}
): EngineRuntime {
  const available = new Set(options.commands ?? []);
  return {
    platform: options.platform ?? "linux",
    env: options.env ?? {},
    run: async () => ({ stdout: "", stderr: "", code: 0 }),
    probeCommand: (name) => available.has(name),
    makeTempDir: async (prefix) => `/tmp/${prefix}engine-test`,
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

describe("voice engine registry", () => {
  it("creates each engine with its identity and description", () => {
    for (const id of ENGINE_IDS) {
      const engine = createEngine(id);
      expect(engine.id).toBe(id);
      expect(engine.label.trim()).not.toBe("");
      expect(engine.summary.trim()).not.toBe("");
      expect(engine.platforms.length).toBeGreaterThan(0);
    }
  });

  it("rejects an unknown engine id with a ValidationError", () => {
    expect(() => createEngine("bogus" as EngineId)).toThrow(ValidationError);
    expect(() => createEngine("bogus" as EngineId)).toThrow(/Unknown voice engine/);
    expect(() => createEngine("bogus" as EngineId)).toThrow(
      /native, remote, voxtype, superwhisper/
    );
  });

  it("probes every engine and renders availability with the selection hint", async () => {
    const platform: NodeJS.Platform = "win32";
    const context = createEngineContext(
      configFor(platform),
      platform,
      {},
      fakeRuntime({ platform, commands: ["ffmpeg"] })
    );

    const listings = await listEngines(context);

    expect(listings.map(({ engine }) => engine.id)).toEqual([
      "native",
      "remote",
      "voxtype",
      "superwhisper",
    ]);
    expect(listings.map(({ availability }) => availability.available)).toEqual([
      true,
      false,
      false,
      false,
    ]);

    const rendered = describeEngines(listings);
    for (const id of ENGINE_IDS) expect(rendered).toContain(id);
    expect(rendered).toContain("native (available)");
    expect(rendered).toContain("remote (unavailable)");
    expect(rendered).toContain("voxtype (unavailable)");
    expect(rendered).toContain("superwhisper (unavailable)");
    expect(rendered).toContain("--engine");
  });
});

describe("voice engine context", () => {
  it("binds the supplied platform, env and injected runtime", () => {
    const config = configFor("linux");
    const env = { VOICE_ENGINE: "voxtype" };
    const injected = fakeRuntime({ platform: "linux", env });

    const context = createEngineContext(config, "linux", env, injected);

    expect(context.config).toBe(config);
    expect(context.platform).toBe("linux");
    expect(context.env).toBe(env);
    expect(context.runtime).toBe(injected);
  });

  it("creates a runtime from the supplied platform and env by default", () => {
    const config = configFor("darwin");
    const env = { HOME: "/tmp/voice-engine-test" };

    const context = createEngineContext(config, "darwin", env);

    expect(context.platform).toBe("darwin");
    expect(context.env).toBe(env);
    expect(context.runtime.platform).toBe("darwin");
    expect(context.runtime.env).toBe(env);
  });
});
