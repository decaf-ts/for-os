import { readFile, stat } from "node:fs/promises";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import {
  inputArgs,
  minimumRecordingBytes,
  startCapture,
  staleRecordingMaxAgeMs,
  stopCapture,
  tempDirPrefix,
  type CaptureSession,
} from "../capture";
import type { Config } from "../config";
import type {
  EngineAvailability,
  EngineContext,
  RecordingSession,
  Transcript,
  VoiceEngine,
} from "../engine-types";

/**
 * Remote transcription engine of the voice command: it records microphone
 * audio through the shared FFmpeg capture path and posts the WAV to an
 * OpenAI-compatible `POST /v1/audio/transcriptions` endpoint as
 * multipart/form-data. Audio leaves the machine only when this engine is
 * explicitly selected (`--engine remote`, `VOICE_ENGINE=remote` or the JSON
 * `engine` key). Implements the shared {@link VoiceEngine} contract from
 * {@link module:for-os.voice.engine-types}.
 * @module for-os.voice.engines.remote
 */

/** Default per-request deadline for one transcription. */
export const defaultRequestTimeoutMs = 60_000;

/** Default reachability deadline for `voice engines` probes. */
export const defaultProbeTimeoutMs = 2_000;

/**
 * Default cap, in bytes, on a remote response body the engine will read. The
 * 1 MiB default comfortably fits the JSON transcript for a short dictation
 * while bounding memory when a server misbehaves or streams an oversized body.
 */
export const defaultMaxResponseBytes = 1_048_576;

/**
 * Default cap, in characters, on the transcript text returned to callers. The
 * 32,000-character ceiling is far above any realistic dictation yet keeps a
 * hostile or misconfigured server from returning unbounded text.
 */
export const defaultMaxTranscriptChars = 32_000;

/** `fetch`-compatible signature used by the remote engine. */
type FetchLike = typeof fetch;

/** Optional seams for the remote engine; tests may shorten timeouts or inject a fetch. */
export type RemoteEngineOptions = {
  /** Transcription request timeout in milliseconds (default {@link defaultRequestTimeoutMs}). */
  requestTimeoutMs?: number;
  /** Reachability probe timeout in milliseconds (default {@link defaultProbeTimeoutMs}). */
  probeTimeoutMs?: number;
  /** Fetch implementation; defaults to the global `fetch`. */
  fetcher?: FetchLike;
  /**
   * Maximum response body size in bytes to read before the response is
   * rejected (default {@link defaultMaxResponseBytes}). An oversized declared
   * `Content-Length` is rejected before any body is read; an oversized
   * streamed body is cancelled and rejected; an oversized non-2xx body is
   * folded into a bounded, redacted error detail instead of being parsed.
   */
  maxResponseBytes?: number;
  /**
   * Maximum number of characters kept from an accepted transcript (default
   * {@link defaultMaxTranscriptChars}); longer text is truncated to this many
   * characters rather than rejected.
   */
  maxTranscriptChars?: number;
};

const remotePlatforms: readonly NodeJS.Platform[] = ["darwin", "linux", "win32"];

/** Suffix identifying a full transcription URL rather than a server base. */
const transcriptionPath = "/v1/audio/transcriptions";

/**
 * Strips trailing slashes from a configured endpoint so URL joins stay
 * predictable.
 * @param {string} endpoint configured endpoint
 * @return {string} the endpoint without a trailing slash
 */
function trimEndpoint(endpoint: string): string {
  return endpoint.replace(/\/+$/, "");
}

/**
 * Resolves the transcription URL for an endpoint. A URL already ending in
 * `/v1/audio/transcriptions` is used verbatim; any other base gets the
 * standard OpenAI path appended.
 * @param {string} endpoint configured endpoint or full transcription URL
 * @return {string} the URL the engine posts recordings to
 */
export function transcriptionUrl(endpoint: string): string {
  const trimmed = trimEndpoint(endpoint);
  if (trimmed.endsWith(transcriptionPath)) return trimmed;
  return `${trimmed}${transcriptionPath}`;
}

/**
 * Resolves the reachability URL for an endpoint. A full transcription URL
 * is reduced to its server base before `/v1/models` is appended.
 * @param {string} endpoint configured endpoint or full transcription URL
 * @return {string} the URL used for the `voice engines` reachability check
 */
export function modelsUrl(endpoint: string): string {
  const trimmed = trimEndpoint(endpoint);
  if (trimmed.endsWith(transcriptionPath)) {
    return `${trimmed.slice(0, -transcriptionPath.length)}/v1/models`;
  }
  return `${trimmed}/v1/models`;
}

/**
 * Validates the configured endpoint and returns it normalized. The endpoint
 * is required and must be an absolute `http`/`https` URL.
 * @param {Config} config resolved voice configuration
 * @return {string} the normalized endpoint
 * @throws {ValidationError} when the endpoint is missing or not an http(s) URL
 */
