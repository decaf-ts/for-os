/**
 * Verification of the vendored optional voice dependencies against the
 * checked-in integrity manifest ({@link module:for-os.voice.integrity}),
 * plus the pinned Whistle model artifact recorded here so the
 * model-download trust chain is anchored in this repository and not only in
 * the vendored package's own metadata.
 *
 * Threat model (SAA-1278 / F1-full): `loadOptionalModule` imports two
 * packages that are deliberately not package dependencies (installed ad hoc
 * by `npm run voice:install`), so no lockfile protects them. Before the
 * first dynamic import the installed tree is hash-verified against the
 * generated manifest; afterwards `verifyWhistleModel` re-checks the
 * downloaded model file against the artifact pin recorded below (defense in
 * depth: cactus-needle@0.3.0 performs the same verification internally).
 *
 * Manifest scope: the direct optional packages plus their runtime
 * dependency closure — the direct packages decide which native binaries
 * load (`uiohook-napi` prebuilds) and which URLs are fetched
 * (`cactus-needle`), and npm may nest a dependency copy inside their
 * `node_modules` when the consumer resolves a different version. Any nested
 * copy Node would load is verified against its own pinned entry; copies
 * outside the package tree remain covered by npm registry integrity at
 * install time and by the weekly `voice-supply-chain.yml` osv-scanner jobs.
 * @module for-os.voice.integrity-verify
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { InternalError } from "@decaf-ts/db-decorators";
import type { VoicePackageIntegrity } from "./integrity";

/** File extensions that can carry native/machine executable code. */
const nativeExecutableExtensions = new Set([".node", ".so", ".dylib", ".dll"]);

/** Maximum directory depth walked inside one package tree. */
const maxPackageDepth = 12;

/**
 * Pinned Whistle speech model artifact, copied from
 * cactus-needle@0.3.0's own metadata (`dist/runtime/artifacts.js`,
 * `DEFAULT_SPEECH_MODEL`). The package resolves
 * `https://huggingface.co/<repository>/resolve/<revision>/<path>` and
 * verifies size + SHA-256 itself; the values are duplicated here so the
 * pin survives even if a future cactus-needle regresses, and so this
 * repository records exactly which bytes it trusts.
 */
export const VOICE_WHISTLE_MODEL = {
  /** Model identifier passed to `cactus.downloadModel`. */
  model: "whistle",
  /** Hugging Face repository holding the artifact. */
  repository: "Cactus-Compute/whistle",
  /** Immutable upstream revision (git commit) of the artifact. */
  revision: "b358ddadd89b7a713b5aa131f23032d3cca1b251",
  /** Artifact path inside the repository. */
  path: "whistle.cact",
  /** Expected file size in bytes. */
  size: 16919407,
  /** Expected SHA-256 of the artifact bytes. */
  sha256: "b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb",
  /** Host the artifact is fetched from (informational pin). */
  host: "huggingface.co",
} as const;

/** SHA-512 of one file's bytes (the manifest's digest algorithm). */
function sha512File(filePath: string): string {
  return createHash("sha512").update(readFileSync(filePath)).digest("hex");
}

/**
 * Flattens the runtime dependency closure declared on a manifest entry,
 * keyed by `name@version`. Nested packages physically installed by npm
 * inside a pinned package tree are matched against this closure.
 */
function collectDependencyClosure(
  entry: VoicePackageIntegrity,
  closure = new Map<string, VoicePackageIntegrity>(),
  visiting = new Set<string>()
): Map<string, VoicePackageIntegrity> {
  for (const dependency of entry.dependencies ?? []) {
    const key = `${dependency.name}@${dependency.version}`;
    if (visiting.has(key)) continue;
    closure.set(key, dependency);
    visiting.add(key);
    collectDependencyClosure(dependency, closure, visiting);
  }
  return closure;
}

/** Reads and validates one package.json identity against a manifest entry. */
function assertPackageIdentity(
  manifestName: string,
  entry: VoicePackageIntegrity,
  packageDir: string,
  label: string
): void {
  let pkg: { name?: string; version?: string };
  try {
    pkg = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
      name?: string;
      version?: string;
    };
  } catch (error) {
    throw new InternalError(
      `Integrity check for "${manifestName}" failed: cannot read package.json${label} in ${packageDir} (${String(error)}). Re-run \`npm run voice:install\`.`
    );
  }
  if (pkg.name !== entry.name || pkg.version !== entry.version) {
    throw new InternalError(
      `Integrity check for "${manifestName}" failed: installed ${pkg.name ?? "?"}@${pkg.version ?? "?"}${label} does not match the pinned ${entry.name}@${entry.version}. Re-run \`npm run voice:install\`; if the pin itself should move, review the upstream changes first, then regenerate the manifest with \`npm run voice:integrity:record\`.`
    );
  }
}

