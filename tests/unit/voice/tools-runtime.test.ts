import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { z } from "zod";
import {
  createNeedleRuntime,
  createToolContext,
  loadToolModules,
  prepareVoiceTools,
  type CactusNeedleModule,
  type CactusNeedleOptions,
  type LoadedTool,
  type NeedleInstance,
} from "../../../src/voice/tools-runtime";
import {
  loadToolManifest,
  parseToolManifest,
  type ManifestTool,
  type ToolManifest,
} from "../../../src/voice/tools-manifest";

const manifestFile = "/tmp/voice-tools-runtime-tests/manifest.json";
const moduleFile = resolve(dirname(manifestFile), "open-program.mjs");

function argumentsSchema() {
  return {
    type: "object" as const,
    properties: { program: { type: "string" as const } },
    required: ["program"],
    additionalProperties: false as const,
  };
}

function manifestTool(overrides: Partial<ManifestTool> = {}): ManifestTool {
  return {
    name: "open_program",
    description: "Open a local program",
    module: moduleFile,
    arguments: argumentsSchema(),
    confirmation: "required",
    ...overrides,
  };
}

function manifestWith(tools: ManifestTool[]): ToolManifest {
  return { version: 1, file: manifestFile, tools };
}

function matchingSchema() {
  return z.object({ program: z.string() }).strict();
}

function loadedTool(overrides: Partial<LoadedTool> = {}): LoadedTool {
  return {
    ...manifestTool(),
    inputSchema: matchingSchema(),
    execute: jest.fn(),
    ...overrides,
  };
}

async function rejected(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the operation to reject");
}

async function loadError(tools: ToolManifest, module: unknown): Promise<Error> {
  return rejected(loadToolModules(tools, { importModule: async () => module }));
}

