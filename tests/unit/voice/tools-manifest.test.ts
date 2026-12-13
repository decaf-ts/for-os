import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ValidationError } from "@decaf-ts/db-decorators";
import {
  canonicalizeJsonSchema,
  firstSchemaDifference,
  loadToolManifest,
  parseToolManifest,
  TOOL_MANIFEST_VERSION,
  type ParseToolManifestOptions,
} from "../../../src/voice/tools-manifest";

const manifestPath = "/tmp/voice-tools-manifest-tests/manifest.json";

function validTool(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "open_program",
    description: "Open a local program",
    module: "./open-program.mjs",
    arguments: {
      type: "object",
      properties: { program: { type: "string", description: "Program to open" } },
      required: ["program"],
      additionalProperties: false,
    },
    ...overrides,
  };
}

function validManifest(tools: unknown[] = [validTool()]): Record<string, unknown> {
  return { version: TOOL_MANIFEST_VERSION, tools };
}

function argumentsManifest(argumentsSchema: unknown): Record<string, unknown> {
  return validManifest([validTool({ arguments: argumentsSchema })]);
}

function parse(raw: unknown, options: ParseToolManifestOptions = { checkModulePaths: false }) {
  return parseToolManifest(raw, manifestPath, options);
}

function rejection(raw: unknown, pattern: RegExp): Error {
  let caught: unknown;
  try {
    parse(raw);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ValidationError);
  const error = caught as Error;
  expect(error.message).toMatch(pattern);
  return error;
}

function toolRejection(raw: unknown, pattern: RegExp): Error {
  const error = rejection(raw, pattern);
  expect(error.message).toContain('tool "open_program"');
  return error;
}

function toolError(raw: unknown, pattern: RegExp, path: string): Error {
  const error = toolRejection(raw, pattern);
  expect(error.message).toContain(`tools[0].arguments.${path}`);
  return error;
}

describe("voice tool manifest loading", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "voice-tools-manifest-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function writeModule(name = "open-program.mjs", contents = ""): string {
    const file = join(directory, name);
    writeFileSync(file, contents);
    return file;
  }

  function writeManifestFile(contents: string): string {
    const file = join(directory, "manifest.json");
    writeFileSync(file, contents);
    return file;
  }

  it("loads a valid manifest from disk and resolves the module path absolutely", () => {
    writeModule();
    const file = writeManifestFile(JSON.stringify(validManifest()));

    const manifest = loadToolManifest(file);

    expect(manifest.version).toBe(TOOL_MANIFEST_VERSION);
    expect(manifest.file).toBe(resolve(file));
    expect(manifest.tools).toHaveLength(1);
    expect(manifest.tools[0].module).toBe(resolve(directory, "open-program.mjs"));
    expect(manifest.tools[0].confirmation).toBe("required");
  });

  it("rejects malformed JSON with the manifest path", () => {
    const file = writeManifestFile('{"version": 1, "tools": [');

    expect(() => loadToolManifest(file)).toThrow(ValidationError);
    expect(() => loadToolManifest(file)).toThrow(/malformed JSON/);
  });

  it("rejects non-object manifests", () => {
    for (const raw of [null, [], "manifest", 42, true]) {
      rejection(raw, /must be a JSON object/);
    }
  });

  it("rejects unknown top-level keys", () => {
    rejection({ ...validManifest(), extra: true }, /unsupported manifest field "extra"/);
  });

  it("accepts only the numeric version 1", () => {
    const missing = validManifest();
    delete missing.version;
    rejection(missing, /unsupported version undefined; only version 1/);
    rejection({ ...validManifest(), version: "1" }, /unsupported version "1"; only version 1/);
    rejection({ ...validManifest(), version: 2 }, /unsupported version 2; only version 1/);
    rejection({ ...validManifest(), version: true }, /unsupported version true; only version 1/);
  });

  it("requires tools to be an array", () => {
    rejection({ version: TOOL_MANIFEST_VERSION, tools: {} }, /tools must be an array/);
    rejection({ version: TOOL_MANIFEST_VERSION }, /tools must be an array/);
  });

  it("rejects duplicate tool names and names the second entry", () => {
    const error = toolRejection(
      validManifest([validTool(), validTool()]),
      /duplicate tool name "open_program"/
    );
    expect(error.message).toContain("tools[1].name");
  });
});

