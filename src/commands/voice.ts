/**
 * Commander command module for `for-os voice`: declares the shared option
 * set, the `engines` and `paste-demo` subcommands, and wires the parsed
 * options into the voice configuration parser and dictation service.
 * @module for-os.commands.voice
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Command, Option } from "commander";
import { ValidationError } from "@decaf-ts/db-decorators";
import { parseConfig } from "../voice/config";
import {
  createEngine,
  createEngineContext,
  describeEngines,
  listEngines,
} from "../voice/engines";
import { pasteTranscript, validateOutput } from "../voice/output";
import { createRuntime } from "../voice/runtime";
import { runVoiceService } from "../voice/service";
import { acquireInstanceLock, type InstanceLock } from "../voice/service-lock";
import { RotatingLogWriter } from "../voice/service-log";
import {
  createServiceManager,
  formatServiceStatus,
  type VoiceServiceStatus,
} from "../voice/service-manager";
import { resolveServicePaths } from "../voice/service-paths";
import { prepareVoiceTools } from "../voice/tools-runtime";
import { createVoiceTray, withTrayState } from "../voice/tray";

/**
 * Commander option declarations shared by the `voice` command and its
 * `paste-demo` subcommand, paired with the CLI keys {@link parseConfig}
 * consumes. The list order is also the order in which options are replayed
 * to the config parser.
 */
const CONFIG_OPTIONS: Array<[string, string]> = [
  ["config", "config"],
  ["engine", "engine"],
  ["endpoint", "endpoint"],
  ["model", "model"],
  ["api-key", "apiKey"],
  ["output", "output"],
  ["target-lock", "targetLock"],
  ["paste-keys", "pasteKeys"],
  ["paste-delay-ms", "pasteDelayMs"],
  ["hotkey", "hotkey"],
  ["mode", "mode"],
  ["language", "language"],
  ["keywords", "keywords"],
  ["backend", "backend"],
  ["device", "device"],
  ["max-seconds", "maxSeconds"],
  ["tools-config", "toolsConfig"],
];

/**
 * Attaches the shared voice option set to a commander command.
 * @param {Command} command the command to extend
 * @return {Command} the same command with every voice option registered
 */
function addConfigOptions(command: Command): Command {
  return command
    .option("--config <file>", "JSON config file (defaults to ./voice.config.json when present)")
    .option("--engine <engine>", "voice-to-text engine: native, remote, voxtype or superwhisper")
    .option(
      "--endpoint <url>",
      "OpenAI-compatible transcription endpoint (required for --engine remote; http/https only)"
    )
    .option("--model <model>", "remote transcription model (default whisper-1)")
    .option(
      "--api-key <token>",
      'optional bearer token for the remote endpoint; prefer VOICE_API_KEY or the JSON "apiKey" key, since argv is visible to ps and shell history (never logged)'
    )
    .option("--output <mode>", "output mode (only 'active' is supported)")
    .option(
      "--target-lock",
      "lock the paste target to the window focused when recording starts (default)"
    )
    .option(
      "--no-target-lock",
      "paste into whichever window has focus when transcription finishes"
    )
    .option(
      "--paste-keys <keys>",
      "Linux paste shortcut: auto, ctrl+v, ctrl+shift+v or shift+insert"
    )
    .option("--paste-delay-ms <ms>", "delay before pasting (0..10000)")
    .option("--hotkey <combination>", "global key combination")
    .option("--mode <mode>", "toggle or hold")
    .option("--language <language>", "en, de, fr, es, it, nl, pl or auto")
    .option("--keywords <words>", "comma-separated recognition vocabulary hints")
    .option("--backend <backend>", "auto, avfoundation, pulse, alsa or dshow")
    .option("--device <device>", "FFmpeg microphone input")
    .option("--max-seconds <seconds>", "recording cap (2..29)")
    .option(
      "--tools-config <file>",
      "JSON tool manifest enabling voice command routing (also VOICE_TOOLS_CONFIG)"
    );
}

/**
 * Rebuilds `--option value` argv pairs for the options the user actually
 * passed to commander, so the parsed options can be re-fed through
 * {@link parseConfig}, which owns defaults, `VOICE_*` environment variables,
 * the JSON config file and validation.
 * @param {Record<string, unknown>} options commander's parsed options object
 * @return {string[]} argv array containing only the provided options
 */
function configArgv(options: Record<string, unknown>): string[] {
  const argv: string[] = [];
  for (const [option, key] of CONFIG_OPTIONS) {
    const value = options[key];
    if (value !== undefined) argv.push(`--${option}`, String(value));
  }
  return argv;
}

