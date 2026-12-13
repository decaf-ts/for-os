import { join, resolve } from "node:path";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { voiceCommand } from "../../../src/commands/voice";
import type { Config } from "../../../src/voice/config";
import type { CommandResult, RunCommandAsync } from "../../../src/voice/runtime";
import {
  createServiceManager,
  formatServiceStatus,
  resolveServiceCommand,
  type ServiceFileSystem,
  type ServiceManagerDependencies,
  type VoiceServiceStatus,
} from "../../../src/voice/service-manager";
import {
  SERVICE_UNIT_NAME,
  resolveServicePaths,
} from "../../../src/voice/service-paths";
import { renderUnsupportedGuidance } from "../../../src/voice/service-unit";

const HOME = "/home/tester";
const NOW = 1_700_000_000_000;
const command = { node: process.execPath, script: "/opt/for-os/cli.cjs" };

const linuxPaths = resolveServicePaths("linux", {}, HOME);
const darwinPaths = resolveServicePaths("darwin", {}, HOME);
const win32Paths = resolveServicePaths("win32", {}, "C:\\Users\\tester");

const config: Config = {
  engine: "remote",
  output: "active",
  pasteKeys: "auto",
  pasteDelayMs: 200,
  hotkey: "ctrl+shift+space",
  mode: "toggle",
  keywords: [],
  backend: "pulse",
  maxSeconds: 29,
  targetLock: true,
  endpoint: "https://speech.example.test/v1/audio/transcriptions",
  model: "whisper-1",
  apiKey: "sk-live-secret",
};

type FileEntry = { data: string; mode?: number };

function memoryFileSystem(seed: Record<string, string> = {}) {
  const files = new Map<string, FileEntry>();
  for (const [path, data] of Object.entries(seed)) files.set(path, { data });
  const writes: Array<{ path: string; data: string; mode?: number }> = [];
  const chmods: Array<{ path: string; mode: number }> = [];
  const dirs: Array<{ path: string; mode?: number }> = [];
  const removed: string[] = [];
  const fs: ServiceFileSystem = {
    ensureDir: (path, mode) => {
      dirs.push({ path, mode });
    },
    writeFile: (path, data, mode) => {
      files.set(path, { data, mode });
      writes.push({ path, data, mode });
    },
    chmod: (path, mode) => {
      const entry = files.get(path);
      if (entry) entry.mode = mode;
      chmods.push({ path, mode });
    },
    readFile: (path) => {
      const entry = files.get(path);
      if (!entry) throw new Error(`ENOENT: ${path}`);
      return entry.data;
    },
    exists: (path) => files.has(path),
    removeFile: (path) => {
      files.delete(path);
      removed.push(path);
    },
  };
  return { fs, files, writes, chmods, dirs, removed };
}

type RunCall = { name: string; args: string[] };

function fakeRun(
  handler?: (name: string, args: string[]) => Partial<CommandResult> | undefined
) {
  const calls: RunCall[] = [];
  const run = jest.fn(async (name: string, args: readonly string[]) => {
    const copied = [...args];
    calls.push({ name, args: copied });
    return { stdout: "", stderr: "", code: 0, ...(handler?.(name, copied) ?? {}) };
  }) as unknown as RunCommandAsync & jest.Mock;
  return { calls, run };
}

function linuxManager(
  fs: ServiceFileSystem,
  run: RunCommandAsync,
  overrides: Partial<ServiceManagerDependencies> = {}
) {
  return createServiceManager({
    platform: "linux",
    env: {},
    home: HOME,
    paths: linuxPaths,
    command,
    fs,
    run,
    systemdAvailable: () => true,
    isProcessAlive: () => false,
    now: () => NOW,
    uid: 1000,
    ...overrides,
  });
}

