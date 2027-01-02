import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { VOICE_OPTIONAL_PACKAGES } from "../../../src/voice/integrity";

const ROOT = resolve(__dirname, "../../..");
const GENERATOR = pathToFileURL(resolve(ROOT, "scripts/voice-integrity.mjs")).href;
const CHECKED_IN = resolve(ROOT, "src/voice/integrity.ts");

// The generator is an ES module (`.mjs`) and this suite runs through ts-jest's
// CommonJS stack, which cannot `require()` an ES module. Render it in a short
// native-ESM child process instead: it is still the exported `renderManifest`
// being exercised, and it stays hermetic (no network, no npm install).
function renderManifest(entries: unknown): string {
  const driver = `
import { renderManifest } from ${JSON.stringify(GENERATOR)};
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
process.stdout.write(renderManifest(JSON.parse(input)));
`;
  return execFileSync(process.execPath, ["--input-type=module", "-e", driver], {
    input: JSON.stringify(entries),
    encoding: "utf8",
  });
}

describe("voice integrity manifest generator", () => {
  it("renders the checked-in manifest byte-for-byte", () => {
    const rendered = renderManifest(VOICE_OPTIONAL_PACKAGES);
    const checkedIn = readFileSync(CHECKED_IN, "utf8");
    expect(rendered).toBe(checkedIn);
  });

  it("emits the for-os module header, not the stale with-ai.cli path", () => {
    const rendered = renderManifest(VOICE_OPTIONAL_PACKAGES);
    expect(rendered).toContain("\n * @module for-os.voice.integrity\n");
    expect(rendered).not.toContain("with-ai.cli.voice");
  });

  it("pins the runtime dependency closure of each optional package", () => {
    const cactus = VOICE_OPTIONAL_PACKAGES.find((entry) => entry.name === "cactus-needle");
    const provider = cactus?.dependencies?.find((entry) => entry.name === "@ai-sdk/provider");
    const uiohook = VOICE_OPTIONAL_PACKAGES.find((entry) => entry.name === "uiohook-napi");

    expect(provider?.files["package.json"]).toBeDefined();
    expect(provider?.dependencies?.map((entry) => entry.name)).toContain("json-schema");
    expect(cactus?.dependencies?.map((entry) => entry.name)).toContain("@types/json-schema");
    expect(uiohook?.dependencies?.map((entry) => entry.name)).toContain("node-gyp-build");
  });
});
