import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Phase 8 Stage 1: AI risk-insight containment. The real scheduled path runs end to end:
// processRiskAlerts -> getAiEnrichedRiskReport -> deterministic scoring -> notifications. The real
// provider factory and provider classes are loaded and watched; the `openai` SDK is mocked so any
// request would be recorded instead of sent. Supabase is an in-memory fake; notification queueing
// is mocked as in the existing automation tests. No network, database or AI provider is used.
//
// What this proves: in every configuration tried, the scheduled risk workflow creates no AI
// provider and makes no provider call, and employees receive only fixed wording. It does not (and
// cannot) prove what any deployed environment is configured with.

const mockOpenAI = { constructed: 0, requests: [] as unknown[] };
jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {
    mockOpenAI.constructed += 1;
    return { responses: { create: async (args: unknown) => { mockOpenAI.requests.push(args); throw new Error("network disabled in tests"); } } };
  }),
}));
jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/notifications/event.service", () => ({ dispatchNotificationEvent: jest.fn() }));
jest.mock("@/services/notifications/notification-queue.service", () => ({
  queueNotificationEvent: jest.fn(async () => undefined),
  processNotificationQueue: jest.fn(async () => undefined),
}));
const mockFactoryCalls = { getAIProvider: 0, resolve: 0 };
jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return {
    ...actual,
    getAIProvider: (...args: Parameters<typeof actual.getAIProvider>) => { mockFactoryCalls.getAIProvider += 1; return actual.getAIProvider(...args); },
    resolveAIProviderConfig: (...args: Parameters<typeof actual.resolveAIProviderConfig>) => { mockFactoryCalls.resolve += 1; return actual.resolveAIProviderConfig(...args); },
  };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import { queueNotificationEvent } from "@/services/notifications/notification-queue.service";
import { getAiEnrichedRiskReport } from "@/services/ai/ai-risk-analysis.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { EMPLOYEE_AT_RISK_NOTIFICATION_TITLE, employeeAtRiskNotificationBody, processRiskAlerts } from "@/services/automation/automation.service";

// ---------------------------------------------------------------------------------------------
// Fixtures: one CRITICAL, one HIGH and one LOW participant per company (deterministic scoring)
// ---------------------------------------------------------------------------------------------

const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const participant = (id: string, companyId: string, campaign: string, progress: number, deadlineDays: number, first: string, last: string) => ({
  employee_id: id,
  progress,
  status: "in_progress",
  campaigns: { id: `camp-${companyId}`, company_id: companyId, name: campaign, learning_deadline: inDays(deadlineDays) },
  profiles: { id, first_name: first, last_name: last, email: `${id}@example.test` },
});
const PARTICIPANTS: Record<string, ReturnType<typeof participant>[]> = {
  "co-001": [
    participant("emp-critical", "co-001", "Fire Safety", 15, 2, "Jane", "Doe"),
    participant("emp-high", "co-001", "Fire Safety", 45, 4, "Ravi", "Naidoo"),
    participant("emp-low", "co-001", "Fire Safety", 90, 30, "Bob", "Smith"),
  ],
  "co-002": [participant("emp-other", "co-002", "Working at Heights", 15, 2, "Thandi", "Mokoena")],
};
const ADMINS: Record<string, Array<{ id: string; email: string }>> = {
  "co-001": [{ id: "admin-001", email: "admin1@example.test" }],
  "co-002": [{ id: "admin-002", email: "admin2@example.test" }],
};
const IDENTIFIERS = ["Jane", "Doe", "Ravi", "Naidoo", "Bob", "Smith", "Thandi", "Mokoena", "example.test", "emp-"];

type Filter = [string, string, unknown];
const queries: Array<{ table: string; filters: Filter[] }> = [];

