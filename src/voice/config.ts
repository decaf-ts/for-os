import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ValidationError } from "@decaf-ts/db-decorators";
import { ENGINE_IDS, type EngineId } from "./engine-types";

/** Recording activation style: `toggle` switches state on each hotkey press, `hold` records while the key is down. */
export type Mode = "toggle" | "hold";
/**
 * Voice-to-text engine: `native` (local model), `remote` (OpenAI-compatible
 * endpoint), `voxtype` (daemon) or `superwhisper` (macOS app).
 */
export type Engine = EngineId;
/** Output target. Only `active` (paste into the focused window) is supported; the tmux mode was removed. */
export type Output = "active";
/** Linux paste shortcut: `auto` picks Ctrl+V or Ctrl+Shift+V from the focused window class. */
export type PasteKeys = "auto" | "ctrl+v" | "ctrl+shift+v" | "shift+insert";
/** FFmpeg audio capture backend: AVFoundation (macOS), PulseAudio/ALSA (Linux) or DirectShow (Windows). */
export type Backend = "avfoundation" | "pulse" | "alsa" | "dshow";
/** Transcription language hint; `auto` lets the model detect the language. */
export type Language = "en" | "de" | "fr" | "es" | "it" | "nl" | "pl";
/** Recognized hotkey modifier names. */
export type Modifier = "ctrl" | "alt" | "shift" | "meta";

/**
 * Fully resolved voice dictation configuration after precedence resolution
 * (defaults < JSON config file < `VOICE_*` environment variables < CLI
 * flags) and validation. `language` and `device` are absent when unset or
 * detected automatically.
 */
export type Config = {
  engine: Engine;
  output: Output;
  pasteKeys: PasteKeys;
  pasteDelayMs: number;
  hotkey: string;
  mode: Mode;
  language?: Language;
  keywords: string[];
  backend: Backend;
  device?: string;
  maxSeconds: number;
  /** Paste-target locking: re-focus the window captured at recording start before pasting (default on). */
  targetLock: boolean;
  /** Absolute path of the optional voice tool manifest; absent when tool routing is disabled. */
  toolsConfig?: string;
  /**
   * OpenAI-compatible transcription endpoint (`http`/`https`), required when
   * {@link Config.engine} is `remote`. Audio leaves the machine only when
   * this engine is explicitly selected.
   */
  endpoint?: string;
  /**
   * Remote transcription model name, default `whisper-1`. Present only for
   * the `remote` engine or when configured explicitly.
   */
  model?: string;
  /**
   * Optional bearer token sent as `Authorization: Bearer` to the remote
   * endpoint. Never logged and never echoed in error messages.
   */
  apiKey?: string;
};

/**
 * A hotkey parsed by {@link parseHotkey}: the boolean state of the four
 * modifier keys plus exactly one non-modifier key, normalized to lowercase
 * (single letters, digits, `space`, `enter`, `tab`, `escape` or `f1`-`f24`).
 */
export type Shortcut = { modifiers: Record<Modifier, boolean>; key: string };

/** Modifier names accepted in a hotkey combination. */
const modifiers: Modifier[] = ["ctrl", "alt", "shift", "meta"];

/** Accepted alternate spellings mapped onto canonical modifier/key names. */
const aliases: Record<string, string> = {
  cmd: "meta",
  command: "meta",
  win: "meta",
  super: "meta",
  option: "alt",
  control: "ctrl",
  esc: "escape",
  return: "enter",
  " ": "space",
};

/**
 * Map of every user-facing config name (CLI flag, `VOICE_*` environment
 * variable suffix and JSON file key) to its {@link Config} property.
 */
