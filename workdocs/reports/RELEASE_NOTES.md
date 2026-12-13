# Release Notes — @decaf-ts/for-os 1.1.1

This patch publishes the shared voice tooling under the `for-os` package for the
first time, so downstream packages (notably `with-ai`) can depend on the
registry instead of a workspace `file:` link.

## Changes

### SAA-4330: Voice CLI and `@decaf-ts/for-os/voice` export
- **Description**: Voice-to-text now lives in `for-os` as the `for-os voice`
  CLI plus a public `./voice` subpath export (ESM, CJS and types; mirrored in
  `jsr.json`). It includes the engine registry (native, remote, SuperWhisper,
  voxtype), the shared FFmpeg capture path, the dictation service and
  per-user service mode.
- **Impact**: Consumers can `import ... from "@decaf-ts/for-os/voice"` and run
  `for-os voice ...` from the published package. Additive; no existing export
  changed.

### SAA-4468: Remote engine hardening
- **Description**: Bounded the remote transcription HTTP response and resulting
  transcript size, and steered `--api-key` to environment/config instead of the
  command line.
- **Impact**: Safer remote transcription path; no API break for existing config.

### DECAF-895: License and publishing maintenance
- **Description**: Relicensed the package and native tray asset, decoupled
  documentation publishing from GitHub Pages, and switched docs publication to a
  per-attempt artifact.
- **Impact**: Release-only infrastructure and license changes; no runtime API
  change.

## Upgrade Instructions

```bash
npm install @decaf-ts/for-os@^1.1.1
```

Then import the subpath (no workspace link required):

```ts
import { createEngine, listEngines } from "@decaf-ts/for-os/voice";
```

If `with-ai` previously resolved `@decaf-ts/for-os` through `file:../for-os`,
replace that dependency with `^1.1.1` and refresh the lockfile.

## Breaking Changes

None. `1.1.1` is a backward-compatible patch; the `./voice` export is additive
to the existing `"."` export.

## Vulnerabilities

See [DEPENDENCIES.md](./DEPENDENCIES.md). No known production vulnerabilities
were reported by `npm audit --omit=dev` at release preparation.

## Coverage

From the release-candidate test run (45 suites passed / 3 skipped; 612 tests
passed / 5 skipped):

| Category | Percentage |
| :--- | :--- |
| Statements | 91.43% |
| Branches | 83.58% |
| Functions | 86.74% |
| Lines | 93.14% |

The `voice` change also adds a public-entry smoke test
(`tests/unit/voice/public-surface.test.ts`) that exercises the barrel re-exports
so the coverage gate remains satisfied.
