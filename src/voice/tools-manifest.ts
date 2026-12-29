import { readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { isRecord, manifestError, toolError } from "./tools-common";
import { parseObjectSchema } from "./tools-schema";
import type { JsonSchemaObject } from "./tools-schema";

export {
  canonicalizeJsonSchema,
  firstSchemaDifference,
} from "./tools-schema";
export type {
  JsonSchemaObject,
  JsonSchemaProperty,
  JsonSchemaPropertyType,
} from "./tools-schema";

/**
 * Parser and validator for the optional voice tool manifest: a small,
 * deliberately strict JSON dialect ({@link TOOL_MANIFEST_VERSION} = 1) that
 * declares each tool's name, description, trusted module path, argument
 * JSON Schema, confirmation policy and optional timeout. Unknown fields and
 * unsupported JSON Schema keywords are rejected so a typo can never be
 * silently ignored, tool names are unique and identifier-safe, modules must
 * be existing `.mjs`/`.js`/`.cjs` files, and only the manifest is
 * normalized (defaults applied, `min`/`max` folded into
 * `minimum`/`maximum`). Module/argument parity is checked later by
 * {@link module:for-os.voice.tools-runtime}.
 * @module for-os.voice.tools-manifest
 */

/** Only manifest schema version accepted by {@link parseToolManifest}. */
export const TOOL_MANIFEST_VERSION = 1;

/**
 * Whether an operator must explicitly confirm a tool before execution:
 * `required` prompts on the terminal (and denies without one), `none` runs
 * directly. The manifest defaults to `required`.
 */
export type ToolConfirmation = "required" | "none";

/** One validated tool declaration from a manifest. */
export type ManifestTool = {
  /** Identifier-safe, unique tool name. */
  name: string;
  /** Natural-language description the router matches against. */
  description: string;
  /** Absolute path of the trusted module implementing the tool. */
  module: string;
  /** Strict argument schema. */
  arguments: JsonSchemaObject;
  /** Whether execution requires operator confirmation. */
  confirmation: ToolConfirmation;
  /** Per-tool execution timeout in milliseconds, when set. */
  timeoutMs?: number;
};

/** A fully validated manifest bound to the file it was read from. */
export type ToolManifest = {
  /** Manifest schema version (always {@link TOOL_MANIFEST_VERSION}). */
  version: number;
  /** Absolute path of the manifest file. */
  file: string;
  /** Validated tools in declaration order. */
  tools: ManifestTool[];
};

/** Options for {@link parseToolManifest}. */
export type ParseToolManifestOptions = {
  /** Set to false to skip filesystem checks of module paths (default true). */
  checkModulePaths?: boolean;
};

/** Top-level manifest fields; anything else is rejected. */
const manifestKeys = new Set(["version", "tools"]);

/** Fields accepted in one `tools[]` entry; anything else is rejected. */
const manifestToolKeys = new Set([
  "name",
  "description",
  "module",
  "arguments",
  "confirmation",
  "timeoutMs",
]);

/** Upper bound accepted for a per-tool execution timeout (5 minutes). */
const maxToolTimeoutMs = 300_000;

/** File extensions accepted for trusted tool modules. */
const supportedModuleExtensions = new Set([".mjs", ".js", ".cjs"]);

/** Tool names must be identifier-safe so they are valid router function names. */
const toolNamePattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Reads the manifest file, converting an IO failure into a validation error. */
function readManifestText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    manifestError(file, `unable to read the manifest: ${String(error)}`);
  }
}

/**
 * Reads and parses one voice tool manifest from disk.
 * @param {string} file manifest path; resolved against the working directory
 * @return {ToolManifest} the validated manifest bound to its absolute path
 * @throws {ValidationError} when the file cannot be read, is not JSON, or fails validation
 */
export function loadToolManifest(file: string): ToolManifest {
  const absolute = resolve(file);
  const text = readManifestText(absolute);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    manifestError(absolute, `malformed JSON: ${String(error)}`);
  }
  return parseToolManifest(raw, absolute);
}

/**
 * Validates an already-parsed manifest value and resolves its module paths
 * against the manifest directory. Rejects unknown fields, an unsupported
 * version, duplicate or unsafe tool names, unknown required properties, and
 * any JSON Schema keyword outside the supported subset. Unknown
 * `confirmation` defaults to `required`; `required` lists drop empty
 * arrays.
 * @param {unknown} raw parsed JSON value
 * @param {string} file manifest path used to resolve module paths and label errors
 * @param {ParseToolManifestOptions} [options] set `checkModulePaths` to false to skip filesystem checks
 * @return {ToolManifest} the validated manifest bound to the absolute `file` path
 * @throws {ValidationError} on any structural or schema violation
 */
