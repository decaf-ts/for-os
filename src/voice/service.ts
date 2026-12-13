/**
 * The voice dictation service: a global-hotkey loop that drives a pluggable
 * voice-to-text engine and pastes the transcript into the paste-target
 * window — locked to the window focused when recording starts (see
 * {@link captureWindow}) whenever target locking is on, else the window
 * focused at paste time. `toggle` mode starts/stops recording on each
 * hotkey press, `hold` mode records while the key is down; recordings are
 * capped at {@link Config.maxSeconds}. Optional dependencies are loaded on
 * demand by {@link loadOptionalModule}.
 * @module for-os.voice.service
 */
import { InternalError } from "@decaf-ts/db-decorators";
import type { Config } from "./config";
import { parseHotkey } from "./config";
import type { EngineContext, RecordingSession, VoiceEngine } from "./engine-types";
import { createEngine, createEngineContext } from "./engines";
import { matches, resolveKey, type KeyboardEventLike } from "./hotkey";
import {
  pasteTranscript,
  runCommand,
  transcriptPreview,
  validateOutput,
  type RunCommand,
} from "./output";
import { loadOptionalModule } from "./optional";
import { createRuntime, type EngineRuntime } from "./runtime";
import {
  createToolRoutingStage,
  type ToolRoutingDependencies,
  type ToolRoutingStage,
} from "./tools-routing";
import { prepareVoiceTools, type VoiceToolPreparation } from "./tools-runtime";
import { captureWindow, type WindowHandle } from "./window";

export { inputArgs } from "./engines/native";

/** Minimal contract of the `uiohook-napi` global keyboard hook. */
type UiohookModule = {
  uIOhook: {
    on(event: "keydown" | "keyup", listener: (event: KeyboardEventLike) => void): void;
    start(): void;
    stop(): void;
  };
  UiohookKey: Record<string, number>;
};

/**
 * Optional test seams for {@link runVoiceService}; every field is optional
 * and replaces one production dependency:
 * - `engine` supplies a pre-built {@link VoiceEngine} instead of looking
 *   one up with {@link createEngine};
 * - `runtime` supplies the {@link EngineRuntime} host seam instead of the
 *   default {@link createRuntime};
 * - `loadUiohook` supplies the global keyboard hook module (the
 *   `{ uIOhook, UiohookKey }` shape of `uiohook-napi`) instead of loading
 *   it through {@link loadOptionalModule};
 * - `run` supplies the external-command runner used for paste-target
 *   window capture/activation ({@link captureWindow}) instead of
 *   {@link runCommand};
 * - `tools` supplies the already validated tool preparation so the service
 *   does not reload the manifest, and `routing`/`routingOptions` replace the
 *   lazy Needle routing stage for tests.
 */
export type VoiceServiceDependencies = {
  engine?: VoiceEngine;
  runtime?: EngineRuntime;
  loadUiohook?: () => Promise<UiohookModule>;
  run?: RunCommand;
  tools?: VoiceToolPreparation;
  routing?: ToolRoutingStage;
  routingOptions?: ToolRoutingDependencies;
};

/**
 * Runs the voice dictation service until Ctrl+C (SIGINT) or SIGTERM:
 * validates the output platform, probes and prepares the configured engine,
 * resolves the hotkey, loads the optional `uiohook-napi` hook, then listens
 * for the configured global hotkey.
 *
 * Hotkey semantics come from {@link Config.mode}: `toggle` flips between
 * recording and transcribing on each press, `hold` records between keydown
 * and keyup. A running recording is force-stopped at
 * {@link Config.maxSeconds}. Every shortcut-triggered operation is
 * serialized through one promise chain; recordings, transcription and
 * paste failures are logged, never thrown into the listener. On shutdown
 * any active recording is finalized, engine resources are released and the
 * engine is disposed.
 * @param {Config} config the resolved voice configuration
 * @param {NodeJS.Platform} [platform] defaults to `process.platform`
 * @param {NodeJS.ProcessEnv} [env] defaults to `process.env`
 * @param {VoiceServiceDependencies} [dependencies] test seams for the
 * engine, runtime, global hook and window-capture command runner
 * @return {Promise<void>} resolves once the service has shut down
 * @throws {InternalError} when the selected engine is unavailable, the
 * optional keyboard hook is missing, the hotkey cannot be resolved, or the
 * hook fails to start
 */