/**
 * Parses the commander options into a validated voice configuration.
 * @param {Record<string, unknown>} options commander's parsed options object
 * @return {Config | null} the resolved configuration, or null when help was
 * requested (`--help` short-circuits in the config parser)
 * @throws {Error} when an option value fails {@link parseConfig} validation
 */
function parseCommandConfig(options: Record<string, unknown>) {
  return parseConfig(configArgv(options), process.env);
}

/**
 * Help text appended after both commands' usage: explains the on-demand
 * optional dependencies (`npm run voice:install`), the required system tools
 * (ffmpeg, plus xclip/xdotool on Linux X11 or pbcopy/osascript on macOS),
 * the paste-target locking semantics (locked to the window focused at
 * recording start and re-activated before the paste, with the
 * focused-at-finish fallback for `--no-target-lock` and degraded targets),
 * and clarifies that tmux is neither used nor required.
 */
const HELP_TRAILER = `
Engines are interchangeable. Select one with --engine, VOICE_ENGINE or the
"engine" key in the JSON config. Inspect availability and install guidance with:

  decaf with-ai voice engines

The remote engine posts recordings to an OpenAI-compatible endpoint. Set it with
--endpoint, VOICE_ENDPOINT or the "endpoint" JSON key (http/https only). --model
defaults to whisper-1. The optional key is sent as "Authorization: Bearer" and is
never logged or echoed in errors; prefer VOICE_API_KEY or the JSON "apiKey" key,
because --api-key keeps the token in process argv (visible via ps) and shell history.

  decaf with-ai voice --engine remote --endpoint http://localhost:8080

Local engines (native, voxtype, superwhisper) never make a network call. Audio
leaves the machine only when the remote engine is explicitly selected.

Optional runtime dependencies are installed on demand and are never part of the
package dependencies:

  npm run voice:install              # native engine: cactus-needle + uiohook-napi, installed with --no-save
  npm run voice:engine:voxtype       # print per-OS voxtype install guidance (system package)
  npm run voice:engine:superwhisper  # download, checksum-verify and install the Superwhisper CLI (macOS only)

Tool routing is opt-in: pass --tools-config <file>, set VOICE_TOOLS_CONFIG or
add a "toolsConfig" key to the JSON config. Without a manifest, dictation is
unchanged and the Needle router is never loaded. A configured manifest is
validated before the hotkey loop starts; the first routed utterance downloads
and loads the local Needle router (~35 MB), while the selected engine remains
the only speech-to-text model. Configure only trusted tool modules: they run
with this process's OS permissions.

System tools: ffmpeg, plus xclip and xdotool on Linux X11, pbcopy/osascript on
macOS, or PowerShell on Windows. Paste targets the window focused at recording
start (--target-lock, the default); if focus moved during dictation the locked
window is re-activated before the paste. --no-target-lock pastes into whichever
window has focus when transcription finishes, and a closed or unreachable target
falls back to that focused window with a warning. The only deliberate exception
to "never changes focus" is restoring the locked target. tmux is not used and
not required: the audio recorder, model and hotkey listener all boot from this
TypeScript command, and output goes through the OS clipboard instead of a tmux
pane.
`;

/**
 * Help text for the managed-service subcommands (`voice service ...`).
 */
const SERVICE_HELP_TRAILER = `
Service mode keeps the voice process resident between dictations, starts it at
login and restarts it after a crash. It runs the same \`for-os voice\` command
with a 0600 configuration snapshot written at install time.

  for-os voice service install [voice options]   install + enable at login
  for-os voice service start                     start now
  for-os voice service status                     installed/running/PID/engine
  for-os voice service stop                       graceful SIGTERM stop
  for-os voice service uninstall                  remove the unit and snapshot

The unit never contains --api-key: a remote engine key is read from VOICE_API_KEY
or the JSON "apiKey", and the installed snapshot holding it is written 0600.
Linux needs systemd --user; without it the command fails with the nohup fallback.
Managed service mode is not implemented on Windows; the command prints explicit
guidance instead of silently doing nothing.
`;

/**
 * Whether the current invocation should take the single-instance lock. The
 * lock is skipped under the test runner (parallel suites cannot share one
 * per-user PID file) and when `VOICE_DISABLE_INSTANCE_LOCK=1` is set.
 * @param {NodeJS.ProcessEnv} env environment to inspect
 * @return {boolean} true when a real process should guard the hotkey
 */