const fields: Record<string, string> = {
  engine: "engine",
  output: "output",
  target: "target",
  "target-lock": "targetLock",
  "paste-keys": "pasteKeys",
  "paste-delay-ms": "pasteDelayMs",
  hotkey: "hotkey",
  mode: "mode",
  language: "language",
  keywords: "keywords",
  backend: "backend",
  device: "device",
  "max-seconds": "maxSeconds",
  "tools-config": "toolsConfig",
  endpoint: "endpoint",
  model: "model",
  "api-key": "apiKey",
};

/** JSON config-file keys accepted by {@link jsonObject} (camelCase form). */
const knownFileKeys = new Set([
  "engine",
  "output",
  "targetLock",
  "pasteKeys",
  "pasteDelayMs",
  "hotkey",
  "mode",
  "language",
  "keywords",
  "backend",
  "device",
  "maxSeconds",
  "toolsConfig",
  "endpoint",
  "model",
  "apiKey",
]);

/** Deprecated JSON config-file keys still accepted for backwards compatibility. */
const legacyFileKeys = new Set(["target"]);

/** Language hints accepted for transcription; `auto` is only accepted on input. */
const supportedLanguages = ["en", "de", "fr", "es", "it", "nl", "pl", "auto"];

/**
 * Parses a `Modifier+Key` hotkey string into a {@link Shortcut}.
 * Components are case-insensitive; {@link aliases} normalizes alternate
 * spellings (`Cmd`, `Win`, `Option`, ...). Exactly one non-modifier key is
 * required, and it must be a letter, digit, Space, Enter, Tab, Escape or
 * F1-F24.
 * @param {string} input raw hotkey string, e.g. `Ctrl+Shift+Space`
 * @return {Shortcut} the normalized modifier state and key
 * @throws {Error} on an empty component, a duplicate component, a missing
 * non-modifier key, or an unsupported key name
 */
export function parseHotkey(input: string): Shortcut {
  const parts = input
    .toLowerCase()
    .split("+")
    .map((part) => aliases[part.trim()] ?? part.trim());
  if (parts.some((part) => !part))
    throw new Error("Empty hotkey component. Example: Ctrl+Shift+Space");
  const unique = new Set(parts);
  if (parts.length !== unique.size) throw new Error("Duplicate hotkey component");
  const nonModifiers = parts.filter((part) => !modifiers.includes(part as Modifier));
  if (nonModifiers.length !== 1)
    throw new Error("Hotkey needs exactly one non-modifier key");
  const key = nonModifiers[0];
  if (
    !/^[a-z0-9]$/.test(key) &&
    !/^(space|enter|tab|escape|f(?:[1-9]|1[0-9]|2[0-4]))$/.test(key)
  ) {
    throw new Error(
      `Unsupported hotkey key: ${key}. Use letter, digit, Space, Enter, Tab, Escape or F1-F24.`
    );
  }
  const state = { ctrl: false, alt: false, shift: false, meta: false };
  for (const part of parts)
    if (modifiers.includes(part as Modifier)) state[part as Modifier] = true;
  return { modifiers: state, key };
}

/**
 * Reads and validates a JSON config file: the file must parse to a plain
 * object whose keys are all known ({@link knownFileKeys}) or legacy
 * ({@link legacyFileKeys}) config keys.
 * @param {string} path absolute or relative path of the JSON config file
 * @return {Record<string, unknown>} the parsed config object
 * @throws {Error} when the file cannot be read or parsed, is not a JSON
 * object, or contains an unknown key
 */
function jsonObject(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read/parse config ${path}: ${String(error)}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Config ${path} must be a JSON object`);
  }
  const object = parsed as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!knownFileKeys.has(key) && !legacyFileKeys.has(key)) {
      throw new Error(`Unknown config key in ${path}: ${key}`);
    }
  }
  return object;
}

/**
 * Coerces a raw config value to its string form; numbers are allowed so
 * JSON files can carry numeric delays and caps.
 * @param {unknown} value the raw value from any precedence layer
 * @param {string} key config key used in the error message
 * @return {string} the value as a string
 * @throws {Error} when the value is neither a string nor a number
 */
function scalar(value: unknown, key: string): string {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${key} must be a string or number`);
  }
  return String(value);
}

