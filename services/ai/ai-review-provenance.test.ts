import { beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 8 Stage 2E.4: the review service's existing regeneration (a new UNDER_REVIEW version of the
 * same content) keeps provenance truthful. Content that recorded its source keeps exactly that
 * provenance; historical content without provenance stays without it and is never given the
 * document's current hash. Approval, rejection and publication are unaffected by envelope keys
 * (they run in review_generated_content on the stored content hash; see ai-review.service.test.ts).
 */

const getCurrentProfile = jest.fn<() => Promise<unknown>>();
const createServerSupabaseClient = jest.fn<() => Promise<unknown>>();
const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
const tablesRead: string[] = [];

jest.mock("@/lib/supabase/server", () => ({ createServerSupabaseClient, getCurrentProfile }));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: jest.fn(),
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ table, row });
        const result = { data: { id: "new-content", status: row.status, content_type: row.content_type, content: row.content }, error: null };
        return { select: () => ({ single: async () => result }), then: (resolve: (value: unknown) => unknown) => resolve({ error: null }) };
      },
      select: () => { tablesRead.push(table); throw new Error(`unexpected read of ${table}`); },
    }),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { regenerateGeneratedContent } from "./ai-review.service";
import { readGeneratedContentProvenance } from "@/services/ai/generated-content-provenance";

const COMPANY_ID = "company-a";
const ADMIN = { id: "admin-1", company_id: COMPANY_ID, role: "admin" };
const HASH = "0123456789abcdef".repeat(4);

function storedContent(content: Record<string, unknown>) {
  const row = {
    id: "content-1", company_id: COMPANY_ID, policy_id: "policy-1", campaign_id: null, content_type: "lessons",
    content, status: "APPROVED", source_document_id: "doc-1", created_by: "admin-1",
  };
  const builder = { select: () => builder, eq: () => builder, maybeSingle: async () => ({ data: structuredClone(row), error: null }) };
  createServerSupabaseClient.mockResolvedValue({ from: () => builder });
  return row;
}
const newContent = () => inserts.find((insert) => insert.table === "generated_content")!.row.content as Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  inserts.length = 0;
  tablesRead.length = 0;
  getCurrentProfile.mockResolvedValue(ADMIN);
});

describe("regeneration and provenance", () => {
  it("a new version of content with provenance keeps exactly that provenance and data", async () => {
    const stored = storedContent({ version: 1, generated_at: "2026-11-14T00:00:00.000Z", prompt_version: "1.3", source_text_sha256: HASH, source_extraction_version: 2, data: { lessons: [{ title: "L1" }] } });

    await regenerateGeneratedContent("content-1");

    expect(newContent()).toEqual({ ...stored.content, version: 2, regenerated_from: "content-1" });
    expect(readGeneratedContentProvenance(newContent())).toEqual({ kind: "recorded", provenance: { source_text_sha256: HASH, source_extraction_version: 2 } });
  });

  it("a new version of historical content stays without provenance: nothing is inferred or looked up", async () => {
    const stored = storedContent({ version: 1, generated_at: "2026-01-01T00:00:00.000Z", prompt_version: "1.0", data: { lessons: [{ title: "Old" }] } });

    await regenerateGeneratedContent("content-1");

    expect(newContent()).toEqual({ ...stored.content, version: 2, regenerated_from: "content-1" });
    expect(newContent()).not.toHaveProperty("source_text_sha256");
    expect(newContent()).not.toHaveProperty("source_extraction_version");
    expect(readGeneratedContentProvenance(newContent())).toEqual({ kind: "not_recorded" });
    // No document (or any other table) was read to fill provenance in.
    expect(tablesRead).toEqual([]);
  });
});
