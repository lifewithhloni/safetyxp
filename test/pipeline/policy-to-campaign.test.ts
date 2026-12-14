import { describe, expect, it } from "@jest/globals";
import { spawnSync } from "node:child_process";
import path from "node:path";

// PGlite and the PDF parser need native dynamic imports, which Jest's CommonJS sandbox blocks, so the
// pipeline runs under node:test (through tsx) and is gated here.
describe("Policy to campaign pipeline (mock provider, in-process database)", () => {
  it("passes", () => {
    const root = path.join(__dirname, "..", "..");
    const result = spawnSync(process.execPath, [
      path.join(root, "node_modules", "tsx", "dist", "cli.mjs"), "--tsconfig", path.join(__dirname, "tsconfig.json"),
      "--test", "--test-reporter=tap", path.join(__dirname, "policy-to-campaign.pipeline.ts"),
    ], { cwd: root, encoding: "utf8", timeout: 580_000 });

    if (result.status !== 0) {
      throw new Error(`node --test exited with ${result.status}\n${result.stdout}\n${result.stderr}`);
    }
    expect(result.stdout).toMatch(/# pass 26\b/);
    expect(result.stdout).toMatch(/# fail 0\b/);
    expect(result.stdout).toMatch(/# skipped 0\b/);
  }, 600_000);
});
