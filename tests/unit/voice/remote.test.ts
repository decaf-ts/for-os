import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { parseConfig, type Config } from "../../../src/voice/config";
import type {
  EngineContext,
  RecordingSession,
} from "../../../src/voice/engine-types";
import {
  assertEndpoint,
  defaultMaxResponseBytes,
  defaultMaxTranscriptChars,
  defaultRequestTimeoutMs,
  defaultProbeTimeoutMs,
  extractTranscript,
  modelsUrl,
  RemoteEngine,
  transcriptionUrl,
} from "../../../src/voice/engines/remote";
import { loadOptionalModule } from "../../../src/voice/optional";
import type { CommandResult, EngineRuntime } from "../../../src/voice/runtime";

jest.mock("../../../src/voice/optional", () => ({
  loadOptionalModule: jest.fn(),
}));

const loadModuleMock = loadOptionalModule as unknown as jest.Mock;

const tempDir = mkdtempSync(join(tmpdir(), "voice-remote-unit-"));
const recordingFile = join(tempDir, "voice.wav");
const wavBytes = Buffer.alloc(7000, 7);
writeFileSync(recordingFile, wavBytes);

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function remoteConfig(overrides: Partial<Config> = {}): Config {
  const base = parseConfig(
    [
      "--engine",
      "remote",
      "--endpoint",
      "http://localhost:8080",
      "--api-key",
      "secret-key",
    ],
    {},
    "linux"
  );
  if (!base) throw new Error("expected a resolved remote voice config");
  return { ...base, ...overrides };
}

function fakeRuntime(
  options: {
    run?: (name: string, args: readonly string[]) => Promise<CommandResult>;
    probeCommand?: (name: string) => boolean;
    directory?: string;
  } = {}
) {
  const calls: Array<{ name: string; args: readonly string[] }> = [];
  const sweeps: Array<{ prefix: string; olderThanMs: number }> = [];
  const probed: string[] = [];
  const removed: Array<{ path: string; options?: { recursive?: boolean } }> = [];
  const directory = options.directory ?? tempDir;

  const runtime: EngineRuntime = {
    platform: "linux",
    env: {},
    run: async (name, args) => {
      calls.push({ name, args: [...args] });
      return options.run
        ? options.run(name, args)
        : { stdout: "", stderr: "", code: 0 };
    },
    probeCommand: (name) => {
      probed.push(name);
      return options.probeCommand ? options.probeCommand(name) : true;
    },
    makeTempDir: async () => directory,
    readTextFile: async () => "",
    fileExists: async () => false,
    remove: async (path, removeOptions) => {
      removed.push({ path, options: removeOptions });
    },
    removeSync: () => undefined,
    onExit: () => undefined,
    sweepTempDirs: async (prefix, olderThanMs) => {
      sweeps.push({ prefix, olderThanMs });
      return 0;
    },
    hashFile: async () => ({ size: 0, sha256: "" }),
    now: () => 1_700_000_000_000,
    sleep: async () => undefined,
  };

  return { runtime, calls, sweeps, probed, removed, directory };
}

function contextFor(runtime: EngineRuntime, config = remoteConfig()): EngineContext {
  return { config, platform: "linux", env: {}, runtime };
}

function sessionFor(file = recordingFile): RecordingSession {
  return { startedAt: 1_700_000_000_000, file } as RecordingSession;
}

type FetcherHandler = (
  url: string,
  init: RequestInit | undefined
) => Promise<Response>;

function recordingFetcher(handler: FetcherHandler) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher = jest.fn(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      calls.push({ url, init });
      return handler(url, init);
    }
  );
  return { fetcher: fetcher as unknown as typeof fetch, calls };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function hangUntilAbort(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  loadModuleMock.mockReset();
});

