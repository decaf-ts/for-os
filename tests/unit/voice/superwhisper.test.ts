import { parseConfig, type Config } from "../../../src/voice/config";
import type { EngineContext } from "../../../src/voice/engine-types";
import { SuperwhisperEngine } from "../../../src/voice/engines/superwhisper";
import type { CommandResult, EngineRuntime } from "../../../src/voice/runtime";

type Invocation = { name: string; args: readonly string[] };
type Handler = (
  name: string,
  args: readonly string[]
) => CommandResult | Promise<CommandResult>;

function ok(): CommandResult {
  return { stdout: "", stderr: "", code: 0 };
}

function json(value: unknown): CommandResult {
  return { stdout: JSON.stringify(value), stderr: "", code: 0 };
}

function historyPayload(): unknown {
  return {
    items: [
      { id: "older", text: "older text", timestamp: 1_700_000_000_000 },
      { id: "baseline", text: "baseline text", timestamp: 1_700_000_100_000 },
    ],
  };
}

function configFor(platform: NodeJS.Platform = "darwin"): Config {
  const config = parseConfig([], {}, platform);
  if (!config) throw new Error("expected a resolved voice config");
  return config;
}

function fakeRuntime(
  options: {
    platform?: NodeJS.Platform;
    probes?: Record<string, boolean>;
    handler?: Handler;
    env?: NodeJS.ProcessEnv;
    clock?: number;
  } = {}
) {
  const calls: Invocation[] = [];
  let clock = options.clock ?? 1_700_000_000_000;

  const runtime: EngineRuntime = {
    platform: options.platform ?? "darwin",
    env: options.env ?? {},
    run: async (name, args) => {
      calls.push({ name, args: [...args] });
      return options.handler
        ? options.handler(name, args)
        : { stdout: "", stderr: "", code: 0 };
    },
    probeCommand: (name) => options.probes?.[name] ?? false,
    makeTempDir: async (prefix) => `/tmp/${prefix}superwhisper-test`,
    readTextFile: async () => "",
    fileExists: async () => false,
    remove: async () => undefined,
    removeSync: () => undefined,
    onExit: () => undefined,
    sweepTempDirs: async () => 0,
    hashFile: async () => ({ size: 0, sha256: "" }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };

  return { runtime, calls };
}

function contextFor(platform: NodeJS.Platform, runtime: EngineRuntime): EngineContext {
  return { config: configFor(platform), platform, env: {}, runtime };
}

function readQueue(
  entries: unknown[]
): Handler {
  let last: unknown = entries[0] ?? { text: "" };
  const queue = [...entries];
  return (name, args) => {
    if (args[0] === "history") return json(historyPayload());
    if (args[0] === "start" || args[0] === "stop") return ok();
    if (args[0] === "read") {
      const next = queue.shift() ?? last;
      last = next;
      return json(next);
    }
    return ok();
  };
}

describe("SuperwhisperEngine probe", () => {
  it("rejects linux and windows with a macOS-only detail", async () => {
    for (const platform of ["linux", "win32"] as const) {
      const { runtime } = fakeRuntime({ platform });
      const availability = await new SuperwhisperEngine().probe(
        contextFor(platform, runtime)
      );

      expect(availability.available).toBe(false);
      expect(availability.detail).toMatch(/macOS-only/);
    }

    const linux = await new SuperwhisperEngine().probe(
      contextFor("linux", fakeRuntime({ platform: "linux" }).runtime)
    );
    expect(linux.detail).toMatch(/no Linux app or CLI/);

    const windows = await new SuperwhisperEngine().probe(
      contextFor("win32", fakeRuntime({ platform: "win32" }).runtime)
    );
    expect(windows.detail).toMatch(/Windows app has no CLI/);
  });

  it("reports install guidance when the binary is missing", async () => {
    const { runtime } = fakeRuntime({
      platform: "darwin",
      probes: { superwhisper: false },
    });
    const availability = await new SuperwhisperEngine().probe(
      contextFor("darwin", runtime)
    );

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/not on PATH/);
    expect(availability.detail).toMatch(/Install the Superwhisper macOS app/);
  });

  it("reports availability but requires the app to be running", async () => {
    const { runtime, calls } = fakeRuntime({
      platform: "darwin",
      probes: { superwhisper: true },
    });
    const availability = await new SuperwhisperEngine().probe(
      contextFor("darwin", runtime)
    );

    expect(availability.available).toBe(true);
    expect(availability.detail).toMatch(/must be running/);
    expect(calls).toEqual([]);
  });
});

