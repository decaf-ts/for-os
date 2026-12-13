import { ValidationError } from "@decaf-ts/db-decorators";
import type { Config } from "../config";
import {
  ENGINE_IDS,
  type EngineAvailability,
  type EngineContext,
  type EngineId,
  type VoiceEngine,
} from "../engine-types";
import { createRuntime, type EngineRuntime } from "../runtime";
import { NativeEngine } from "./native";
import { RemoteEngine } from "./remote";
import { SuperwhisperEngine } from "./superwhisper";
import { VoxtypeEngine } from "./voxtype";

/**
 * Engine registry and factory layer of the voice command: maps engine ids
 * to factories, guards id validation, assembles the {@link EngineContext}
 * and produces the `voice engines` availability listing.
 *
 * Plug-in recipe for a future engine:
 * 1. add its id to the {@link ENGINE_IDS} tuple in
 *   {@link module:for-os.voice.engine-types};
 * 2. implement {@link VoiceEngine}, including probe() so the engine
 *   reports its availability (platform support, required binaries,
 *   daemons or apps);
 * 3. register a factory in the `engines` record below.
 * isEngineId() and createEngine() then cover validation, and
 * listEngines() / describeEngines() include the engine in the listing —
 * no changes to the service or CLI are required.
 * @module for-os.voice.engines
 */

/**
 * One registered engine paired with its current availability probe
 * result, as produced by {@link listEngines} and consumed by
 * {@link describeEngines}.
 */
export type EngineListing = {
  /** Fresh engine instance from the registry. */
  engine: VoiceEngine;
  /** Result of the engine's probe() against the shared context. */
  availability: EngineAvailability;
};

/** Factory for every registered engine id, keyed by {@link EngineId}. */
const engines: Record<EngineId, () => VoiceEngine> = {
  native: () => new NativeEngine(),
  remote: () => new RemoteEngine(),
  voxtype: () => new VoxtypeEngine(),
  superwhisper: () => new SuperwhisperEngine(),
};

/**
 * Type guard: whether `value` names a registered engine.
 * @param {string} value candidate engine id
 * @return {boolean} true when the id is registered
 */
export function isEngineId(value: string): value is EngineId {
  return (ENGINE_IDS as readonly string[]).includes(value);
}

/**
 * Instantiates the engine registered under `id`.
 * @param {EngineId} id engine id from the configuration or `--engine`
 * @return {VoiceEngine} a fresh engine instance
 * @throws {ValidationError} when the id is not registered, naming the
 * valid ids
 */
export function createEngine(id: EngineId): VoiceEngine {
  if (!isEngineId(id)) {
    throw new ValidationError(`Unknown voice engine "${id}". Use one of: ${ENGINE_IDS.join(", ")}.`);
  }
  return engines[id]();
}

/**
 * Assembles the engine context handed to every engine call: the resolved
 * configuration, a platform/env snapshot and the host seam (a fresh
 * default runtime unless one is injected).
 * @param {Config} config the resolved voice configuration
 * @param {NodeJS.Platform} [platform] defaults to `process.platform`
 * @param {NodeJS.ProcessEnv} [env] defaults to `process.env`
 * @param {EngineRuntime} [runtime] host seam override; tests inject fakes
 * @return {EngineContext} the shared engine context
 */
export function createEngineContext(
  config: Config,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  runtime?: EngineRuntime
): EngineContext {
  return {
    config,
    platform,
    env,
    runtime: runtime ?? createRuntime(platform, env),
  };
}

/**
 * Probes every registered engine in {@link ENGINE_IDS} order — the order
 * `voice engines` prints — and pairs each fresh instance with its
 * availability.
 * @param {EngineContext} context shared context (config, platform, env,
 * runtime)
 * @return {Promise<EngineListing[]>} one listing per registered engine
 */
export async function listEngines(context: EngineContext): Promise<EngineListing[]> {
  const listings: EngineListing[] = [];
  for (const id of ENGINE_IDS) {
    const engine = createEngine(id);
    const availability = await engine.probe(context);
    listings.push({ engine, availability });
  }
  return listings;
}

/**
 * Renders the human-readable `voice engines` report: id, availability,
 * label, summary and per-engine probe detail, followed by the selection
 * hint (`--engine <id>`, `VOICE_ENGINE` or the `engine` config key).
 * @param {EngineListing[]} listings listings produced by {@link listEngines}
 * @return {string} the multi-line listing text
 */
export function describeEngines(listings: EngineListing[]): string {
  const lines = ["Voice-to-text engines:"];
  for (const { engine, availability } of listings) {
    const status = availability.available ? "available" : "unavailable";
    lines.push("");
    lines.push(`  ${engine.id} (${status}) - ${engine.label}`);
    lines.push(`    ${engine.summary}`);
    lines.push(`    ${availability.detail}`);
  }
  lines.push("");
  lines.push("Select with --engine <id>, VOICE_ENGINE or the \"engine\" config key.");
  return lines.join("\n");
}
