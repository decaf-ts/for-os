/**
 * Parser, canonicalizer and comparator for the strict JSON Schema subset
 * supported by voice tool manifests. Exposes schema types and helpers
 * re-exported through {@link module:for-os.voice.tools-manifest}.
 * @module for-os.voice.tools-schema
 */
import { isRecord, toolError, typeName, type RecordLike } from "./tools-common";

/** Scalar/array types supported by the manifest's argument schema subset. */
export type JsonSchemaPropertyType = "string" | "number" | "integer" | "boolean" | "array";

/**
 * One property of a tool's argument object schema. Only the keywords listed
 * here are supported; `enum` is scalar-only and `items` is required for —
 * and only allowed on — arrays.
 */
export type JsonSchemaProperty = {
  /** Property type. */
  type: JsonSchemaPropertyType;
  /** Description shown to the router; also marks query arguments. */
  description?: string;
  /** Allowed scalar values. */
  enum?: Array<string | number | boolean>;
  /** Default value, type-checked against the property. */
  default?: unknown;
  /** Inclusive numeric lower bound. */
  minimum?: number;
  /** Inclusive numeric upper bound. */
  maximum?: number;
  /** Minimum string length. */
  minLength?: number;
  /** Maximum string length. */
  maxLength?: number;
  /** Item schema for arrays (arrays of scalars are supported). */
  items?: JsonSchemaProperty;
};

/**
 * Strict object schema for a tool's arguments: declared properties only,
 * with `additionalProperties: false` always enforced.
 */
export type JsonSchemaObject = {
  /** Always `"object"`. */
  type: "object";
  /** Declared properties keyed by argument name. */
  properties: Record<string, JsonSchemaProperty>;
  /** Names of the required properties, when any. */
  required?: string[];
  /** Always `false`; undeclared arguments are rejected. */
  additionalProperties?: false;
};

/** Supported keywords in an argument object schema. */
const objectSchemaKeys = new Set(["type", "properties", "required", "additionalProperties"]);

/** Supported keywords in a property schema (including the `min`/`max` aliases). */
const propertySchemaKeys = new Set([
  "type",
  "description",
  "enum",
  "default",
  "minimum",
  "maximum",
  "min",
  "max",
  "minLength",
  "maxLength",
  "items",
]);

/** Throws a {@link ValidationError} for a JSON Schema keyword outside the supported subset. */
function unsupportedSchemaConstruct(
  file: string,
  tool: string,
  path: string,
  key: string,
  supported: Iterable<string>
): never {
  toolError(
    file,
    tool,
    `${path}.${key}`,
    `unsupported schema construct "${key}". Supported keywords: ${[...supported].join(", ")}.`
  );
}

/**
 * Validates the strict object schema of one tool's `arguments`: supported
 * keywords only, `type: "object"`, a properties map, unique required names
 * that exist in `properties`, and `additionalProperties` either absent or
 * `false`.
 * @param {unknown} raw the raw `arguments` value
 * @param {string} file absolute manifest path, for errors
 * @param {string} tool tool label, for errors
 * @param {string} path manifest path of the schema
 * @return {JsonSchemaObject} the normalized schema
 * @throws {ValidationError} on any unsupported or inconsistent construct
 */