describe("voice tool module contract", () => {
  it("rejects a module without an inputSchema, naming the tool and path", async () => {
    const error = await loadError(manifestWith([manifestTool()]), { execute: jest.fn() });

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain('"open_program"');
    expect(error.message).toContain("tools[0].inputSchema");
    expect(error.message).toMatch(/missing required export "inputSchema"/);
  });

  it("rejects a module without an execute export, naming the tool and path", async () => {
    const error = await loadError(manifestWith([manifestTool()]), {
      inputSchema: matchingSchema(),
    });

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain('"open_program"');
    expect(error.message).toContain("tools[0].execute");
    expect(error.message).toMatch(/missing required async export "execute/);
  });

  it("rejects a non-Zod inputSchema", async () => {
    const error = await loadError(manifestWith([manifestTool()]), {
      inputSchema: { type: "object" },
      execute: jest.fn(),
    });

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain("tools[0].inputSchema");
    expect(error.message).toMatch(/must be a Zod schema/);
  });

  it("rejects module import failures, naming the tool and module path", async () => {
    const error = await rejected(
      loadToolModules(manifestWith([manifestTool()]), {
        importModule: async () => {
          throw new Error("boom");
        },
      })
    );

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain('"open_program"');
    expect(error.message).toContain("tools[0].module");
    expect(error.message).toMatch(/unable to import/);
    expect(error.message).toContain("boom");
  });

  it("imports each manifest module by its absolute path", async () => {
    const importModule = jest.fn(async () => ({
      inputSchema: matchingSchema(),
      execute: jest.fn(),
    }));

    await loadToolModules(manifestWith([manifestTool()]), { importModule });

    expect(importModule).toHaveBeenCalledTimes(1);
    expect(importModule).toHaveBeenCalledWith(moduleFile);
  });

  it("accepts named inputSchema and execute exports", async () => {
    const result = await loadToolModules(manifestWith([manifestTool()]), {
      importModule: async () => ({ inputSchema: matchingSchema(), execute: jest.fn() }),
    });

    expect(result.tools).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(0);
    expect(result.tools[0].name).toBe("open_program");
  });

  it("accepts a default export object", async () => {
    const result = await loadToolModules(manifestWith([manifestTool()]), {
      importModule: async () => ({
        default: { inputSchema: matchingSchema(), execute: jest.fn() },
      }),
    });

    expect(result.tools).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(0);
  });
});

describe("voice tool schema parity", () => {
  it("enables a tool whose Zod schema matches the manifest", async () => {
    const result = await loadToolModules(manifestWith([manifestTool()]), {
      importModule: async () => ({ inputSchema: matchingSchema(), execute: jest.fn() }),
    });

    expect(result.tools).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(0);
  });

  it("ignores description-only differences", async () => {
    const inputSchema = z
      .object({ program: z.string().describe("A different property description") })
      .strict()
      .describe("A different tool description");

    const result = await loadToolModules(manifestWith([manifestTool()]), {
      importModule: async () => ({ inputSchema, execute: jest.fn() }),
    });

    expect(result.tools).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(0);
  });

  const mismatches: Array<[string, ManifestTool, () => z.ZodType]> = [
    ["a missing property", manifestTool(), () => z.object({}).strict()],
    [
      "an extra property",
      manifestTool(),
      () => z.object({ program: z.string(), extra: z.string() }).strict(),
    ],
    ["a different property type", manifestTool(), () => z.object({ program: z.number() }).strict()],
    [
      "a different required set",
      manifestTool(),
      () => z.object({ program: z.string().optional() }).strict(),
    ],
    [
      "a different minLength",
      manifestTool({
        arguments: {
          type: "object",
          properties: { program: { type: "string", minLength: 1 } },
          required: ["program"],
          additionalProperties: false,
        },
      }),
      () => z.object({ program: z.string().min(2) }).strict(),
    ],
    [
      "a different minimum",
      manifestTool({
        arguments: {
          type: "object",
          properties: { retries: { type: "integer", minimum: 0, maximum: 5 } },
          required: ["retries"],
          additionalProperties: false,
        },
      }),
      () => z.object({ retries: z.number().int().min(1).max(5) }).strict(),
    ],
    [
      "a different enum",
      manifestTool({
        arguments: {
          type: "object",
          properties: { mode: { type: "string", enum: ["a", "b"] } },
          required: ["mode"],
          additionalProperties: false,
        },
      }),
      () => z.object({ mode: z.enum(["a", "c"]) }).strict(),
    ],
    [
      "a different default",
      manifestTool({
        arguments: {
          type: "object",
          properties: { retries: { type: "integer", default: 2 } },
          additionalProperties: false,
        },
      }),
      () => z.object({ retries: z.number().int().default(3) }).strict(),
    ],
  ];

  it.each(mismatches)("disables a tool with %s", async (_label, tool, schema) => {
    const result = await loadToolModules(manifestWith([tool]), {
      importModule: async () => ({ inputSchema: schema(), execute: jest.fn() }),
    });

    expect(result.tools).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].tool).toBe("open_program");
    expect(result.diagnostics[0].path).toBe("tools[0].arguments");
    expect(result.diagnostics[0].message).toContain('"open_program"');
    expect(result.diagnostics[0].message).toContain("tools[0].arguments");
    expect(result.diagnostics[0].message).toContain("the tool is disabled");
  });

  it("disables a non-strict Zod schema with an actionable diagnostic", async () => {
    const result = await loadToolModules(manifestWith([manifestTool()]), {
      importModule: async () => ({
        inputSchema: z.object({ program: z.string() }),
        execute: jest.fn(),
      }),
    });

    expect(result.tools).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].message).toMatch(/must reject undeclared arguments/);
    expect(result.diagnostics[0].message).toContain("tools[0].arguments");
  });

  it("rejects a strict module when the manifest omits additionalProperties", async () => {
    const tool = manifestTool({
      arguments: {
        type: "object",
        properties: { program: { type: "string" } },
        required: ["program"],
      },
    });

    const result = await loadToolModules(manifestWith([tool]), {
      importModule: async () => ({ inputSchema: matchingSchema(), execute: jest.fn() }),
    });

    expect(result.tools).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].tool).toBe("open_program");
    expect(result.diagnostics[0].path).toBe("tools[0].arguments");
    expect(result.diagnostics[0].message).toContain('"open_program"');
    expect(result.diagnostics[0].message).toContain("tools[0].arguments");
    expect(result.diagnostics[0].message).toContain("arguments.additionalProperties");
    expect(result.diagnostics[0].message).toContain("the tool is disabled");
  });

  it("defaults an omitted additionalProperties to false when parsing a manifest file", async () => {
    const parsed = parseToolManifest(
      {
        version: 1,
        tools: [
          {
            name: "open_program",
            description: "Open a local program",
            module: "./open-program.mjs",
            arguments: {
              type: "object",
              properties: { program: { type: "string" } },
              required: ["program"],
            },
          },
        ],
      },
      manifestFile,
      { checkModulePaths: false }
    );

    expect(parsed.tools[0].arguments).toEqual({
      type: "object",
      properties: { program: { type: "string" } },
      required: ["program"],
      additionalProperties: false,
    });

    const result = await loadToolModules(parsed, {
      importModule: async () => ({ inputSchema: matchingSchema(), execute: jest.fn() }),
    });

    expect(result.tools).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(0);
  });

  it("keeps matching tools enabled when a sibling tool mismatches", async () => {
    const mismatched = manifestTool({
      name: "close_program",
      module: resolve(dirname(moduleFile), "close-program.mjs"),
      arguments: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
        additionalProperties: false,
      },
    });
    const importModule = jest.fn(async (path: string) =>
      path === moduleFile
        ? { inputSchema: matchingSchema(), execute: jest.fn() }
        : { inputSchema: z.object({ wrong: z.string() }).strict(), execute: jest.fn() }
    );

    const result = await loadToolModules(manifestWith([manifestTool(), mismatched]), {
      importModule,
    });

    expect(result.tools.map((tool) => tool.name)).toEqual(["open_program"]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].tool).toBe("close_program");
    expect(result.diagnostics[0].path).toBe("tools[1].arguments");
  });

  it("disables a schema that z.toJSONSchema cannot convert instead of throwing", async () => {
    const result = await loadToolModules(manifestWith([manifestTool()]), {
      importModule: async () => ({
        inputSchema: z.custom<{ program: string }>(() => true),
        execute: jest.fn(),
      }),
    });

    expect(result.tools).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].message).toMatch(/cannot be converted to JSON Schema/);
  });
});

