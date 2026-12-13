/**
 * Orchestration of the managed per-user voice service: install/uninstall the
 * launchd LaunchAgent or systemd user unit, start/stop it, and report status
 * without loading a speech model. The unit runs the normal `for-os voice`
 * command with a 0600 configuration snapshot, so the existing foreground
 * service and shutdown path are reused unchanged and a remote API key never
 * appears in the unit file or process argv.
 * @module for-os.voice.service-manager
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import type { Config } from "./config";
import { createRuntime, type CommandResult, type RunCommandAsync } from "./runtime";
import { isProcessAlive as defaultIsProcessAlive } from "./service-lock";
import { rotateLogBySize } from "./service-log";
import {
  resolveServicePaths,
  serviceDirectories,
  SERVICE_LABEL,
  SERVICE_UNIT_NAME,
  type ServicePaths,
} from "./service-paths";
import {
  parseLaunchctlList,
  parseSystemctlShow,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderUnsupportedGuidance,
} from "./service-unit";

/** Absolute node executable plus the for-os CLI entry script the unit runs. */
export type ServiceCommand = {
  /** Node.js executable (`process.execPath` by default). */
  node: string;
  /** Absolute path of the for-os CLI entry script (`process.argv[1]` by default). */
  script: string;
};

/** Filesystem seams used by the manager; all default to the real `node:fs`. */
export type ServiceFileSystem = {
  /** Creates a directory tree (recursive) with the given mode. */
  ensureDir(path: string, mode?: number): void;
  /** Writes a UTF-8 file with the given mode. */
  writeFile(path: string, data: string, mode?: number): void;
  /** Tightens an existing file's permissions (mode is not applied on overwrite). */
  chmod(path: string, mode: number): void;
  /** Reads a UTF-8 file. */
  readFile(path: string): string;
  /** Whether a path exists. */
  exists(path: string): boolean;
  /** Removes a file, ignoring a missing path. */
  removeFile(path: string): void;
};

/** Last-exit record written by the managed process. */
export type ServiceLastExit = {
  /** Process exit code, or null when terminated by a signal. */
  code: number | null;
  /** Epoch milliseconds of the exit. */
  at: number;
};

/** Result of {@link VoiceServiceManager.status}; no model or engine is loaded. */
export type VoiceServiceStatus = {
  /** Platform the report describes. */
  platform: NodeJS.Platform;
  /** Whether managed service mode exists on this platform. */
  supported: boolean;
  /** Whether a unit/plist is installed. */
  installed: boolean;
  /** Whether a live process currently holds the single-instance lock. */
  running: boolean;
  /** Running PID, when known. */
  pid?: number;
  /** Engine the service runs with, read from the installed snapshot. */
  engine?: string;
  /** Remote endpoint, read from the installed snapshot (never the API key). */
  endpoint?: string;
  /** Remote model, read from the installed snapshot. */
  model?: string;
  /** Last recorded exit, when available. */
  lastExit?: ServiceLastExit;
  /** Installed unit/plist path, when the platform supports it. */
  unitFile?: string;
  /** Stable rotating log path. */
  logFile: string;
};

/** Injectable seams for {@link createServiceManager}; tests replace every host call. */
export type ServiceManagerDependencies = {
  /** Target platform; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Environment snapshot; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** User home directory; defaults to `os.homedir()`. */
  home?: string;
  /** Resolved layout override; otherwise {@link resolveServicePaths}. */
  paths?: ServicePaths;
  /** Node + CLI script override; otherwise {@link resolveServiceCommand}. */
  command?: ServiceCommand;
  /** Filesystem seam; defaults to {@link defaultServiceFileSystem}. */
  fs?: ServiceFileSystem;
  /** Async command runner; defaults to the real spawn runtime. */
  run?: RunCommandAsync;
  /** Whether `systemd --user` is available; defaults to probing `/run/systemd/system`. */
  systemdAvailable?: () => boolean;
  /** Process-liveness probe; defaults to a `kill(pid, 0)` check. */
  isProcessAlive?: (pid: number) => boolean;
  /** Clock; defaults to `Date.now`. */
  now?: () => number;
  /** Numeric uid for the launchd `gui/<uid>` domain; defaults to `process.getuid()`. */
  uid?: number;
};

/** Public contract returned by {@link createServiceManager}. */
export type VoiceServiceManager = {
  /** Installs the per-user unit/plist and its 0600 configuration snapshot. */
  install(config: Config): Promise<string>;
  /** Removes the unit/plist and the configuration snapshot. */
  uninstall(): Promise<string>;
  /** Starts the installed service. */
  start(): Promise<string>;
  /** Stops the service gracefully; idempotent. */
  stop(): Promise<string>;
  /** Reports installed/running/PID/engine/last-exit without loading a model. */
  status(): Promise<VoiceServiceStatus>;
};

