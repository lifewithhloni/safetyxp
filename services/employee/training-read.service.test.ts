import { beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Employee Integration Phase 1: services/employee/training-read.service.ts.
 *
 * Two in-memory Supabase clients stand in for the employee's RLS-limited client and supabaseAdmin. They
 * apply the eq / in / neq filters, ordering and limit the service asks for, and record every query, so
 * the tests check both the results and the exact projections and filters. Row-level security itself is
 * not emulated (that is Phase 8's real-PostgreSQL work): the fake returns any row matching the filters,
 * so ownership has to come from the service's own explicit checks.
 *
 * The admin fake ignores the select list and returns whole rows, answer columns included, to prove the
 * service rebuilds items from the allowed fields rather than trusting the projection alone.
 */

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
type Filter = readonly [op: "eq" | "in" | "neq", column: string, value: unknown];
type Query = { table: string; select: string | null; filters: Filter[]; orders: [string, boolean][]; limit: number | null; single: boolean };
type Result = { data: unknown; error: { message: string } | null };

function compare(a: unknown, b: unknown) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return (a as number | string) < (b as number | string) ? -1 : 1;
}

function makeClient(name: string, state: { tables: Tables; failOn: Set<string>; log: Query[] }) {
  function run(query: Query): Result {
    state.log.push(query);
    if (state.failOn.has(`${name}:${query.table}`)) return { data: null, error: { message: `secret database detail for ${query.table}` } };
    let rows = (state.tables[query.table] ?? []).filter((row) =>
      query.filters.every(([op, column, value]) =>
        op === "eq" ? row[column] === value : op === "neq" ? row[column] !== value : (value as unknown[]).includes(row[column]),
      ),
    );
    for (const [column, ascending] of [...query.orders].reverse()) {
      rows = [...rows].sort((x, y) => (ascending ? 1 : -1) * compare(x[column], y[column]));
    }
    if (query.limit !== null) rows = rows.slice(0, query.limit);
    const copies = rows.map((row) => structuredClone(row));
    if (query.single) {
      if (copies.length > 1) return { data: null, error: { message: "multiple rows" } };
      return { data: copies[0] ?? null, error: null };
    }
    return { data: copies, error: null };
  }

  return {
    from: jest.fn((table: string) => {
      const query: Query = { table, select: null, filters: [], orders: [], limit: null, single: false };
      const builder = {
        select(columns: string) { query.select = columns; return builder; },
        eq(column: string, value: unknown) { query.filters.push(["eq", column, value]); return builder; },
        neq(column: string, value: unknown) { query.filters.push(["neq", column, value]); return builder; },
        in(column: string, values: unknown[]) { query.filters.push(["in", column, values]); return builder; },
        order(column: string, options?: { ascending?: boolean }) { query.orders.push([column, options?.ascending !== false]); return builder; },
        limit(count: number) { query.limit = count; return builder; },
        maybeSingle() { query.single = true; return Promise.resolve(run(query)); },
        then(resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(run(query)).then(resolve, reject);
        },
      };
      return builder;
    }),
    rpc: jest.fn(() => { throw new Error(`${name}: no RPC expected in a read service`); }),
  };
}

const mockState: { tables: Tables; failOn: Set<string>; log: Query[]; certificate: boolean | Error } = {
  tables: {},
  failOn: new Set(),
  log: [],
  certificate: false,
};
const mockRls = makeClient("rls", mockState);
const mockAdmin = makeClient("admin", mockState);

jest.mock("server-only", () => ({}));
jest.mock("@/lib/supabase/server", () => ({ createServerSupabaseClient: jest.fn(async () => mockRls) }));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockAdmin.from(table),
    rpc: (...args: unknown[]) => (mockAdmin.rpc as (...a: unknown[]) => unknown)(...args),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/certificates/certificate.service", () => ({
  hasIssuedEmployeeCertificate: jest.fn(async () => {
    if (mockState.certificate instanceof Error) throw mockState.certificate;
    return mockState.certificate;
  }),
}));

import { reportServerError } from "@/lib/security/sentry-server";
import {
  EmployeeTrainingReadError,
  getLessonForMission,
  getQuizForMission,
  getScenarioForMission,
  getTodayTask,
} from "./training-read.service";

const reportMock = reportServerError as jest.MockedFunction<typeof reportServerError>;

const COMPANY_A = "c1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "c1000000-0000-4000-8000-0000000000b1";
const EMP_A = "e1000000-0000-4000-8000-0000000000a1";
const EMP_B = "e1000000-0000-4000-8000-0000000000b1";
const CTX_A = Object.freeze({ profileId: EMP_A, companyId: COMPANY_A });
const CTX_B = Object.freeze({ profileId: EMP_B, companyId: COMPANY_A });