describe("remote engine URL and transcript helpers", () => {
  it("appends the OpenAI transcription path to a server base", () => {
    expect(transcriptionUrl("http://localhost:8080")).toBe(
      "http://localhost:8080/v1/audio/transcriptions"
    );
    expect(transcriptionUrl("http://localhost:8080/")).toBe(
      "http://localhost:8080/v1/audio/transcriptions"
    );
  });

  it("uses a full transcription URL as-is", () => {
    const full = "https://api.example.com/v1/audio/transcriptions";
    expect(transcriptionUrl(full)).toBe(full);
    expect(transcriptionUrl(`${full}/`)).toBe(full);
  });

  it("reduces a full transcription URL to its /v1/models probe URL", () => {
    expect(modelsUrl("http://localhost:8080")).toBe(
      "http://localhost:8080/v1/models"
    );
    expect(modelsUrl("https://api.example.com/v1/audio/transcriptions")).toBe(
      "https://api.example.com/v1/models"
    );
  });

  it("extracts text from every supported response shape", () => {
    expect(extractTranscript({ text: "canonical" })).toBe("canonical");
    expect(extractTranscript({ choices: [{ text: "chat-text" }] })).toBe(
      "chat-text"
    );
    expect(
      extractTranscript({ choices: [{ message: { content: "chat-message" } }] })
    ).toBe("chat-message");
  });

  it("returns an empty string, never undefined, for missing or non-string text", () => {
    expect(extractTranscript({})).toBe("");
    expect(extractTranscript({ text: 42 })).toBe("");
    expect(extractTranscript({ choices: [] })).toBe("");
    expect(extractTranscript({ choices: [{ message: {} }] })).toBe("");
    expect(extractTranscript(undefined)).toBe("");
    expect(extractTranscript("plain string")).toBe("");
  });

  it("validates and trims the configured endpoint", () => {
    expect(assertEndpoint(remoteConfig({ endpoint: "http://localhost:8080/" }))).toBe(
      "http://localhost:8080"
    );
    expect(() => assertEndpoint(remoteConfig({ endpoint: undefined }))).toThrow(
      ValidationError
    );
    expect(() => assertEndpoint(remoteConfig({ endpoint: "not a url" }))).toThrow(
      /absolute http\(s\) URL/
    );
    expect(() => assertEndpoint(remoteConfig({ endpoint: "ftp://host" }))).toThrow(
      /http or https/
    );
  });
});

describe("RemoteEngine probe", () => {
  it("reports unsupported platforms before checking ffmpeg", async () => {
    const { runtime, probed } = fakeRuntime();
    const availability = await new RemoteEngine().probe({
      ...contextFor(runtime),
      platform: "freebsd",
    });

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/not supported on freebsd/);
    expect(probed).toEqual([]);
  });

  it("reports missing configuration when no endpoint is set", async () => {
    const { runtime } = fakeRuntime();
    const availability = await new RemoteEngine().probe(
      contextFor(runtime, remoteConfig({ endpoint: undefined }))
    );

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/not configured/);
    expect(availability.detail).toMatch(/requires --endpoint/);
  });

  it("reports missing ffmpeg without making a network call", async () => {
    const { runtime } = fakeRuntime({ probeCommand: () => false });
    const { fetcher, calls } = recordingFetcher(async () => jsonResponse({}));
    const availability = await new RemoteEngine({ fetcher }).probe(
      contextFor(runtime)
    );

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/ffmpeg is not on PATH/);
    expect(calls).toHaveLength(0);
  });

  it("reports an unreachable endpoint with its URL and error", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher, calls } = recordingFetcher(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
    });
    const availability = await new RemoteEngine({ fetcher }).probe(
      contextFor(runtime)
    );

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(
      /Endpoint unreachable at http:\/\/localhost:8080\/v1\/models/
    );
    expect(availability.detail).toMatch(/ECONNREFUSED/);
    expect(calls.map((call) => call.url)).toEqual([
      "http://localhost:8080/v1/models",
    ]);
  });

  it("times out an unresponsive endpoint with the probe deadline", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(hangUntilAbort);
    const availability = await new RemoteEngine({
      fetcher,
      probeTimeoutMs: 5,
    }).probe(contextFor(runtime));

    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/timed out after 5 ms/);
  });

  it("reports a reachable endpoint and sends the bearer token", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher, calls } = recordingFetcher(async () =>
      jsonResponse({ data: [] })
    );
    const availability = await new RemoteEngine({ fetcher }).probe(
      contextFor(runtime)
    );

    expect(availability.available).toBe(true);
    expect(availability.detail).toMatch(/HTTP 200/);
    expect(availability.detail).toContain("http://localhost:8080/v1/models");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://localhost:8080/v1/models");
    expect(calls[0].init?.method).toBe("GET");
    expect(
      (calls[0].init?.headers as Record<string, string>).Authorization
    ).toBe("Bearer secret-key");
  });

  it("exposes documented default timeouts", () => {
    expect(defaultRequestTimeoutMs).toBeGreaterThan(defaultProbeTimeoutMs);
    expect(defaultProbeTimeoutMs).toBe(2_000);
    expect(defaultRequestTimeoutMs).toBe(60_000);
  });
});

