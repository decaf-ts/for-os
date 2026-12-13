import { resolve } from "node:path";
import { z } from "zod";
import { parseConfig, type Config } from "../../../src/voice/config";
import type { RecordingSession } from "../../../src/voice/engine-types";
import type { KeyboardEventLike } from "../../../src/voice/hotkey";
import { pasteTranscript, type RunCommand } from "../../../src/voice/output";
import type { EngineRuntime } from "../../../src/voice/runtime";
import { runVoiceService } from "../../../src/voice/service";
import type { ToolRoutingStage } from "../../../src/voice/tools-routing";
import { loadToolManifest } from "../../../src/voice/tools-manifest";
import type {
  LoadedTool,
  NeedleCompletion,
  NeedleRuntime,
  VoiceToolPreparation,
} from "../../../src/voice/tools-runtime";
import * as toolsRouting from "../../../src/voice/tools-routing";
import * as toolsRuntime from "../../../src/voice/tools-runtime";

jest.mock("../../../src/voice/output", () => {
  const actual = jest.requireActual("../../../src/voice/output");
  return { ...actual, pasteTranscript: jest.fn() };
});

const pasteMock = pasteTranscript as unknown as jest.Mock;
const triggerKeycode = 57;
const fixtureManifestPath = resolve(
  __dirname,
  "fixtures/voice-tools/voice-tools.json"
);

const signalBaseline = new Set<unknown>([
  ...process.listeners("SIGINT"),
  ...process.listeners("SIGTERM"),
]);

type Call = { name: string; args: string[]; input?: string };

function runFake(): { calls: Call[]; run: RunCommand & jest.Mock } {
  const calls: Call[] = [];
  const run = jest.fn((name: string, args: string[], input?: string) => {
    calls.push({ name, args, input });
    if (name === "xdotool" && args[0] === "getwindowclassname") return "gnome-terminal\n";
    return "42\n";
  });
  return { calls, run: run as RunCommand & jest.Mock };
}