function installSupabase() {
  queries.length = 0;
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((tableName: unknown) => {
    const table = String(tableName);
    const query = { table, filters: [] as Filter[] };
    queries.push(query);
    const resolve = () => {
      if (table === "companies") return { data: Object.keys(PARTICIPANTS).map((id) => ({ id })), error: null };
      if (table === "campaign_participants") {
        const company = query.filters.find(([op, column]) => op === "eq" && column === "campaigns.company_id")?.[2] as string;
        return { data: PARTICIPANTS[company] ?? [], error: null };
      }
      if (table === "profiles") {
        const company = query.filters.find(([op, column]) => op === "eq" && column === "company_id")?.[2] as string;
        return { data: ADMINS[company] ?? [], error: null };
      }
      return { data: [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => { query.filters.push(["eq", column, value]); return builder; },
      neq: (column: string, value: unknown) => { query.filters.push(["neq", column, value]); return builder; },
      in: (column: string, value: unknown) => { query.filters.push(["in", column, value]); return builder; },
      limit: () => builder,
      then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
    };
    return builder;
  });
}

type QueuedEvent = { eventType: string; payload: Record<string, unknown> };
const queuedEvents = () => (queueNotificationEvent as unknown as jest.Mock).mock.calls.map((call) => call[0] as QueuedEvent);
const employeeEvents = () => queuedEvents().filter((event) => event.eventType === "EmployeeAtRisk");

// ---------------------------------------------------------------------------------------------
// Environment matrix
// ---------------------------------------------------------------------------------------------

const ENV_KEYS = ["AI_PROVIDER", "OPENAI_API_KEY", "OPENAI_MODEL", "AI_RISK_ENRICHMENT", "AI_RISK_ENRICHMENT_ENABLED", "RISK_AI_ENRICHMENT", "NODE_ENV"] as const;
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (values: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
  for (const key of ENV_KEYS) {
    if (key === "NODE_ENV") continue;
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) (process.env as Record<string, string>)[key] = value;
};

const ENVIRONMENTS: Array<[string, Partial<Record<(typeof ENV_KEYS)[number], string>>]> = [
  ["no AI or risk-enrichment configuration at all", {}],
  ["AI_PROVIDER=openai with a key and model (the old implicit permission)", { AI_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", OPENAI_MODEL: "gpt-test" }],
  ["AI_PROVIDER=openai in production", { AI_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", OPENAI_MODEL: "gpt-test", NODE_ENV: "production" }],
  ["AI_PROVIDER=mock", { AI_PROVIDER: "mock" }],
  ["an invalid AI_PROVIDER", { AI_PROVIDER: "definitely-not-a-provider" }],
  ["plausible risk-enrichment flags set to enabled", { AI_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", OPENAI_MODEL: "gpt-test", AI_RISK_ENRICHMENT: "enabled", AI_RISK_ENRICHMENT_ENABLED: "true", RISK_AI_ENRICHMENT: "1" }],
  ["invalid risk-enrichment flag values", { AI_RISK_ENRICHMENT: "maybe", AI_RISK_ENRICHMENT_ENABLED: "yes please", RISK_AI_ENRICHMENT: "" }],
  ["production with no AI configuration", { NODE_ENV: "production" }],
];

let insightSpies: jest.Spied<typeof OpenAIProvider.prototype.generateRiskInsight>[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  mockOpenAI.constructed = 0;
  mockOpenAI.requests = [];
  mockFactoryCalls.getAIProvider = 0;
  mockFactoryCalls.resolve = 0;
  insightSpies = [
    jest.spyOn(OpenAIProvider.prototype, "generateRiskInsight"),
    jest.spyOn(MockAIProvider.prototype, "generateRiskInsight") as unknown as jest.Spied<typeof OpenAIProvider.prototype.generateRiskInsight>,
  ];
  installSupabase();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else (process.env as Record<string, string>)[key] = savedEnv[key]!;
  }
  jest.restoreAllMocks();
});

const expectNoAi = () => {
  expect(mockFactoryCalls.getAIProvider).toBe(0);
  expect(mockFactoryCalls.resolve).toBe(0);
  for (const spy of insightSpies) expect(spy).not.toHaveBeenCalled();
  expect(mockOpenAI.constructed).toBe(0);
  expect(mockOpenAI.requests).toEqual([]);
};

// ---------------------------------------------------------------------------------------------
// AI disabled
// ---------------------------------------------------------------------------------------------

describe("AI risk enrichment is disabled in every configuration", () => {
  it.each(ENVIRONMENTS)("the scheduled risk workflow makes no AI call with %s", async (_label, env) => {
    setEnv(env);
    const result = await processRiskAlerts();
    expectNoAi();
    // ...and the deterministic workflow still ran for both companies.
    expect(result.companyFailures).toBe(0);
    expect(employeeEvents().length).toBeGreaterThan(0);
  });

  it("does not depend on any AI configuration: production without AI settings still sends risk alerts", async () => {
    setEnv({ NODE_ENV: "production" });
    const result = await processRiskAlerts();
    expect(result.companyFailures).toBe(0);
    expect(new Set(employeeEvents().map((event) => event.payload.userId))).toEqual(new Set(["emp-critical", "emp-high", "emp-other"]));
  });

  it("the risk report itself creates no provider and returns no AI field", async () => {
    setEnv({ AI_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", OPENAI_MODEL: "gpt-test" });
    const report = await getAiEnrichedRiskReport("co-001");
    expectNoAi();
    for (const row of report) expect(Object.keys(row)).not.toContain("aiInsight");
  });

  it("no application module calls generateRiskInsight (only the provider classes define it)", () => {
    const root = path.resolve(__dirname, "..", "..");
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\.(ts|tsx|mjs)$/.test(name)) {
          // A call site: provider.generateRiskInsight(...) or provider["generateRiskInsight"](...).
          if (/\.generateRiskInsight\s*\(|\[\s*["'`]generateRiskInsight["'`]\s*\]/.test(readFileSync(full, "utf8"))) callers.push(path.relative(root, full).replace(/\\/g, "/"));
        }
      }
    };
    for (const dir of ["app", "services", "lib", "features", "components", "scripts"]) walk(path.join(root, dir));
    // The interface and the two providers declare the method; nothing invokes it.
    expect(callers).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------

describe("deterministic employee notifications", () => {
  it("HIGH and CRITICAL employees receive the fixed notification; LOW employees receive none", async () => {
    setEnv({});
    const report = await getAiEnrichedRiskReport("co-001");
    const levels = Object.fromEntries(report.map((row) => [row.employeeId, row.riskLevel]));
    expect(levels).toEqual({ "emp-critical": "CRITICAL", "emp-high": "HIGH", "emp-low": "LOW" });

    await processRiskAlerts();
    const events = employeeEvents();
    // Each employee event is queued twice (in-app and email); the recipients are exactly these three.
    expect([...new Set(events.map((event) => String(event.payload.userId)))].sort()).toEqual(["emp-critical", "emp-high", "emp-other"]);
    for (const event of events) {
      expect(event.payload.title).toBe(EMPLOYEE_AT_RISK_NOTIFICATION_TITLE);
      expect(event.payload.body).toBe(employeeAtRiskNotificationBody(event.payload.userId === "emp-other" ? "Working at Heights" : "Fire Safety"));
      expect(String(event.payload.actionUrl)).toMatch(/\/today$/);
    }
  });

  it("uses exactly the approved wording", () => {
    expect(EMPLOYEE_AT_RISK_NOTIFICATION_TITLE).toBe("Training risk detected");
    expect(employeeAtRiskNotificationBody("Fire Safety")).toBe("You are falling behind on Fire Safety. Complete today's mission to get back on track.");
  });

  it("no employee notification field carries AI output or an AI field", async () => {
    setEnv({ AI_PROVIDER: "mock" });
    await processRiskAlerts();
    for (const event of employeeEvents()) {
      expect(Object.keys(event.payload).sort()).toEqual(["actionUrl", "body", "campaignId", "companyId", "email", "riskLevel", "title", "userId"]);
      expect(JSON.stringify(event)).not.toMatch(/aiInsight|narrative|topRecommendation|urgencyReason|confidence/i);
    }
  });

  it("keeps delivery unchanged: in-app and email per employee, the manager summary by email", async () => {
    setEnv({});
    await processRiskAlerts();
    const calls = (queueNotificationEvent as unknown as jest.Mock).mock.calls as Array<[QueuedEvent, string, string?]>;
    const critical = calls.filter(([event]) => event.eventType === "EmployeeAtRisk" && event.payload.userId === "emp-critical");
    expect(critical.map(([, channel, email]) => [channel, email])).toEqual([["IN_APP", undefined], ["EMAIL", "emp-critical@example.test"]]);
    const manager = calls.filter(([event]) => event.eventType === "ManagerComplianceAlert");
    expect(manager.map(([event, channel]) => [event.payload.userId, channel]).sort()).toEqual([["admin-001", "EMAIL"], ["admin-002", "EMAIL"]]);
    expect(manager.find(([event]) => event.payload.userId === "admin-001")?.[0].payload.body).toBe(
      "2 employees are at risk of missing a training deadline. Review the affected campaigns and intervene early.",
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Data protection and scoping
// ---------------------------------------------------------------------------------------------

describe("employee data protection and company scoping", () => {
  it("sends no employee name or identifier to any AI provider (no provider input exists)", async () => {
    setEnv({ AI_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", OPENAI_MODEL: "gpt-test" });
    await processRiskAlerts();
    expectNoAi();
    const providerInputs = JSON.stringify([...insightSpies.flatMap((spy) => spy.mock.calls), mockOpenAI.requests]);
    for (const identifier of IDENTIFIERS) expect(providerInputs).not.toContain(identifier);
  });

  it("reads participants per company, scoped by campaigns.company_id, and notifies each company's admins only", async () => {
    setEnv({});
    await processRiskAlerts();
    const participantQueries = queries.filter((query) => query.table === "campaign_participants");
    expect(participantQueries.map((query) => query.filters)).toEqual([
      [["eq", "campaigns.company_id", "co-001"], ["neq", "status", "completed"]],
      [["eq", "campaigns.company_id", "co-002"], ["neq", "status", "completed"]],
    ]);
    for (const event of employeeEvents()) {
      expect(event.payload.companyId).toBe(event.payload.userId === "emp-other" ? "co-002" : "co-001");
    }
  });
});
