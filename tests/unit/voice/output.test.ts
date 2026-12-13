import type { PasteKeys } from "../../../src/voice/config";
import {
  defaultClipboardClearDelayMs,
  normalizeTranscript,
  pasteTranscript,
  resolveLinuxPasteKeys,
  transcriptPreview,
  validateOutput,
  type RunCommand,
} from "../../../src/voice/output";
import { activationFailureOutput } from "../../../src/voice/window";

type Call = { name: string; args: string[]; input?: string };

function runner(stdoutByCommand: Record<string, string> = {}): {
  calls: Call[];
  run: RunCommand;
} {
  const calls: Call[] = [];
  return {
    calls,
    run(name, args, input) {
      calls.push({ name, args, input });
      return stdoutByCommand[name] ?? "";
    },
  };
}

function sequencedRunner(handler: (call: Call) => string): {
  calls: Call[];
  run: RunCommand;
} {
  const calls: Call[] = [];
  return {
    calls,
    run(name, args, input) {
      const call = { name, args, input };
      calls.push(call);
      return handler(call);
    },
  };
}

function decodedPowerShell(call: Call): string {
  return Buffer.from(call.args.at(-1) as string, "base64").toString("utf16le");
}

const active: { pasteKeys: PasteKeys; pasteDelayMs: number } = {
  pasteKeys: "auto",
  pasteDelayMs: 0,
};

describe("normalizeTranscript", () => {
  it("collapses text to a single safe line", () => {
    expect(normalizeTranscript("  hello\nworld \r\n next\tline\u2028yes\0 ")).toBe(
      "hello world next line yes"
    );
  });

  it("removes control and unicode line separators", () => {
    expect(normalizeTranscript("a\u0001b\u007fc\u0085d\u2029e")).toBe("a b c d e");
    expect(normalizeTranscript("   ")).toBe("");
  });
});

describe("transcriptPreview", () => {
  it("returns short transcripts unchanged", () => {
    expect(transcriptPreview("hello world")).toBe("hello world");
    expect(transcriptPreview("a".repeat(80))).toBe("a".repeat(80));
  });

  it("truncates long transcripts with the total character count", () => {
    const preview = transcriptPreview("a".repeat(200));
    expect(preview).toBe(`${"a".repeat(80)}… (200 characters total)`);
    expect(preview).not.toContain("a".repeat(120));
  });
});

