/**
 * OS-window focus plumbing for the voice paste target: captures a handle
 * for the window focused when recording starts and re-activates it right
 * before the paste keystroke, so a mid-dictation focus switch cannot
 * misdirect the transcript (runtime dynamic target locking).
 *
 * Only tools the paste path already requires are used — `xdotool` on Linux
 * X11, `osascript` on macOS, PowerShell on Windows — every spawn goes
 * through the injected {@link RunCommand} seam, and every window id is
 * validated as digits-only ({@link numericWindowId}) before it is
 * interpolated into any command. Wayland is out of scope: the voice
 * service rejects it before any recording starts.
 * @module for-os.voice.window
 */
import type { RunCommand } from "./output";

/** Operating systems with a supported focus-capture/activation mechanism. */
export type WindowPlatform = "linux" | "darwin" | "win32";

/**
 * Opaque reference to the paste-target window captured at recording start:
 * the platform, the platform-specific numeric window id (validated by
 * {@link numericWindowId}) and, on Linux, the X11 window class when it was
 * captured up front (`auto` paste-key resolution prefers it).
 */
export type WindowHandle = {
  platform: WindowPlatform;
  /** Platform-specific numeric window id (digits-only string). */
  id: string;
  /** Linux X11 window class, when it was resolved at capture time. */
  className?: string;
};

/** Options for {@link captureWindow}. */
export type CaptureWindowOptions = {
  /** Also resolve the Linux X11 window class of the captured window. */
  includeClassName?: boolean;
};

/**
 * Marker the Windows focus guard writes when `SetForegroundWindow` fails;
 * detected in the PowerShell stdout to signal an activation failure
 * without throwing.
 */
export const activationFailureOutput = "WITH_AI_ACTIVATION_FAILED";

/** AppleScript printing the unix pid of the frontmost application process (macOS). */
const macFrontmostApplicationPid =
  'tell application "System Events" to get unix id of first application process whose frontmost is true';

/**
 * Static C# interop block declaring `GetForegroundWindow`/`SetForegroundWindow`;
 * compiled into every PowerShell invocation that needs foreground-window
 * access via `Add-Type`. The content is fixed, so no user data is ever
 * interpolated into it.
 */