describe("service install (Linux)", () => {
  it("writes the 0600 snapshot and a systemd unit that references it", async () => {
    const mem = memoryFileSystem();
    const { calls, run } = fakeRun();

    const message = await linuxManager(mem.fs, run).install(config);

    expect(message).toContain("Installed the systemd user unit");
    expect(message).toContain(linuxPaths.unitFile as string);

    const snapshot = mem.writes.find((write) => write.path === linuxPaths.serviceConfigFile);
    expect(snapshot).toBeDefined();
    expect(snapshot?.mode).toBe(0o600);
    expect(JSON.parse(snapshot?.data as string)).toEqual(config);
    expect(snapshot?.data).toContain("sk-live-secret");
    expect(mem.chmods).toContainEqual({ path: linuxPaths.serviceConfigFile, mode: 0o600 });

    const unit = mem.writes.find((write) => write.path === linuxPaths.unitFile);
    expect(unit).toBeDefined();
    expect(unit?.mode).toBe(0o644);
    expect(unit?.data).toContain(
      `ExecStart="${process.execPath}" "/opt/for-os/cli.cjs" "voice" "--config" "${linuxPaths.serviceConfigFile}" "--service-log" "${linuxPaths.logFile}"`
    );
    expect(unit?.data).toContain("Restart=on-failure");
    expect(unit?.data).toContain("KillSignal=SIGTERM");
    expect(unit?.data).not.toContain("--api-key");
    expect(unit?.data).not.toContain("sk-live-secret");

    expect(mem.dirs).toContainEqual({ path: linuxPaths.stateDir, mode: 0o700 });
    expect(mem.dirs).toContainEqual({
      path: join(HOME, ".config", "systemd", "user"),
      mode: 0o700,
    });
    expect(calls).toEqual([
      { name: "systemctl", args: ["--user", "daemon-reload"] },
      { name: "systemctl", args: ["--user", "enable", SERVICE_UNIT_NAME] },
    ]);
  });

  it("is idempotent: a second install does not throw", async () => {
    const mem = memoryFileSystem();
    const { run } = fakeRun();
    const manager = linuxManager(mem.fs, run);

    await manager.install(config);

    await expect(manager.install(config)).resolves.toContain("Installed");
    expect(mem.files.has(linuxPaths.unitFile as string)).toBe(true);
    expect(mem.files.has(linuxPaths.serviceConfigFile)).toBe(true);
  });
});

describe("service install (macOS)", () => {
  it("writes a launchd plist with RunAtLoad, KeepAlive and ThrottleInterval", async () => {
    const mem = memoryFileSystem();
    const { calls, run } = fakeRun();
    const manager = linuxManager(mem.fs, run, {
      platform: "darwin",
      paths: darwinPaths,
      uid: 501,
    });

    await manager.install(config);

    const unit = mem.writes.find((write) => write.path === darwinPaths.unitFile);
    expect(unit?.data).toContain("<string>dev.foros.voice</string>");
    expect(unit?.data).toContain("<key>RunAtLoad</key>");
    expect(unit?.data).toContain("<key>KeepAlive</key>");
    expect(unit?.data).toContain("<key>SuccessfulExit</key>");
    expect(unit?.data).toContain("<key>ThrottleInterval</key>");
    expect(unit?.data).toContain(`<string>${darwinPaths.serviceConfigFile}</string>`);
    expect(unit?.data).not.toContain("sk-live-secret");
    expect(calls).toEqual([
      {
        name: "launchctl",
        args: ["bootstrap", "gui/501", darwinPaths.unitFile as string],
      },
    ]);
  });

  it("re-registers an already loaded LaunchAgent after booting it out", async () => {
    const mem = memoryFileSystem();
    let bootstrapAttempts = 0;
    const { calls, run } = fakeRun((name, args) => {
      if (name === "launchctl" && args[0] === "bootstrap") {
        bootstrapAttempts += 1;
        return bootstrapAttempts === 1 ? { code: 1, stderr: "already loaded" } : { code: 0 };
      }
      return { code: 0 };
    });
    const manager = linuxManager(mem.fs, run, {
      platform: "darwin",
      paths: darwinPaths,
      uid: 501,
    });

    await manager.install(config);

    expect(bootstrapAttempts).toBe(2);
    expect(calls).toEqual([
      {
        name: "launchctl",
        args: ["bootstrap", "gui/501", darwinPaths.unitFile as string],
      },
      { name: "launchctl", args: ["bootout", "gui/501/dev.foros.voice"] },
      {
        name: "launchctl",
        args: ["bootstrap", "gui/501", darwinPaths.unitFile as string],
      },
    ]);
  });
});

describe("service uninstall", () => {
  it("removes the unit, snapshot, PID and last-exit but keeps the log", async () => {
    const mem = memoryFileSystem({
      [linuxPaths.unitFile as string]: "unit",
      [linuxPaths.serviceConfigFile]: "{}",
      [linuxPaths.pidFile]: "123\n",
      [linuxPaths.lastExitFile]: "{}",
      [linuxPaths.logFile]: "previous log",
    });
    const { calls, run } = fakeRun();

    const message = await linuxManager(mem.fs, run).uninstall();

    expect(message).toContain(linuxPaths.logFile);
    expect(mem.files.has(linuxPaths.unitFile as string)).toBe(false);
    expect(mem.files.has(linuxPaths.serviceConfigFile)).toBe(false);
    expect(mem.files.has(linuxPaths.pidFile)).toBe(false);
    expect(mem.files.has(linuxPaths.lastExitFile)).toBe(false);
    expect(mem.files.get(linuxPaths.logFile)?.data).toBe("previous log");
    expect(calls).toEqual([
      { name: "systemctl", args: ["--user", "disable", "--now", SERVICE_UNIT_NAME] },
      { name: "systemctl", args: ["--user", "daemon-reload"] },
    ]);
  });

  it("is idempotent: uninstalling twice does not throw", async () => {
    const mem = memoryFileSystem({
      [linuxPaths.unitFile as string]: "unit",
    });
    const { run } = fakeRun();
    const manager = linuxManager(mem.fs, run);

    await manager.uninstall();

    await expect(manager.uninstall()).resolves.toContain("Uninstalled");
  });
});

