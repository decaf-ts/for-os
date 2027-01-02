#!/usr/bin/env node
/**
 * Regenerates the checked-in integrity manifest for the optional voice
 * dependencies (`src/voice/integrity.ts`) from the packages currently
 * installed by `npm run voice:install` (`cactus-needle@0.3.0`,
 * `uiohook-napi@1.5.4`).
 *
 * Every file of both installed package trees is hashed (SHA-512) and pinned,
 * together with their runtime dependency closure (each dependency pinned by
 * its own name, version and file digests). `loadOptionalModule()` refuses to
 * dynamically import a package whose installed tree does not match this
 * manifest, including any dependency npm nests inside it, so regenerating it
 * is a security-relevant change: run it only after reviewing what changed in
 * the re-installed packages (`npm run voice:install` first, then diff).
 *
 * Usage:
 *   npm run voice:integrity:record                    # reads ./node_modules
 *   npm run voice:integrity:record -- --from <dir>    # reads <dir> instead
 *
 * CI (`voice-supply-chain.yml`) regenerates the manifest from a fresh
 * pinned install and fails when it drifts from the checked-in file.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const process = globalThis.process;

/** Exact versions the manifest is allowed to pin (matches `voice:install`). */
export const VOICE_PACKAGE_PINS = [
  { name: "cactus-needle", version: "0.3.0" },
  { name: "uiohook-napi", version: "1.5.4" },
];

const MANIFEST_TARGET = "src/voice/integrity.ts";
const HELP = `Usage: node scripts/voice-integrity.mjs [--from <node_modules-dir>]

Regenerates ${MANIFEST_TARGET} from the installed voice optional
dependencies. Run \`npm run voice:install\` first, review what changed
upstream, and only then regenerate and review the manifest diff.

  --from <dir>   read packages from <dir>/node_modules instead of ./node_modules
  --help         show this help`;

/** Parses `--from <dir>` / `--help` CLI arguments. */
export function parseArgs(argv) {
  const options = { from: undefined, help: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--from") {
      const value = argv[++index];
      if (!value) throw new Error("--from requires a directory argument");
      options.from = value;
    } else throw new Error(`Unknown argument "${argument}".\n\n${HELP}`);
  }
  return options;
}

/**
 * Returns every file below `directory` as absolute paths (no symlinks).
 * `node_modules` directories are skipped: nested dependency trees are
 * recorded separately against their own package manifests.
 */
export function listFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in package tree: ${join(directory, entry.name)}`);
    }
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      files.push(...listFiles(full));
    } else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

/**
 * Resolves a dependency directory the way Node does: nearest
 * `node_modules/<name>` walking up from `packageDir`.
 */
function resolveDependencyDir(packageDir, dependencyName) {
  let dir = packageDir;
  for (let index = 0; index < 64; index++) {
    const candidate = join(dir, "node_modules", dependencyName);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Records one package tree (files + runtime dependency entries resolved
 * from its package.json). Every dependency in the runtime closure is
 * pinned with its own name, version and file digests so a nested copy
 * installed by npm can be verified.
 */
function recordTree(packageDir, ancestors = new Set()) {
  const installed = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (!installed.name || !installed.version) {
    throw new Error(`Package at ${packageDir} has no name/version in its package.json.`);
  }
  const files = {};
  for (const file of listFiles(packageDir)) {
    files[relative(packageDir, file).split("\\").join("/")] = sha512File(file);
  }
  const dependencies = [];
  const declared = { ...(installed.dependencies ?? {}), ...(installed.optionalDependencies ?? {}) };
  for (const dependencyName of Object.keys(declared).sort()) {
    const dependencyDir = resolveDependencyDir(packageDir, dependencyName);
    if (!dependencyDir) {
      throw new Error(
        `Cannot resolve dependency "${dependencyName}" required by ${installed.name}@${installed.version} (run \`npm run voice:install\` first).`
      );
    }
    const dependencyPkg = JSON.parse(readFileSync(join(dependencyDir, "package.json"), "utf8"));
    const key = `${dependencyPkg.name}@${dependencyPkg.version}`;
    if (ancestors.has(key)) continue;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(key);
    dependencies.push(recordTree(dependencyDir, nextAncestors));
  }
  const entry = { name: installed.name, version: installed.version, files };
  if (dependencies.length) entry.dependencies = dependencies;
  return entry;
}

/** SHA-512 of a file's bytes. */
export function sha512File(path) {
  return createHash("sha512").update(readFileSync(path)).digest("hex");
}

/**
 * Builds the manifest entry for one pinned package found under
 * `nodeModulesDir`, asserting the installed version matches the pin.
 */
