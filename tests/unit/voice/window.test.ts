import type { RunCommand } from "../../../src/voice/output";
import {
  activateWindow,
  activationFailureOutput,
  captureWindow,
  focusMatches,
  windowClassName,
  windowsFocusGuardScript,
} from "../../../src/voice/window";

type Call = { name: string; args: string[]; input?: string };

function runner(
  handler: (name: string, args: string[], input?: string) => string = () => ""
): { calls: Call[]; run: RunCommand } {
  const calls: Call[] = [];
  return {
    calls,
    run(name, args, input) {
      calls.push({ name, args, input });
      return handler(name, args, input);
    },
  };
}

function decodePowerShell(call: Call): string {
  expect(call.name).toBe("powershell.exe");
  expect(call.args.slice(0, 4)).toEqual([
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
  ]);
  return Buffer.from(call.args[4] as string, "base64").toString("utf16le");
}

describe("captureWindow on Linux", () => {
  it("captures the active window id and trims the command output", () => {
    const fake = runner((name, args) =>
      name === "xdotool" && args[0] === "getactivewindow" ? " 42\n" : ""
    );

    expect(captureWindow("linux", fake.run)).toEqual({ platform: "linux", id: "42" });
    expect(fake.calls).toEqual([
      { name: "xdotool", args: ["getactivewindow"], input: undefined },
    ]);
  });

  it("captures the window class only when requested", () => {
    const withoutClass = runner((_name, args) =>
      args[0] === "getactivewindow" ? "42\n" : "gnome-terminal\n"
    );

    expect(captureWindow("linux", withoutClass.run)).toEqual({
      platform: "linux",
      id: "42",
    });
    expect(withoutClass.calls.map((call) => call.args[0])).toEqual(["getactivewindow"]);

    const withClass = runner((_name, args) =>
      args[0] === "getactivewindow" ? "42\n" : " gnome-terminal \n"
    );

    expect(captureWindow("linux", withClass.run, { includeClassName: true })).toEqual({
      platform: "linux",
      id: "42",
      className: "gnome-terminal",
    });
    expect(withClass.calls.map((call) => call.args)).toEqual([
      ["getactivewindow"],
      ["getwindowclassname", "42"],
    ]);
  });

  it("keeps the numeric id when the class lookup fails or is empty", () => {
    const failing = runner((_name, args) => {
      if (args[0] === "getactivewindow") return "42\n";
      throw new Error("xdotool: no such window");
    });

    expect(captureWindow("linux", failing.run, { includeClassName: true })).toEqual({
      platform: "linux",
      id: "42",
    });

    const blank = runner((_name, args) =>
      args[0] === "getactivewindow" ? "42\n" : " \n"
    );

    expect(captureWindow("linux", blank.run, { includeClassName: true })).toEqual({
      platform: "linux",
      id: "42",
    });
  });

  it.each(["not-a-window", "", "  "])(
    "rejects a non-numeric active window id %p",
    (stdout) => {
      const fake = runner(() => stdout);

      expect(() => captureWindow("linux", fake.run)).toThrow(
        /xdotool getactivewindow returned no numeric window identifier/
      );
    }
  );
});