describe("RemoteEngine prepare", () => {
  it("is idempotent, sweeps once and downloads nothing", async () => {
    const { runtime, calls, sweeps, probed } = fakeRuntime();
    const engine = new RemoteEngine();
    const context = contextFor(runtime);

    await engine.prepare(context);
    await engine.prepare(context);

    expect(calls).toEqual([]);
    expect(probed).toEqual(["ffmpeg", "ffmpeg"]);
    expect(sweeps).toEqual([
      { prefix: "with-ai-voice-", olderThanMs: 24 * 60 * 60 * 1000 },
    ]);
    expect(loadModuleMock).not.toHaveBeenCalled();
  });

  it("rejects a missing endpoint before touching the host", async () => {
    const { runtime, calls, probed } = fakeRuntime();
    const engine = new RemoteEngine();

    await expect(
      engine.prepare(contextFor(runtime, remoteConfig({ endpoint: undefined })))
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
    expect(probed).toEqual([]);
    expect(loadModuleMock).not.toHaveBeenCalled();
  });

  it("fails fast when ffmpeg is missing", async () => {
    const { runtime } = fakeRuntime({ probeCommand: () => false });
    const engine = new RemoteEngine();

    await expect(engine.prepare(contextFor(runtime))).rejects.toBeInstanceOf(
      InternalError
    );
    await expect(engine.prepare(contextFor(runtime))).rejects.toThrow(
      /ffmpeg is required/
    );
    expect(loadModuleMock).not.toHaveBeenCalled();
  });
});

describe("RemoteEngine transcript", () => {
  it("skips a recording that is too short", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher, calls } = recordingFetcher(async () => jsonResponse({ text: "x" }));

    await expect(
      new RemoteEngine({ fetcher }).transcript(
        contextFor(runtime),
        sessionFor(join(tempDir, "missing.wav"))
      )
    ).resolves.toEqual({ text: "", skipReason: "too-short" });
    expect(calls).toHaveLength(0);
  });

  it("posts the WAV as multipart/form-data with model, language and response format", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher, calls } = recordingFetcher(async () =>
      jsonResponse({ text: "hello world" })
    );

    const transcript = await new RemoteEngine({ fetcher }).transcript(
      contextFor(runtime),
      sessionFor()
    );

    expect(transcript).toEqual({ text: "hello world" });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe("http://localhost:8080/v1/audio/transcriptions");
    expect(call.init?.method).toBe("POST");
    expect((call.init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer secret-key"
    );
    const form = call.init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("language")).toBe("en");
    expect(form.get("response_format")).toBe("json");
    const file = form.get("file") as File;
    expect(file).toBeInstanceOf(Blob);
    expect(file.name).toBe("voice.wav");
    expect(file.size).toBe(wavBytes.length);
  });

  it.each([
    ["canonical text", { text: "canonical" }, "canonical"],
    ["choices text", { choices: [{ text: "chat-text" }] }, "chat-text"],
    [
      "choices message content",
      { choices: [{ message: { content: "chat-message" } }] },
      "chat-message",
    ],
    ["missing text", { choices: [{ message: {} }] }, ""],
    ["empty text", { text: "" }, ""],
  ])("extracts %s from the response", async (_label, payload, expected) => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(async () => jsonResponse(payload));

    await expect(
      new RemoteEngine({ fetcher }).transcript(contextFor(runtime), sessionFor())
    ).resolves.toEqual({ text: expected });
  });

  it("rejects a non-2xx response and redacts the API key the server echoes", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(
      async () =>
        new Response("invalid token secret-key", {
          status: 401,
          headers: { "content-type": "text/plain" },
        })
    );

    let error: unknown;
    try {
      await new RemoteEngine({ fetcher }).transcript(contextFor(runtime), sessionFor());
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toMatch(/HTTP 401/);
    expect((error as Error).message).toContain("***");
    expect((error as Error).message).not.toContain("secret-key");
  });

  it("rejects a non-JSON success body and redacts the API key", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(
      async () => new Response("not json secret-key", { status: 200 })
    );

    let error: unknown;
    try {
      await new RemoteEngine({ fetcher }).transcript(contextFor(runtime), sessionFor());
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toMatch(/non-JSON/);
    expect((error as Error).message).toContain("***");
    expect((error as Error).message).not.toContain("secret-key");
  });

  it("times out a hung request with the configured deadline", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(hangUntilAbort);

    await expect(
      new RemoteEngine({ fetcher, requestTimeoutMs: 20 }).transcript(
        contextFor(runtime),
        sessionFor()
      )
    ).rejects.toThrow(/timed out after 20 ms/);
  });

  it("reports a network error with the request URL", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(async () => {
      throw new Error("socket hang up");
    });

    await expect(
      new RemoteEngine({ fetcher }).transcript(contextFor(runtime), sessionFor())
    ).rejects.toThrow(
      /request to http:\/\/localhost:8080\/v1\/audio\/transcriptions failed: socket hang up/
    );
  });

  it("aborts an in-flight request on dispose and stays idempotent", async () => {
    const { runtime } = fakeRuntime();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const { fetcher } = recordingFetcher((url, init) => {
      signalStarted();
      return hangUntilAbort(url, init);
    });
    const engine = new RemoteEngine({ fetcher });
    const context = contextFor(runtime);

    const pending = engine.transcript(context, sessionFor());
    await started;

    await expect(engine.dispose()).resolves.toBeUndefined();
    await expect(pending).rejects.toThrow(/aborted/);
    await expect(engine.dispose()).resolves.toBeUndefined();
  });

  it("removes the recording directory on cleanup", async () => {
    const { runtime, removed } = fakeRuntime();
    const engine = new RemoteEngine();

    await engine.cleanup(
      contextFor(runtime),
      { startedAt: 1, directory: tempDir, file: recordingFile } as RecordingSession
    );

    expect(removed).toEqual([{ path: tempDir, options: { recursive: true } }]);
  });
});

