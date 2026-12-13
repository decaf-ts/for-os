/**
 * Per-user filesystem layout of the managed voice service. Keeps every
 * platform-specific path (service unit, PID/lock file, rotating log, the
 * installation-time configuration snapshot and the last-exit record) in one
 * place so the service manager and the foreground command share the exact
 * same locations.
 * @module for-os.voice.service-paths
 */
import { homedir } from "node:os";
import { join } from "node:path";

/** Launchd label / unit identity used on macOS and for status reporting. */
export const SERVICE_LABEL = "dev.foros.voice";

/** systemd user unit file name on Linux. */
export const SERVICE_UNIT_NAME = "for-os-voice.service";

/**
 * Fully resolved filesystem layout for one host. `supported` is false on
 * platforms where managed service mode is not implemented (currently
 * Windows), so callers can fail with explicit guidance instead of silently
 * writing a unit that never runs.
 */
export type ServicePaths = {
  /** Whether managed service mode is implemented on this platform. */
  supported: boolean;
  /** Per-user state directory (0700) holding the PID/lock and snapshot. */
  stateDir: string;
  /** Rotating log file the managed process writes. */
  logFile: string;
  /** Single-instance PID/lock file. */
  pidFile: string;
  /** 0600 JSON snapshot of the configuration the service runs with. */
  serviceConfigFile: string;
  /** Last-exit record written by the managed process on shutdown/crash. */
  lastExitFile: string;
  /** Service unit/plist path; absent when the platform is unsupported. */
  unitFile?: string;
  /** Stable service label (launchd label, referred to in status output). */
  unitLabel: string;
};

/**
 * Resolves the per-user service layout for a platform, honoring the
 * XDG base directories on Linux and the standard macOS/Windows locations.
 * The result is pure: no filesystem probing and no directory creation.
 * @param {NodeJS.Platform} platform target platform
 * @param {NodeJS.ProcessEnv} [env] environment supplying XDG/LOCALAPPDATA;
 * defaults to `process.env`
 * @param {string} [home] user home directory; defaults to `os.homedir()`
 * @return {ServicePaths} the resolved per-user layout
 */
export function resolveServicePaths(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): ServicePaths {
  if (platform === "darwin") {
    const stateDir = join(home, "Library", "Application Support", "for-os");
    return {
      supported: true,
      stateDir,
      logFile: join(home, "Library", "Logs", "for-os", "voice.log"),
      pidFile: join(stateDir, "voice.pid"),
      serviceConfigFile: join(stateDir, "voice.service.json"),
      lastExitFile: join(stateDir, "last-exit.json"),
      unitFile: join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
      unitLabel: SERVICE_LABEL,
    };
  }

  if (platform === "win32") {
    const base = env.LOCALAPPDATA && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA : join(home, "AppData", "Local");
    const stateDir = join(base, "for-os");
    return {
      supported: false,
      stateDir,
      logFile: join(stateDir, "logs", "voice.log"),
      pidFile: join(stateDir, "voice.pid"),
      serviceConfigFile: join(stateDir, "voice.service.json"),
      lastExitFile: join(stateDir, "last-exit.json"),
      unitLabel: SERVICE_LABEL,
    };
  }

  const stateHome = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim()
    ? env.XDG_STATE_HOME
    : join(home, ".local", "state");
  const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME
    : join(home, ".config");
  const stateDir = join(stateHome, "for-os");
  return {
    supported: platform === "linux",
    stateDir,
    logFile: join(stateDir, "voice.log"),
    pidFile: join(stateDir, "voice.pid"),
    serviceConfigFile: join(stateDir, "voice.service.json"),
    lastExitFile: join(stateDir, "last-exit.json"),
    unitFile: join(configHome, "systemd", "user", SERVICE_UNIT_NAME),
    unitLabel: SERVICE_LABEL,
  };
}

/**
 * Stable directories that must exist before a service unit/plist is written:
 * the state directory, the log directory and the unit/plist directory.
 * @param {ServicePaths} paths resolved layout
 * @return {string[]} directories to create with owner-only permissions
 */
export function serviceDirectories(paths: ServicePaths): string[] {
  const directories = [paths.stateDir];
  if (paths.unitFile) directories.push(join(paths.unitFile, ".."));
  directories.push(join(paths.logFile, ".."));
  return [...new Set(directories)];
}
