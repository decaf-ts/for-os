# Changelog

Newest first. This package has no specification domain record; entries cite the
Paperclip ticket identifiers carried by the corresponding commit subjects
(`JIRA_ENABLED=false`).

## v1.1.1 (unreleased — prepared 2026-12-13)

### New Features

*   **SAA-4330**: Moved voice-to-text into `for-os` as the `for-os voice` CLI,
    added the public `@decaf-ts/for-os/voice` subpath export (ESM/CJS/types and
    the `jsr.json` `./voice` export), and included the remote transcription
    engine and per-user service mode.

### Fixed Bugs

*   **SAA-4468**: Bounded the remote engine's HTTP response and transcript size
    and steered `--api-key` to environment/config instead of the command line.

### Maintenance

*   **DECAF-895**: Relicensed the package and native tray asset, decoupled
    documentation publishing from GitHub Pages, and switched docs publishing to
    a per-attempt artifact.

### Breaking Changes

None. `1.1.1` is a backward-compatible patch on `1.1.0`; `./voice` is additive.
