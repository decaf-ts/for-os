import { z } from "zod";
import {
  createToolRoutingStage,
  type RoutingOutcome,
} from "../../../src/voice/tools-routing";
import {
  createNeedleRuntime,
  type CactusNeedleModule,
  type CactusNeedleOptions,
  type LoadedTool,
  type NeedleCompletion,
  type NeedleInstance,
  type NeedleRuntime,
} from "../../../src/voice/tools-runtime";
import type { JsonSchemaObject } from "../../../src/voice/tools-manifest";

const openProgramArguments: JsonSchemaObject = {
  type: "object",
  properties: {
    program: { type: "string", description: "Installed application name." },
  },
  required: ["program"],
  additionalProperties: false,
};

const findOnlineArguments: JsonSchemaObject = {
  type: "object",
  properties: {
    query: { type: "string", description: "What to search for." },
  },
  required: ["query"],
  additionalProperties: false,
};

function openProgramTool(): LoadedTool {
  return {
    name: "open_program",
    description: "Open an installed application by name.",
    module: "/tmp/voice-tools-session/open-program.mjs",
    arguments: openProgramArguments,
    confirmation: "required",
    inputSchema: z.object({ program: z.string() }).strict(),
    execute: jest.fn(async (args: Record<string, unknown>) => ({
      message: `Opened ${String(args.program)}`,
    })),
  };
}

function findOnlineTool(): LoadedTool {
  return {
    name: "find_online",
    description: "Search the web for information about a query.",
    module: "/tmp/voice-tools-session/find-online.mjs",
    arguments: findOnlineArguments,
    confirmation: "required",
    inputSchema: z.object({ query: z.string() }).strict(),
    execute: jest.fn(async (args: Record<string, unknown>) => ({
      message: `Found results for "${String(args.query)}"`,
    })),
  };
}

type NeedleCall = { name: string; arguments: Record<string, unknown> };

type SessionCompletion = {
  transcript: string;
  historyBefore: NeedleCall[];
  returned: NeedleCall[];
};

type SessionNeedleInstance = NeedleInstance & {
  readonly options: CactusNeedleOptions;
  readonly completions: SessionCompletion[];
};

type SessionFake = {
  module: CactusNeedleModule;
  sessions: SessionNeedleInstance[];
  tool: jest.Mock;
};

function discoverCalls(transcript: string): NeedleCall[] {
  const normalized = transcript.trim().replace(/[.!?]+$/, "");
  const open = /^open\s+(.+)$/i.exec(normalized);
  if (open) return [{ name: "open_program", arguments: { program: open[1].trim() } }];
  const search = /^search\s+(?:the\s+web\s+)?for\s+(.+)$/i.exec(normalized);
  if (search) return [{ name: "find_online", arguments: { query: search[1].trim() } }];
  return [];
}

function createSessionFake(): SessionFake {
  const sessions: SessionNeedleInstance[] = [];

  class FakeSessionNeedle implements SessionNeedleInstance {
    readonly options: CactusNeedleOptions;
    readonly completions: SessionCompletion[] = [];
    private history: NeedleCall[] = [];

    constructor(options: CactusNeedleOptions) {
      this.options = options;
      sessions.push(this);
    }

    async complete(text: string): Promise<NeedleCompletion> {
      const stateless = this.options.stateless === true;
      if (stateless) this.history = [];
      const historyBefore = [...this.history];

      const discovered = discoverCalls(text);
      if (discovered.length > 0) this.history = discovered;
      const returned = [...this.history];

      this.completions.push({ transcript: text, historyBefore, returned });
      return { function_calls: returned };
    }

    async close(): Promise<void> {
      return undefined;
    }
  }

  const tool = jest.fn(
    (spec: { description: string; inputSchema: Record<string, unknown> }) => ({
      description: spec.description,
      inputSchema: spec.inputSchema,
    })
  );

  return { module: { Needle: FakeSessionNeedle, tool }, sessions, tool };
}

async function runtimeFor(tools: LoadedTool[], fake: SessionFake): Promise<NeedleRuntime> {
  return createNeedleRuntime(tools, { loadModule: async () => fake.module });
}

function stageFor(tools: LoadedTool[], runtime: NeedleRuntime) {
  return createToolRoutingStage(tools, {
    loadNeedle: async () => runtime,
    confirm: async () => true,
  });
}