function streamBody(
  chunks: Uint8Array[],
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: init.headers,
  });
}

describe("RemoteEngine bounded response body and transcript cap (SAA-4468)", () => {
  it("rejects a non-2xx streaming body over the byte cap with a bounded, redacted message", async () => {
    const { runtime } = fakeRuntime();
    const marker = "TAIL_MARKER_SHOULD_NOT_ECHO";
    const body =
      "upstream rejected secret-key " + "A".repeat(8_192) + marker;
    const { fetcher } = recordingFetcher(async () =>
      streamBody([new TextEncoder().encode(body)], { status: 500 })
    );

    let error: unknown;
    try {
      await new RemoteEngine({ fetcher, maxResponseBytes: 256 }).transcript(
        contextFor(runtime),
        sessionFor()
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    const message = (error as Error).message;
    expect(message).toMatch(/HTTP 500/);
    expect(message).toMatch(/exceeded 256 bytes/);
    expect(message).toContain("***");
    expect(message).not.toContain("secret-key");
    expect(message).not.toContain(marker);
    expect(message.length).toBeLessThan(body.length);
  });

  it("rejects an oversized declared Content-Length before reading the body", async () => {
    const { runtime } = fakeRuntime();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("STREAMED_CONTENT "));
        controller.enqueue(new Uint8Array(8_192).fill(65));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, {
      status: 500,
      headers: { "content-length": String(10_000_000) },
    });
    const { fetcher } = recordingFetcher(async () => response);

    let error: unknown;
    try {
      await new RemoteEngine({ fetcher, maxResponseBytes: 512 }).transcript(
        contextFor(runtime),
        sessionFor()
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    const message = (error as Error).message;
    expect(message).toMatch(/HTTP 500/);
    expect(message).toMatch(/exceeded 512 bytes/);
    expect(message).not.toContain("STREAMED_CONTENT");
    expect(cancelled).toBe(true);
  });

  it("rejects an oversized 2xx body with the 'exceeded N bytes' bounded error", async () => {
    const { runtime } = fakeRuntime();
    const { fetcher } = recordingFetcher(async () =>
      streamBody([new TextEncoder().encode("Z".repeat(10_000))], { status: 200 })
    );

    let error: unknown;
    try {
      await new RemoteEngine({ fetcher, maxResponseBytes: 100 }).transcript(
        contextFor(runtime),
        sessionFor()
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InternalError);
    const message = (error as Error).message;
    expect(message).toMatch(/exceeded 100 bytes/);
    expect(message).toMatch(/HTTP 200/);
    expect(message).toMatch(/rejected/);
    expect(message).not.toContain("ZZZZZZZZZZ");
  });

  it("caps accepted transcript text to maxTranscriptChars and preserves the prefix", async () => {
    const { runtime } = fakeRuntime();
    const baseline = "baseline-";
    const longRun = "abcdefghij".repeat(600);
    const { fetcher } = recordingFetcher(async () =>
      jsonResponse({ text: baseline + longRun })
    );

    const transcript = await new RemoteEngine({
      fetcher,
      maxTranscriptChars: 100,
    }).transcript(contextFor(runtime), sessionFor());

    expect(transcript.text).toHaveLength(100);
    expect(transcript.text.startsWith(baseline)).toBe(true);
    expect(transcript.text).toBe((baseline + longRun).slice(0, 100));
  });

  it("does not trim a transcript that already fits the cap", async () => {
    const { runtime } = fakeRuntime();
    const text = "short transcript";
    const { fetcher } = recordingFetcher(async () => jsonResponse({ text }));

    const transcript = await new RemoteEngine({
      fetcher,
      maxTranscriptChars: text.length,
    }).transcript(contextFor(runtime), sessionFor());

    expect(transcript.text).toBe(text);
  });

  it("exposes positive, generous defaults for both caps", async () => {
    expect(typeof defaultMaxResponseBytes).toBe("number");
    expect(defaultMaxResponseBytes).toBeGreaterThan(0);
    expect(defaultMaxResponseBytes).toBeGreaterThanOrEqual(1_048_576);
    expect(typeof defaultMaxTranscriptChars).toBe("number");
    expect(defaultMaxTranscriptChars).toBeGreaterThan(0);
    expect(defaultMaxTranscriptChars).toBeGreaterThanOrEqual(32_000);

    const { runtime } = fakeRuntime();
    const normal = "n".repeat(2_000);
    const { fetcher } = recordingFetcher(async () => jsonResponse({ text: normal }));
    const transcript = await new RemoteEngine({ fetcher }).transcript(
      contextFor(runtime),
      sessionFor()
    );

    expect(transcript.text).toBe(normal);
  });
});
