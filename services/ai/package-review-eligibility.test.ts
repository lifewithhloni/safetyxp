import { describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";

/**
 * Phase 8 Stage R10.1A: the pure package-completeness and review-eligibility evaluator.
 *
 * Fixtures are built with the real production envelope builder (buildGeneratedContentEntries) and
 * the real helpers it reuses (provenance, source readiness, R9.5 grounding decision). The database
 * client is replaced by a stub that throws on any use, proving the evaluator never touches it.
 */

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: () => { throw new Error("database access is not allowed in the evaluator"); },
    rpc: () => { throw new Error("database access is not allowed in the evaluator"); },
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { buildGeneratedContentEntries } from "@/services/ai/ai-job.service";
import type { AiGeneratedPayload, ContentGroundingResult } from "@/services/ai/ai-schemas";
import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import { evaluateGroundingDecision, groundingDecisionSummary } from "@/services/ai/grounding-decision";
import { provenanceFromJobPin } from "@/services/ai/generated-content-provenance";
import type { GenerationSourceDocument } from "@/services/ai/generation-source-readiness.service";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import {
  EMPLOYEE_FACING_CONTENT_TYPES,
  INTERNAL_CONTENT_TYPES,
  PACKAGE_CLASSIFICATION_PRECEDENCE,
  PACKAGE_CONTENT_AUDIENCE,
  PACKAGE_CONTENT_TYPES,
  evaluatePackageReviewEligibility,
  type PackageContentRow,
  type PackageEligibilityInput,
  type PackageJob,
} from "@/services/ai/package-review-eligibility";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const POLICY_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_POLICY_ID = "44444444-4444-4444-8444-444444444444";
const DOC_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_DOC_ID = "66666666-6666-4666-8666-666666666666";
const JOB_ID = "77777777-7777-4777-8777-777777777777";
const OTHER_JOB_ID = "88888888-8888-4888-8888-888888888888";
const STORAGE_PATH = "companies/11111111/policies/33333333/secret-handbook.pdf";

const SOURCE_TEXT = [
  "1. Purpose and Scope",
  "This policy applies to every employee working on the warehouse floor.",
  "Report all safety hazards immediately",
  "Keep emergency exits clear at all times",
].join("\n");
const CHANGED_TEXT = `${SOURCE_TEXT}\nForklifts may be parked in front of the north exit.`;

const PIN = provenanceFromJobPin(sourcePinFor(SOURCE_TEXT))!;

const reference = {
  sourceDocumentId: DOC_ID,
  sourceSection: "1. Purpose and Scope",
  sourcePage: null,
  sourceExcerpt: "This policy applies to every employee working on the warehouse floor.",
  sourceReference: "Policy - 1. Purpose and Scope",
};

function payload(grounding: Partial<ContentGroundingResult> = {}): AiGeneratedPayload {
  return {
    analysis: {
      title: "Warehouse Safety Policy",
      summary: "Rules for working safely on the warehouse floor.",
      topics: ["Hazard reporting"],
      learningObjectives: ["Report hazards"],
      keyRules: ["Report all safety hazards immediately"],
      riskAreas: [],
      importantWarnings: [],
      sections: ["1. Purpose and Scope"],
      ambiguities: [],
    },
    summary: { shortSummary: "Report hazards and keep exits clear.", keyTakeaways: ["Report hazards"], importantWarnings: [] },
    learningObjectives: ["Report hazards immediately"],
    lessons: [{
      id: "lesson-1", title: "Hazard reporting", description: "Why and how to report hazards.",
      content: "LESSON-BODY-MARKER Report all safety hazards immediately.", estimatedMinutes: 5,
      learningObjectives: ["Report hazards immediately"], order: 1, sourceReferences: [reference], status: "UNDER_REVIEW",
    }],
    quizQuestions: [{
      id: "quiz-1", question: "When should hazards be reported?", options: ["Immediately", "At shift end"],
      correctAnswer: "Immediately", explanation: "The policy requires immediate reporting.", difficulty: "Easy",
      xpReward: 10, sourceReference: reference, status: "UNDER_REVIEW",
    }],
    scenarios: [{
      id: "scenario-1", title: "Blocked exit", situation: "A pallet blocks an emergency exit.", options: ["Move it", "Ignore it"],
      correctResponse: "Move it", explanation: "Exits must stay clear.", learningObjective: "Keep exits clear",
      sourceReference: reference, xpReward: 20, status: "UNDER_REVIEW",
    }],
    flashcards: [{
      id: "flashcard-1", front: "Exits?", back: "Keep them clear at all times.", category: "Exits",
      difficulty: "Easy", sourceReference: reference, status: "UNDER_REVIEW",
    }],
    keyRules: [{ id: "rule-1", rule: "Report all safety hazards immediately", category: "Hazards", sourceReference: reference, status: "UNDER_REVIEW" }],
    grounding: { grounded: true, confidence: 0.9, issues: [], sourceReferences: [reference], ...grounding },
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

function sha256(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

/** buildGeneratedContentEntries stamps the current time; fixtures use one fixed instant to stay comparable. */
const GENERATED_AT = "2026-11-16T08:00:00.000Z";

/** The nine rows complete_ai_generation_job would store for this job (ownership copied from the job). */
function packageRows(groundingPatch: Partial<ContentGroundingResult> = {}): PackageContentRow[] {
  return buildGeneratedContentEntries(payload(groundingPatch), PIN)
    .map((entry) => ({ ...entry, content: { ...entry.content, generated_at: GENERATED_AT } }))
    .map((entry, index) => ({
    id: `c0000000-0000-4000-8000-00000000000${index + 1}`,
    job_id: JOB_ID,
    company_id: COMPANY_ID,
    policy_id: POLICY_ID,
    source_document_id: DOC_ID,
    content_type: entry.content_type,
    status: "UNDER_REVIEW",
    content: entry.content,
    content_sha256: sha256(entry.content),
  }));
}

const job = (patch: Partial<PackageJob> = {}): PackageJob => ({
  id: JOB_ID,
  company_id: COMPANY_ID,
  policy_id: POLICY_ID,
  policy_document_id: DOC_ID,
  status: "READY_FOR_REVIEW",
  ...sourcePinFor(SOURCE_TEXT),
  ...patch,
});

const document = (patch: Partial<GenerationSourceDocument> = {}, text = SOURCE_TEXT): GenerationSourceDocument => {
  const { extracted_text, processing_status, extraction_version, text_sha256 } = readyV2Source(text);
  return { id: DOC_ID, company_id: COMPANY_ID, policy_id: POLICY_ID, extracted_text, processing_status, extraction_version, text_sha256, ...patch };
};

function input(patch: {
  job?: Partial<PackageJob>;
  rows?: PackageContentRow[];
  sourceDocument?: GenerationSourceDocument | null;
  verifiedCompanyId?: string;
} = {}): PackageEligibilityInput {
  return deepFreeze({
    verifiedCompanyId: patch.verifiedCompanyId ?? COMPANY_ID,
    job: job(patch.job),
    rows: patch.rows ?? packageRows(),
    sourceDocument: patch.sourceDocument === undefined ? document() : patch.sourceDocument,
  });
}

/** The nine valid rows with one type's row replaced (or removed with `null`). */
function withRow(type: string, replace: ((row: PackageContentRow) => PackageContentRow) | null): PackageContentRow[] {
  return packageRows().flatMap((row) => (row.content_type !== type ? [row] : replace ? [replace(row)] : []));
}

function envelopeOf(row: PackageContentRow) {
  return row.content as Record<string, unknown>;
}

const evaluate = evaluatePackageReviewEligibility;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("canonical content types and audiences", () => {
  it("34. the canonical types are exactly the production types written by buildGeneratedContentEntries, in order", () => {
    const productionTypes = buildGeneratedContentEntries(payload(), PIN).map((entry) => entry.content_type);
    expect([...PACKAGE_CONTENT_TYPES]).toEqual(productionTypes);
    expect(new Set(PACKAGE_CONTENT_TYPES).size).toBe(9);
    expect(Object.isFrozen(PACKAGE_CONTENT_TYPES)).toBe(true);
  });

  it("33. audiences match the approved employee/internal split", () => {
    expect([...EMPLOYEE_FACING_CONTENT_TYPES]).toEqual(["lessons", "quiz_questions", "scenarios", "flashcards"]);
    expect([...INTERNAL_CONTENT_TYPES]).toEqual(["summary", "analysis", "learning_objectives", "key_rules", "grounding"]);
    expect(Object.keys(PACKAGE_CONTENT_AUDIENCE).sort()).toEqual([...PACKAGE_CONTENT_TYPES].sort());
    const result = evaluate(input());
    for (const row of result.rows) expect(row.audience).toBe(PACKAGE_CONTENT_AUDIENCE[row.contentType as keyof typeof PACKAGE_CONTENT_AUDIENCE]);
    for (const entry of result.contentTypes) expect(entry.audience).toBe(PACKAGE_CONTENT_AUDIENCE[entry.type]);
  });

  it("documents the classification precedence", () => {
    expect([...PACKAGE_CLASSIFICATION_PRECEDENCE]).toEqual([
      "NOT_REVIEWABLE", "INCOMPLETE", "INVALID_PROVENANCE", "SOURCE_UNAVAILABLE", "SOURCE_CHANGED", "GROUNDING_BLOCKED",
    ]);
  });
});

describe("a valid package", () => {
  it("1. exactly nine valid rows produce READY_FOR_REVIEW", () => {
    const result = evaluate(input());
    expect(result.classification).toBe("READY_FOR_REVIEW");
    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.jobPin).toBe("valid");
    expect(result.source).toEqual({ status: "unchanged", readinessCode: null });
    expect(result.grounding.status).toBe("evaluated");
    expect(result.grounding.decision?.outcome).toBe("eligible");
    expect(result.rows.every((row) => row.member && row.provenance === "matches_pin" && row.underReview && !row.withheld)).toBe(true);
  });

  it("2. every canonical content type appears exactly once", () => {
    const result = evaluate(input());
    expect(result.contentTypes.map((entry) => [entry.type, entry.count])).toEqual(PACKAGE_CONTENT_TYPES.map((type) => [type, 1]));
    expect(result.rows.map((row) => row.contentType)).toEqual([...PACKAGE_CONTENT_TYPES]);
    expect(result.missingTypes).toEqual([]);
    expect(result.duplicateTypes).toEqual([]);
    expect(result.unexpectedTypes).toEqual([]);
  });

  it("is deterministic and independent of row order", () => {
    const first = evaluate(input());
    const reversed = evaluate(input({ rows: packageRows().reverse() }));
    expect(evaluate(input())).toEqual(first);
    expect(reversed).toEqual(first);
  });
});

describe("content a campaign could not copy (Phase 8 Task 2)", () => {
  const withItem = (type: string, change: (items: Record<string, unknown>[]) => unknown) => withRow(type, (row) => {
    const content = { ...envelopeOf(row), data: change(envelopeOf(row).data as Record<string, unknown>[]) };
    return { ...row, content, content_sha256: sha256(content) };
  });

  it.each([
    ["a repeated id", withItem("lessons", (items) => [items[0], items[0]])],
    ["an overlong id", withItem("flashcards", (items) => [{ ...items[0], id: "x".repeat(201) }])],
    ["whitespace-only text", withItem("scenarios", (items) => [{ ...items[0], situation: "  " }])],
    ["repeated answer options", withItem("quiz_questions", (items) => [{ ...items[0], options: ["Immediately", "immediately"] }])],
  ])("%s makes a complete package INCOMPLETE, with that one reason", (_label, rows) => {
    const result = evaluate(input({ rows }));
    expect(result.eligible).toBe(false);
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.reasons).toEqual(["CONTENT_NOT_COPYABLE"]);
  });
});

describe("completeness", () => {
  it("3. a missing type produces INCOMPLETE", () => {
    const result = evaluate(input({ rows: withRow("scenarios", null) }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.eligible).toBe(false);
    expect(result.missingTypes).toEqual(["scenarios"]);
    expect(result.reasons).toContain("MISSING_CONTENT_TYPE");
  });

  it("4. a duplicate type produces INCOMPLETE", () => {
    const rows = packageRows();
    const lessons = rows.find((row) => row.content_type === "lessons")!;
    const result = evaluate(input({ rows: [...rows, { ...lessons, id: "c0000000-0000-4000-8000-000000000099" }] }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.duplicateTypes).toEqual(["lessons"]);
    expect(result.reasons).toContain("DUPLICATE_CONTENT_TYPE");
    expect(result.contentTypes.find((entry) => entry.type === "lessons")?.count).toBe(2);
  });

  it("5. an unexpected type produces INCOMPLETE", () => {
    const rows = packageRows();
    const result = evaluate(input({ rows: [...rows, { ...rows[0], id: "c0000000-0000-4000-8000-000000000098", content_type: "risk_insight" }] }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.unexpectedTypes).toEqual(["risk_insight"]);
    expect(result.reasons).toContain("UNEXPECTED_CONTENT_TYPE");
    const unexpected = result.rows.find((row) => row.contentType === "risk_insight")!;
    expect(unexpected.audience).toBeNull();
    expect(unexpected.withheld).toBe(true);
  });

  it("6. duplicate-type content is not arbitrarily selected: every copy is withheld", () => {
    const rows = packageRows();
    const lessons = rows.find((row) => row.content_type === "lessons")!;
    const result = evaluate(input({ rows: [...rows, { ...lessons, id: "c0000000-0000-4000-8000-000000000099" }] }));
    const lessonRows = result.rows.filter((row) => row.contentType === "lessons");
    expect(lessonRows).toHaveLength(2);
    expect(lessonRows.every((row) => row.withheld)).toBe(true);
    expect(result.rows.filter((row) => row.contentType !== "lessons").every((row) => !row.withheld)).toBe(true);
  });

  it("26. a missing grounding row produces INCOMPLETE and grounding is not evaluated", () => {
    const result = evaluate(input({ rows: withRow("grounding", null) }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.missingTypes).toEqual(["grounding"]);
    expect(result.grounding).toEqual({ status: "not_evaluated", contentId: null, decision: null });
  });

  it("a duplicated grounding row is not evaluated (no copy is chosen)", () => {
    const rows = packageRows();
    const grounding = rows.find((row) => row.content_type === "grounding")!;
    const result = evaluate(input({ rows: [...rows, { ...grounding, id: "c0000000-0000-4000-8000-000000000097" }] }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.duplicateTypes).toEqual(["grounding"]);
    expect(result.grounding.status).toBe("not_evaluated");
  });
});

describe("ownership and relationships", () => {
  it("7. a row with the wrong job id fails closed: it is not package content", () => {
    const result = evaluate(input({ rows: withRow("summary", (row) => ({ ...row, job_id: OTHER_JOB_ID })) }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.reasons).toEqual(expect.arrayContaining(["ROW_JOB_MISMATCH", "MISSING_CONTENT_TYPE"]));
    expect(result.missingTypes).toEqual(["summary"]);
    const summary = result.rows.find((row) => row.contentType === "summary")!;
    expect(summary).toMatchObject({ member: false, jobMatches: false, withheld: true });
  });

  it("10. a regenerated orphan copy (job_id NULL, copied provenance) never counts, even though its provenance matches", () => {
    const rows = packageRows();
    const lessons = rows.find((row) => row.content_type === "lessons")!;
    const orphan: PackageContentRow = {
      ...lessons,
      id: "c0000000-0000-4000-8000-000000000096",
      job_id: null,
      content: { ...envelopeOf(lessons), version: 2, regenerated_from: lessons.id },
    };
    const result = evaluate(input({ rows: [...rows, orphan] }));
    const orphanSummary = result.rows.find((row) => row.contentId === orphan.id)!;
    expect(orphanSummary.provenance).toBe("matches_pin");
    expect(orphanSummary).toMatchObject({ member: false, withheld: true });
    expect(result.duplicateTypes).toEqual([]);
    expect(result.contentTypes.find((entry) => entry.type === "lessons")?.count).toBe(1);
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.reasons).toContain("ROW_JOB_MISMATCH");
  });

  it("8. a row with the wrong company id fails closed", () => {
    const result = evaluate(input({ rows: withRow("flashcards", (row) => ({ ...row, company_id: OTHER_COMPANY_ID })) }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.reasons).toEqual(expect.arrayContaining(["ROW_COMPANY_MISMATCH", "MISSING_CONTENT_TYPE"]));
    expect(result.rows.find((row) => row.contentType === "flashcards")).toMatchObject({ companyMatches: false, withheld: true });
  });

  it("8b. a job outside the verified company is NOT_REVIEWABLE and none of its rows are members", () => {
    const result = evaluate(input({ verifiedCompanyId: OTHER_COMPANY_ID }));
    expect(result.classification).toBe("NOT_REVIEWABLE");
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(expect.arrayContaining(["JOB_COMPANY_MISMATCH", "ROW_COMPANY_MISMATCH"]));
    expect(result.rows.every((row) => !row.member && row.withheld)).toBe(true);
  });

  it("8c. an empty verified company id fails closed", () => {
    const result = evaluate(input({ verifiedCompanyId: "" }));
    expect(result.classification).toBe("NOT_REVIEWABLE");
    expect(result.reasons).toContain("JOB_COMPANY_MISMATCH");
  });

  it("9. a row with the wrong policy id fails closed as INVALID_PROVENANCE", () => {
    const result = evaluate(input({ rows: withRow("key_rules", (row) => ({ ...row, policy_id: OTHER_POLICY_ID })) }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["ROW_POLICY_MISMATCH"]);
    expect(result.rows.find((row) => row.contentType === "key_rules")?.policyMatches).toBe(false);
  });

  it("9b. a row whose policy was deleted (policy_id NULL) fails closed", () => {
    const result = evaluate(input({ rows: withRow("summary", (row) => ({ ...row, policy_id: null })) }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toContain("ROW_POLICY_MISMATCH");
  });

  it("15. a row with the wrong source document id fails closed as INVALID_PROVENANCE", () => {
    const result = evaluate(input({ rows: withRow("lessons", (row) => ({ ...row, source_document_id: OTHER_DOC_ID })) }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["ROW_SOURCE_DOCUMENT_MISMATCH"]);
  });

  it("a supplied document that is not the job's document fails closed as INVALID_PROVENANCE", () => {
    const result = evaluate(input({ sourceDocument: document({ id: OTHER_DOC_ID }) }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["SOURCE_DOCUMENT_ID_MISMATCH"]);
    expect(result.source).toEqual({ status: "relationship_invalid", readinessCode: null });
  });

  it("a document of another policy is refused by the readiness helper's ownership check", () => {
    const result = evaluate(input({ sourceDocument: document({ policy_id: OTHER_POLICY_ID }) }));
    expect(result.classification).toBe("SOURCE_UNAVAILABLE");
    expect(result.reasons).toEqual(["SOURCE_OWNERSHIP_MISMATCH"]);
    expect(result.source).toEqual({ status: "relationship_invalid", readinessCode: "source_ownership_mismatch" });
  });

  it("a document of another company is refused by the readiness helper's ownership check", () => {
    const result = evaluate(input({ sourceDocument: document({ company_id: OTHER_COMPANY_ID }) }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toContain("SOURCE_OWNERSHIP_MISMATCH");
  });
});

describe("provenance", () => {
  it("10b. a job without a source pin (legacy) is INVALID_PROVENANCE", () => {
    const result = evaluate(input({ job: { source_text_sha256: null, source_extraction_version: null } }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.jobPin).toBe("invalid");
    expect(result.reasons).toEqual(["JOB_PIN_INVALID"]);
    expect(result.rows.every((row) => row.provenance === "pin_unavailable")).toBe(true);
    expect(result.source.status).toBe("unverified");
  });

  it("10c. a malformed job pin is INVALID_PROVENANCE", () => {
    const result = evaluate(input({ job: { source_text_sha256: "not-a-hash" } }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toContain("JOB_PIN_INVALID");
  });

  it("11. a row without provenance (legacy content) is INVALID_PROVENANCE", () => {
    const result = evaluate(input({
      rows: withRow("analysis", (row) => {
        const { source_text_sha256: _hash, source_extraction_version: _version, ...legacy } = envelopeOf(row);
        return { ...row, content: legacy };
      }),
    }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["ROW_PROVENANCE_NOT_RECORDED"]);
    expect(result.rows.find((row) => row.contentType === "analysis")?.provenance).toBe("not_recorded");
  });

  it("11b. a legacy package (unpinned job, no row provenance) fails closed", () => {
    const rows = packageRows().map((row) => {
      const { source_text_sha256: _hash, source_extraction_version: _version, ...legacy } = envelopeOf(row);
      return { ...row, content: legacy };
    });
    const result = evaluate(input({ rows, job: { source_text_sha256: null, source_extraction_version: null } }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(expect.arrayContaining(["JOB_PIN_INVALID", "ROW_PROVENANCE_NOT_RECORDED"]));
  });

  it("12. an invalid provenance structure fails closed", () => {
    const result = evaluate(input({ rows: withRow("summary", (row) => ({ ...row, content: { ...envelopeOf(row), source_text_sha256: "abc" } })) }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["ROW_PROVENANCE_INVALID"]);
    expect(result.rows.find((row) => row.contentType === "summary")?.provenance).toBe("invalid");
  });

  it("12b. a half-present provenance pair and a non-object envelope fail closed", () => {
    const half = evaluate(input({ rows: withRow("summary", (row) => {
      const { source_extraction_version: _version, ...rest } = envelopeOf(row);
      return { ...row, content: rest };
    }) }));
    expect(half.reasons).toEqual(["ROW_PROVENANCE_INVALID"]);
    const notObject = evaluate(input({ rows: withRow("summary", (row) => ({ ...row, content: "a string" })) }));
    expect(notObject.classification).toBe("INVALID_PROVENANCE");
    expect(notObject.reasons).toEqual(["ROW_PROVENANCE_NOT_RECORDED"]);
  });

  it("13. a provenance hash that differs from the job pin fails closed", () => {
    const otherHash = provenanceFromJobPin(sourcePinFor(CHANGED_TEXT))!.source_text_sha256;
    const result = evaluate(input({ rows: withRow("lessons", (row) => ({ ...row, content: { ...envelopeOf(row), source_text_sha256: otherHash } })) }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["ROW_PROVENANCE_HASH_MISMATCH"]);
    expect(result.rows.find((row) => row.contentType === "lessons")?.provenance).toBe("hash_mismatch");
  });

  it("14. a provenance extraction version other than the pin's fails closed (unsupported versions are invalid provenance)", () => {
    const result = evaluate(input({ rows: withRow("quiz_questions", (row) => ({ ...row, content: { ...envelopeOf(row), source_extraction_version: 3 } })) }));
    expect(result.classification).toBe("INVALID_PROVENANCE");
    expect(result.reasons).toEqual(["ROW_PROVENANCE_INVALID"]);
    expect(result.rows.find((row) => row.contentType === "quiz_questions")?.provenance).toBe("invalid");
  });
});

describe("source integrity", () => {
  it("16. an unchanged source passes the source check", () => {
    const result = evaluate(input());
    expect(result.source).toEqual({ status: "unchanged", readinessCode: null });
    expect(result.reasons.some((reason) => reason.startsWith("SOURCE_"))).toBe(false);
  });

  it("17. a document re-extracted with different text is SOURCE_CHANGED", () => {
    const result = evaluate(input({ sourceDocument: document({}, CHANGED_TEXT) }));
    expect(result.classification).toBe("SOURCE_CHANGED");
    expect(result.reasons).toEqual(["SOURCE_PIN_HASH_MISMATCH"]);
    expect(result.source).toEqual({ status: "changed", readinessCode: null });
  });

  it("17b. stored text that no longer matches its recorded hash is SOURCE_CHANGED (readiness helper)", () => {
    const result = evaluate(input({ sourceDocument: document({ extracted_text: CHANGED_TEXT }) }));
    expect(result.classification).toBe("SOURCE_CHANGED");
    expect(result.reasons).toEqual(["SOURCE_TEXT_HASH_MISMATCH"]);
    expect(result.source).toEqual({ status: "changed", readinessCode: "source_hash_mismatch" });
  });

  it("18. an extraction-version mismatch with the pin is detected", () => {
    const result = evaluate(input({ sourceDocument: document({ extraction_version: 3 }) }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(expect.arrayContaining(["SOURCE_NOT_READY", "SOURCE_PIN_VERSION_MISMATCH"]));
    expect(result.source.readinessCode).toBe("source_unsupported_extraction_version");
    // The helper cannot establish the source as ready, so SOURCE_UNAVAILABLE wins by precedence.
    expect(result.classification).toBe("SOURCE_UNAVAILABLE");
  });

  it("19. a missing source document is SOURCE_UNAVAILABLE", () => {
    const result = evaluate(input({ sourceDocument: null }));
    expect(result.classification).toBe("SOURCE_UNAVAILABLE");
    expect(result.reasons).toEqual(["SOURCE_MISSING"]);
    expect(result.source).toEqual({ status: "unavailable", readinessCode: null });
  });

  it("20. an unready source is SOURCE_UNAVAILABLE", () => {
    const extracting = evaluate(input({ sourceDocument: document({ processing_status: "extracting" }) }));
    expect(extracting.classification).toBe("SOURCE_UNAVAILABLE");
    expect(extracting.reasons).toEqual(["SOURCE_NOT_READY"]);
    expect(extracting.source).toEqual({ status: "unavailable", readinessCode: "source_not_extracted" });

    const legacy = evaluate(input({ sourceDocument: document({ extraction_version: null, text_sha256: null }) }));
    expect(legacy.classification).toBe("SOURCE_UNAVAILABLE");
    expect(legacy.source.readinessCode).toBe("source_legacy_extraction");

    const noText = evaluate(input({ sourceDocument: document({ extracted_text: null }) }));
    expect(noText.classification).toBe("SOURCE_UNAVAILABLE");
    expect(noText.source.readinessCode).toBe("source_text_missing");
  });
});

describe("grounding (the R9.5 decision)", () => {
  function groundingData(rows: PackageContentRow[]) {
    return envelopeOf(rows.find((row) => row.content_type === "grounding")!).data as ContentGroundingResult;
  }

  it("17c. the decision is exactly the shared R9.5 function's, with the shared threshold and the job's document id", () => {
    const rows = packageRows({ issues: [{ message: "Minor wording difference", severity: "warning" }] });
    const result = evaluate(input({ rows }));
    const expected = groundingDecisionSummary(evaluateGroundingDecision(groundingData(rows), {
      threshold: GROUNDING_CONFIDENCE_THRESHOLD,
      trustedDocumentId: DOC_ID,
    }));
    expect(result.grounding.decision).toEqual(expected);
    expect(result.grounding.decision?.threshold).toBe(GROUNDING_CONFIDENCE_THRESHOLD);
    expect(result.grounding.contentId).toBe(rows.find((row) => row.content_type === "grounding")!.id);
  });

  it("21. a warning-only grounding result passes the grounding check", () => {
    const result = evaluate(input({ rows: packageRows({ issues: [{ message: "Minor wording difference", severity: "warning" }] }) }));
    expect(result.classification).toBe("READY_FOR_REVIEW");
    expect(result.grounding.decision).toMatchObject({ outcome: "eligible", warningIssueCount: 1, errorIssueCount: 0 });
  });

  it("22. an error-severity issue blocks eligibility", () => {
    const result = evaluate(input({ rows: packageRows({ issues: [{ message: "Lesson states an invented rule", severity: "error" }] }) }));
    expect(result.classification).toBe("GROUNDING_BLOCKED");
    expect(result.reasons).toEqual(["GROUNDING_BLOCKED"]);
    expect(result.grounding.decision?.reasons).toEqual(["ERROR_ISSUES_PRESENT"]);
  });

  it("23. confidence below the threshold blocks eligibility", () => {
    const result = evaluate(input({ rows: packageRows({ confidence: 0.69 }) }));
    expect(result.classification).toBe("GROUNDING_BLOCKED");
    expect(result.grounding.decision?.reasons).toEqual(["CONFIDENCE_BELOW_THRESHOLD"]);
  });

  it("24. confidence exactly at the threshold is evaluated as R9.5 does (>= passes)", () => {
    expect(GROUNDING_CONFIDENCE_THRESHOLD).toBe(0.70);
    const rows = packageRows({ confidence: 0.70 });
    const result = evaluate(input({ rows }));
    const r95 = evaluateGroundingDecision(groundingData(rows), { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: DOC_ID });
    expect(result.grounding.decision?.outcome).toBe(r95.outcome);
    expect(result.classification).toBe("READY_FOR_REVIEW");
  });

  it("not grounded and no references block eligibility", () => {
    expect(evaluate(input({ rows: packageRows({ grounded: false }) })).grounding.decision?.reasons).toEqual(["NOT_GROUNDED"]);
    expect(evaluate(input({ rows: packageRows({ sourceReferences: [] }) })).grounding.decision?.reasons).toEqual(["NO_REFERENCES"]);
  });

  it("25. malformed grounding data fails closed as GROUNDING_BLOCKED with INVALID_GROUNDING_RESULT", () => {
    const malformed = evaluate(input({ rows: withRow("grounding", (row) => ({
      ...row,
      content: { ...envelopeOf(row), data: { grounded: "yes", confidence: "high", issues: [{ severity: "fatal" }], sourceReferences: null } },
    })) }));
    expect(malformed.classification).toBe("GROUNDING_BLOCKED");
    expect(malformed.grounding.decision?.outcome).toBe("blocked");
    expect(malformed.grounding.decision?.reasons).toContain("INVALID_GROUNDING_RESULT");

    const noData = evaluate(input({ rows: withRow("grounding", (row) => {
      const { data: _data, ...rest } = envelopeOf(row);
      return { ...row, content: rest };
    }) }));
    expect(noData.classification).toBe("GROUNDING_BLOCKED");
    expect(noData.grounding.decision?.reasons).toContain("INVALID_GROUNDING_RESULT");
  });
});

describe("review status (K2)", () => {
  it.each(["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "FAILED", "CANCELLED"])(
    "27. a %s job is NOT_REVIEWABLE",
    (status) => {
      const result = evaluate(input({ job: { status } }));
      expect(result.classification).toBe("NOT_REVIEWABLE");
      expect(result.eligible).toBe(false);
      expect(result.reasons).toContain("JOB_NOT_READY_FOR_REVIEW");
      expect(result.jobStatus).toBe(status);
    },
  );

  it("28. mixed row statuses (an individually approved row) are NOT_REVIEWABLE, and every row's status stays visible", () => {
    const result = evaluate(input({ rows: withRow("lessons", (row) => ({ ...row, status: "APPROVED" })) }));
    expect(result.classification).toBe("NOT_REVIEWABLE");
    expect(result.reasons).toEqual(["ROW_NOT_UNDER_REVIEW"]);
    expect(result.rows.find((row) => row.contentType === "lessons")).toMatchObject({ status: "APPROVED", underReview: false });
    expect(result.rows.filter((row) => row.contentType !== "lessons").every((row) => row.status === "UNDER_REVIEW")).toBe(true);
  });

  it.each([
    ["APPROVED", "APPROVED"],
    ["REJECTED", "REJECTED"],
    ["PUBLISHED", "PUBLISHED"],
  ])("29. a %s package is not reviewable", (jobStatus, rowStatus) => {
    const rows = packageRows().map((row) => ({ ...row, status: rowStatus }));
    const result = evaluate(input({ job: { status: jobStatus }, rows }));
    expect(result.classification).toBe("NOT_REVIEWABLE");
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(["JOB_NOT_READY_FOR_REVIEW", "ROW_NOT_UNDER_REVIEW"]);
  });

  it("29b. a READY_FOR_REVIEW job whose rows were all rejected individually is not reviewable", () => {
    const rows = packageRows().map((row) => ({ ...row, status: "REJECTED" }));
    expect(evaluate(input({ rows })).classification).toBe("NOT_REVIEWABLE");
  });
});

describe("accumulation and precedence", () => {
  it("accumulates every reason and picks the primary classification by precedence", () => {
    const rows = withRow("scenarios", null).map((row) => (row.content_type === "lessons" ? { ...row, status: "APPROVED" } : row));
    const result = evaluate(input({
      job: { status: "APPROVED", source_text_sha256: null, source_extraction_version: null },
      rows,
      sourceDocument: null,
    }));
    expect(result.classification).toBe("NOT_REVIEWABLE");
    expect(result.reasons).toEqual([
      "JOB_NOT_READY_FOR_REVIEW", "ROW_NOT_UNDER_REVIEW", "MISSING_CONTENT_TYPE", "JOB_PIN_INVALID", "SOURCE_MISSING",
    ]);
    expect(result.missingTypes).toEqual(["scenarios"]);
  });

  it("INCOMPLETE outranks provenance, source and grounding failures", () => {
    const result = evaluate(input({
      rows: packageRows({ confidence: 0.1 }).filter((row) => row.content_type !== "summary"),
      job: { source_text_sha256: null, source_extraction_version: null },
      sourceDocument: null,
    }));
    expect(result.classification).toBe("INCOMPLETE");
    expect(result.reasons).toEqual(["MISSING_CONTENT_TYPE", "JOB_PIN_INVALID", "SOURCE_MISSING", "GROUNDING_BLOCKED"]);
  });

  it("SOURCE_UNAVAILABLE outranks SOURCE_CHANGED and GROUNDING_BLOCKED", () => {
    const result = evaluate(input({
      rows: packageRows({ confidence: 0.1 }),
      sourceDocument: document({ processing_status: "failed" }, CHANGED_TEXT),
    }));
    expect(result.classification).toBe("SOURCE_UNAVAILABLE");
    expect(result.reasons).toEqual(["SOURCE_NOT_READY", "SOURCE_PIN_HASH_MISMATCH", "GROUNDING_BLOCKED"]);
  });

  it("SOURCE_CHANGED outranks GROUNDING_BLOCKED", () => {
    const result = evaluate(input({ rows: packageRows({ confidence: 0.1 }), sourceDocument: document({}, CHANGED_TEXT) }));
    expect(result.classification).toBe("SOURCE_CHANGED");
    expect(result.reasons).toEqual(["SOURCE_PIN_HASH_MISMATCH", "GROUNDING_BLOCKED"]);
  });

  it("never yields eligibility unless the classification is READY_FOR_REVIEW", () => {
    const results = [
      evaluate(input({ job: { status: "PUBLISHED" } })),
      evaluate(input({ rows: withRow("summary", null) })),
      evaluate(input({ sourceDocument: null })),
      evaluate(input({ rows: packageRows({ confidence: 0 }) })),
    ];
    for (const result of results) {
      expect(result.eligible).toBe(false);
      expect(result.classification).not.toBe("READY_FOR_REVIEW");
    }
  });
});

describe("purity and output safety", () => {
  function mutableInput(): PackageEligibilityInput {
    return {
      verifiedCompanyId: COMPANY_ID,
      job: job(),
      rows: [...packageRows().reverse(), { ...packageRows()[0], id: "c0000000-0000-4000-8000-000000000095", job_id: null }],
      sourceDocument: { ...document(), storage_path: STORAGE_PATH } as GenerationSourceDocument,
    };
  }

  it("30. input objects are not mutated (including row order)", () => {
    const value = mutableInput();
    const before = structuredClone(value);
    evaluate(value);
    expect(value).toEqual(before);
    expect(value.rows.map((row) => row.id)).toEqual(before.rows.map((row) => row.id));
  });

  it("31. deeply frozen input fixtures work without mutation errors", () => {
    const frozen = deepFreeze(mutableInput());
    expect(Object.isFrozen(frozen.rows)).toBe(true);
    expect(Object.isFrozen(frozen.rows[0].content)).toBe(true);
    expect(() => evaluate(frozen)).not.toThrow();
    expect(() => evaluate(input())).not.toThrow();
  });

  it("returns a deeply frozen result", () => {
    const result = evaluate(input());
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.rows)).toBe(true);
    expect(Object.isFrozen(result.rows[0])).toBe(true);
    expect(Object.isFrozen(result.grounding.decision)).toBe(true);
  });

  it("32. no extracted text, storage path, content data or excerpts appear in the result", () => {
    const serialized = JSON.stringify([
      evaluate(mutableInput()),
      evaluate(input({ sourceDocument: document({ extracted_text: CHANGED_TEXT }) })),
      evaluate(input({ rows: packageRows({ issues: [{ message: "ISSUE-TEXT-MARKER", severity: "error" }] }) })),
    ]);
    expect(serialized).not.toContain(STORAGE_PATH);
    expect(serialized).not.toContain("storage_path");
    expect(serialized).not.toContain("extracted_text");
    expect(serialized).not.toContain("warehouse floor");
    expect(serialized).not.toContain("Forklifts");
    expect(serialized).not.toContain("Report all safety hazards");
    expect(serialized).not.toContain("LESSON-BODY-MARKER");
    expect(serialized).not.toContain("ISSUE-TEXT-MARKER");
    expect(serialized).not.toContain(reference.sourceExcerpt);
    expect(serialized).not.toContain(PIN.source_text_sha256);
  });

  it("never touches the database client", () => {
    expect(() => evaluate(mutableInput())).not.toThrow();
  });
});
