import { TrayIcon } from "../../../src/tray/TrayIcon";
import { createVoiceTray, TRAY_ICON_BASE64 } from "../../../src/voice/tray";
import type { EngineRuntime } from "../../../src/voice/runtime";

const runtime = { onExit: jest.fn() } as unknown as EngineRuntime;

afterEach(() => jest.restoreAllMocks());

it("tracks recording and releases the shared tray on exit", async () => {
  const native = { active: true, setIcon: jest.fn(), setTooltip: jest.fn(), close: jest.fn() };
  jest.spyOn(TrayIcon, "create").mockReturnValue(native as unknown as TrayIcon);
  const tray = await createVoiceTray({ runtime });
  tray.setState("recording");
  expect(native.setIcon).toHaveBeenLastCalledWith({ base64: TRAY_ICON_BASE64.recording });
  expect(native.setTooltip).toHaveBeenLastCalledWith("with-ai voice: recording");
  native.active = false;
  expect(tray.active).toBe(false);
  (runtime.onExit as jest.Mock).mock.calls.at(-1)[0]();
  expect(native.close).toHaveBeenCalledTimes(1);
});

it("keeps dictation usable when the shared native host is unavailable", async () => {
  jest.spyOn(TrayIcon, "create").mockImplementation(() => { throw new Error("no desktop"); });
  const log = jest.fn();
  const tray = await createVoiceTray({ runtime, log });
  expect(tray.active).toBe(false);
  expect(() => { tray.setState("recording"); tray.dispose(); }).not.toThrow();
  expect(log).toHaveBeenCalledTimes(1);
});
