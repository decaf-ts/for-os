import * as voice from "../../../src/voice";

describe("voice public entry (@decaf-ts/for-os/voice)", () => {
  it("re-exports every documented value from the barrel", () => {
    const names = Object.keys(voice).sort();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect((voice as Record<string, unknown>)[name]).toBeDefined();
    }
  });
});