describe("captureWindow on macOS and Windows", () => {
  it("captures the macOS frontmost application pid", () => {
    const fake = runner((name) => (name === "osascript" ? " 4242\n" : ""));

    expect(captureWindow("darwin", fake.run)).toEqual({ platform: "darwin", id: "4242" });
    expect(fake.calls).toEqual([
      {
        name: "osascript",
        args: [
          "-e",
          'tell application "System Events" to get unix id of first application process whose frontmost is true',
        ],
        input: undefined,
      },
    ]);
  });

  it("captures the Windows foreground window through encoded PowerShell", () => {
    const fake = runner(() => "987\n");

    expect(captureWindow("win32", fake.run)).toEqual({ platform: "win32", id: "987" });
    expect(fake.calls).toHaveLength(1);

    const script = decodePowerShell(fake.calls[0]);
    expect(script).toContain("WithAiWindowTarget");
    expect(script).toContain("GetForegroundWindow().ToInt64()");
    expect(fake.calls[0].args[4]).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(Buffer.from(fake.calls[0].args[4] as string, "base64").toString("utf16le")).toBe(
      script
    );
  });

  it.each(["", "not-a-window"])("rejects a non-numeric Windows id %p", (stdout) => {
    const fake = runner(() => stdout);

    expect(() => captureWindow("win32", fake.run)).toThrow(
      /GetForegroundWindow returned no numeric window identifier/
    );
  });

  it("returns undefined for an unsupported platform without spawning", () => {
    const fake = runner();

    expect(captureWindow("aix" as NodeJS.Platform, fake.run)).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("focusMatches", () => {
  it("compares the current platform window with the handle id", () => {
    const same = runner(() => "42\n");
    expect(focusMatches({ platform: "linux", id: "42" }, same.run)).toBe(true);

    const moved = runner(() => "99\n");
    expect(focusMatches({ platform: "linux", id: "42" }, moved.run)).toBe(false);
  });

  it("treats a failed capture as a moved focus", () => {
    const failing = runner(() => {
      throw new Error("display gone");
    });

    expect(focusMatches({ platform: "linux", id: "42" }, failing.run)).toBe(false);
  });

  it("matches macOS and Windows ids through their native commands", () => {
    const mac = runner((name) => (name === "osascript" ? "4242\n" : ""));
    expect(focusMatches({ platform: "darwin", id: "4242" }, mac.run)).toBe(true);

    const win = runner(() => "987\n");
    expect(focusMatches({ platform: "win32", id: "987" }, win.run)).toBe(true);
    expect(win.calls[0].name).toBe("powershell.exe");
  });
});

describe("windowClassName", () => {
  it("returns a captured class without another lookup", () => {
    const fake = runner();

    expect(windowClassName({ platform: "linux", id: "42", className: "kitty" }, fake.run)).toBe(
      "kitty"
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("looks up the locked Linux window class", () => {
    const fake = runner((_name, args) =>
      args[0] === "getwindowclassname" ? " firefox \n" : ""
    );

    expect(windowClassName({ platform: "linux", id: "42" }, fake.run)).toBe("firefox");
    expect(fake.calls).toEqual([
      { name: "xdotool", args: ["getwindowclassname", "42"], input: undefined },
    ]);
  });

  it("returns an empty class on non-Linux platforms and lookup errors", () => {
    expect(windowClassName({ platform: "darwin", id: "4242" }, runner().run)).toBe("");

    const failing = runner(() => {
      throw new Error("no window");
    });
    expect(windowClassName({ platform: "linux", id: "42" }, failing.run)).toBe("");
  });
});

describe("activateWindow", () => {
  it("focuses a Linux window with --sync", () => {
    const fake = runner();

    expect(activateWindow({ platform: "linux", id: " 42 " }, fake.run)).toBe(true);
    expect(fake.calls).toEqual([
      { name: "xdotool", args: ["windowactivate", "--sync", "42"], input: undefined },
    ]);
  });

  it("returns false and swallows a failing activation", () => {
    const failing = runner(() => {
      throw new Error("window closed");
    });

    expect(activateWindow({ platform: "linux", id: "42" }, failing.run)).toBe(false);
  });

  it("rejects a non-numeric id without spawning", () => {
    const fake = runner();

    expect(activateWindow({ platform: "linux", id: "main" }, fake.run)).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("focuses a macOS application by unix pid", () => {
    const fake = runner();

    expect(activateWindow({ platform: "darwin", id: "4242" }, fake.run)).toBe(true);
    expect(fake.calls[0].name).toBe("osascript");
    expect(fake.calls[0].args).toEqual([
      "-e",
      'tell application "System Events" to set frontmost of (first application process whose unix id is 4242) to true',
    ]);
  });

  it("reports a failed Windows activation from the marker", () => {
    const success = runner(() => "");

    expect(activateWindow({ platform: "win32", id: "987" }, success.run)).toBe(true);
    const script = decodePowerShell(success.calls[0]);
    expect(script).toContain("SetForegroundWindow([IntPtr]::new(987))");
    expect(script).toContain("GetForegroundWindow");

    const failure = runner(() => `${activationFailureOutput}\n`);
    expect(activateWindow({ platform: "win32", id: "987" }, failure.run)).toBe(false);
  });
});

describe("windowsFocusGuardScript", () => {
  it("compares the foreground window and marks a failed activation", () => {
    const script = windowsFocusGuardScript(" 987 ");

    expect(script).toContain("$withAiTarget = 987");
    expect(script).toContain("GetForegroundWindow().ToInt64()");
    expect(script).toContain("if ($withAiForeground -ne $withAiTarget)");
    expect(script).toContain("SetForegroundWindow([IntPtr]::new($withAiTarget))");
    expect(script).toContain(`Write-Output '${activationFailureOutput}'`);
  });

  it("rejects non-numeric ids", () => {
    expect(() => windowsFocusGuardScript("abc")).toThrow(
      /window returned no numeric window identifier/
    );
  });
});