function parseObjectSchema(
  raw: unknown,
  file: string,
  tool: string,
  path: string
): JsonSchemaObject {
  if (!isRecord(raw)) toolError(file, tool, path, "must be a JSON Schema object");
  for (const key of Object.keys(raw)) {
    if (!objectSchemaKeys.has(key)) {
      unsupportedSchemaConstruct(file, tool, path, key, objectSchemaKeys);
    }
  }
  if (raw.type !== "object") {
    toolError(
      file,
      tool,
      `${path}.type`,
      `must be "object" (found ${JSON.stringify(raw.type)})`
    );
  }
  if (!isRecord(raw.properties)) {
    toolError(file, tool, `${path}.properties`, "must be an object mapping property names to schemas");
  }

  const properties: Record<string, JsonSchemaProperty> = {};
  for (const [name, property] of Object.entries(raw.properties)) {
    if (!name.trim()) {
      toolError(file, tool, `${path}.properties`, "property names must be non-empty");
    }
    properties[name] = parsePropertySchema(
      property,
      file,
      tool,
      `${path}.properties.${name}`,
      true
    );
  }

  let required: string[] | undefined;
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required)) {
      toolError(file, tool, `${path}.required`, "must be an array of property names");
    }
    const seen = new Set<string>();
    required = [];
    for (const [index, entry] of raw.required.entries()) {
      if (typeof entry !== "string") {
        toolError(
          file,
          tool,
          `${path}.required[${index}]`,
          `must be a property name string (found ${typeName(entry)})`
        );
      }
      if (!(entry in properties)) {
        toolError(
          file,
          tool,
          `${path}.required[${index}]`,
          `names unknown property "${entry}"`
        );
      }
      if (seen.has(entry)) {
        toolError(file, tool, `${path}.required[${index}]`, `duplicate property "${entry}"`);
      }
      seen.add(entry);
      required.push(entry);
    }
    if (required.length === 0) required = undefined;
  }

  if (raw.additionalProperties !== undefined && raw.additionalProperties !== false) {
    toolError(
      file,
      tool,
      `${path}.additionalProperties`,
      `only false is supported (found ${JSON.stringify(raw.additionalProperties)}); tools may not accept undeclared arguments`
    );
  }

  return {
    type: "object",
    properties,
    ...(required ? { required } : {}),
    additionalProperties: false as const,
  };
}

/**
 * Validates one property schema: allowed type, type-appropriate constraints
 * only, enum/default type matching, and a single level of array items.
 * @param {unknown} raw the raw property value
 * @param {string} file absolute manifest path, for errors
 * @param {string} tool tool label, for errors
 * @param {string} path manifest path of the property
 * @param {boolean} allowArray whether this position accepts an array type
 * @return {JsonSchemaProperty} the normalized property schema
 * @throws {ValidationError} on any unsupported keyword or type mismatch
 */
function parsePropertySchema(
  raw: unknown,
  file: string,
  tool: string,
  path: string,
  allowArray: boolean
): JsonSchemaProperty {
  if (!isRecord(raw)) toolError(file, tool, path, "must be a JSON Schema object");
  for (const key of Object.keys(raw)) {
    if (!propertySchemaKeys.has(key)) {
      unsupportedSchemaConstruct(file, tool, path, key, propertySchemaKeys);
    }
  }

  const type = raw.type;
  if (
    type !== "string" &&
    type !== "number" &&
    type !== "integer" &&
    type !== "boolean" &&
    type !== "array"
  ) {
    toolError(
      file,
      tool,
      `${path}.type`,
      `must be string, number, integer, boolean or array (found ${JSON.stringify(type)})`
    );
  }
  if (type === "array" && !allowArray) {
    toolError(file, tool, `${path}.type`, "nested arrays are not supported");
  }

  const description = raw.description;
  if (description !== undefined && typeof description !== "string") {
    toolError(file, tool, `${path}.description`, "must be a string");
  }

  const enumValues = parseEnum(raw, type, file, tool, path);
  const defaultValue = "default" in raw
    ? parseDefault(raw.default, type, raw.items, file, tool, path)
    : undefined;
  const minimum =
    type === "number" || type === "integer"
      ? numericConstraint(raw, "minimum", "min", file, tool, path)
      : undefined;
  const maximum =
    type === "number" || type === "integer"
      ? numericConstraint(raw, "maximum", "max", file, tool, path)
      : undefined;
  const minLength =
    type === "string" ? integerConstraint(raw, "minLength", file, tool, path, true) : undefined;
  const maxLength =
    type === "string" ? integerConstraint(raw, "maxLength", file, tool, path, true) : undefined;

  if (type !== "number" && type !== "integer") {
    for (const key of ["minimum", "maximum", "min", "max"]) {
      if (key in raw) {
        toolError(file, tool, `${path}.${key}`, `is only supported for number and integer properties`);
      }
    }
  }
  if (type !== "string") {
    for (const key of ["minLength", "maxLength"]) {
      if (key in raw) {
        toolError(file, tool, `${path}.${key}`, `is only supported for string properties`);
      }
    }
  }
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    toolError(file, tool, `${path}.minimum`, "minimum must not exceed maximum");
  }
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    toolError(file, tool, `${path}.minLength`, "minLength must not exceed maxLength");
  }

  if (type === "array") {
    if (raw.enum !== undefined) {
      toolError(file, tool, `${path}.enum`, "enums are only supported for scalar properties");
    }
    if (!("items" in raw)) {
      toolError(file, tool, `${path}.items`, "array properties require an items schema");
    }
    const items = parsePropertySchema(raw.items, file, tool, `${path}.items`, false);
    return {
      type,
      ...(description !== undefined ? { description } : {}),
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
      items,
    };
  }

  if ("items" in raw) {
    toolError(file, tool, `${path}.items`, `items is only supported for array properties`);
  }

  return {
    type,
    ...(description !== undefined ? { description } : {}),
    ...(enumValues ? { enum: enumValues } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
  };
}