describe("voice tool manifest tool fields", () => {
  it("rejects missing, non-string and empty names", () => {
    const missing = validTool();
    delete missing.name;

    rejection(validManifest([missing]), /tools\[0\]\.name.*non-empty string/);
    rejection(validManifest([validTool({ name: 42 })]), /tools\[0\]\.name.*non-empty string/);
    rejection(validManifest([validTool({ name: "" })]), /tools\[0\]\.name.*non-empty string/);
    rejection(validManifest([validTool({ name: "   " })]), /tools\[0\]\.name.*non-empty string/);
  });

  it("rejects invalid tool name characters", () => {
    for (const name of ["1program", "open program", "open!", "open.program"]) {
      rejection(validManifest([validTool({ name })]), /tools\[0\]\.name.*invalid tool name/);
    }
  });

  it("rejects missing, non-string and empty descriptions", () => {
    const missing = validTool();
    delete missing.description;

    rejection(validManifest([missing]), /tools\[0\]\.description.*non-empty string/);
    rejection(validManifest([validTool({ description: 42 })]), /tools\[0\]\.description.*non-empty string/);
    rejection(validManifest([validTool({ description: "" })]), /tools\[0\]\.description.*non-empty string/);
    rejection(validManifest([validTool({ description: "  " })]), /tools\[0\]\.description.*non-empty string/);
  });

  it("rejects missing, non-string and empty module paths", () => {
    const missing = validTool();
    delete missing.module;

    rejection(validManifest([missing]), /tools\[0\]\.module.*non-empty module path/);
    rejection(validManifest([validTool({ module: 42 })]), /tools\[0\]\.module.*non-empty module path/);
    rejection(validManifest([validTool({ module: "" })]), /tools\[0\]\.module.*non-empty module path/);
    rejection(validManifest([validTool({ module: "  " })]), /tools\[0\]\.module.*non-empty module path/);
  });

  it("rejects missing and non-object arguments schemas", () => {
    const missing = validTool();
    delete missing.arguments;

    rejection(validManifest([missing]), /tools\[0\]\.arguments.*must be a JSON Schema object/);
    rejection(validManifest([validTool({ arguments: "program" })]), /tools\[0\]\.arguments.*must be a JSON Schema object/);
    rejection(validManifest([validTool({ arguments: [] })]), /tools\[0\]\.arguments.*must be a JSON Schema object/);
  });

  it("defaults confirmation to required and accepts none", () => {
    expect(parse(validManifest()).tools[0].confirmation).toBe("required");
    expect(
      parse(validManifest([validTool({ confirmation: "required" })])).tools[0].confirmation
    ).toBe("required");
    expect(
      parse(validManifest([validTool({ confirmation: "none" })])).tools[0].confirmation
    ).toBe("none");
  });

  it("rejects unsupported confirmation values", () => {
    toolRejection(
      validManifest([validTool({ confirmation: "maybe" })]),
      /tools\[0\]\.confirmation.*must be "required" or "none"/
    );
  });
});

