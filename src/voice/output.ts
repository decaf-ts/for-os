/**
 * Output pipeline of the voice command: normalizes the raw transcript and
 * pastes it into whichever window has keyboard focus, using the OS
 * clipboard plus a synthetic paste keystroke (pbcopy/osascript on macOS,
 * xclip/xdotool on Linux X11, PowerShell Set-Clipboard/SendKeys on
 * Windows). The paste never presses Enter and never changes focus — the
 * only deliberate exception is a locked paste target
 * ({@link restoreTargetWindow}), which is re-activated when focus moved
 * during dictation.
 * @module for-os.voice.output
 */
import { spawnSync } from "node:child_process";
import type { Config, PasteKeys } from "./config";
import {
  activateWindow,
  activationFailureOutput,
  focusMatches,
  windowClassName,
  windowsFocusGuardScript,
  type WindowHandle,
} from "./window";

/**
 * Executable-command seam used by every paste step; tests inject a fake to
 * observe the spawned tools without touching the clipboard.
 */
export type RunCommand = (name: string, args: string[], input?: string) => string;

/**
 * Synchronous helper that runs an external command, feeding it optional
 * stdin and capturing stdout.
 * @param {string} name executable to spawn
 * @param {string[]} args arguments for the executable
 * @param {string} [input] optional stdin payload
 * @return {string} the command's stdout
 * @throws {Error} when the spawn fails or the command exits non-zero
 * (stderr text or exit code in the message)
 */
export const runCommand: RunCommand = (name, args, input) => {
  const result = spawnSync(name, args, {
    encoding: "utf8",
    input,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) throw new Error(`${name}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${name}: ${(result.stderr ?? "").trim() || `exit ${result.status}`}`);
  }
  return result.stdout ?? "";
};

/** Default settle time before the clipboard is cleared after a paste. */
export const defaultClipboardClearDelayMs = 3000;

/** Upper bound accepted for an injected clipboard-clear delay. */
const maxClipboardClearDelayMs = 60000;

/** Upper bound of the transcript preview echoed to stdout. */
export const transcriptPreviewMaxLength = 80;

/**
 * Truncates a transcript for stdout logging: the full transcript must not
 * be echoed to terminals that may be recorded, shared or scrolled back
 * (F4 transcript hygiene), but a short preview still lets the user spot
 * mis-transcriptions without switching windows.
 * @param {string} text normalized transcript text that was pasted
 * @param {number} [maxLength] preview bound, defaults to
 * {@link transcriptPreviewMaxLength}
 * @return {string} the text itself when short enough, otherwise a
 * truncated preview plus the total character count
 */
