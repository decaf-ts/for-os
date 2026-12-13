import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../../src/voice/config";
import type {
  EngineContext,
  RecordingSession,
} from "../../../src/voice/engine-types";
import { NativeEngine } from "../../../src/voice/engines/native";
import { VOICE_WHISTLE_MODEL } from "../../../src/voice/integrity-verify";
import { createRuntime } from "../../../src/voice/runtime";

// Opt-in only: skipped in the default `npm run test:all` run. Enable with
// `VOICE_LIVE_LOCAL=1` after `npm run voice:install` installed cactus-needle
// and ffmpeg is on PATH.
const live = process.env.VOICE_LIVE_LOCAL === "1" ? it : it.skip;

// `fixtures/dictation.wav` is a 16 kHz mono pcm_s16le fixture. This build host
// has no ffmpeg, microphone or TTS engine, so it is a synthetic, license-clean
// "hello"-shaped utterance generated in-repo rather than a human recording.
// The live-local case therefore proves the real Whistle model transcribes a
// WAV without error and yields non-empty text; swap in a recorded human
// "hello" fixture when one is available for a strict word-level assertion.
const fixture = join(__dirname, "fixtures", "dictation.wav");

describe("live local transcription with the real Whistle model (opt-in)", () => {
  jest.setTimeout(300_000);

  live("transcribes the checked-in fixture and logs the model hash", async () => {
    const config = parseConfig(["--engine", "native"], {}, process.platform);
    if (!config) throw new Error("expected a resolved native voice config");
    const runtime = createRuntime(process.platform, process.env);
    const context: EngineContext = {
      config,
      platform: process.platform,
      env: process.env,
      runtime,
    };
    const engine = new NativeEngine();
    try {
      await engine.prepare(context);

      const fixtureHash = createHash("sha256")
        .update(readFileSync(fixture))
        .digest("hex");
      console.log(`voice live-local: fixture dictation.wav sha256=${fixtureHash}`);
      console.log(
        `voice live-local: Whistle model ${VOICE_WHISTLE_MODEL.model} pinned sha256=${VOICE_WHISTLE_MODEL.sha256}`
      );

      const transcript = await engine.transcript(context, {
        startedAt: Date.now(),
        file: fixture,
      } as RecordingSession);

      expect(transcript.text.trim().length).toBeGreaterThan(0);
    } finally {
      await engine.dispose();
    }
  });
});
