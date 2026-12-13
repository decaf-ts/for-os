import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InternalError } from "@decaf-ts/db-decorators";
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

type StubHandler = (
  request: RecordedRequest,
  response: ServerResponse
) => void | Promise<void>;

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
 * client closes the response socket, so an early-reject test leaves no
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
  handler: StubHandler,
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
        await handler(recorded, response);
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
  const directory = mkdtempSync(join(tmpdir(), "voice-remote-stub-oversized-"));
  const file = join(directory, "voice.wav");
  writeFileSync(file, fixtureBytes);
  return { directory, file, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function sessionFor(file: string): RecordingSession {
  return { startedAt: Date.now(), file } as RecordingSession;
}

async function transcriptError(
  engine: RemoteEngine,
  context: EngineContext,
  session: RecordingSession
): Promise<Error> {
  try {
    await engine.transcript(context, session);
  } catch (caught) {
    return caught as Error;
  }
  throw new Error("expected transcript() to reject");
}

describe("remote transcription engine against an oversized stub server (SAA-4468)", () => {
  it("caps a chunked 2xx body far larger than the byte limit and rejects with a bounded error", async () => {
    const recording = prepareRecording();
    const tail = "TAIL_MARKER_SHOULD_NOT_ECHO";
    const chunk = "a".repeat(4_096);
    try {
      await withStubServer(
        (_request, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"text":"');
          for (let index = 0; index < 32; index += 1) response.write(chunk);
          response.write(tail);
          response.end('"}');
        },
        async (base) => {
          const error = await transcriptError(
            new RemoteEngine({ maxResponseBytes: 1_024 }),
            contextFor(remoteConfig(base)),
            sessionFor(recording.file)
          );

          expect(error).toBeInstanceOf(InternalError);
          expect(error.message).toMatch(/exceeded 1024 bytes/);
          expect(error.message).toMatch(/HTTP 200/);
          expect(error.message).not.toContain(tail);
          expect(error.message.length).toBeLessThan(1_024);
        }
      );
    } finally {
      recording.cleanup();
    }
  });

  it("rejects an oversized declared Content-Length without waiting for the body", async () => {
    const recording = prepareRecording();
    try {
      await withStubServer(
        async (_request, response) => {
          response.writeHead(500, {
            "content-type": "text/plain",
            "content-length": String(5_000_000),
          });
          response.write("STREAMED_CONTENT_SHOULD_NOT_BE_READ");
          await delay(3_000, response);
        },
        async (base) => {
          const started = Date.now();
          const error = await transcriptError(
            new RemoteEngine({ maxResponseBytes: 512 }),
            contextFor(remoteConfig(base)),
            sessionFor(recording.file)
          );
          const elapsedMs = Date.now() - started;

          expect(error).toBeInstanceOf(InternalError);
          expect(error.message).toMatch(/HTTP 500/);
          expect(error.message).toMatch(/exceeded 512 bytes/);
          expect(error.message).not.toContain("STREAMED_CONTENT_SHOULD_NOT_BE_READ");
          expect(elapsedMs).toBeLessThan(1_500);
        }
      );
    } finally {
      recording.cleanup();
    }
  });

  it("redacts the API key echoed in a bounded excerpt of an oversized non-2xx body", async () => {
    const recording = prepareRecording();
    const tail = "TAIL_MARKER_SHOULD_NOT_ECHO";
    try {
      await withStubServer(
        (_request, response) => {
          response.writeHead(500, { "content-type": "text/plain" });
          response.write("upstream rejected secret-token ");
          response.write("A".repeat(8_192));
          response.write(tail);
          response.end();
        },
        async (base) => {
          const error = await transcriptError(
            new RemoteEngine({ maxResponseBytes: 1_024 }),
            contextFor(remoteConfig(base)),
            sessionFor(recording.file)
          );

          expect(error).toBeInstanceOf(InternalError);
          expect(error.message).toMatch(/HTTP 500/);
          expect(error.message).toMatch(/exceeded 1024 bytes/);
          expect(error.message).toContain("***");
          expect(error.message).not.toContain("secret-token");
          expect(error.message).not.toContain(tail);
          expect(error.message.length).toBeLessThan(1_200);
        }
      );
    } finally {
      recording.cleanup();
    }
  });
});
