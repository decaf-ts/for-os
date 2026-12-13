#!/usr/bin/env node

/**
 * Executable entry point of the `for-os` CLI: builds the root `for-os`
 * program and registers the first-party command modules, currently the
 * local voice-to-text dictation command. The build pipeline adds this
 * script's shebang to the compiled bin output.
 * @module for-os/bin/cli
 */
import { Command } from "commander";
import { voiceCommand } from "../commands/voice";

const forOs = new Command()
  .name("for-os")
  .description(
    "Native operating-system bridges for Decaf.ts: system tray, desktop notifications and local voice-to-text dictation"
  )
  // Parse options per nested command so `voice service install --api-key ...`
  // reaches the install command (which refuses it) instead of being consumed
  // by an ancestor command's shared option set.
  .enablePositionalOptions();

// Local voice-to-text dictation from a global hotkey (see commands/voice.ts).
forOs.addCommand(voiceCommand());

// Files in src/bin receive a Node shebang during the package build.
void forOs.parseAsync(process.argv).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
