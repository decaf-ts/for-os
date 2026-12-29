/**
 * Shared type guards and error helpers for the voice tool manifest,
 * schema, argument and router modules.
 * @module for-os.voice.tools-common
 */
import { ValidationError } from "@decaf-ts/db-decorators";

type RecordLike = Record<string, unknown>;

/**
 * Narrows an unknown value to a plain object (never `null` or an array).
 * @param {unknown} value value to test
 * @return {boolean} true when the value is a plain object
 */
function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON-facing type label for values an array schema cannot describe. */
function typeName(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

/** Throws a {@link ValidationError} for a manifest-level problem. */
function manifestError(file: string, message: string): never {
  throw new ValidationError(`Invalid voice tool manifest ${file}: ${message}`);
}

/** Throws a {@link ValidationError} for a problem in one tool declaration. */
function toolError(file: string, tool: string, path: string, message: string): never {
  throw new ValidationError(
    `Invalid voice tool manifest ${file}: tool "${tool}" at ${path}: ${message}`
  );
}

/** Extracts a human-readable message from an unknown error. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { isRecord, typeName, manifestError, toolError, errorMessage };
export type { RecordLike };
