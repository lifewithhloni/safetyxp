import { describe, expect, it } from "@jest/globals";
import { spawnSync } from "node:child_process";
import path from "node:path";

// PGlite needs native ESM dynamic imports, which Jest's CommonJS sandbox blocks,
// so the migration 029 suite runs under node:test and is gated here.
describe("policy-documents bucket configuration (migration 029) suite", () => {
  it("passes against a local in-process Postgres", () => {
    const suite = path.join(__dirname, "policy-document-bucket-config.test.mjs");
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", suite], { encoding: "utf8", timeout: 180_000 });

    if (result.status !== 0) {
      throw new Error(`node --test exited with ${result.status}\n${result.stdout}\n${result.stderr}`);
    }
    expect(result.stdout).toMatch(/# fail 0/);
  }, 200_000);
});