function fakeRuntime(): EngineRuntime {
  return {
    platform: "linux",
    env: {},
    run: async () => ({ stdout: "", stderr: "", code: 0 }),
    probeCommand: () => true,
    makeTempDir: async (prefix) => `/tmp/${prefix}service-routing-test`,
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

type EngineFake = {
  id: "voxtype";
  label: string;
  summary: string;
  platforms: NodeJS.Platform[];
  probe: jest.Mock;
  prepare: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
  transcript: jest.Mock;
  cleanup: jest.Mock;
  dispose: jest.Mock;
};

function fakeEngine(
  text = "hello",
  session: RecordingSession = { startedAt: 1_700_000_000_000 }
): EngineFake {
  return {
    id: "voxtype",
    label: "Voxtype",
    summary: "fake engine for voice routing service tests",
    platforms: ["linux"],
    probe: jest.fn(async () => ({ available: true, detail: "fake ready" })),
    prepare: jest.fn(async () => undefined),
    start: jest.fn(async () => session),
    stop: jest.fn(async () => undefined),
    transcript: jest.fn(async () => ({ text })),
    cleanup: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
  };
}

type UiohookFake = {
  module: {
    uIOhook: { on: jest.Mock; start: jest.Mock; stop: jest.Mock };
    UiohookKey: Record<string, number>;
  };
  hooks: { on: jest.Mock; start: jest.Mock; stop: jest.Mock };
  listeners: {
    keydown: Array<(event: KeyboardEventLike) => void>;
    keyup: Array<(event: KeyboardEventLike) => void>;
  };
  press: () => void;
  release: () => void;
};

function fakeUiohook(): UiohookFake {
  const listeners: UiohookFake["listeners"] = { keydown: [], keyup: [] };
  const hooks = {
    on: jest.fn((event: "keydown" | "keyup", listener: (e: KeyboardEventLike) => void) => {
      listeners[event].push(listener);
    }),
    start: jest.fn(),
    stop: jest.fn(),
  };
  const event = (): KeyboardEventLike => ({
    keycode: triggerKeycode,
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
  });
  return {
    module: { uIOhook: hooks, UiohookKey: { Space: triggerKeycode } },
    hooks,
    listeners,
    press: () => {
      for (const listener of listeners.keydown.slice()) listener(event());
    },
    release: () => {
      for (const listener of listeners.keyup.slice()) listener(event());
    },
  };
}

function voiceConfig(argv: string[] = []): Config {
  const config = parseConfig(argv, {}, "linux");
  if (!config) throw new Error("expected a resolved voice config");
  return config;
}

function toolsConfig(argv: string[] = []): Config {
  return voiceConfig(["--tools-config", fixtureManifestPath, ...argv]);
}

function openProgramTool(execute: jest.Mock): LoadedTool {
  return {
    name: "open_program",
    description: "Open an installed application by name.",
    module: resolve(__dirname, "fixtures/voice-tools/open-program.mjs"),
    arguments: {
      type: "object",
      properties: {
        program: {
          type: "string",
          description: "Installed application name, such as Firefox.",
        },
      },
      required: ["program"],
      additionalProperties: false,
    },
    confirmation: "required",
    inputSchema: z.object({ program: z.string() }).strict(),
    execute,
  };
}

function preparedTools(
  execute: jest.Mock = jest.fn(async ({ program }: { program: string }) => ({
    message: `Opened ${program}`,
  }))
): VoiceToolPreparation {
  const manifest = loadToolManifest(fixtureManifestPath);
  return {
    manifest,
    tools: [openProgramTool(execute)],
    diagnostics: [],
  };
}

function needleRuntime(
  complete: jest.Mock
): NeedleRuntime & { close: jest.Mock } {
  return {
    needle: { complete },
    toolNames: ["open_program"],
    close: jest.fn(async () => undefined),
  };
}

function toolCall(program: string): NeedleCompletion {
  return {
    function_calls: [{ name: "open_program", arguments: { program } }],
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 100; index++) await Promise.resolve();
}

type BootDependencies = {
  tools?: VoiceToolPreparation;
  routing?: ToolRoutingStage;
  routingOptions?: {
    loadNeedle?: (tools: readonly LoadedTool[]) => Promise<NeedleRuntime>;
    confirm?: () => Promise<boolean>;
  };
  run?: RunCommand;
};

async function boot(
  config: Config,
  engine: EngineFake = fakeEngine(),
  dependencies: BootDependencies = {}
): Promise<{ running: Promise<void>; engine: EngineFake; uiohook: UiohookFake }> {
  const uiohook = fakeUiohook();
  const running = runVoiceService(config, "linux", {}, {
    engine,
    runtime: fakeRuntime(),
    loadUiohook: async () => uiohook.module,
    run: dependencies.run ?? runFake().run,
    ...dependencies,
  });
  await settle();
  return { running, engine, uiohook };
}

async function shutdown(running: Promise<void>): Promise<void> {
  const listeners = process
    .listeners("SIGINT")
    .filter((listener) => !signalBaseline.has(listener));
  const handler = listeners[listeners.length - 1];
  if (!handler) throw new Error("voice service did not register a SIGINT handler");
  (handler as () => void)();
  await running;
}

async function dictate(uiohook: UiohookFake): Promise<void> {
  uiohook.press();
  await settle();
  uiohook.release();
  uiohook.press();
  await settle();
}

function callOrder(mock: jest.Mock): number {
  return mock.mock.invocationCallOrder[0];
}

let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  pasteMock.mockReset();
  pasteMock.mockResolvedValue("pasted");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  jest.restoreAllMocks();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalBaseline.has(listener)) {
        process.removeListener(signal, listener as (...args: unknown[]) => void);
      }
    }
  }
});

const lockedTarget = {
  targetWindow: {
    platform: "linux",
    id: "42",
    className: "gnome-terminal",
  },
};

