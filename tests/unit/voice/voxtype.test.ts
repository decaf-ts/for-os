import { join } from "node:path";
import { parseConfig, type Config } from "../../../src/voice/config";
import type { EngineContext } from "../../../src/voice/engine-types";
import { VoxtypeEngine } from "../../../src/voice/engines/voxtype";
import type { CommandResult, EngineRuntime } from "../../../src/voice/runtime";

type Invocation = { name: string; args: readonly string[] };
type Handler = (
  name: string,
  args: readonly string[]
) => CommandResult | Promise<CommandResult>;

const tempDir = "/tmp/with-ai-voxtype-test";
const transcriptFile = join(tempDir, "transcript.txt");
const statusArgs = ["status", "--format", "json", "--extended"];

function ok(stdout = "", code = 0): CommandResult {
  return { stdout, stderr: "", code };
}

function idle(): CommandResult {
  return ok('{"class":"idle"}');
}

function configFor(platform: NodeJS.Platform = "linux"): Config {
  const config = parseConfig([], {}, platform);
  if (!config) throw new Error("expected a resolved voice config");
  return config;
}

function fakeRuntime(
  options: {
    platform?: NodeJS.Platform;
    probes?: Record<string, boolean>;
    handler?: Handler;
    files?: Map<string, string>;
    clock?: number;
  } = {}
) {
  const calls: Invocation[] = [];
  const removed: Array<{ path: string; recursive?: boolean }> = [];
  const reads: string[] = [];
  const files = options.files ?? new Map<string, string>();
  let clock = options.clock ?? 1_700_000_000_000;

  const runtime: EngineRuntime = {
    platform: options.platform ?? "linux",
    env: {},
    run: async (name, args) => {
      calls.push({ name, args: [...args] });
      return options.handler
        ? options.handler(name, args)
        : { stdout: "", stderr: "", code: 0 };
    },
    probeCommand: (name) => options.probes?.[name] ?? false,
    makeTempDir: async () => tempDir,
    readTextFile: async (path) => {
      reads.push(path);
      const contents = files.get(path);
      if (contents === undefined) throw new Error(`ENOENT: ${path}`);
      return contents;
    },
    fileExists: async (path) => files.has(path),
    remove: async (path, options_) => {
      removed.push({ path, recursive: options_?.recursive });
    },
    removeSync: () => undefined,
    onExit: () => undefined,
    sweepTempDirs: async () => 0,
    hashFile: async () => ({ size: 0, sha256: "" }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };

  return { runtime, calls, removed, reads, files, tempDir };
}

function contextFor(platform: NodeJS.Platform, runtime: EngineRuntime): EngineContext {
  return { config: configFor(platform), platform, env: {}, runtime };
}

describe("VoxtypeEngine probe", () => {
  it("rejects platforms voxtype does not support", async () => {
    const { runtime } = fakeRuntime({ platform: "win32" });
    const availability = await new VoxtypeEngine().probe(
      contextFor("win32", runtime)
    );

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/Linux and macOS only/);
    expect(availability.detail).toMatch(/--engine native/);
  });

  it("reports install guidance when the binary is missing", async () => {
    const { runtime } = fakeRuntime({ probes: { voxtype: false } });
    const availability = await new VoxtypeEngine().probe(
      contextFor("linux", runtime)
    );

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/not on PATH/);
    expect(availability.detail).toMatch(/peteonrails\/voxtype/);
  });

  it("reports an unresponsive daemon for a failed or non-JSON status", async () => {
    for (const [stdout, code] of [
      ["", 1],
      ["not json at all", 0],
    ] as const) {
      const { runtime } = fakeRuntime({
        probes: { voxtype: true },
        handler: () => ({ stdout, stderr: "daemon down", code }),
      });

      const availability = await new VoxtypeEngine().probe(
        contextFor("linux", runtime)
      );

      expect(availability.available).toBe(false);
      expect(availability.detail).toMatch(/daemon/);
    }
  });

  it("reports availability from an idle status payload", async () => {
    const { runtime, calls } = fakeRuntime({
      probes: { voxtype: true },
      handler: () => idle(),
    });

    const availability = await new VoxtypeEngine().probe(
      contextFor("linux", runtime)
    );

    expect(availability.available).toBe(true);
    expect(availability.detail).toMatch(/responsive \(idle\)/);
    expect(calls).toEqual([{ name: "voxtype", args: statusArgs }]);
  });
});

