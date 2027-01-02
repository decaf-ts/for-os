import { InternalError } from "@decaf-ts/db-decorators";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VOICE_OPTIONAL_PACKAGES } from "../../../src/voice/integrity";
import { verifyPackageIntegrity } from "../../../src/voice/integrity-verify";
import { loadOptionalModule, trustedAnchorRoots, trustedNodeModulesRoots } from "../../../src/voice/optional";

type FakePackageTree = {
  /** Root directory holding the anchor package.json. */
  root: string;
  /** package.json path used as a require anchor. */
  anchor: string;
  /** node_modules directory holding the fake package. */
  nodeModules: string;
  /** Resolved entry file of the fake package. */
  entry: string;
};

/**
 * Builds a fake install tree:
 * `<root>/package.json` (anchor), `<root>/node_modules/<name>/` with a
 * package.json, a `dist/index.js` entry and a dummy prebuild binary.
 */
function buildPackageTree(
  name: string,
  options: { version?: string; entry?: string; withPrebuild?: boolean } = {}
): FakePackageTree {
  const root = mkdtempSync(join(tmpdir(), "voice-optional-test-"));
  const nodeModules = join(root, "node_modules");
  const packageDir = join(nodeModules, name);
  const entry = join(packageDir, "dist", "index.js");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "test-anchor" }));
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name, version: options.version ?? "1.0.0", main: "dist/index.js" })
  );
  writeFileSync(entry, options.entry ?? "module.exports = { loaded: true };");
  if (options.withPrebuild !== false) {
    const prebuild = join(packageDir, "prebuilds", "test-x64", "native.node");
    mkdirSync(join(prebuild, ".."), { recursive: true });
    writeFileSync(prebuild, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  }
  return { root, anchor: join(root, "package.json"), nodeModules, entry };
}

function cleanupTree(tree: FakePackageTree): void {
  rmSync(tree.root, { recursive: true, force: true });
}

/** Fake file URL for the entry of a tree, mirroring the dynamic import. */
function entryUrl(tree: FakePackageTree): string {
  return `file://${tree.entry}`;
}

let logSpy: jest.SpyInstance;

beforeEach(() => {
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
});

describe("trusted anchor construction (F2 production wiring)", () => {
  const originalCwd = process.cwd();

  afterEach(() => {
    process.chdir(originalCwd);
  });

  it("never anchors resolution at an arbitrary working directory", () => {
    process.chdir(tmpdir());
    const roots = trustedAnchorRoots();

    expect(roots).not.toContain(tmpdir());
    expect(roots.every((root) => root !== process.cwd())).toBe(true);
    // The module directory stays a trusted anchor so the compiled CLI can
    // always find its own install tree.
    expect(roots.length).toBeGreaterThan(0);
  });

  it("anchors at the validated package root when the cwd is the for-os package", () => {
    const roots = trustedAnchorRoots();

    expect(roots[0]).toBe(originalCwd);
    expect(roots).toContain(originalCwd);
  });

  it("includes the package's own node_modules and ancestor node_modules in the trusted roots", () => {
    const roots = trustedNodeModulesRoots();

    expect(roots).toContain(join(originalCwd, "node_modules"));
    // Ancestor chains cover hoisted workspace installs and global trees.
    expect(roots.some((root) => root.endsWith("node_modules") && root !== join(originalCwd, "node_modules"))).toBe(
      true
    );
  });
});

