import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type Config } from "../../../src/voice/config";
import type {
  EngineContext,
  RecordingSession,
} from "../../../src/voice/engine-types";
import { RemoteEngine } from "../../../src/voice/engines/remote";
import type { EngineRuntime } from "../../../src/voice/runtime";

const fixtureBytes = readFileSync(join(__dirname, "fixtures", "dictation.wav"));

type RecordedRequest = {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: Buffer;
};

type StubResponse = { status: number; body: string; delayMs?: number };
type StubResponder = (request: RecordedRequest) => StubResponse;

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/**
 * Waits for a fixed delay, but resolves early (clearing the timer) when the
 * client aborts and the response socket closes, so a timeout test leaves no
 * lingering handle behind.
 */
function delay(ms: number, response: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const onClose = () => {
      clearTimeout(timer);
      response.off("close", onClose);
      resolve();
    };
    const timer = setTimeout(() => {
      response.off("close", onClose);
      resolve();
    }, ms);
    response.once("close", onClose);
  });
}

async function withStubServer(
  responder: StubResponder,
  run: (base: string, requests: RecordedRequest[]) => Promise<void>
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const body = await readBody(request);
        const recorded: RecordedRequest = {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body,
        };
        requests.push(recorded);
        const result = responder(recorded);
        if (result.delayMs) await delay(result.delayMs, response);
        if (response.destroyed || response.writableEnded) return;
        response.writeHead(result.status, { "content-type": "application/json" });
        response.end(result.body);
      } catch {
        // Client aborted mid-request or mid-response; nothing to clean up.
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await run(base, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function fakeRuntime(): EngineRuntime {
  return {
    platform: "linux",
    env: {},
    run: async () => ({ stdout: "", stderr: "", code: 0 }),
    probeCommand: () => true,
    makeTempDir: async (prefix) => join(tmpdir(), `${prefix}stub`),
    readTextFile: async () => "",
    fileExists: async () => false,
    remove: async () => undefined,
    removeSync: () => undefined,
    onExit: () => undefined,
    sweepTempDirs: async () => 0,
    hashFile: async () => ({ size: 0, sha256: "" }),
    now: () => 1_700_000_000_000,
    sleep: async () => undefined,
  };
}

function remoteConfig(endpoint: string): Config {
  const config = parseConfig(
    [
      "--engine",
      "remote",
      "--endpoint",
      endpoint,
      "--model",
      "whisper-1",
      "--api-key",
      "secret-token",
    ],
    {},
    "linux"
  );
  if (!config) throw new Error("expected a resolved remote voice config");
  return config;
}

function contextFor(config: Config): EngineContext {
  return { config, platform: "linux", env: {}, runtime: fakeRuntime() };
}

function prepareRecording(): { directory: string; file: string; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "voice-remote-stub-"));
  const file = join(directory, "voice.wav");
  writeFileSync(file, fixtureBytes);
  return { directory, file, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function sessionFor(file: string): RecordingSession {
  return { startedAt: Date.now(), file } as RecordingSession;
}

describe("remote transcription engine against a real stub server (SAA-4458)", () => {
  it("posts the exact WAV as multipart/form-data with model, language, response format and bearer auth", async () => {
    const recording = prepareRecording();
    try {
      await withStubServer(
        (request) =>
          request.method === "GET"
            ? { status: 200, body: JSON.stringify({ data: [] }) }
            : { status: 200, body: JSON.stringify({ text: "stub hello" }) },
        async (base, requests) => {
          const engine = new RemoteEngine();
          const context = contextFor(remoteConfig(base));

          const transcript = await engine.transcript(
            context,
            sessionFor(recording.file)
          );
          expect(transcript).toEqual({ text: "stub hello" });

          const post = requests.find((request) => request.method === "POST");
          expect(post).toBeDefined();
          expect(post?.url).toBe("/v1/audio/transcriptions");
          expect(String(post?.headers["content-type"])).toMatch(
            /^multipart\/form-data; boundary=/
          );
          expect(post?.headers.authorization).toBe("Bearer secret-token");

          const body = post?.body ?? Buffer.alloc(0);
          expect(body.includes(Buffer.from('name="file"; filename="voice.wav"'))).toBe(
            true
          );
          expect(body.includes(Buffer.from("Content-Type: audio/wav"))).toBe(true);
          expect(body.includes(Buffer.from('name="model"\r\n\r\nwhisper-1'))).toBe(true);
          expect(body.includes(Buffer.from('name="language"\r\n\r\nen'))).toBe(true);
          expect(body.includes(Buffer.from('name="response_format"\r\n\r\njson'))).toBe(
            true
          );
          expect(body.includes(fixtureBytes)).toBe(true);

          const availability = await engine.probe(context);
          expect(availability.available).toBe(true);
          const models = requests.find((request) => request.method === "GET");
          expect(models?.url).toBe("/v1/models");
          expect(models?.headers.authorization).toBe("Bearer secret-token");
        }
      );
    } finally {
      recording.cleanup();
    }
  });

  it("uses a full /v1/audio/transcriptions endpoint verbatim", async () => {
    const recording = prepareRecording();
    try {
      await withStubServer(
        () => ({ status: 200, body: JSON.stringify({ text: "full url" }) }),
        async (base, requests) => {
          const endpoint = `${base}/v1/audio/transcriptions`;
          const transcript = await new RemoteEngine().transcript(
            contextFor(remoteConfig(endpoint)),
            sessionFor(recording.file)
          );

          expect(transcript).toEqual({ text: "full url" });
          expect(requests.map((request) => request.url)).toEqual([
            "/v1/audio/transcriptions",
          ]);
        }
      );
    } finally {
      recording.cleanup();
    }
  });

  it("rejects a non-2xx response and redacts the echoed API key", async () => {
    const recording = prepareRecording();
    try {
      await withStubServer(
        () => ({
          status: 500,
          body: JSON.stringify({ error: "upstream rejected secret-token" }),
        }),
        async (base) => {
          let error: unknown;
          try {
            await new RemoteEngine().transcript(
              contextFor(remoteConfig(base)),
              sessionFor(recording.file)
            );
          } catch (caught) {
            error = caught;
          }

          expect((error as Error).message).toMatch(/HTTP 500/);
          expect((error as Error).message).toContain("***");
          expect((error as Error).message).not.toContain("secret-token");
        }
      );
    } finally {
      recording.cleanup();
    }
  });

  it("times out a slow server with the configured request deadline", async () => {
    const recording = prepareRecording();
    try {
      await withStubServer(
        () => ({ status: 200, body: JSON.stringify({ text: "too late" }), delayMs: 5_000 }),
        async (base) => {
          await expect(
            new RemoteEngine({ requestTimeoutMs: 30 }).transcript(
              contextFor(remoteConfig(base)),
              sessionFor(recording.file)
            )
          ).rejects.toThrow(/timed out after 30 ms/);
        }
      );
    } finally {
      recording.cleanup();
    }
  });
});
