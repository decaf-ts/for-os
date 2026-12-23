### How to Use

- [Native bridge reference](./workdocs/8-Native-Bridges.md)
- [Initial Setup](./workdocs/tutorials/For%20Developers.md#_initial_setup_)
- [Installation](./workdocs/tutorials/For%20Developers.md#installation)
- [Scripts](./workdocs/tutorials/For%20Developers.md#scripts)
- [Testing](./workdocs/tutorials/For%20Developers.md#testing)
- [Publishing](./workdocs/tutorials/For%20Developers.md#publishing)

Install the package and build the native addon:

```bash
npm install @decaf-ts/for-os
npm run for-os:init       # Rust toolchain + platform native build deps + addon
```

Use a tray whose icon changes at runtime and whose menu calls JavaScript:

```ts
import { TrayIcon, TRAY_ICON_BASE64 } from "@decaf-ts/for-os";

const tray = TrayIcon.create({
  icon: { base64: TRAY_ICON_BASE64.idle },
  tooltip: "My application",
  menu: [
    { id: "open", label: "Open" },
    { id: "pause", label: "Pause", checkable: true },
    { separator: true, id: "sep", label: "" },
    { id: "quit", label: "Quit" },
  ],
});

tray.on("open", () => (tray.setIcon({ base64: TRAY_ICON_BASE64.active }), openWindow()));
tray.on("pause", () => tray.toggleMenuItem("pause"));
tray.on("quit", () => tray.close());
```

Send a notification that auto-dismisses and maps a button to JavaScript:

```ts
import { NotificationCenter } from "@decaf-ts/for-os";

const notifications = new NotificationCenter();
notifications
  .registerAction("accept", () => acceptAppointment())
  .registerAction("see", () => openAppointment());

notifications.notify({
  title: "New appointment",
  body: "Accept or review the appointment?",
  timeoutMs: 8_000,
  buttons: [
    { id: "accept", label: "Accept" },
    { id: "see", label: "See" },
  ],
});
```

#### Voice dictation

The `for-os` binary exposes the voice-to-text dictation feature as a `voice`
subcommand. It records microphone audio with `ffmpeg` and transcribes it with
the local Whistle model (`cactus-needle`), an OpenAI-compatible remote
endpoint, the external `voxtype` daemon, or the macOS Superwhisper app, then
pastes the transcript into the focused window. A system-tray indicator mirrors
the recording state while the command runs.

```bash
npm run voice:install        # optional runtime deps: cactus-needle + uiohook-napi
for-os voice engines         # list engines, availability and install guidance
for-os voice                 # start dictation from the global hotkey
for-os voice --help          # full flag, env and config-file reference
```

Local engines (`native`, `voxtype`, `superwhisper`) never make a network call.
Audio leaves the machine only when `--engine remote` (or `VOICE_ENGINE=remote`,
or the JSON `engine` key) is explicitly selected.

##### Remote transcription endpoint

The `remote` engine posts each recording as multipart/form-data to
`POST {endpoint}/v1/audio/transcriptions` with `file`, `model`, `language` and
`response_format=json`. If the endpoint already ends in
`/v1/audio/transcriptions` it is used as-is. A missing or empty `text` in the
response is treated as an empty transcript. The engine requires `ffmpeg` for
capture but downloads no model.

```bash
# Local server (no API key)
for-os voice --engine remote --endpoint http://localhost:8080

# Hosted OpenAI-compatible API — keep the key out of argv
export VOICE_API_KEY="$OPENAI_API_KEY"   # or set "apiKey" in the JSON config
for-os voice --engine remote \
  --endpoint https://api.openai.com \
  --model whisper-1
```

Prefer `VOICE_API_KEY` or the JSON `apiKey` key over `--api-key`: command-line
arguments are visible to other processes through `ps` and are persisted in shell
history. `--api-key` is still accepted by the foreground command, but the key is
never logged or echoed, and `voice service install` refuses it outright (see
[Managed service mode](#managed-service-mode)).

| Setting | CLI flag | Environment | JSON key | Default |
| --- | --- | --- | --- | --- |
| Endpoint (required) | `--endpoint` | `VOICE_ENDPOINT` | `endpoint` | none |
| Model | `--model` | `VOICE_MODEL` | `model` | `whisper-1` |
| API key (optional) | `--api-key` | `VOICE_API_KEY` | `apiKey` | none |

Precedence is the same as every other voice key: defaults < JSON file <
`VOICE_*` < CLI. The endpoint must be an absolute `http`/`https` URL. The API
key is sent as `Authorization: Bearer` and is never logged or echoed in error
messages; an HTTP failure surfaces only the status and a bounded, redacted body
excerpt. `voice engines` probes `GET {base}/v1/models` with a short timeout and
reports an unreachable endpoint as unavailable instead of hanging.

Response handling is bounded so a hostile or misconfigured endpoint cannot
exhaust memory or flood the paste target. A declared `Content-Length` over
1 MiB (1,048,576 bytes) is rejected before the body is read; otherwise the
stream is cancelled once it reaches that cap. An accepted 2xx body that exceeds
the cap is rejected instead of parsed, and a successfully parsed transcript is
capped at 32,000 characters. These limits are fixed for the CLI; the importable
engine exposes `maxResponseBytes` and `maxTranscriptChars` overrides.

The same feature is importable as a headless module:

```ts
import {
  parseConfig,
  createEngine,
  runVoiceService,
  ENGINE_IDS,
  createRuntime,
} from "@decaf-ts/for-os/voice";

const config = parseConfig([], process.env); // defaults < JSON < VOICE_* < flags
const runtime = createRuntime();
await runVoiceService(config, runtime.platform, runtime.env, {
  runtime,
  engine: createEngine(config.engine),
});
```

`npm run voice:install` installs the optional dependencies without saving them
to `package.json`; `npm run voice:integrity:record` regenerates the checked-in
SHA-512 integrity manifest after a reviewed re-install.

##### Managed service mode

Foreground `for-os voice` is already one long-lived process: it loads the model
and hotkey listener once and stays warm between dictations. Managed service mode
makes that always-on across terminal closes, crashes and reboots by registering
a per-user unit that runs the same command:

```bash
for-os voice service install [voice options]   # install + enable at login
for-os voice service start                     # start now
for-os voice service status                     # installed/running/PID/engine/last exit (no model load)
for-os voice service stop                       # graceful SIGTERM stop
for-os voice service uninstall                  # remove the unit and snapshot
```

- **macOS** installs a launchd LaunchAgent (`RunAtLoad`, `KeepAlive` with
  `ThrottleInterval` backoff).
- **Linux** installs a `systemd --user` unit (`Restart=on-failure`). If systemd
  is not running, `install` fails with explicit guidance and the documented
  `nohup for-os voice ... &` fallback instead of doing nothing.
- **Windows** managed mode is not implemented; the command prints explicit
  startup-entry / Scheduled Task guidance and changes nothing.

The unit runs `for-os voice --config <snapshot> --service-log <log>`. The
installer writes the resolved configuration to a `0600` snapshot; **`--api-key`
is refused by `service install` and never appears in the unit file, process argv
or logs**, so a remote key must come from `VOICE_API_KEY` or the JSON `apiKey` (the
`0600` snapshot). `service status` reads only the snapshot, unit state, PID file
and last-exit record, so it never loads a second model. A per-user PID/lock file
refuses a second service or manual `for-os voice` run with a clear message
instead of double-hooking the global hotkey. The managed process writes a
size-rotated log (`~/.local/state/for-os/voice.log` on Linux,
`~/Library/Logs/for-os/voice.log` on macOS; rotated at 5 MiB with three
backups). Foreground `for-os voice` behavior is unchanged.

The managed lifecycle has a hermetic default suite plus an opt-in live run that
actually installs, starts, checks `status`, stops and uninstalls on the current
OS:

```bash
VOICE_LIVE_SERVICE=1 npx jest \
  --runTestsByPath tests/integration/voice/live-service.integration.test.ts \
  --runInBand
```

##### Live and integration tests

The default `npm run test:all` suite is hermetic: it exercises the remote engine
against an in-process `http.Server` stub and never reaches an external network.
Two opt-in live suites are skipped unless their environment variables are set.
They transcribe the checked-in fixture
`tests/integration/voice/fixtures/dictation.wav` (a short WAV) and assert a
non-empty transcript.

```bash
# Real local Whistle model: installs the optional package, downloads the model,
# then transcribes the fixture and records the model hash.
npm run voice:install
VOICE_LIVE_LOCAL=1 npx jest \
  --runTestsByPath tests/integration/voice/live-local.integration.test.ts \
  --runInBand

# Real OpenAI-compatible endpoint.
VOICE_LIVE_REMOTE=1 \
VOICE_LIVE_ENDPOINT=https://api.openai.com \
VOICE_LIVE_MODEL=whisper-1 \
VOICE_LIVE_API_KEY="$OPENAI_API_KEY" \
  npx jest \
    --runTestsByPath tests/integration/voice/live-remote.integration.test.ts \
    --runInBand
```

The `.github/workflows/voice-live.yml` workflow runs the live suites on a manual
dispatch, and nightly only when the `VOICE_LIVE_LOCAL` / `VOICE_LIVE_REMOTE`
repository variables are `true`; the remote suite needs the
`VOICE_LIVE_ENDPOINT`, `VOICE_LIVE_MODEL` and `VOICE_LIVE_API_KEY` secrets.

#### FAQ and known issues

- **Where do the tray/notification exports come from?** `TrayIcon`, `TRAY_ICON_BASE64`,
  `NotificationCenter`, the native loader/types/icons and errors are exported from the package
  root. Voice APIs are only available from `@decaf-ts/for-os/voice`; the `for-os` binary is
  `./lib/cjs/bin/cli.cjs`.
- **Install/build fails for the native addon.** `postinstall` runs the install script and builds
  the vendored Rust crate from source (no prebuilt binary is downloaded). Run
  `npm run for-os:init` (or `for-os:init:check`) to verify the Rust toolchain and platform build
  dependencies, or `npm run for-os:install:required` to require a build. `npm run build` alone
  does not build the native addon unless it is already present.
- **No tray icon or notification appears on Linux.** A graphical desktop/session bus is required
  and the addon must be built for the current platform. Use `npm run for-os:smoke` /
  `npm run for-os:buttons` to exercise tray and notification buttons.
- **Notification buttons do nothing on macOS/Windows.** Native action-button delivery is
  Linux-only (`notify-send --wait`); macOS and Windows show a plain notification. Use tray menu
  actions there.
- **Voice hotkey or recording does not start.** Run `npm run voice:install` to install the
  optional `cactus-needle` and `uiohook-napi` packages, build the package (`npm run build`),
  check `for-os voice engines` for availability, and ensure `ffmpeg` is on `PATH`. A second
  foreground/service instance is refused by the per-user lock file.
- **Where does the remote API key go in service mode?** `voice service install` refuses
  `--api-key`; use `VOICE_API_KEY` or `"apiKey"` in the JSON config (stored in the `0600`
  snapshot). Keys are never written to the unit file, argv or logs.
- **Managed service is unavailable on Windows.** `voice service install` prints startup-entry /
  Scheduled Task guidance and changes nothing. Linux requires a running user systemd; otherwise
  it fails with explicit `nohup for-os voice ... &` guidance.
- **`npm run test:all` does not call a real model or network.** The default suite is hermetic;
  local/remote live suites and the live service test are opt-in via `VOICE_LIVE_LOCAL=1`,
  `VOICE_LIVE_REMOTE=1`, or `VOICE_LIVE_SERVICE=1`.
- **`VERSION` shows `##VERSION##`.** The placeholder is replaced during the build; use a built
  artifact or the `for-os --version` output from a published package.