/**
 * Verifies one installed optional voice package against its manifest
 * entry, before any of its code is imported: the package.json version must
 * match the pin exactly, every file in the package tree must be listed
 * with a matching SHA-512 digest, no listed file may be missing, no
 * unlisted file may exist, symlinks are rejected outright, and any
 * unlisted native executable (`.node`/`.so`/`.dylib`/`.dll`) fails closed
 * even before the hash comparison would catch it.
 *
 * npm may nest a conflicting runtime dependency inside the package's
 * `node_modules`. Because Node resolves (and loads) that nested copy first,
 * it is verified against its own pinned dependency entry (name, version and
 * every file digest) instead of being skipped; a nested package that is not
 * listed, or any altered/unlisted file inside it, is refused.
 *
 * @param {VoicePackageIntegrity} manifest manifest entry for the package
 * @param {string} packageDir absolute path of the installed package
 * @return {Promise<void>} resolves when the tree matches the manifest
 * @throws {InternalError} describing the first mismatch found, with the
 * re-install/regenerate remediation
 */
export async function verifyPackageIntegrity(
  manifest: VoicePackageIntegrity,
  packageDir: string
): Promise<void> {
  const closure = collectDependencyClosure(manifest);
  verifyPackageTree(manifest, manifest, packageDir, packageDir, closure, 0);
}

/**
 * Recursively verifies a package tree (and any nested dependency packages
 * under its `node_modules` directories) against one manifest entry.
 */
function verifyPackageTree(
  rootManifest: VoicePackageIntegrity,
  entry: VoicePackageIntegrity,
  packageDir: string,
  rootDir: string,
  closure: Map<string, VoicePackageIntegrity>,
  startDepth: number
): void {
  const label =
    entry === rootManifest ? "" : ` for nested dependency ${entry.name}@${entry.version}`;
  assertPackageIdentity(rootManifest.name, entry, packageDir, label);

  const observed = new Map<string, string>();
  const walk = (dir: string, depth: number): void => {
    if (depth > maxPackageDepth) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: package tree under ${packageDir} is deeper than ${maxPackageDepth} levels.`
      );
    }
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, child.name);
      const relativePath = path.relative(packageDir, full).split(path.sep).join("/");
      if (child.isSymbolicLink()) {
        throw new InternalError(
          `Integrity check for "${rootManifest.name}" failed: unexpected symlink ${relativePath} in ${packageDir}. Re-run \`npm run voice:install\`.`
        );
      }
      if (child.isDirectory()) {
        if (child.name === "node_modules") {
          verifyNestedNodeModules(rootManifest, full, rootDir, closure, depth + 1);
          continue;
        }
        walk(full, depth + 1);
        continue;
      }
      if (!child.isFile()) {
        throw new InternalError(
          `Integrity check for "${rootManifest.name}" failed: unexpected non-file entry ${relativePath} in ${packageDir}.`
        );
      }
      if (!entry.files[relativePath] && nativeExecutableExtensions.has(path.extname(child.name))) {
        throw new InternalError(
          `Integrity check for "${rootManifest.name}" failed: unlisted native executable ${relativePath} in ${packageDir} (possible planted binary). Re-run \`npm run voice:install\` and investigate before retrying.`
        );
      }
      observed.set(relativePath, sha512File(full));
    }
  };
  walk(packageDir, startDepth);

  const prefix = entry === rootManifest ? "" : `nested dependency ${entry.name}@${entry.version}: `;
  for (const [relativePath, digest] of observed) {
    const expected = entry.files[relativePath];
    if (expected === undefined) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: ${prefix}unlisted file ${relativePath} in ${packageDir}. Re-run \`npm run voice:install\`; if the upstream package legitimately changed, review the diff and regenerate the manifest with \`npm run voice:integrity:record\`.`
      );
    }
    if (expected !== digest) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: ${prefix}${relativePath} in ${packageDir} does not match the pinned SHA-512. Do not retry blindly — re-run \`npm run voice:install\` and investigate before retrying.`
      );
    }
  }
  for (const relativePath of Object.keys(entry.files)) {
    if (!observed.has(relativePath)) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: ${prefix}pinned file ${relativePath} is missing from ${packageDir}. Re-run \`npm run voice:install\`.`
      );
    }
  }
}

/**
 * Verifies a nested `node_modules` directory inside a package tree: every
 * package directory found there must be pinned in the manifest dependency
 * closure and is verified against its own entry. Any other entry (files,
 * symlinks, unlisted or mismatched packages) fails closed.
 */