describe("voice tool module loading through the real importer", () => {
  const supportsVmModules =
    process.execArgv.includes("--experimental-vm-modules") ||
    (process.env.NODE_OPTIONS ?? "").includes("--experimental-vm-modules");
  const itWithVmModules = supportsVmModules ? it : it.skip;

  itWithVmModules("loads a temp .mjs module through importLocalModule", async () => {
    const directory = mkdtempSync(join(tmpdir(), "voice-tools-real-import-"));
    try {
      const zodEntry = createRequire(join(process.cwd(), "package.json")).resolve("zod");
      writeFileSync(
        join(directory, "open-program.mjs"),
        [
          `import { z } from ${JSON.stringify(pathToFileURL(zodEntry).href)};`,
          'export const inputSchema = z.object({ program: z.string() }).strict();',
          "export async function execute(args) { return { opened: args.program }; }",
        ].join("\n")
      );
      const file = join(directory, "manifest.json");
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          tools: [
            {
              name: "open_program",
              description: "Open a local program",
              module: "./open-program.mjs",
              arguments: argumentsSchema(),
            },
          ],
        })
      );

      const result = await loadToolModules(loadToolManifest(file));

      expect(result.tools).toHaveLength(1);
      expect(result.diagnostics).toHaveLength(0);
      expect(result.tools[0].module).toBe(resolve(directory, "open-program.mjs"));
      await expect(
        Promise.resolve(
          result.tools[0].execute({ program: "code" }, createToolContext(result.tools[0]))
        )
      ).resolves.toEqual({ opened: "code" });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("voice tool preparation", () => {
  it("returns undefined without toolsConfig and never imports a module", async () => {
    const importModule = jest.fn();

    await expect(prepareVoiceTools({}, { importModule })).resolves.toBeUndefined();
    await expect(
      prepareVoiceTools({ toolsConfig: undefined }, { importModule })
    ).resolves.toBeUndefined();

    expect(importModule).not.toHaveBeenCalled();
  });

  it("loads and validates a configured manifest through the injected importer", async () => {
    const directory = mkdtempSync(join(tmpdir(), "voice-tools-prepare-"));
    try {
      writeFileSync(join(directory, "open-program.mjs"), "");
      const file = join(directory, "manifest.json");
      writeFileSync(
        file,
        JSON.stringify({ version: 1, tools: [manifestTool({ module: "./open-program.mjs" })] })
      );
      const importModule = jest.fn(async () => ({
        inputSchema: matchingSchema(),
        execute: jest.fn(),
      }));

      const prepared = await prepareVoiceTools({ toolsConfig: file }, { importModule });

      expect(prepared?.manifest.file).toBe(resolve(file));
      expect(prepared?.tools).toHaveLength(1);
      expect(prepared?.diagnostics).toHaveLength(0);
      expect(importModule).toHaveBeenCalledWith(resolve(directory, "open-program.mjs"));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("voice tool context", () => {
  it("freezes the context and forwards the signal and logger", () => {
    const log = jest.fn();
    const controller = new AbortController();

    const context = createToolContext(
      { name: "open_program" },
      { signal: controller.signal, log }
    );

    expect(Object.isFrozen(context)).toBe(true);
    expect(context.toolName).toBe("open_program");
    expect(context.signal).toBe(controller.signal);
    context.log("hello");
    expect(log).toHaveBeenCalledWith("hello");
  });

  it("logs with a tool prefix by default", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      createToolContext({ name: "open_program" }).log("hello");
      expect(logSpy).toHaveBeenCalledWith("[voice tool open_program] hello");
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("voice Needle runtime factory", () => {
  class FakeNeedle implements NeedleInstance {
    readonly options: CactusNeedleOptions;
    readonly complete = jest.fn(async () => ({ function_calls: [] }));
    readonly close = jest.fn(async () => undefined);

    constructor(options: CactusNeedleOptions) {
      this.options = options;
    }
  }

  it("refuses to construct Needle without enabled tools", async () => {
    const loadModule = jest.fn(async (): Promise<CactusNeedleModule> => ({}));

    const error = await rejected(createNeedleRuntime([], { loadModule }));

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toMatch(/without enabled voice tools/);
    expect(loadModule).not.toHaveBeenCalled();
  });

  it("loads cactus-needle once, wires tool specs and delegates close", async () => {
    const tool = jest.fn((spec: { description: string; inputSchema: Record<string, unknown> }) => ({
      routed: spec,
    }));
    const loadModule = jest.fn(async (): Promise<CactusNeedleModule> => ({
      Needle: FakeNeedle,
      tool,
    }));
    const loaded = loadedTool();

    const runtime = await createNeedleRuntime([loaded], { loadModule });

    expect(loadModule).toHaveBeenCalledTimes(1);
    expect(loadModule).toHaveBeenCalledWith("cactus-needle");
    expect(tool).toHaveBeenCalledWith({
      description: loaded.description,
      inputSchema: loaded.arguments,
    });
    const needle = runtime.needle as unknown as FakeNeedle;
    expect(needle.options).toEqual({
      tools: {
        open_program: {
          routed: { description: loaded.description, inputSchema: loaded.arguments },
        },
      },
      stateless: true,
    });
    expect(runtime.toolNames).toEqual(["open_program"]);

    await runtime.close();
    expect(needle.close).toHaveBeenCalledTimes(1);
  });

  it("accepts a default-export module shape", async () => {
    const tool = jest.fn((spec: { description: string; inputSchema: Record<string, unknown> }) => ({
      wrapped: spec,
    }));
    const loadModule = jest.fn(async (): Promise<CactusNeedleModule> => ({
      default: { Needle: FakeNeedle, tool },
    }));
    const loaded = loadedTool();

    const runtime = await createNeedleRuntime([loaded], { loadModule });
    const needle = runtime.needle as unknown as FakeNeedle;

    expect(runtime.toolNames).toEqual(["open_program"]);
    expect(needle.options).toEqual({
      tools: {
        open_program: {
          wrapped: { description: loaded.description, inputSchema: loaded.arguments },
        },
      },
      stateless: true,
    });
  });

  it("wraps a load failure with install guidance", async () => {
    const error = await rejected(
      createNeedleRuntime([loadedTool()], {
        loadModule: async () => {
          throw new Error("not installed");
        },
      })
    );

    expect(error).toBeInstanceOf(InternalError);
    expect(error.message).toContain("npm run voice:install");
    expect(error.message).toContain("not installed");
  });

  it("rejects a cactus-needle module with the wrong exports", async () => {
    const error = await rejected(
      createNeedleRuntime([loadedTool()], { loadModule: async () => ({}) })
    );

    expect(error).toBeInstanceOf(InternalError);
    expect(error.message).toMatch(/does not expose the expected "Needle" constructor and "tool" helper/);
  });
});
