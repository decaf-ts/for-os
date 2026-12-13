/**
 * Global-hotkey plumbing for the voice service: maps {@link Shortcut} key
 * names onto `uiohook-napi` key codes and decides whether a native keyboard
 * event matches the configured combination.
 * @module for-os.voice.hotkey
 */
import type { Shortcut } from "./config";

/** Key-name to `uiohook-napi` key-code table (e.g. `UiohookKey`). */
export type KeyCodeMap = Record<string, number>;

/** Minimal shape of a `uiohook-napi` keyboard event. */
export type KeyboardEventLike = {
  keycode: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
};

/**
 * Resolves a {@link Shortcut} key name to its `uiohook-napi` key code.
 * Single letters are upper-cased, special keys map to their canonical
 * names (`Space`, `Enter`, ...), F-keys are upper-cased, and digits try
 * `Digit<n>`, the bare digit and `Num<n>` in that order.
 * @param {string} name normalized key name from {@link Shortcut}
 * @param {KeyCodeMap} keyCodes the `uiohook-napi` key-code table
 * @return {number} the key code of the first candidate present in the table
 * @throws {Error} when no candidate key code exists in the installed
 * `uiohook-napi` version
 */
export function resolveKey(name: string, keyCodes: KeyCodeMap): number {
  const key = name.length === 1 ? name.toUpperCase() : name.toLowerCase();
  const lookup: Record<string, string> = {
    space: "Space",
    enter: "Enter",
    tab: "Tab",
    escape: "Escape",
  };
  const field = lookup[key] ?? (/^f\d+$/i.test(key) ? key.toUpperCase() : key);
  const candidates = /^[0-9]$/.test(key) ? [`Digit${key}`, key, `Num${key}`] : [field];
  for (const candidate of candidates) {
    if (typeof keyCodes[candidate] === "number") return keyCodes[candidate];
  }
  throw new Error(`Key ${name} isn't available in your uiohook version`);
}

/**
 * Decides whether a native keyboard event matches the configured hotkey:
 * the key code must equal the resolved trigger code and every modifier
 * flag must equal the expected state exactly.
 * @param {KeyboardEventLike} event the `uiohook-napi` keydown event
 * @param {Shortcut} shortcut the parsed configured hotkey
 * @param {number} keycode trigger key code from {@link resolveKey}
 * @return {boolean} true when the event is the configured hotkey press
 */
export function matches(
  event: KeyboardEventLike,
  shortcut: Shortcut,
  keycode: number
): boolean {
  return (
    event.keycode === keycode &&
    event.ctrlKey === shortcut.modifiers.ctrl &&
    event.shiftKey === shortcut.modifiers.shift &&
    event.altKey === shortcut.modifiers.alt &&
    event.metaKey === shortcut.modifiers.meta
  );
}
