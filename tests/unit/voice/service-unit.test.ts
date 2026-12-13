import { resolveServicePaths } from "../../../src/voice/service-paths";
import {
  parseLaunchctlList,
  parseSystemctlShow,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderUnsupportedGuidance,
  systemdQuote,
} from "../../../src/voice/service-unit";

const HOME = "/home/tester";
const linuxPaths = resolveServicePaths("linux", {}, HOME);
const darwinPaths = resolveServicePaths("darwin", {}, HOME);

const execStart = [
  process.execPath,
  "/opt/for os/100%/cli.cjs",
  "voice",
  "--config",
  linuxPaths.serviceConfigFile,
  "--service-log",
  linuxPaths.logFile,
];

describe("systemdQuote", () => {
  it("quotes plain arguments", () => {
    expect(systemdQuote("/plain/path")).toBe('"/plain/path"');
  });

  it("escapes backslashes, double quotes, percent and dollar signs", () => {
    expect(systemdQuote('a"b')).toBe('"a\\"b"');
    expect(systemdQuote("a\\b")).toBe('"a\\\\b"');
    expect(systemdQuote("50%")).toBe('"50%%"');
    expect(systemdQuote("$HOME")).toBe('"$$HOME"');
  });
});

describe("renderSystemdUnit", () => {
  const unit = renderSystemdUnit({
    paths: linuxPaths,
    execStart,
    workingDirectory: "/home/tester",
  });

  it("quotes every ExecStart argument", () => {
    expect(unit).toContain(
      `ExecStart="${process.execPath}" "/opt/for os/100%%/cli.cjs" "voice" "--config" "${linuxPaths.serviceConfigFile}" "--service-log" "${linuxPaths.logFile}"`
    );
    expect(unit).toContain('WorkingDirectory="/home/tester"');
  });

  it("restarts on failure, stops with SIGTERM and enables at login", () => {
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("RestartSec=5");
    expect(unit).toContain("KillSignal=SIGTERM");
    expect(unit).toContain("Environment=FOR_OS_SERVICE=1");
    expect(unit).toContain("WantedBy=default.target");
  });

  it("references the snapshot path but never an API key", () => {
    expect(unit).toContain("--config");
    expect(unit).toContain(linuxPaths.serviceConfigFile);
    expect(unit).not.toContain("--api-key");
    expect(unit).not.toContain("sk-live-secret");
  });
});

describe("renderLaunchdPlist", () => {
  const plist = renderLaunchdPlist({
    paths: darwinPaths,
    execStart: [process.execPath, "/opt/a&b/cli.cjs", "voice", "--config", darwinPaths.serviceConfigFile],
    workingDirectory: "/home/tester & co",
  });

  it("declares the label, argv array and working directory", () => {
    expect(plist).toContain("<key>Label</key>");
    expect(plist).toContain("<string>dev.foros.voice</string>");
    expect(plist).toContain("<key>ProgramArguments</key>");
    expect(plist).toContain(`<string>${process.execPath}</string>`);
    expect(plist).toContain("<string>/opt/a&amp;b/cli.cjs</string>");
    expect(plist).toContain("<string>/home/tester &amp; co</string>");
  });

  it("starts at load, keeps alive after a failed exit and throttles restarts", () => {
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<true/>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("<key>SuccessfulExit</key>");
    expect(plist).toContain("<false/>");
    expect(plist).toContain("<key>ThrottleInterval</key>");
    expect(plist).toContain("<integer>5</integer>");
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain("<key>FOR_OS_SERVICE</key>");
  });

  it("references the snapshot path but never an API key", () => {
    expect(plist).toContain(darwinPaths.serviceConfigFile);
    expect(plist).not.toContain("api-key");
    expect(plist).not.toContain("sk-live-secret");
  });
});

describe("parseSystemctlShow", () => {
  it("parses the status subset used by the service report", () => {
    const output = [
      "ActiveState=active",
      "SubState=running",
      "MainPID=4321",
      "ExecMainStatus=0",
      "UnknownKey=ignored",
      "",
    ].join("\n");

    expect(parseSystemctlShow(output)).toEqual({
      activeState: "active",
      subState: "running",
      mainPid: 4321,
      execMainStatus: 0,
    });
  });

  it("ignores malformed numeric values and empty output", () => {
    expect(parseSystemctlShow("MainPID=not-a-number\nExecMainStatus=1.5")).toEqual({});
    expect(parseSystemctlShow("")).toEqual({});
  });
});

describe("parseLaunchctlList", () => {
  it("parses the PID and last exit status", () => {
    const output = [
      "{",
      '  "Label" = "dev.foros.voice";',
      '  "LastExitStatus" = -15;',
      '  "PID" = 9876;',
      "}",
    ].join("\n");

    expect(parseLaunchctlList(output)).toEqual({ pid: 9876, lastExitStatus: -15 });
  });

  it("returns an empty status when launchd reports no matching process", () => {
    expect(parseLaunchctlList("Could not find service")).toEqual({});
  });
});

describe("renderUnsupportedGuidance", () => {
  it("names the platform and explains the manual alternatives", () => {
    const guidance = renderUnsupportedGuidance("win32");
    expect(guidance).toContain("not implemented on win32");
    expect(guidance).toContain("Nothing was installed");
    expect(guidance).toContain("shell:startup");
    expect(guidance).toContain("for-os voice service install");
  });
});
