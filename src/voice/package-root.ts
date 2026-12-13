/**
 * Package-root resolution for the voice module. Optional voice dependencies
 * are resolved only against trusted install trees, so the loader needs a
 * reliable path to the `@decaf-ts/for-os` package root rather than the
 * caller's working directory.
 * @module for-os.voice.package-root
 */
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Locates the `@decaf-ts/for-os` package root by walking up to ten ancestor
 * directories from the current working directory and checking each
 * `package.json` for the package name. Also probes a `for-os` child of the
 * working directory so monorepo checkouts resolve. Falls back to the current
 * working directory when no candidate matches; callers that treat the result
 * as a trust anchor must re-validate it (see `trustedAnchorRoots` in the
 * optional-module loader).
 * @return {string} absolute path of the package root, or the current working
 * directory when none of the candidates names `@decaf-ts/for-os`
 */
export function resolvePackageRoot(): string {
  const candidates: string[] = [];
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    candidates.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(path.join(process.cwd(), "for-os"));
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(
        readFileSync(path.join(candidate, "package.json"), "utf8")
      ) as { name?: string };
      if (pkg.name === "@decaf-ts/for-os") return candidate;
    } catch {
      // not a package root candidate; keep walking
    }
  }
  return process.cwd();
}