function shouldAcquireInstanceLock(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VOICE_DISABLE_INSTANCE_LOCK === "1") return false;
  return env.NODE_ENV !== "test" && env.JEST_WORKER_ID === undefined;
}

/**
 * Takes the per-user single-instance lock so a second service or manual run
 * exits with a clear message instead of double-hooking the global hotkey.
 * @param {NodeJS.Platform} platform platform whose layout is used
 * @param {NodeJS.ProcessEnv} env environment whose state directory is used
 * @return {InstanceLock | undefined} the held lock, or undefined when disabled
 */
function acquireVoiceLock(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): InstanceLock | undefined {
  if (!shouldAcquireInstanceLock(env)) return undefined;
  const paths = resolveServicePaths(platform, env);
  return acquireInstanceLock({ pidFile: paths.pidFile });
}

/**
 * Routes console output to the rotating service log when the unit passes
 * `--service-log`; foreground runs are unaffected.
 * @param {string | undefined} logFile configured log path
 * @return {function(): void|undefined} console restore function, when active
 */
function installServiceLogging(logFile: string | undefined): (() => void) | undefined {
  if (!logFile) return undefined;
  return new RotatingLogWriter(logFile).redirectConsole();
}

/**
 * Records the process exit for `service status` when running as the managed
 * service. Best-effort: a failed write never affects shutdown.
 * @param {string} lastExitFile absolute last-exit record path
 * @param {number | null} code process exit code
 */