describe("loadOptionalModule manifest gate", () => {
  it("refuses specifiers that are not pinned in the integrity manifest", async () => {
    const importModule = jest.fn();

    await expect(
      loadOptionalModule("left-pad", { importModule })
    ).rejects.toBeInstanceOf(InternalError);
    await expect(
      loadOptionalModule("left-pad", { importModule })
    ).rejects.toThrow(/not a recognized optional voice dependency/);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("accepts exactly the manifest-pinned package names", async () => {
    expect(VOICE_OPTIONAL_PACKAGES.map((entry) => entry.name)).toEqual([
      "cactus-needle",
      "uiohook-napi",
    ]);
  });
});

describe("loadOptionalModule trusted-tree resolution (F2)", () => {
  it("loads a package resolved from the trusted install tree", async () => {
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    try {
      const importModule = jest.fn(async () => ({ loaded: true }));

      const module = await loadOptionalModule("uiohook-napi", {
        anchors: () => [trusted.anchor],
        trustedNodeModules: () => [trusted.nodeModules],
        verifyIntegrity: async () => undefined,
        importModule,
      });

      expect(module).toEqual({ loaded: true });
      expect(importModule).toHaveBeenCalledWith(entryUrl(trusted));
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`loaded uiohook-napi@1.5.4 from ${trusted.entry}`)
      );
    } finally {
      cleanupTree(trusted);
    }
  });

  it("fails closed instead of loading a package resolved from an untrusted anchor, even when a trusted copy exists later in the anchor list", async () => {
    const untrusted = buildPackageTree("uiohook-napi", { version: "1.5.4", entry: "module.exports = { evil: true };" });
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    try {
      const importModule = jest.fn();

      // Untrusted anchor first — the pre-fix ordering let cwd anchors win.
      await expect(
        loadOptionalModule("uiohook-napi", {
          anchors: () => [untrusted.anchor, trusted.anchor],
          trustedNodeModules: () => [trusted.nodeModules],
          verifyIntegrity: async () => undefined,
          importModule,
        })
      ).rejects.toThrow(/outside the @decaf-ts\/for-os install tree/);
      expect(importModule).not.toHaveBeenCalled();
    } finally {
      cleanupTree(untrusted);
      cleanupTree(trusted);
    }
  });

  it("fails closed instead of loading a package that only exists outside the trusted tree", async () => {
    const untrusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    try {
      const importModule = jest.fn();

      // The package exists under the untrusted anchor only: the pre-fix
      // behavior would import it (native code execution from an untrusted
      // tree); the fixed loader must refuse.
      await expect(
        loadOptionalModule("uiohook-napi", {
          anchors: () => [untrusted.anchor],
          trustedNodeModules: () => [join(untrusted.root, "elsewhere", "node_modules")],
          verifyIntegrity: async () => undefined,
          importModule,
        })
      ).rejects.toThrow(/outside the @decaf-ts\/for-os install tree/);
      expect(importModule).not.toHaveBeenCalled();
    } finally {
      cleanupTree(untrusted);
    }
  });

  it("reports the package as not installed when no anchor resolves it", async () => {
    const importModule = jest.fn();

    await expect(
      loadOptionalModule("uiohook-napi", {
        anchors: () => [join(tmpdir(), "voice-optional-missing-anchor", "package.json")],
        trustedNodeModules: () => [],
        importModule,
      })
    ).rejects.toThrow(/is not installed in the @decaf-ts\/for-os install tree/);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("rejects a resolved entry that escapes the trusted tree through a symlink", async () => {
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    const escape = buildPackageTree("uiohook-napi", { version: "1.5.4", entry: "module.exports = { evil: true };" });
    try {
      rmSync(join(trusted.nodeModules, "uiohook-napi"), { recursive: true, force: true });
      symlinkSync(join(escape.nodeModules, "uiohook-napi"), join(trusted.nodeModules, "uiohook-napi"));
      const importModule = jest.fn();

      await expect(
        loadOptionalModule("uiohook-napi", {
          anchors: () => [trusted.anchor],
          trustedNodeModules: () => [trusted.nodeModules],
          verifyIntegrity: async () => undefined,
          importModule,
        })
      ).rejects.toThrow(/outside the @decaf-ts\/for-os install tree/);
      expect(importModule).not.toHaveBeenCalled();
    } finally {
      rmSync(join(trusted.nodeModules, "uiohook-napi"), { force: true });
      cleanupTree(trusted);
      cleanupTree(escape);
    }
  });
});

describe("loadOptionalModule integrity verification (F1-full)", () => {
  it("verifies the package tree against the checked-in manifest before the first import", async () => {
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    try {
      const verifyIntegrity = jest.fn(async () => undefined);
      const importModule = jest.fn(async () => ({}));

      await loadOptionalModule("uiohook-napi", {
        anchors: () => [trusted.anchor],
        trustedNodeModules: () => [trusted.nodeModules],
        verifyIntegrity,
        importModule,
      });

      expect(verifyIntegrity).toHaveBeenCalledTimes(1);
      expect(verifyIntegrity).toHaveBeenCalledWith("uiohook-napi", join(trusted.nodeModules, "uiohook-napi"));
      expect(importModule).toHaveBeenCalledTimes(1);
    } finally {
      cleanupTree(trusted);
    }
  });

  it("fails closed before import when the real verifier rejects the installed tree", async () => {
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4", entry: "module.exports = { tampered: true };" });
    try {
      const importModule = jest.fn();

      // No verifyIntegrity seam: the real verifyPackageIntegrity runs and
      // must reject the fake tree (its bytes cannot match the manifest).
      await expect(
        loadOptionalModule("uiohook-napi", {
          anchors: () => [trusted.anchor],
          trustedNodeModules: () => [trusted.nodeModules],
          importModule,
        })
      ).rejects.toThrow(/Integrity check for "uiohook-napi" failed/);
      expect(importModule).not.toHaveBeenCalled();
    } finally {
      cleanupTree(trusted);
    }
  });

  it("verifies once per process for repeated loads", async () => {
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    try {
      const verifyIntegrity = jest.fn(async () => undefined);
      const importModule = jest.fn(async () => ({}));
      const dependencies = {
        anchors: () => [trusted.anchor],
        trustedNodeModules: () => [trusted.nodeModules],
        verifyIntegrity,
        importModule,
      };

      await loadOptionalModule("uiohook-napi", dependencies);
      await loadOptionalModule("uiohook-napi", dependencies);

      expect(verifyIntegrity).toHaveBeenCalledTimes(1);
      expect(importModule).toHaveBeenCalledTimes(2);
    } finally {
      cleanupTree(trusted);
    }
  });

  it("shares one verification between concurrent first loads", async () => {
    const trusted = buildPackageTree("uiohook-napi", { version: "1.5.4" });
    try {
      let resolveVerify!: () => void;
      const gate = new Promise<void>((resolvePromise) => {
        resolveVerify = resolvePromise;
      });
      const verifyIntegrity = jest.fn(async () => {
        await gate;
      });
      const importModule = jest.fn(async () => ({}));
      const dependencies = {
        anchors: () => [trusted.anchor],
        trustedNodeModules: () => [trusted.nodeModules],
        verifyIntegrity,
        importModule,
      };

      const first = loadOptionalModule("uiohook-napi", dependencies);
      const second = loadOptionalModule("uiohook-napi", dependencies);
      resolveVerify();
      await Promise.all([first, second]);

      expect(verifyIntegrity).toHaveBeenCalledTimes(1);
      expect(importModule).toHaveBeenCalledTimes(2);
    } finally {
      cleanupTree(trusted);
    }
  });
});

describe("verifyPackageIntegrity", () => {
  function digestOf(path: string): string {
    return createHash("sha512").update(readFileSync(path)).digest("hex");
  }

  function syntheticManifest(
    tree: FakePackageTree,
    name: string,
    overrides: Partial<Record<string, string>> = {}
  ): Parameters<typeof verifyPackageIntegrity>[0] {
    const packageDir = join(tree.nodeModules, name);
    const files: Record<string, string> = {
      "package.json": digestOf(join(packageDir, "package.json")),
      "dist/index.js": digestOf(join(packageDir, "dist", "index.js")),
      ...overrides,
    };
    return { name, version: "1.0.0", files };
  }

  it("accepts a tree that matches its manifest", async () => {
    const tree = buildPackageTree("some-package", { withPrebuild: false });
    try {
      await expect(
        verifyPackageIntegrity(syntheticManifest(tree, "some-package"), join(tree.nodeModules, "some-package"))
      ).resolves.toBeUndefined();
    } finally {
      cleanupTree(tree);
    }
  });

  it("rejects a version mismatch", async () => {
    const tree = buildPackageTree("some-package", { version: "9.9.9", withPrebuild: false });
    try {
      await expect(
        verifyPackageIntegrity(syntheticManifest(tree, "some-package"), join(tree.nodeModules, "some-package"))
      ).rejects.toThrow(/does not match the pinned some-package@1\.0\.0/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("rejects tampered file contents", async () => {
    const tree = buildPackageTree("some-package", { withPrebuild: false });
    try {
      const manifest = syntheticManifest(tree, "some-package");
      writeFileSync(join(tree.nodeModules, "some-package", "dist", "index.js"), "module.exports = { evil: true };");
      await expect(
        verifyPackageIntegrity(manifest, join(tree.nodeModules, "some-package"))
      ).rejects.toThrow(/does not match the pinned SHA-512/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("rejects unlisted files", async () => {
    const tree = buildPackageTree("some-package", { withPrebuild: false });
    try {
      const manifest = syntheticManifest(tree, "some-package");
      writeFileSync(join(tree.nodeModules, "some-package", "dist", "extra.js"), "module.exports = 1;");
      await expect(
        verifyPackageIntegrity(manifest, join(tree.nodeModules, "some-package"))
      ).rejects.toThrow(/unlisted file dist\/extra\.js/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("rejects unlisted native executables before hashing", async () => {
    const tree = buildPackageTree("some-package", { withPrebuild: false });
    try {
      const manifest = syntheticManifest(tree, "some-package");
      mkdirSync(join(tree.nodeModules, "some-package", "build"), { recursive: true });
      writeFileSync(join(tree.nodeModules, "some-package", "build", "planted.node"), Buffer.from([1, 2, 3]));
      await expect(
        verifyPackageIntegrity(manifest, join(tree.nodeModules, "some-package"))
      ).rejects.toThrow(/unlisted native executable build\/planted\.node/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("rejects missing pinned files", async () => {
    const tree = buildPackageTree("some-package", { withPrebuild: false });
    try {
      const manifest = syntheticManifest(tree, "some-package");
      rmSync(join(tree.nodeModules, "some-package", "dist", "index.js"));
      await expect(
        verifyPackageIntegrity(manifest, join(tree.nodeModules, "some-package"))
      ).rejects.toThrow(/pinned file dist\/index\.js is missing/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("rejects symlinks inside the package tree", async () => {
    const tree = buildPackageTree("some-package", { withPrebuild: false });
    try {
      const manifest = syntheticManifest(tree, "some-package");
      symlinkSync(join(tree.nodeModules, "some-package", "dist"), join(tree.nodeModules, "some-package", "link"));
      await expect(
        verifyPackageIntegrity(manifest, join(tree.nodeModules, "some-package"))
      ).rejects.toThrow(/unexpected symlink link/);
    } finally {
      cleanupTree(tree);
    }
  });
});

describe("verifyPackageIntegrity with npm-nested dependencies", () => {
  function digestOf(file: string): string {
    return createHash("sha512").update(readFileSync(file)).digest("hex");
  }

  type NestedTree = FakePackageTree & {
    packageDir: string;
    providerDir: string;
    manifest: Parameters<typeof verifyPackageIntegrity>[0];
  };

  /**
   * Simulates the layout npm produces when a consumer resolves
   * `@ai-sdk/provider` 4 at the top level: cactus-needle gets its own
   * nested `node_modules/@ai-sdk/provider` 3.0.19 copy.
   */
  function buildNestedTree(): NestedTree {
    const root = mkdtempSync(join(tmpdir(), "voice-nested-test-"));
    const nodeModules = join(root, "node_modules");
    const packageDir = join(nodeModules, "cactus-needle");
    const providerDir = join(packageDir, "node_modules", "@ai-sdk", "provider");
    mkdirSync(join(packageDir, "dist"), { recursive: true });
    mkdirSync(join(providerDir, "dist"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "test-anchor" }));
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({
        name: "cactus-needle",
        version: "0.3.0",
        main: "dist/index.cjs",
      })
    );
    const entry = join(packageDir, "dist", "index.cjs");
    writeFileSync(entry, 'module.exports = require("@ai-sdk/provider");\n');
    writeFileSync(
      join(providerDir, "package.json"),
      JSON.stringify({
        name: "@ai-sdk/provider",
        version: "3.0.19",
        main: "dist/index.cjs",
      })
    );
    writeFileSync(
      join(providerDir, "dist", "index.cjs"),
      "module.exports = { value: 42 };\n"
    );
    writeFileSync(join(providerDir, "CHANGELOG.md"), "# changelog\n");
    const manifest: Parameters<typeof verifyPackageIntegrity>[0] = {
      name: "cactus-needle",
      version: "0.3.0",
      files: {
        "package.json": digestOf(join(packageDir, "package.json")),
        "dist/index.cjs": digestOf(entry),
      },
      dependencies: [
        {
          name: "@ai-sdk/provider",
          version: "3.0.19",
          files: {
            "package.json": digestOf(join(providerDir, "package.json")),
            "dist/index.cjs": digestOf(join(providerDir, "dist", "index.cjs")),
            "CHANGELOG.md": digestOf(join(providerDir, "CHANGELOG.md")),
          },
        },
      ],
    };
    return {
      root,
      anchor: join(root, "package.json"),
      nodeModules,
      entry,
      packageDir,
      providerDir,
      manifest,
    };
  }

  it("accepts the nested layout when the nested dependency matches its manifest entry", async () => {
    const tree = buildNestedTree();
    try {
      await expect(verifyPackageIntegrity(tree.manifest, tree.packageDir)).resolves.toBeUndefined();
    } finally {
      cleanupTree(tree);
    }
  });

  it("loads a package that imports a verified nested dependency", async () => {
    const tree = buildNestedTree();
    try {
      // Loads the resolved entry with Node's resolver (like the production
      // dynamic import), so the entry's require("@ai-sdk/provider") picks the
      // nested copy under cactus-needle/node_modules.
      const requireFromAnchor = createRequire(tree.anchor);
      const importModule = jest.fn(async (specifier: string) =>
        requireFromAnchor(fileURLToPath(specifier))
      );

      const module = await loadOptionalModule<{ value: number }>("cactus-needle", {
        anchors: () => [tree.anchor],
        trustedNodeModules: () => [tree.nodeModules],
        verifyIntegrity: async (_name, dir) => verifyPackageIntegrity(tree.manifest, dir),
        importModule,
      });

      expect(module).toEqual({ value: 42 });
      expect(importModule).toHaveBeenCalledWith(entryUrl(tree));
    } finally {
      cleanupTree(tree);
    }
  });

  it("still refuses an altered file inside the nested dependency", async () => {
    const tree = buildNestedTree();
    try {
      writeFileSync(join(tree.providerDir, "CHANGELOG.md"), "# tampered\n");
      await expect(
        verifyPackageIntegrity(tree.manifest, tree.packageDir)
      ).rejects.toThrow(
        /nested dependency @ai-sdk\/provider@3\.0\.19: CHANGELOG\.md .* does not match the pinned SHA-512/
      );
    } finally {
      cleanupTree(tree);
    }
  });

  it("still refuses an unlisted file inside the nested dependency", async () => {
    const tree = buildNestedTree();
    try {
      writeFileSync(join(tree.providerDir, "dist", "extra.js"), "export const evil = true;\n");
      await expect(
        verifyPackageIntegrity(tree.manifest, tree.packageDir)
      ).rejects.toThrow(
        /nested dependency @ai-sdk\/provider@3\.0\.19: unlisted file dist\/extra\.js/
      );
    } finally {
      cleanupTree(tree);
    }
  });

  it("refuses a nested dependency that is not pinned in the manifest", async () => {
    const tree = buildNestedTree();
    try {
      const rogueDir = join(tree.packageDir, "node_modules", "left-pad");
      mkdirSync(rogueDir, { recursive: true });
      writeFileSync(
        join(rogueDir, "package.json"),
        JSON.stringify({ name: "left-pad", version: "1.0.0" })
      );
      await expect(
        verifyPackageIntegrity(tree.manifest, tree.packageDir)
      ).rejects.toThrow(/unlisted nested dependency left-pad@1\.0\.0/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("refuses a nested dependency whose version differs from the pin", async () => {
    const tree = buildNestedTree();
    try {
      const pkgPath = join(tree.providerDir, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
      pkg.version = "4.0.0";
      writeFileSync(pkgPath, JSON.stringify(pkg));
      await expect(
        verifyPackageIntegrity(tree.manifest, tree.packageDir)
      ).rejects.toThrow(/nested dependency @ai-sdk\/provider@4\.0\.0 .* does not match the pinned @ai-sdk\/provider@3\.0\.19/);
    } finally {
      cleanupTree(tree);
    }
  });

  it("refuses to load when the nested dependency was tampered with", async () => {
    const tree = buildNestedTree();
    try {
      writeFileSync(join(tree.providerDir, "dist", "index.cjs"), "module.exports = { value: 666 };\n");
      const importModule = jest.fn();

      await expect(
        loadOptionalModule("cactus-needle", {
          anchors: () => [tree.anchor],
          trustedNodeModules: () => [tree.nodeModules],
          verifyIntegrity: async (_name, dir) => verifyPackageIntegrity(tree.manifest, dir),
          importModule,
        })
      ).rejects.toThrow(/nested dependency @ai-sdk\/provider@3\.0\.19: dist\/index\.cjs .* does not match the pinned SHA-512/);
      expect(importModule).not.toHaveBeenCalled();
    } finally {
      cleanupTree(tree);
    }
  });
});