describe("voice tool manifest module path validation", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "voice-tools-modules-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function writeManifest(tool: Record<string, unknown>): string {
    const file = join(directory, "manifest.json");
    writeFileSync(file, JSON.stringify(validManifest([tool])));
    return file;
  }

  it("accepts an absolute module path", () => {
    const modulePath = join(directory, "open-program.mjs");
    writeFileSync(modulePath, "");
    const file = writeManifest(validTool({ module: modulePath }));

    const manifest = loadToolManifest(file);

    expect(manifest.tools[0].module).toBe(resolve(modulePath));
  });

  it("rejects a missing module file", () => {
    const file = writeManifest(validTool({ module: "./missing.mjs" }));

    expect(() => loadToolManifest(file)).toThrow(ValidationError);
    expect(() => loadToolManifest(file)).toThrow(/module file not found at .*missing\.mjs/);
  });

  it("rejects a directory instead of a module file", () => {
    mkdirSync(join(directory, "open-program.mjs"));
    const file = writeManifest(validTool());

    expect(() => loadToolManifest(file)).toThrow(/module path is not a file/);
  });

  it("rejects unsupported module extensions", () => {
    writeFileSync(join(directory, "open-program.ts"), "");
    const file = writeManifest(validTool({ module: "./open-program.ts" }));

    expect(() => loadToolManifest(file)).toThrow(/unsupported module extension "\.ts"/);
  });

  it("accepts the supported .js and .cjs extensions", () => {
    for (const extension of [".js", ".cjs"]) {
      writeFileSync(join(directory, `open-program${extension}`), "");
      const file = writeManifest(validTool({ module: `./open-program${extension}` }));
      expect(loadToolManifest(file).tools[0].module).toBe(
        resolve(directory, `open-program${extension}`)
      );
    }
  });

  it("can skip filesystem module checks explicitly", () => {
    const manifest = parse(validManifest([validTool({ module: "./missing.mjs" })]));

    expect(manifest.tools[0].module).toBe(resolve(dirname(manifestPath), "missing.mjs"));
  });
});

describe("voice tool manifest schema subset", () => {
  it("accepts every supported keyword and normalizes aliases", () => {
    const schema = {
      type: "object",
      properties: {
        program: {
          type: "string",
          description: "Program to run",
          enum: ["code", "editor"],
          default: "code",
          minLength: 1,
          maxLength: 20,
        },
        retries: { type: "integer", minimum: 0, maximum: 5, default: 2 },
        ratio: { type: "number", min: 0, max: 1, default: 0.5 },
        dryRun: { type: "boolean", default: false },
        tags: { type: "array", description: "Tags", default: ["cli"], items: { type: "string" } },
      },
      required: ["program"],
      additionalProperties: false,
    };

    const manifest = parse(argumentsManifest(schema));

    expect(manifest.tools[0].arguments).toEqual({
      type: "object",
      properties: {
        program: {
          type: "string",
          description: "Program to run",
          enum: ["code", "editor"],
          default: "code",
          minLength: 1,
          maxLength: 20,
        },
        retries: { type: "integer", minimum: 0, maximum: 5, default: 2 },
        ratio: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
        dryRun: { type: "boolean", default: false },
        tags: { type: "array", description: "Tags", default: ["cli"], items: { type: "string" } },
      },
      required: ["program"],
      additionalProperties: false,
    });
  });

  it("defaults an omitted additionalProperties to false and omits absent optional keywords", () => {
    const manifest = parse(
      argumentsManifest({ type: "object", properties: { program: { type: "string" } } })
    );

    expect(manifest.tools[0].arguments).toEqual({
      type: "object",
      properties: { program: { type: "string" } },
      additionalProperties: false,
    });
  });

  it("accepts enum and default values that match their property types", () => {
    const manifest = parse(
      argumentsManifest({
        type: "object",
        properties: {
          mode: { type: "string", enum: ["a", "b"], default: "a" },
          count: { type: "integer", enum: [1, 2], default: 1 },
          ratio: { type: "number", enum: [0.5], default: 0.5 },
          enabled: { type: "boolean", enum: [true, false], default: false },
          labels: { type: "array", items: { type: "string", enum: ["x", "y"] }, default: ["x"] },
        },
      })
    );

    expect(manifest.tools[0].arguments.properties.labels).toEqual({
      type: "array",
      items: { type: "string", enum: ["x", "y"] },
      default: ["x"],
    });
  });

  it("rejects unsupported property schema constructs with the tool and JSON path", () => {
    const cases: Array<[string, unknown]> = [
      ["oneOf", { type: "string", oneOf: [{ type: "string" }] }],
      ["anyOf", { type: "string", anyOf: [{ type: "string" }] }],
      ["allOf", { type: "string", allOf: [{ type: "string" }] }],
      ["$ref", { type: "string", $ref: "#/$defs/program" }],
      ["pattern", { type: "string", pattern: "^code$" }],
      ["minItems", { type: "array", items: { type: "string" }, minItems: 1 }],
      ["maxItems", { type: "array", items: { type: "string" }, maxItems: 2 }],
      ["format", { type: "string", format: "uri" }],
    ];

    for (const [construct, property] of cases) {
      const error = toolError(
        argumentsManifest({
          type: "object",
          properties: { program: property },
          required: ["program"],
        }),
        /unsupported schema construct/,
        `properties.program.${construct}`
      );
      expect(error.message).toContain(`"${construct}"`);
    }
  });

  it("rejects unsupported object-level constructs", () => {
    const anyOf = toolError(
      argumentsManifest({ type: "object", properties: {}, anyOf: [] }),
      /unsupported schema construct "anyOf"/,
      "anyOf"
    );
    expect(anyOf.message).toContain("tools[0].arguments.anyOf");

    const oneOf = toolError(
      argumentsManifest({ type: "object", properties: {}, oneOf: [] }),
      /unsupported schema construct "oneOf"/,
      "oneOf"
    );
    expect(oneOf.message).toContain("tools[0].arguments.oneOf");
  });

  it("rejects object-valued and true additionalProperties", () => {
    for (const value of [true, {}, { type: "string" }]) {
      toolError(
        argumentsManifest({ type: "object", properties: {}, additionalProperties: value }),
        /only false is supported/,
        "additionalProperties"
      );
    }
  });

  it("rejects nested arrays", () => {
    toolError(
      argumentsManifest({
        type: "object",
        properties: {
          program: { type: "array", items: { type: "array", items: { type: "string" } } },
        },
      }),
      /nested arrays are not supported/,
      "properties.program.items.type"
    );
  });

  it("rejects invalid object and property schemas", () => {
    toolError(argumentsManifest({ type: "array", properties: {} }), /must be "object"/, "type");
    toolError(
      argumentsManifest({ type: "object", properties: [] }),
      /must be an object mapping/,
      "properties"
    );
    toolError(
      argumentsManifest({ type: "object", properties: { "  ": { type: "string" } } }),
      /property names must be non-empty/,
      "properties"
    );
    toolError(
      argumentsManifest({ type: "object", properties: { program: "string" } }),
      /must be a JSON Schema object/,
      "properties.program"
    );
    toolError(
      argumentsManifest({ type: "object", properties: { program: { type: "date" } } }),
      /must be string, number, integer, boolean or array/,
      "properties.program.type"
    );
  });
});

