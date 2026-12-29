/**
 * Optional `cactus-needle` router loading and construction for the voice
 * tool runtime. Exposes the router contract and factory re-exported
 * through {@link module:for-os.voice.tools-runtime}.
 * @module for-os.voice.tools-needle
 */
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { loadOptionalModule } from "./optional";
import type { LoadedTool } from "./tools-runtime";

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

