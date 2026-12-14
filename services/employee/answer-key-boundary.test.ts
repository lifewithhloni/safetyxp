import { describe, expect, it } from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Employee Integration Phase 1: the static answer-key boundary.
 *
 * Employee pages, all components and the employee data types must never name an answer-key column or
 * the service-role client, and no client component may import the server-only employee services. The
 * quiz demo (Phase 4) and the scenario demo (Phase 5), which shipped answer data to the browser, are
 * deleted; this test guards the real column names.
 *
 * Phase 4 (owner decision D1): after a PASSING quiz submission the employee sees per-question feedback,
 * including explanations. The word "explanation" is therefore allowed in exactly the three files that
 * carry that passing feedback (QUIZ_PASS_FEEDBACK_FILES); it stays forbidden everywhere else scanned.
 *
 * Phase 5 (owner decisions D1, D2): after the one scenario submission the employee sees per-scenario
 * feedback, including recommended responses and explanations. "explanation" is likewise allowed in the
 * scenario feedback files (SCENARIO_FEEDBACK_FILES). correct_response stays forbidden everywhere scanned.
 */

const ROOT = path.resolve(__dirname, "..", "..");
const EMPLOYEE_PAGE_DIRS = ["app/today", "app/lesson", "app/quick-check", "app/scenario", "app/mission-complete"];
const SCANNED = [...EMPLOYEE_PAGE_DIRS, "components", "types/employee-training.ts"];
const FORBIDDEN = ["correct_answer", "correct_response", "explanation", "supabaseAdmin"];
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function sourceFiles(relative: string): string[] {
  const absolute = path.join(ROOT, relative);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    return [];
  }
  if (stats.isFile()) return SOURCE.test(absolute) ? [absolute] : [];
  return readdirSync(absolute).flatMap((name) => (name === "node_modules" ? [] : sourceFiles(path.join(relative, name))));
}

function isClientModule(text: string) {
  return /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*\s*["']use client["']/.test(text);
}

// components/admin/ is the administrators' content review UI, which shows explanations to admins by
// design (components/admin/content-review/*). It is not employee-facing, so it is outside this scan;
// the client-import check below still covers it.
const ADMIN_COMPONENTS = path.join(ROOT, "components", "admin") + path.sep;
const scanned = [...new Set(SCANNED.flatMap(sourceFiles))]
  .filter((file) => !/\.test\.[tj]sx?$/.test(file))
  .filter((file) => !file.startsWith(ADMIN_COMPONENTS));

const QUIZ_PASS_FEEDBACK_FILES = ["components/employee/quiz-form.tsx", "components/employee/quiz-submission.ts", "types/employee-training.ts"];
const SCENARIO_FEEDBACK_FILES = ["components/employee/scenario-form.tsx", "components/employee/scenario-submission.ts", "types/employee-training.ts"];
const FEEDBACK_FILES = [...new Set([...QUIZ_PASS_FEEDBACK_FILES, ...SCENARIO_FEEDBACK_FILES])];
const relativePath = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");
const importsOf = (text: string) => [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]).sort();