const C1 = "ca000000-0000-4000-8000-000000000001"; // published, company A
const C2 = "ca000000-0000-4000-8000-000000000002"; // published, company A, no participant row for A
const C_DRAFT = "ca000000-0000-4000-8000-000000000003";
const C_ARCH = "ca000000-0000-4000-8000-000000000004";
const C_OTHER = "ca000000-0000-4000-8000-000000000005"; // published, company B
const C_ACTIVE = "ca000000-0000-4000-8000-000000000006"; // legacy 'active' status (046 requires 'published')

const MOD1 = "d0000000-0000-4000-8000-000000000001";
const M_LESSON = "a0000000-0000-4000-8000-000000000001";
const M_QUIZ = "a0000000-0000-4000-8000-000000000002";
const M_SCEN = "a0000000-0000-4000-8000-000000000003";
const M_DRAFT = "a0000000-0000-4000-8000-000000000004";
const M_ARCH = "a0000000-0000-4000-8000-000000000005";
const M_OTHER_CO = "a0000000-0000-4000-8000-000000000006";
const M_NO_PART = "a0000000-0000-4000-8000-000000000007";
const M_B_QUIZ = "a0000000-0000-4000-8000-000000000008";
const M_ACTIVE = "a0000000-0000-4000-8000-000000000009";
const M_MISSING = "a0000000-0000-4000-8000-0000000000ff";

const FORBIDDEN_KEYS = [
  "correct_answer",
  "correctAnswer",
  "correct_response",
  "correctResponse",
  "explanation",
  "learning_objective",
  "learningObjective",
  "difficulty",
  "xp_reward",
  "xpReward",
  "source_document_id",
  "source_reference",
  "source_generated_content_id",
  "source_item_id",
  "campaign_id",
  "module_id",
  "status",
  "created_at",
];

function mission(id: string, campaignId: string, type: string, overrides: Row = {}): Row {
  return {
    id, campaign_id: campaignId, employee_id: EMP_A, module_id: type === "lesson" ? MOD1 : null, type,
    title: type === "quiz" ? "Knowledge check" : `${type} ${id.slice(-2)}`, description: null,
    estimated_minutes: type === "lesson" ? 4 : null, scheduled_date: "2026-12-01", order_index: 0,
    status: "scheduled", xp_reward: 0, completed_at: null, ...overrides,
  };
}

function question(id: string, overrides: Row = {}): Row {
  return {
    id, campaign_id: C1, module_id: MOD1, question: `Question ${id.slice(-1)}?`, options: ["Stop work", "Carry on", "Ask later"],
    correct_answer: "Stop work", explanation: "Because the policy says so.", difficulty: "easy", xp_reward: 5, status: "active",
    source_document_id: "f0000000-0000-4000-8000-000000000001", source_reference: "Section 2", source_generated_content_id: null,
    source_item_id: "q-1", created_at: "2026-11-01T00:00:00Z", ...overrides,
  };
}

function scenario(id: string, overrides: Row = {}): Row {
  return {
    id, campaign_id: C1, module_id: MOD1, title: `Scenario ${id.slice(-1)}`, situation: "A spill on the floor.", options: ["Report it", "Ignore it"],
    correct_response: "Report it", explanation: "Reporting prevents injury.", learning_objective: "Hazard reporting", xp_reward: 5, status: "active",
    source_document_id: null, source_reference: null, source_generated_content_id: null, source_item_id: null,
    created_at: "2026-11-01T00:00:00Z", ...overrides,
  };
}