export function assertEndpoint(config: Config): string {
  if (!config.endpoint) {
    throw new ValidationError(
      "engine=remote requires --endpoint (VOICE_ENDPOINT or the JSON \"endpoint\" key), e.g. http://localhost:8080"
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(config.endpoint);
  } catch {
    throw new ValidationError("--endpoint must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError("--endpoint must use the http or https protocol");
  }
  return trimEndpoint(config.endpoint);
}

/** Narrows an unknown JSON value to a plain object. */
function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Extracts transcript text from the JSON returned by OpenAI-compatible
 * servers. Accepts the canonical `{ text }` shape and the chat-style
 * `choices[0].text` / `choices[0].message.content` shapes. A missing or
 * non-string text yields an empty string, never `undefined`.
 * @param {unknown} payload parsed response body
 * @return {string} the transcript text, possibly empty
 */
export function extractTranscript(payload: unknown): string {
  const object = objectValue(payload);
  if (!object) return "";
  if (typeof object.text === "string") return object.text;
  if (Array.isArray(object.choices)) {
    for (const choice of object.choices) {
      const entry = objectValue(choice);
      if (!entry) continue;
      if (typeof entry.text === "string") return entry.text;
      const message = objectValue(entry.message);
      if (message && typeof message.content === "string") return message.content;
    }
  }
  return "";
}

/** Returns true when an error came from an aborted fetch/AbortSignal. */
function isAbort(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError")
  );
}

/** Renders an error message without ever including the API key. */
function safeError(error: unknown, apiKey?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return apiKey ? message.split(apiKey).join("***") : message;
}

/** Bounds a response excerpt and redacts the API key if a server echoes it. */
function excerpt(text: string, apiKey?: string, max = 512): string {
  const redacted = apiKey ? text.split(apiKey).join("***") : text;
  const trimmed = redacted.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/**
 * Truncates accepted transcript text to at most `maxChars` characters.
 * @param {string} text the accepted transcript text
 * @param {number} maxChars the maximum number of characters to keep
 * @return {string} the text unchanged, or only its leading `maxChars` characters
 */
function capTranscript(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/**
 * Reads a response body while enforcing a byte cap. A declared
 * `Content-Length` above the cap is rejected before any body is read; a
 * streamed body is cancelled as soon as it exceeds the cap; a body without a
 * stream is bounded after decoding. The returned flag reports whether the cap
 * was hit.
 * @param {Response} response the fetch response to read
 * @param {number} maxBytes the maximum number of bytes to read
 * @return {Promise<{text: string, truncated: boolean}>} the (possibly partial) body and whether it was truncated
 */
async function readBodyLimited(
  response: Response,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { text: "", truncated: true };
    }
  }
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      return {
        text: Buffer.from(raw, "utf8").subarray(0, maxBytes).toString("utf8"),
        truncated: true,
      };
    }
    return { text: raw, truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader is already released or cancelled; nothing left to free.
    }
  }
  const buffer = Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total
  );
  return { text: buffer.toString("utf8"), truncated };
}

/**
 * OpenAI-compatible remote transcription engine. Recording uses the shared
 * FFmpeg capture path ({@link startCapture}); the finished WAV is posted to
 * `{endpoint}/v1/audio/transcriptions` with `file`, `model`, `language` and
 * `response_format=json`, and an optional `Authorization: Bearer <key>`.
 *
 * `probe()` validates the configuration and ffmpeg, then performs a short
 * reachability request against `{base}/v1/models`; an unreachable or
 * timed-out endpoint is reported as unavailable with the URL and error, never
 * by downloading a model or hanging `voice engines`. `prepare()` fails fast
 * on invalid/missing configuration and never downloads a model. `dispose()`
 * aborts any in-flight request and is safe to call at any time.
 *
 * `transcript()` bounds how much response body it reads
 * ({@link RemoteEngineOptions.maxResponseBytes}) and caps the accepted
 * transcript length ({@link RemoteEngineOptions.maxTranscriptChars}): an
 * oversized 2xx body is rejected rather than parsed, an oversized non-2xx body
 * is folded into a bounded, key-redacted error detail, and longer transcripts
 * are truncated to the character cap.
 */
export class RemoteEngine implements VoiceEngine {
  readonly id = "remote" as const;
  readonly label = "Remote (OpenAI-compatible)";
  readonly summary =
    "FFmpeg capture posted to an OpenAI-compatible /v1/audio/transcriptions endpoint; audio leaves the machine only for this engine";
  readonly platforms = remotePlatforms;

  private readonly controllers = new Set<AbortController>();
  private sweptStaleRecordings = false;

  constructor(private readonly options: RemoteEngineOptions = {}) {}

  private get fetcher(): FetchLike {
    return this.options.fetcher ?? fetch;
  }

