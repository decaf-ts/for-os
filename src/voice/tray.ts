/**
 * Recording lifecycle adapter over the shared for-os tray implementation:
 * exposes a minimal {@link VoiceTray} that the voice service drives through
 * {@link withTrayState}, hiding the native tray host and its failure modes.
 * Tray availability never blocks dictation — creation degrades to a no-op
 * tray when the optional native host is missing or fails.
 * @module for-os.voice.tray
 */
import { TrayIcon } from "../tray/TrayIcon";
import type { EngineContext, RecordingSession, VoiceEngine } from "./engine-types";
import { createRuntime, type EngineRuntime } from "./runtime";
import { TRAY_ICON_BASE64, TRAY_TOOLTIPS, type TrayState } from "./tray-assets";

export { TRAY_ICON_BASE64, TRAY_STATES, TRAY_TOOLTIPS, trayIconPng } from "./tray-assets";
export type { TrayState } from "./tray-assets";

/**
 * Minimal recording-indicator contract used by the voice service: a
 * {@link TrayState} setter, an `active` flag telling whether a real native
 * tray is behind it, and an idempotent `dispose`.
 */
export interface VoiceTray {
  /** Whether a real native tray exists; false for the no-op fallback tray. */
  readonly active: boolean;
  /** Switches the indicator icon and tooltip to the given state. */
  setState(state: TrayState): void;
  /** Releases the native tray resources; safe to call more than once. */
  dispose(): void;
}

/** Options for {@link createVoiceTray}: host runtime seam and diagnostics sink. */
export type CreateVoiceTrayOptions = {
  /** Host runtime seam, used for the process-exit cleanup hook; defaults to {@link createRuntime}. */
  runtime?: EngineRuntime;
  /** Diagnostics sink for degraded-tray notices; defaults to `console.debug`. */
  log?: (message: string) => void;
};

const NO_TRAY: VoiceTray = {
  active: false,
  setState: () => undefined,
  dispose: () => undefined,
};

/**
 * Creates the run-scoped recording indicator, degrading to a no-op tray when
 * the native host is unavailable. A created tray is also disposed through the
 * runtime's process-exit hook so a hard service exit cannot leak the native
 * resources. Tray availability never prevents recording; for-os owns the
 * native resources.
 * @param {CreateVoiceTrayOptions} [options] runtime seam and diagnostics sink
 * @return {Promise<VoiceTray>} a live tray, or the no-op fallback
 */
export async function createVoiceTray(options: CreateVoiceTrayOptions = {}): Promise<VoiceTray> {
  const log = options.log ?? console.debug;
  const runtime = options.runtime ?? createRuntime(process.platform);
  try {
    const native = TrayIcon.create({
      icon: { base64: TRAY_ICON_BASE64.idle },
      tooltip: TRAY_TOOLTIPS.idle,
      log,
    });
    const tray: VoiceTray = {
      get active() { return native.active; },
      setState(state) {
        native.setIcon({ base64: TRAY_ICON_BASE64[state] });
        native.setTooltip(TRAY_TOOLTIPS[state]);
      },
      dispose: () => native.close(),
    };
    runtime.onExit(() => tray.dispose());
    return tray;
  } catch (error) {
    log(`voice: system tray unavailable (${error instanceof Error ? error.message : String(error)}); continuing without the recording indicator.`);
    return NO_TRAY;
  }
}

/**
 * Wraps a voice engine so its recording lifecycle drives the tray: `start`
 * switches the indicator to `recording` once the session exists, and `stop`
 * returns it to `idle` before the underlying engine stops. Tray failures are
 * absorbed by {@link VoiceTray.setState}, so they can never break dictation.
 * @param {VoiceEngine} engine engine to decorate
 * @param {VoiceTray} tray indicator to drive (may be the no-op tray)
 * @return {VoiceEngine} engine delegating to `engine` and updating `tray`
 */
export function withTrayState(engine: VoiceEngine, tray: VoiceTray): VoiceEngine {
  return {
    id: engine.id,
    label: engine.label,
    summary: engine.summary,
    platforms: engine.platforms,
    probe: (context: EngineContext) => engine.probe(context),
    prepare: (context: EngineContext) => engine.prepare(context),
    start: async (context: EngineContext) => {
      const session = await engine.start(context);
      tray.setState("recording");
      return session;
    },
    stop: async (context: EngineContext, session: RecordingSession) => {
      tray.setState("idle");
      await engine.stop(context, session);
    },
    transcript: (context: EngineContext, session: RecordingSession) =>
      engine.transcript(context, session),
    cleanup: (context: EngineContext, session: RecordingSession) =>
      engine.cleanup(context, session),
    dispose: () => engine.dispose(),
  };
}
