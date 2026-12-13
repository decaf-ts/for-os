import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseConfig } from "../../../src/voice/config";
import { createServiceManager } from "../../../src/voice/service-manager";

const platformSupported = process.platform === "linux" || process.platform === "darwin";
const enabled = process.env.VOICE_LIVE_SERVICE === "1";
const live = enabled && platformSupported ? it : it.skip;

const cliPath = resolve(__dirname, "../../../lib/cjs/bin/cli.cjs");

describe("live managed voice service (opt-in)", () => {
  jest.setTimeout(120_000);

  live(
    "installs, starts, reports installed/running, then stops and uninstalls",
    async () => {
      if (!platformSupported) {
        console.warn(
          `skipping live voice service test: managed service mode is not implemented on ${process.platform}`
        );
        return;
      }
      if (process.platform === "linux" && !existsSync("/run/systemd/system")) {
        console.warn(
          "skipping live voice service test: systemd --user is not available (/run/systemd/system missing)"
        );
        return;
      }
      if (!existsSync(cliPath)) {
        console.warn(
          `skipping live voice service test: build the CLI first (${cliPath} is missing)`
        );
        return;
      }

      const config = parseConfig([], process.env, process.platform);
      if (!config) throw new Error("expected a resolved voice config");

      const manager = createServiceManager({
        command: { node: process.execPath, script: cliPath },
      });

      let installed = false;
      try {
        await manager.install(config);
        installed = true;

        await manager.start();
        const status = await manager.status();
        expect(status.installed).toBe(true);
        expect(status.running).toBe(true);
      } finally {
        if (installed) {
          await manager
            .stop()
            .catch((error) => console.warn("live voice service teardown stop failed:", error));
          await manager.uninstall();
        }
      }
    }
  );
});
