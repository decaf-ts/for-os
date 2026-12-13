#!/usr/bin/env node
/**
 * Downloads the pinned Superwhisper CLI release (v0.2.0) from
 * `superultrainc/superwhisper-cli-release`, verifies the pinned SHA-256 digests
 * for tarball and checksums.txt, then installs to ~/.local/bin. Invoked by the
 * optional npm script `voice:engine:superwhisper`; macOS-gated (other platforms exit with guidance).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const process = globalThis.process;

export const SUPERWHISPER_VERSION = "v0.2.0";
export const SUPERWHISPER_ASSET = `superwhisper-${SUPERWHISPER_VERSION}-macos-universal.tar.gz`;
export const SUPERWHISPER_ASSET_SHA256 =
  "1ac70b9b0505b0b878799e9f9e4a3c273fdbded0486c532266253fbab6c7acb8";
export const SUPERWHISPER_CHECKSUMS_SHA256 =
  "e47990e10e1bf99b0b6cafe2d7f0314eba85a7e136d19b1df25f44a8b0dca780";
export const SUPERWHISPER_RELEASE_URL =
  `https://github.com/superultrainc/superwhisper-cli-release/releases/download/${SUPERWHISPER_VERSION}`;
export const SUPERWHISPER_CHECKSUMS = "checksums.txt";
export const SUPERWHISPER_BINARY = "superwhisper";
export const SUPERWHISPER_CONSENT =
  "Downloads the official Superwhisper CLI release from GitHub, verifies its SHA-256 checksum, and installs the binary to ~/.local/bin (macOS only).";

const HELP = `Usage: npm run voice:engine:superwhisper [-- --dry-run | --verify-only]

Downloads Superwhisper CLI ${SUPERWHISPER_VERSION}, verifies it against the
SHA-256 checksums pinned in this repository, and installs the binary to
~/.local/bin.

  --dry-run      print the download and install plan without touching the network
  --verify-only  download and verify the release checksums without installing
  --help         show this help`;

export function nonMacGuidance(platform) {
  if (platform === "darwin") return undefined;
  return "Superwhisper CLI is macOS-only; the app has no Linux build. Use --engine native or voxtype.";
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function download(url, destination) {
  execFileSync(
    "curl",
    ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--retry", "2", "--output", destination, url],
    { stdio: ["ignore", "ignore", "inherit"] }
  );
}

export function fetchRelease(directory) {
  const assetPath = join(directory, SUPERWHISPER_ASSET);
  const checksumsPath = join(directory, SUPERWHISPER_CHECKSUMS);
  download(`${SUPERWHISPER_RELEASE_URL}/${SUPERWHISPER_ASSET}`, assetPath);
  download(`${SUPERWHISPER_RELEASE_URL}/${SUPERWHISPER_CHECKSUMS}`, checksumsPath);
  return { assetPath, checksumsPath };
}

export function verifyRelease(directory) {
  const assetPath = join(directory, SUPERWHISPER_ASSET);
  const checksumsPath = join(directory, SUPERWHISPER_CHECKSUMS);
  const checksumsDigest = sha256File(checksumsPath);
  if (checksumsDigest !== SUPERWHISPER_CHECKSUMS_SHA256) {
    throw new Error(
      `checksums.txt SHA-256 mismatch: expected ${SUPERWHISPER_CHECKSUMS_SHA256}, got ${checksumsDigest}`
    );
  }
  execFileSync("shasum", ["-a", "256", "-c", SUPERWHISPER_CHECKSUMS], {
    cwd: directory,
    stdio: "inherit",
  });
  const assetDigest = sha256File(assetPath);
  if (assetDigest !== SUPERWHISPER_ASSET_SHA256) {
    throw new Error(
      `${SUPERWHISPER_ASSET} SHA-256 mismatch: expected ${SUPERWHISPER_ASSET_SHA256}, got ${assetDigest}`
    );
  }
  return assetDigest;
}

export function installVerified(directory, binDirectory = join(homedir(), ".local", "bin")) {
  execFileSync(
    "tar",
    ["-xzf", join(directory, SUPERWHISPER_ASSET), "-C", directory, SUPERWHISPER_BINARY],
    { stdio: "inherit" }
  );
  mkdirSync(binDirectory, { recursive: true });
  const target = join(binDirectory, SUPERWHISPER_BINARY);
  rmSync(target, { force: true });
  copyFileSync(join(directory, SUPERWHISPER_BINARY), target);
  chmodSync(target, 0o755);
  return target;
}

export function parseArgs(argv) {
  const options = { dryRun: false, verifyOnly: false, help: false };
  for (const argument of argv) {
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--verify-only") options.verifyOnly = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`Unknown argument "${argument}".\n\n${HELP}`);
  }
  return options;
}

export function run(
  argv = process.argv.slice(2),
  platform = process.platform,
  log = console.log,
  error = console.error
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (failure) {
    error(String(failure instanceof Error ? failure.message : failure));
    return 2;
  }
  if (options.help) {
    log(HELP);
    return 0;
  }
  if (options.dryRun) {
    log(SUPERWHISPER_CONSENT);
    log(`Would download ${SUPERWHISPER_RELEASE_URL}/${SUPERWHISPER_ASSET}`);
    log(`Would download ${SUPERWHISPER_RELEASE_URL}/${SUPERWHISPER_CHECKSUMS}`);
    log(`Would verify checksums.txt SHA-256 ${SUPERWHISPER_CHECKSUMS_SHA256}`);
    log(`Would verify ${SUPERWHISPER_ASSET} SHA-256 ${SUPERWHISPER_ASSET_SHA256}`);
    log(`Would install ${SUPERWHISPER_BINARY} to ~/.local/bin (--verify-only stops after verification)`);
    return 0;
  }
  if (!options.verifyOnly) {
    const guidance = nonMacGuidance(platform);
    if (guidance) {
      error(guidance);
      return 1;
    }
  }
  log(SUPERWHISPER_CONSENT);
  const directory = mkdtempSync(join(tmpdir(), "superwhisper-"));
  try {
    fetchRelease(directory);
    verifyRelease(directory);
    if (options.verifyOnly) {
      log(`Verified Superwhisper CLI ${SUPERWHISPER_VERSION} checksums.`);
      return 0;
    }
    const target = installVerified(directory);
    log(`Installed Superwhisper CLI ${SUPERWHISPER_VERSION} to ${target}.`);
    const binDirectory = join(homedir(), ".local", "bin");
    const pathEntries = (process.env.PATH ?? "").split(":");
    if (!pathEntries.includes(binDirectory)) {
      log(`Add ${binDirectory} to PATH so the superwhisper engine can find the CLI.`);
    }
    return 0;
  } catch (failure) {
    error(
      `Superwhisper CLI installation failed: ${String(failure instanceof Error ? failure.message : failure)}`
    );
    return 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run();
}
