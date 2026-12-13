import { z } from "zod";
import {
  createToolRoutingStage,
  type ToolRoutingDependencies,
} from "../../../src/voice/tools-routing";
import type { JsonSchemaObject } from "../../../src/voice/tools-manifest";
import type {
  LoadedTool,
  NeedleCompletion,
  NeedleRuntime,
} from "../../../src/voice/tools-runtime";

const openProgramArguments: JsonSchemaObject = {
  type: "object",
  properties: {
    program: { type: "string", description: "Installed application name, such as Firefox." },
  },
  required: ["program"],
  additionalProperties: false,
};

const findOnlineArguments: JsonSchemaObject = {
  type: "object",
  properties: {
    query: { type: "string", description: "What to search for." },
    max_results: {
      type: "integer",
      description: "Maximum number of results to return.",
      minimum: 1,
      maximum: 10,
      default: 5,
    },
  },
  required: ["query"],
  additionalProperties: false,
};

function openProgramTool(overrides: Partial<LoadedTool> = {}): LoadedTool {
  return {
    name: "open_program",
    description: "Open an installed application by name.",
    module: "/tmp/voice-tools/open-program.mjs",
    arguments: openProgramArguments,
    confirmation: "required",
    inputSchema: z.object({ program: z.string() }).strict(),
    execute: jest.fn(async ({ program }: { program: string }) => ({ message: `Opened ${program}` })),
    ...overrides,
  };
}

function findOnlineTool(overrides: Partial<LoadedTool> = {}): LoadedTool {
  return {
    name: "find_online",
    description: "Search the web for information about a query.",
    module: "/tmp/voice-tools/find-online.mjs",
    arguments: findOnlineArguments,
    confirmation: "required",
    inputSchema: z
      .object({
        query: z.string(),
        max_results: z.number().int().min(1).max(10).default(5),
      })
      .strict(),
    execute: jest.fn(async ({ query, max_results }: { query: string; max_results: number }) => ({
      message: `Found results for "${query}" (max ${max_results})`,
    })),
    ...overrides,
  };
}

type RoutingHarness = {
  route: (transcript: string) => ReturnType<ReturnType<typeof createToolRoutingStage>["route"]>;
  routeStage: ReturnType<typeof createToolRoutingStage>;
  loadNeedle: jest.Mock;
  close: jest.Mock;
  runtime: NeedleRuntime;
};

function harness(
  tools: LoadedTool[],
  complete: jest.Mock,
  options: ToolRoutingDependencies = {}
): RoutingHarness {
  const close = jest.fn(async () => undefined);
  const runtime: NeedleRuntime = {
    needle: { complete },
    toolNames: tools.map((tool) => tool.name),
    close,
  };
  const loadNeedle = jest.fn(async () => runtime);
  const routeStage = createToolRoutingStage(tools, { loadNeedle, ...options });
  return {
    route: (transcript) => routeStage.route(transcript),
    routeStage,
    loadNeedle,
    close,
    runtime,
  };
}

function completionWith(...calls: unknown[]): NeedleCompletion {
  return { function_calls: calls as NeedleCompletion["function_calls"] };
}

function completionPayload(payload: Record<string, unknown>): NeedleCompletion {
  return payload as NeedleCompletion;
}

