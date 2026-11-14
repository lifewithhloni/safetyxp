import { describe, expect, it } from "@jest/globals";
import { spawnSync } from "node:child_process";
import path from "node:path";

// PGlite needs native ESM dynamic imports, which Jest's CommonJS sandbox blocks,
// so the SQL regression suites run under node:test and are gated here.
function runNodeTestSuite(file: string) {
  const suite = path.join(__dirname, file);
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", suite], { encoding: "utf8", timeout: 180_000 });

  if (result.status !== 0) {
    throw new Error(`node --test exited with ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  expect(result.stdout).toMatch(/# fail 0/);
}

describe("ai_generation_jobs migration regression suite", () => {
  it("passes against a local in-process Postgres", () => {
    runNodeTestSuite("ai-generation-jobs-migrations.test.mjs");
  }, 200_000);
});

describe("Phase 8 and security migration integration suite", () => {
  it("passes against a local in-process Postgres", () => {
    runNodeTestSuite("phase8-security-integration.test.mjs");
  }, 200_000);
});
