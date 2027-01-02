/**
 * On-demand loading of the voice optional runtime dependencies
 * (`uiohook-napi` and `cactus-needle`). These are installed by
 * `voice:install` and verified against the checked-in integrity manifest.
 * Tray and notification loading is owned by `@decaf-ts/for-os`.
 *
 * Security model (SAA-1278, findings F2 + F1-full):
 * - Only packages pinned in the checked-in integrity manifest
 *   ({@link module:for-os.voice.integrity}) can load through this
 *   path — a dynamic import of anything else is refused.
 * - Resolution is anchored exclusively to trusted trees (the validated
 *   package root, this module's directory and the entry script), never to
 *   `process.cwd()`: a `uiohook-napi`/`cactus-needle` copy planted in the
 *   user's project or an ancestor directory can no longer shadow the
 *   `voice:install` tree. Ancestor walking (12 levels) is preserved so
 *   global installs and linked workspaces keep working.
 * - The resolved entry must lie — after symlink resolution — inside a
 *   `node_modules` directory of a trusted chain, and the whole package
 *   tree is hash-verified against the integrity manifest before the first
 *   dynamic import. Dependencies npm nests inside the package tree are
 *   verified against their own pinned manifest entries. Failures are
 *   fail-closed with the `voice:install` remediation hint.
 * - Residual risk: hash verification and the dynamic `import()` are not
 *   atomic, so a file could in principle change between both steps; the
 *   trusted-tree containment check and the once-per-process verification
 *   keep this window as small as practical.
 * @module for-os.voice.optional
 */
import { realpathSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { InternalError } from "@decaf-ts/db-decorators";
import { resolvePackageRoot } from "./package-root";
import { VOICE_OPTIONAL_PACKAGES } from "./integrity";
import { verifyPackageIntegrity } from "./integrity-verify";

/** Name of the for-os package; a resolved package root must match it. */
const forOsPackageName = "@decaf-ts/for-os";

/** Maximum ancestor levels walked from a trusted anchor root. */
const maxAncestorLevels = 12;

/** Signature of the indirect dynamic `import()` used below. */
type DynamicImporter = (specifier: string) => Promise<any>;

/**
 * Indirect dynamic `import()` built through `new Function` so bundlers do
 * not try to resolve the specifier at build time.
 */
const dynamicImport = new Function(
  "specifier",
  "return import(specifier);"
) as DynamicImporter;

/**
 * Imports a local file URL through the indirect dynamic `import()`, used by
 * the voice tool runtime to load a trusted, already-validated tool module
 * without going through the optional-package integrity gate. The caller is
 * responsible for having validated `modulePath` (it comes from the parsed
 * tool manifest, which requires an existing `.mjs`/`.js`/`.cjs` file).
 * @param {string} modulePath absolute path of the module to import
 * @return {Promise<T>} the imported module namespace
 * @throws {Error} when the module cannot be imported
 */
export function importLocalModule<T>(modulePath: string): Promise<T> {
  return dynamicImport(pathToFileURL(modulePath).href) as Promise<T>;
}

/**
 * Walks up from a start directory collecting up to {@link maxAncestorLevels}
 * levels of ancestor directories (filesystem root ends the walk).
 * @param {string} start directory to start from
 * @return {string[]} the start directory followed by its ancestors
 */
function ancestors(start: string): string[] {
  const result: string[] = [];
  let dir = start;
  for (let index = 0; index < maxAncestorLevels; index++) {
    result.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return result;
}

/**
 * Returns the for-os package root only when it can be validated: the
 * directory must contain a `package.json` naming `@decaf-ts/for-os`.
 * {@link resolvePackageRoot} falls back to `process.cwd()` when the
 * package root cannot be found; that fallback must never become a trust
 * anchor, otherwise a caller's own directory would be searched for
 * optional dependencies again.
 * @return {string | undefined} the validated package root, or undefined
 */
function validatedPackageRoot(): string | undefined {
  const candidate = resolvePackageRoot();
  try {
    const pkg = JSON.parse(readFileSync(path.join(candidate, "package.json"), "utf8")) as {
      name?: string;
    };
    if (pkg.name === forOsPackageName) return candidate;
  } catch {
    // not a verifiable package root; ignore and fall back to the other anchors
  }
  return undefined;
}

/**
 * Trusted anchor root directories: the validated package root, this
 * module's directory and the entry script's directory. The caller's
 * `process.cwd()` is deliberately excluded (F2): resolution never searches
 * untrusted trees. Exported so the security tests can pin the production
 * wiring, not just the injected-seam behavior.
 * @return {string[]} deduplicated trusted root directories
 */
export function trustedAnchorRoots(): string[] {
  const roots: string[] = [];
  const packageRoot = validatedPackageRoot();
  if (packageRoot) roots.push(packageRoot);
  if (typeof __dirname === "string") roots.push(__dirname);
  if (process.argv[1]) roots.push(path.dirname(process.argv[1]));
  return [...new Set(roots)];
}

/**
 * Builds the list of `package.json` anchor paths used to resolve optional
 * dependencies: the ancestor chains of every {@link trustedAnchorRoots}
 * root, nearest first. Ancestor walking keeps global installs and linked
 * workspaces working (their `node_modules` sits on the chain).
 * @return {string[]} deduplicated `package.json` paths, nearest first
 */
function requireAnchors(): string[] {
  const anchors = trustedAnchorRoots().flatMap((root) =>
    ancestors(root).map((dir) => path.join(dir, "package.json"))
  );
  return [...new Set(anchors)];
}

/**
 * Collects every `node_modules` directory a trusted-anchor resolution
 * could possibly land in: `node_modules` children of each chain directory
 * (the package's own install tree, hoisted workspace roots) plus chain
 * directories that are themselves `node_modules` (global installs).
 * Exported so the security tests can pin the production wiring.
 * @return {string[]} deduplicated trusted `node_modules` roots
 */
export function trustedNodeModulesRoots(): string[] {
  const roots: string[] = [];
  for (const root of trustedAnchorRoots()) {
    for (const dir of ancestors(root)) {
      roots.push(path.join(dir, "node_modules"));
      if (path.basename(dir) === "node_modules") roots.push(dir);
    }
  }
  return [...new Set(roots)];
}

/**
 * Fail-closed containment check (F2): the resolved entry path must lie —
 * after symlink resolution on both sides — inside one of the trusted
 * `node_modules` roots, so a package cannot be smuggled in from outside
 * the install tree even if a resolver quirk points there.
 * @param {string} specifier package name being loaded (for messages)
 * @param {string} entryPath resolved module entry file
 * @param {string[]} trustedRoots trusted `node_modules` roots
 * @throws {InternalError} when the resolved path is outside every root
 */
function assertWithinTrustedTree(specifier: string, entryPath: string, trustedRoots: string[]): void {
  let resolvedReal: string;
  try {
    resolvedReal = realpathSync(entryPath);
  } catch (error) {
    throw new InternalError(
      `Cannot stat resolved optional dependency "${specifier}" at ${entryPath}: ${String(error)}.`
    );
  }
  for (const root of trustedRoots) {
    let rootReal: string;
    try {
      rootReal = realpathSync(root);
    } catch {
      continue;
    }
    const relative = path.relative(rootReal, resolvedReal);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
  }
  throw new InternalError(
    `Refusing to load optional dependency "${specifier}" from ${entryPath}: it is outside the @decaf-ts/for-os install tree. Run \`npm run voice:install\` from the package root, then retry.`
  );
}

/**
 * Locates the package directory owning a resolved entry file by walking up
 * to the first `package.json` whose `name` matches the specifier.
 * @param {string} entryPath resolved module entry file
 * @param {string} packageName package name being loaded
 * @return {string} absolute path of the package directory
 * @throws {InternalError} when no owning package.json is found
 */
function packageDirectoryFor(entryPath: string, packageName: string): string {
  let dir = path.dirname(entryPath);
  for (let index = 0; index < maxAncestorLevels; index++) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
        name?: string;
      };
      if (pkg.name === packageName) return dir;
    } catch {
      // not a package root; keep walking
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new InternalError(
    `Could not locate the package.json of "${packageName}" above ${entryPath}.`
  );
}

/** Optional test seams for {@link loadOptionalModule}; every field is
 * optional and replaces one production dependency. */
export type LoadOptionalModuleDependencies = {
  /** Replaces the trusted `package.json` anchor list. */
  anchors?: () => string[];
  /** Replaces the trusted `node_modules` containment roots. */
  trustedNodeModules?: () => string[];
  /** Replaces the integrity verification of one resolved package. */
  verifyIntegrity?: (packageName: string, packageDir: string) => Promise<void>;
  /** Replaces the dynamic import of the resolved file URL. */
  importModule?: DynamicImporter;
  /** Replaces the resolved-path log line. */
  log?: (message: string) => void;
};

/** Packages whose integrity has been verified in this process (by real path). */
const verifiedPackages = new Set<string>();

/** In-flight integrity verifications, so concurrent loads verify once. */
const inFlightVerifications = new Map<string, Promise<void>>();

/**
 * Verifies a package once per process (per real package directory):
 * concurrent first loads share one verification, later loads skip it. The
 * verify/import race window is documented residual risk (see module docs).
 * @param {string} packageName package name being loaded
 * @param {string} packageDir resolved package directory
 * @param {Function} verify the verification implementation (same signature
 * as `LoadOptionalModuleDependencies.verifyIntegrity`)
 * @return {Promise<void>} resolves once the package is verified
 */
async function verifyOnce(
  packageName: string,
  packageDir: string,
  verify: NonNullable<LoadOptionalModuleDependencies["verifyIntegrity"]>
): Promise<void> {
  let key = packageDir;
  try {
    key = realpathSync(packageDir);
  } catch {
    // fall back to the lexical path if the directory vanished mid-flight
  }
  if (verifiedPackages.has(key)) return;
  let pending = inFlightVerifications.get(key);
  if (!pending) {
    pending = verify(packageName, packageDir).then(
      () => {
        verifiedPackages.add(key);
        inFlightVerifications.delete(key);
      },
      (error: unknown) => {
        inFlightVerifications.delete(key);
        throw error;
      }
    );
    inFlightVerifications.set(key, pending);
  }
  await pending;
}

/**
 * Resolves and imports an optional voice runtime dependency by name.
 *
 * The specifier must be pinned in the checked-in integrity manifest; it is
 * resolved against the trusted {@link requireAnchors} anchors only, the
 * resolved path is containment-checked against the trusted
 * `node_modules` tree, and the whole package directory is hash-verified
 * against the manifest (once per process) before the first dynamic
 * `import()` of the resolved file URL. The resolved absolute path is
 * logged on first load so operators can audit what actually ran.
 * @param {string} specifier package name to load, e.g. `uiohook-napi`
 * @param {LoadOptionalModuleDependencies} [dependencies] test seams for
 * anchors, containment roots, verification, import and logging
 * @return {Promise<T>} the module's default/namespace export
 * @throws {InternalError} when the specifier is not manifest-pinned, the
 * package is not installed in the trusted tree, the resolved path lies
 * outside the trusted tree, or the installed tree fails integrity
 * verification — always fail-closed, with the `voice:install` remediation
 * where applicable
 * @throws {Error} the underlying resolution/parse error for any other
 * failure mode
 */
export async function loadOptionalModule<T>(
  specifier: string,
  dependencies: LoadOptionalModuleDependencies = {}
): Promise<T> {
  const manifest = VOICE_OPTIONAL_PACKAGES.find((entry) => entry.name === specifier);
  if (!manifest) {
    throw new InternalError(
      `"${specifier}" is not a recognized optional voice dependency; refusing to import it dynamically. Known optional dependencies: ${VOICE_OPTIONAL_PACKAGES.map(
        (entry) => entry.name
      ).join(", ")}.`
    );
  }
  const anchors = dependencies.anchors?.() ?? requireAnchors();
  const trustedRoots = dependencies.trustedNodeModules?.() ?? trustedNodeModulesRoots();
  let resolved: string | undefined;
  let lastError: unknown;
  for (const anchor of anchors) {
    try {
      resolved = createRequire(anchor).resolve(specifier);
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!resolved) {
    const code = (lastError as NodeJS.ErrnoException | undefined)?.code;
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
      throw new InternalError(
        `Optional dependency "${specifier}" is not installed in the @decaf-ts/for-os install tree. Run \`npm run voice:install\` from the package root, then retry.`
      );
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  assertWithinTrustedTree(specifier, resolved, trustedRoots);
  const packageDir = packageDirectoryFor(resolved, specifier);
  const verify =
    dependencies.verifyIntegrity ??
    (async (_packageName: string, dir: string) => verifyPackageIntegrity(manifest, dir));
  await verifyOnce(specifier, packageDir, verify);
  (dependencies.log ?? console.log)(
    `voice: loaded ${manifest.name}@${manifest.version} from ${resolved}`
  );
  const importModule = dependencies.importModule ?? dynamicImport;
  return (await importModule(pathToFileURL(resolved).href)) as T;
}
