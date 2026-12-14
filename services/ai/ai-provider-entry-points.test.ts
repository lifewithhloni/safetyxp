import { afterAll, describe, expect, it } from "@jest/globals";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Phase 8 Stage S2.2C: provider entry-point boundaries.
 *
 * Every AI provider request must go through the durable job pipeline, which reserves the global and
 * company daily quotas when a job is claimed (migrations 035 and 036). This test scans the
 * repository's non-test source (TypeScript and JavaScript) and fails when any file outside the
 * approved boundaries creates a provider, constructs the OpenAI SDK client, or calls a provider
 * generation method. It also checks that the removed legacy service (ai-content.service, which
 * called the provider without a quota reservation) stays removed.
 *
 * Comments are ignored. Test files, test helpers, dependencies and generated output are not
 * production source and are skipped by the boundary checks.
 */

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
/** Dependencies, generated output, tooling state and VCS data: never scanned. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".next", ".git", ".vercel", ".turbo", "coverage", "dist", "build", "out"]);
const PROVIDER_INTERFACE = "services/ai/ai-provider.ts";

/** Approved boundaries (repository-relative, forward slashes). */
const ALLOWED = {
  /** The factory defines it; the job worker calls it only after a quota-reserving claim. */
  providerFactoryCall: ["services/ai/ai-provider-factory.ts", "services/ai/ai-job.service.ts"],
  /** The factory builds it; the diagnostics script only constructs it (never calls a method). */
  openAiProviderConstruction: ["services/ai/ai-provider-factory.ts", "scripts/verify-openai-config.ts"],
  /** Only the provider itself may construct the OpenAI SDK client. */
  openAiClientConstruction: ["services/ai/providers/openai.provider.ts"],
  /** Only the claimed-job pipeline may call provider generation methods. */
  providerGenerationCall: ["services/ai/ai-job.service.ts"],
};

type Violation = { rule: string; file: string; line: number; text: string };

function isTestPath(relative: string): boolean {
  const segments = relative.split("/");
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(relative)
    || segments[0] === "test" // shared test mocks, fixtures and setup
    || segments.includes("__tests__")
    || segments.includes("__mocks__");
}

function listSourceFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(path.join(directory, entry.name));
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)) && !entry.name.endsWith(".d.ts")) {
        found.push(path.relative(root, path.join(directory, entry.name)).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return found.sort();
}

/**
 * Replaces comments with spaces (newlines kept, so line numbers stay correct). String and template
 * literals are kept: import specifiers are strings. Regular-expression literals are not parsed; a
 * `//` or `/*` inside one would be read as a comment, which can only hide text, never invent a match.
 */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") { out += " "; i += 1; }
    } else if (c === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) { out += source[i] === "\n" ? "\n" : " "; i += 1; }
      if (i < source.length) { out += "  "; i += 2; }
    } else if (c === "'" || c === '"' || c === "`") {
      out += c;
      i += 1;
      while (i < source.length && source[i] !== c) {
        if (source[i] === "\\" && i + 1 < source.length) { out += source[i] + source[i + 1]; i += 2; continue; }
        out += source[i];
        i += 1;
      }
      if (i < source.length) { out += c; i += 1; }
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The provider generation methods, read from the real AIProvider interface (every method returning an AiProviderResponse). */
export function providerGenerationMethods(interfaceSource: string): string[] {
  const body = /export interface AIProvider\s*\{([\s\S]*?)\n\}/.exec(stripComments(interfaceSource))?.[1];
  if (!body) throw new Error(`${PROVIDER_INTERFACE}: AIProvider interface not found`);
  return [...body.matchAll(/(\w+)\??\s*\([^()]*\)\s*:\s*Promise<AiProviderResponse</g)].map((m) => m[1]);
}

function findAll(source: string, pattern: RegExp): Array<{ line: number; text: string }> {
  const hits: Array<{ line: number; text: string }> = [];
  for (const match of source.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))) {
    const index = match.index ?? 0;
    const line = source.slice(0, index).split("\n").length;
    hits.push({ line, text: match[0].trim() });
  }
  return hits;
}