function seed(): Tables {
  return {
    campaigns: [
      { id: C1, company_id: COMPANY_A, status: "published", minimum_quiz_score: 80 },
      { id: C2, company_id: COMPANY_A, status: "published", minimum_quiz_score: 80 },
      { id: C_DRAFT, company_id: COMPANY_A, status: "draft", minimum_quiz_score: 80 },
      { id: C_ARCH, company_id: COMPANY_A, status: "archived", minimum_quiz_score: 80 },
      { id: C_OTHER, company_id: COMPANY_B, status: "published", minimum_quiz_score: 80 },
      { id: C_ACTIVE, company_id: COMPANY_A, status: "active", minimum_quiz_score: 80 },
    ],
    campaign_participants: [
      { campaign_id: C1, employee_id: EMP_A, completion_percentage: 40, status: "active" },
      { campaign_id: C_DRAFT, employee_id: EMP_A, completion_percentage: 0, status: "assigned" },
      { campaign_id: C_ARCH, employee_id: EMP_A, completion_percentage: 0, status: "assigned" },
      { campaign_id: C_OTHER, employee_id: EMP_A, completion_percentage: 0, status: "assigned" },
      { campaign_id: C_ACTIVE, employee_id: EMP_A, completion_percentage: 0, status: "assigned" },
      { campaign_id: C1, employee_id: EMP_B, completion_percentage: 90, status: "active" },
    ],
    daily_missions: [
      mission(M_LESSON, C1, "lesson", { order_index: 0 }),
      mission(M_QUIZ, C1, "quiz", { order_index: 1 }),
      mission(M_SCEN, C1, "scenario", { order_index: 2 }),
      mission(M_DRAFT, C_DRAFT, "lesson"),
      mission(M_ARCH, C_ARCH, "quiz"),
      mission(M_OTHER_CO, C_OTHER, "quiz"),
      mission(M_NO_PART, C2, "quiz"),
      mission(M_ACTIVE, C_ACTIVE, "quiz"),
      mission(M_B_QUIZ, C1, "quiz", { employee_id: EMP_B }),
    ],
    employee_xp: [
      { employee_id: EMP_A, total_xp: 140, current_level: 3 },
      { employee_id: EMP_B, total_xp: 777, current_level: 9 },
    ],
    learning_modules: [
      { id: MOD1, campaign_id: C1, title: "Working at height", description: "Ladders and harnesses", content: "Always check <b>the</b> harness.", estimated_minutes: 4, order_index: 0, status: "published", source_reference: "S1" },
    ],
    quiz_questions: [
      question("b0000000-0000-4000-8000-000000000002", { created_at: "2026-11-02T00:00:00Z" }),
      question("b0000000-0000-4000-8000-000000000001", { created_at: "2026-11-02T00:00:00Z" }),
      question("b0000000-0000-4000-8000-000000000003", { created_at: "2026-11-01T00:00:00Z" }),
      question("b0000000-0000-4000-8000-000000000004", { status: "archived" }),
      question("b0000000-0000-4000-8000-000000000005", { campaign_id: C2 }),
    ],
    scenarios: [
      scenario("5c000000-0000-4000-8000-000000000002", { created_at: "2026-11-03T00:00:00Z" }),
      scenario("5c000000-0000-4000-8000-000000000001"),
      scenario("5c000000-0000-4000-8000-000000000003", { status: "archived" }),
      scenario("5c000000-0000-4000-8000-000000000004", { campaign_id: C2 }),
    ],
  };
}

function rows(table: string) {
  return mockState.tables[table];
}

function setMission(id: string, patch: Row) {
  Object.assign(rows("daily_missions").find((m) => m.id === id) as Row, patch);
}

function queriesOn(client: "rls" | "admin") {
  const target = client === "rls" ? mockRls : mockAdmin;
  return target.from.mock.calls.map(([table]) => table);
}

function deepKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => deepKeys(item, out));
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      out.push(key);
      deepKeys(inner, out);
    }
  }
  return out;
}

function expectNoForbiddenKeys(value: unknown) {
  const keys = deepKeys(value);
  for (const key of FORBIDDEN_KEYS) expect(keys).not.toContain(key);
  const text = JSON.stringify(value);
  expect(text).not.toContain("Because the policy says so.");
  expect(text).not.toContain("Reporting prevents injury.");
  expect(text).not.toContain("Hazard reporting");
}

beforeEach(() => {
  mockState.tables = seed();
  mockState.failOn = new Set();
  mockState.log = [];
  mockState.certificate = false;
  jest.clearAllMocks();
});