/**
 * Coerces a raw config value to a boolean: booleans pass through, and the
 * case-insensitive strings `true`/`1`/`yes`/`on` map to `true` while
 * `false`/`0`/`no`/`off` map to `false`.
 * @param {unknown} value the raw value from any precedence layer
 * @param {string} key config key used in the error message
 * @return {boolean} the value as a boolean
 * @throws {Error} when the value cannot be interpreted as a boolean
 */
function flag(value: unknown, key: string): boolean {
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  throw new Error(`${key} must be true or false`);
}

/**
 * Splits a `--option=value` style argument into option name and optional
 * inline value.
 * @param {string} arg a single argv element, expected to start with `--`
 * @return {Object} the option name (`option`) and the inline value
 * (`inlineValue`) when the argument contained `=`
 * @throws {Error} when the argument does not start with `--`
 */
function splitOption(arg: string): { option: string; inlineValue?: string } {
  if (!arg.startsWith("--")) throw new Error(`Unknown option: ${arg}`);
  const body = arg.slice(2);
  const equals = body.indexOf("=");
  if (equals === -1) return { option: body };
  return { option: body.slice(0, equals), inlineValue: body.slice(equals + 1) };
}

/**
 * Resolves one optional tool-manifest path from the highest-precedence layer
 * that defines it: CLI flag, then `VOICE_TOOLS_CONFIG`, then the `toolsConfig`
 * key of the voice JSON config file. Relative CLI and environment paths resolve
 * against the working directory; a relative JSON key resolves against the
 * directory holding the voice config file.
 * @param {string | undefined} cliValue value of `--tools-config`
 * @param {string | undefined} envValue value of `VOICE_TOOLS_CONFIG`
 * @param {unknown} fileValue value of the `toolsConfig` JSON key
 * @param {string} configFile absolute path of the voice JSON config file
 * @return {string | undefined} the absolute manifest path, or undefined when
 * no layer enables tool routing
 * @throws {Error} when a configured path is not a non-empty string
 */
function toolsConfigPath(
  cliValue: string | undefined,
  envValue: string | undefined,
  fileValue: unknown,
  configFile: string
): string | undefined {
  const resolveFrom = (value: unknown, label: string, anchor: string): string => {
    if (typeof value !== "string") throw new ValidationError(`${label} must be a file path`);
    const trimmed = value.trim();
    if (!trimmed) throw new ValidationError(`${label} must be a non-empty file path`);
    return resolve(anchor, trimmed);
  };
  if (cliValue !== undefined) {
    return resolveFrom(cliValue, "--tools-config", process.cwd());
  }
  if (envValue !== undefined && envValue.trim() !== "") {
    return resolveFrom(envValue, "VOICE_TOOLS_CONFIG", process.cwd());
  }
  if (fileValue !== undefined && fileValue !== null) {
    return resolveFrom(fileValue, "toolsConfig", dirname(configFile));
  }
  return undefined;
}

/**
 * Resolves the full voice configuration from all four precedence layers:
 * built-in defaults < JSON config file (`--config`, `VOICE_CONFIG` or
 * `./voice.config.json` when present) < `VOICE_*` environment variables <
 * CLI flags. Numeric, enum and hotkey values are validated after
 * resolution; `backend: auto` and a per-platform default resolve against
 * the `platform` argument. The `--target-lock`/`--no-target-lock` pair is
 * parsed as boolean switches (see {@link flag}).
 * @param {string[]} argv CLI arguments, e.g. commander's replayed
 * `--option value` pairs; `-h`/`--help` short-circuits with a null result
 * @param {NodeJS.ProcessEnv} [env] environment providing the `VOICE_*`
 * variables; defaults to `process.env`
 * @param {NodeJS.Platform} [platform] platform used for backend defaults;
 * defaults to `process.platform`
 * @return {Config | null} the validated configuration, or null when help
 * was requested
 * @throws {Error} on unknown options, missing option values, an unreadable
 * or invalid config file, or any value failing validation (engine, output,
 * paste keys, mode, language, backend, a non-boolean `targetLock`,
 * `maxSeconds` 2..29, `pasteDelayMs` 0..10000, hotkey shape)
 * @throws {ValidationError} when `engine` is not one of
 * {@link ENGINE_IDS} — the message names the valid values and points at
 * `decaf with-ai voice engines` to inspect availability
 */