export function transcriptPreview(text: string, maxLength = transcriptPreviewMaxLength): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}… (${text.length} characters total)`;
}

/**
 * Validates the injectable clipboard-clear delay: `-1` disables clearing,
 * `0` clears immediately, anything else must be an integer within
 * 0..{@link maxClipboardClearDelayMs} so it can be interpolated into the
 * Windows PowerShell script safely.
 * @param {number} value configured delay in milliseconds
 * @return {number} the same delay once validated
 * @throws {Error} when the value is not an integer in the accepted range
 */
function validateClipboardClearDelayMs(value: number): number {
  if (!Number.isInteger(value) || value < -1 || value > maxClipboardClearDelayMs) {
    throw new Error(`clipboard clear delay must be an integer in -1..${maxClipboardClearDelayMs} (-1 disables)`);
  }
  return value;
}

/**
 * Overwrites the clipboard with an empty payload on macOS and Linux.
 * Windows clears inside its combined PowerShell script instead.
 * @param {NodeJS.Platform} platform platform to clear for
 * @param {RunCommand} run command runner (injected in tests)
 */
function clearClipboard(platform: "darwin" | "linux", run: RunCommand): void {
  if (platform === "darwin") run("pbcopy", [], "");
  else run("xclip", ["-selection", "clipboard"], "");
}

/**
 * Schedules the post-paste clipboard clear on macOS and Linux: after the
 * paste keystroke has had time to land, the clipboard is overwritten with
 * an empty payload so the transcript does not sit in the clipboard
 * indefinitely (F4 transcript hygiene). Best-effort: a failing clear never
 * breaks the paste flow, and the timer is unref'd so it never keeps the
 * process alive. The previous clipboard content is not restored because
 * the paste itself already overwrote it and non-text flavors (images)
 * cannot be restored through the text clipboard tools.
 * @param {"darwin" | "linux"} platform platform to schedule for
 * @param {number} delayMs validated delay (0 = next tick, -1 = disabled)
 * @param {RunCommand} run command runner (injected in tests)
 */
function scheduleClipboardClear(platform: "darwin" | "linux", delayMs: number, run: RunCommand): void {
  if (delayMs < 0) return;
  const timer = setTimeout(() => {
    try {
      clearClipboard(platform, run);
    } catch {
      // best-effort hygiene: a failing clear must not break the paste flow
    }
  }, delayMs);
  timer.unref?.();
}

/**
 * Matches C0/C1 control characters, DEL and the Unicode line/paragraph
 * separators; everything matched is replaced by a space so pasted
 * transcripts stay single-line.
 */
const controlCharacters = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(
    127
  )}-${String.fromCharCode(159)}${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`,
  "g"
);

/**
 * Collapses a raw transcript into the single-line form that is actually
 * pasted: control characters become spaces and whitespace runs collapse.
 * @param {string} text raw transcript text from the model
 * @return {string} the trimmed single-line transcript
 */
export function normalizeTranscript(text: string): string {
  return text.replace(controlCharacters, " ").replace(/\s+/gu, " ").trim();
}

/**
 * Window-class names of common Linux terminal emulators; `auto` paste keys
 * use Ctrl+Shift+V (paste-as-plain-text) for these and Ctrl+V for
 * everything else.
 */
const terminalClasses =
  /^(?:gnome-terminal(?:-server)?|org\.gnome\.Terminal|xfce4-terminal|xterm|uxterm|konsole|kitty|Alacritty|wezterm|org\.wezfurlong\.wezterm|tilix|terminator|mate-terminal|lxterminal|qterminal|urxvt|rxvt|st|foot|ghostty|com\.mitchellh\.ghostty|rio)$/i;

/**
 * Resolves the concrete Linux paste keystroke: an explicit
 * {@link PasteKeys} choice is used as-is; `auto` picks Ctrl+Shift+V for
 * known terminal emulators (their Ctrl+V bindings are often overridden)
 * and Ctrl+V otherwise.
 * @param {PasteKeys} configured the configured paste-keys value
 * @param {string} windowClass class name of the focused window
 * @return {string} the keystroke passed to `xdotool key`
 */
export function resolveLinuxPasteKeys(configured: PasteKeys, windowClass: string): string {
  if (configured !== "auto") return configured;
  return terminalClasses.test(windowClass.trim()) ? "ctrl+shift+v" : "ctrl+v";
}

/**
 * Runs a PowerShell script on Windows as a base64-encoded command so
 * quoting survives the spawn.
 * @param {string} script PowerShell statements to execute
 * @param {RunCommand} run command runner (injected in tests)
 */
function winPs(script: string, run: RunCommand): string {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return run("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encoded,
  ]);
}

/**
 * Restores focus to the locked paste-target window right before the paste
 * keystroke: a no-op when no handle was captured (capture failed or
 * `--no-target-lock`) or when the target is already foreground, otherwise
 * {@link activateWindow} re-focuses it; on activation failure (window
 * closed or unreachable) the paste degrades to the currently focused
 * window with a warning instead of throwing.
 * @param {WindowHandle | undefined} targetWindow handle captured at
 * recording start, present only when target locking is on
 * @param {RunCommand} run command runner (injected in tests)
 */