describe("mission ownership (IDOR)", () => {
  const cases: [string, unknown][] = [
    ["another employee's mission", M_B_QUIZ],
    ["a mission in another company's campaign", M_OTHER_CO],
    ["a mission in a draft campaign", M_DRAFT],
    ["a mission in an archived campaign", M_ARCH],
    ["a mission in a campaign that is not 'published'", M_ACTIVE],
    ["a mission without a participant row", M_NO_PART],
    ["a mission that does not exist", M_MISSING],
    ["a malformed id", "not-a-uuid"],
    ["an SQL-like id", `${M_QUIZ}' or '1'='1`],
    ["a non-string id", 42],
    ["an empty id", ""],
  ];

  it.each(cases)("the quiz read returns the same not_found for %s", async (_label, id) => {
    expect(await getQuizForMission(CTX_A, id)).toEqual({ state: "not_found" });
    expect(queriesOn("admin")).toEqual([]);
  });

  it.each(cases)("the scenario read returns the same not_found for %s", async (_label, id) => {
    expect(await getScenarioForMission(CTX_A, id)).toEqual({ state: "not_found" });
    expect(queriesOn("admin")).toEqual([]);
  });

  it.each(cases)("the lesson read returns the same not_found for %s", async (_label, id) => {
    expect(await getLessonForMission(CTX_A, id)).toEqual({ state: "not_found" });
  });

  it("returns not_found for a mission of the wrong activity type", async () => {
    expect(await getQuizForMission(CTX_A, M_LESSON)).toEqual({ state: "not_found" });
    expect(await getScenarioForMission(CTX_A, M_QUIZ)).toEqual({ state: "not_found" });
    expect(await getLessonForMission(CTX_A, M_SCEN)).toEqual({ state: "not_found" });
    expect(queriesOn("admin")).toEqual([]);
  });

  it("returns not_found when the session company does not own the campaign", async () => {
    expect(await getQuizForMission({ profileId: EMP_A, companyId: COMPANY_B }, M_QUIZ)).toEqual({ state: "not_found" });
  });

  it("returns not_found for a malformed context instead of querying", async () => {
    expect(await getQuizForMission({ profileId: "x", companyId: COMPANY_A }, M_QUIZ)).toEqual({ state: "not_found" });
    expect(mockRls.from).not.toHaveBeenCalled();
  });

  it("filters the mission by the session employee, and checks company, publication and participation", async () => {
    await getQuizForMission(CTX_A, M_QUIZ);
    const [missionQuery, campaignQuery, participantQuery] = mockState.log;
    expect(missionQuery).toMatchObject({ table: "daily_missions", single: true });
    expect(missionQuery.filters).toEqual([["eq", "id", M_QUIZ], ["eq", "employee_id", EMP_A]]);
    expect(campaignQuery).toMatchObject({ table: "campaigns", select: "id, company_id, status, minimum_quiz_score" });
    expect(participantQuery.filters).toEqual([["eq", "campaign_id", C1], ["eq", "employee_id", EMP_A]]);
  });

  it("accepts an upper-case mission id and still matches the employee's own mission", async () => {
    expect((await getQuizForMission(CTX_A, M_QUIZ.toUpperCase())).state).toBe("ok");
  });

  it("employee B gets their own quiz, never employee A's", async () => {
    const result = await getQuizForMission(CTX_B, M_B_QUIZ);
    expect(result.state).toBe("ok");
    expect(await getQuizForMission(CTX_B, M_QUIZ)).toEqual({ state: "not_found" });
  });
});

describe("getQuizForMission", () => {
  it("returns the campaign's active questions with id, question and options only, in created_at, id order", async () => {
    const result = await getQuizForMission(CTX_A, M_QUIZ);
    expect(result).toEqual({
      state: "ok",
      quiz: {
        missionId: M_QUIZ,
        minimumQuizScore: 80,
        questions: [
          { id: "b0000000-0000-4000-8000-000000000003", question: "Question 3?", options: ["Stop work", "Carry on", "Ask later"] },
          { id: "b0000000-0000-4000-8000-000000000001", question: "Question 1?", options: ["Stop work", "Carry on", "Ask later"] },
          { id: "b0000000-0000-4000-8000-000000000002", question: "Question 2?", options: ["Stop work", "Carry on", "Ask later"] },
        ],
      },
    });
    expectNoForbiddenKeys(result);
  });

  it("returns exactly the item set migration 048 requires (active questions of the mission's campaign)", async () => {
    const result = await getQuizForMission(CTX_A, M_QUIZ);
    if (result.state !== "ok") throw new Error("expected ok");
    const expected = rows("quiz_questions").filter((q) => q.campaign_id === C1 && q.status === "active").map((q) => q.id).sort();
    expect(result.quiz.questions.map((q) => q.id).sort()).toEqual(expected);
  });

  it("reads quiz_questions only through supabaseAdmin, with the explicit projection and filters", async () => {
    await getQuizForMission(CTX_A, M_QUIZ);
    expect(queriesOn("rls")).not.toContain("quiz_questions");
    expect(queriesOn("admin")).toEqual(["quiz_questions"]);
    const query = mockState.log.find((q) => q.table === "quiz_questions") as Query;
    expect(query.select).toBe("id, question, options");
    expect(query.filters).toEqual([["eq", "campaign_id", C1], ["eq", "status", "active"]]);
    expect(query.orders).toEqual([["created_at", true], ["id", true]]);
  });

  it("does not leak answer columns even when the database returns whole rows", async () => {
    const result = await getQuizForMission(CTX_A, M_QUIZ);
    if (result.state !== "ok") throw new Error("expected ok");
    for (const item of result.quiz.questions) expect(Object.keys(item).sort()).toEqual(["id", "options", "question"]);
    expect(Object.keys(result.quiz).sort()).toEqual(["minimumQuizScore", "missionId", "questions"]);
    expectNoForbiddenKeys(result);
  });

  it("returns completed and no questions once the quiz mission is completed", async () => {
    setMission(M_QUIZ, { status: "completed", completed_at: "2026-12-01T10:00:00Z" });
    expect(await getQuizForMission(CTX_A, M_QUIZ)).toEqual({ state: "completed", completion: { xpEarned: null, totalXp: 140 } });
    expect(queriesOn("admin")).toEqual([]);
  });

  it.each(["scheduled", "in_progress", "overdue", "missed"])("still serves questions to a %s mission", async (status) => {
    setMission(M_QUIZ, { status });
    expect((await getQuizForMission(CTX_A, M_QUIZ)).state).toBe("ok");
  });

  it.each([
    ["options that are not an array", { options: { a: "Stop work" } }],
    ["options with a non-string entry", { options: ["Stop work", 2] }],
    ["an empty options array", { options: [] }],
    ["null options", { options: null }],
    ["a blank question", { question: "  " }],
  ])("returns content_unavailable for %s", async (_label, patch) => {
    Object.assign(rows("quiz_questions")[0], patch);
    expect(await getQuizForMission(CTX_A, M_QUIZ)).toEqual({ state: "content_unavailable" });
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "quiz_read", outcome: "question_invalid" });
  });

  it("returns content_unavailable when the campaign has no active questions", async () => {
    mockState.tables.quiz_questions = [];
    expect(await getQuizForMission(CTX_A, M_QUIZ)).toEqual({ state: "content_unavailable" });
  });

  it("returns content_unavailable when the pass mark is not a number", async () => {
    (rows("campaigns")[0] as Row).minimum_quiz_score = "80";
    expect(await getQuizForMission(CTX_A, M_QUIZ)).toEqual({ state: "content_unavailable" });
    expect(queriesOn("admin")).toEqual([]);
  });

  it("reports a database failure without its message and throws a fixed error", async () => {
    mockState.failOn.add("admin:quiz_questions");
    await expect(getQuizForMission(CTX_A, M_QUIZ)).rejects.toThrow(new EmployeeTrainingReadError());
    await expect(getQuizForMission(CTX_A, M_QUIZ)).rejects.toThrow("Training could not be loaded.");
    const [error, context] = reportMock.mock.calls[0];
    expect(String((error as Error).message)).not.toContain("secret");
    expect(context).toEqual({ component: "employee_training", operation: "quiz_read", outcome: "question_query_failed" });
  });
});

