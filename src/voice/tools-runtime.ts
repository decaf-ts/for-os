/**
 * Runtime side of the optional voice tool routing: turns a validated
 * {@link ToolManifest} into {@link LoadedTool} instances, builds the Needle
 * intent router from those tool specs, and wires the per-invocation
 * {@link ToolExecutionContext}. A tool module is trusted JavaScript that
 * exports a strict Zod `inputSchema` and an async `execute(args, context)`;
 * loading enforces schema parity between the manifest and the module, and
 * a tool that fails any check is skipped with a diagnostic instead of
 * breaking dictation. `cactus-needle` is optional and loaded on demand.
 * @module for-os.voice.tools-runtime
 */
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { z } from "zod";
import type { Config } from "./config";
import { importLocalModule, loadOptionalModule } from "./optional";
import {
  firstSchemaDifference,
  loadToolManifest,
  type JsonSchemaObject,
  type ManifestTool,
  type ToolConfirmation,
  type ToolManifest,
} from "./tools-manifest";

/** Zod schema type accepted by `z.toJSONSchema`; each tool module's `inputSchema`. */
export type ToolInputSchema = Parameters<typeof z.toJSONSchema>[0];

/**
 * Execution context handed to `execute(args, context)`: the tool name for
 * logging, an abort signal fired when the execution timeout elapses, and a
 * prefixed logger.
 */
export type ToolExecutionContext = {
  /** Name of the tool being executed. */
  readonly toolName: string;
  /** Aborted when the routing stage gives up on a timed-out execution. */
  readonly signal?: AbortSignal;
  /** Logger already prefixed with the tool name. */
  readonly log: (message: string) => void;
};

/**
 * Implementation signature of a tool module's `execute` export: receives
 * already schema-validated arguments and the execution context, and may
 * return a value or a promise. A string result is used verbatim as the
 * text to paste; other results are JSON-serialized.
 * Signature: `function(args, context): unknown | Promise<unknown>`.
 */
export type ToolExecute = (
  args: Record<string, unknown>,
  context: ToolExecutionContext
) => unknown | Promise<unknown>;

/**
 * One manifest tool whose module passed import and schema-parity checks,
 * ready to be routed to and executed. `arguments` is the manifest JSON
 * Schema (used for the Needle tool spec) and `inputSchema` is the module's
 * Zod schema (used for argument validation).
 */
export type LoadedTool = {
  /** Tool name as declared in the manifest and used by the router. */
  name: string;
  /** Natural-language description the router uses to pick the tool. */
  description: string;
  /** Absolute path of the trusted tool module. */
  module: string;
  /** Manifest JSON Schema describing the accepted arguments. */
  arguments: JsonSchemaObject;
  /** Whether an operator must confirm before execution. */
  confirmation: ToolConfirmation;
  /** Per-tool execution timeout in milliseconds, when the manifest sets one. */
  timeoutMs?: number;
  /** The module's Zod input schema, used by the routing stage for validation. */
  inputSchema: ToolInputSchema;
  /** The module's execute implementation. */
  execute: ToolExecute;
};

/**
 * A non-fatal load problem: the affected tool is disabled for the run and
 * the message is reported to the operator while the other tools and plain
 * dictation keep working.
 */
export type ToolDiagnostic = {
  /** Name of the tool that was disabled. */
  tool: string;
  /** Manifest path of the offending declaration, e.g. `tools[0].arguments`. */
  path: string;
  /** Human-readable explanation with the remediation hint. */
  message: string;
};

/** Result of {@link loadToolModules}: the tools that passed every check plus the disabled-tool diagnostics. */
export type LoadedToolSet = {
  /** Tools ready to be routed to. */
  tools: LoadedTool[];
  /** Disabled tools and why they were skipped. */
  diagnostics: ToolDiagnostic[];
};

/** Seams for {@link loadToolModules}; defaults import the module file and log through `console`. */
export type LoadToolModulesDependencies = {
  /** Replaces the dynamic module import (tests inject a fake registry). */
  importModule?: (modulePath: string) => Promise<unknown>;
  /** Sink for loader messages; currently unused by the loader itself. */
  log?: (message: string) => void;
};

