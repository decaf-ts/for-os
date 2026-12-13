/**
 * Intent-routing stage between transcription and paste: sends one transcript
 * to the local `cactus-needle` router, validates the selected tool calls
 * against the manifest and module schemas, asks for confirmation when a
 * tool requires it, executes the tools under per-call timeouts, and returns
 * the text to paste. Every failure path degrades safely to the verbatim
 * transcript (with a warning or error), and an incomplete command becomes a
 * `clarify` result instead of executing with invented arguments. Execution
 * results are size-capped and never partially pasted after a failure.
 * @module for-os.voice.tools-routing
 */
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import type { JsonSchemaObject, JsonSchemaProperty } from "./tools-manifest";
import {
  createTerminalConfirmation,
  DEFAULT_CONFIRMATION_TIMEOUT_MS,
  type ToolConfirmation,
} from "./tools-confirmation";
import {
  createNeedleRuntime,
  createToolContext,
  type LoadedTool,
  type NeedleCompletion,
  type NeedleFunctionCall,
  type NeedleRuntime,
} from "./tools-runtime";

/** Default time the router may spend deciding on one utterance (10 seconds). */
export const DEFAULT_ROUTING_TIMEOUT_MS = 10_000;
/** Default per-tool execution timeout when the manifest sets none (30 seconds). */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 30_000;
/** Default maximum number of tool calls accepted from one utterance. */
export const DEFAULT_MAX_TOOL_CALLS = 4;
/** Default cap, in bytes, on each serialized tool result pasted back. */
export const MAX_TOOL_RESULT_BYTES = 100 * 1024;
/** Longest bare command (in words) accepted before an argument must be stated separately. */
export const MAX_BARE_COMMAND_WORDS = 4;
/** Longest transcript (in words) for which an ungrounded suppressed argument still triggers clarification. */
export const MAX_UNGROUNDED_COMMAND_WORDS = 3;
/** Word count at or below which an utterance is treated as a command with no argument. */
export const BARE_COMMAND_WORDS = 1;
/** Minimum shared prefix length for a token to count as grounded in the transcript. */
export const MIN_GROUNDED_TOKEN_PREFIX = 4;

/** Word stems that mark an utterance as a web/search command, used to require a separate query argument. */
const SEARCH_COMMAND_MARKERS = ["web", "intern", "online", "netz", "siec"];

/** Whether a tool call was actually selected by the router or only proposed in `suppressed_calls`. */
type ToolCallOrigin = "selected" | "suppressed";

/**
 * What the routing stage decided for one transcript:
 * - `transcribe` pastes the verbatim transcript;
 * - `invoke_tools` pastes the joined tool results;
 * - `clarify` asks the user to restate the command (nothing is executed);
 * - `error` pastes the verbatim transcript and reports the failure.
 */
export type RoutingDecision = "transcribe" | "invoke_tools" | "clarify" | "error";

/** Result of routing one transcript, including the text to paste and the execution report. */
export type RoutingOutcome = {
  /** What the stage decided to do. */
  decision: RoutingDecision;
  /** Text the service should paste (verbatim transcript or joined tool results). */
  text: string;
  /** Names of the tools that actually executed, in order. */
  executed: string[];
  /** Non-fatal notices (denied confirmation, truncated output). */
  warnings: string[];
  /** Fatal routing failures to report. */
  errors: string[];
};

/**
 * Routing stage used by the voice service: route transcripts until closed.
 * A stage owns a lazily created router and releases it on {@link ToolRoutingStage.close}.
 */
export type ToolRoutingStage = {
  /** Routes one transcript to a {@link RoutingOutcome}; never rejects for a routing failure. */
  route(transcript: string): Promise<RoutingOutcome>;
  /** Closes the lazily created router; safe when it was never loaded. */
  close(): Promise<void>;
};

/**
 * Seams and limits for {@link createToolRoutingStage}: every timing limit,
 * the terminal confirmation and the router loader can be replaced, so unit
 * tests never load `cactus-needle` or touch a real terminal.
 */