describe("getScenarioForMission", () => {
  it("returns active scenarios with id, title, situation and options only", async () => {
    const result = await getScenarioForMission(CTX_A, M_SCEN);
    expect(result).toEqual({
      state: "ok",
      scenario: {
        missionId: M_SCEN,
        scenarios: [
          { id: "5c000000-0000-4000-8000-000000000001", title: "Scenario 1", situation: "A spill on the floor.", options: ["Report it", "Ignore it"] },
          { id: "5c000000-0000-4000-8000-000000000002", title: "Scenario 2", situation: "A spill on the floor.", options: ["Report it", "Ignore it"] },
        ],
      },
    });
    if (result.state !== "ok") throw new Error("expected ok");
    for (const item of result.scenario.scenarios) expect(Object.keys(item).sort()).toEqual(["id", "options", "situation", "title"]);
    expectNoForbiddenKeys(result);
  });

  it("reads scenarios only through supabaseAdmin, with the explicit projection and filters", async () => {
    await getScenarioForMission(CTX_A, M_SCEN);
    expect(queriesOn("rls")).not.toContain("scenarios");
    expect(queriesOn("admin")).toEqual(["scenarios"]);
    const query = mockState.log.find((q) => q.table === "scenarios") as Query;
    expect(query.select).toBe("id, title, situation, options");
    expect(query.filters).toEqual([["eq", "campaign_id", C1], ["eq", "status", "active"]]);
    expect(query.orders).toEqual([["created_at", true], ["id", true]]);
  });

  it("returns completed and no scenarios once the scenario mission is completed", async () => {
    setMission(M_SCEN, { status: "completed" });
    expect(await getScenarioForMission(CTX_A, M_SCEN)).toEqual({ state: "completed", completion: { xpEarned: null, totalXp: 140 } });
    expect(queriesOn("admin")).toEqual([]);
  });

  it.each([
    ["options that are not an array", { options: "Report it" }],
    ["options with a non-string entry", { options: [{ text: "Report it" }] }],
    ["a blank situation", { situation: "" }],
    ["a missing title", { title: null }],
  ])("returns content_unavailable for %s", async (_label, patch) => {
    Object.assign(rows("scenarios")[1], patch);
    expect(await getScenarioForMission(CTX_A, M_SCEN)).toEqual({ state: "content_unavailable" });
  });

  it("returns content_unavailable when the campaign has no active scenarios", async () => {
    mockState.tables.scenarios = [];
    expect(await getScenarioForMission(CTX_A, M_SCEN)).toEqual({ state: "content_unavailable" });
  });
});