/** One function call returned by the Needle router (fields are validated by the routing stage). */
export type NeedleFunctionCall = {
  /** Selected tool name. */
  name?: unknown;
  /** Raw argument object proposed by the router. */
  arguments?: unknown;
};

/** Router completion payload: the function calls selected for the utterance. */
export type NeedleCompletion = {
  /** Calls selected by the router; absent means an empty selection. */
  function_calls?: NeedleFunctionCall[];
};

/** Minimal contract of a `cactus-needle` router instance used by the voice service. */
export type NeedleInstance = {
  /** Routes one transcript and resolves with the selected function calls. */
  complete(text: string): Promise<NeedleCompletion>;
  /** Optional reset hook, invoked by callers that reuse an instance. */
  reset?(): Promise<void> | void;
  /** Releases the underlying model resources. */
  close?(): Promise<void> | void;
};

/** Specification passed to the `cactus-needle` `tool()` helper for one tool. */
export type CactusNeedleToolSpec = {
  /** Natural-language description the router matches against. */
  description: string;
  /** JSON Schema describing the tool arguments. */
  inputSchema: Record<string, unknown>;
};

/** Constructor options for the `cactus-needle` `Needle` class. */
export type CactusNeedleOptions = {
  /** Tool specs keyed by tool name. */
  tools: Record<string, unknown>;
  /** Keep routing stateless so one utterance cannot contaminate the next. */
  stateless?: boolean;
};

/** Constructor signature of the `cactus-needle` `Needle` class. */
export type CactusNeedleConstructor = new (options: CactusNeedleOptions) => NeedleInstance;

/** Shape of the optional `cactus-needle` module, accepting named or default exports. */
export type CactusNeedleModule = {
  /** Named `Needle` export. */
  Needle?: CactusNeedleConstructor;
  /** Named `tool()` helper building one tool spec. */
  tool?: (spec: CactusNeedleToolSpec) => unknown;
  /** Default export carrying the same members. */
  default?: {
    Needle?: CactusNeedleConstructor;
    tool?: (spec: CactusNeedleToolSpec) => unknown;
  };
};

/** Seams for {@link createNeedleRuntime}; defaults load `cactus-needle` on demand. */
export type NeedleBootstrapDependencies = {
  /** Replaces the optional-module loader (tests inject a fake module). */
  loadModule?: (specifier: string) => Promise<CactusNeedleModule>;
};

/** A live router plus its configured tool names and an idempotent shutdown hook. */
export type NeedleRuntime = {
  /** The underlying router instance. */
  needle: NeedleInstance;
  /** Names of the tools the router was configured with. */
  toolNames: string[];
  /** Closes the router; safe to call when it was never used. */
  close(): Promise<void>;
};

/**
 * Output of {@link prepareVoiceTools}: the parsed manifest, its loadable
 * tools and the diagnostics for tools that were disabled.
 */
export type VoiceToolPreparation = LoadedToolSet & {
  /** The manifest the tools were loaded from. */
  manifest: ToolManifest;
};

type RecordLike = Record<string, unknown>;

/** Narrows an unknown value to a plain object (never `null` or an array).
 * @return {boolean} true when the value is a plain object
 */
function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws a {@link ValidationError} naming the manifest, tool and offending module path. */
function moduleError(file: string, tool: ManifestTool, path: string, message: string): never {
  throw new ValidationError(
    `Invalid voice tool module for "${tool.name}" (${path}) in ${file}: ${message}`
  );
}

/**
 * Reads one export from a tool module, preferring the named export and
 * falling back to the same name on a default export object.
 * @param {unknown} module imported module namespace
 * @param {string} name export to read (`inputSchema` or `execute`)
 * @return {unknown} the export value, or undefined when neither form defines it
 */
function moduleExport(module: unknown, name: string): unknown {
  if (isRecord(module) && module[name] !== undefined) return module[name];
  if (isRecord(module) && isRecord(module.default) && module.default[name] !== undefined) {
    return module.default[name];
  }
  return undefined;
}

/**
 * Verifies the mandatory tool-module contract and returns the two exports.
 * `inputSchema` must be a Zod schema (it must expose `safeParse`) and
 * `execute` must be a function; any violation aborts loading with a
 * {@link ValidationError} that names the export and manifest path.
 * @param {unknown} module imported module namespace
 * @param {string} file absolute manifest path, for error messages
 * @param {ManifestTool} tool the manifest declaration being loaded
 * @param {string} path manifest path of the tool, e.g. `tools[0]`
 * @return {{inputSchema: ToolInputSchema, execute: ToolExecute}} the validated exports
 * @throws {ValidationError} when either required export is missing or mistyped
 */
