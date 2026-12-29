/**
 * Runtime argument validation against a tool's manifest schema and loaded
 * module, plus bounded serialization of tool results pasted back to the
 * router. Exposes validation and serialization helpers re-exported through
 * {@link module:for-os.voice.tools-routing}.
 * @module for-os.voice.tools-arguments
 */
import { ValidationError } from "@decaf-ts/db-decorators";
import { errorMessage, isRecord, type RecordLike } from "./tools-common";
import type { JsonSchemaObject, JsonSchemaProperty } from "./tools-schema";
import type { LoadedTool } from "./tools-runtime";

/** Default cap, in bytes, on each serialized tool result pasted back. */
export const MAX_TOOL_RESULT_BYTES = 100 * 1024;

/** Structural view of a tool module's Zod schema: only `safeParse` is used. */
type SafeParseSchema = {
  safeParse(value: unknown):
    | { success: true; data: RecordLike }
    | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
};

/** Outcome of {@link validateToolArguments}. */
type ArgumentValidation =
  | { valid: true; arguments: RecordLike }
  | { valid: false; issues: string[] };

/** Outcome of {@link serializeToolResult}. */
type SerializedResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; message: string };

/** Resolves one limit, rejecting a non-positive or non-integer override. */
function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`${label} must be a positive integer`);
  }
  return value;
}

/** Labels the argument root as `arguments` when the path is empty. */
function propertyPath(path: string): string {
  return path || "arguments";
}

/**
 * Validates one argument value against the manifest property schema
 * (type, enum, numeric bounds and string lengths), pushing human-readable
 * issues for the clarification message.
 */
function validateProperty(
  property: JsonSchemaProperty,
  value: unknown,
  path: string,
  issues: string[]
): void {
  const label = propertyPath(path);
  if (value === undefined) return;

  if (property.type === "array") {
    if (!Array.isArray(value)) {
      issues.push(`${label} must be an array`);
      return;
    }
    if (property.items) {
      value.forEach((entry, index) => {
        validateProperty(property.items as JsonSchemaProperty, entry, `${path}[${index}]`, issues);
      });
    }
    return;
  }

  if (property.type === "string") {
    if (typeof value !== "string") {
      issues.push(`${label} must be a string`);
      return;
    }
    if (property.minLength !== undefined && value.length < property.minLength) {
      issues.push(`${label} must be at least ${property.minLength} characters`);
    }
    if (property.maxLength !== undefined && value.length > property.maxLength) {
      issues.push(`${label} must be at most ${property.maxLength} characters`);
    }
  } else if (property.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push(`${label} must be a number`);
      return;
    }
  } else if (property.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      issues.push(`${label} must be an integer`);
      return;
    }
  } else if (property.type === "boolean") {
    if (typeof value !== "boolean") {
      issues.push(`${label} must be a boolean`);
      return;
    }
  }

  if (property.enum && !property.enum.some((entry) => Object.is(entry, value))) {
    issues.push(`${label} must be one of the allowed values`);
  }
  if (typeof value === "number") {
    if (property.minimum !== undefined && value < property.minimum) {
      issues.push(`${label} must be at least ${property.minimum}`);
    }
    if (property.maximum !== undefined && value > property.maximum) {
      issues.push(`${label} must be at most ${property.maximum}`);
    }
  }
}

/** Checks required names, rejects undeclared arguments and validates each supplied property. */
function validateManifestArguments(schema: JsonSchemaObject, value: RecordLike): string[] {
  const issues: string[] = [];
  for (const name of schema.required ?? []) {
    if (!(name in value)) issues.push(`${name} is required`);
  }
  for (const [name, entry] of Object.entries(value)) {
    const property = schema.properties[name];
    if (!property) {
      issues.push(`unexpected argument "${name}"`);
      continue;
    }
    validateProperty(property, entry, name, issues);
  }
  return issues;
}

/**
 * Validates proposed tool arguments twice: against the manifest schema
 * (required names, unknown arguments, type/range constraints) and against
 * the module's Zod `inputSchema`, which also yields the parsed value handed
 * to `execute`. Issues are de-duplicated for the clarification message.
 * @param {LoadedTool} tool tool whose schemas gate the call
 * @param {unknown} value raw arguments proposed by the router
 * @return {ArgumentValidation} the parsed arguments on success, or the collected issues
 */
export function validateToolArguments(tool: LoadedTool, value: unknown): ArgumentValidation {
  if (!isRecord(value)) {
    return { valid: false, issues: ["arguments must be a JSON object"] };
  }

  const issues = validateManifestArguments(tool.arguments, value);
  const schema = tool.inputSchema as unknown as SafeParseSchema;
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.map(String).join(".");
      issues.push(`${propertyPath(path)}: ${issue.message}`);
    }
  }

  const unique = [...new Set(issues)];
  if (unique.length > 0 || !parsed.success) {
    return { valid: false, issues: unique.length > 0 ? unique : ["arguments are invalid"] };
  }
  return { valid: true, arguments: parsed.data };
}

/**
 * Converts one tool result into the text pasted back to the operator.
 * Strings pass through; an object with only a string `message` is pasted as
 * that message; anything else is JSON-serialized. Results over `maxBytes`
 * (utf8) are truncated on a character boundary with an explanatory marker;
 * values that cannot be serialized produce a failure instead of `undefined`.
 * @param {unknown} value the tool's return value
 * @param {number} [maxBytes] byte cap; defaults to {@link MAX_TOOL_RESULT_BYTES}
 * @return {SerializedResult} the text (with truncation flag) or a failure message
 */
export function serializeToolResult(
  value: unknown,
  maxBytes = MAX_TOOL_RESULT_BYTES
): SerializedResult {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch (error) {
      return {
        ok: false,
        message: `returned a value that is not JSON-serializable (${errorMessage(error)})`,
      };
    }
    if (json === undefined) {
      return { ok: false, message: "returned a value that is not JSON-serializable" };
    }
    text =
      isRecord(value) && typeof value.message === "string" && Object.keys(value).length === 1
        ? value.message
        : json;
  }

  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { ok: true, text, truncated: false };
  }

  const marker = `\n… [truncated: tool output exceeded ${maxBytes} bytes]`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  let slice = text.slice(0, budget);
  while (slice.length > 0 && Buffer.byteLength(slice, "utf8") > budget) {
    slice = slice.slice(0, -1);
  }
  return { ok: true, text: `${slice}${marker}`, truncated: true };
}

export { positiveInteger };
export type { SafeParseSchema, ArgumentValidation, SerializedResult };