describe("getLessonForMission", () => {
  it("returns the published module through the RLS client, content as plain text, with no other fields", async () => {
    const result = await getLessonForMission(CTX_A, M_LESSON);
    expect(result).toEqual({
      state: "ok",
      lesson: {
        missionId: M_LESSON,
        title: "Working at height",
        description: "Ladders and harnesses",
        content: "Always check <b>the</b> harness.",
        estimatedMinutes: 4,
        completed: false,
        completion: null,
      },
    });
    expect(mockAdmin.from).not.toHaveBeenCalled();
    const query = mockState.log.find((q) => q.table === "learning_modules") as Query;
    expect(query.select).toBe("id, title, description, content, estimated_minutes");
    expect(query.filters).toEqual([["eq", "id", MOD1], ["eq", "campaign_id", C1], ["eq", "status", "published"]]);
  });

  it("still shows a completed lesson and marks it completed", async () => {
    setMission(M_LESSON, { status: "completed" });
    const result = await getLessonForMission(CTX_A, M_LESSON);
    expect(result.state === "ok" && result.lesson.completed).toBe(true);
  });

  it.each([
    ["the module is not published", { status: "draft" }],
    ["the module has blank content", { content: "   " }],
    ["the module has no title", { title: "" }],
    ["the module belongs to another campaign", { campaign_id: C2 }],
  ])("returns content_unavailable when %s", async (_label, patch) => {
    Object.assign(rows("learning_modules")[0], patch);
    expect(await getLessonForMission(CTX_A, M_LESSON)).toEqual({ state: "content_unavailable" });
  });

  it("returns content_unavailable when the lesson mission has no module", async () => {
    setMission(M_LESSON, { module_id: null });
    expect(await getLessonForMission(CTX_A, M_LESSON)).toEqual({ state: "content_unavailable" });
  });
});

