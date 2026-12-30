[![Banner](./workdocs/assets/decaf-logo.svg)](https://decaf-ts.github.io/for-os/)
## for-os

Native operating-system bridges for Decaf.ts: a Rust system tray and desktop
notification addon exposed to TypeScript, with runtime icon switching,
notification timers, and JavaScript button mapping.


![Licence](https://img.shields.io/github/license/decaf-ts/for-os.svg?style=plastic)
![GitHub language count](https://img.shields.io/github/languages/count/decaf-ts/for-os?style=plastic)
![GitHub top language](https://img.shields.io/github/languages/top/decaf-ts/for-os?style=plastic)

[![Build & Test](https://github.com/decaf-ts/for-os/actions/workflows/jest-coverage.yaml/badge.svg?event=pull_request)](https://github.com/decaf-ts/for-os/actions/workflows/jest-coverage.yaml)
[![CodeQL](https://github.com/decaf-ts/for-os/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/decaf-ts/for-os/actions/workflows/codeql-analysis.yml)[![Snyk Analysis](https://github.com/decaf-ts/for-os/actions/workflows/snyk-analysis.yaml/badge.svg)](https://github.com/decaf-ts/for-os/actions/workflows/snyk-analysis.yaml)
[![Release](https://github.com/decaf-ts/for-os/actions/workflows/release-on-merge-pr.yml/badge.svg?event=pull_request)](https://github.com/decaf-ts/for-os/actions/workflows/release-on-merge-pr.yml)

![Open Issues](https://img.shields.io/github/issues/decaf-ts/for-os.svg)
![Closed Issues](https://img.shields.io/github/issues-closed/decaf-ts/for-os.svg)
![Pull Requests](https://img.shields.io/github/issues-pr-closed/decaf-ts/for-os.svg)
![Maintained](https://img.shields.io/badge/Maintained%3F-yes-green.svg)

![Forks](https://img.shields.io/github/forks/decaf-ts/for-os.svg)
![Stars](https://img.shields.io/github/stars/decaf-ts/for-os.svg)
![Watchers](https://img.shields.io/github/watchers/decaf-ts/for-os.svg)

![Node Version](https://img.shields.io/badge/dynamic/json.svg?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdecaf-ts%2Ffor-os%2Fmaster%2Fpackage.json&label=Node&query=$.engines.node&colorB=blue)
![NPM Version](https://img.shields.io/badge/dynamic/json.svg?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdecaf-ts%2Ffor-os%2Fmaster%2Fpackage.json&label=NPM&query=$.engines.npm&colorB=purple)

Documentation [here](https://decaf-ts.github.io/for-os/), Test results [here](https://decaf-ts.github.io/for-os/workdocs/reports/html/test-report.html) and Coverage [here](https://decaf-ts.github.io/for-os/workdocs/reports/coverage/lcov-report/index.html)



### Description

`@decaf-ts/for-os` gives Node.js and TypeScript applications a small,
auditable bridge to the desktop:

- **System tray** — icon, tooltip, macOS title, and a menu whose entries call
  JavaScript handlers. The icon can be replaced at runtime from a file path,
  base64 string, byte buffer, or raw RGBA pixels.
- **Desktop notifications** — title/body, an auto-dismiss timer, and action
  buttons mapped to JavaScript callbacks. Button delivery is native on Linux
  (`notify-send --wait`); macOS and Windows render a plain notification.
- **Voice dictation** — a voice-to-text `for-os voice` command and an
  importable `@decaf-ts/for-os/voice` module. It records microphone audio with
  `ffmpeg`, transcribes it with the local Whistle model (`cactus-needle`), an
  OpenAI-compatible `/v1/audio/transcriptions` endpoint (`remote`), the
  external `voxtype` daemon, or the macOS Superwhisper app, and pastes the
  transcript into the focused window, with an optional system-tray recording
  indicator. `for-os voice service install|uninstall|start|stop|status`
  registers the same command as a per-user launchd LaunchAgent or `systemd
  --user` unit that auto-starts at login, stays warm between dictations and
  restarts after a crash, with a single-instance guard, a size-rotated log and
  a `0600` configuration snapshot that keeps any remote API key out of the unit
  file, process argv and logs. The local engines never make a network call; audio
  leaves the machine only when the `remote` engine is explicitly selected.
- **Rust core** — the `native/tray-icon-node` crate is a vendored copy of
  [`nglmercer/tray-icon-node`](https://github.com/nglmercer/tray-icon-node) at
  commit `cb91e86184ed8612bcdee904277b4d5e78d966c3`, extended with the
  notification-action bridge, notification timers, and configurable buttons.
  It is built from the pinned source at install time; no prebuilt binary is
  downloaded.

The TypeScript layer never shells out to `notify-send` or PowerShell itself:
all OS commands live in the Rust crate, and every failure is reported through
the Decaf error hierarchy.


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
- **`VERSION` shows `1.2.0`.** The placeholder is replaced during the build; use a built
  artifact or the `for-os --version` output from a published package.


### Native Bridges

Everything in this section is exported from `@decaf-ts/for-os`.

#### Source provenance

| Concern | Location |
| --- | --- |
| System-tray Rust crate | `native/tray-icon-node` (vendored from `nglmercer/tray-icon-node` at `cb91e86184ed8612bcdee904277b4d5e78d966c3`, package `0.1.2`) |
| OS-notification native bridge | `native/tray-icon-node/src/lib.rs` — ported from `with-ai/vendor/tray-icon-node/src/lib.rs` (`show_notification`, `show_appointment_notification`, `poll_notification_actions`) |
| with-ai JS fallback notification helper | `with-ai/src/cli/appointments/notify.ts` — **not ported**; it duplicated `osascript`/`notify-send`/PowerShell calls outside Rust, which this package deliberately centralizes in the crate |
| Source pin | `native/tray-icon-node/source-manifest.json` (SHA-512 of every source file and the canonical tree digest) |
| Build output pin | `native/tray-icon-node/build-manifest.json` (target triple, cargo/rustc versions, built binary SHA-512) |
| Build scripts | `scripts/for-os-{init,build,install,integration,integrity}.mjs`, shared in `scripts/lib/native.mjs` |
| Rust tests | `cargo test --locked --manifest-path native/tray-icon-node/Cargo.toml` (`npm run for-os:test:rust`) |

#### System tray

```ts
import { TrayIcon } from "@decaf-ts/for-os";

const tray = TrayIcon.create({
  icon: "/path/to/icon.png",        // or { base64 }, { bytes }, { png }, { rgba, width, height }
  tooltip: "My application",
  title: "my-app",                  // macOS only
  menu: [
    { id: "open", label: "Open", onClick: () => openWindow() },
    { id: "sync", label: "Sync", enabled: false },
    { id: "auto", label: "Automatic", checkable: true, checked: true },
    { separator: true, id: "sep", label: "" },
    { id: "quit", label: "Quit" },
  ],
  onEvent: (event) => console.log(event.eventType, event.x, event.y),
});

tray.on("open", () => openWindow());
tray.setIcon({ base64: activePngBase64 });   // runtime icon switching
tray.setTooltip("Working…");
tray.updateMenuItem("sync", { enabled: true, label: "Sync now" });
tray.toggleMenuItem("auto");
tray.close();
```

- `TrayIcon.create` throws `NativeModuleUnavailableError` (missing addon) or
  `TrayError` (native failure). `TrayIcon.tryCreate` returns `undefined`
  instead.
- The native event pump runs every 100 ms (`pollIntervalMs`) and is unref'd.
  `tray.poll()` drains menu events synchronously, which is useful in tests.
- `close()` is idempotent and removes the temporary icon files.
- `TRAY_ICON_BASE64.idle` / `.active` are embedded 16×16 PNG examples for
  dynamic-icon smoke checks.
- Icon decoding accepts PNG and JPEG input only; other formats are rejected as
  unsupported. Icons are limited to 4096px per side — the limit is checked on
  the encoded image header before decoding (with decoder limits as defense in
  depth) and on raw `rgba` dimensions, so oversized or zero-dimension icons
  fail with a dimension error instead of allocating memory for them.

#### Notifications

```ts
import { NotificationCenter } from "@decaf-ts/for-os";

const center = new NotificationCenter();
center.registerAction("accept", () => acceptAppointment());

const notification = center.notify({
  title: "New appointment",
  body: "Accept or review the appointment?",
  timeoutMs: 8_000,                 // 0 disables the timer
  buttons: [
    { id: "accept", label: "Accept" },
    { id: "see", label: "See", onClick: () => openAppointment() },
  ],
  onDismiss: (reason) => console.log("dismissed", reason),
});

notification.onAction((id) => console.log("callback handled", id));
```

- `timeoutMs` is passed to the native notification service. Linux requests
  `notify-send --expire-time`; Windows keeps its notification host alive until
  the requested deadline or a close/click event. The OS may override popup
  lifetime; macOS always uses its system dismissal policy. The bridge also
  tracks positive timeouts locally and reports `onDismiss("timer")` on expiry.
- `timeoutMs: 0` disables local expiry and is forwarded unchanged. Linux requests
  `--expire-time=0` (never expire); Windows waits for a native close/click event
  without a bridge deadline. The operating system still controls visibility.
- `dismiss()` marks the notification dismissed and reports `"manual"`. There is
  no portable API to close an already-visible OS notification, so this is
  bookkeeping, not a remote control.
- Action buttons are native on Linux. `notify-send --wait` blocks a Rust
  worker thread and the activated button id is queued to
  `pollNotificationActions()`. macOS and Windows show a plain notification;
  put equivalent actions in the tray menu there.
- The action id returned by the service is matched against global
  `registerAction` handlers, the notification's `onAction`, and each button's
  `onClick`, in that order. An id that matches no live notification only reaches
  global handlers; it never falls through to the most recent notification's
  callbacks. The reserved `default` body-click id maps to the first button of the
  notification that owns it.
- A notification is pruned from the centre's records when it is dismissed
  (`timeoutMs` timer or `dismiss()`), so its handlers no longer resolve.
- `notifyAppointment` uses the native Accept/See action set and normalizes the
  service's reserved `default` action to `see`.

#### Platform support

| Feature | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Tray icon, tooltip, title, menu, events | yes | yes | yes |
| Runtime icon switching | yes | yes | yes |
| Notification title/body | yes (`notify-send`) | yes (`osascript`) | yes (PowerShell balloon) |
| Notification auto-dismiss timer | yes | system default | yes |
| Notification action buttons → JS | yes (`notify-send --wait`) | no | no |

The npm package bundles Linux x64/ARM64 (glibc), macOS x64/ARM64, and Windows
x64/x86 binaries. Linux musl and Windows ARM64 are not release targets.

#### Scripts

| Script | Purpose |
| --- | --- |
| `npm run for-os:init` | Install the pinned Rust toolchain (1.100.0, bootstrapped with a checksum-verified rustup-init) + Linux native build libraries (or report the exact manual commands where installation is not permitted), then build and materialize the addon |
| `npm run for-os:init:check` | Report host readiness without mutating anything |
| `npm run for-os:build` | `cargo build --release --locked` from the pinned source and write `build-manifest.json` |
| `npm run for-os:build:check` | Verify the source pin and report the existing build |
| `npm run for-os:install` | Materialize the bundled addon; build from source as a fallback |
| `npm run for-os:install:required` | Same, but fail when the native build cannot run |
| `npm run for-os:package:check` | Verify that all release target binaries are present |
| `npm run for-os:integrity:record` | Re-pin the native source tree (security-relevant; review the diff) |
| `npm run for-os:integrity:check` | Verify the source tree against the pin |
| `npm run for-os:test:rust` | Rust unit tests (notification argument/timer/action contract and tray conversions) |
| `npm run for-os:integration` | Interactive real-tray check: runtime icon switch, notification button, menu actions |
| `npm run for-os:smoke` | Non-interactive tray create → icon switch → timed notification → close |
| `npm run for-os:buttons` | Sends an actionable notification and waits for a JavaScript button callback |

`postinstall` runs `scripts/for-os-install.mjs` and materializes the matching
bundled addon under the package and, when npm reports an `INIT_CWD`, under that
project's `node_modules` as well. It attempts a local Rust build only if the
matching prebuilt binary is absent. The loader searches the current directory,
`INIT_CWD`, and the Node entrypoint's directory, and `FOR_OS_NATIVE_MODULE` can
pin an explicit path.

To exercise button mapping on a headless Linux host, run the integration check
with a notification daemon and trigger the notification body (the default
action is aliased to the first caller button):

```bash
dbus-run-session -- xvfb-run -a bash -c '\
  dunst & sleep 2; (sleep 2; dunstctl action 0) & \
  npm run for-os:buttons'
```

#### Continuous integration

This repository owns two workflows for its standalone CI:

- `for-os-native` builds and smoke-checks the Linux tray and notification
  addon on relevant pushes and pull requests, plus manual dispatch.
- `rust-audit` scans `native/tray-icon-node/Cargo.lock` against the RustSec
  advisory database on crate changes, weekly, and on demand. Vulnerabilities
  at/above low severity fail the job; unmaintained/unsound/notice advisories
  are report-only (`.github/rust-audit/audit.toml`).

These workflows run against this repository directly; they do not depend on a
copy in the umbrella repository.

#### Prerequisites

- Node.js >= 20 and npm >= 10.
- Pinned Rust toolchain 1.100.0 (`rustup`, `cargo`, `rustc`). A missing
  toolchain is bootstrapped by `for-os:init` with rustup-init 1.29.3,
  downloaded from the versioned rustup archive and verified against a
  hard-coded SHA-256 before execution — the installer is never piped from the
  network into a shell.
- Linux (Ubuntu/Debian): `build-essential pkg-config libgtk-3-dev
  libayatana-appindicator3-dev libglib2.0-dev libxdo-dev libx11-dev
  libnotify-bin`.
- macOS: Xcode command-line tools (`xcode-select --install`).
- Windows: Visual Studio Build Tools with **Desktop development with C++** and
  the MSVC Rust host toolchain.
- A graphical desktop session with a system-tray host and notification service
  for the real integration check. `--smoke` still needs a tray host and a
  notification daemon (for example `xvfb-run` plus `dunst`).

#### Security and integrity

- Release binaries are built from the audited source tree on target-matched
  runners; no third-party prebuilt addon is downloaded.
- `source-manifest.json` pins every source/wrapper file by SHA-512 and the
  canonical source digest. Every build script verifies it before compiling.
- `build-manifest.json` records the source digest, target triple, toolchain
  versions, and binary SHA-512; a build is reused only when all still match.
- The crate performs no network access, no environment reads, and no dynamic
  code loading. `unsafe` is confined to the upstream Win32 message-loop pump
  and the documented tray-icon handle `Send`/`Sync` impls.
- Notification text is passed to host commands as argument vectors, never
  through a shell; AppleScript and PowerShell values are escaped in Rust.
  `notify-send` arguments end option parsing with `--` before the title and body,
  so leading-dash text is delivered literally.
- Caller-supplied icon extensions are sanitized to an alphanumeric/dot suffix
  (capped at 16 characters) before the icon is materialized, and the resolved
  path is checked to stay inside the private icon directory.

#### Published package layout

- `files` publishes the compiled output `lib` (ESM at
  `lib/esm`, CommonJS at `lib/cjs`, declarations at `lib/types`), the
  `native/tray-icon-node` Rust sources (Cargo manifest and lockfile plus the
  NAPI-RS loader `index.js`/`index.d.ts`, all supported `.node` binaries, and
  their SHA-512 manifest), and the `scripts/` folder that `postinstall` runs.
  The release workflow builds each target on a matching runner, combines the
  binaries, and blocks publication if any target is missing.
- `exports` maps `.` to both module systems: ESM at `./lib/esm/index.js`
  with types `./lib/types/index.d.mts`, and CommonJS at `./lib/cjs/index.cjs`
  with types `./lib/types/index.d.cts`. `main`, `module`, and `types` mirror
  the same entry points.

#### Publishing and credential gates

- Publishing builds target binaries then publishes with npm trusted publishing.
- Release builds need the Rust toolchain and crates.io access; `Cargo.lock`
  pins the full crate closure. Consumers receive the compiled addon and do not
  need Rust or a native compiler. Linux runtime hosts still need GTK and
  AppIndicator runtime libraries, plus `notify-send` for notifications.


### Related

- [`@decaf-ts/core`](https://github.com/decaf-ts/core) — persistence, services, and adapters.
- [`@decaf-ts/logging`](https://github.com/decaf-ts/logging) — the Decaf logger and error hierarchy.
- [`@decaf-ts/db-decorators`](https://github.com/decaf-ts/db-decorators) — the concrete Decaf error classes used by this package.
- [`nglmercer/tray-icon-node`](https://github.com/nglmercer/tray-icon-node) — upstream source of the vendored Rust tray crate.


### Social

[![LinkedIn](https://img.shields.io/badge/LinkedIn-0077B5?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/TiagoVenceslau/)




#### Languages

![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-000000?style=for-the-badge&logo=rust&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![NodeJS](https://img.shields.io/badge/Node.js-43853D?style=for-the-badge&logo=node.js&logoColor=white)

## Getting help

If you have bug reports, questions or suggestions, please [create a new issue](https://github.com/decaf-ts/for-os/issues/new/choose).

## Contributing

I am grateful for any contributions made to this project. Please read [this](./workdocs/tutorials/Contributing.md) to get started.

## Supporting

The first and easiest way you can support it is by [Contributing](./workdocs/tutorials/Contributing.md). Even just finding a typo in the documentation is important.

Financial support is always welcome and helps keep both me and the project alive and healthy.

So if you can, if this project in any way. either by learning something or simply by helping you save precious time, please consider donating.

## License

This project is licensed under the [Mozilla Public License 2.0 (MPL-2.0)](./LICENSE.md).

By developers, for developers...