const windowsInterop = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WithAiWindowTarget {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
'@`;

/**
 * Runs a PowerShell script on Windows as a base64-encoded
 * `-EncodedCommand` so quoting survives the spawn (same technique as
 * output.ts `winPs`).
 * @param {string} script PowerShell statements to execute
 * @param {RunCommand} run command runner (injected in tests)
 * @return {string} the script's stdout
 */
function runPowerShell(script: string, run: RunCommand): string {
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
 * Validates that a window identifier is a digits-only string before it is
 * interpolated into any command line — the guard that keeps window ids
 * from ever becoming a script-injection surface.
 * @param {string} value raw id captured from an OS tool
 * @param {string} source tool or subsystem the id came from, used in the error message
 * @return {string} the trimmed numeric id
 * @throws {Error} when the value is not a digits-only window identifier
 */
function numericWindowId(value: string, source: string): string {
  const id = value.trim();
  if (!/^\d+$/.test(id)) throw new Error(`${source} returned no numeric window identifier`);
  return id;
}

/**
 * Builds the Windows focus-guard statements appended to the paste script
 * in output.ts: when the locked window is not foreground anymore,
 * `SetForegroundWindow` re-activates it inside the same PowerShell
 * invocation, and a failure emits {@link activationFailureOutput} on
 * stdout so the caller can warn instead of throwing.
 * @param {string} id numeric window id of the locked target (validated by
 * {@link numericWindowId})
 * @return {string} the PowerShell statements to append to the paste script
 * @throws {Error} when `id` is not a digits-only window identifier
 */
export function windowsFocusGuardScript(id: string): string {
  const target = numericWindowId(id, "window");
  return [
    windowsInterop,
    `$withAiTarget = ${target}`,
    "$withAiForeground = [WithAiWindowTarget]::GetForegroundWindow().ToInt64()",
    "if ($withAiForeground -ne $withAiTarget) {",
    `  if (-not [WithAiWindowTarget]::SetForegroundWindow([IntPtr]::new($withAiTarget))) { Write-Output '${activationFailureOutput}' }`,
    "}",
  ].join("\n");
}

/**
 * Captures a {@link WindowHandle} for the currently focused window:
 * `xdotool getactivewindow` on Linux X11, the frontmost application's unix
 * pid via `osascript` on macOS, or PowerShell `GetForegroundWindow` on
 * Windows. Platforms without a capture mechanism resolve to `undefined`
 * so callers degrade gracefully to the unlocked paste path.
 * @param {NodeJS.Platform} platform platform to capture on
 * @param {RunCommand} run command runner (injected in tests)
 * @param {CaptureWindowOptions} [options] platform-specific capture extras
 * @return {WindowHandle | undefined} the captured handle, or `undefined`
 * on platforms without a capture mechanism
 * @throws {Error} when the OS tool fails or returns a non-numeric window
 * id
 */
export function captureWindow(
  platform: NodeJS.Platform,
  run: RunCommand,
  options: CaptureWindowOptions = {}
): WindowHandle | undefined {
  if (platform === "linux") {
    const id = numericWindowId(run("xdotool", ["getactivewindow"]), "xdotool getactivewindow");
    const handle: WindowHandle = { platform: "linux", id };
    if (options.includeClassName) {
      try {
        const className = run("xdotool", ["getwindowclassname", id]).trim();
        if (className) handle.className = className;
      } catch {
        // The class is an optional hint for auto paste-key resolution.
      }
    }
    return handle;
  }

  if (platform === "darwin") {
    const id = numericWindowId(run("osascript", ["-e", macFrontmostApplicationPid]), "osascript");
    return { platform: "darwin", id };
  }

  if (platform === "win32") {
    const stdout = runPowerShell(
      `${windowsInterop}\n[WithAiWindowTarget]::GetForegroundWindow().ToInt64()`,
      run
    );
    return { platform: "win32", id: numericWindowId(stdout, "GetForegroundWindow") };
  }

  return undefined;
}

/**
 * Decides whether the locked target window is still the foreground window,
 * by re-capturing the focused window for the handle's platform and
 * comparing ids. Any capture failure counts as "does not match".
 * @param {WindowHandle} handle the locked paste-target handle
 * @param {RunCommand} run command runner (injected in tests)
 * @return {boolean} true when the currently focused window has the
 * handle's id, false otherwise or on capture failure
 */
export function focusMatches(handle: WindowHandle, run: RunCommand): boolean {
  try {
    return captureWindow(handle.platform, run)?.id === handle.id;
  } catch {
    return false;
  }
}

/**
 * Resolves the X11 window class of the locked target: the class captured
 * at recording start when available, otherwise a fresh
 * `xdotool getwindowclassname` query. Non-Linux handles have no window
 * class and resolve to an empty string; a failing query also resolves to
 * an empty string so `auto` paste-key resolution can fall back.
 * @param {WindowHandle} handle the locked paste-target handle
 * @param {RunCommand} run command runner (injected in tests)
 * @return {string} the window class, or an empty string when it cannot be
 * resolved
 */
export function windowClassName(handle: WindowHandle, run: RunCommand): string {
  if (handle.className) return handle.className;
  if (handle.platform !== "linux") return "";
  try {
    return run("xdotool", ["getwindowclassname", numericWindowId(handle.id, "window")]).trim();
  } catch {
    return "";
  }
}

/**
 * Re-activates the locked target window before the paste keystroke:
 * `xdotool windowactivate --sync` on Linux X11, `osascript` frontmost
 * activation on macOS, or PowerShell `SetForegroundWindow` on Windows.
 * Never throws: every failure mode (vanished window, tool error, Windows
 * activation-failure marker) resolves to `false` so the caller can fall
 * back to the focused window with a warning.
 * @param {WindowHandle} handle the locked paste-target handle
 * @param {RunCommand} run command runner (injected in tests)
 * @return {boolean} true when the window was activated, false on failure
 */
export function activateWindow(handle: WindowHandle, run: RunCommand): boolean {
  try {
    if (handle.platform === "linux") {
      run("xdotool", ["windowactivate", "--sync", numericWindowId(handle.id, "window")]);
      return true;
    }
    if (handle.platform === "darwin") {
      const id = numericWindowId(handle.id, "window");
      run("osascript", [
        "-e",
        `tell application "System Events" to set frontmost of (first application process whose unix id is ${id}) to true`,
      ]);
      return true;
    }
    if (handle.platform === "win32") {
      const id = numericWindowId(handle.id, "window");
      const stdout = runPowerShell(
        [
          windowsInterop,
          `if (-not [WithAiWindowTarget]::SetForegroundWindow([IntPtr]::new(${id}))) { Write-Output '${activationFailureOutput}' }`,
        ].join("\n"),
        run
      );
      return !stdout.includes(activationFailureOutput);
    }
    return false;
  } catch {
    return false;
  }
}