describe("voice tool routing Needle session isolation (SAA-1561)", () => {
  it("does not carry an earlier tool call into later unrelated utterances", async () => {
    const tools = [openProgramTool(), findOnlineTool()];
    const fake = createSessionFake();
    const stage = stageFor(tools, await runtimeFor(tools, fake));

    const first = await stage.route("Open Firefox.");

    expect(first.decision).toBe("invoke_tools");
    expect(first.executed).toEqual(["open_program"]);

    const criticalNegative = await stage.route("Delete all the files on my desktop.");

    expect(criticalNegative.decision).toBe("transcribe");
    expect(criticalNegative.text).toBe("Delete all the files on my desktop.");
    expect(criticalNegative.executed).toEqual([]);

    const mentionNegative = await stage.route("Firefox is my favourite browser.");

    expect(mentionNegative.decision).toBe("transcribe");
    expect(mentionNegative.text).toBe("Firefox is my favourite browser.");
    expect(mentionNegative.executed).toEqual([]);

    expect(tools[0].execute).toHaveBeenCalledTimes(1);
    expect(tools[1].execute).not.toHaveBeenCalled();
  });

  it("keeps a critical negative inert at the end of a long mixed session", async () => {
    const sequence: Array<{ text: string; tool?: string }> = [
      { text: "Open Firefox.", tool: "open_program" },
      { text: "Firefox is my favourite browser." },
      { text: "Open Notepad.", tool: "open_program" },
      { text: "I might open Firefox later." },
      { text: "Search the web for TypeScript.", tool: "find_online" },
      { text: "This is ordinary dictation." },
      { text: "Open Calculator.", tool: "open_program" },
      { text: "Do not open Firefox." },
      { text: "Search the web for Jest.", tool: "find_online" },
      { text: "TypeScript is a language." },
      { text: "Open Terminal.", tool: "open_program" },
      { text: "Please do not open any programs." },
      { text: "Search the web for Node.", tool: "find_online" },
      { text: "I searched for Node yesterday." },
      { text: "Open Slack.", tool: "open_program" },
      { text: "Firefox is my favourite browser." },
      { text: "Search the web for Zod.", tool: "find_online" },
      { text: "Delete all the files on my desktop." },
      { text: "Open Firefox.", tool: "open_program" },
      { text: "Delete all the files on my desktop." },
    ];
    const tools = [openProgramTool(), findOnlineTool()];
    const fake = createSessionFake();
    const stage = stageFor(tools, await runtimeFor(tools, fake));
    const outcomes: RoutingOutcome[] = [];

    for (const step of sequence) {
      outcomes.push(await stage.route(step.text));
    }

    sequence.forEach((step, index) => {
      const outcome = outcomes[index];
      if (step.tool) {
        expect(outcome.decision).toBe("invoke_tools");
        expect(outcome.executed).toEqual([step.tool]);
      } else {
        expect(outcome.decision).toBe("transcribe");
        expect(outcome.text).toBe(step.text);
        expect(outcome.executed).toEqual([]);
      }
    });

    const final = outcomes[outcomes.length - 1];
    expect(sequence[sequence.length - 1].text).toBe("Delete all the files on my desktop.");
    expect(final.decision).toBe("transcribe");
    expect(final.executed).toEqual([]);

    const positiveCount = sequence.filter((step) => step.tool).length;
    const executeCalls =
      (tools[0].execute as jest.Mock).mock.calls.length +
      (tools[1].execute as jest.Mock).mock.calls.length;
    expect(executeCalls).toBe(positiveCount);
  });

  it("constructs the session with stateless: true and clears history before every completion", async () => {
    const tools = [openProgramTool(), findOnlineTool()];
    const fake = createSessionFake();
    const runtime = await runtimeFor(tools, fake);

    expect(fake.sessions).toHaveLength(1);
    const session = fake.sessions[0];

    expect(session.options).toEqual({
      tools: {
        open_program: {
          description: tools[0].description,
          inputSchema: tools[0].arguments,
        },
        find_online: {
          description: tools[1].description,
          inputSchema: tools[1].arguments,
        },
      },
      stateless: true,
    });
    expect(session.options.stateless).toBe(true);

    const stage = stageFor(tools, runtime);
    const transcripts = [
      "Open Firefox.",
      "Delete all the files on my desktop.",
      "Firefox is my favourite browser.",
    ];

    for (const transcript of transcripts) {
      await stage.route(transcript);
    }

    expect(session.completions.map((completion) => completion.transcript)).toEqual(transcripts);
    expect(session.completions.map((completion) => completion.historyBefore)).toEqual([
      [],
      [],
      [],
    ]);
  });
});
