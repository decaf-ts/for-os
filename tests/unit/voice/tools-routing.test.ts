import { PassThrough } from "node:stream";
import { resolve } from "node:path";
import { z } from "zod";
import {
  createToolRoutingStage,
  serializeToolResult,
  validateToolArguments,
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_ROUTING_TIMEOUT_MS,
  MAX_TOOL_RESULT_BYTES,
  type ToolRoutingDependencies,
} from "../../../src/voice/tools-routing";
import {
  loadToolManifest,
  parseToolManifest,
  type JsonSchemaObject,
} from "../../../src/voice/tools-manifest";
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

async function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

function nonTtyStreams(): {
  input: PassThrough & { isTTY: boolean };
  output: PassThrough & { isTTY: boolean };
  outputText: () => string;
} {
  const input = new PassThrough() as PassThrough & { isTTY: boolean };
  const output = new PassThrough() as PassThrough & { isTTY: boolean };
  input.isTTY = false;
  output.isTTY = false;
  let text = "";
  output.on("data", (chunk) => {
    text += String(chunk);
  });
  return { input, output, outputText: () => text };
}

describe("voice tool routing constants", () => {
  it("keeps the documented safety defaults", () => {
    expect(DEFAULT_ROUTING_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_EXECUTION_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_MAX_TOOL_CALLS).toBe(4);
    expect(MAX_TOOL_RESULT_BYTES).toBe(100 * 1024);
  });
});