function writeLastExit(lastExitFile: string, code: number | null): void {
  try {
    mkdirSync(dirname(lastExitFile), { recursive: true, mode: 0o700 });
    writeFileSync(lastExitFile, `${JSON.stringify({ code, at: Date.now() })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Status reporting degrades to "unknown"; shutdown must not fail.
  }
}

/**
 * Builds the `voice service` command group: `install`, `uninstall`, `start`,
 * `stop` and `status`. Each subcommand constructs a fresh
 * {@link createServiceManager} so it picks up the current platform layout.
 * @return {Command} the service command with all lifecycle subcommands
 */
function serviceCommand(): Command {
  const command = new Command("service")
    .description("install and control the per-user background voice service")
    .addHelpText("after", SERVICE_HELP_TRAILER);

  command.addCommand(
    addConfigOptions(
      new Command("install").description("install the per-user service and enable it at login")
    )
      .addHelpText("after", SERVICE_HELP_TRAILER)
      .action(async (options: Record<string, unknown>) => {
        if (options.apiKey !== undefined) {
          throw new ValidationError(
            'Refusing to install with --api-key on the command line. Use VOICE_API_KEY or the JSON "apiKey" key: the installer writes a 0600 snapshot, and the unit file and process argv never carry the key.'
          );
        }
        const config = parseCommandConfig(options);
        if (!config) return;
        console.log(await createServiceManager().install(config));
      })
  );

  command.addCommand(
    new Command("uninstall")
      .description("stop and remove the per-user service")
      .addHelpText("after", SERVICE_HELP_TRAILER)
      .action(async () => {
        console.log(await createServiceManager().uninstall());
      })
  );

  command.addCommand(
    new Command("start")
      .description("start the installed service")
      .addHelpText("after", SERVICE_HELP_TRAILER)
      .action(async () => {
        console.log(await createServiceManager().start());
      })
  );

  command.addCommand(
    new Command("stop")
      .description("stop the running service gracefully")
      .addHelpText("after", SERVICE_HELP_TRAILER)
      .action(async () => {
        console.log(await createServiceManager().stop());
      })
  );

  command.addCommand(
    new Command("status")
      .description("report installed/running/PID/engine/last exit without loading a model")
      .addHelpText("after", SERVICE_HELP_TRAILER)
      .action(async () => {
        const status: VoiceServiceStatus = await createServiceManager().status();
        console.log(formatServiceStatus(status));
      })
  );

  return command;
}

/**
 * `decaf with-ai voice` — local voice-to-text dictation from a global
 * hotkey: it records microphone audio with FFmpeg, transcribes it locally
 * with the Whistle model (cactus-needle), and pastes the resulting single
 * line into the paste-target window. By default (`--target-lock`) that
 * window is locked to the one focused when recording starts and
 * re-activated before the paste — the only deliberate exception to "never
 * changes focus". With `--no-target-lock`, or when the locked window
 * closed or could not be captured, the paste goes into whichever window
 * has keyboard focus when transcription finishes. It never presses Enter.
 *
 * The root command and its `paste-demo` subcommand share one option set,
 * declared twice through {@link addConfigOptions} so each entry point can
 * be configured independently. Both hand the raw options to
 * {@link parseConfig}, which resolves defaults, the JSON config file and
 * `VOICE_*` environment variables before validation. `paste-demo` skips the
 * microphone and model entirely and pastes the literal `--text` value; it
 * accepts the shared `--target-lock` option but stays capture-semantic-free
 * (no recording window to lock).
 *
 * The optional runtime dependencies (`cactus-needle`, `uiohook-napi`) are
 * resolved on demand by the voice service and are never package
 * dependencies — `npm run voice:install` installs them with `--no-save`.
 * Tool routing stays off unless `--tools-config`, `VOICE_TOOLS_CONFIG` or the
 * JSON `toolsConfig` key names a manifest; a configured manifest is loaded
 * and validated before the hotkey loop starts, and the Needle router itself
 * is only constructed lazily from that validated tool set.
 *
 * The recording indicator is run-scoped: each invocation creates the tray,
 * disposes it in a `finally` block, and keeps dictating with a no-op tray when
 * creation degrades (missing optional package or host).
 * @return {Command} the voice command, with the `paste-demo` subcommand attached
 * @memberOf module:for-os.commands.voice
 */
export function voiceCommand(): Command {
  const command = addConfigOptions(
    new Command()
      .name("voice")
      .description(
        "local voice-to-text dictation from a global hotkey, pasted into the window focused when recording starts"
      )
      // Flags after the `paste-demo` positional are parsed by the subcommand
      // instead of being consumed by this root command's shared option set.
      .enablePositionalOptions()
  )
    // Internal flag the installed unit/plist passes so the managed process
    // owns a size-rotated log; it is hidden from user-facing help.
    .addOption(new Option("--service-log <file>").hideHelp())
    .addHelpText("after", HELP_TRAILER)
    .action(async (options: Record<string, unknown>) => {
      const serviceLog =
        typeof options.serviceLog === "string" ? options.serviceLog : undefined;
      const restoreConsole = installServiceLogging(serviceLog);
      const runtime = createRuntime();
      if (serviceLog) {
        const paths = resolveServicePaths(runtime.platform, runtime.env);
        process.once("exit", (code) => writeLastExit(paths.lastExitFile, code));
      }
      let lock: InstanceLock | undefined;
      try {
        const config = parseCommandConfig(options);
        if (!config) return;
        const preparedTools = await prepareVoiceTools(config);
        for (const diagnostic of preparedTools?.diagnostics ?? []) {
          console.error(`voice tools: ${diagnostic.message}`);
        }
        lock = acquireVoiceLock(runtime.platform, runtime.env);
        /**
         * Run-scoped tray: created per invocation, disposed in the `finally`
         * block, and already a no-op tray if creation degraded.
         */
        const tray = await createVoiceTray({ runtime });
        try {
          await runVoiceService(config, runtime.platform, runtime.env, {
            runtime,
            engine: withTrayState(createEngine(config.engine), tray),
            tools: preparedTools,
          });
        } finally {
          tray.dispose();
        }
      } finally {
        lock?.release();
        // In service mode keep console redirected so a startup failure caught
        // by the CLI still lands in the rotating log; foreground runs restore.
        if (!serviceLog) restoreConsole?.();
      }
    });

  command.addCommand(
    new Command("engines")
      .description("list voice-to-text engines, availability and install guidance")
      .addHelpText("after", HELP_TRAILER)
      .action(async () => {
        const config = parseConfig([], process.env);
        if (!config) return;
        const listings = await listEngines(createEngineContext(config));
        console.log(describeEngines(listings));
      })
  );

  command.addCommand(
    addConfigOptions(
      new Command("paste-demo")
        .description("paste literal text into the focused window without microphone or model")
        .requiredOption("--text <text>", "text to paste")
    )
      .addHelpText("after", HELP_TRAILER)
      .action(async (options: Record<string, unknown>) => {
        const text = options.text;
        if (typeof text !== "string" || !text) {
          throw new Error("--text is required");
        }
        const config = parseCommandConfig(options);
        if (!config) return;
        validateOutput(config);
        console.log(
          `Pasting into the focused window in ${config.pasteDelayMs} ms. Focus a writable field now.`
        );
        try {
          await pasteTranscript(text, config);
          console.log("Paste triggered; Enter was not sent.");
        } catch (error) {
          console.error("Paste failed:", error);
          process.exitCode = 1;
        }
      })
  );

  command.addCommand(serviceCommand());

  return command;
}