/**
 * Validates a scalar `enum`: non-empty, unique, and every value matching the
 * declared property type.
 * @param {RecordLike} raw the raw property object
 * @param {JsonSchemaPropertyType} type the declared property type
 * @param {string} file absolute manifest path, for errors
 * @param {string} tool tool label, for errors
 * @param {string} path manifest path of the property
 * @return {Array<string | number | boolean> | undefined} the enum values, or undefined when absent
 * @throws {ValidationError} when the enum is empty, duplicated or mistyped
 */
function parseEnum(
  raw: RecordLike,
  type: JsonSchemaPropertyType,
  file: string,
  tool: string,
  path: string
): Array<string | number | boolean> | undefined {
  if (raw.enum === undefined) return undefined;
  if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
    toolError(file, tool, `${path}.enum`, "must be a non-empty array");
  }
  const values: Array<string | number | boolean> = [];
  const seen = new Set<string>();
  for (const [index, value] of raw.enum.entries()) {
    if (!matchesPropertyValue(value, type)) {
      toolError(
        file,
        tool,
        `${path}.enum[${index}]`,
        `value ${JSON.stringify(value)} does not match the property type "${type}"`
      );
    }
    const key = JSON.stringify(value);
    if (seen.has(key)) {
      toolError(file, tool, `${path}.enum[${index}]`, `duplicate enum value ${key}`);
    }
    seen.add(key);
    values.push(value as string | number | boolean);
  }
  return values;
}

/**
 * Validates a `default` value against its property type; arrays are checked
 * element-wise against the `items` scalar type when one is declared.
 * @param {unknown} value the raw default value
 * @param {JsonSchemaPropertyType} type the declared property type
 * @param {unknown} itemsRaw the raw `items` schema, for arrays
 * @param {string} file absolute manifest path, for errors
 * @param {string} tool tool label, for errors
 * @param {string} path manifest path of the property
 * @return {unknown} the validated default value
 * @throws {ValidationError} when the value does not match the property type
 */
function parseDefault(
  value: unknown,
  type: JsonSchemaPropertyType,
  itemsRaw: unknown,
  file: string,
  tool: string,
  path: string
): unknown {
  if (type === "array") {
    if (!Array.isArray(value)) {
      toolError(file, tool, `${path}.default`, "must be an array matching the property type");
    }
    if (!isRecord(itemsRaw)) {
      toolError(file, tool, `${path}.items`, "array properties require an items schema");
    }
    const itemType = itemsRaw.type;
    for (const [index, entry] of value.entries()) {
      if (
        itemType !== "string" &&
        itemType !== "number" &&
        itemType !== "integer" &&
        itemType !== "boolean"
      ) {
        return value;
      }
      if (!matchesPropertyValue(entry, itemType)) {
        toolError(
          file,
          tool,
          `${path}.default[${index}]`,
          `value ${JSON.stringify(entry)} does not match the item type "${itemType}"`
        );
      }
    }
    return value;
  }
  if (!matchesPropertyValue(value, type)) {
    toolError(
      file,
      tool,
      `${path}.default`,
      `value ${JSON.stringify(value)} does not match the property type "${type}"`
    );
  }
  return value;
}

/** Type guard matching a JSON value against a supported property type (`integer` requires a whole number). */
function matchesPropertyValue(value: unknown, type: JsonSchemaPropertyType): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return Array.isArray(value);
}

/**
 * Reads a numeric bound from either its standard keyword (`minimum`/
 * `maximum`) or alias (`min`/`max`), rejecting the use of both at once.
 * @param {RecordLike} raw the raw property object
 * @param {"minimum" | "maximum"} standard standard keyword name
 * @param {"min" | "max"} alias accepted alias
 * @param {string} file absolute manifest path, for errors
 * @param {string} tool tool label, for errors
 * @param {string} path manifest path of the property
 * @return {number | undefined} the finite bound, or undefined when absent
 * @throws {ValidationError} when both forms are set or the value is not finite
 */
