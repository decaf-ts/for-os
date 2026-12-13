import type { Config } from "./config";
import type { EngineRuntime } from "./runtime";

/**
 * Engine abstraction of the voice command: the contract every
 * voice-to-text engine implements (`native`, `remote`, `voxtype`,
 * `superwhisper`) plus the shared context, session and transcript types. The hotkey loop,
 * recording timer, paste pipeline and shutdown stay in
 * {@link module:for-os.voice.service}; an engine only owns capture
 * and transcript retrieval.
 *
 * Plug-in recipe for a future engine:
 * 1. add its id to the {@link ENGINE_IDS} tuple — this extends
 *   {@link EngineId} and makes the engine visible to config validation,
 *   `--engine` parsing and the `voice engines` listing;
 * 2. implement {@link VoiceEngine}, including probe() so the engine
 *   reports its availability (platform support, required binaries,
 *   daemons or apps);
 * 3. register a factory in the `engines` record of
 *   {@link module:for-os.voice.engines} — createEngine() and
 *   isEngineId() then cover validation, and listEngines() /
 *   describeEngines() pick the engine up automatically; the service and
 *   CLI need no further changes.
 * @module for-os.voice.engine-types
 */

/**
 * Registry tuple of every engine id, in the order `voice engines` lists
 * them. Step 1 of the plug-in recipe (see the
 * {@link module:for-os.voice.engine-types} module block); config
 * validation in {@link module:for-os.voice.config} and the engine
 * factories in {@link module:for-os.voice.engines} key off it.
 * @type {ReadonlyArray<EngineId>}
 */
export const ENGINE_IDS = ["native", "remote", "voxtype", "superwhisper"] as const;

/**
 * A registered voice-to-text engine id, derived from {@link ENGINE_IDS}.
 */
export type EngineId = (typeof ENGINE_IDS)[number];

/**
 * Result of an engine availability probe: whether the engine can record
 * on this host right now, plus a human-readable explanation (what is
 * missing, or what was verified).
 */
export type EngineAvailability = {
  /** Whether the engine is usable on this platform/host. */
  available: boolean;
  /** Diagnostic for the board and `voice engines`: what is missing or was verified. */
  detail: string;
};

/**
 * Everything an engine call may need: the resolved voice configuration,
 * a platform/environment snapshot and the {@link EngineRuntime} host
 * seam. Assembled by createEngineContext() in
 * {@link module:for-os.voice.engines}.
 */
export type EngineContext = {
  /** Resolved and validated voice configuration. */
  config: Config;
  /** Platform the service runs on (injectable for tests). */
  platform: NodeJS.Platform;
  /** Environment the service runs with (injectable for tests). */
  env: NodeJS.ProcessEnv;
  /** Host seam for spawning processes and file/time IO. */
  runtime: EngineRuntime;
};

/**
 * Per-recording state created by start() and consumed by stop(),
 * transcript() and cleanup(). Engine implementations extend it with their
 * own fields (temp file paths, child processes, baselines).
 */
export type RecordingSession = {
  /** Epoch milliseconds of the recording start, taken from runtime.now(). */
  startedAt: number;
};

/**
 * Transcript produced by an engine after a recording. `text` is the raw
 * transcript to paste (may be empty); `skipReason` marks a recording the
 * engine deliberately did not transcribe.
 */
export type Transcript = {
  /** Transcript text, possibly empty when nothing was recognized. */
  text: string;
  /** Set when the recording was not transcribed at all (e.g. too short). */
  skipReason?: "too-short";
};

/**
 * Common engine contract: the hotkey loop, timer, paste and shutdown stay
 * in the service; each engine only owns capture and transcript retrieval.
 * The lifecycle of one dictation is probe() → prepare() → start() →
 * stop() → transcript() → cleanup(), with dispose() releasing engine-wide
 * resources at service shutdown.
 */
export interface VoiceEngine {
  /** Registered engine id (a member of {@link ENGINE_IDS}). */
  readonly id: EngineId;
  /** Human-readable engine name used in service output and listings. */
  readonly label: string;
  /** One-line description shown by `voice engines`. */
  readonly summary: string;
  /** Platforms the engine supports; probed first by `voice engines`. */
  readonly platforms: ReadonlyArray<NodeJS.Platform>;
  /**
   * Checks whether the engine can record on the context's platform and
   * host, without side effects: platform support, required binaries on
   * PATH, reachable daemons or running apps. Called by the
   * `voice engines` listing and by the service before prepare().
   * @param {EngineContext} context shared engine context
   * @return {Promise<EngineAvailability>} availability plus a diagnostic detail
   */
  probe(context: EngineContext): Promise<EngineAvailability>;
  /**
   * One-time setup before the first recording: validate the capture
   * configuration, verify required tools and load or download models.
   * May be slow on first run (e.g. a model download); runs once per
   * service start.
   * @param {EngineContext} context shared engine context
   * @return {Promise<void>} resolves once the engine is ready to record
   */
  prepare(context: EngineContext): Promise<void>;
  /**
   * Starts capturing a new recording.
   * @param {EngineContext} context shared engine context
   * @return {Promise<RecordingSession>} session handle for stop(),
   * transcript() and cleanup()
   */
  start(context: EngineContext): Promise<RecordingSession>;
  /**
   * Ends the recording and waits until transcription has finished (engine
   * specific: capture flush, daemon wait, app round-trip). May throw when
   * transcription fails or times out.
   * @param {EngineContext} context shared engine context
   * @param {RecordingSession} session session returned by start()
   * @return {Promise<void>} resolves once the transcript is retrievable
   */
  stop(context: EngineContext, session: RecordingSession): Promise<void>;
  /**
   * Retrieves the transcript of the finished recording. Engines that
   * cannot know completion synchronously poll their source until their
   * deadline; a recording that was never transcribed yields
   * `{ text: "", skipReason: "too-short" }`.
   * @param {EngineContext} context shared engine context
   * @param {RecordingSession} session session returned by start()
   * @return {Promise<Transcript>} the transcript to paste
   */
  transcript(context: EngineContext, session: RecordingSession): Promise<Transcript>;
  /**
   * Removes session artifacts (temporary directories and files) after the
   * transcript was delivered or failed.
   * @param {EngineContext} context shared engine context
   * @param {RecordingSession} session session returned by start()
   * @return {Promise<void>} resolves once the artifacts are removed
   */
  cleanup(context: EngineContext, session: RecordingSession): Promise<void>;
  /**
   * Releases engine-wide resources (models, connections) when the voice
   * service shuts down; safe to call exactly once per engine instance.
   * @return {Promise<void>} resolves once the resources are released
   */
  dispose(): Promise<void>;
}