export type ToolRoutingDependencies = {
  /** Replaces {@link createNeedleRuntime} to supply the router. */
  loadNeedle?: (tools: readonly LoadedTool[]) => Promise<NeedleRuntime>;
  /** Replaces the terminal confirmation prompt. */
  confirm?: ToolConfirmation;
  /** Router decision timeout in milliseconds; defaults to {@link DEFAULT_ROUTING_TIMEOUT_MS}. */
  routingTimeoutMs?: number;
  /** Per-tool execution timeout in milliseconds; defaults to {@link DEFAULT_EXECUTION_TIMEOUT_MS}. */
  executionTimeoutMs?: number;
  /** Confirmation answer timeout in milliseconds; defaults to the confirmation module default. */
  confirmationTimeoutMs?: number;
  /** Per-result byte cap; defaults to {@link MAX_TOOL_RESULT_BYTES}. */
  maxResultBytes?: number;
  /** Maximum tool calls per utterance; defaults to {@link DEFAULT_MAX_TOOL_CALLS}. */
  maxToolCalls?: number;
  /** Confirmation input stream override. */
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  /** Confirmation output stream override. */
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  /** Sink for confirmation denial notices. */
  report?: (message: string) => void;
};

/** Narrows an unknown object-shaped value. */
type RecordLike = Record<string, unknown>;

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

/** Narrows an unknown value to a plain object (never `null` or an array).
 * @return {boolean} true when the value is a plain object
 */
function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves one limit, rejecting a non-positive or non-integer override. */
function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`${label} must be a positive integer`);
  }
  return value;
}

/** Extracts a printable message from a thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/**
 * Races an operation against a timeout, optionally running a best-effort
 * cancellation callback before rejecting with {@link InternalError}.
 * @param {Promise<T>} operation the operation to bound
 * @param {number} timeoutMs time limit in milliseconds
 * @param {string} message error message used on timeout
 * @param {function(): void} [onTimeout] best-effort cancellation callback
 * @return {Promise<T>} the operation result
 * @throws {InternalError} when the time limit elapses first
 */