export async function runVoiceService(
  config: Config,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  dependencies: VoiceServiceDependencies = {}
): Promise<void> {
  validateOutput(config, platform, env);
  const shortcut = parseHotkey(config.hotkey);
  const run = dependencies.run ?? runCommand;
  const runtime = dependencies.runtime ?? createRuntime(platform, env);
  const context: EngineContext = createEngineContext(config, platform, env, runtime);
  const engine = dependencies.engine ?? createEngine(config.engine);
  const availability = await engine.probe(context);
  if (!availability.available) {
    throw new InternalError(
      `Voice engine "${engine.id}" is unavailable: ${availability.detail}`
    );
  }

  await engine.prepare(context);

  let toolPreparation: VoiceToolPreparation | undefined;
  let routing: ToolRoutingStage | undefined;
  try {
    toolPreparation = config.toolsConfig
      ? dependencies.tools ?? (await prepareVoiceTools(config))
      : undefined;
    if (toolPreparation && !dependencies.tools) {
      for (const diagnostic of toolPreparation.diagnostics) {
        console.error(`voice tools: ${diagnostic.message}`);
      }
    }
    routing =
      dependencies.routing ??
      (toolPreparation && toolPreparation.tools.length > 0
        ? createToolRoutingStage(toolPreparation.tools, dependencies.routingOptions)
        : undefined);
    if (toolPreparation && toolPreparation.tools.length === 0 && !dependencies.routing) {
      console.warn(
        "Voice tool routing is configured, but no tool passed manifest/module validation; dictating without tool routing."
      );
    }
  } catch (error) {
    await engine.dispose().catch(() => undefined);
    throw error;
  }

  let uiohook: UiohookModule;
  try {
    uiohook = dependencies.loadUiohook
      ? await dependencies.loadUiohook()
      : await loadOptionalModule<UiohookModule>("uiohook-napi");
  } catch (error) {
    await routing?.close().catch(() => undefined);
    await engine.dispose().catch(() => undefined);
    throw error;
  }
  const triggerCode = resolveKey(shortcut.key, uiohook.UiohookKey);

  let active: RecordingSession | undefined;
  let targetWindow: WindowHandle | undefined;
  let busy = false;
  let shuttingDown = false;
  let keyIsDown = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let operation: Promise<void> = Promise.resolve();
  let finish!: () => void;
  const finished = new Promise<void>((resolvePromise) => {
    finish = resolvePromise;
  });

  const clearTimer = () => {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
  };

  /** Queues one shortcut task on the serialized operation chain. */
  function enqueue(task: () => Promise<void>): void {
    operation = operation.then(task).catch((error) => console.error("Shortcut error:", error));
  }

  /**
   * Stops the active recording and transcribes/pastes its audio. The paste
   * target is the window locked at recording start
   * (`targetWindow`, captured by {@link start}); with the lock absent or
   * degraded, {@link pasteTranscript} falls back to the focused window.
   */
  async function stop(): Promise<void> {
    if (!active || busy) return;
    const session = active;
    const lockedWindow = targetWindow;
    active = undefined;
    targetWindow = undefined;
    busy = true;
    clearTimer();
    console.log(
      engine.id === "native"
        ? "Transcribing locally..."
        : engine.id === "remote"
          ? "Transcribing via the remote endpoint..."
          : `Transcribing with ${engine.label}...`
    );
    try {
      await engine.stop(context, session);
      const transcript = await engine.transcript(context, session);
      if (transcript.skipReason === "too-short") {
        console.log("Audio too short; nothing pasted.");
        return;
      }
      let pasteText = transcript.text;
      if (routing) {
        try {
          const outcome = await routing.route(transcript.text);
          pasteText = outcome.text;
          for (const warning of outcome.warnings) console.warn(warning);
          for (const message of outcome.errors) console.error(message);
          if (outcome.decision === "error" && outcome.errors.length > 0) {
            console.warn("Voice tool routing failed; the verbatim transcript was pasted.");
          }
          if (outcome.executed.length > 0) {
            console.log(`Voice tool(s) executed: ${outcome.executed.join(", ")}.`);
          }
        } catch (error) {
          pasteText = transcript.text;
          console.error(
            "Voice tool routing failed; pasting the verbatim transcript instead:",
            error
          );
        }
      }
      const text = await pasteTranscript(pasteText, config, {
        targetWindow: lockedWindow,
      });
      if (text) {
        console.log(
          `Pasted to the focused window (not submitted): ${transcriptPreview(text)}`
        );
      } else {
        console.log("No speech detected.");
      }
    } catch (error) {
      console.error("Recording, transcription, or paste failed:", error);
    } finally {
      await engine
        .cleanup(context, session)
        .catch((error) => console.error("Recording cleanup failed:", error));
      busy = false;
    }
  }

  /**
   * Starts a new recording unless one is already active or busy. With
   * target locking on, the currently focused window is captured via
   * {@link captureWindow} before recording begins — the window the user is
   * talking to — and carried in `targetWindow` until {@link stop} pastes
   * into it; a capture failure warns and leaves the paste unlocked.
   */
  async function start(): Promise<void> {
    if (active || busy || shuttingDown) return;
    busy = true;
    try {
      if (config.targetLock) {
        try {
          targetWindow = captureWindow(platform, run, {
            includeClassName: config.pasteKeys === "auto",
          });
        } catch (error) {
          targetWindow = undefined;
          console.warn(
            "Could not lock the paste target window; pasting into the focused window:",
            error instanceof Error ? error.message : error
          );
        }
      }
      active = await engine.start(context);
      console.log("Recording...");
      timeout = setTimeout(() => enqueue(stop), config.maxSeconds * 1000);
    } catch (error) {
      console.error("Could not start recording:", error);
    } finally {
      busy = false;
    }
  }

  const onKeydown = (event: KeyboardEventLike) => {
    if (shuttingDown || busy || !matches(event, shortcut, triggerCode) || keyIsDown) return;
    keyIsDown = true;
    if (config.mode === "toggle") enqueue(active ? stop : start);
    else enqueue(start);
  };

  const onKeyup = (event: KeyboardEventLike) => {
    if (event.keycode !== triggerCode) return;
    keyIsDown = false;
    if (!shuttingDown && config.mode === "hold") enqueue(stop);
  };

  uiohook.uIOhook.on("keydown", onKeydown);
  uiohook.uIOhook.on("keyup", onKeyup);
  try {
    uiohook.uIOhook.start();
  } catch (error) {
    await routing?.close().catch((closeError) => {
      console.error("Voice tool routing shutdown failed:", closeError);
    });
    await engine.dispose();
    throw new InternalError(error as Error);
  }

  console.log(`Ready: ${config.hotkey} (${config.mode}) via ${engine.label} -> focused window`);
  console.log("Shortcuts may also reach the focused app. Review inserted text before pressing Enter.");
  console.log("Press Ctrl+C in the service terminal to quit.");

  /** Idempotent shutdown: unhooks the listener, drains the queue, finalizes any recording, disposes the engine. */
  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    uiohook.uIOhook.stop();
    clearTimer();
    await operation;
    if (active) {
      const session = active;
      active = undefined;
      targetWindow = undefined;
      try {
        await engine.stop(context, session);
      } catch (error) {
        console.error("Recording stop failed:", error);
      }
      await engine
        .cleanup(context, session)
        .catch((error) => console.error("Recording cleanup failed:", error));
    }
    await routing?.close().catch((error) => {
      console.error("Voice tool routing shutdown failed:", error);
    });
    await engine.dispose();
    finish();
  }

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });

  await finished;
}
