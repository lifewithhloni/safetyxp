import { beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 10 Stage R10.3-2D.3: the materialisation service. The real service runs; only the Supabase
 * admin client's rpc (the migration 042 function, whose behaviour is covered by the PGlite suite
 * supabase/tests/ai-package-materialization.test.mjs) and Sentry are replaced. Table access through the
 * admin client is a tripwire: the service never reads or writes a table itself.
 */

const mockRpc = jest.fn<(name: string, args: unknown) => Promise<unknown>>();
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: (name: string, args: unknown) => mockRpc(name, args),
    from: () => { throw new Error("no table access expected"); },
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { reportServerError } from "@/lib/security/sentry-server";
import {
  AI_PACKAGE_MATERIALIZATION_DATABASE_CODES,
  AI_PACKAGE_MATERIALIZATION_HTTP_STATUS,
  AiPackageMaterializationError,
  aiPackageMaterializationErrorResponseBody,
  materializeAiPackage,
  parseMaterializePackageBody,
  readPackageMaterializationState,
} from "./ai-package-materialization.service";

const COMPANY = "a1000000-0000-4000-8000-0000000000a1";
const ADMIN = "a1000000-0000-4000-8000-0000000000c1";
const JOB = "a1000000-0000-4000-8000-00000000a001";
const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";
const RAW = 'ERROR: insert or update on table "learning_modules" violates foreign key; correct_answer=Workers';

const actor = { actorId: ADMIN, companyId: COMPANY, role: "admin" };
const ok = (patch: Record<string, unknown> = {}) => ({
  data: { campaignId: CAMPAIGN, jobId: JOB, created: true, lessons: 4, quizQuestions: 8, scenarios: 3, flashcards: 10, ...patch },
  error: null,
});
const reportMock = reportServerError as jest.MockedFunction<typeof reportServerError>;

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AiPackageMaterializationError);
    return (error as AiPackageMaterializationError).code;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  mockRpc.mockReset();
  reportMock.mockReset();
});

describe("parseMaterializePackageBody", () => {
  it("accepts exactly { campaignId } with a UUID, normalised to lower case", () => {
    expect(parseMaterializePackageBody({ campaignId: CAMPAIGN.toUpperCase() })).toEqual({ campaignId: CAMPAIGN });
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["an array", [CAMPAIGN]],
    ["a string", CAMPAIGN],
    ["a missing campaign id", {}],
    ["a malformed campaign id", { campaignId: "not-a-uuid" }],
    ["a numeric campaign id", { campaignId: 7 }],
    ["an extra key (company)", { campaignId: CAMPAIGN, companyId: COMPANY }],
    ["an extra key (content)", { campaignId: CAMPAIGN, lessons: [{ title: "x" }] }],
  ])("refuses %s", (_label, body) => {
    expect(() => parseMaterializePackageBody(body)).toThrow(AiPackageMaterializationError);
  });
});