function restoreTargetWindow(targetWindow: WindowHandle | undefined, run: RunCommand): void {
  if (!targetWindow) return;
  if (focusMatches(targetWindow, run)) return;
  if (!activateWindow(targetWindow, run)) {
    console.warn(
      "Locked paste target is no longer available; pasting into the focused window."
    );
  }
}

/**
 * Best-effort class name of the currently active Linux window: the
 * fallback for `auto` paste-key resolution when the locked target carries
 * no captured class. Returns an empty string when `xdotool` fails so the
 * resolution falls back to Ctrl+V.
 * @param {RunCommand} run command runner (injected in tests)
 * @return {string} the active window class, or an empty string
 */
function activeLinuxWindowClass(run: RunCommand): string {
  try {
    return run("xdotool", ["getactivewindow", "getwindowclassname"]).trim();
  } catch {
    return "";
  }
}

/** Resolves after the given number of milliseconds. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Largest paste delay accepted when it is embedded in a platform command. */
const maxPasteDelayMs = 10000;

/**
 * Enforces the paste-delay invariant at the point where the value is
 * interpolated into the Windows PowerShell script. `parseConfig` validates
 * the same 0..10000 integer range upstream, but the string-building code
 * must not depend on that ordering to stay safe.
 * @param {number} value configured paste delay in milliseconds
 * @return {number} the same delay once validated
 * @throws {Error} when the value is not an integer in the 0..10000 range
 */
function safePasteDelayMs(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > maxPasteDelayMs) {
    throw new Error(`--paste-delay-ms must be 0..${maxPasteDelayMs}`);
  }
  return value;
}

/**
 * Pastes a transcript into the focused window: copies the normalized text
 * to the platform clipboard, waits {@link Config.pasteDelayMs} and triggers
 * the synthetic paste keystroke. Platform behaviour:
 *
 * - macOS: `pbcopy` + `osascript` Cmd+V keystroke
 * - Linux (X11 only): `xclip` + `xdotool` keystroke; the keystroke comes
 *   from {@link resolveLinuxPasteKeys}; Wayland sessions are rejected
 * - Windows: PowerShell `Set-Clipboard` + `SendKeys` Ctrl+V (only `auto`
 *   and `ctrl+v` paste keys are supported)
 *
 * After the paste lands, the clipboard is cleared so the transcript does
 * not remain in the clipboard indefinitely (F4 transcript hygiene): after
 * {@link defaultClipboardClearDelayMs} (configurable through the
 * `clipboardClearDelayMs` option, `-1` disables) on macOS/Linux, or inside
 * the same PowerShell script on Windows.
 *
 * When the `targetWindow` option carries a handle captured at recording
 * start (target locking on), focus is restored to the locked window before
 * the keystroke: {@link restoreTargetWindow} re-activates it when focus
 * moved — on Linux, `auto` paste keys are then resolved from the locked
 * window's class (captured or freshly queried via
 * {@link windowClassName}), falling back to the active window's class —
 * and a vanished target degrades to the focused window with a warning. On
 * Windows the re-activation is embedded in the paste script itself via
 * {@link windowsFocusGuardScript} and detected through
 * {@link activationFailureOutput}.
 *
 * @param {string} original raw transcript text; an empty result pastes
 * nothing and resolves with an empty string
 * @param {Pick<Config, "pasteKeys" | "pasteDelayMs">} config paste
 * configuration slice
 * @param {object} [options] injectable platform, environment and command
 * runner for tests, the clipboard-clear delay, and the locked paste-target
 * window (`targetWindow`) captured when recording started
 * @return {Promise<string>} the normalized text that was pasted (empty when
 * there was nothing to paste)
 * @throws {Error} on Wayland, an unsupported platform, an unsupported
 * Windows paste-keys value, a paste delay outside the validated 0..10000
 * integer range, an invalid clipboard-clear delay, or a failing
 * clipboard/keystroke command
 */
