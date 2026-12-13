import type { Shortcut } from "../../../src/voice/config";
import {
  matches,
  resolveKey,
  type KeyboardEventLike,
  type KeyCodeMap,
} from "../../../src/voice/hotkey";

describe("resolveKey", () => {
  it("looks up letter keys in upper case", () => {
    const keyCodes: KeyCodeMap = { A: 30, B: 48, Z: 44 };
    expect(resolveKey("a", keyCodes)).toBe(30);
    expect(resolveKey("A", keyCodes)).toBe(30);
    expect(resolveKey("z", keyCodes)).toBe(44);
  });

  it("tries Digit, plain and Num candidates for digits", () => {
    expect(resolveKey("1", { Digit1: 2, "1": 10, Num1: 20 })).toBe(2);
    expect(resolveKey("1", { "1": 10, Num1: 20 })).toBe(10);
    expect(resolveKey("1", { Num1: 20 })).toBe(20);
  });

  it("maps named keys and function keys", () => {
    const keyCodes: KeyCodeMap = {
      Space: 57,
      Enter: 28,
      Tab: 15,
      Escape: 1,
      F1: 59,
      F8: 66,
      F24: 194,
    };

    expect(resolveKey("space", keyCodes)).toBe(57);
    expect(resolveKey("enter", keyCodes)).toBe(28);
    expect(resolveKey("tab", keyCodes)).toBe(15);
    expect(resolveKey("escape", keyCodes)).toBe(1);
    expect(resolveKey("f1", keyCodes)).toBe(59);
    expect(resolveKey("F8", keyCodes)).toBe(66);
    expect(resolveKey("f24", keyCodes)).toBe(194);
  });

  it("reports a key that the installed uiohook version lacks", () => {
    expect(() => resolveKey("f24", {})).toThrow(/Key f24 isn't available/);
    expect(() => resolveKey("q", {})).toThrow(/Key q isn't available/);
  });
});

describe("matches", () => {
  const shortcut: Shortcut = {
    modifiers: { ctrl: true, alt: false, shift: true, meta: false },
    key: "space",
  };

  function event(overrides: Partial<KeyboardEventLike> = {}): KeyboardEventLike {
    return {
      keycode: 57,
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      ...overrides,
    };
  }

  it("matches the exact keycode and modifier set", () => {
    expect(matches(event(), shortcut, 57)).toBe(true);
  });

  it("rejects a different keycode", () => {
    expect(matches(event(), shortcut, 58)).toBe(false);
    expect(matches(event({ keycode: 30 }), shortcut, 57)).toBe(false);
  });

  it("rejects extra or missing modifiers", () => {
    expect(matches(event({ altKey: true }), shortcut, 57)).toBe(false);
    expect(matches(event({ metaKey: true }), shortcut, 57)).toBe(false);
    expect(matches(event({ ctrlKey: false }), shortcut, 57)).toBe(false);
    expect(matches(event({ shiftKey: false }), shortcut, 57)).toBe(false);
  });

  it("matches meta-only shortcuts", () => {
    const metaShortcut: Shortcut = {
      modifiers: { ctrl: false, alt: false, shift: false, meta: true },
      key: "a",
    };
    expect(
      matches(
        { keycode: 30, ctrlKey: false, shiftKey: false, altKey: false, metaKey: true },
        metaShortcut,
        30
      )
    ).toBe(true);
  });
});