/** Real `node:fs` implementation of {@link ServiceFileSystem}. */
export const defaultServiceFileSystem: ServiceFileSystem = {
  ensureDir: (path, mode) => mkdirSync(path, { recursive: true, mode }),
  writeFile: (path, data, mode) => writeFileSync(path, data, { encoding: "utf8", mode }),
  chmod: (path, mode) => chmodSync(path, mode),
  readFile: (path) => readFileSync(path, "utf8"),
  exists: (path) => existsSync(path),
  removeFile: (path) => rmSync(path, { force: true }),
};

/**
 * Resolves the executable pair the unit runs: the current Node binary and the
 * absolute for-os CLI entry script. Both are injected in tests.
 * @return {ServiceCommand} absolute node and CLI script paths
 * @throws {InternalError} when the CLI entry script cannot be determined
 */
export function resolveServiceCommand(): ServiceCommand {
  const script = process.argv[1];
  if (!script) {
    throw new InternalError(
      "Cannot resolve the for-os CLI entry point (process.argv[1] is empty); service install needs it to build the unit."
    );
  }
  return { node: process.execPath, script: resolve(script) };
}

/** Builds the message shown when Linux has no `systemd --user` session. */
function noSystemdGuidance(): string {
  return [
    "systemd --user is not available on this host, so the managed service cannot be installed.",
    "Nothing was changed. Use the documented foreground fallback instead:",
    "  nohup for-os voice --config <path> >> ~/.local/state/for-os/voice.log 2>&1 &",
    "or run `for-os voice` in a terminal while you dictate.",
  ].join("\n");
}

/** Default systemd availability probe: `/run/systemd/system` exists on booted systemd hosts. */
function defaultSystemdAvailable(): boolean {
  return existsSync("/run/systemd/system");
}

/** Reads and parses a JSON file, returning undefined when absent or malformed. */
function readJson<T>(fs: ServiceFileSystem, path: string): T | undefined {
  try {
    return JSON.parse(fs.readFile(path)) as T;
  } catch {
    return undefined;
  }
}