describe("getTodayTask", () => {
  it("returns the next incomplete mission, the participant percentage unchanged and the certificate status", async () => {
    mockState.certificate = true;
    expect(await getTodayTask(CTX_A)).toEqual({
      state: "ok",
      task: { missionId: M_LESSON, type: "lesson", title: `lesson 01`, estimatedMinutes: 4, href: `/lesson/${M_LESSON}` },
      completionPercentage: 40,
      certificateIssued: true,
    });
    expect(mockAdmin.from).not.toHaveBeenCalled();
  });

  it.each([0, 37.5, 100])("passes completion_percentage %p through unchanged", async (value) => {
    (rows("campaign_participants")[0] as Row).completion_percentage = value;
    const result = await getTodayTask(CTX_A);
    expect(result.state === "ok" && result.completionPercentage).toBe(value);
  });

  it("uses the employee's own participant row for the task's campaign, never another employee's", async () => {
    const result = await getTodayTask(CTX_A);
    expect(result.state === "ok" && result.completionPercentage).toBe(40);
    const participantQuery = mockState.log.find((q) => q.table === "campaign_participants") as Query;
    expect(participantQuery.filters).toEqual([["eq", "employee_id", EMP_A]]);
    const resultB = await getTodayTask(CTX_B);
    expect(resultB.state === "ok" && resultB.completionPercentage).toBe(90);
  });

  it("skips completed missions and orders by scheduled_date, order_index, id", async () => {
    setMission(M_LESSON, { status: "completed" });
    let result = await getTodayTask(CTX_A);
    expect(result.state === "ok" && result.task).toEqual({
      missionId: M_QUIZ, type: "quiz", title: "Knowledge check", estimatedMinutes: null, href: `/quick-check/${M_QUIZ}`,
    });

    setMission(M_SCEN, { scheduled_date: "2026-11-30" });
    result = await getTodayTask(CTX_A);
    expect(result.state === "ok" && result.task.missionId).toBe(M_SCEN);
    expect(result.state === "ok" && result.task.href).toBe(`/scenario/${M_SCEN}`);

    const query = mockState.log.filter((q) => q.table === "daily_missions").pop() as Query;
    expect(query.orders).toEqual([["scheduled_date", true], ["order_index", true], ["id", true]]);
    expect(query.limit).toBe(1);
    expect(query.filters).toEqual([
      ["eq", "employee_id", EMP_A],
      ["in", "campaign_id", [C1]],
      ["in", "type", ["lesson", "quiz", "scenario"]],
      ["neq", "status", "completed"],
    ]);
  });

  it("never invents an estimated time for quiz or scenario missions", async () => {
    setMission(M_LESSON, { status: "completed" });
    const result = await getTodayTask(CTX_A);
    expect(result.state === "ok" && result.task.estimatedMinutes).toBeNull();
  });

  it("only considers published campaigns of the employee's own company", async () => {
    await getTodayTask(CTX_A);
    const query = mockState.log.find((q) => q.table === "campaigns") as Query;
    expect(query.select).toBe("id, published_at");
    expect(query.filters).toEqual([
      ["in", "id", [C1, C_DRAFT, C_ARCH, C_OTHER, C_ACTIVE]],
      ["eq", "company_id", COMPANY_A],
      ["eq", "status", "published"],
    ]);
    expect(query.orders).toEqual([["published_at", false], ["id", true]]);
  });

  it("returns empty, with the certificate status and the stored percentage, when every mission is completed", async () => {
    for (const id of [M_LESSON, M_QUIZ, M_SCEN]) setMission(id, { status: "completed" });
    mockState.certificate = true;
    expect(await getTodayTask(CTX_A)).toEqual({ state: "empty", completionPercentage: 40, certificateIssued: true });
  });

  it.each([0, 66.67, 100])("passes completion_percentage %p through unchanged when nothing is left to do", async (value) => {
    for (const id of [M_LESSON, M_QUIZ, M_SCEN]) setMission(id, { status: "completed" });
    (rows("campaign_participants")[0] as Row).completion_percentage = value;
    expect(await getTodayTask(CTX_A)).toEqual({ state: "empty", completionPercentage: value, certificateIssued: false });
  });

  it("returns the published campaign's percentage when it has no missions at all", async () => {
    mockState.tables.daily_missions = [];
    expect(await getTodayTask(CTX_A)).toEqual({ state: "empty", completionPercentage: 40, certificateIssued: false });
  });

  it("with several published campaigns and nothing left to do, reports the most recently published one", async () => {
    for (const id of [M_LESSON, M_QUIZ, M_SCEN, M_NO_PART]) setMission(id, { status: "completed" });
    (rows("campaigns").find((c) => c.id === C1) as Row).published_at = "2026-10-01T00:00:00Z";
    (rows("campaigns").find((c) => c.id === C2) as Row).published_at = "2026-11-15T00:00:00Z";
    rows("campaign_participants").push({ campaign_id: C2, employee_id: EMP_A, completion_percentage: 12.5, status: "active" });
    expect(await getTodayTask(CTX_A)).toEqual({ state: "empty", completionPercentage: 12.5, certificateIssued: false });
  });

  it("reports and fails, rather than inventing a value, when the empty state's stored percentage is not a number", async () => {
    for (const id of [M_LESSON, M_QUIZ, M_SCEN]) setMission(id, { status: "completed" });
    (rows("campaign_participants")[0] as Row).completion_percentage = null;
    await expect(getTodayTask(CTX_A)).rejects.toThrow(EmployeeTrainingReadError);
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "today_task", outcome: "completion_percentage_invalid" });
  });

  it("returns empty with no percentage when the employee has no assignment", async () => {
    mockState.tables.campaign_participants = [];
    expect(await getTodayTask(CTX_A)).toEqual({ state: "empty", completionPercentage: null, certificateIssued: false });
  });

  it("returns empty with no percentage when no assigned campaign is published", async () => {
    mockState.tables.campaign_participants = rows("campaign_participants").filter((p) => p.campaign_id !== C1);
    expect(await getTodayTask(CTX_A)).toEqual({ state: "empty", completionPercentage: null, certificateIssued: false });
  });

  it("does not recalculate a missing or non-numeric percentage: it reports and fails", async () => {
    (rows("campaign_participants")[0] as Row).completion_percentage = "40";
    await expect(getTodayTask(CTX_A)).rejects.toThrow(EmployeeTrainingReadError);
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "today_task", outcome: "completion_percentage_invalid" });
  });

  it("fails with a fixed error when the certificate status cannot be read", async () => {
    mockState.certificate = new Error("raw certificate failure");
    await expect(getTodayTask(CTX_A)).rejects.toThrow("Training could not be loaded.");
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "today_task", outcome: "certificate_status_failed" });
  });

  it("fails with a fixed error when a read fails", async () => {
    mockState.failOn.add("rls:daily_missions");
    await expect(getTodayTask(CTX_A)).rejects.toThrow("Training could not be loaded.");
  });

  it("rejects a malformed context before querying", async () => {
    await expect(getTodayTask({ profileId: EMP_A, companyId: "nope" })).rejects.toThrow(EmployeeTrainingReadError);
    expect(mockRls.from).not.toHaveBeenCalled();
  });
});