describe("employee answer-key boundary", () => {
  it("scans the employee pages, components and employee types", () => {
    const relative = scanned.map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
    expect(relative).toContain("types/employee-training.ts");
    expect(relative).toContain("app/today/page.tsx");
    expect(relative).toContain("app/quick-check/page.tsx");
    expect(relative).toContain("app/quick-check/[missionId]/page.tsx");
    expect(relative).toContain("components/employee/quiz-form.tsx");
    expect(relative).toContain("components/employee/quiz-submission.ts");
    expect(relative).toContain("components/employee/training-request.ts");
    expect(relative).toContain("components/employee/today-task-card.tsx");
    expect(relative).toContain("components/employee/today-status.tsx");
    expect(relative).toContain("app/lesson/[missionId]/page.tsx");
    expect(relative).toContain("components/employee/lesson-completion.ts");
    expect(relative).toContain("components/employee/lesson-completion-button.tsx");
    expect(relative).toContain("app/scenario/page.tsx");
    expect(relative).toContain("app/scenario/[missionId]/page.tsx");
    expect(relative).toContain("components/employee/scenario-form.tsx");
    expect(relative).toContain("components/employee/scenario-submission.ts");
    expect(relative.some((file) => file.startsWith("components/admin/"))).toBe(false);
  });

  it.each(FORBIDDEN)("no scanned file mentions %s (except the feedback files for explanation)", (word) => {
    const offenders = scanned
      .filter((file) => !(word === "explanation" && FEEDBACK_FILES.includes(relativePath(file))))
      .filter((file) => readFileSync(file, "utf8").includes(word));
    expect(offenders.map((file) => path.relative(ROOT, file))).toEqual([]);
  });

  it("explanations and correct answers appear in the quiz form only as passing feedback, never in a page read", () => {
    const page = read("app/quick-check/[missionId]/page.tsx");
    for (const word of ["explanation", "correctAnswer", "correctOptionIndex", "isCorrect", "correct_answer", "feedback"]) expect(page).not.toContain(word);
    const readService = read("services/employee/training-read.service.ts");
    expect(readService).not.toMatch(/correctAnswer|correctOptionIndex|isCorrect/);
    // The form reads feedback only from a "passed" state, which only interpretQuizResponse creates.
    const form = read("components/employee/quiz-form.tsx");
    expect(form).toMatch(/state\.status === "passed"/);
    expect([...form.matchAll(/state\.feedback/g)]).toHaveLength(1);
    const logic = read("components/employee/quiz-submission.ts");
    expect(logic).toMatch(/if \(!passed\) \{\s*\/\/[^\n]*\n\s*if \(field\(result, "feedback"\) !== undefined\)/);
  });

  it("scenario recommended responses and explanations appear only as submission feedback, never in a page read", () => {
    const page = read("app/scenario/[missionId]/page.tsx");
    for (const word of ["explanation", "correctResponse", "correctOptionIndex", "isCorrect", "correct_response", "feedback", "XP"]) expect(page).not.toContain(word);
    expect(read("services/employee/training-read.service.ts")).not.toMatch(/correctResponse|correctOptionIndex|isCorrect/);
    // The form reads feedback only from a "submitted" state, which only interpretScenarioResponse creates.
    const form = read("components/employee/scenario-form.tsx");
    expect(form).toMatch(/state\.status === "submitted"/);
    expect([...form.matchAll(/state\.feedback/g)]).toHaveLength(1);
    // No overall score or count is shown or carried to the browser (D2).
    expect(form).not.toMatch(/correctCount|scenarioCount|\bscore\b/i);
    expect(read("components/employee/scenario-submission.ts")).not.toMatch(/correctCount|scenarioCount/);
    expect(read("app/api/training/missions/[missionId]/scenario/route.ts")).not.toMatch(/correctCount|scenarioCount|xpAwarded/);
  });

  it("the old scenario demo is gone and nothing refers to it", () => {
    for (const file of ["components/forms/scenario-form.tsx", "services/scenario.service.ts"]) {
      expect(() => statSync(path.join(ROOT, file))).toThrow();
    }
    const referrers = [...new Set(["app", "components", "lib", "services", "hooks", "constants"].flatMap(sourceFiles))]
      .filter((file) => !/\.test\.[tj]sx?$/.test(file))
      .filter((file) => /forms\/scenario-form|services\/scenario\.service|getScenarioQuestion|150 XP/.test(readFileSync(file, "utf8")))
      .map(relativePath);
    expect(referrers).toEqual([]);
  });

  it("the old quiz demo is gone and nothing refers to it", () => {
    for (const file of ["components/forms/quiz-form.tsx", "services/quiz.service.ts"]) {
      expect(() => statSync(path.join(ROOT, file))).toThrow();
    }
    const referrers = [...new Set(["app", "components", "lib", "services", "hooks", "constants"].flatMap(sourceFiles))]
      .filter((file) => !/\.test\.[tj]sx?$/.test(file))
      .filter((file) => /forms\/quiz-form|services\/quiz\.service|getQuizQuestion/.test(readFileSync(file, "utf8")))
      .map(relativePath);
    expect(referrers).toEqual([]);
  });

  it("no client module imports the employee services or the Supabase admin client", () => {
    const clientFiles = [...new Set(["app", "components", "lib", "hooks"].flatMap(sourceFiles))]
      .filter((file) => !/\.test\.[tj]sx?$/.test(file))
      .filter((file) => isClientModule(readFileSync(file, "utf8")));
    expect(clientFiles.length).toBeGreaterThan(0);
    const offenders = clientFiles.filter((file) =>
      /from\s+["'](?:@\/|(?:\.\.?\/)+)(?:services\/employee\/|lib\/supabase\/admin|lib\/auth\/employee-session)/.test(readFileSync(file, "utf8")),
    );
    expect(offenders.map((file) => path.relative(ROOT, file))).toEqual([]);
  });

  it("the employee read and submission services and the page guard are server-only", () => {
    for (const file of ["services/employee/training-read.service.ts", "services/employee/training-submission.service.ts", "lib/auth/employee-session.ts"]) {
      expect(readFileSync(path.join(ROOT, file), "utf8")).toMatch(/^import "server-only";/);
    }
  });

  it("the lesson completion client modules import nothing server-side", () => {
    const button = readFileSync(path.join(ROOT, "components/employee/lesson-completion-button.tsx"), "utf8");
    expect(isClientModule(button)).toBe(true);
    const imports = [...button.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]).sort();
    expect(imports).toEqual(["@/components/employee/lesson-completion", "lucide-react", "next/link", "next/navigation", "react"]);
    // Phase 4 (D5): the lesson logic's only import is the shared, import-free helper module.
    expect(importsOf(read("components/employee/lesson-completion.ts"))).toEqual(["@/components/employee/training-request"]);
    expect(read("components/employee/training-request.ts")).not.toMatch(/^\s*import\s/m);
  });

  it("the quiz client modules import nothing server-side", () => {
    const form = read("components/employee/quiz-form.tsx");
    expect(isClientModule(form)).toBe(true);
    expect(importsOf(form)).toEqual([
      "@/components/employee/quiz-submission", "@/types/employee-training", "lucide-react", "next/link", "next/navigation", "react",
    ]);
    const logic = read("components/employee/quiz-submission.ts");
    expect(importsOf(logic)).toEqual(["@/components/employee/training-request", "@/types/employee-training"]);
    expect(logic).toMatch(/^import type \{[^}]*\} from "@\/types\/employee-training";$/m);
  });

  it("the scenario client modules import nothing server-side and do not reuse the quiz module", () => {
    const form = read("components/employee/scenario-form.tsx");
    expect(isClientModule(form)).toBe(true);
    expect(importsOf(form)).toEqual([
      "@/components/employee/scenario-submission", "@/types/employee-training", "lucide-react", "next/link", "next/navigation", "react",
    ]);
    const logic = read("components/employee/scenario-submission.ts");
    expect(importsOf(logic)).toEqual(["@/components/employee/training-request", "@/types/employee-training"]);
    expect(logic).toMatch(/^import type \{[^}]*\} from "@\/types\/employee-training";$/m);
  });

  it("the submission service only calls the approved training functions and never touches a table", () => {
    const text = readFileSync(path.join(ROOT, "services/employee/training-submission.service.ts"), "utf8");
    expect(text).not.toMatch(/\.(from|select|insert|update|upsert|delete)\(/);
    const rpcCalls = [...text.matchAll(/\.rpc\(([^,)]*)/g)].map((match) => match[1].trim());
    expect(rpcCalls).toEqual(["operation"]);
    const operations = text.match(/type Operation = ([^;]+);/)?.[1].split("|").map((value) => value.trim().replace(/"/g, ""));
    expect(operations).toEqual(["complete_lesson_mission", "submit_quiz_attempt", "submit_scenario_responses"]);
  });

  it("only the training submission service calls the training functions", () => {
    const callers = [...new Set(["app", "components", "lib", "services", "hooks"].flatMap(sourceFiles))]
      .filter((file) => !/\.test\.[tj]sx?$/.test(file))
      .filter((file) => /["'`](?:complete_lesson_mission|submit_quiz_attempt|submit_scenario_responses)["'`]/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
    expect(callers).toEqual(["services/employee/training-submission.service.ts"]);
  });

  it("the employee read service never selects all columns or names an answer column in a projection", () => {
    const text = readFileSync(path.join(ROOT, "services/employee/training-read.service.ts"), "utf8");
    const selects = [...text.matchAll(/\.select\(\s*"([^"]*)"/g)].map((match) => match[1]);
    expect(selects.length).toBeGreaterThan(0);
    // Phase 6: the mission's own stored award is read in exactly one pinned daily_missions projection.
    // xp_reward stays forbidden in every other projection, content tables included.
    const missionProjection = "id, campaign_id, employee_id, module_id, type, status, estimated_minutes, xp_reward";
    expect([...text.matchAll(/\.from\("daily_missions"\)\s*\.select\("([^"]*)"\)/g)].map((match) => match[1]).filter((columns) => columns.includes("xp_reward"))).toEqual([missionProjection]);
    expect(selects.filter((columns) => columns === missionProjection)).toHaveLength(1);
    for (const columns of selects.filter((value) => value !== missionProjection)) {
      expect(columns).not.toContain("*");
      for (const column of ["correct_answer", "correct_response", "explanation", "learning_objective", "difficulty", "xp_reward", "source_"]) {
        expect(columns).not.toContain(column);
      }
    }
    expect(text).not.toMatch(/\.select\(\s*\)/);
    expect(text).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it("XP is read only by the employee read service, through the RLS client, and only displayed elsewhere (Phase 6)", () => {
    const service = read("services/employee/training-read.service.ts");
    expect([...service.matchAll(/(\w+)\s*\.from\("employee_xp"\)\s*\.select\("([^"]*)"\)/g)].map((match) => [match[1], match[2]])).toEqual([["supabase", "total_xp"]]);
    // The admin client reads exactly the two content tables and nothing else.
    expect([...service.matchAll(/supabaseAdmin\s*\.from\("([^"]*)"\)/g)].map((match) => match[1])).toEqual(["quiz_questions", "scenarios"]);
    const readers = [...new Set(["app", "components", "lib", "services", "hooks", "providers"].flatMap(sourceFiles))]
      .filter((file) => !/\.test\.[tj]sx?$/.test(file))
      .filter((file) => /["'`]employee_xp["'`]/.test(readFileSync(file, "utf8")))
      .map(relativePath);
    expect(readers).toEqual(["services/employee/training-read.service.ts"]);

    const component = read("components/employee/completion-xp.tsx");
    expect(importsOf(component)).toEqual(["@/types/employee-training"]);
    const code = component.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(/(?:xpEarned|totalXp)\s*[-+*\/%]|[-+*%]\s*(?:xpEarned|totalXp)|reduce\(|useState|fetch\(|\?\?|\|\|/);

    const pages = ["app/lesson/[missionId]/page.tsx", "app/quick-check/[missionId]/page.tsx", "app/scenario/[missionId]/page.tsx"];
    for (const page of pages) expect(read(page)).not.toMatch(/searchParams|xpAwarded|xp\.service/);
    const users = scanned.filter((file) => /completion-xp["']/.test(readFileSync(file, "utf8"))).map(relativePath).sort();
    expect(users).toEqual([...pages].sort());
    // The browser request modules and the routes still carry no award, so none can come from a response.
    for (const file of ["lesson-completion.ts", "lesson-completion-button.tsx", "quiz-submission.ts", "quiz-form.tsx", "scenario-submission.ts", "scenario-form.tsx"]) {
      expect(read(`components/employee/${file}`)).not.toMatch(/xpAwarded|xpEarned|totalXp|total_xp|xp_reward/);
    }
    for (const activity of ["lesson", "quiz", "scenario"]) expect(read(`app/api/training/missions/[missionId]/${activity}/route.ts`)).not.toMatch(/xpAwarded|xpEarned|totalXp/);
    const prototypeUsers = scanned.concat(["services/employee/training-read.service.ts", "services/employee/training-submission.service.ts"].map((file) => path.join(ROOT, file)))
      .filter((file) => /gamification\/xp\.service/.test(readFileSync(file, "utf8")));
    expect(prototypeUsers).toEqual([]);
  });

  it("the employee read service never writes or calls a database function", () => {
    const text = readFileSync(path.join(ROOT, "services/employee/training-read.service.ts"), "utf8");
    expect(text).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(/);
  });

  it("no employee page or component renders HTML from data", () => {
    const offenders = [...EMPLOYEE_PAGE_DIRS, "components"].flatMap(sourceFiles)
      .filter((file) => !/\.test\.[tj]sx?$/.test(file))
      .filter((file) => readFileSync(file, "utf8").includes("dangerouslySetInnerHTML"));
    expect(offenders.map((file) => path.relative(ROOT, file))).toEqual([]);
  });
});