async function withinTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
  onTimeout?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {
            // best-effort cancellation; the timeout error still wins
          }
          reject(new InternalError(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Reads `function_calls`; `undefined` signals malformed router output, absent means no calls. */
function readFunctionCalls(completion: unknown): NeedleFunctionCall[] | undefined {
  if (!isRecord(completion)) return undefined;
  const calls = completion.function_calls;
  if (calls === undefined) return [];
  if (!Array.isArray(calls)) return undefined;
  return calls as NeedleFunctionCall[];
}

/** Reads `suppressed_calls`, the calls the router considered but did not select. */
function readSuppressedCalls(completion: unknown): NeedleFunctionCall[] {
  if (!isRecord(completion)) return [];
  const calls = completion.suppressed_calls;
  if (!Array.isArray(calls)) return [];
  return calls as NeedleFunctionCall[];
}

/** Reads `validation.ungrounded`, the `tool.argument` keys the router judged absent from the transcript. */
function readUngroundedArguments(completion: unknown): string[] {
  if (!isRecord(completion) || !isRecord(completion.validation)) return [];
  const ungrounded = completion.validation.ungrounded;
  if (!Array.isArray(ungrounded)) return [];
  return ungrounded.filter((entry): entry is string => typeof entry === "string");
}

/** Reads `validation.negation`; a negated utterance never triggers clarification for suppressed calls. */
function readNegation(completion: unknown): boolean {
  return isRecord(completion) && isRecord(completion.validation)
    ? completion.validation.negation === true
    : false;
}

/** Folds text to accent-free lowercase words for command/argument comparison. */
function normalizeCommandText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Splits normalized text into words (`[]` for an empty string). */
function normalizedWords(value: string): string[] {
  return value ? value.split(" ") : [];
}

/** Length of the common prefix of two strings. */
function sharedPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/** Whether a token appears in (or shares a long enough prefix with) a transcript word. */
function isGroundedToken(token: string, transcriptWords: string[]): boolean {
  return transcriptWords.some((word) => {
    if (word === token) return true;
    if (token.length < MIN_GROUNDED_TOKEN_PREFIX || word.length < MIN_GROUNDED_TOKEN_PREFIX) {
      return false;
    }
    return sharedPrefixLength(token, word) >= MIN_GROUNDED_TOKEN_PREFIX;
  });
}

/** Whether every word of the argument value is grounded in the transcript. */
function isGroundedArgument(
  normalizedValue: string,
  transcriptWords: string[]
): boolean {
  const valueWords = normalizedWords(normalizedValue);
  return valueWords.length > 0 && valueWords.every((word) => isGroundedToken(word, transcriptWords));
}

/** Whether the named argument is a search query, by convention or manifest description. */
function isSearchQueryArgument(tool: LoadedTool, name: string): boolean {
  const label = name.toLowerCase();
  if (label === "query" || label.startsWith("query") || label.endsWith("query")) return true;
  const description = tool.arguments.properties[name]?.description;
  if (typeof description !== "string") return false;
  const normalized = description.toLowerCase();
  return normalized.includes("query") || normalized.includes("search");
}

/** Whether the utterance starts a word with one of the search command markers. */
function looksLikeSearchCommand(transcriptWords: string[]): boolean {
  return transcriptWords.some((word) =>
    SEARCH_COMMAND_MARKERS.some((marker) => word.startsWith(marker))
  );
}

/**
 * Detects a command whose required argument was never actually stated: the
 * value is missing, identical to the whole command phrase, or (for selected
 * calls, or short suppressed ones) ungrounded in the transcript. Returns
 * the clarification reason, or undefined when the call is complete.
 */
function incompleteCommandIssue(
  tool: LoadedTool,
  args: RecordLike,
  transcript: string,
  ungrounded: string[],
  origin: ToolCallOrigin
): string | undefined {
  const normalizedTranscript = normalizeCommandText(transcript);
  if (!normalizedTranscript) return undefined;
  const transcriptWords = normalizedWords(normalizedTranscript);

  for (const name of tool.arguments.required ?? []) {
    const value = args[name];
    if (value === undefined) return `${name} is missing from the request`;
    if (typeof value !== "string") continue;
    const normalizedValue = normalizeCommandText(value);
    if (!normalizedValue) return `${name} is missing from the request`;
    if (normalizedValue === normalizedTranscript) {
      if (origin === "selected") {
        if (transcriptWords.length > MAX_BARE_COMMAND_WORDS) {
          return `${name} must be stated separately from the command`;
        }
        if (
          isSearchQueryArgument(tool, name) ||
          transcriptWords.length <= BARE_COMMAND_WORDS
        ) {
          return `${name} must be stated separately from the command`;
        }
        continue;
      }
      if (transcriptWords.length <= MAX_BARE_COMMAND_WORDS) {
        if (
          isSearchQueryArgument(tool, name) ||
          transcriptWords.length <= BARE_COMMAND_WORDS ||
          looksLikeSearchCommand(transcriptWords)
        ) {
          return `${name} must be stated separately from the command`;
        }
      }
      continue;
    }
    if (
      !isGroundedArgument(normalizedValue, transcriptWords) &&
      ungrounded.includes(`${tool.name}.${name}`) &&
      (origin === "selected" || transcriptWords.length <= MAX_UNGROUNDED_COMMAND_WORDS)
    ) {
      return `${name} was not stated in the request`;
    }
  }

  return undefined;
}

/** Builds the safe fallback outcome that pastes the verbatim transcript. */
function transcribeOutcome(transcript: string): RoutingOutcome {
  return { decision: "transcribe", text: transcript, executed: [], warnings: [], errors: [] };
}

/** Builds an `error` outcome: verbatim text, the failure message and any tools already executed. */
function failureOutcome(
  transcript: string,
  message: string,
  executed: string[] = []
): RoutingOutcome {
  return { decision: "error", text: transcript, executed, warnings: [], errors: [message] };
}

/** Builds a `clarify` outcome asking the user to restate the command with the missing information. */
function clarifyOutcome(tool: LoadedTool, issues: string[]): RoutingOutcome {
  const reason = issues[0] ?? "the arguments are incomplete";
  return {
    decision: "clarify",
    text: `I need more information to run "${tool.name}": ${reason}. Please restate the complete command.`,
    executed: [],
    warnings: [],
    errors: [],
  };
}

/**
 * Builds the routing stage used by the voice service. The Needle router is
 * created lazily on the first non-empty transcript and recreated after a
 * load failure; every configured limit is validated up front. Routing
 * failure modes all degrade to the verbatim transcript: a missing router,
 * a routing timeout, malformed router output, an unlisted tool, too many
 * calls, a denied confirmation, a failed or oversized execution. Argument
 * problems and incomplete commands instead produce a `clarify` result.
 * @param {LoadedTool[]} tools validated tools the router may select
 * @param {ToolRoutingDependencies} [dependencies] timeouts, confirmation and router seams
 * @return {ToolRoutingStage} the stage's `route` and `close` functions
 * @throws {ValidationError} when no tools are supplied or a limit is not a positive integer
 */
export function createToolRoutingStage(
  tools: readonly LoadedTool[],
  dependencies: ToolRoutingDependencies = {}
): ToolRoutingStage {
  if (tools.length === 0) {
    throw new ValidationError("Cannot create the voice tool routing stage without enabled tools.");
  }

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const routingTimeoutMs = positiveInteger(
    dependencies.routingTimeoutMs,
    DEFAULT_ROUTING_TIMEOUT_MS,
    "routingTimeoutMs"
  );
  const executionTimeoutMs = positiveInteger(
    dependencies.executionTimeoutMs,
    DEFAULT_EXECUTION_TIMEOUT_MS,
    "executionTimeoutMs"
  );
  const confirmationTimeoutMs = positiveInteger(
    dependencies.confirmationTimeoutMs,
    DEFAULT_CONFIRMATION_TIMEOUT_MS,
    "confirmationTimeoutMs"
  );
  const maxResultBytes = positiveInteger(
    dependencies.maxResultBytes,
    MAX_TOOL_RESULT_BYTES,
    "maxResultBytes"
  );
  const maxToolCalls = positiveInteger(
    dependencies.maxToolCalls,
    DEFAULT_MAX_TOOL_CALLS,
    "maxToolCalls"
  );
  const confirm =
    dependencies.confirm ??
    createTerminalConfirmation({
      timeoutMs: confirmationTimeoutMs,
      input: dependencies.input,
      output: dependencies.output,
      report: dependencies.report,
    });

  let runtimePromise: Promise<NeedleRuntime> | undefined;

  async function loadRuntime(): Promise<NeedleRuntime> {
    if (!runtimePromise) {
      const loader = dependencies.loadNeedle ?? createNeedleRuntime;
      runtimePromise = loader(tools).catch((error) => {
        runtimePromise = undefined;
        throw error;
      });
    }
    return runtimePromise;
  }

  async function route(transcript: string): Promise<RoutingOutcome> {
    if (transcript.trim() === "") return transcribeOutcome(transcript);

    let runtime: NeedleRuntime;
    try {
      runtime = await loadRuntime();
    } catch (error) {
      return failureOutcome(
        transcript,
        `Voice tool routing is unavailable; pasting the verbatim transcript instead. ${errorMessage(error)}`
      );
    }

    let completion: NeedleCompletion;
    try {
      completion = await withinTimeout(
        Promise.resolve(runtime.needle.complete(transcript)),
        routingTimeoutMs,
        `Voice tool routing timed out after ${routingTimeoutMs} ms; nothing was executed and the verbatim transcript was pasted instead.`
      );
    } catch (error) {
      return failureOutcome(transcript, errorMessage(error));
    }

    const calls = readFunctionCalls(completion);
    if (!calls) {
      return failureOutcome(
        transcript,
        "Voice tool routing returned malformed output; nothing was executed and the verbatim transcript was pasted instead."
      );
    }
    if (calls.length === 0) {
      if (!readNegation(completion)) {
        const ungrounded = readUngroundedArguments(completion);
        for (const call of readSuppressedCalls(completion)) {
          if (!isRecord(call) || typeof call.name !== "string") continue;
          const tool = byName.get(call.name);
          if (!tool) continue;
          const args = isRecord(call.arguments) ? call.arguments : {};
          const issue = incompleteCommandIssue(tool, args, transcript, ungrounded, "suppressed");
          if (issue) return clarifyOutcome(tool, [issue]);
        }
      }
      return transcribeOutcome(transcript);
    }
    if (calls.length > maxToolCalls) {
      return failureOutcome(
        transcript,
        `Voice tool routing requested ${calls.length} tool calls, exceeding the limit of ${maxToolCalls}; nothing was executed and the verbatim transcript was pasted instead.`
      );
    }

    const selected: Array<{ tool: LoadedTool; arguments: RecordLike }> = [];
    for (const call of calls) {
      if (!isRecord(call) || typeof call.name !== "string" || !call.name.trim()) {
        return failureOutcome(
          transcript,
          "Voice tool routing returned a malformed tool call; nothing was executed and the verbatim transcript was pasted instead."
        );
      }
      const tool = byName.get(call.name);
      if (!tool) {
        return failureOutcome(
          transcript,
          `Voice tool routing selected unlisted tool "${call.name}"; nothing was executed and the verbatim transcript was pasted instead.`
        );
      }
      const validation = validateToolArguments(tool, call.arguments ?? {});
      if (!validation.valid) return clarifyOutcome(tool, validation.issues);
      const incomplete = incompleteCommandIssue(
        tool,
        validation.arguments,
        transcript,
        readUngroundedArguments(completion),
        "selected"
      );
      if (incomplete) return clarifyOutcome(tool, [incomplete]);
      selected.push({ tool, arguments: validation.arguments });
    }

    for (const { tool } of selected) {
      if (tool.confirmation === "none") continue;
      let allowed: boolean;
      try {
        allowed = await confirm({ tool });
      } catch {
        allowed = false;
      }
      if (!allowed) {
        return {
          decision: "transcribe",
          text: transcript,
          executed: [],
          warnings: [
            `Voice tool "${tool.name}" was not confirmed; nothing was executed and the verbatim transcript was pasted instead.`,
          ],
          errors: [],
        };
      }
    }

    const executed: string[] = [];
    const warnings: string[] = [];
    const results: string[] = [];
    for (const { tool, arguments: args } of selected) {
      const controller = new AbortController();
      const timeoutMs = tool.timeoutMs ?? executionTimeoutMs;
      try {
        const output = await withinTimeout(
          Promise.resolve(
            tool.execute(args, createToolContext(tool, { signal: controller.signal }))
          ),
          timeoutMs,
          `Voice tool "${tool.name}" timed out after ${timeoutMs} ms; nothing from its result was pasted.`,
          () => controller.abort()
        );
        const serialized = serializeToolResult(output, maxResultBytes);
        if (!serialized.ok) {
          return failureOutcome(
            transcript,
            `Voice tool "${tool.name}" ${serialized.message}; nothing from its result was pasted.`,
            executed
          );
        }
        if (serialized.truncated) {
          warnings.push(
            `Voice tool "${tool.name}" output was truncated to ${maxResultBytes} bytes before pasting.`
          );
        }
        executed.push(tool.name);
        results.push(serialized.text);
      } catch (error) {
        return failureOutcome(
          transcript,
          `Voice tool "${tool.name}" failed: ${errorMessage(error)}`,
          executed
        );
      }
    }

    return {
      decision: "invoke_tools",
      text: results.join("\n"),
      executed,
      warnings,
      errors: [],
    };
  }

  async function close(): Promise<void> {
    const pending = runtimePromise;
    runtimePromise = undefined;
    if (!pending) return;
    try {
      const runtime = await pending;
      await runtime.close();
    } catch {
      // shutdown must not fail because the optional router could not be loaded
    }
  }

  return { route, close };
}