function requireToolContract(
  module: unknown,
  file: string,
  tool: ManifestTool,
  path: string
): { inputSchema: ToolInputSchema; execute: ToolExecute } {
  const inputSchema = moduleExport(module, "inputSchema");
  if (inputSchema === undefined) {
    moduleError(
      file,
      tool,
      `${path}.inputSchema`,
      'missing required export "inputSchema" (a Zod schema matching the manifest arguments)'
    );
  }
  if (typeof (inputSchema as { safeParse?: unknown }).safeParse !== "function") {
    moduleError(
      file,
      tool,
      `${path}.inputSchema`,
      '"inputSchema" must be a Zod schema (exported with `export const inputSchema = z.object(...)`)'
    );
  }
  const execute = moduleExport(module, "execute");
  if (typeof execute !== "function") {
    moduleError(
      file,
      tool,
      `${path}.execute`,
      'missing required async export "execute(args, context)"'
    );
  }
  return {
    inputSchema: inputSchema as ToolInputSchema,
    execute: execute as ToolExecute,
  };
}

/**
 * Imports and validates every tool declared in the manifest. A module must
 * export a Zod `inputSchema` and an `execute` function, its `inputSchema`
 * must convert to a strict JSON Schema that matches the manifest
 * `arguments` exactly ({@link firstSchemaDifference}), and an import
 * failure or contract violation is fatal. Schema-parity failures only
 * disable the affected tool and are reported as {@link ToolDiagnostic}s, so
 * the remaining tools and plain dictation keep working.
 * @param {ToolManifest} manifest parsed manifest to load modules for
 * @param {LoadToolModulesDependencies} [dependencies] module-import seam
 * @return {Promise<LoadedToolSet>} the validated tools and disabled-tool diagnostics
 * @throws {ValidationError} when a module import fails or omits/mistypes `inputSchema`/`execute`
 */
export async function loadToolModules(
  manifest: ToolManifest,
  dependencies: LoadToolModulesDependencies = {}
): Promise<LoadedToolSet> {
  const importer = dependencies.importModule ?? importLocalModule;
  const tools: LoadedTool[] = [];
  const diagnostics: ToolDiagnostic[] = [];

  for (const [index, tool] of manifest.tools.entries()) {
    const path = `tools[${index}]`;
    let module: unknown;
    try {
      module = await importer(tool.module);
    } catch (error) {
      moduleError(manifest.file, tool, `${path}.module`, `unable to import ${tool.module}: ${String(error)}`);
    }

    const contract = requireToolContract(module, manifest.file, tool, path);

    let moduleSchema: unknown;
    try {
      moduleSchema = z.toJSONSchema(contract.inputSchema, { io: "input" });
    } catch (error) {
      diagnostics.push({
        tool: tool.name,
        path: `${path}.arguments`,
        message: `Schema parity check failed for tool "${tool.name}" (${path}.arguments) in ${manifest.file}: the module "inputSchema" cannot be converted to JSON Schema (${String(
          error
        )}); the tool is disabled.`,
      });
      continue;
    }

    if (isRecord(moduleSchema) && moduleSchema.type === "object" && moduleSchema.additionalProperties !== false) {
      diagnostics.push({
        tool: tool.name,
        path: `${path}.arguments`,
        message: `Schema parity check failed for tool "${tool.name}" (${path}.arguments) in ${manifest.file}: the module "inputSchema" must reject undeclared arguments (use z.object(...).strict()); the tool is disabled.`,
      });
      continue;
    }

    const difference = firstSchemaDifference(tool.arguments, moduleSchema);
    if (difference) {
      diagnostics.push({
        tool: tool.name,
        path: `${path}.arguments`,
        message: `Schema parity mismatch for tool "${tool.name}" (${path}.arguments) in ${manifest.file}: the manifest and the module "inputSchema" disagree first at ${difference}; the tool is disabled.`,
      });
      continue;
    }

    tools.push({
      name: tool.name,
      description: tool.description,
      module: tool.module,
      arguments: tool.arguments,
      confirmation: tool.confirmation,
      ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
      inputSchema: contract.inputSchema,
      execute: contract.execute,
    });
  }

  return { tools, diagnostics };
}

