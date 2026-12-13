import type {
  EngineAvailability,
  EngineContext,
  RecordingSession,
  Transcript,
  VoiceEngine,
} from "../../../src/voice/engine-types";
import { withTrayState, type VoiceTray } from "../../../src/voice/tray";

const context = {
  config: {},
  platform: "linux",
  env: {},
} as unknown as EngineContext;
const session: RecordingSession = { startedAt: 1_700_000_000_000 };
const availability: EngineAvailability = { available: true, detail: "ok" };
const transcript: Transcript = { text: "hello world" };

function fakeTray(): VoiceTray & { setState: jest.Mock; dispose: jest.Mock } {
  return {
    active: true,
    setState: jest.fn(),
    dispose: jest.fn(),
  };
}

function fakeEngine(): VoiceEngine & {
  probe: jest.Mock;
  prepare: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
  transcript: jest.Mock;
  cleanup: jest.Mock;
  dispose: jest.Mock;
} {
  return {
    id: "native",
    label: "Native",
    summary: "Native voice engine",
    platforms: ["linux", "darwin"],
    probe: jest.fn(async () => availability),
    prepare: jest.fn(async () => undefined),
    start: jest.fn(async () => session),
    stop: jest.fn(async () => undefined),
    transcript: jest.fn(async () => transcript),
    cleanup: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
  };
}

describe("withTrayState", () => {
  it("passes engine identity and metadata through unchanged", () => {
    const engine = fakeEngine();
    const wrapped = withTrayState(engine, fakeTray());

    expect(wrapped.id).toBe(engine.id);
    expect(wrapped.label).toBe(engine.label);
    expect(wrapped.summary).toBe(engine.summary);
    expect(wrapped.platforms).toEqual(engine.platforms);
    expect(wrapped.platforms).toBe(engine.platforms);
  });

  it("delegates every engine operation with its arguments and return value", async () => {
    const engine = fakeEngine();
    const wrapped = withTrayState(engine, fakeTray());

    await expect(wrapped.probe(context)).resolves.toBe(availability);
    expect(engine.probe).toHaveBeenCalledWith(context);

    await expect(wrapped.prepare(context)).resolves.toBeUndefined();
    expect(engine.prepare).toHaveBeenCalledWith(context);

    await expect(wrapped.start(context)).resolves.toBe(session);
    expect(engine.start).toHaveBeenCalledWith(context);

    await expect(wrapped.stop(context, session)).resolves.toBeUndefined();
    expect(engine.stop).toHaveBeenCalledWith(context, session);

    await expect(wrapped.transcript(context, session)).resolves.toBe(transcript);
    expect(engine.transcript).toHaveBeenCalledWith(context, session);

    await expect(wrapped.cleanup(context, session)).resolves.toBeUndefined();
    expect(engine.cleanup).toHaveBeenCalledWith(context, session);

    await expect(wrapped.dispose()).resolves.toBeUndefined();
    expect(engine.dispose).toHaveBeenCalledTimes(1);
  });

  it("maps start to recording and stop to idle", async () => {
    const engine = fakeEngine();
    const tray = fakeTray();
    const wrapped = withTrayState(engine, tray);

    await wrapped.start(context);
    expect(tray.setState).toHaveBeenLastCalledWith("recording");

    await wrapped.stop(context, session);
    expect(tray.setState).toHaveBeenLastCalledWith("idle");
    expect(tray.setState).toHaveBeenCalledTimes(2);
  });

  it("does not switch to recording when start rejects", async () => {
    const engine = fakeEngine();
    engine.start.mockRejectedValueOnce(new Error("capture failed"));
    const tray = fakeTray();
    const wrapped = withTrayState(engine, tray);

    await expect(wrapped.start(context)).rejects.toThrow("capture failed");
    expect(tray.setState).not.toHaveBeenCalledWith("recording");
  });

  it("returns the engine error from stop and still leaves the tray idle", async () => {
    const engine = fakeEngine();
    engine.stop.mockRejectedValueOnce(new Error("transcription failed"));
    const tray = fakeTray();
    const wrapped = withTrayState(engine, tray);

    await expect(wrapped.stop(context, session)).rejects.toThrow(
      "transcription failed"
    );
    expect(tray.setState).toHaveBeenCalledWith("idle");
  });

  it("does not dispose the wrapped engine when the tray disposes", () => {
    const engine = fakeEngine();
    const tray = fakeTray();
    const wrapped = withTrayState(engine, tray);

    tray.dispose();
    expect(tray.dispose).toHaveBeenCalledTimes(1);
    expect(engine.dispose).not.toHaveBeenCalled();
    expect(typeof wrapped.start).toBe("function");
  });
});
