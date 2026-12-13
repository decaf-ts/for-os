/**
 * Voice-specific state names, icons and tooltips layered over the shared
 * for-os tray assets: maps the recording lifecycle (`idle`/`recording`) onto
 * the package's embedded 16x16 PNG icons and the dictation tooltips.
 * @module for-os.voice.tray-assets
 */
import { TRAY_ICON_BASE64 as OS_TRAY_ICONS } from "../tray/assets";

/**
 * The recording-lifecycle states the tray can display.
 * - `idle`: no recording in progress (initial and post-run state).
 * - `recording`: a dictation session is capturing audio.
 */
export type TrayState = "idle" | "recording";

/** Every {@link TrayState}, in display order. */
export const TRAY_STATES: readonly TrayState[] = ["idle", "recording"];

/**
 * Embedded tray icon per {@link TrayState}, as a base64-encoded 16×16 PNG.
 * The shared package resolves these bytes for the native host.
 */
export const TRAY_ICON_BASE64: Record<TrayState, string> = {
  idle: OS_TRAY_ICONS.idle,
  recording: OS_TRAY_ICONS.active,
};

/** Human-readable tray tooltip per {@link TrayState}. */
export const TRAY_TOOLTIPS: Record<TrayState, string> = {
  idle: "with-ai voice: idle",
  recording: "with-ai voice: recording",
};

/**
 * Decodes the embedded icon for `state` back into PNG bytes.
 * @param {TrayState} state the indicator state to materialize
 * @return {Buffer} the raw 16×16 PNG bytes for that state
 */
export function trayIconPng(state: TrayState): Buffer {
  return Buffer.from(TRAY_ICON_BASE64[state], "base64");
}
