/**
 * Platform unit rendering and status parsing for the managed voice service.
 * Pure string functions only: they never touch the filesystem or spawn a
 * process, so the launchd plist / systemd unit shape and the `status`
 * parsers are unit-testable on any host.
 * @module for-os.voice.service-unit
 */
import type { ServicePaths } from "./service-paths";

/** Inputs shared by both unit renderers. */
export type ServiceUnitOptions = {
  /** Resolved per-user layout (log file, working directory). */
  paths: ServicePaths;
  /** Executable followed by its arguments, already resolved to absolute paths. */
  execStart: ReadonlyArray<string>;
  /** Working directory the service starts in; defaults to the user home. */
  workingDirectory: string;
};

/** Parsed subset of `systemctl --user show` output used by `status`. */
export type SystemdStatus = {
  /** `ActiveState` value, e.g. `active` / `inactive` / `failed`. */
  activeState?: string;
  /** `SubState` value, e.g. `running` / `dead`. */
  subState?: string;
  /** `MainPID` value; 0 means no live main process. */
  mainPid?: number;
  /** `ExecMainStatus` of the most recent run, when systemd reports one. */
  execMainStatus?: number;
};

/** Parsed subset of `launchctl list <label>` output used by `status`. */
export type LaunchdStatus = {
  /** Running PID, when launchd reports one. */
  pid?: number;
  /** Exit status of the most recent run, when launchd reports one. */
  lastExitStatus?: number;
};

/**
 * Quotes one ExecStart argument for systemd's command-line parser. Always
 * wraps in double quotes and escapes backslashes, double quotes, `%`
 * (specifier prefix) and `$` (environment substitution prefix) so arbitrary
 * absolute paths cannot change how the unit is parsed.
 * @param {string} value raw argv element
 * @return {string} the safely quoted argument
 */
export function systemdQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    .replace(/\$/g, "$$$$");
  return `"${escaped}"`;
}

/**
 * Renders a `systemd --user` unit that runs the voice service with
 * `Restart=on-failure` (crash restart with backoff) and `SIGTERM` as the
 * stop signal so the existing graceful shutdown path runs. Standard output
 * is discarded because the managed process owns its rotating log file; this
 * avoids two writers appending to the same rotating name.
 * @param {ServiceUnitOptions} options resolved paths, argv and working dir
 * @return {string} the complete unit file content
 */
export function renderSystemdUnit(options: ServiceUnitOptions): string {
  const execStart = options.execStart.map(systemdQuote).join(" ");
  return [
    "[Unit]",
    "Description=for-os voice dictation service",
    "Documentation=https://github.com/decaf-ts/for-os",
    "After=graphical-session.target",
    "PartOf=graphical-session.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    `WorkingDirectory=${systemdQuote(options.workingDirectory)}`,
    "Restart=on-failure",
    "RestartSec=5",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=20",
    "Environment=FOR_OS_SERVICE=1",
    "StandardOutput=null",
    "StandardError=null",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** Escapes text for inclusion in an XML text node or attribute value. */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Renders a launchd LaunchAgent plist: `RunAtLoad` starts it at login,
 * `KeepAlive` restarts it after a crash and `ThrottleInterval` provides the
 * backoff. `ProgramArguments` is a real argv array, so no shell quoting is
 * involved. Standard output is not redirected because the managed process
 * owns its rotating log file.
 * @param {ServiceUnitOptions} options resolved paths, argv and working dir
 * @return {string} the complete plist content
 */
export function renderLaunchdPlist(options: ServiceUnitOptions): string {
  const argumentsXml = options.execStart
    .map((argument) => `    <string>${escapeXml(argument)}</string>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(options.paths.unitLabel)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argumentsXml,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(options.workingDirectory)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>5</integer>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>FOR_OS_SERVICE</key>",
    "    <string>1</string>",
    "  </dict>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/**
 * Parses the `Key=Value` lines emitted by `systemctl --user show <unit>` into
 * the {@link SystemdStatus} subset used by the status report. Unknown keys
 * and malformed numeric values are ignored rather than failing the report.
 * @param {string} output raw `systemctl show` output
 * @return {SystemdStatus} parsed status fields
 */
export function parseSystemctlShow(output: string): SystemdStatus {
  const values: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const match = /^([A-Za-z][A-Za-z0-9]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    values[match[1]] = match[2];
  }
  const status: SystemdStatus = {};
  if (values.ActiveState !== undefined) status.activeState = values.ActiveState;
  if (values.SubState !== undefined) status.subState = values.SubState;
  const mainPid = Number(values.MainPID);
  if (values.MainPID !== undefined && Number.isInteger(mainPid)) status.mainPid = mainPid;
  const execMainStatus = Number(values.ExecMainStatus);
  if (values.ExecMainStatus !== undefined && Number.isInteger(execMainStatus)) {
    status.execMainStatus = execMainStatus;
  }
  return status;
}

/**
 * Parses the dictionary `launchctl list <label>` prints into the
 * {@link LaunchdStatus} subset used by the status report.
 * @param {string} output raw `launchctl list` output
 * @return {LaunchdStatus} parsed status fields
 */
export function parseLaunchctlList(output: string): LaunchdStatus {
  const status: LaunchdStatus = {};
  const pid = /"PID"\s*=\s*(\d+)\s*;/.exec(output);
  if (pid) status.pid = Number(pid[1]);
  const lastExit = /"LastExitStatus"\s*=\s*(-?\d+)\s*;/.exec(output);
  if (lastExit) status.lastExitStatus = Number(lastExit[1]);
  return status;
}

/**
 * Builds the explicit guidance shown (and thrown) when managed service mode
 * is requested on a platform where it is not implemented, so the command
 * never silently no-ops.
 * @param {NodeJS.Platform} platform the unsupported platform
 * @return {string} actionable multi-line guidance
 */
export function renderUnsupportedGuidance(platform: NodeJS.Platform): string {
  return [
    `Managed voice service mode is not implemented on ${platform}.`,
    "Nothing was installed and no background process was started.",
    "Run `for-os voice` in a terminal while you dictate, or create a per-user",
    "startup entry yourself (Windows: a shortcut in shell:startup, or a Scheduled",
    "Task that runs `for-os voice`). On Linux/macOS the managed install is",
    "available with `for-os voice service install`.",
  ].join("\n");
}
