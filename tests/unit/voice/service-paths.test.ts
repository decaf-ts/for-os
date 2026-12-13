import { join } from "node:path";
import {
  SERVICE_LABEL,
  SERVICE_UNIT_NAME,
  resolveServicePaths,
  serviceDirectories,
} from "../../../src/voice/service-paths";

const HOME = "/home/tester";

describe("resolveServicePaths on Linux", () => {
  it("uses XDG defaults under the home directory", () => {
    const paths = resolveServicePaths("linux", {}, HOME);

    expect(paths.supported).toBe(true);
    expect(paths.stateDir).toBe(join(HOME, ".local", "state", "for-os"));
    expect(paths.logFile).toBe(join(paths.stateDir, "voice.log"));
    expect(paths.pidFile).toBe(join(paths.stateDir, "voice.pid"));
    expect(paths.serviceConfigFile).toBe(join(paths.stateDir, "voice.service.json"));
    expect(paths.lastExitFile).toBe(join(paths.stateDir, "last-exit.json"));
    expect(paths.unitFile).toBe(
      join(HOME, ".config", "systemd", "user", SERVICE_UNIT_NAME)
    );
    expect(paths.unitLabel).toBe(SERVICE_LABEL);
  });

  it("honors XDG_STATE_HOME and XDG_CONFIG_HOME", () => {
    const paths = resolveServicePaths(
      "linux",
      { XDG_STATE_HOME: "/var/state/tester", XDG_CONFIG_HOME: "/var/config/tester" },
      HOME
    );

    expect(paths.stateDir).toBe(join("/var/state/tester", "for-os"));
    expect(paths.unitFile).toBe(
      join("/var/config/tester", "systemd", "user", SERVICE_UNIT_NAME)
    );
  });

  it("falls back to the home defaults when XDG variables are blank", () => {
    const paths = resolveServicePaths(
      "linux",
      { XDG_STATE_HOME: "   ", XDG_CONFIG_HOME: "   " },
      HOME
    );

    expect(paths.stateDir).toBe(join(HOME, ".local", "state", "for-os"));
    expect(paths.unitFile).toBe(
      join(HOME, ".config", "systemd", "user", SERVICE_UNIT_NAME)
    );
  });
});

describe("resolveServicePaths on macOS", () => {
  it("uses the per-user Application Support, Logs and LaunchAgents locations", () => {
    const paths = resolveServicePaths("darwin", {}, HOME);

    expect(paths.supported).toBe(true);
    expect(paths.stateDir).toBe(join(HOME, "Library", "Application Support", "for-os"));
    expect(paths.logFile).toBe(join(HOME, "Library", "Logs", "for-os", "voice.log"));
    expect(paths.pidFile).toBe(join(paths.stateDir, "voice.pid"));
    expect(paths.serviceConfigFile).toBe(join(paths.stateDir, "voice.service.json"));
    expect(paths.lastExitFile).toBe(join(paths.stateDir, "last-exit.json"));
    expect(paths.unitFile).toBe(
      join(HOME, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`)
    );
    expect(paths.unitLabel).toBe(SERVICE_LABEL);
  });
});

describe("resolveServicePaths on Windows", () => {
  it("resolves LOCALAPPDATA but reports the platform as unsupported", () => {
    const paths = resolveServicePaths(
      "win32",
      { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
      "C:\\Users\\tester"
    );

    expect(paths.supported).toBe(false);
    expect(paths.unitFile).toBeUndefined();
    expect(paths.stateDir).toBe(join("C:\\Users\\tester\\AppData\\Local", "for-os"));
    expect(paths.logFile).toBe(join(paths.stateDir, "logs", "voice.log"));
    expect(paths.unitLabel).toBe(SERVICE_LABEL);
  });

  it("falls back to AppData/Local when LOCALAPPDATA is unset", () => {
    const paths = resolveServicePaths("win32", {}, "C:\\Users\\tester");

    expect(paths.stateDir).toBe(
      join("C:\\Users\\tester", "AppData", "Local", "for-os")
    );
  });
});

describe("serviceDirectories", () => {
  it("returns the unique state, unit and log directories on Linux", () => {
    const paths = resolveServicePaths("linux", {}, HOME);
    const directories = serviceDirectories(paths);

    expect(directories).toContain(paths.stateDir);
    expect(directories).toContain(join(HOME, ".config", "systemd", "user"));
    expect(new Set(directories).size).toBe(directories.length);
    expect(directories).toHaveLength(2);
  });

  it("returns three distinct directories on macOS", () => {
    const paths = resolveServicePaths("darwin", {}, HOME);
    const directories = serviceDirectories(paths);

    expect(directories).toContain(paths.stateDir);
    expect(directories).toContain(join(HOME, "Library", "LaunchAgents"));
    expect(directories).toContain(join(HOME, "Library", "Logs", "for-os"));
    expect(new Set(directories).size).toBe(directories.length);
    expect(directories).toHaveLength(3);
  });
});
