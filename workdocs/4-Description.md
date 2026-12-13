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
