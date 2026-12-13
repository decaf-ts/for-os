import {
  TRAY_ICON_BASE64,
  TRAY_STATES,
  TRAY_TOOLTIPS,
  trayIconPng,
  type TrayState,
} from "../../../src/voice/tray-assets";

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function ihdr(buffer: Buffer): { width: number; height: number } {
  expect(buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  expect(buffer.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

describe("tray assets", () => {
  it("declares both recording states with tooltips", () => {
    expect(TRAY_STATES).toEqual(["idle", "recording"]);
    for (const state of TRAY_STATES) {
      expect(TRAY_TOOLTIPS[state]).toBe(`with-ai voice: ${state}`);
    }
  });

  it.each(TRAY_STATES)("decodes a valid 16x16 PNG for %s", (state: TrayState) => {
    const png = trayIconPng(state);

    expect(png.length).toBeGreaterThan(PNG_SIGNATURE.length);
    expect(ihdr(png)).toEqual({ width: 16, height: 16 });
    expect(png.equals(Buffer.from(TRAY_ICON_BASE64[state], "base64"))).toBe(true);
  });

  it("uses distinct artwork for idle and recording", () => {
    const idle = trayIconPng("idle");
    const recording = trayIconPng("recording");

    expect(idle.equals(recording)).toBe(false);
    expect(TRAY_ICON_BASE64.idle).not.toBe(TRAY_ICON_BASE64.recording);
    expect(ihdr(recording)).toEqual({ width: 16, height: 16 });
  });
});