describe("voice tool routing transcribe fallback (FR-6/FR-7)", () => {
  it("returns the engine transcript byte-for-byte when Needle selects no tool", async () => {
    const transcript = "  I might open   Firefox later.\nPlease keep this wording. ";
    const tool = openProgramTool();
    const complete = jest.fn(async () => completionWith());
    const { route, loadNeedle } = harness([tool], complete);

    const outcome = await route(transcript);

    expect(outcome).toEqual({
      decision: "transcribe",
      text: transcript,
      executed: [],
      warnings: [],
      errors: [],
    });
    expect(outcome.text).toBe(transcript);
    expect(loadNeedle).toHaveBeenCalledTimes(1);
    expect(loadNeedle).toHaveBeenCalledWith([tool]);
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("never invokes open_program for the FR-7 mention negative", async () => {
    const transcript = "I might open Firefox later";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () => completionWith());
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(complete).toHaveBeenCalledWith(transcript);
    expect(outcome.decision).toBe("transcribe");
    expect(outcome.text).toBe(transcript);
    expect(outcome.executed).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("treats a completion without function_calls as a no-tool decision", async () => {
    const transcript = "This is ordinary dictation.";
    const complete = jest.fn(async () => ({}));
    const { route } = harness([openProgramTool()], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("transcribe");
    expect(outcome.text).toBe(transcript);
  });

  it("skips Needle entirely for an empty transcript", async () => {
    const complete = jest.fn(async () => completionWith());
    const { route, loadNeedle } = harness([openProgramTool()], complete);

    const outcome = await route("   \n\t ");

    expect(outcome.decision).toBe("transcribe");
    expect(outcome.text).toBe("   \n\t ");
    expect(complete).not.toHaveBeenCalled();
    expect(loadNeedle).not.toHaveBeenCalled();
  });
});

describe("voice tool routing clarification (FR-8)", () => {
  it("asks a concise question for a missing required argument and executes nothing", async () => {
    const transcript = "Open the browser";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => true);
    const complete = jest.fn(async () => completionWith({ name: "open_program", arguments: {} }));
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("clarify");
    expect(outcome.text).toContain('"open_program"');
    expect(outcome.text).toContain("more information");
    expect(outcome.text).toContain("program is required");
    expect(outcome.text).not.toBe(transcript);
    expect(outcome.executed).toEqual([]);
    expect(outcome.errors).toEqual([]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("clarifies instead of executing when the arguments contain an undeclared field", async () => {
    const transcript = "Open Firefox forcefully";
    const tool = openProgramTool();
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox", force: true } })
    );
    const { route } = harness([tool], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("clarify");
    expect(outcome.text).toContain('"open_program"');
    expect(tool.execute).not.toHaveBeenCalled();
  });
});

describe("voice tool routing rejection paths", () => {
  it("rejects an unlisted tool and falls back to the verbatim transcript", async () => {
    const transcript = "Delete every file";
    const tool = openProgramTool();
    const complete = jest.fn(async () =>
      completionWith({ name: "DELETE_ALL", arguments: { path: "/" } })
    );
    const { route } = harness([tool], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.executed).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]).toContain('unlisted tool "DELETE_ALL"');
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("rejects a non-array function_calls payload as malformed routing output", async () => {
    const transcript = "Open Firefox";
    const complete = jest.fn(async () => ({ function_calls: "open_program" }));
    const { route } = harness([openProgramTool()], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.errors[0]).toContain("malformed output");
  });

  it("rejects a tool call without a usable name", async () => {
    const transcript = "Open Firefox";
    const complete = jest.fn(async () => completionWith({ arguments: { program: "Firefox" } }));
    const { route } = harness([openProgramTool()], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.errors[0]).toContain("malformed tool call");
  });

  it("rejects a null completion as malformed routing output", async () => {
    const transcript = "Open Firefox";
    const complete = jest.fn(async () => null);
    const { route } = harness([openProgramTool()], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.errors[0]).toContain("malformed output");
  });

  it("rejects a routing result that exceeds maxToolCalls before executing anything", async () => {
    const transcript = "Open Firefox and Chrome";
    const tool = openProgramTool();
    const complete = jest.fn(async () =>
      completionWith(
        { name: "open_program", arguments: { program: "Firefox" } },
        { name: "open_program", arguments: { program: "Chrome" } }
      )
    );
    const { route } = harness([tool], complete, { maxToolCalls: 1 });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.errors[0]).toContain("exceeding the limit of 1");
    expect(tool.execute).not.toHaveBeenCalled();
  });
});

describe("voice tool argument validation (manifest + Zod)", () => {
  it("reports missing manifest-required arguments", () => {
    const validation = validateToolArguments(openProgramTool(), {});

    expect(validation.valid).toBe(false);
    if (validation.valid) throw new Error("expected invalid arguments");
    expect(validation.issues).toContain("program is required");
  });

  it("reports undeclared arguments from both the manifest and the Zod schema", () => {
    const validation = validateToolArguments(openProgramTool(), {
      program: "Firefox",
      force: true,
    });

    expect(validation.valid).toBe(false);
    if (validation.valid) throw new Error("expected invalid arguments");
    expect(validation.issues.some((issue) => issue.includes('unexpected argument "force"'))).toBe(
      true
    );
    expect(validation.issues.some((issue) => issue.includes("Unrecognized key"))).toBe(true);
  });

  it("reports manifest type mismatches", () => {
    const validation = validateToolArguments(openProgramTool(), { program: 42 });

    expect(validation.valid).toBe(false);
    if (validation.valid) throw new Error("expected invalid arguments");
    expect(validation.issues).toContain("program must be a string");
  });

  it("applies Zod-only constraints the manifest cannot express", () => {
    const tool = openProgramTool({
      inputSchema: z.object({ program: z.string().min(5) }).strict(),
    });

    const validation = validateToolArguments(tool, { program: "abc" });

    expect(validation.valid).toBe(false);
    if (validation.valid) throw new Error("expected invalid arguments");
    expect(validation.issues.some((issue) => issue.startsWith("program:"))).toBe(true);
  });

  it("rejects non-object argument payloads", () => {
    const validation = validateToolArguments(openProgramTool(), ["Firefox"]);

    expect(validation.valid).toBe(false);
    if (validation.valid) throw new Error("expected invalid arguments");
    expect(validation.issues).toEqual(["arguments must be a JSON object"]);
  });

  it("validates every call before executing any of them", async () => {
    const open = openProgramTool({ confirmation: "none" });
    const find = findOnlineTool({ confirmation: "none" });
    const complete = jest.fn(async () =>
      completionWith(
        { name: "open_program", arguments: { program: "Firefox" } },
        { name: "find_online", arguments: {} }
      )
    );
    const { route } = harness([open, find], complete);

    const outcome = await route("Open Firefox and search");

    expect(outcome.decision).toBe("clarify");
    expect(outcome.text).toContain('"find_online"');
    expect(outcome.text).toContain("query is required");
    expect(open.execute).not.toHaveBeenCalled();
    expect(find.execute).not.toHaveBeenCalled();
  });

  it("clarifies instead of executing when an argument has the wrong type", async () => {
    const tool = openProgramTool();
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: 42 } })
    );
    const { route } = harness([tool], complete);

    const outcome = await route("Open forty two");

    expect(outcome.decision).toBe("clarify");
    expect(outcome.text).toContain("program must be a string");
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("passes Zod defaults through to execution", async () => {
    const tool = findOnlineTool();
    const complete = jest.fn(async () =>
      completionWith({ name: "find_online", arguments: { query: "typescript" } })
    );
    const { route } = harness([tool], complete, { confirm: jest.fn(async () => true) });

    const outcome = await route("Search for typescript");

    expect(outcome.decision).toBe("invoke_tools");
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(tool.execute).toHaveBeenCalledWith(
      { query: "typescript", max_results: 5 },
      expect.objectContaining({ toolName: "find_online" })
    );
    expect(outcome.text).toBe('Found results for "typescript" (max 5)');
  });
});

describe("voice tool confirmation gating", () => {
  it("denies a required tool when confirmation is refused and pastes the transcript", async () => {
    const transcript = "Open Firefox";
    const tool = openProgramTool();
    const confirm = jest.fn(async () => false);
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("transcribe");
    expect(outcome.text).toBe(transcript);
    expect(outcome.executed).toEqual([]);
    expect(outcome.warnings[0]).toContain('"open_program" was not confirmed');
    expect(confirm).toHaveBeenCalledWith({ tool });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("executes a required tool after confirmation", async () => {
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

  it("does not prompt for confirmation: none", async () => {
    const tool = openProgramTool({ confirmation: "none" });
    const confirm = jest.fn(async () => false);
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open Firefox");

    expect(outcome.decision).toBe("invoke_tools");
    expect(confirm).not.toHaveBeenCalled();
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });

  it("defaults an omitted manifest confirmation policy to required", async () => {
    const manifest = parseToolManifest(
      {
        version: 1,
        tools: [
          {
            name: "open_program",
            description: "Open an installed application by name.",
            module: "./open-program.mjs",
            arguments: openProgramArguments,
          },
        ],
      },
      "/tmp/voice-routing/manifest.json",
      { checkModulePaths: false }
    );
    expect(manifest.tools[0].confirmation).toBe("required");

    const tool = openProgramTool({ confirmation: manifest.tools[0].confirmation });
    const confirm = jest.fn(async () => false);
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete, { confirm });

    const outcome = await route("Open Firefox");

    expect(outcome.decision).toBe("transcribe");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("defaults to a terminal prompt that denies without an interactive TTY", async () => {
    const transcript = "Open Firefox";
    const tool = openProgramTool();
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const streams = nonTtyStreams();
    const report = jest.fn();
    const { route } = harness([tool], complete, {
      input: streams.input,
      output: streams.output,
      report,
    });

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("transcribe");
    expect(outcome.text).toBe(transcript);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.stringContaining("no interactive terminal"));
    expect(streams.outputText()).toBe("");
  });
});

describe("voice tool output bounds", () => {
  it("rejects non-JSON-serializable values from serializeToolResult", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const circularResult = serializeToolResult(circular);
    const bigintResult = serializeToolResult({ value: BigInt(1) });

    expect(circularResult.ok).toBe(false);
    expect(bigintResult.ok).toBe(false);
    if (circularResult.ok || bigintResult.ok) {
      throw new Error("expected non-serializable values to be rejected");
    }
    expect(circularResult.message).toContain("not JSON-serializable");
    expect(bigintResult.message).toContain("not JSON-serializable");
  });

  it("truncates oversized output with the explicit marker inside the byte cap", () => {
    const result = serializeToolResult("a".repeat(500), 64);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a serializable result");
    expect(result.truncated).toBe(true);
    expect(result.text.endsWith("\n… [truncated: tool output exceeded 64 bytes]")).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(64);
  });

  it("rejects a non-JSON-serializable tool result and pastes the transcript", async () => {
    const transcript = "Open Firefox";
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const tool = openProgramTool({
      confirmation: "none",
      execute: jest.fn(async () => circular),
    });
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete);

    const outcome = await route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.executed).toEqual([]);
    expect(outcome.errors[0]).toContain("not JSON-serializable");
  });

  it("truncates an oversized tool result before pasting it", async () => {
    const tool = findOnlineTool({
      confirmation: "none",
      execute: jest.fn(async () => "x".repeat(500)),
    });
    const complete = jest.fn(async () =>
      completionWith({ name: "find_online", arguments: { query: "typescript" } })
    );
    const { route } = harness([tool], complete, { maxResultBytes: 64 });

    const outcome = await route("Search for typescript");

    expect(outcome.decision).toBe("invoke_tools");
    expect(outcome.executed).toEqual(["find_online"]);
    expect(outcome.text.endsWith("\n… [truncated: tool output exceeded 64 bytes]")).toBe(true);
    expect(Buffer.byteLength(outcome.text, "utf8")).toBeLessThanOrEqual(64);
    expect(outcome.warnings[0]).toContain("truncated to 64 bytes");
  });

  it("serializes a message-only object as its message", async () => {
    const tool = openProgramTool({
      confirmation: "none",
      execute: jest.fn(async () => ({ message: "Opened Firefox" })),
    });
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete);

    const outcome = await route("Open Firefox");

    expect(outcome.text).toBe("Opened Firefox");
    expect(outcome.text).not.toContain("{");
  });
});

describe("voice tool execution timeouts", () => {
  it("uses the per-tool timeoutMs instead of the execution default", async () => {
    let signal: AbortSignal | undefined;
    const tool = openProgramTool({
      confirmation: "none",
      timeoutMs: 25,
      execute: jest.fn((_arguments: unknown, context: { signal?: AbortSignal }) => {
        signal = context.signal;
        return never();
      }),
    });
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete, { executionTimeoutMs: 5_000 });

    const started = Date.now();
    const outcome = await route("Open Firefox");
    const elapsed = Date.now() - started;

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe("Open Firefox");
    expect(outcome.errors[0]).toContain('"open_program" timed out after 25 ms');
    expect(signal?.aborted).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("falls back to executionTimeoutMs when the tool has no timeoutMs", async () => {
    const tool = openProgramTool({
      confirmation: "none",
      execute: jest.fn(() => never()),
    });
    const complete = jest.fn(async () =>
      completionWith({ name: "open_program", arguments: { program: "Firefox" } })
    );
    const { route } = harness([tool], complete, { executionTimeoutMs: 25 });

    const outcome = await route("Open Firefox");

    expect(outcome.decision).toBe("error");
    expect(outcome.errors[0]).toContain('"open_program" timed out after 25 ms');
  });
});

describe("voice tool routing timeout", () => {
  it("reports a hung Needle completion and pastes the verbatim transcript", async () => {
    const transcript = "Open Firefox";
    const tool = openProgramTool();
    const complete = jest.fn(() => never<NeedleCompletion>());
    const { route } = harness([tool], complete, { routingTimeoutMs: 25 });

    const started = Date.now();
    const outcome = await route(transcript);
    const elapsed = Date.now() - started;

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.executed).toEqual([]);
    expect(outcome.errors[0]).toContain("Voice tool routing timed out after 25 ms");
    expect(tool.execute).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1_000);
  });

  it("reports a Needle load failure without pasting a tool result", async () => {
    const transcript = "Open Firefox";
    const tool = openProgramTool();
    const loadNeedle = jest.fn(async () => {
      throw new Error("cactus-needle is not installed");
    });
    const routeStage = createToolRoutingStage([tool], { loadNeedle });

    const outcome = await routeStage.route(transcript);

    expect(outcome.decision).toBe("error");
    expect(outcome.text).toBe(transcript);
    expect(outcome.errors[0]).toContain("routing is unavailable");
    expect(outcome.errors[0]).toContain("cactus-needle is not installed");
    expect(tool.execute).not.toHaveBeenCalled();
  });
});

describe("voice tool manifest fixtures", () => {
  const fixture = loadToolManifest(
    resolve(__dirname, "fixtures/voice-tools/voice-tools.json")
  );

  it("accepts valid fixture-shaped arguments for both fixture tools", () => {
    expect(validateToolArguments(openProgramTool(), { program: "Firefox" })).toEqual({
      valid: true,
      arguments: { program: "Firefox" },
    });
    expect(validateToolArguments(findOnlineTool(), { query: "typescript" })).toEqual({
      valid: true,
      arguments: { query: "typescript", max_results: 5 },
    });
  });

  it("keeps the fixture manifest tool set and per-tool timeout", () => {
    expect(fixture.tools.map((tool) => tool.name)).toEqual(["open_program", "find_online"]);
    expect(fixture.tools[1].timeoutMs).toBe(5000);
    expect(fixture.tools[1].confirmation).toBe("required");
  });
});