export async function pasteTranscript(
  original: string,
  config: Pick<Config, "pasteKeys" | "pasteDelayMs">,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    run?: RunCommand;
    clipboardClearDelayMs?: number;
    targetWindow?: WindowHandle;
  } = {}
): Promise<string> {
  const text = normalizeTranscript(original);
  if (!text) return "";
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? runCommand;
  const clipboardClearDelayMs = validateClipboardClearDelayMs(
    options.clipboardClearDelayMs ?? defaultClipboardClearDelayMs
  );

  if (platform === "darwin") {
    run("pbcopy", [], text);
    if (config.pasteDelayMs) await sleep(config.pasteDelayMs);
    restoreTargetWindow(options.targetWindow, run);
    run("osascript", [
      "-e",
      'tell application "System Events" to keystroke "v" using command down',
    ]);
    scheduleClipboardClear("darwin", clipboardClearDelayMs, run);
    return text;
  }

  if (platform === "linux") {
    if (env.XDG_SESSION_TYPE === "wayland") {
      throw new Error("Global hotkey support on Wayland is not provided; use an X11 session.");
    }
    let windowClass = "";
    if (config.pasteKeys === "auto") {
      windowClass = options.targetWindow
        ? windowClassName(options.targetWindow, run) || activeLinuxWindowClass(run)
        : run("xdotool", ["getactivewindow", "getwindowclassname"]).trim();
    }
    const pasteKeys = resolveLinuxPasteKeys(config.pasteKeys, windowClass);
    run("xclip", ["-selection", "clipboard"], text);
    if (config.pasteDelayMs) await sleep(config.pasteDelayMs);
    restoreTargetWindow(options.targetWindow, run);
    run("xdotool", ["key", "--clearmodifiers", "--delay", "20", pasteKeys]);
    scheduleClipboardClear("linux", clipboardClearDelayMs, run);
    return text;
  }

  if (platform === "win32") {
    if (config.pasteKeys !== "auto" && config.pasteKeys !== "ctrl+v") {
      throw new Error("Windows active mode supports only auto or ctrl+v for --paste-keys");
    }
    const base64Text = Buffer.from(text, "utf8").toString("base64");
    const pasteDelayMs = safePasteDelayMs(config.pasteDelayMs);
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64Text}')))`,
      `Start-Sleep -Milliseconds ${pasteDelayMs}`,
    ];
    if (options.targetWindow) {
      try {
        script.push(windowsFocusGuardScript(options.targetWindow.id));
      } catch {
        // A malformed window id skips the focus guard; the paste still lands.
      }
    }
    script.push("Add-Type -AssemblyName System.Windows.Forms");
    script.push("[System.Windows.Forms.SendKeys]::SendWait('^v')");
    if (clipboardClearDelayMs >= 0) {
      if (clipboardClearDelayMs > 0) {
        script.push(`Start-Sleep -Milliseconds ${clipboardClearDelayMs}`);
      }
      script.push("Set-Clipboard -Value ''");
    }
    const stdout = winPs(script.join("; "), run);
    if (stdout.includes(activationFailureOutput)) {
      console.warn(
        "Locked paste target is no longer available; pasting into the focused window."
      );
    }
    return text;
  }

  throw new Error(`Unsupported platform: ${platform}`);
}

/**
 * Early platform gate for voice output: global-hotkey capture through
 * `uiohook-napi` does not work across Wayland applications, so Linux
 * Wayland sessions are rejected before any recording starts.
 * @param {Pick<Config, "output">} _config output slice (reserved; only
 * `active` is supported)
 * @param {NodeJS.Platform} [platform] defaults to `process.platform`
 * @param {NodeJS.ProcessEnv} [env] defaults to `process.env`
 * @throws {Error} when running on a Linux Wayland session
 */
export function validateOutput(
  _config: Pick<Config, "output">,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (platform === "linux" && env.XDG_SESSION_TYPE === "wayland") {
    throw new Error(
      "Global shortcuts via uiohook-napi are not available across Wayland apps. Use X11 for this release."
    );
  }
}