/** Every boundary violation in the non-test source under `root`. */
export function findProviderBoundaryViolations(root: string, methods: string[]): Violation[] {
  const violations: Violation[] = [];
  const rules: Array<{ rule: string; pattern: RegExp; allowed: string[] }> = [
    { rule: "getAIProvider() outside the factory and the claimed-job worker", pattern: /\bgetAIProvider\s*\(/, allowed: ALLOWED.providerFactoryCall },
    { rule: "new OpenAIProvider() outside the factory and the construction-only diagnostics script", pattern: /\bnew\s+OpenAIProvider\s*\(/, allowed: ALLOWED.openAiProviderConstruction },
    { rule: "new OpenAI() (SDK client) outside the OpenAI provider", pattern: /\bnew\s+OpenAI\s*\(/, allowed: ALLOWED.openAiClientConstruction },
    {
      rule: "provider generation method called outside the claimed-job pipeline",
      pattern: new RegExp(`(?:\\?\\.|\\.)\\s*(?:${methods.join("|")})\\s*\\(|\\[\\s*["'\`](?:${methods.join("|")})["'\`]\\s*\\]`),
      allowed: ALLOWED.providerGenerationCall,
    },
  ];
  for (const file of listSourceFiles(root)) {
    if (isTestPath(file)) continue;
    const source = stripComments(readFileSync(path.join(root, file), "utf8"));
    for (const { rule, pattern, allowed } of rules) {
      if (allowed.includes(file)) continue;
      for (const hit of findAll(source, pattern)) violations.push({ rule, file, line: hit.line, ...{ text: hit.text } });
    }
  }
  return violations;
}

/** Files (tests included) that import, require or mock the removed legacy service. */
export function findLegacyServiceImports(root: string): Violation[] {
  const pattern = /\b(?:from|import|require|jest\s*\.\s*(?:mock|doMock|requireActual|requireMock))\s*\(?\s*["'][^"'\n]*\/ai-content\.service(?:\.[cm]?[jt]sx?)?["']/;
  return listSourceFiles(root).flatMap((file) =>
    findAll(stripComments(readFileSync(path.join(root, file), "utf8")), pattern).map((hit) => ({ rule: "imports the removed legacy ai-content.service", file, ...hit })));
}

const format = (violations: Violation[]) =>
  violations.map((v) => `  ${v.file}:${v.line}  ${v.rule}  [${v.text}]`).join("\n");

const methods = providerGenerationMethods(readFileSync(path.join(REPO_ROOT, PROVIDER_INTERFACE), "utf8"));

describe("AI provider entry points (quota-reserved job pipeline only)", () => {
  it("reads the generation methods from the real AIProvider interface", () => {
    expect(methods).toEqual(expect.arrayContaining([
      "analyzePolicy", "generateSummary", "generateLearningObjectives", "generateLessons", "generateQuiz",
      "generateScenarios", "generateFlashcards", "generateKeyRules", "validateContentGrounding", "generateRiskInsight",
    ]));
    expect(methods).not.toContain("setRequestBudget");
  });

  it("no production source creates a provider, the SDK client, or calls a generation method outside the approved boundaries", () => {
    const violations = findProviderBoundaryViolations(REPO_ROOT, methods);
    if (violations.length > 0) {
      throw new Error(
        "AI provider entry-point violations. Provider requests must go through the claimed-job pipeline "
        + "(services/ai/ai-job.service.ts), which reserves daily quota first:\n" + format(violations),
      );
    }
  });

  it("the approved boundaries are really in use (the guard is not vacuous)", () => {
    const read = (file: string) => stripComments(readFileSync(path.join(REPO_ROOT, file), "utf8"));
    expect(listSourceFiles(REPO_ROOT).filter((file) => !isTestPath(file)).length).toBeGreaterThan(100);
    expect(read("services/ai/ai-job.service.ts")).toMatch(/\bgetAIProvider\s*\(/);
    expect(read("services/ai/ai-job.service.ts")).toMatch(/provider\.analyzePolicy\s*\(/);
    expect(read("services/ai/ai-provider-factory.ts")).toMatch(/\bnew\s+OpenAIProvider\s*\(/);
    expect(read("services/ai/providers/openai.provider.ts")).toMatch(/\bnew\s+OpenAI\s*\(/);
  });

  it("the diagnostics script only constructs the provider and never calls a generation method", () => {
    const script = stripComments(readFileSync(path.join(REPO_ROOT, "scripts/verify-openai-config.ts"), "utf8"));
    expect(script).toMatch(/\bnew\s+OpenAIProvider\s*\(/);
    for (const method of methods) expect(script).not.toMatch(new RegExp(`\\b${method}\\b`));
  });

  it("the legacy ai-content.service is removed: no file, no barrel export, no import (tests included)", () => {
    expect(existsSync(path.join(REPO_ROOT, "services/ai/ai-content.service.ts"))).toBe(false);
    expect(stripComments(readFileSync(path.join(REPO_ROOT, "services/ai/index.ts"), "utf8"))).not.toMatch(/ai-content\.service/);
    const imports = findLegacyServiceImports(REPO_ROOT);
    if (imports.length > 0) throw new Error(`The removed legacy service is still referenced:\n${format(imports)}`);
  });
});

describe("the guard itself (isolated temporary fixture tree, never the repository)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "s22c-provider-guard-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const write = (relative: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), content);
  };

  write("services/ai/ai-provider-factory.ts", "export function getAIProvider() { return new OpenAIProvider(); }\n");
  write("services/ai/ai-job.service.ts", "const provider = getAIProvider();\nawait provider.analyzePolicy(a, b);\n");
  write("services/ai/providers/openai.provider.ts", "this.client = new OpenAI({});\nasync analyzePolicy(d, t) {}\n");
  write("app/api/rogue/route.ts", [
    "import { getAIProvider } from \"@/services/ai/ai-provider-factory\";",
    "const p = getAIProvider();",
    "await p.generateSummary(d, a, t);",
    "await p?.generateRiskInsight(c);",
    "await p[\"generateQuiz\"](d, a, t);",
    "const sdk = new OpenAI({ apiKey });",
    "const direct = new OpenAIProvider(key);",
  ].join("\n"));
  write("lib/commented.ts", "// getAIProvider(); provider.generateSummary(x)\n/* new OpenAI({}) */\nexport const ok = 1;\n");
  write("services/ai/rogue.test.ts", "getAIProvider(); provider.generateSummary(x); new OpenAI({});\n");
  write("test/mocks/helper.ts", "getAIProvider();\n");
  write("node_modules/pkg/index.js", "getAIProvider();\n");
  write(".next/server/chunk.js", "getAIProvider();\n");
  write("services/ai/uses-legacy.test.ts", "import { analyzePolicy } from \"@/services/ai/ai-content.service\";\n");
  write("services/ai/mocks-legacy.ts", "jest.mock(\"./ai-content.service\");\n");

  it("flags every forbidden call in production source, with repository-relative paths and line numbers", () => {
    const found = findProviderBoundaryViolations(root, methods).map((v) => `${v.file}:${v.line}`);
    expect(found.sort()).toEqual([
      "app/api/rogue/route.ts:2", // getAIProvider()
      "app/api/rogue/route.ts:3", // .generateSummary(
      "app/api/rogue/route.ts:4", // ?.generateRiskInsight(
      "app/api/rogue/route.ts:5", // ["generateQuiz"]
      "app/api/rogue/route.ts:6", // new OpenAI(
      "app/api/rogue/route.ts:7", // new OpenAIProvider(
    ].sort());
  });

  it("ignores comments, tests, test helpers, dependencies and generated output; allows the approved files", () => {
    const files = new Set(findProviderBoundaryViolations(root, methods).map((v) => v.file));
    for (const file of ["lib/commented.ts", "services/ai/rogue.test.ts", "test/mocks/helper.ts", "node_modules/pkg/index.js", ".next/server/chunk.js",
      "services/ai/ai-provider-factory.ts", "services/ai/ai-job.service.ts", "services/ai/providers/openai.provider.ts"]) {
      expect(files.has(file)).toBe(false);
    }
  });

  it("finds imports and mocks of the removed legacy service, in tests too", () => {
    expect(findLegacyServiceImports(root).map((v) => v.file).sort()).toEqual(["services/ai/mocks-legacy.ts", "services/ai/uses-legacy.test.ts"]);
  });
});