export function recordPackage(nodeModulesDir, pin) {
  const packageDir = join(nodeModulesDir, pin.name);
  let installed;
  try {
    installed = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  } catch (error) {
    throw new Error(
      `Cannot read ${pin.name} under ${nodeModulesDir} (run \`npm run voice:install\` first): ${String(error)}`,
      { cause: error }
    );
  }
  if (installed.name !== pin.name || installed.version !== pin.version) {
    throw new Error(
      `Installed ${installed.name ?? "?"}@${installed.version ?? "?"} does not match the pin ${pin.name}@${pin.version}; update the pin (and review upstream changes) before regenerating.`
    );
  }
  return recordTree(packageDir);
}

/** Renders the generated TypeScript manifest module. */
export function renderManifest(entries) {
  const lines = [
    "/**",
    " * GENERATED FILE — do not edit by hand.",
    " * Regenerated by `npm run voice:integrity:record` (scripts/voice-integrity.mjs)",
    " * from the packages installed by `npm run voice:install`",
    ` * (${entries.map((entry) => `${entry.name}@${entry.version}`).join(", ")}).`,
    " *",
    " * Every file of the npm-installed optional voice dependencies is pinned",
    " * by SHA-512. `loadOptionalModule()` verifies the installed tree against",
    " * this manifest before the first dynamic import, so a regenerated",
    " * manifest is a security-relevant change: review the upstream diff",
    " * before committing a regeneration.",
    " *",
    " * Nested runtime dependencies (when npm installs them inside a pinned",
    " * package's `node_modules`) are pinned in `dependencies` with their own",
    " * name, version and file digests, so an altered or unlisted nested file",
    " * is still refused.",
    " * @module for-os.voice.integrity",
    " */",
    "",
    "/** Integrity manifest entry for one pinned optional voice package. */",
    "export type VoicePackageIntegrity = {",
    "  /** npm package name. */",
    "  name: string;",
    "  /** Exact version the manifest was recorded from. */",
    "  version: string;",
    "  /** SHA-512 of every file in the installed package, keyed by relative path. */",
    "  files: Record<string, string>;",
    "  /** Runtime dependency closure pinned for verification when npm nests it inside this package. */",
    "  dependencies?: VoicePackageIntegrity[];",
    "};",
    "",
    "/** Pinned optional voice packages verified before dynamic import. */",
    "export const VOICE_OPTIONAL_PACKAGES: VoicePackageIntegrity[] = [",
  ];
  const renderEntry = (entry, indent, ancestors) => {
    const pad = " ".repeat(indent);
    lines.push(`${pad}{`);
    lines.push(`${pad}  name: ${JSON.stringify(entry.name)},`);
    lines.push(`${pad}  version: ${JSON.stringify(entry.version)},`);
    lines.push(`${pad}  files: {`);
    for (const [file, digest] of Object.entries(entry.files)) {
      lines.push(`${pad}    ${JSON.stringify(file)}: ${JSON.stringify(digest)},`);
    }
    lines.push(`${pad}  },`);
    const key = `${entry.name}@${entry.version}`;
    const dependencies = (entry.dependencies ?? []).filter(
      (dependency) => !ancestors.has(`${dependency.name}@${dependency.version}`)
    );
    if (dependencies.length) {
      lines.push(`${pad}  dependencies: [`);
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(key);
      for (const dependency of dependencies) {
        renderEntry(dependency, indent + 4, nextAncestors);
      }
      lines.push(`${pad}  ],`);
    }
    lines.push(`${pad}},`);
  };
  for (const entry of entries) {
    renderEntry(entry, 2, new Set());
  }
  lines.push("];");
  lines.push("");
  return lines.join("\n");
}

export function run(
  argv = process.argv.slice(2),
  log = console.log,
  error = console.error,
  writeFile = (target, content) => {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  },
  packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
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
  try {
    const nodeModulesDir = resolve(options.from ?? join(packageRoot, "node_modules"));
    const entries = VOICE_PACKAGE_PINS.map((pin) => recordPackage(nodeModulesDir, pin));
    const manifest = renderManifest(entries);
    const target = join(packageRoot, MANIFEST_TARGET);
    writeFile(target, manifest);
    const tally = (list) =>
      list.reduce(
        (total, entry) => {
          total.files += Object.keys(entry.files).length;
          total.packages += 1;
          if (entry.dependencies) {
            const nested = tally(entry.dependencies);
            total.files += nested.files;
            total.packages += nested.packages;
          }
          return total;
        },
        { files: 0, packages: 0 }
      );
    const total = tally(entries);
    log(
      `Wrote ${MANIFEST_TARGET}: ${total.files} files pinned across ${total.packages} packages (including nested dependencies).`
    );
    log("Review the manifest diff before committing — it pins executable vendored bytes.");
    return 0;
  } catch (failure) {
    error(`voice-integrity: ${String(failure instanceof Error ? failure.message : failure)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run();
}