function numericConstraint(
  raw: RecordLike,
  standard: "minimum" | "maximum",
  alias: "min" | "max",
  file: string,
  tool: string,
  path: string
): number | undefined {
  if (standard in raw && alias in raw) {
    toolError(file, tool, `${path}.${alias}`, `use either ${standard} or ${alias}, not both`);
  }
  const value = raw[standard] ?? raw[alias];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    toolError(file, tool, `${path}.${standard}`, "must be a finite number");
  }
  return value;
}

/**
 * Reads a non-negative integer constraint (`minLength`/`maxLength`).
 * @param {RecordLike} raw the raw property object
 * @param {"minLength" | "maxLength"} key constraint name
 * @param {string} file absolute manifest path, for errors
 * @param {string} tool tool label, for errors
 * @param {string} path manifest path of the property
 * @param {boolean} nonNegative whether negative values are rejected
 * @return {number | undefined} the constraint value, or undefined when absent
 * @throws {ValidationError} when the value is not a valid integer
 */
function integerConstraint(
  raw: RecordLike,
  key: "minLength" | "maxLength",
  file: string,
  tool: string,
  path: string,
  nonNegative: boolean
): number | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || (nonNegative && value < 0)) {
    toolError(file, tool, `${path}.${key}`, "must be a non-negative integer");
  }
  return value;
}

/**
 * Produces a canonical copy of a JSON Schema for structural comparison:
 * object keys sorted, `required` sorted, `enum` sorted by serialized value,
 * `$schema`/`description`/`title` dropped, and `min`/`max` renamed to
 * `minimum`/`maximum`. Used by {@link firstSchemaDifference}.
 * @param {unknown} value schema value to canonicalize
 * @return {unknown} the canonical copy
 */
export function canonicalizeJsonSchema(value: unknown): unknown {
  return canonicalize(value, undefined);
}

/**
 * Recursive worker for {@link canonicalizeJsonSchema}; `key` tells the
 * array branch how the array is used (`required`, `enum` or plain items).
 */
function canonicalize(value: unknown, key: string | undefined): unknown {
  if (Array.isArray(value)) {
    const items = value.map((entry) => canonicalize(entry, undefined));
    if (key === "required") {
      return [...items].sort((left, right) => String(left).localeCompare(String(right)));
    }
    if (key === "enum") {
      return [...items].sort(compareCanonical);
    }
    return items;
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const original of Object.keys(value).sort()) {
      if (original === "$schema" || original === "description" || original === "title") continue;
      const canonicalKey =
        original === "min" ? "minimum" : original === "max" ? "maximum" : original;
      result[canonicalKey] = canonicalize(value[original], canonicalKey);
    }
    return result;
  }
  return value;
}

/** Deterministic comparator for canonical enum values, based on their JSON text. */
function compareCanonical(left: unknown, right: unknown): number {
  const leftText = JSON.stringify(left);
  const rightText = JSON.stringify(right);
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

/**
 * Compares the manifest argument schema with the JSON Schema derived from a
 * module's Zod `inputSchema` after canonicalization, and reports the first
 * path where they disagree.
 * @param {unknown} manifestSchema manifest `arguments` schema
 * @param {unknown} moduleSchema JSON Schema converted from the module schema
 * @return {string | undefined} the first differing path (e.g. `arguments.properties.query.minimum`), or undefined when equivalent
 */
export function firstSchemaDifference(
  manifestSchema: unknown,
  moduleSchema: unknown
): string | undefined {
  return differenceAt(
    canonicalizeJsonSchema(manifestSchema),
    canonicalizeJsonSchema(moduleSchema),
    "arguments"
  );
}

/** Recursive structural comparison behind {@link firstSchemaDifference}. */
function differenceAt(left: unknown, right: unknown, path: string): string | undefined {
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return path;
    for (let index = 0; index < left.length; index++) {
      const difference = differenceAt(left[index], right[index], `${path}[${index}]`);
      if (difference) return difference;
    }
    return undefined;
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      if (!(key in left) || !(key in right)) return `${path}.${key}`;
      const difference = differenceAt(left[key], right[key], `${path}.${key}`);
      if (difference) return difference;
    }
    return undefined;
  }
  return JSON.stringify(left) === JSON.stringify(right) ? undefined : path;
}

export { parseObjectSchema };
