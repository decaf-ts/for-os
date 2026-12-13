import { join } from "node:path";
import { parseConfig } from "../../../src/voice/config";
import type {
  EngineContext,
  RecordingSession,
} from "../../../src/voice/engine-types";
import { RemoteEngine } from "../../../src/voice/engines/remote";
import { createRuntime } from "../../../src/voice/runtime";

// Opt-in only: skipped in the default `npm run test:all` run and never part of
// CI. Enable with VOICE_LIVE_REMOTE=1 plus VOICE_LIVE_ENDPOINT (required),
// VOICE_LIVE_MODEL (optional, defaults to whisper-1) and VOICE_LIVE_API_KEY
// (optional for local servers) pointing at a real OpenAI-compatible server.
const live = process.env.VOICE_LIVE_REMOTE === "1" ? it : it.skip;

const fixture = join(__dirname, "fixtures", "dictation.wav");

describe("live remote transcription against a real endpoint (opt-in)", () => {
  jest.setTimeout(120_000);

  live("transcribes the checked-in fixture through VOICE_LIVE_ENDPOINT", async () => {
    const endpoint = process.env.VOICE_LIVE_ENDPOINT;
    if (!endpoint) {
      throw new Error(
        "VOICE_LIVE_REMOTE=1 requires VOICE_LIVE_ENDPOINT (e.g. http://localhost:8080)"
      );
    }
    const args = ["--engine", "remote", "--endpoint", endpoint];
    const model = process.env.VOICE_LIVE_MODEL;
    if (model) args.push("--model", model);
    const apiKey = process.env.VOICE_LIVE_API_KEY;
    if (apiKey) args.push("--api-key", apiKey);

    const config = parseConfig(args, {}, process.platform);
    if (!config) throw new Error("expected a resolved remote voice config");
    const context: EngineContext = {
      config,
      platform: process.platform,
      env: process.env,
      runtime: createRuntime(process.platform, process.env),
    };
    const engine = new RemoteEngine();
    try {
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