describe("clipboard hygiene after paste (F4)", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("clears the clipboard after the default settle delay on macOS", async () => {
    jest.useFakeTimers();
    const fake = runner();

    await pasteTranscript("Hello", active, { platform: "darwin", run: fake.run });
    expect(fake.calls.map((call) => call.name)).toEqual(["pbcopy", "osascript"]);

    await jest.advanceTimersByTimeAsync(defaultClipboardClearDelayMs);
    expect(fake.calls.map((call) => call.name)).toEqual(["pbcopy", "osascript", "pbcopy"]);
    expect(fake.calls[2].input).toBe("");
  });

  it("clears immediately when the delay is zero", async () => {
    jest.useFakeTimers();
    const fake = runner();

    await pasteTranscript("Hello", active, {
      platform: "darwin",
      run: fake.run,
      clipboardClearDelayMs: 0,
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(fake.calls.map((call) => call.name)).toEqual(["pbcopy", "osascript", "pbcopy"]);
    expect(fake.calls[2].input).toBe("");
  });

  it("does not clear when disabled with -1", async () => {
    const fake = runner();

    await pasteTranscript("Hello", active, {
      platform: "darwin",
      run: fake.run,
      clipboardClearDelayMs: -1,
    });

    expect(fake.calls.map((call) => call.name)).toEqual(["pbcopy", "osascript"]);
  });

  it("leaves no pending clear when the transcript normalizes to empty", async () => {
    jest.useFakeTimers();
    const fake = runner();

    await pasteTranscript(" \n\t ", active, { platform: "darwin", run: fake.run });
    await jest.advanceTimersByTimeAsync(defaultClipboardClearDelayMs);

    expect(fake.calls).toHaveLength(0);
  });

  it("clears the xclip selection on Linux after the paste keystroke", async () => {
    jest.useFakeTimers();
    const fake = runner({ xdotool: "gnome-terminal\n" });

    await pasteTranscript("Hello", active, {
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11" },
      run: fake.run,
    });
    await jest.advanceTimersByTimeAsync(defaultClipboardClearDelayMs);

    const clear = fake.calls.at(-1);
    expect(clear?.name).toBe("xclip");
    expect(clear?.args).toEqual(["-selection", "clipboard"]);
    expect(clear?.input).toBe("");
  });

  it("clears inside the Windows PowerShell script after the paste keystroke", async () => {
    const fake = runner();

    await pasteTranscript("Hello", active, { platform: "win32", run: fake.run });

    const script = Buffer.from(fake.calls[0].args.at(-1) as string, "base64").toString("utf16le");
    expect(script).toContain("[System.Windows.Forms.SendKeys]::SendWait('^v')");
    expect(script).toContain("Start-Sleep -Milliseconds 3000");
    expect(script).toContain("Set-Clipboard -Value ''");
    // The clear must run after the paste keystroke, never before.
    expect(script.indexOf("SendWait('^v')")).toBeLessThan(script.indexOf("Set-Clipboard -Value ''"));
  });

  it("omits the clear from the Windows script when disabled", async () => {
    const fake = runner();

    await pasteTranscript("Hello", active, {
      platform: "win32",
      run: fake.run,
      clipboardClearDelayMs: -1,
    });

    const script = Buffer.from(fake.calls[0].args.at(-1) as string, "base64").toString("utf16le");
    expect(script).not.toContain("Set-Clipboard -Value ''");
  });

  it("rejects an invalid clipboard-clear delay before spawning anything", async () => {
    const fake = runner();

    await expect(
      pasteTranscript("Hello", active, {
        platform: "darwin",
        run: fake.run,
        clipboardClearDelayMs: 1.5,
      })
    ).rejects.toThrow(/clipboard clear delay must be an integer in -1\.\.60000/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("pasteTranscript on macOS", () => {
  it("uses pbcopy and command-V without changing focus or submitting", async () => {
    const fake = runner();

    const text = await pasteTranscript("  Olá\n mundo ", active, {
      platform: "darwin",
      run: fake.run,
    });

    expect(text).toBe("Olá mundo");
    expect(fake.calls.map((call) => call.name)).toEqual(["pbcopy", "osascript"]);
    expect(fake.calls[0].input).toBe("Olá mundo");
    expect(fake.calls[1].args.join(" ")).toContain("using command down");
    for (const call of fake.calls) {
      expect(call.args.join(" ")).not.toMatch(/return|enter/i);
    }
  });
});

describe("pasteTranscript on Linux X11", () => {
  it("auto-detects a terminal window class and pastes with Ctrl+Shift+V", async () => {
    const fake = runner({ xdotool: "org.gnome.Terminal\n" });

    await pasteTranscript("Hello", active, {
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11" },
      run: fake.run,
    });

    expect(fake.calls.map((call) => call.name)).toEqual(["xdotool", "xclip", "xdotool"]);
    expect(fake.calls[0].args).toEqual(["getactivewindow", "getwindowclassname"]);
    expect(fake.calls[1].args).toEqual(["-selection", "clipboard"]);
    expect(fake.calls[1].input).toBe("Hello");
    expect(fake.calls[2].args.at(-1)).toBe("ctrl+shift+v");
  });

  it("auto-detects an ordinary app and pastes with Ctrl+V", async () => {
    const fake = runner({ xdotool: "firefox\n" });

    await pasteTranscript("Hello", active, {
      platform: "linux",
      env: {},
      run: fake.run,
    });

    expect(fake.calls[2].args.at(-1)).toBe("ctrl+v");
    expect(resolveLinuxPasteKeys("auto", "kitty")).toBe("ctrl+shift+v");
    expect(resolveLinuxPasteKeys("auto", "firefox")).toBe("ctrl+v");
    expect(resolveLinuxPasteKeys("ctrl+v", "kitty")).toBe("ctrl+v");
  });

  it("honours an explicit paste-key override without detection", async () => {
    const fake = runner();

    await pasteTranscript("Hello", { ...active, pasteKeys: "shift+insert" }, {
      platform: "linux",
      env: {},
      run: fake.run,
    });

    expect(fake.calls.map((call) => call.name)).toEqual(["xclip", "xdotool"]);
    expect(fake.calls[1].args.at(-1)).toBe("shift+insert");
  });

  it("rejects Wayland with a diagnostic before touching the clipboard", async () => {
    const fake = runner();

    await expect(
      pasteTranscript("Hello", active, {
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland" },
        run: fake.run,
      })
    ).rejects.toThrow(/Wayland/);
    expect(fake.calls).toHaveLength(0);
  });

  it("keeps validateOutput informational for active X11 but rejects Wayland", () => {
    const fake = runner();
    expect(() => validateOutput({ output: "active" }, "linux", { XDG_SESSION_TYPE: "x11" })).not.toThrow();
    expect(() => validateOutput({ output: "active" }, "darwin", {})).not.toThrow();
    expect(() => validateOutput({ output: "active" }, "linux", { XDG_SESSION_TYPE: "wayland" })).toThrow(
      /Wayland/
    );
    expect(fake.calls).toHaveLength(0);
  });
});

describe("pasteTranscript on Windows", () => {
  it("sends encoded Unicode through PowerShell with only Ctrl+V", async () => {
    const fake = runner();
    const speech = `test ' " ; $ ( \n你好`;

    const result = await pasteTranscript(speech, active, {
      platform: "win32",
      run: fake.run,
    });

    expect(result).toBe(`test ' " ; $ ( 你好`);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].name).toBe("powershell.exe");
    expect(fake.calls[0].args.slice(0, 4)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);

    const script = Buffer.from(fake.calls[0].args.at(-1) as string, "base64").toString(
      "utf16le"
    );
    expect(script).toContain("Set-Clipboard");
    expect(script).toContain("SendWait('^v')");
    expect(script).not.toContain("你好");

    const encodedText = /FromBase64String\('([^']*)'\)/.exec(script)?.[1];
    expect(encodedText).toBeDefined();
    expect(Buffer.from(encodedText as string, "base64").toString("utf8")).toBe(
      `test ' " ; $ ( 你好`
    );
  });

  it("rejects unsupported Windows paste keys", async () => {
    await expect(
      pasteTranscript("Hello", { ...active, pasteKeys: "ctrl+shift+v" }, {
        platform: "win32",
        run: runner().run,
      })
    ).rejects.toThrow(/Windows active mode supports only auto or ctrl\+v/);
  });

  it.each([0, 10000, 120])(
    "accepts an in-range paste delay of %p ms and spawns PowerShell once",
    async (pasteDelayMs) => {
      const fake = runner();

      const result = await pasteTranscript(
        "Hello",
        { pasteKeys: "auto", pasteDelayMs },
        { platform: "win32", run: fake.run }
      );

      expect(result).toBe("Hello");
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0].name).toBe("powershell.exe");

      const script = Buffer.from(fake.calls[0].args.at(-1) as string, "base64").toString(
        "utf16le"
      );
      expect(script).toContain(`Start-Sleep -Milliseconds ${pasteDelayMs}`);
    }
  );

  it.each([
    ["non-integer", 1.5],
    ["NaN", Number.NaN],
    ["negative", -1],
    ["too large", 10001],
  ] as const)(
    "rejects a %s paste delay before spawning PowerShell",
    async (_label, pasteDelayMs) => {
      const fake = runner();

      await expect(
        pasteTranscript(
          "Hello",
          { pasteKeys: "auto", pasteDelayMs },
          { platform: "win32", run: fake.run }
        )
      ).rejects.toThrow(/--paste-delay-ms must be 0\.\.10000/);
      expect(fake.calls).toHaveLength(0);
    }
  );
});

describe("pasteTranscript with a locked target window", () => {
  it("re-activates a moved Linux target before the keystroke and pastes the locked window's keys", async () => {
    const fake = sequencedRunner(({ name, args }) => {
      if (name === "xdotool" && args[0] === "getwindowclassname") return "gnome-terminal\n";
      if (name === "xdotool" && args[0] === "getactivewindow") return "99\n";
      return "";
    });

    const text = await pasteTranscript("Hello", active, {
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11" },
      run: fake.run,
      targetWindow: { platform: "linux", id: "42" },
    });

    expect(text).toBe("Hello");
    expect(fake.calls.map((call) => `${call.name} ${call.args.join(" ")}`)).toEqual([
      "xdotool getwindowclassname 42",
      "xclip -selection clipboard",
      "xdotool getactivewindow",
      "xdotool windowactivate --sync 42",
      "xdotool key --clearmodifiers --delay 20 ctrl+shift+v",
    ]);
    expect(fake.calls[1].input).toBe("Hello");

    const activateIndex = fake.calls.findIndex((call) => call.args[0] === "windowactivate");
    const keyIndex = fake.calls.findIndex((call) => call.args[0] === "key");
    expect(activateIndex).toBeGreaterThan(-1);
    expect(activateIndex).toBeLessThan(keyIndex);
    for (const call of fake.calls) {
      expect(call.args.join(" ")).not.toMatch(/Return|Enter/i);
    }
  });

  it("does not activate when the locked window still has focus", async () => {
    const fake = sequencedRunner(({ name, args }) => {
      if (name === "xdotool" && args[0] === "getwindowclassname") return "gnome-terminal\n";
      if (name === "xdotool" && args[0] === "getactivewindow") return "42\n";
      return "";
    });

    await pasteTranscript("Hello", active, {
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11" },
      run: fake.run,
      targetWindow: { platform: "linux", id: "42" },
    });

    expect(fake.calls.map((call) => `${call.name} ${call.args.join(" ")}`)).toEqual([
      "xdotool getwindowclassname 42",
      "xclip -selection clipboard",
      "xdotool getactivewindow",
      "xdotool key --clearmodifiers --delay 20 ctrl+shift+v",
    ]);
    expect(fake.calls.some((call) => call.args[0] === "windowactivate")).toBe(false);
  });

  it("warns and still pastes when the Linux target can no longer be activated", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = sequencedRunner(({ name, args }) => {
      if (name === "xdotool" && args[0] === "getwindowclassname") return "firefox\n";
      if (name === "xdotool" && args[0] === "getactivewindow") return "99\n";
      if (name === "xdotool" && args[0] === "windowactivate") {
        throw new Error("window closed");
      }
      return "";
    });

    try {
      const text = await pasteTranscript("Hello", active, {
        platform: "linux",
        env: { XDG_SESSION_TYPE: "x11" },
        run: fake.run,
        targetWindow: { platform: "linux", id: "42" },
      });

      expect(text).toBe("Hello");
      expect(warnSpy).toHaveBeenCalledWith(
        "Locked paste target is no longer available; pasting into the focused window."
      );
      const keyCall = fake.calls.find((call) => call.args[0] === "key");
      expect(keyCall?.args.at(-1)).toBe("ctrl+v");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps the capture-less Linux sequence unchanged", async () => {
    const fake = runner({ xdotool: "org.gnome.Terminal\n" });

    await pasteTranscript("Hello", active, {
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11" },
      run: fake.run,
    });

    expect(fake.calls.map((call) => ({ name: call.name, args: call.args, input: call.input }))).toEqual([
      { name: "xdotool", args: ["getactivewindow", "getwindowclassname"], input: undefined },
      { name: "xclip", args: ["-selection", "clipboard"], input: "Hello" },
      {
        name: "xdotool",
        args: ["key", "--clearmodifiers", "--delay", "20", "ctrl+shift+v"],
        input: undefined,
      },
    ]);
  });

  it("re-activates a moved macOS target before the keystroke", async () => {
    const fake = sequencedRunner(({ name, args }) => {
      if (name === "osascript" && args[1]?.includes("frontmost is true")) return "99\n";
      return "";
    });

    await pasteTranscript("Hello", active, {
      platform: "darwin",
      run: fake.run,
      targetWindow: { platform: "darwin", id: "4242" },
    });

    expect(fake.calls.map((call) => call.name)).toEqual([
      "pbcopy",
      "osascript",
      "osascript",
      "osascript",
    ]);
    expect(fake.calls[2].args[1]).toContain("unix id is 4242");
    expect(fake.calls[3].args[1]).toContain('keystroke "v" using command down');
  });

  it("does not activate macOS when the target still has focus", async () => {
    const fake = sequencedRunner(({ name, args }) => {
      if (name === "osascript" && args[1]?.includes("frontmost is true")) return "4242\n";
      return "";
    });

    await pasteTranscript("Hello", active, {
      platform: "darwin",
      run: fake.run,
      targetWindow: { platform: "darwin", id: "4242" },
    });

    expect(fake.calls.map((call) => call.name)).toEqual(["pbcopy", "osascript", "osascript"]);
    expect(fake.calls.some((call) => call.args[1]?.includes("set frontmost"))).toBe(false);
  });

  it("adds the Windows focus guard only when a handle is supplied", async () => {
    const locked = runner();

    await pasteTranscript("Hello", active, {
      platform: "win32",
      run: locked.run,
      targetWindow: { platform: "win32", id: "987" },
    });

    expect(locked.calls).toHaveLength(1);
    const guarded = decodedPowerShell(locked.calls[0]);
    expect(guarded).toContain("WithAiWindowTarget");
    expect(guarded).toContain("$withAiTarget = 987");
    expect(guarded).toContain("SetForegroundWindow");
    expect(guarded).toContain(activationFailureOutput);
    expect(guarded.indexOf("SetForegroundWindow")).toBeLessThan(
      guarded.indexOf("SendWait('^v')")
    );

    const unlocked = runner();
    await pasteTranscript("Hello", active, { platform: "win32", run: unlocked.run });

    const plain = decodedPowerShell(unlocked.calls[0]);
    expect(plain).not.toContain("WithAiWindowTarget");
    expect(plain).not.toContain(activationFailureOutput);
    expect(plain).toContain("SendWait('^v')");
  });

  it("warns and still pastes when the Windows guard reports a failed activation", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = runner({ "powershell.exe": `${activationFailureOutput}\n` });

    try {
      const text = await pasteTranscript("Hello", active, {
        platform: "win32",
        run: fake.run,
        targetWindow: { platform: "win32", id: "987" },
      });

      expect(text).toBe("Hello");
      expect(warnSpy).toHaveBeenCalledWith(
        "Locked paste target is no longer available; pasting into the focused window."
      );
      expect(decodedPowerShell(fake.calls[0])).toContain("SendWait('^v')");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("no tmux dependency", () => {
  it("never invokes tmux on any supported platform", async () => {
    const scenarios: Array<{
      platform: NodeJS.Platform;
      env: NodeJS.ProcessEnv;
    }> = [
      { platform: "darwin", env: {} },
      { platform: "linux", env: { XDG_SESSION_TYPE: "x11" } },
      { platform: "win32", env: {} },
    ];

    for (const scenario of scenarios) {
      const fake = runner({ xdotool: "gnome-terminal\n" });
      await pasteTranscript("Hello\nthere", active, { ...scenario, run: fake.run });

      expect(fake.calls.length).toBeGreaterThan(0);
      for (const call of fake.calls) {
        expect(call.name).not.toMatch(/tmux/i);
        expect(call.args.join(" ")).not.toMatch(/tmux/i);
      }
    }
  });

  it("does nothing for a transcript that normalizes to empty", async () => {
    const fake = runner();

    await expect(
      pasteTranscript(" \n\t\0 ", active, { platform: "darwin", run: fake.run })
    ).resolves.toBe("");
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects unsupported platforms", async () => {
    await expect(
      pasteTranscript("Hello", active, { platform: "aix" as NodeJS.Platform, run: runner().run })
    ).rejects.toThrow(/Unsupported platform: aix/);
  });
});