describe("voice tool manifest constraint validation", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    [
      "required naming an unknown property",
      { type: "object", properties: { program: { type: "string" } }, required: ["other"] },
      /names unknown property "other"/,
    ],
    [
      "duplicate required entries",
      {
        type: "object",
        properties: { program: { type: "string" } },
        required: ["program", "program"],
      },
      /duplicate property "program"/,
    ],
    [
      "a non-array required value",
      { type: "object", properties: { program: { type: "string" } }, required: "program" },
      /must be an array of property names/,
    ],
    [
      "a non-string required entry",
      { type: "object", properties: { program: { type: "string" } }, required: [1] },
      /must be a property name string/,
    ],
    [
      "minimum above maximum",
      { type: "object", properties: { program: { type: "number", minimum: 10, maximum: 1 } } },
      /minimum must not exceed maximum/,
    ],
    [
      "min above max aliases",
      { type: "object", properties: { program: { type: "number", min: 10, max: 1 } } },
      /minimum must not exceed maximum/,
    ],
    [
      "both minimum and min",
      { type: "object", properties: { program: { type: "number", minimum: 1, min: 1 } } },
      /use either minimum or min, not both/,
    ],
    [
      "minLength above maxLength",
      {
        type: "object",
        properties: { program: { type: "string", minLength: 3, maxLength: 1 } },
      },
      /minLength must not exceed maxLength/,
    ],
    [
      "a fractional minLength",
      { type: "object", properties: { program: { type: "string", minLength: 1.5 } } },
      /must be a non-negative integer/,
    ],
    [
      "a negative minLength",
      { type: "object", properties: { program: { type: "string", minLength: -1 } } },
      /must be a non-negative integer/,
    ],
    [
      "a fractional maxLength",
      { type: "object", properties: { program: { type: "string", maxLength: 1.5 } } },
      /must be a non-negative integer/,
    ],
    [
      "a non-numeric minimum",
      { type: "object", properties: { program: { type: "number", minimum: "1" } } },
      /must be a finite number/,
    ],
    [
      "minimum on a string property",
      { type: "object", properties: { program: { type: "string", minimum: 1 } } },
      /only supported for number and integer properties/,
    ],
    [
      "minLength on a number property",
      { type: "object", properties: { program: { type: "number", minLength: 1 } } },
      /only supported for string properties/,
    ],
    [
      "an empty enum",
      { type: "object", properties: { program: { type: "string", enum: [] } } },
      /must be a non-empty array/,
    ],
    [
      "an enum value of the wrong type",
      { type: "object", properties: { program: { type: "string", enum: [1] } } },
      /does not match the property type "string"/,
    ],
    [
      "a duplicate enum value",
      { type: "object", properties: { program: { type: "string", enum: ["a", "a"] } } },
      /duplicate enum value/,
    ],
    [
      "a default of the wrong type",
      { type: "object", properties: { program: { type: "string", default: 3 } } },
      /does not match the property type "string"/,
    ],
    [
      "a fractional integer enum value",
      { type: "object", properties: { program: { type: "integer", enum: [1.5] } } },
      /does not match the property type "integer"/,
    ],
    [
      "a non-array array default",
      {
        type: "object",
        properties: { program: { type: "array", items: { type: "string" }, default: "x" } },
      },
      /must be an array matching the property type/,
    ],
    [
      "an array default with a mismatched item",
      {
        type: "object",
        properties: { program: { type: "array", items: { type: "string" }, default: [1] } },
      },
      /does not match the item type "string"/,
    ],
    [
      "an array without items",
      { type: "object", properties: { program: { type: "array" } } },
      /array properties require an items schema/,
    ],
    [
      "an enum on an array",
      {
        type: "object",
        properties: { program: { type: "array", enum: [["a"]], items: { type: "string" } } },
      },
      /enums are only supported for scalar properties/,
    ],
    [
      "items on a scalar property",
      { type: "object", properties: { program: { type: "string", items: { type: "string" } } } },
      /items is only supported for array properties/,
    ],
  ];

  it.each(cases)("rejects %s", (_label, argumentsSchema, pattern) => {
    toolRejection(argumentsManifest(argumentsSchema), pattern);
  });
});

