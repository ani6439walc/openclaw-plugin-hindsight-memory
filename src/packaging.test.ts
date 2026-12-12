import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(__dirname, "..");
const manifest = JSON.parse(
  readFileSync(resolve(packageDir, "package.json"), "utf-8"),
);

describe("package hygiene", () => {
  it("ships the compiled entry and manifest with only the runtime client dependency", () => {
    expect(manifest.files).toEqual([
      "README.md",
      "package.json",
      "openclaw.plugin.json",
      "dist",
    ]);
    expect(manifest.openclaw.extensions).toEqual(["./dist/index.js"]);
    expect(manifest.dependencies).toEqual({
      "@vectorize-io/hindsight-client": "1.3.2",
    });
  });
});