export function parseConfig(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Config | null {
  const cli: Record<string, string> = {};
  let explicitConfig: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") return null;
    // `--target-lock`/`--no-target-lock` are boolean switches: the bare
    // negated form records false, and the positive flag accepts an optional
    // inline/following value (bare `--target-lock` means true). Values are
    // validated later by {@link flag}.
    if (arg === "--no-target-lock") {
      cli["target-lock"] = "false";
      continue;
    }
    if (arg === "--target-lock") {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        cli["target-lock"] = next;
        index++;
      } else {
        cli["target-lock"] = "true";
      }
      continue;
    }
    const { option, inlineValue } = splitOption(arg);
    if (option !== "config" && !(option in fields)) {
      throw new Error(`Unknown option: ${arg}`);
    }
    const value = inlineValue ?? argv[++index];
    if (value === undefined || value === "" || (inlineValue === undefined && value.startsWith("--"))) {
      throw new Error(`Missing value for ${arg}`);
    }
    if (option === "config") explicitConfig = value;
    else cli[option] = value;
  }

  const defaults: Record<string, unknown> = {
    engine: "native",
    output: "active",
    targetLock: true,
    pasteKeys: "auto",
    pasteDelayMs: 120,
    hotkey: "Ctrl+Shift+Space",
    mode: "toggle",
    language: "en",
    keywords: ["Claude", "Codex", "TypeScript", "Python"],
    backend: platform === "darwin" ? "avfoundation" : platform === "win32" ? "dshow" : "pulse",
    device: "",
    maxSeconds: 29,
    model: "whisper-1",
  };

  const configFile = explicitConfig ?? env.VOICE_CONFIG ?? "voice.config.json";
  const absFile = resolve(configFile);
  const fileConfig: Record<string, unknown> = {};
  if (explicitConfig || env.VOICE_CONFIG || existsSync(absFile)) {
    if (!existsSync(absFile)) throw new Error(`Config file not found: ${absFile}`);
    Object.assign(fileConfig, jsonObject(absFile));
    Object.assign(defaults, fileConfig);
  }

  for (const [option, key] of Object.entries(fields)) {
    if (option === "target" || option === "tools-config") continue;
    const envValue = env[`VOICE_${option.toUpperCase().replace(/-/g, "_")}`];
    if (envValue !== undefined) defaults[key] = envValue;
    if (cli[option] !== undefined) defaults[key] = cli[option];
  }

  const toolsConfig = toolsConfigPath(
    cli["tools-config"],
    env.VOICE_TOOLS_CONFIG,
    fileConfig.toolsConfig,
    absFile
  );

  const engine = scalar(defaults.engine, "engine").toLowerCase();
  const modelProvided =
    fileConfig.model !== undefined || env.VOICE_MODEL !== undefined || cli.model !== undefined;
  const model = scalar(defaults.model, "model").trim() || "whisper-1";
  const endpointRaw =
    defaults.endpoint == null ? "" : scalar(defaults.endpoint, "endpoint").trim();
  let endpoint: string | undefined;
  if (endpointRaw) {
    let parsed: URL;
    try {
      parsed = new URL(endpointRaw);
    } catch {
      throw new ValidationError(
        "--endpoint must be an absolute http(s) URL, e.g. http://localhost:8080"
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ValidationError("--endpoint must use the http or https protocol");
    }
    endpoint = endpointRaw;
  }
  const apiKeyRaw = defaults.apiKey == null ? "" : scalar(defaults.apiKey, "apiKey").trim();
  const output = scalar(defaults.output, "output").toLowerCase();
  const pasteKeys = scalar(defaults.pasteKeys, "pasteKeys").toLowerCase();
  const hotkey = scalar(defaults.hotkey, "hotkey");
  const mode = scalar(defaults.mode, "mode").toLowerCase();
  const language = scalar(defaults.language, "language").toLowerCase();
  const backendChoice = scalar(defaults.backend, "backend");
  const backend =
    backendChoice === "auto"
      ? platform === "darwin"
        ? "avfoundation"
        : platform === "win32"
          ? "dshow"
          : "pulse"
      : backendChoice;
  const device = defaults.device == null ? "" : scalar(defaults.device, "device");
  const targetLock = flag(defaults.targetLock, "targetLock");
  const maxSeconds = Number(defaults.maxSeconds);
  const pasteDelayMs = Number(defaults.pasteDelayMs);
  const keywords = Array.isArray(defaults.keywords)
    ? defaults.keywords.map((keyword) => scalar(keyword, "keywords entry").trim())
    : scalar(defaults.keywords, "keywords")
        .split(",")
        .map((keyword) => keyword.trim());

  parseHotkey(hotkey);
  if (output === "tmux") {
    throw new Error(
      "The tmux output mode was removed: voice pastes into the focused window, so tmux is not required. Use --output active."
    );
  }
  if (output !== "active") throw new Error("--output must be active");
  if (!["auto", "ctrl+v", "ctrl+shift+v", "shift+insert"].includes(pasteKeys)) {
    throw new Error("--paste-keys must be auto, ctrl+v, ctrl+shift+v or shift+insert");
  }
  if (!["toggle", "hold"].includes(mode)) throw new Error("--mode must be toggle or hold");
  if (!ENGINE_IDS.includes(engine as EngineId)) {
    throw new ValidationError(
      `--engine must be one of: ${ENGINE_IDS.join(", ")}. Use \`decaf with-ai voice engines\` to inspect availability.`
    );
  }
  if (engine === "remote" && !endpoint) {
    throw new ValidationError(
      "engine=remote requires --endpoint (VOICE_ENDPOINT or the JSON \"endpoint\" key), e.g. http://localhost:8080"
    );
  }
  if (!supportedLanguages.includes(language)) throw new Error("Unsupported language");
  if (!["avfoundation", "pulse", "alsa", "dshow"].includes(backend))
    throw new Error("Unsupported backend");
  if (!Number.isInteger(maxSeconds) || maxSeconds < 2 || maxSeconds > 29)
    throw new Error("--max-seconds must be 2..29");
  if (!Number.isInteger(pasteDelayMs) || pasteDelayMs < 0 || pasteDelayMs > 10000) {
    throw new Error("--paste-delay-ms must be 0..10000");
  }

  return {
    engine: engine as EngineId,
    output: "active",
    pasteKeys: pasteKeys as PasteKeys,
    pasteDelayMs,
    hotkey,
    mode: mode as Mode,
    language: language === "auto" ? undefined : (language as Language),
    keywords: keywords.filter(Boolean),
    backend: backend as Backend,
    device: device || undefined,
    maxSeconds,
    targetLock,
    ...(toolsConfig ? { toolsConfig } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(engine === "remote" || modelProvided ? { model } : {}),
    ...(apiKeyRaw ? { apiKey: apiKeyRaw } : {}),
  };
}

/**
 * Human-readable option reference for the `voice` command: the full flag
 * list with defaults, the `VOICE_*` environment equivalents, the optional
 * dependency install step and paste-behaviour caveats. Kept alongside the
 * parser so the printed help and the accepted options stay in sync.
 */
export const help = `Voice dictation -- global hotkey into the focused application

decaf with-ai voice [options]
  --config voice.config.json      Optional JSON config file (loaded automatically if present)
  --engine native                 native|remote|voxtype|superwhisper (list details with: voice engines)
  --endpoint <url>                OpenAI-compatible endpoint, e.g. http://localhost:8080 (required for --engine remote)
  --model whisper-1               Remote transcription model (engine remote)
  --api-key <token>               Optional bearer token (never logged; argv is visible to ps and shell history -- prefer VOICE_API_KEY or JSON apiKey)
  --output active                 Paste into the focused app (the only output mode; tmux is not used)
  --target-lock                   Lock the paste target to the window focused at recording start (default)
  --no-target-lock                Paste into whichever window has focus when transcription finishes
  --paste-keys auto               Linux paste: auto|ctrl+v|ctrl+shift+v|shift+insert
  --paste-delay-ms 120            Delay before paste (0..10000)
  --hotkey Ctrl+Shift+Space       Global key combination
  --mode toggle                   toggle or hold
  --language en                   en,de,fr,es,it,nl,pl,auto
  --keywords Claude,Codex         Recognition vocabulary hints
  --backend auto                  auto|avfoundation|pulse|alsa|dshow
  --device DEVICE                 FFmpeg microphone input
  --max-seconds 29                Recording cap (2..29 seconds)
  --tools-config <file>           Optional JSON tool manifest enabling voice command routing

Env equivalents: VOICE_ENGINE, VOICE_OUTPUT, VOICE_HOTKEY, VOICE_MAX_SECONDS, VOICE_ENDPOINT,
VOICE_MODEL, VOICE_API_KEY, etc. VOICE_CONFIG sets a JSON path.
VOICE_TOOLS_CONFIG (or the "toolsConfig" JSON key) sets the tool manifest path.
Engines are interchangeable: native records locally with ffmpeg + Whistle, remote posts the
recording to an OpenAI-compatible /v1/audio/transcriptions endpoint, voxtype drives the
voxtype daemon, superwhisper drives the running macOS app. Run \`decaf with-ai voice engines\`
for availability and install guidance.
Local engines (native, voxtype, superwhisper) never make a network call: audio leaves the
machine only when --engine remote is explicitly selected. The remote engine requires an
endpoint; --model defaults to whisper-1 and --api-key is optional for local servers.
Prefer VOICE_API_KEY or the JSON "apiKey" key for the secret: --api-key keeps the
token in process argv (visible via ps) and in shell history. The key is never logged
and never echoed in error messages.
Optional dependencies: run \`npm run voice:install\` once before the first start.
Examples:
  decaf with-ai voice --engine remote --endpoint http://localhost:8080 --model whisper-1
  VOICE_API_KEY="$OPENAI_API_KEY" decaf with-ai voice --engine remote --endpoint https://api.openai.com
  decaf with-ai voice --engine voxtype
  decaf with-ai voice --engine superwhisper --hotkey Cmd+Shift+Space
  decaf with-ai voice --mode hold --hotkey Ctrl+Alt+F9
  decaf with-ai voice paste-demo --text "Hello from local dictation"

Active mode pastes into the app focused WHEN RECORDING STARTS (target lock, on by
default). If focus moved during dictation, the locked window is re-activated
before the paste; with --no-target-lock, or when the locked window closed or
could not be captured, it pastes into the app focused when transcription
finishes. It never presses Enter and replaces the system clipboard. The
 clipboard is cleared ~3 seconds after the paste so dictated transcripts do not
 linger in the clipboard history.

Tool routing is opt-in. Without --tools-config, VOICE_TOOLS_CONFIG or a
"toolsConfig" key in the JSON config, dictation is unchanged and the Needle
router is never loaded. With a manifest, the first routed utterance downloads
and loads the local Needle router (~35 MB); the selected transcription engine is
still the only speech-to-text model.
`;