describe("materializeAiPackage", () => {
  it("calls the migration 042 function once with the verified actor, company, job and campaign only", async () => {
    mockRpc.mockResolvedValue(ok());
    const outcome = await materializeAiPackage({ actor, jobId: JOB.toUpperCase(), campaignId: CAMPAIGN });
    expect(mockRpc).toHaveBeenCalledTimes(1);
    expect(mockRpc).toHaveBeenCalledWith("materialize_ai_generation_package", { p_actor_id: ADMIN, p_company_id: COMPANY, p_job_id: JOB, p_campaign_id: CAMPAIGN });
    expect(outcome).toEqual({ jobId: JOB, campaignId: CAMPAIGN, created: true, counts: { lessons: 4, quizQuestions: 8, scenarios: 3, flashcards: 10 } });
  });

  it("returns an already-materialised result unchanged (created: false)", async () => {
    mockRpc.mockResolvedValue(ok({ created: false }));
    expect((await materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN })).created).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an employee", { role: "employee" }],
    ["a missing actor id", { actorId: "" }],
    ["a malformed company id", { companyId: "company-a" }],
  ])("refuses %s before any database call", async (_label, patch) => {
    expect(await codeOf(materializeAiPackage({ actor: { ...actor, ...patch }, jobId: JOB, campaignId: CAMPAIGN }))).toBe("forbidden");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("answers not_found for a malformed job id and invalid_request for a malformed campaign id, without a call", async () => {
    expect(await codeOf(materializeAiPackage({ actor, jobId: "nope", campaignId: CAMPAIGN }))).toBe("not_found");
    expect(await codeOf(materializeAiPackage({ actor, jobId: JOB, campaignId: "nope" }))).toBe("invalid_request");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it.each(AI_PACKAGE_MATERIALIZATION_DATABASE_CODES.map((code) => [code]))("maps the database code %s to the same fixed error", async (code) => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: code } });
    const error = await materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiPackageMaterializationError);
    expect((error as AiPackageMaterializationError).code).toBe(code);
    expect((error as Error).message).not.toBe(code);
  });

  it("reports corrupted-data codes (ids only) and not ordinary refusals", async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "quiz_answer_invalid" } });
    await codeOf(materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN }));
    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock.mock.calls[0][1]).toEqual({ component: "ai", operation: "materialize_ai_generation_package", outcome: "quiz_answer_invalid", job_id: JOB, error_code: "P0001" });

    reportMock.mockReset();
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "campaign_not_draft" } });
    await codeOf(materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN }));
    expect(reportMock).not.toHaveBeenCalled();
  });

  it.each<[string, string]>([
    ["40001", "materialization_retry"],
    ["40P01", "materialization_retry"],
    ["23505", "materialization_retry"],
    ["57014", "materialization_retry"],
    ["42501", "materialization_failed"],
    ["PGRST202", "materialization_failed"],
  ])("maps SQLSTATE %s to %s without exposing the database message", async (sqlState, expected) => {
    mockRpc.mockResolvedValue({ data: null, error: { code: sqlState, message: RAW } });
    const error = await materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN }).catch((e: unknown) => e) as AiPackageMaterializationError;
    expect(error.code).toBe(expected);
    expect(error.message).not.toContain("learning_modules");
    expect(JSON.stringify(reportMock.mock.calls)).not.toContain("correct_answer");
  });

  it("an unknown P0001 message is a failure, not a pass-through", async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: RAW } });
    expect(await codeOf(materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN }))).toBe("materialization_failed");
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a transport failure", () => Promise.reject(new Error("fetch failed"))],
    ["no response", () => Promise.resolve(null)],
    ["an error without a database code", () => Promise.resolve({ data: null, error: { message: "network" } })],
    ["a response for another campaign", () => Promise.resolve(ok({ campaignId: JOB }))],
    ["a response for another job", () => Promise.resolve(ok({ jobId: CAMPAIGN }))],
    ["a response without created", () => Promise.resolve(ok({ created: undefined }))],
    ["a response with a zero count", () => Promise.resolve(ok({ scenarios: 0 }))],
  ])("treats %s as state_unknown (safe to retry)", async (_label, answer) => {
    mockRpc.mockImplementation(answer);
    expect(await codeOf(materializeAiPackage({ actor, jobId: JOB, campaignId: CAMPAIGN }))).toBe("state_unknown");
  });
});

describe("error response bodies", () => {
  it("carry a fixed code, a fixed message and the documented HTTP status", () => {
    for (const code of Object.keys(AI_PACKAGE_MATERIALIZATION_HTTP_STATUS) as (keyof typeof AI_PACKAGE_MATERIALIZATION_HTTP_STATUS)[]) {
      const { status, body } = aiPackageMaterializationErrorResponseBody(new AiPackageMaterializationError(code));
      expect(status).toBe(AI_PACKAGE_MATERIALIZATION_HTTP_STATUS[code]);
      expect(body.success).toBe(false);
      expect(body.outcome).toBe(code);
      expect(typeof body.error).toBe("string");
      expect("retryable" in body).toBe(code === "materialization_retry" || code === "state_unknown");
    }
    expect(AI_PACKAGE_MATERIALIZATION_HTTP_STATUS.not_found).toBe(404);
    expect(AI_PACKAGE_MATERIALIZATION_HTTP_STATUS.campaign_not_found).toBe(404);
    expect(AI_PACKAGE_MATERIALIZATION_HTTP_STATUS.forbidden).toBe(403);
    expect(AI_PACKAGE_MATERIALIZATION_HTTP_STATUS.campaign_has_ai_package).toBe(409);
  });
});