describe("completion XP (Phase 6)", () => {
  const reads = [
    ["lesson", M_LESSON, 10, async (id: string) => { const r = await getLessonForMission(CTX_A, id); return r.state === "ok" ? r.lesson.completion : r; }],
    ["quiz", M_QUIZ, 30, async (id: string) => { const r = await getQuizForMission(CTX_A, id); return r.state === "completed" ? r.completion : r; }],
    ["scenario", M_SCEN, 20, async (id: string) => { const r = await getScenarioForMission(CTX_A, id); return r.state === "completed" ? r.completion : r; }],
  ] as [string, string, number, (id: string) => Promise<unknown>][];

  it.each(reads)("a completed %s returns its exact stored award and the employee's own total, through RLS only", async (_type, id, award, read) => {
    setMission(id, { status: "completed", xp_reward: award });
    expect(await read(id)).toEqual({ xpEarned: award, totalXp: 140 });
    expect(mockAdmin.from).not.toHaveBeenCalled();
    const query = mockState.log.filter((q) => q.table === "employee_xp");
    expect(query).toHaveLength(1);
    expect(query[0]).toMatchObject({ select: "total_xp", filters: [["eq", "employee_id", EMP_A]], single: true });
    expect(reportMock).not.toHaveBeenCalled();
  });

  describe.each(reads)("%s", (_type, id, award, read) => {
    it.each([0, -award, 99, award + 1, award + 0.5, String(award), null, undefined, Number.NaN])("omits a stored award of %p but keeps the total", async (stored) => {
      setMission(id, { status: "completed", xp_reward: stored });
      expect(await read(id)).toEqual({ xpEarned: null, totalXp: 140 });
    });

    it("omits another activity's award", async () => {
      for (const other of [10, 20, 30].filter((value) => value !== award)) {
        setMission(id, { status: "completed", xp_reward: other });
        expect(await read(id)).toEqual({ xpEarned: null, totalXp: 140 });
      }
    });

    it.each([-1, 1.5, "140", null, undefined, Number.NaN, Number.POSITIVE_INFINITY])("omits a malformed total of %p, reports it and keeps the award", async (total) => {
      setMission(id, { status: "completed", xp_reward: award });
      (rows("employee_xp")[0] as Row).total_xp = total;
      expect(await read(id)).toEqual({ xpEarned: award, totalXp: null });
      expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: `${_type}_read`, outcome: "total_xp_invalid" });
    });

    it("a missing employee_xp row is null, not zero; a stored zero is zero", async () => {
      setMission(id, { status: "completed", xp_reward: award });
      (rows("employee_xp")[0] as Row).total_xp = 0;
      expect(await read(id)).toEqual({ xpEarned: award, totalXp: 0 });
      mockState.tables.employee_xp = [];
      expect(await read(id)).toEqual({ xpEarned: award, totalXp: null });
      expect(reportMock).not.toHaveBeenCalled();
    });

    it("a failed or thrown total read keeps the completed state and leaks nothing", async () => {
      setMission(id, { status: "completed", xp_reward: award });
      mockState.failOn.add("rls:employee_xp");
      expect(await read(id)).toEqual({ xpEarned: award, totalXp: null });
      mockState.failOn.clear();
      const original = mockRls.from.getMockImplementation() as (table: string) => ReturnType<typeof mockRls.from>;
      mockRls.from.mockImplementation((table: string) => {
        if (table === "employee_xp") throw new Error("secret transport detail");
        return original(table);
      });
      try {
        expect(await read(id)).toEqual({ xpEarned: award, totalXp: null });
      } finally {
        mockRls.from.mockImplementation(original);
      }
      expect(reportMock).toHaveBeenCalledTimes(2);
      for (const [error, context] of reportMock.mock.calls) {
        expect(context).toEqual({ component: "employee_training", operation: `${_type}_read`, outcome: "total_xp_query_failed" });
        expect((error as Error).message).not.toContain("secret");
      }
    });

    it.each(["scheduled", "in_progress", "missed", "overdue"])("reads no XP for a %s mission, whatever award is stored", async (status) => {
      setMission(id, { status, xp_reward: award });
      const result = await read(id);
      expect(JSON.stringify(result) ?? "").not.toMatch(/xpEarned|totalXp/);
      expect(queriesOn("rls")).not.toContain("employee_xp");
    });
  });

  it("never sums missions: the total is the stored one whatever the missions say", async () => {
    for (const [, id, award] of reads) setMission(id, { status: "completed", xp_reward: award });
    (rows("employee_xp")[0] as Row).total_xp = 5;
    expect(await reads[0][3](M_LESSON)).toEqual({ xpEarned: 10, totalXp: 5 });
  });

  it.each([M_B_QUIZ, M_OTHER_CO, M_ARCH, M_ACTIVE, M_NO_PART, M_MISSING, "not-a-uuid"])("reads no XP for the inaccessible mission %s, even a completed one", async (id) => {
    for (const row of rows("daily_missions")) Object.assign(row, { status: "completed", xp_reward: 30 });
    expect(await getQuizForMission(CTX_A, id)).toEqual({ state: "not_found" });
    expect(queriesOn("rls")).not.toContain("employee_xp");
  });
});

describe("read-only", () => {
  it("never writes or calls an RPC", async () => {
    await getTodayTask(CTX_A);
    await getLessonForMission(CTX_A, M_LESSON);
    await getQuizForMission(CTX_A, M_QUIZ);
    await getScenarioForMission(CTX_A, M_SCEN);
    expect(mockRls.rpc).not.toHaveBeenCalled();
    expect(mockAdmin.rpc).not.toHaveBeenCalled();
    // The fake builder has no insert/update/upsert/delete; calling one would have thrown.
  });
});