/** Reads the numeric PID from a plain-text lock file, tolerating absence. */
function readPidFile(fs: ServiceFileSystem, path: string): number | undefined {
  try {
    const pid = Number(fs.readFile(path).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Renders a bounded failure message for a non-zero manager command. */
function runFailure(result: CommandResult, action: string): string {
  const detail = (result.stderr || result.stdout || `exit ${result.code ?? "unknown"}`).trim();
  const bounded = detail.length > 600 ? `${detail.slice(0, 600)}…` : detail;
  return `${action} failed: ${bounded}`;
}

/**
 * Creates the managed-service controller for one host. The returned methods
 * are side-effecting and expect a resolved {@link Config}; installation
 * snapshots that configuration (including an optional remote API key) into a
 * 0600 file and references only its path from the unit/plist.
 * @param {ServiceManagerDependencies} [dependencies] host seams for tests
 * @return {VoiceServiceManager} install/uninstall/start/stop/status
 */
export function createServiceManager(
  dependencies: ServiceManagerDependencies = {}
): VoiceServiceManager {
  const platform = dependencies.platform ?? process.platform;
  const env = dependencies.env ?? process.env;
  const paths = dependencies.paths ?? resolveServicePaths(platform, env, dependencies.home);
  const command = dependencies.command ?? resolveServiceCommand();
  const fs = dependencies.fs ?? defaultServiceFileSystem;
  const run = dependencies.run ?? createRuntime(platform, env).run;
  const systemdAvailable = dependencies.systemdAvailable ?? defaultSystemdAvailable;
  const isProcessAlive = dependencies.isProcessAlive ?? defaultIsProcessAlive;
  const now = dependencies.now ?? (() => Date.now());
  const uid = dependencies.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const workingDirectory = dependencies.home ?? homedir();

  /** Throws the explicit unsupported-platform guidance on platforms without service mode. */
  function assertSupported(): void {
    if (!paths.supported) throw new InternalError(renderUnsupportedGuidance(platform));
  }

  /** Throws when Linux lacks a systemd user session. */
  function assertSystemd(): void {
    if (platform === "linux" && !systemdAvailable()) throw new InternalError(noSystemdGuidance());
  }

  /** Ensures every directory the unit/plist, log and state files need. */
  function ensureDirectories(): void {
    for (const directory of serviceDirectories(paths)) fs.ensureDir(directory, 0o700);
  }

  /** Builds the unit argv: node + CLI script + `voice` + resolved snapshot + rotating log. */
  function execStart(): string[] {
    return [
      command.node,
      command.script,
      "voice",
      "--config",
      paths.serviceConfigFile,
      "--service-log",
      paths.logFile,
    ];
  }

  /** Writes the 0600 configuration snapshot the unit runs with. */
  function writeSnapshot(config: Config): void {
    fs.writeFile(paths.serviceConfigFile, `${JSON.stringify(config, null, 2)}\n`, 0o600);
    fs.chmod(paths.serviceConfigFile, 0o600);
  }

  /** Writes the platform unit/plist, asserting support first. */
  function writeUnit(): void {
    if (!paths.unitFile) throw new InternalError(renderUnsupportedGuidance(platform));
    const content =
      platform === "darwin"
        ? renderLaunchdPlist({ paths, execStart: execStart(), workingDirectory })
        : renderSystemdUnit({ paths, execStart: execStart(), workingDirectory });
    fs.writeFile(paths.unitFile, content, 0o644);
  }

  /** Returns the launchd service target (`gui/<uid>/<label>`). */
  function launchdTarget(): string {
    return `gui/${uid}/${paths.unitLabel}`;
  }

  /** Enables/registers the unit with the platform manager, tolerating a prior install. */
  async function register(): Promise<void> {
    if (platform === "linux") {
      const reload = await run("systemctl", ["--user", "daemon-reload"]);
      if (reload.code !== 0) throw new InternalError(runFailure(reload, "systemctl --user daemon-reload"));
      const enable = await run("systemctl", ["--user", "enable", SERVICE_UNIT_NAME]);
      if (enable.code !== 0) throw new InternalError(runFailure(enable, "systemctl --user enable"));
      return;
    }
    if (platform === "darwin") {
      const domain = `gui/${uid}`;
      const bootstrap = await run("launchctl", ["bootstrap", domain, paths.unitFile as string]);
      if (bootstrap.code === 0) return;
      const unbootstrap = await run("launchctl", ["bootout", launchdTarget()]);
      if (unbootstrap.code !== 0) throw new InternalError(runFailure(bootstrap, "launchctl bootstrap"));
      const retry = await run("launchctl", ["bootstrap", domain, paths.unitFile as string]);
      if (retry.code !== 0) throw new InternalError(runFailure(retry, "launchctl bootstrap"));
      return;
    }
    throw new InternalError(renderUnsupportedGuidance(platform));
  }

  /** Removes the unit/plist from the platform manager, tolerating absent units. */
  async function deregister(): Promise<void> {
    if (platform === "linux") {
      await run("systemctl", ["--user", "disable", "--now", SERVICE_UNIT_NAME]);
      return;
    }
    if (platform === "darwin") {
      await run("launchctl", ["bootout", launchdTarget()]);
    }
  }

  return {
    async install(config: Config): Promise<string> {
      assertSupported();
      assertSystemd();
      ensureDirectories();
      writeSnapshot(config);
      writeUnit();
      await register();
      return [
        `Installed the ${platform === "darwin" ? "launchd LaunchAgent" : "systemd user unit"} for the voice service.`,
        `  unit:   ${paths.unitFile}`,
        `  config: ${paths.serviceConfigFile} (0600, holds any remote API key)`,
        `  log:    ${paths.logFile}`,
        "It starts at login and restarts after a crash. Start it now with `for-os voice service start`.",
      ].join("\n");
    },

    async uninstall(): Promise<string> {
      assertSupported();
      await deregister();
      if (paths.unitFile) fs.removeFile(paths.unitFile);
      fs.removeFile(paths.serviceConfigFile);
      fs.removeFile(paths.pidFile);
      fs.removeFile(paths.lastExitFile);
      if (platform === "linux") await run("systemctl", ["--user", "daemon-reload"]);
      return `Uninstalled the voice service. The log at ${paths.logFile} was kept.`;
    },

    async start(): Promise<string> {
      assertSupported();
      assertSystemd();
      if (!paths.unitFile || !fs.exists(paths.unitFile)) {
        throw new ValidationError(
          "The voice service is not installed; run `for-os voice service install` first."
        );
      }
      rotateLogBySize(paths.logFile);
      if (platform === "linux") {
        const result = await run("systemctl", ["--user", "start", SERVICE_UNIT_NAME]);
        if (result.code !== 0) throw new InternalError(runFailure(result, "systemctl --user start"));
      } else if (platform === "darwin") {
        const result = await run("launchctl", ["kickstart", "-k", launchdTarget()]);
        if (result.code !== 0) {
          await register();
          const retry = await run("launchctl", ["kickstart", "-k", launchdTarget()]);
          if (retry.code !== 0) throw new InternalError(runFailure(retry, "launchctl kickstart"));
        }
      } else {
        throw new InternalError(renderUnsupportedGuidance(platform));
      }
      return "Started the voice service; it stays resident and restarts itself after a crash.";
    },

    async stop(): Promise<string> {
      assertSupported();
      assertSystemd();
      if (!paths.unitFile || !fs.exists(paths.unitFile)) {
        return "The voice service is not installed; nothing to stop.";
      }
      if (platform === "linux") {
        const result = await run("systemctl", ["--user", "stop", SERVICE_UNIT_NAME]);
        if (result.code !== 0) throw new InternalError(runFailure(result, "systemctl --user stop"));
      } else if (platform === "darwin") {
        const result = await run("launchctl", ["kill", "SIGTERM", launchdTarget()]);
        if (result.code !== 0) return "The voice service is not running.";
      } else {
        throw new InternalError(renderUnsupportedGuidance(platform));
      }
      return "Stopped the voice service (SIGTERM, so the engine is disposed cleanly).";
    },

    async status(): Promise<VoiceServiceStatus> {
      const status: VoiceServiceStatus = {
        platform,
        supported: paths.supported,
        installed: Boolean(paths.unitFile && fs.exists(paths.unitFile)),
        running: false,
        unitFile: paths.unitFile,
        logFile: paths.logFile,
      };

      const snapshot = readJson<Config>(fs, paths.serviceConfigFile);
      if (snapshot) {
        status.engine = snapshot.engine;
        if (snapshot.endpoint) status.endpoint = snapshot.endpoint;
        if (snapshot.model) status.model = snapshot.model;
      }

      const lastExit = readJson<ServiceLastExit>(fs, paths.lastExitFile);
      if (lastExit) status.lastExit = lastExit;

      const pid = readPidFile(fs, paths.pidFile);
      if (pid !== undefined && isProcessAlive(pid)) {
        status.pid = pid;
        status.running = true;
      }

      if (platform === "linux" && paths.supported && status.installed && systemdAvailable()) {
        const result = await run("systemctl", [
          "--user",
          "show",
          SERVICE_UNIT_NAME,
          "--property=ActiveState,SubState,MainPID,ExecMainStatus",
        ]);
        if (result.code === 0) {
          const parsed = parseSystemctlShow(result.stdout);
          if (parsed.mainPid && parsed.mainPid > 0) {
            status.pid = parsed.mainPid;
            status.running = true;
          }
          if (parsed.execMainStatus !== undefined && !status.lastExit) {
            status.lastExit = { code: parsed.execMainStatus, at: now() };
          }
          if (parsed.activeState && parsed.activeState !== "active") {
            status.running = false;
          }
        }
      } else if (platform === "darwin" && paths.supported && status.installed) {
        const result = await run("launchctl", ["list", SERVICE_LABEL]);
        if (result.code === 0) {
          const parsed = parseLaunchctlList(result.stdout);
          if (parsed.pid) {
            status.pid = parsed.pid;
            status.running = true;
          }
          if (parsed.lastExitStatus !== undefined && !status.lastExit) {
            status.lastExit = { code: parsed.lastExitStatus, at: now() };
          }
        }
      }

      return status;
    },
  };
}

/**
 * Renders a human-readable `service status` report. Never includes the API
 * key: only the engine, endpoint, model and process state are shown.
 * @param {VoiceServiceStatus} status result of {@link VoiceServiceManager.status}
 * @return {string} the multi-line report
 */
export function formatServiceStatus(status: VoiceServiceStatus): string {
  if (!status.supported) {
    return renderUnsupportedGuidance(status.platform);
  }
  const lines = ["for-os voice service:"];
  lines.push(`  installed: ${status.installed ? "yes" : "no"}${status.unitFile ? ` (${status.unitFile})` : ""}`);
  lines.push(`  running:   ${status.running ? "yes" : "no"}${status.pid ? ` (pid ${status.pid})` : ""}`);
  if (status.engine) lines.push(`  engine:    ${status.engine}`);
  if (status.endpoint) lines.push(`  endpoint:  ${status.endpoint}`);
  if (status.model) lines.push(`  model:     ${status.model}`);
  if (status.lastExit) {
    lines.push(`  last exit: ${status.lastExit.code === null ? "signal" : status.lastExit.code}`);
  } else {
    lines.push("  last exit: unknown");
  }
  lines.push(`  log:       ${status.logFile}`);
  return lines.join("\n");
}
