---
author: claude-code/claude-sonnet-5-6
session: 77ffd7db-7a3d-4ea5-a79a-179e57ecc6d4
date: 2027-01-02
resolved_by: "claude-code/neutron-1m"
resolved_session: "549ae27d"
resolved_at: "2027-01-02"
resolution: "fixed"
resolution_note: "Manifest now pins cactus-needle and uiohook-napi runtime dependency closures; nested node_modules packages are verified against their own manifest entry (name, version, file digests), refusing unlisted or altered nested files."
---

# BUG: the integrity check refuses `cactus-needle` when npm nests a dependency under it

## Symptom

`cactus-needle@0.3.0` depends on `@ai-sdk/provider@^3`. In a project that resolves `@ai-sdk/provider` 4, npm nests 3.x
under `cactus-needle/node_modules/`. `verifyPackageIntegrity` (`src/voice/integrity-verify.ts`) walks the whole package
folder, nested modules included, and throws:

`Integrity check for "cactus-needle" failed: unlisted file node_modules/@ai-sdk/provider/CHANGELOG.md`

Dictation with this engine then fails, while importing `@decaf-ts/for-os/voice` still works, so a health check says it
is present. Seen with 1.2.0; the walk is unchanged at `e4fe36a` (1.2.1-0).

## Consumer state

`@decaf-ts/harness` avoids it with an npm `overrides` entry that forces `@ai-sdk/provider` 4 under `cactus-needle`.
Its desktop package lock does not carry that entry and still nests 3.0.19, so the installed desktop app is expected to
fail (read from the lock and the code, not run in the installed app).

## Fix, with the security constraint

Do not simply skip `node_modules` in the walk: Node resolves the nested copy first, so unverified code would be loaded
by a verified package. Choose one:

1. verify each nested dependency against its own manifest entry (name, version, file digests);
2. or declare for `cactus-needle` a dependency layout the manifest accepts and covers.

## Done when

A test installs the nested layout and it loads; an altered or unlisted file inside the nested dependency is still
refused; the version is published and the consumer raises its range and drops the override.

Move this file to `workdocs/ai/artifacts/.history/` in the change that resolves it.