describe("voice tool routing incomplete commands (FR-8 regression)", () => {
  describe.each([
    {
      transcript: "Open",
      payload: { suppressed_calls: [{ name: "open_program", arguments: { program: "Open" } }] },
    },
    {
      transcript: "Open it",
      payload: {
        suppressed_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      },
    },
    {
      transcript: "Search the web",
      payload: {
        suppressed_calls: [{ name: "find_online", arguments: { query: "Search the web" } }],
      },
    },
    {
      transcript: "Find online",
      payload: {
        suppressed_calls: [{ name: "find_online", arguments: { query: "Find online" } }],
      },
    },
    {
      transcript: "Launch the app",
      payload: {
        suppressed_calls: [{ name: "open_program", arguments: { program: "Launch the app" } }],
      },
    },
  ])('bare command "$transcript"', ({ transcript, payload }) => {
    it("never invokes a tool and executes nothing", async () => {
      const open = openProgramTool();
      const find = findOnlineTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () => completionPayload(payload));
      const { route } = harness([open, find], complete, { confirm });

      const outcome = await route(transcript);

      expect(outcome.decision).not.toBe("invoke_tools");
      expect(["clarify", "transcribe"]).toContain(outcome.decision);
      expect(outcome.executed).toEqual([]);
      expect(open.execute).not.toHaveBeenCalled();
      expect(find.execute).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  describe.each(["Öffne", "Ouvre"])("invented echoed program %p", (transcript) => {
    it("clarifies for a suppressed call without executing", async () => {
      const tool = openProgramTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () =>
        completionPayload({
          suppressed_calls: [{ name: "open_program", arguments: { program: transcript } }],
        })
      );
      const { route } = harness([tool], complete, { confirm });

      const outcome = await route(transcript);

      expect(outcome.decision).toBe("clarify");
      expect(outcome.executed).toEqual([]);
      expect(tool.execute).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });

    it("clarifies for a fabricated function call without executing", async () => {
      const tool = openProgramTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () =>
        completionWith({ name: "open_program", arguments: { program: transcript } })
      );
      const { route } = harness([tool], complete, { confirm });

      const outcome = await route(transcript);

      expect(outcome.decision).toBe("clarify");
      expect(outcome.executed).toEqual([]);
      expect(tool.execute).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  it("clarifies for a function call with a missing required argument", async () => {
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: {} })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open the browser");

    expect(outcome.decision).toBe("clarify");
    expect(outcome.text).toContain('"open_program"');
    expect(outcome.text).toContain("program is required");
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("clarifies for a selected function call whose required argument is ungrounded", async () => {
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open it");

    expect(outcome.decision).toBe("clarify");
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  describe("negation guard (FR-8)", () => {
    it("transcribes instead of clarifying a suppressed call when validation reports negation", async () => {
      const transcript = "Open";
      const tool = openProgramTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () =>
        completionPayload({
          suppressed_calls: [{ name: "open_program", arguments: { program: "Open" } }],
          validation: { negation: true, ungrounded: [] },
        })
      );
      const { route } = harness([tool], complete, { confirm });

      const outcome = await route(transcript);

      expect(outcome.decision).toBe("transcribe");
      expect(outcome.text).toBe(transcript);
      expect(outcome.executed).toEqual([]);
      expect(tool.execute).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });

    it("transcribes a long hypothetical negative with a grounded suppressed call", async () => {
      const transcript = "Do not open Firefox, I was only quoting an example";
      const tool = openProgramTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () =>
        completionPayload({
          suppressed_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
          validation: { negation: true, ungrounded: [] },
        })
      );
      const { route } = harness([tool], complete, { confirm });

      const outcome = await route(transcript);

      expect(outcome.decision).toBe("transcribe");
      expect(outcome.text).toBe(transcript);
      expect(outcome.executed).toEqual([]);
      expect(tool.execute).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  it("still invokes a complete grounded call after confirmation", async () => {
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open Firefox");

    expect(outcome.decision).toBe("invoke_tools");
    expect(outcome.text).toBe("Opened Firefox");
    expect(outcome.executed).toEqual(["open_program"]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });
});

describe("voice tool routing Polish complete commands (SAA-1566 regression)", () => {
  describe.each([
    {
      transcript: "Otwórz Firefoksa.",
      program: "Firefox",
      shape: "reported ungrounded completion",
      payload: {
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      },
    },
    {
      transcript: "Proszę otworzyć Firefoksa.",
      program: "Firefox",
      shape: "reported ungrounded completion",
      payload: {
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      },
    },
    {
      transcript: "Otwórz Firefoksa.",
      program: "Otwórz Firefoksa",
      shape: "whole-utterance echo completion",
      payload: {
        function_calls: [{ name: "open_program", arguments: { program: "Otwórz Firefoksa" } }],
      },
    },
    {
      transcript: "Proszę otworzyć Firefoksa.",
      program: "Proszę otworzyć Firefoksa",
      shape: "whole-utterance echo completion",
      payload: {
        function_calls: [{ name: "open_program", arguments: { program: "Proszę otworzyć Firefoksa" } }],
      },
    },
  ])("complete Polish command $transcript ($shape)", ({ transcript, program, payload }) => {
    it("invokes open_program and executes it once after confirmation", async () => {
      const tool = openProgramTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () => completionPayload(payload));
      const { route } = harness([tool], complete, { confirm });

      const outcome = await route(transcript);

      expect(outcome.decision).toBe("invoke_tools");
      expect(outcome.executed).toEqual(["open_program"]);
      expect(outcome.executed.length).toBeGreaterThan(0);
      expect(outcome.text).toBe(`Opened ${program}`);
      expect(tool.execute).toHaveBeenCalledTimes(1);
      expect(confirm).toHaveBeenCalledTimes(1);
    });
  });

  it("transcribes an ambiguous suppressed whole-utterance echo instead of invoking", async () => {
    const transcript = "Otwórz przeglądarkę.";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        suppressed_calls: [
          { name: "open_program", arguments: { program: "Otwórz przeglądarkę" } },
        ],
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("transcribe");
    expect(outcome.decision).not.toBe("clarify");
    expect(outcome.decision).not.toBe("invoke_tools");
    expect(outcome.executed).toEqual([]);
    expect(outcome.text).toBe(transcript);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("voice tool routing SAA-1562 guard re-assertion (SAA-1566 regression)", () => {
  describe.each([
    {
      transcript: "Öffne",
      payload: { suppressed_calls: [{ name: "open_program", arguments: { program: "Öffne" } }] },
    },
    {
      transcript: "Ouvre",
      payload: { suppressed_calls: [{ name: "open_program", arguments: { program: "Ouvre" } }] },
    },
    {
      transcript: "Open",
      payload: { suppressed_calls: [{ name: "open_program", arguments: { program: "Open" } }] },
    },
    {
      transcript: "Open it",
      payload: {
        suppressed_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      },
    },
    {
      transcript: "Search the web",
      payload: {
        suppressed_calls: [{ name: "find_online", arguments: { query: "Search the web" } }],
      },
    },
    {
      transcript: "Find online",
      payload: {
        suppressed_calls: [{ name: "find_online", arguments: { query: "Find online" } }],
      },
    },
  ])('incomplete or ambiguous command "$transcript"', ({ transcript, payload }) => {
    it("clarifies or transcribes without executing or confirming", async () => {
      const open = openProgramTool();
      const find = findOnlineTool();
      const confirm = jest.fn(async () => true);
      const complete = jest.fn(async () => completionPayload(payload));
      const { route } = harness([open, find], complete, { confirm });

      const outcome = await route(transcript);

      expect(["clarify", "transcribe"]).toContain(outcome.decision);
      expect(outcome.decision).not.toBe("invoke_tools");
      expect(outcome.executed).toEqual([]);
      expect(open.execute).not.toHaveBeenCalled();
      expect(find.execute).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  it("invokes when a short utterance grounds the argument despite ungrounded validation", async () => {
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open Firefox");

    expect(outcome.decision).toBe("invoke_tools");
    expect(outcome.executed).toEqual(["open_program"]);
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("clarifies when the same ungrounded validation names an argument absent from the short utterance", async () => {
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open it");

    expect(outcome.decision).toBe("clarify");
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("voice tool routing SAA-1571 echo and ungrounded bounds", () => {
  it("clarifies a selected 5+ word whole-utterance echo of a non-search argument", async () => {
    const transcript = "Open the Firefox browser now";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "open_program", arguments: { program: transcript } }],
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("clarify");
    expect(outcome.decision).not.toBe("invoke_tools");
    expect(outcome.text).toContain("must be stated separately from the command");
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("clarifies a selected 5+ word whole-utterance echo of a search query argument", async () => {
    const transcript = "Search the web for weather";
    const tool = findOnlineTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "find_online", arguments: { query: transcript, max_results: 5 } }],
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("clarify");
    expect(outcome.decision).not.toBe("invoke_tools");
    expect(outcome.text).toContain("must be stated separately from the command");
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("clarifies a selected 4+ word utterance whose required argument is ungrounded", async () => {
    const transcript = "Open the browser now";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("clarify");
    expect(outcome.decision).not.toBe("invoke_tools");
    expect(outcome.text).toContain("was not stated in the request");
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("invokes a selected 4+ word utterance when the argument is inflectionally grounded", async () => {
    const transcript = "Proszę otworzyć Firefoksa teraz";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () =>
      completionPayload({
        function_calls: [{ name: "open_program", arguments: { program: "Firefox" } }],
        validation: { ungrounded: ["open_program.program"], negation: false },
      })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("invoke_tools");
    expect(outcome.executed).toEqual(["open_program"]);
    expect(outcome.text).toBe("Opened Firefox");
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