describe("readPackageMaterializationState (administrator RLS session)", () => {
  const POLICY = "a1000000-0000-4000-8000-00000000b001";
  const OTHER_POLICY = "a1000000-0000-4000-8000-00000000b002";
  const OTHER_JOB = "a1000000-0000-4000-8000-00000000a002";
  const id = (n: number) => `a1000000-0000-4000-8000-0000000c000${n}`;

  function client(campaigns: unknown, packages: unknown, errors: { campaigns?: unknown; packages?: unknown } = {}) {
    const calls: Array<{ table: string; select: string; filters: Array<[string, unknown]> }> = [];
    const from = (table: string) => {
      const call = { table, select: "", filters: [] as Array<[string, unknown]> };
      calls.push(call);
      const result = table === "campaigns" ? { data: campaigns, error: errors.campaigns ?? null } : { data: packages, error: errors.packages ?? null };
      const builder = {
        select(columns: string) { call.select = columns; return builder; },
        eq(column: string, value: unknown) { call.filters.push([column, value]); return builder; },
        order() { return builder; },
        then(resolve: (value: unknown) => unknown) { return Promise.resolve(result).then(resolve); },
      };
      return builder;
    };
    return { client: { from } as unknown as Parameters<typeof readPackageMaterializationState>[0]["supabase"], calls };
  }

  it("offers only draft campaigns without an AI package and of this policy or none; lists this package's campaigns", async () => {
    const { client: supabase, calls } = client([
      { id: id(1), name: "Draft free", status: "draft", policy_id: null, official_deadline: "2026-12-31T00:00:00.000Z" },
      { id: id(2), name: "Draft same policy", status: "draft", policy_id: POLICY, official_deadline: null },
      { id: id(3), name: "Draft other policy", status: "draft", policy_id: OTHER_POLICY, official_deadline: null },
      { id: id(4), name: "Draft with other package", status: "draft", policy_id: null, official_deadline: null },
      { id: id(5), name: "Published", status: "published", policy_id: null, official_deadline: null },
      { id: id(6), name: "Has this package", status: "published", policy_id: POLICY, official_deadline: null },
    ], [
      { campaign_id: id(4), ai_generation_job_id: OTHER_JOB, materialized_at: "2026-11-20T10:00:00.000Z" },
      { campaign_id: id(6), ai_generation_job_id: JOB, materialized_at: "2026-11-21T10:00:00.000Z" },
    ]);
    const state = await readPackageMaterializationState({ supabase, companyId: COMPANY, jobId: JOB, policyId: POLICY });
    expect(state.availableCampaigns.map((c) => c.name)).toEqual(["Draft free", "Draft same policy"]);
    expect(state.availableCampaigns[0].officialDeadline).toBe("2026-12-31T00:00:00.000Z");
    expect(state.materializedInto).toEqual([{ id: id(6), name: "Has this package", status: "published", materializedAt: "2026-11-21T10:00:00.000Z" }]);
    expect(calls.map((c) => [c.table, c.filters])).toEqual([["campaigns", [["company_id", COMPANY]]], ["campaign_ai_packages", [["company_id", COMPANY]]]]);
    expect(calls.every((c) => !c.select.includes("content"))).toBe(true);
  });

  it.each<[string, unknown, unknown, { campaigns?: unknown; packages?: unknown }]>([
    ["a campaigns error", [], [], { campaigns: { message: "boom" } }],
    ["a packages error", [], [], { packages: { message: "boom" } }],
    ["a malformed campaigns answer", null, [], {}],
    ["a malformed packages answer", [], [1], {}],
  ])("throws on %s (the page contains it)", async (_label, campaigns, packages, errors) => {
    const { client: supabase } = client(campaigns, packages, errors);
    await expect(readPackageMaterializationState({ supabase, companyId: COMPANY, jobId: JOB, policyId: null })).rejects.toThrow();
  });

  it("refuses malformed ids before any read", async () => {
    const { client: supabase, calls } = client([], []);
    await expect(readPackageMaterializationState({ supabase, companyId: "x", jobId: JOB, policyId: null })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