describe("SuperwhisperEngine start and stop", () => {
  it("records the newest history id as the baseline before starting", async () => {
    const { runtime, calls } = fakeRuntime({
      platform: "darwin",
      handler: (name, args) =>
        args[0] === "history" ? json(historyPayload()) : ok(),
    });

    const session = await new SuperwhisperEngine().start(
      contextFor("darwin", runtime)
    );

    expect(calls.map((call) => call.args)).toEqual([
      ["history", "--json"],
      ["start"],
    ]);
    expect(session.baselineId).toBe("baseline");
    expect(session.baselineText).toBe("baseline text");
    expect(session.startedAt).toBe(1_700_000_000_000);
  });

  it("rejects a failed start", async () => {
    const { runtime } = fakeRuntime({
      platform: "darwin",
      handler: (name, args) =>
        args[0] === "history"
          ? json(historyPayload())
          : { stdout: "", stderr: "app not running", code: 1 },
    });

    await expect(
      new SuperwhisperEngine().start(contextFor("darwin", runtime))
    ).rejects.toThrow(/superwhisper start failed/);
  });

  it("calls superwhisper stop", async () => {
    const { runtime, calls } = fakeRuntime({ platform: "darwin" });
    await new SuperwhisperEngine().stop(contextFor("darwin", runtime));

    expect(calls).toEqual([{ name: "superwhisper", args: ["stop"] }]);
  });

  it("rejects a failed stop", async () => {
    const { runtime } = fakeRuntime({
      platform: "darwin",
      handler: () => ({ stdout: "", stderr: "app not running", code: 1 }),
    });

    await expect(
      new SuperwhisperEngine().stop(contextFor("darwin", runtime))
    ).rejects.toThrow(/superwhisper stop failed/);
  });
});

describe("SuperwhisperEngine transcript", () => {
  it("ignores the baseline id and delivers a new transcription exactly once", async () => {
    const { runtime, calls } = fakeRuntime({
      platform: "darwin",
      handler: readQueue([
        { id: "baseline", text: "baseline text" },
        { id: "fresh", text: "fresh text" },
      ]),
    });
    const engine = new SuperwhisperEngine(10, 20);
    const context = contextFor("darwin", runtime);
    const session = await engine.start(context);

    await expect(engine.transcript(context, session)).resolves.toEqual({
      text: "fresh text",
    });
    await expect(engine.transcript(context, session)).rejects.toThrow(
      /did not return a new transcription/
    );

    const reads = calls.filter((call) => call.args[0] === "read");
    expect(reads[0].args).toEqual(["read", "--raw", "--json"]);
    expect(reads.length).toBeGreaterThan(2);
  });

  it("ignores entries timestamped before the recording start minus the allowance", async () => {
    const startedAt = 1_700_000_000_000;
    const stale = {
      id: "stale",
      text: "stale text",
      timestamp: startedAt - 2001,
    };
    const { runtime } = fakeRuntime({
      platform: "darwin",
      clock: startedAt,
      handler: (name, args) =>
        args[0] === "history"
          ? json(historyPayload())
          : args[0] === "read"
            ? json(stale)
            : ok(),
    });
    const engine = new SuperwhisperEngine(10, 20);
    const context = contextFor("darwin", runtime);
    const session = await engine.start(context);

    await expect(engine.transcript(context, session)).rejects.toThrow(
      /did not return a new transcription/
    );
  });

  it("deduplicates id-less entries by baseline and last delivered text", async () => {
    const { runtime } = fakeRuntime({
      platform: "darwin",
      handler: readQueue([{ text: "baseline text" }, { text: "fresh text" }]),
    });
    const engine = new SuperwhisperEngine(10, 20);
    const context = contextFor("darwin", runtime);
    const session = await engine.start(context);

    await expect(engine.transcript(context, session)).resolves.toEqual({
      text: "fresh text",
    });
    await expect(engine.transcript(context, session)).rejects.toThrow(
      /did not return a new transcription/
    );
  });

  it("times out when only the baseline entry is available", async () => {
    const { runtime } = fakeRuntime({
      platform: "darwin",
      handler: readQueue([{ id: "baseline", text: "baseline text" }]),
    });
    const engine = new SuperwhisperEngine(10, 20);
    const context = contextFor("darwin", runtime);
    const session = await engine.start(context);

    await expect(engine.transcript(context, session)).rejects.toThrow(
      /did not return a new transcription/
    );
  });

  it("fails with an actionable history error", async () => {
    const { runtime } = fakeRuntime({
      platform: "darwin",
      handler: () => ({ stdout: "", stderr: "no database", code: 1 }),
    });

    await expect(
      new SuperwhisperEngine().start(contextFor("darwin", runtime))
    ).rejects.toThrow(/superwhisper history failed/);
    await expect(
      new SuperwhisperEngine().start(contextFor("darwin", runtime))
    ).rejects.toThrow(/superwhisper doctor/);
  });
});