describe("VoxtypeEngine start", () => {
  it("starts recording into a temp file and records the start time", async () => {
    const { runtime, calls } = fakeRuntime({ probes: { voxtype: true } });

    const session = await new VoxtypeEngine().start(contextFor("linux", runtime));

    expect(calls).toEqual([
      {
        name: "voxtype",
        args: ["record", "start", `--file=${transcriptFile}`, "--no-osd"],
      },
    ]);
    expect(session.startedAt).toBe(1_700_000_000_000);
  });

  it("removes the temp directory when record start fails", async () => {
    const { runtime, removed } = fakeRuntime({
      probes: { voxtype: true },
      handler: () => ({ stdout: "", stderr: "microphone busy", code: 1 }),
    });

    await expect(
      new VoxtypeEngine().start(contextFor("linux", runtime))
    ).rejects.toThrow(/record start failed/);
    expect(removed).toEqual([{ path: tempDir, recursive: true }]);
  });
});

describe("VoxtypeEngine stop and transcript", () => {
  it("waits for the daemon and reads the transcript file", async () => {
    const { runtime, calls, files } = fakeRuntime({
      probes: { voxtype: true },
      handler: (name, args) => (args[0] === "status" ? idle() : ok()),
    });
    const engine = new VoxtypeEngine();
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);
    files.set(transcriptFile, "hello world");

    await engine.stop(context, session);

    expect(calls[1]).toEqual({
      name: "voxtype",
      args: [
        "record",
        "stop",
        "--wait",
        "--json",
        "--wait-file",
        transcriptFile,
        "--timeout",
        "120",
      ],
    });
    expect(calls[2]).toEqual({ name: "voxtype", args: statusArgs });
    await expect(engine.transcript(context, session)).resolves.toEqual({
      text: "hello world",
    });
  });

  it("returns an empty transcript without reading a file on exit 3", async () => {
    const { runtime, files, reads } = fakeRuntime({
      probes: { voxtype: true },
      handler: (name, args) => {
        if (args[0] === "status") return idle();
        if (args[1] === "start") return ok();
        return { stdout: "", stderr: "", code: 3 };
      },
    });
    const engine = new VoxtypeEngine();
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);
    files.set(transcriptFile, "should not be read");

    await engine.stop(context, session);
    await expect(engine.transcript(context, session)).resolves.toEqual({
      text: "",
    });
    expect(reads).toEqual([]);
  });

  it("rejects when the daemon did not finish transcribing (exit 4)", async () => {
    const { runtime } = fakeRuntime({
      probes: { voxtype: true },
      handler: (name, args) => {
        if (args[0] === "status") return idle();
        if (args[1] === "start") return ok();
        return { stdout: "", stderr: "still transcribing", code: 4 };
      },
    });
    const engine = new VoxtypeEngine();
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);

    await expect(engine.stop(context, session)).rejects.toThrow(
      /did not finish transcribing/
    );
  });

  it("falls back to a plain record stop on legacy clap exit 2", async () => {
    const { runtime, calls } = fakeRuntime({
      probes: { voxtype: true },
      handler: (name, args) => {
        if (args[0] === "status") return idle();
        if (args[1] === "start") return ok();
        if (args.includes("--wait")) {
          return { stdout: "", stderr: "unexpected argument --wait", code: 2 };
        }
        return ok();
      },
    });
    const engine = new VoxtypeEngine();
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);

    await engine.stop(context, session);

    const stops = calls.filter(
      (call) => call.args[0] === "record" && call.args[1] === "stop"
    );
    expect(stops.map((call) => call.args)).toEqual([
      [
        "record",
        "stop",
        "--wait",
        "--json",
        "--wait-file",
        transcriptFile,
        "--timeout",
        "120",
      ],
      ["record", "stop"],
    ]);
  });

  it("keeps polling while the daemon is still recording and times out", async () => {
    const { runtime, calls } = fakeRuntime({
      probes: { voxtype: true },
      handler: (name, args) =>
        args[0] === "status" ? ok('{"class":"recording"}') : ok(),
    });
    const engine = new VoxtypeEngine(1, 10);
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);

    await expect(engine.stop(context, session)).rejects.toThrow(
      /did not return to idle/
    );
    expect(calls.filter((call) => call.args[0] === "status").length).toBeGreaterThan(
      1
    );
  });

  it("returns an empty transcript when no file appears before the deadline", async () => {
    const { runtime } = fakeRuntime({ probes: { voxtype: true } });
    const engine = new VoxtypeEngine(1, 10);
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);

    await expect(engine.transcript(context, session)).resolves.toEqual({
      text: "",
    });
  });

  it("removes the temp directory on cleanup", async () => {
    const { runtime, removed } = fakeRuntime({ probes: { voxtype: true } });
    const engine = new VoxtypeEngine();
    const context = contextFor("linux", runtime);
    const session = await engine.start(context);

    await engine.cleanup(context, session);

    expect(removed).toEqual([{ path: tempDir, recursive: true }]);
  });
});
