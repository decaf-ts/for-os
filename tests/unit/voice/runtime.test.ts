import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, promises as fsPromises, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../../../src/voice/runtime";

describe("createRuntime temp hygiene seam", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("creates private temp directories under os.tmpdir() with the given prefix", async () => {
    const runtime = createRuntime();
    const directory = await runtime.makeTempDir("with-ai-voice-runtime-test-");
    try {
      expect(directory).toContain(join(tmpdir(), "with-ai-voice-runtime-test-"));
      expect(statSync(directory).isDirectory()).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("removes directory trees synchronously", async () => {
    const runtime = createRuntime();
    const directory = mkdtempSync(join(tmpdir(), "with-ai-voice-runtime-test-"));
    writeFileSync(join(directory, "voice.wav"), "pcm");
    runtime.removeSync(directory, { recursive: true });
    expect(existsSync(directory)).toBe(false);
  });

  it("registers an exit hook that can be removed again", () => {
    const runtime = createRuntime();
    const hook = () => undefined;
    const before = process.listeners("exit").length;
    runtime.onExit(hook);
    expect(process.listeners("exit").length).toBe(before + 1);
    process.removeListener("exit", hook);
    expect(process.listeners("exit").length).toBe(before);
  });

  it("sweeps only stale prefixed temp directories and reports the count", async () => {
    const runtime = createRuntime();
    const stale = mkdtempSync(join(tmpdir(), "with-ai-voice-runtime-test-"));
    const fresh = mkdtempSync(join(tmpdir(), "with-ai-voice-runtime-test-"));
    const unprefixed = mkdtempSync(join(tmpdir(), "unrelated-runtime-test-"));
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    try {
      const removed = await runtime.sweepTempDirs("with-ai-voice-runtime-test-", 24 * 60 * 60 * 1000);

      expect(removed).toBe(1);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
      expect(existsSync(unprefixed)).toBe(true);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
      rmSync(unprefixed, { recursive: true, force: true });
    }
  });

  it("returns zero when the temp directory listing fails", async () => {
    const runtime = createRuntime();
    const spy = jest.spyOn(fsPromises, "readdir").mockRejectedValue(new Error("EACCES"));
    try {
      await expect(runtime.sweepTempDirs("with-ai-voice-", 1000)).resolves.toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("createRuntime hashFile", () => {
  it("measures size and SHA-256 of a file", async () => {
    const runtime = createRuntime();
    const directory = mkdtempSync(join(tmpdir(), "with-ai-voice-runtime-test-"));
    const file = join(directory, "model.bin");
    const content = Buffer.from("whistle model bytes");
    writeFileSync(file, content);
    try {
      await expect(runtime.hashFile(file)).resolves.toEqual({
        size: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects when the file does not exist", async () => {
    const runtime = createRuntime();
    await expect(runtime.hashFile(join(tmpdir(), "with-ai-voice-missing-file"))).rejects.toThrow(
      /ENOENT/
    );
  });
});