describe("runVoiceService routing integration", () => {
  it("routes after transcription, pastes the routed result and keeps the locked target", async () => {
    const execute = jest.fn(async ({ program }: { program: string }) => ({
      message: `Opened ${program}`,
    }));
    const prepared = preparedTools(execute);
    const complete = jest.fn(async () => toolCall("Firefox"));
    const runtime = needleRuntime(complete);
    const engine = fakeEngine("  open   Firefox  ");
    pasteMock.mockResolvedValue("Opened Firefox");

    const { running, uiohook } = await boot(toolsConfig(["--mode", "toggle"]), engine, {
      tools: prepared,
      routingOptions: {
        loadNeedle: async () => runtime,
        confirm: async () => true,
      },
    });

    await dictate(uiohook);

    expect(engine.transcript).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith("  open   Firefox  ");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      { program: "Firefox" },
      expect.objectContaining({ toolName: "open_program" })
    );
    expect(pasteMock).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledWith(
      "Opened Firefox",
      expect.objectContaining({ mode: "toggle" }),
      lockedTarget
    );
    expect(callOrder(engine.transcript)).toBeLessThan(callOrder(complete));
    expect(callOrder(complete)).toBeLessThan(callOrder(pasteMock));

    await shutdown(running);
    expect(runtime.close).toHaveBeenCalledTimes(1);
  });

  it("pastes the engine transcript byte-for-byte for the FR-7 mention negative", async () => {
    const transcript = "  I might   open Firefox later.\n";
    const execute = jest.fn(async () => ({ message: "should not run" }));
    const complete = jest.fn(async () => ({ function_calls: [] }));
    const runtime = needleRuntime(complete);
    const confirm = jest.fn(async () => true);
    pasteMock.mockResolvedValue(transcript);

    const { running, uiohook } = await boot(toolsConfig(["--mode", "toggle"]), fakeEngine(transcript), {
      tools: preparedTools(execute),
      routingOptions: { loadNeedle: async () => runtime, confirm },
    });

    await dictate(uiohook);

    expect(complete).toHaveBeenCalledWith(transcript);
    expect(pasteMock).toHaveBeenCalledTimes(1);
    expect(pasteMock.mock.calls[0][0]).toBe(transcript);
    expect(execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    await shutdown(running);
  });

  it("executes nothing and pastes the transcript when confirmation is denied", async () => {
    const transcript = "Open Firefox";
    const execute = jest.fn(async () => ({ message: "should not run" }));
    const complete = jest.fn(async () => toolCall("Firefox"));
    const confirm = jest.fn(async () => false);
    pasteMock.mockResolvedValue(transcript);

    const { running, uiohook } = await boot(toolsConfig(["--mode", "toggle"]), fakeEngine(transcript), {
      tools: preparedTools(execute),
      routingOptions: {
        loadNeedle: async () => needleRuntime(complete),
        confirm,
      },
    });

    await dictate(uiohook);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"open_program" was not confirmed')
    );
    expect(pasteMock).toHaveBeenCalledWith(
      transcript,
      expect.objectContaining({ mode: "toggle" }),
      lockedTarget
    );

    await shutdown(running);
  });

  it("reports an unlisted routed tool and falls back to the verbatim transcript", async () => {
    const transcript = "Delete everything";
    const execute = jest.fn(async () => ({ message: "should not run" }));
    const complete = jest.fn(async () => ({
      function_calls: [{ name: "delete_everything", arguments: {} }],
    }));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    pasteMock.mockResolvedValue(transcript);

    const { running, uiohook } = await boot(toolsConfig(["--mode", "toggle"]), fakeEngine(transcript), {
      tools: preparedTools(execute),
      routingOptions: { loadNeedle: async () => needleRuntime(complete) },
    });

    await dictate(uiohook);

    expect(execute).not.toHaveBeenCalled();
    expect(pasteMock.mock.calls[0][0]).toBe(transcript);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('unlisted tool "delete_everything"')
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "Voice tool routing failed; the verbatim transcript was pasted."
    );

    await shutdown(running);
  });

  it("closes the injected routing stage during shutdown", async () => {
    const routing: ToolRoutingStage = {
      route: jest.fn(async () => ({
        decision: "transcribe" as const,
        text: "hello",
        executed: [],
        warnings: [],
        errors: [],
      })),
      close: jest.fn(async () => undefined),
    };

    const { running } = await boot(toolsConfig(), fakeEngine("hello"), {
      tools: preparedTools(),
      routing,
    });

    await shutdown(running);

    expect(routing.close).toHaveBeenCalledTimes(1);
    expect(routing.route).not.toHaveBeenCalled();
  });
});

describe("runVoiceService without a tools config (FR-1)", () => {
  it("does not prepare tools or construct routing and pastes exactly as before", async () => {
    const prepareSpy = jest.spyOn(toolsRuntime, "prepareVoiceTools");
    const needleSpy = jest.spyOn(toolsRuntime, "createNeedleRuntime");
    const stageSpy = jest.spyOn(toolsRouting, "createToolRoutingStage");
    pasteMock.mockResolvedValue("hello");

    const { running, uiohook } = await boot(voiceConfig(["--mode", "toggle"]), fakeEngine("hello"));

    await dictate(uiohook);

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(needleSpy).not.toHaveBeenCalled();
    expect(stageSpy).not.toHaveBeenCalled();
    expect(pasteMock).toHaveBeenCalledTimes(1);
    expect(pasteMock).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ mode: "toggle" }),
      lockedTarget
    );

    await shutdown(running);
  });
});