describe("voice tool manifest schema canonicalization", () => {
  it("strips documentation, normalizes aliases and sorts required/enum values", () => {
    const canonical = canonicalizeJsonSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "Ignored title",
      type: "object",
      properties: {
        mode: { type: "string", description: "Ignored", enum: ["z", "a"] },
        ratio: { type: "number", min: 0, max: 1, description: "Ignored" },
      },
      required: ["ratio", "mode"],
      additionalProperties: false,
    });

    expect(canonical).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["a", "z"] },
        ratio: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["mode", "ratio"],
    });
  });

  it("compares equivalent schemas as equal regardless of description and key order", () => {
    const manifest = {
      type: "object",
      properties: { program: { type: "string", description: "Manifest text" } },
      required: ["program"],
      additionalProperties: false,
    };
    const moduleSchema = {
      type: "object",
      properties: { program: { description: "Module text", type: "string" } },
      required: ["program"],
      additionalProperties: false,
    };

    expect(firstSchemaDifference(manifest, moduleSchema)).toBeUndefined();
  });

  it("reports the first differing JSON path", () => {
    const manifest = {
      type: "object",
      properties: { program: { type: "string" } },
      required: ["program"],
    };

    expect(
      firstSchemaDifference(manifest, {
        type: "object",
        properties: { program: { type: "number" } },
        required: ["program"],
      })
    ).toBe("arguments.properties.program.type");

    expect(
      firstSchemaDifference(manifest, {
        type: "object",
        properties: { program: { type: "string", minLength: 1 } },
        required: ["program"],
      })
    ).toBe("arguments.properties.program.minLength");

    expect(
      firstSchemaDifference(manifest, {
        type: "object",
        properties: { program: { type: "string" } },
      })
    ).toBe("arguments.required");
  });
});