describe("service status", () => {
  it("reads the snapshot, PID, last-exit and systemctl without exposing the API key", async () => {
    const mem = memoryFileSystem({
      [linuxPaths.unitFile as string]: "unit",
      [linuxPaths.serviceConfigFile]: JSON.stringify(config),
      [linuxPaths.pidFile]: "4242\n",
      [linuxPaths.lastExitFile]: JSON.stringify({ code: 1, at: 123 }),
    });
    const { calls, run } = fakeRun(() => ({
      stdout: "ActiveState=active\nSubState=running\nMainPID=4242\nExecMainStatus=0\n",
      code: 0,
    }));

    const status = await linuxManager(mem.fs, run, { isProcessAlive: () => true }).status();

    expect(status).toMatchObject({
      platform: "linux",
      supported: true,
      installed: true,
      running: true,
      pid: 4242,
      engine: "remote",
      endpoint: config.endpoint,
      model: config.model,
      lastExit: { code: 1, at: 123 },
      unitFile: linuxPaths.unitFile,
      logFile: linuxPaths.logFile,
    });
    expect(JSON.stringify(status)).not.toContain("sk-live-secret");
    expect(calls).toEqual([
      {
        name: "systemctl",
        args: [
          "--user",
          "show",
          SERVICE_UNIT_NAME,
          "--property=ActiveState,SubState,MainPID,ExecMainStatus",
        ],
      },
    ]);
  });

  it("synthesizes last-exit from systemctl and clears running on a failed unit", async () => {
    const mem = memoryFileSystem({
      [linuxPaths.unitFile as string]: "unit",
    });
    const { run } = fakeRun(() => ({
      stdout: "ActiveState=failed\nSubState=dead\nMainPID=5555\nExecMainStatus=3\n",
      code: 0,
    }));

    const status = await linuxManager(mem.fs, run).status();

    expect(status.installed).toBe(true);
    expect(status.pid).toBe(5555);
    expect(status.running).toBe(false);
    expect(status.lastExit).toEqual({ code: 3, at: NOW });
  });

  it("reports a running LaunchAgent from launchctl list", async () => {
    const mem = memoryFileSystem({
      [darwinPaths.unitFile as string]: "unit",
      [darwinPaths.serviceConfigFile]: JSON.stringify(config),
    });
    const { calls, run } = fakeRun(() => ({
      stdout: '{\n  "PID" = 777;\n  "LastExitStatus" = 2;\n}',
      code: 0,
    }));
    const manager = linuxManager(mem.fs, run, {
      platform: "darwin",
      paths: darwinPaths,
      uid: 501,
    });

    const status = await manager.status();

    expect(status).toMatchObject({
      platform: "darwin",
      supported: true,
      installed: true,
      running: true,
      pid: 777,
      engine: "remote",
      lastExit: { code: 2, at: NOW },
    });
    expect(JSON.stringify(status)).not.toContain("sk-live-secret");
    expect(calls).toEqual([
      { name: "launchctl", args: ["list", "dev.foros.voice"] },
    ]);
  });

  it("reports an uninstalled service without invoking systemctl", async () => {
    const mem = memoryFileSystem();
    const { run } = fakeRun();

    const status = await linuxManager(mem.fs, run).status();

    expect(status).toMatchObject({
      installed: false,
      running: false,
      supported: true,
      logFile: linuxPaths.logFile,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("reports unsupported platforms without probing the host", async () => {
    const mem = memoryFileSystem();
    const { run } = fakeRun();
    const manager = linuxManager(mem.fs, run, {
      platform: "win32",
      paths: win32Paths,
    });

    const status = await manager.status();

    expect(status.supported).toBe(false);
    expect(status.installed).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(formatServiceStatus(status)).toBe(renderUnsupportedGuidance("win32"));
  });
});

describe("unsupported platforms and missing systemd", () => {
  it("rejects install on win32 with explicit guidance and changes nothing", async () => {
    const mem = memoryFileSystem();
    const { run } = fakeRun();
    const manager = linuxManager(mem.fs, run, {
      platform: "win32",
      paths: win32Paths,
    });

    let error: unknown;
    try {
      await manager.install(config);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toContain("not implemented on win32");
    expect(mem.writes).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects install on Linux without systemd and suggests the nohup fallback", async () => {
    const mem = memoryFileSystem();
    const { run } = fakeRun();
    const manager = linuxManager(mem.fs, run, { systemdAvailable: () => false });

    let error: unknown;
    try {
      await manager.install(config);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toContain("systemd --user is not available");
    expect((error as Error).message).toContain("nohup for-os voice");
    expect(mem.writes).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("service start and stop", () => {
  it("refuses to start when the service is not installed", async () => {
    const mem = memoryFileSystem();
    const { calls, run } = fakeRun();

    await expect(linuxManager(mem.fs, run).start()).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it("starts the systemd unit and reports resident mode", async () => {
    const mem = memoryFileSystem({ [linuxPaths.unitFile as string]: "unit" });
    const { calls, run } = fakeRun();

    const message = await linuxManager(mem.fs, run).start();

    expect(message).toContain("Started the voice service");
    expect(calls).toEqual([
      { name: "systemctl", args: ["--user", "start", SERVICE_UNIT_NAME] },
    ]);
  });

  it("surfaces a systemctl start failure", async () => {
    const mem = memoryFileSystem({ [linuxPaths.unitFile as string]: "unit" });
    const { run } = fakeRun(() => ({ code: 1, stderr: "denied" }));

    await expect(linuxManager(mem.fs, run).start()).rejects.toThrow(
      "systemctl --user start failed: denied"
    );
  });

  it("returns a no-op message when stopping an uninstalled service", async () => {
    const mem = memoryFileSystem();
    const { calls, run } = fakeRun();

    await expect(linuxManager(mem.fs, run).stop()).resolves.toContain(
      "nothing to stop"
    );
    expect(calls).toHaveLength(0);
  });

  it("stops the systemd unit with SIGTERM", async () => {
    const mem = memoryFileSystem({ [linuxPaths.unitFile as string]: "unit" });
    const { calls, run } = fakeRun();

    const message = await linuxManager(mem.fs, run).stop();

    expect(message).toContain("Stopped the voice service");
    expect(calls).toEqual([
      { name: "systemctl", args: ["--user", "stop", SERVICE_UNIT_NAME] },
    ]);
  });

  it("reports a non-running launchd service without throwing", async () => {
    const mem = memoryFileSystem({ [darwinPaths.unitFile as string]: "unit" });
    const { run } = fakeRun(() => ({ code: 1, stderr: "no such process" }));
    const manager = linuxManager(mem.fs, run, {
      platform: "darwin",
      paths: darwinPaths,
      uid: 501,
    });

    await expect(manager.stop()).resolves.toContain("not running");
  });
});

describe("formatServiceStatus", () => {
  it("renders installed/running/engine/endpoint/model/last-exit/log", () => {
    const status: VoiceServiceStatus = {
      platform: "linux",
      supported: true,
      installed: true,
      running: true,
      pid: 123,
      engine: "remote",
      endpoint: "https://speech.example.test",
      model: "whisper-1",
      lastExit: { code: 0, at: 1 },
      unitFile: "/home/tester/.config/systemd/user/for-os-voice.service",
      logFile: "/home/tester/.local/state/for-os/voice.log",
    };

    const text = formatServiceStatus(status);

    expect(text).toContain("installed: yes");
    expect(text).toContain("running:   yes (pid 123)");
    expect(text).toContain("engine:    remote");
    expect(text).toContain("endpoint:  https://speech.example.test");
    expect(text).toContain("model:     whisper-1");
    expect(text).toContain("last exit: 0");
    expect(text).toContain(`log:       ${status.logFile}`);
  });

  it("renders signal exits and unknown last-exit states", () => {
    const base: VoiceServiceStatus = {
      platform: "linux",
      supported: true,
      installed: false,
      running: false,
      logFile: "/tmp/voice.log",
    };

    expect(
      formatServiceStatus({ ...base, lastExit: { code: null, at: 1 } })
    ).toContain("last exit: signal");
    expect(formatServiceStatus(base)).toContain("last exit: unknown");
  });
});

describe("resolveServiceCommand", () => {
  it("returns the current Node binary and the absolute CLI script", () => {
    const original = process.argv[1];
    try {
      process.argv[1] = "./scripts/for-os";
      const resolved = resolveServiceCommand();
      expect(resolved.node).toBe(process.execPath);
      expect(resolved.script).toBe(resolve("./scripts/for-os"));
    } finally {
      process.argv[1] = original;
    }
  });

  it("throws InternalError when argv[1] is missing", () => {
    const original = process.argv[1];
    try {
      process.argv[1] = "";
      expect(() => resolveServiceCommand()).toThrow(InternalError);
    } finally {
      process.argv[1] = original;
    }
  });
});

describe("voice service install CLI", () => {
  it("refuses --api-key on the command line", async () => {
    let error: unknown;
    try {
      await voiceCommand().parseAsync(
        ["service", "install", "--api-key", "x"],
        { from: "user" }
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain(
      "Refusing to install with --api-key on the command line"
    );
  });
});