export function parseToolManifest(
  raw: unknown,
  file: string,
  options: ParseToolManifestOptions = {}
): ToolManifest {
  const manifestFile = resolve(file);
  if (!isRecord(raw)) manifestError(manifestFile, "the manifest must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!manifestKeys.has(key)) {
      manifestError(manifestFile, `unsupported manifest field "${key}"`);
    }
  }
  if (raw.version !== TOOL_MANIFEST_VERSION) {
    manifestError(
      manifestFile,
      `unsupported version ${JSON.stringify(raw.version)}; only version ${TOOL_MANIFEST_VERSION} is supported`
    );
  }
  if (!Array.isArray(raw.tools)) manifestError(manifestFile, "tools must be an array");

  const tools: ManifestTool[] = [];
  const names = new Set<string>();
  const checkModules = options.checkModulePaths !== false;

  for (const [index, entry] of raw.tools.entries()) {
    const path = `tools[${index}]`;
    const label =
      isRecord(entry) && typeof entry.name === "string" && entry.name.trim()
        ? entry.name
        : path;
    const tool = parseManifestTool(entry, manifestFile, label, path, checkModules);
    if (names.has(tool.name)) {
      toolError(manifestFile, tool.name, `${path}.name`, `duplicate tool name "${tool.name}"`);
    }
    names.add(tool.name);
    tools.push(tool);
  }

  return { version: TOOL_MANIFEST_VERSION, file: manifestFile, tools };
}

/**
 * Validates one `tools[]` entry and resolves its module path against the
 * manifest directory, including existence, file-ness and extension checks
 * when enabled.
 * @param {unknown} raw the raw entry
 * @param {string} file absolute manifest path
 * @param {string} label tool name when already readable, else the manifest path
 * @param {string} path manifest path of the entry, e.g. `tools[0]`
 * @param {boolean} checkModulePaths whether to stat and check the module file
 * @return {ManifestTool} the validated tool declaration
 * @throws {ValidationError} on any invalid field or module path
 */
function parseManifestTool(
  raw: unknown,
  file: string,
  label: string,
  path: string,
  checkModulePaths: boolean
): ManifestTool {
  if (!isRecord(raw)) toolError(file, label, path, "must be a JSON object");

  for (const key of Object.keys(raw)) {
    if (!manifestToolKeys.has(key)) {
      toolError(file, label, `${path}.${key}`, `unsupported manifest field "${key}"`);
    }
  }

  const name = raw.name;
  if (typeof name !== "string" || !name.trim()) {
    toolError(file, label, `${path}.name`, "must be a non-empty string");
  }
  if (!toolNamePattern.test(name)) {
    toolError(
      file,
      label,
      `${path}.name`,
      `invalid tool name "${name}"; use a letter or underscore followed by letters, digits, underscores or hyphens`
    );
  }

  const description = raw.description;
  if (typeof description !== "string" || !description.trim()) {
    toolError(file, label, `${path}.description`, "must be a non-empty string");
  }

  const moduleValue = raw.module;
  if (typeof moduleValue !== "string" || !moduleValue.trim()) {
    toolError(file, label, `${path}.module`, "must be a non-empty module path");
  }
  const modulePath = isAbsolute(moduleValue)
    ? resolve(moduleValue)
    : resolve(dirname(file), moduleValue);
  if (checkModulePaths) {
    let info;
    try {
      info = statSync(modulePath);
    } catch {
      toolError(
        file,
        label,
        `${path}.module`,
        `module file not found at ${modulePath}`
      );
    }
    if (!info.isFile()) {
      toolError(file, label, `${path}.module`, `module path is not a file: ${modulePath}`);
    }
    const extension = extname(modulePath).toLowerCase();
    if (!supportedModuleExtensions.has(extension)) {
      toolError(
        file,
        label,
        `${path}.module`,
        `unsupported module extension "${extension || "(none)"}" at ${modulePath}; use .mjs, .js or .cjs`
      );
    }
  }

  const argumentsSchema = parseObjectSchema(raw.arguments, file, label, `${path}.arguments`);

  const confirmationRaw = raw.confirmation ?? "required";
  if (confirmationRaw !== "required" && confirmationRaw !== "none") {
    toolError(file, label, `${path}.confirmation`, 'must be "required" or "none"');
  }

  const timeoutRaw = raw.timeoutMs;
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    if (
      typeof timeoutRaw !== "number" ||
      !Number.isInteger(timeoutRaw) ||
      timeoutRaw <= 0 ||
      timeoutRaw > maxToolTimeoutMs
    ) {
      toolError(
        file,
        label,
        `${path}.timeoutMs`,
        `must be a positive integer number of milliseconds (maximum ${maxToolTimeoutMs})`
      );
    }
    timeoutMs = timeoutRaw;
  }

  return {
    name,
    description,
    module: modulePath,
    arguments: argumentsSchema,
    confirmation: confirmationRaw,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}
