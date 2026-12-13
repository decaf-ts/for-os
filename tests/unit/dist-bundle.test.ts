import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const CJS_BUNDLE = path.join(ROOT, "dist", "for-os.cjs");
const ESM_BUNDLE = path.join(ROOT, "dist", "for-os.js");

const PUBLIC_EXPORTS = [
  "NativeModuleUnavailableError",
  "TrayError",
  "NotificationError",
  "IconError",
  "IconResolver",
  "iconExtension",
  "NATIVE_MODULE_ENV",
  "NATIVE_MODULE_PACKAGE",
  "loadNativeModule",
  "requireNativeModule",
  "resetNativeModuleCache",
  "TRAY_ICON_BASE64",
  "trayIconPng",
  "TrayIcon",
  "DEFAULT_NOTIFICATION_TIMEOUT_MS",
  "NotificationCenter",
  "notify",
  "VERSION",
];

const isDistTarget = process.env.TEST_TARGET === "dist";

(isDistTarget ? describe : describe.skip)(
  "for-os dist bundle (TEST_TARGET=dist)",
  () => {
    it("ships the rolled-up CJS bundle with the public barrel", () => {
      expect(fs.existsSync(CJS_BUNDLE)).toBe(true);
      const bundle = jest.requireActual(CJS_BUNDLE);
      for (const name of PUBLIC_EXPORTS) {
        expect(bundle).toHaveProperty(name);
      }
      expect(typeof bundle.VERSION).toBe("string");
      expect(bundle.VERSION.length).toBeGreaterThan(0);
    });

    it("ships an ESM bundle alongside the CJS bundle", () => {
      expect(fs.existsSync(ESM_BUNDLE)).toBe(true);
      const source = fs.readFileSync(ESM_BUNDLE, "utf8");
      expect(source).toContain("export");
    });
  }
);