/**
 * Builds the frozen {@link ToolExecutionContext} passed to a tool's
 * `execute`: the tool name, an optional abort signal from the routing
 * stage, and a logger that prefixes every message with the tool name.
 * @param {Pick<LoadedTool, "name">} tool tool whose name prefixes the logger
 * @param {object} [services] optional signal and logger overrides
 * @return {ToolExecutionContext} the immutable execution context
 */
export function createToolContext(
  tool: Pick<LoadedTool, "name">,
  services: { signal?: AbortSignal; log?: (message: string) => void } = {}
): ToolExecutionContext {
  const log =
    services.log ??
    ((message: string) => {
      console.log(`[voice tool ${tool.name}] ${message}`);
    });
  return Object.freeze({
    toolName: tool.name,
    signal: services.signal,
    log,
  });
}

/**
 * Loads the optional `cactus-needle` package and builds a stateless router
 * configured with one tool spec per loaded tool (`description` plus the
 * manifest JSON Schema). The package is resolved through the trusted
 * optional-module loader; missing or incompatible installs raise
 * remediation-pointing {@link InternalError}s.
 * @param {LoadedTool[]} tools validated tools to route to; must not be empty
 * @param {NeedleBootstrapDependencies} [dependencies] optional-module loader seam
 * @return {Promise<NeedleRuntime>} the router, its tool names and a close hook
 * @throws {ValidationError} when no tools are supplied
 * @throws {InternalError} when `cactus-needle` cannot be loaded or lacks the expected exports
 */
export async function createNeedleRuntime(
  tools: readonly LoadedTool[],
  dependencies: NeedleBootstrapDependencies = {}
): Promise<NeedleRuntime> {
  if (tools.length === 0) {
    throw new ValidationError(
      "Cannot create the Needle router without enabled voice tools. Fix the tool manifest/schema diagnostics or remove the tools configuration."
    );
  }

  const load =
    dependencies.loadModule ??
    ((specifier: string) => loadOptionalModule<CactusNeedleModule>(specifier));

  let cactus: CactusNeedleModule;
  try {
    cactus = await load("cactus-needle");
  } catch (error) {
    throw new InternalError(
      `Unable to load the cactus-needle router required by the voice tools configuration. Run \`npm run voice:install\` from the package root, then retry. ${String(
        error
      )}`
    );
  }

  const Needle = cactus.Needle ?? cactus.default?.Needle;
  const tool = cactus.tool ?? cactus.default?.tool;
  if (!Needle || typeof tool !== "function") {
    throw new InternalError(
      'The installed cactus-needle package does not expose the expected "Needle" constructor and "tool" helper; reinstall it with `npm run voice:install`.'
    );
  }

  const specs: Record<string, unknown> = {};
  for (const loaded of tools) {
    specs[loaded.name] = tool({
      description: loaded.description,
      inputSchema: loaded.arguments as unknown as Record<string, unknown>,
    });
  }

  const needle = new Needle({ tools: specs, stateless: true });
  return {
    needle,
    toolNames: tools.map((loaded) => loaded.name),
    close: async () => {
      await needle.close?.();
    },
  };
}

/**
 * Entry point shared by the CLI command and the voice service: when the
 * config names a tool manifest, loads and parses it and then loads its
 * modules; when tool routing is disabled it returns `undefined` without
 * touching the filesystem or the optional router.
 * @param {Pick<Config, "toolsConfig">} config resolved voice configuration
 * @param {LoadToolModulesDependencies} [dependencies] module-import seam
 * @return {Promise<VoiceToolPreparation | undefined>} the manifest with its loaded tools, or undefined when routing is off
 * @throws {ValidationError} when the manifest is invalid or a module fails to load
 */
export async function prepareVoiceTools(
  config: Pick<Config, "toolsConfig">,
  dependencies: LoadToolModulesDependencies = {}
): Promise<VoiceToolPreparation | undefined> {
  if (!config.toolsConfig) return undefined;
  const manifest = loadToolManifest(config.toolsConfig);
  const loaded = await loadToolModules(manifest, dependencies);
  return { manifest, ...loaded };
}