function verifyNestedNodeModules(
  rootManifest: VoicePackageIntegrity,
  nodeModulesDir: string,
  rootDir: string,
  closure: Map<string, VoicePackageIntegrity>,
  depth: number
): void {
  const relativeToRoot = (target: string): string =>
    path.relative(rootDir, target).split(path.sep).join("/");
  const verifyPackageDir = (packageName: string, packageDir: string): void => {
    let pkg: { name?: string; version?: string };
    try {
      pkg = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
        name?: string;
        version?: string;
      };
    } catch (error) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: cannot read package.json for nested entry ${relativeToRoot(packageDir)} in ${nodeModulesDir} (${String(error)}). Re-run \`npm run voice:install\`.`
      );
    }
    if (pkg.name !== packageName) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: nested entry ${relativeToRoot(packageDir)} in ${nodeModulesDir} declares package "${pkg.name ?? "?"}" instead of "${packageName}". Re-run \`npm run voice:install\`.`
      );
    }
    const pinned = closure.get(`${pkg.name}@${pkg.version ?? "?"}`);
    if (!pinned) {
      const otherVersions = [...closure.values()]
        .filter((dependency) => dependency.name === pkg.name)
        .map((dependency) => dependency.version);
      if (otherVersions.length) {
        throw new InternalError(
          `Integrity check for "${rootManifest.name}" failed: nested dependency ${pkg.name}@${pkg.version ?? "?"} in ${relativeToRoot(packageDir)} does not match the pinned ${pkg.name}@${otherVersions.join("/")}. Re-run \`npm run voice:install\`; if the pin itself should move, review the upstream changes first, then regenerate the manifest with \`npm run voice:integrity:record\`.`
        );
      }
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: unlisted nested dependency ${pkg.name}@${pkg.version ?? "?"} at ${relativeToRoot(packageDir)}. Re-run \`npm run voice:install\` and investigate before retrying.`
      );
    }
    verifyPackageTree(rootManifest, pinned, packageDir, rootDir, closure, depth);
  };

  for (const child of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    const childPath = path.join(nodeModulesDir, child.name);
    if (child.isSymbolicLink()) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: unexpected symlink ${relativeToRoot(childPath)} in nested node_modules. Re-run \`npm run voice:install\`.`
      );
    }
    if (!child.isDirectory()) {
      throw new InternalError(
        `Integrity check for "${rootManifest.name}" failed: unexpected entry ${relativeToRoot(childPath)} in nested node_modules. Re-run \`npm run voice:install\` and investigate before retrying.`
      );
    }
    if (child.name.startsWith("@")) {
      for (const scoped of readdirSync(childPath, { withFileTypes: true })) {
        const scopedPath = path.join(childPath, scoped.name);
        if (scoped.isSymbolicLink()) {
          throw new InternalError(
            `Integrity check for "${rootManifest.name}" failed: unexpected symlink ${relativeToRoot(scopedPath)} in nested node_modules. Re-run \`npm run voice:install\`.`
          );
        }
        if (!scoped.isDirectory()) {
          throw new InternalError(
            `Integrity check for "${rootManifest.name}" failed: unexpected file ${relativeToRoot(scopedPath)} in nested node_modules. Re-run \`npm run voice:install\` and investigate before retrying.`
          );
        }
        verifyPackageDir(`${child.name}/${scoped.name}`, scopedPath);
      }
      continue;
    }
    verifyPackageDir(child.name, childPath);
  }
}

/**
 * Independently re-verifies the downloaded Whistle model file against the
 * pinned artifact ({@link VOICE_WHISTLE_MODEL}) before it is handed to
 * `cactus.createWhistle`. cactus-needle@0.3.0 already verifies every
 * download and cache hit internally; this second check keeps the trust
 * chain anchored in this repository and catches a hypothetical vendored
 * regression.
 * @param {Object} artifact measured artifact from the runtime seam
 * @param {number} artifact.size measured file size in bytes
 * @param {string} artifact.sha256 measured SHA-256 of the file bytes
 * @param {string} modelPath absolute path of the model file (for messages)
 * @return {void} resolves when the artifact matches the pin
 * @throws {InternalError} on any size or digest mismatch
 */
export function assertWhistleModelIntegrity(
  artifact: { size: number; sha256: string },
  modelPath: string
): void {
  const pinned = VOICE_WHISTLE_MODEL;
  if (artifact.size !== pinned.size || artifact.sha256 !== pinned.sha256) {
    throw new InternalError(
      `Whistle model integrity check failed for ${modelPath}: expected sha256 ${pinned.sha256} (${pinned.size} bytes), got sha256 ${artifact.sha256} (${artifact.size} bytes). Remove the cached model directory and retry; if the upstream artifact legitimately changed, review it and update the pin in src/voice/integrity-verify.ts.`
    );
  }
}