  private get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? defaultRequestTimeoutMs;
  }

  private get probeTimeoutMs(): number {
    return this.options.probeTimeoutMs ?? defaultProbeTimeoutMs;
  }

  private get maxResponseBytes(): number {
    return this.options.maxResponseBytes ?? defaultMaxResponseBytes;
  }

  private get maxTranscriptChars(): number {
    return this.options.maxTranscriptChars ?? defaultMaxTranscriptChars;
  }

  async probe(context: EngineContext): Promise<EngineAvailability> {
    if (!this.platforms.includes(context.platform)) {
      return {
        available: false,
        detail: `remote capture is not supported on ${context.platform}.`,
      };
    }
    let endpoint: string;
    try {
      endpoint = assertEndpoint(context.config);
    } catch (error) {
      return {
        available: false,
        detail: `Remote transcription is not configured: ${safeError(error, context.config.apiKey)}`,
      };
    }
    if (!context.runtime.probeCommand("ffmpeg")) {
      return {
        available: false,
        detail: "ffmpeg is not on PATH; the remote engine still needs it to capture audio.",
      };
    }
    const url = modelsUrl(endpoint);
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
    try {
      const response = await this.fetcher(url, {
        method: "GET",
        headers: this.authHeaders(context.config),
        signal: controller.signal,
      });
      void response.body?.cancel().catch(() => undefined);
      return {
        available: true,
        detail: `Endpoint reachable at ${url} (HTTP ${response.status}).`,
      };
    } catch (error) {
      const reason = isAbort(error) ? `timed out after ${this.probeTimeoutMs} ms` : safeError(error, context.config.apiKey);
      return {
        available: false,
        detail: `Endpoint unreachable at ${url}: ${reason}`,
      };
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  async prepare(context: EngineContext): Promise<void> {
    assertEndpoint(context.config);
    inputArgs(context.config);
    if (!context.runtime.probeCommand("ffmpeg")) {
      throw new InternalError(
        "ffmpeg is required for the remote engine to capture audio but was not found on PATH. Install ffmpeg and retry."
      );
    }
    if (!this.sweptStaleRecordings) {
      this.sweptStaleRecordings = true;
      await context.runtime.sweepTempDirs(tempDirPrefix, staleRecordingMaxAgeMs);
    }
  }

  async start(context: EngineContext): Promise<CaptureSession> {
    return startCapture(context.config, context.runtime);
  }

  async stop(_context: EngineContext, session: RecordingSession): Promise<void> {
    void _context;
    await stopCapture(session as CaptureSession);
  }

  async transcript(context: EngineContext, session: RecordingSession): Promise<Transcript> {
    const capture = session as CaptureSession;
    const info = await stat(capture.file).catch(() => undefined);
    if (!info || info.size < minimumRecordingBytes) return { text: "", skipReason: "too-short" };

    const endpoint = assertEndpoint(context.config);
    const url = transcriptionUrl(endpoint);
    const controller = new AbortController();
    this.controllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);
    try {
      const audio = await readFile(capture.file);
      const form = new FormData();
      form.append("file", new Blob([audio], { type: "audio/wav" }), "voice.wav");
      form.append("model", context.config.model ?? "whisper-1");
      if (context.config.language) form.append("language", context.config.language);
      form.append("response_format", "json");

      const response = await this.fetcher(url, {
        method: "POST",
        headers: this.authHeaders(context.config),
        body: form,
        signal: controller.signal,
      });
      const { text: body, truncated } = await readBodyLimited(
        response,
        this.maxResponseBytes
      );
      if (!response.ok) {
        const excerptText = excerpt(body, context.config.apiKey);
        const detail = truncated
          ? `response body exceeded ${this.maxResponseBytes} bytes${
              excerptText ? `: ${excerptText}` : ""
            }`
          : excerptText;
        throw new InternalError(
          `Remote transcription failed (HTTP ${response.status}): ${detail}`
        );
      }
      if (truncated) {
        throw new InternalError(
          `Remote transcription response exceeded ${this.maxResponseBytes} bytes (HTTP ${response.status}) and was rejected.`
        );
      }
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        throw new InternalError(
          `Remote transcription returned non-JSON (HTTP ${response.status}): ${excerpt(
            body,
            context.config.apiKey
          )}`
        );
      }
      return { text: capTranscript(extractTranscript(payload), this.maxTranscriptChars) };
    } catch (error) {
      if (error instanceof InternalError) throw error;
      if (isAbort(error)) {
        throw new InternalError(
          timedOut
            ? `Remote transcription timed out after ${this.requestTimeoutMs} ms (${url}).`
            : "Remote transcription was aborted."
        );
      }
      throw new InternalError(
        `Remote transcription request to ${url} failed: ${safeError(error, context.config.apiKey)}`
      );
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  async cleanup(context: EngineContext, session: RecordingSession): Promise<void> {
    const capture = session as CaptureSession;
    await context.runtime.remove(capture.directory, { recursive: true });
  }

  async dispose(): Promise<void> {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  private authHeaders(config: Config): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    return headers;
  }
}
