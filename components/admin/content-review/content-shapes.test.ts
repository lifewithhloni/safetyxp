import { describe, expect, it } from "@jest/globals";
import {
  readAnalysis,
  readFlashcards,
  readKeyRules,
  readLearningObjectives,
  readLessons,
  readQuizQuestions,
  readScenarios,
  readSourceReference,
  readSummary,
} from "./content-shapes";

const REF = { sourceDocumentId: "d3200000-0000-4000-8000-00000000d001", sourceSection: "Section 2", sourcePage: 3, sourceExcerpt: "Wear a harness.", sourceReference: "2.1" };

describe("readSourceReference", () => {
  it("keeps the displayable fields and never the document id", () => {
    expect(readSourceReference(REF)).toEqual({ section: "Section 2", page: 3, excerpt: "Wear a harness.", reference: "2.1" });
    expect(JSON.stringify(readSourceReference(REF))).not.toContain(REF.sourceDocumentId);
  });

  it("accepts a null page and the read service's all-null form", () => {
    expect(readSourceReference({ ...REF, sourcePage: null })).toMatchObject({ page: null });
    expect(readSourceReference({ sourceDocumentId: null, sourceSection: null, sourcePage: null, sourceExcerpt: null, sourceReference: null })).toBeNull();
  });

  it.each([[null], ["text"], [[REF]], [{ ...REF, sourcePage: "3" }], [{ ...REF, sourcePage: -1 }], [{ ...REF, sourceExcerpt: 42 }]])("refuses %p", (value) => {
    expect(readSourceReference(value)).toBeNull();
  });
});

describe("list readers", () => {
  const lesson = { id: "l1", title: "Ladders", description: "Basics", content: "Line one\nLine two", estimatedMinutes: 8, learningObjectives: ["Inspect"], order: 1, sourceReferences: [REF], status: "UNDER_REVIEW" };

  it("reads a valid lesson without the model's id, order or status", () => {
    const result = readLessons([lesson]);
    expect(result).toEqual({ kind: "list", items: [{ ok: true, value: {
      title: "Ladders", description: "Basics", content: "Line one\nLine two", estimatedMinutes: 8, learningObjectives: ["Inspect"],
      sourceReferences: [{ section: "Section 2", page: 3, excerpt: "Wear a harness.", reference: "2.1" }],
    } }] });
  });

  it("marks an item unrecognised when a required field is missing or a present field has the wrong type", () => {
    const missing = { ...lesson, content: undefined };
    const wrongType = { ...lesson, learningObjectives: "Inspect" };
    const badReference = { ...lesson, sourceReferences: [REF, { sourcePage: "x" }] };
    const result = readLessons([lesson, missing, wrongType, badReference, "a string", null]);
    expect(result.kind).toBe("list");
    if (result.kind !== "list") return;
    expect(result.items.map((item) => item.ok)).toEqual([true, false, false, false, false, false]);
    expect(result.items[2]).toEqual({ ok: false });
  });

  it("treats a non-list value as unrecognised and an empty list as empty", () => {
    expect(readQuizQuestions({ quizQuestions: [] })).toEqual({ kind: "unrecognised" });
    expect(readScenarios(undefined)).toEqual({ kind: "unrecognised" });
    expect(readFlashcards([])).toEqual({ kind: "list", items: [] });
  });

  it("reads quiz questions, scenarios, flashcards and key rules", () => {
    const quiz = readQuizQuestions([{ question: "Q?", options: ["A", "B"], correctAnswer: "B", explanation: "Because", difficulty: "Easy", xpReward: 10, sourceReference: REF }]);
    expect(quiz).toMatchObject({ kind: "list", items: [{ ok: true, value: { question: "Q?", options: ["A", "B"], correctAnswer: "B", explanation: "Because", difficulty: "Easy" } }] });
    expect(readQuizQuestions([{ question: "Q?", options: [], correctAnswer: "B" }])).toMatchObject({ items: [{ ok: false }] });
    expect(readScenarios([{ situation: "S", options: ["x", "y"], correctResponse: "y" }])).toMatchObject({ items: [{ ok: true, value: { title: null, situation: "S" } }] });
    expect(readFlashcards([{ front: "F", back: "B" }, { front: "F" }])).toMatchObject({ items: [{ ok: true }, { ok: false }] });
    expect(readKeyRules([{ rule: "Lock out", category: "Energy", sourceReference: REF }])).toMatchObject({ items: [{ ok: true, value: { rule: "Lock out", category: "Energy" } }] });
  });

  it("reads learning objectives entry by entry", () => {
    expect(readLearningObjectives(["One", 2, " "])).toEqual({ kind: "list", items: [{ ok: true, value: "One" }, { ok: false }, { ok: false }] });
  });
});

describe("unrecognised results keep no data (R10.3-2C.2.1)", () => {
  const secrets = {
    id: "model-item-id-7f3a", sourceDocumentId: "d3200000-0000-4000-8000-00000000d001", policyId: "d3200000-0000-4000-8000-00000000f001",
    jobId: "8d401d69-68cc-4f76-8840-5fbc84ba8494", contentId: "c0000000-0000-4000-8000-000000000003",
    storage_path: "d3200000-0000-4000-8000-0000000000a1/policy/secret.pdf", contentSha256: "e".repeat(64),
    metadata: { nested: { deeper: ["internal-flag-xyz"] } }, html: "<script>alert(1)</script>",
  };
  const readers = [readLessons, readQuizQuestions, readScenarios, readFlashcards, readKeyRules, readLearningObjectives, readSummary, readAnalysis];

  it.each(readers.map((reader) => [reader.name, reader] as const))("%s keeps nothing of a malformed object or list entry", (_name, reader) => {
    for (const malformed of [secrets, [secrets], [{ ...secrets, title: 1, question: 1, situation: 1, front: 1, rule: 1 }], "<b>text</b>", 42, null]) {
      const serialised = JSON.stringify(reader(malformed));
      for (const value of [...Object.values(secrets).filter((v): v is string => typeof v === "string"), "internal-flag-xyz", "<b>text</b>"]) {
        expect(serialised.includes(value) ? value : null).toBeNull();
      }
      expect(serialised).not.toMatch(/"raw"/);
    }
  });

  it("returns exactly the bare unrecognised markers", () => {
    expect(readSummary(secrets)).toEqual({ kind: "unrecognised" });
    expect(readLessons(secrets)).toEqual({ kind: "unrecognised" });
    expect(readLessons([secrets])).toEqual({ kind: "list", items: [{ ok: false }] });
    const list = readLessons([secrets]);
    expect(list.kind === "list" ? Object.keys(list.items[0]) : null).toEqual(["ok"]);
  });
});

describe("object readers", () => {
  it("reads a summary and an analysis", () => {
    expect(readSummary({ shortSummary: "S", keyTakeaways: ["K"], importantWarnings: [] })).toEqual({ kind: "ok", value: { shortSummary: "S", keyTakeaways: ["K"], importantWarnings: [] } });
    expect(readAnalysis({ title: "T", summary: "S", topics: ["a"], learningObjectives: [], keyRules: ["r"] })).toMatchObject({ kind: "ok", value: { title: "T", summary: "S", riskAreas: [] } });
  });

  it("treats a malformed summary or analysis as unrecognised", () => {
    expect(readSummary(["S"]).kind).toBe("unrecognised");
    expect(readSummary({ shortSummary: "S", keyTakeaways: [1] }).kind).toBe("unrecognised");
    expect(readAnalysis({ title: "T" }).kind).toBe("unrecognised");
  });
});
