import { describe, expect, it } from "@jest/globals";
import {
  composeLessonContent,
  composeScenarioExplanation,
  findCampaignCopyIssues,
  findGeneratedPackageIssues,
  MAX_ITEM_ID_LENGTH,
  serverItemId,
} from "./generated-package-rules";

// Phase 8 Task 2: the rules a package must meet before review. The same rules are compared with the real
// migration 042 in supabase/tests/generated-package-rules.test.mjs.

const reference = { sourceDocumentId: "doc", sourceSection: "1", sourceExcerpt: "Workers must wear protective equipment.", sourceReference: "Policy - 1" };
const lesson = (n: number) => ({
  id: `lesson-${n}`, title: "Title", description: "Description", content: "Body", estimatedMinutes: 8, order: n, learningObjectives: ["Objective"],
  workplaceExamples: ["Example"], keyTakeaways: ["Takeaway"], sourceReferences: [reference],
});
const quiz = (n: number) => ({ id: `quiz-${n}`, question: "Question?", options: ["A", "B"], correctAnswer: "B", explanation: "Because", difficulty: "Easy", xpReward: 10, sourceReference: reference });
const scenario = (n: number) => ({
  id: `scenario-${n}`, title: "Title", situation: "Situation", options: ["Stop", "Go on"], correctResponse: "Stop", explanation: "Because",
  learningObjective: "Objective", xpReward: 20, sourceReference: reference,
  consequences: [{ option: "Stop", consequence: "Safe" }, { option: "Go on", consequence: "Unsafe" }],
});
const flashcard = (n: number) => ({ id: `flashcard-${n}`, front: "Front", back: "Back", category: "Category", difficulty: "Hard", sourceReference: reference });

const validPackage = () => ({
  learningObjectives: ["Objective"],
  lessons: [lesson(1), lesson(2)] as Record<string, unknown>[],
  quizQuestions: [quiz(1), quiz(2)] as Record<string, unknown>[],
  scenarios: [scenario(1), scenario(2)] as Record<string, unknown>[],
  flashcards: [flashcard(1), flashcard(2)] as Record<string, unknown>[],
  keyRules: [{ id: "rule-1", rule: "Rule", category: "Category" }] as Record<string, unknown>[],
});
type Lists = "lessons" | "quizQuestions" | "scenarios" | "flashcards" | "keyRules";
const issuesWith = (list: Lists, patch: Record<string, unknown>, index = 1) => {
  const content = validPackage();
  content[list][index] = { ...content[list][index], ...patch };
  return findGeneratedPackageIssues(content);
};

describe("server-generated item ids", () => {
  it("are assigned by position, unique within a type and well under the limit", () => {
    const ids = Array.from({ length: 15 }, (_, index) => serverItemId("flashcards", index));
    expect(ids[0]).toBe("flashcard-1");
    expect(ids[14]).toBe("flashcard-15");
    expect(new Set(ids).size).toBe(15);
    expect(Math.max(...ids.map((id) => id.length))).toBeLessThan(MAX_ITEM_ID_LENGTH);
    expect([serverItemId("lessons", 0), serverItemId("quizQuestions", 0), serverItemId("scenarios", 0), serverItemId("keyRules", 0)])
      .toEqual(["lesson-1", "quiz-1", "scenario-1", "rule-1"]);
  });
});

describe("employee-facing text", () => {
  it("puts workplace examples and key takeaways below the lesson body, in paragraphs the lesson page splits", () => {
    const text = composeLessonContent("Body one.\n\nBody two.", ["Example A", "Example B"], ["Point A"]);
    expect(text).toBe("Body one.\n\nBody two.\n\nWorkplace examples:\n- Example A\n- Example B\n\nKey takeaways:\n- Point A");
    expect(text.split(/\n[ \t]*\n+/)).toHaveLength(4);
  });

  it("puts the learning objectives in a labelled section above the unchanged lesson body", () => {
    expect(composeLessonContent("Body one.\n\nBody two.", ["Example"], ["Point"], ["Explain PPE"]))
      .toBe("Learning Objective:\n- Explain PPE\n\nBody one.\n\nBody two.\n\nWorkplace examples:\n- Example\n\nKey takeaways:\n- Point");
    expect(composeLessonContent("Body.", [], [], ["One", "Two"])).toBe("Learning Objectives:\n- One\n- Two\n\nBody.");
    expect(composeLessonContent("Body.", [], [], [])).toBe("Body.");
    expect(composeLessonContent(" ", [], [], ["One"]).trim()).toBe("");
  });

  it("puts the consequence of each choice below the scenario explanation", () => {
    expect(composeScenarioExplanation("Because.", [{ option: "Stop", consequence: "Safe." }, { option: "Go on", consequence: "Unsafe." }]))
      .toBe("Because.\n\nPossible consequences:\n- Stop: Safe.\n- Go on: Unsafe.");
  });

  it("never hides an empty body or explanation", () => {
    expect(composeLessonContent("  ", ["Example"], ["Point"]).trim()).toBe("");
    expect(composeScenarioExplanation("", [{ option: "Stop", consequence: "Safe." }])).toBe("");
  });
});

describe("package rules", () => {
  it("accepts a complete package", () => {
    expect(findGeneratedPackageIssues(validPackage())).toEqual([]);
  });

  it.each(["lessons", "quizQuestions", "scenarios", "flashcards", "keyRules"] as const)("refuses duplicate, blank and overlong ids in %s", (list) => {
    const content = validPackage();
    if (list === "keyRules") content.keyRules.push({ ...content.keyRules[0] });
    else content[list][1] = { ...content[list][1], id: content[list][0].id };
    expect(findGeneratedPackageIssues(content)).toEqual([expect.stringMatching(/ 2 repeats an id\.$/)]);
    expect(issuesWith(list, { id: "x".repeat(201) }, 0)).toEqual([expect.stringMatching(/ 1 has an id longer than 200 characters\.$/)]);
    expect(issuesWith(list, { id: "x".repeat(200) }, 0)).toEqual([]);
    expect(issuesWith(list, { id: "  " }, 0)).toEqual([expect.stringMatching(/ 1 has no usable id\.$/)]);
  });

  it("allows the same id in different content types (the id is scoped to its type)", () => {
    const content = validPackage();
    content.quizQuestions[0].id = "lesson-1";
    expect(findGeneratedPackageIssues(content)).toEqual([]);
  });

  it.each<[Lists, string]>([
    ["lessons", "title"], ["lessons", "description"], ["lessons", "content"],
    ["quizQuestions", "question"], ["quizQuestions", "explanation"],
    ["scenarios", "title"], ["scenarios", "situation"], ["scenarios", "explanation"], ["scenarios", "learningObjective"],
    ["flashcards", "front"], ["flashcards", "back"], ["flashcards", "category"],
    ["keyRules", "rule"], ["keyRules", "category"],
  ])("refuses empty and whitespace-only text in %s.%s", (list, field) => {
    const index = list === "keyRules" ? 0 : 1;
    for (const value of ["", "   ", " \n\t ", " ", undefined, 5]) {
      expect(issuesWith(list, { [field]: value }, index)).toEqual([expect.stringMatching(new RegExp(`has no usable ${field}\\.$`))]);
    }
  });

  it("refuses text PostgreSQL cannot store", () => {
    expect(issuesWith("lessons", { content: "Body \u0000" })).toEqual(["Lesson 2 has no usable content."]);
    expect(issuesWith("lessons", { content: "Body \ud800" })).toEqual(["Lesson 2 has no usable content."]);
    expect(issuesWith("lessons", { content: "Body \u{1F6E1}" })).toEqual([]);
  });

  it.each<[Lists, string, string]>([["quizQuestions", "correctAnswer", "Quiz question 2"], ["scenarios", "correctResponse", "Scenario 2"]])("checks the answer options of %s", (list, answer, label) => {
    const own = (options: unknown[], correct: unknown) => issuesWith(list, {
      options, [answer]: correct, ...(list === "scenarios" ? { consequences: options.map((option) => ({ option, consequence: "C" })) } : {}),
    });
    expect(own(["A", "B", "C"], "C")).toEqual([]);
    expect(own(["A", "A"], "A")).toContain(`${label} repeats an answer option.`);
    expect(own(["Report it", " report  IT "], "Report it")).toContain(`${label} repeats an answer option.`);
    expect(own(["A", " "], "A")).toContain(`${label} needs at least two usable answer options.`);
    expect(own(["A"], "A")).toContain(`${label} needs at least two usable answer options.`);
    expect(own(["A", "B"], "a")).toEqual([`${label} has a correct answer that is not one of its options.`]);
  });

  it("checks numbers, difficulty and source references", () => {
    for (const estimatedMinutes of [4, 16, 5.5, "8"]) expect(issuesWith("lessons", { estimatedMinutes })).toHaveLength(1);
    for (const order of [0, -1, 1.5]) expect(issuesWith("lessons", { order })).toHaveLength(1);
    for (const xpReward of [0, 101]) expect(issuesWith("quizQuestions", { xpReward })).toHaveLength(1);
    for (const xpReward of [0, 201]) expect(issuesWith("scenarios", { xpReward })).toHaveLength(1);
    expect(issuesWith("flashcards", { difficulty: "Trivial" })).toHaveLength(1);
    expect(issuesWith("lessons", { sourceReferences: [] })).toHaveLength(1);
    expect(issuesWith("flashcards", { sourceReference: { ...reference, sourceSection: " " } })).toHaveLength(1);
  });

  it("requires objectives, workplace examples, takeaways and one consequence per option in a new package", () => {
    expect(findGeneratedPackageIssues({ ...validPackage(), learningObjectives: [" "] })).toEqual(["The package has no usable learning objectives."]);
    expect(issuesWith("lessons", { workplaceExamples: [] })).toEqual(["Lesson 2 has no usable workplace examples."]);
    expect(issuesWith("lessons", { keyTakeaways: ["Point", " "] })).toEqual(["Lesson 2 has no usable key takeaways."]);
    expect(issuesWith("lessons", { learningObjectives: [] })).toEqual(["Lesson 2 has no usable learning objectives."]);
    expect(issuesWith("scenarios", { consequences: undefined })).toEqual(["Scenario 2 has no usable consequences."]);
    const oneEach = ["Scenario 2 must give exactly one consequence for each option."];
    expect(issuesWith("scenarios", { consequences: [{ option: "Stop", consequence: "Safe" }] })).toEqual(oneEach);
    expect(issuesWith("scenarios", { consequences: [{ option: "Stop", consequence: "Safe" }, { option: "Stop", consequence: "Again" }] })).toEqual(oneEach);
    expect(issuesWith("scenarios", { consequences: [{ option: "Stop", consequence: "Safe" }, { option: "Other", consequence: "?" }] })).toEqual(oneEach);
  });

  it("does not require the new details of a package stored before them", () => {
    const { lessons, quizQuestions, scenarios, flashcards } = validPackage();
    const older = {
      lessons: lessons.map((item) => ({ ...item, workplaceExamples: undefined, keyTakeaways: undefined })),
      scenarios: scenarios.map((item) => ({ ...item, consequences: undefined })),
      quizQuestions, flashcards,
    };
    expect(findCampaignCopyIssues(older)).toEqual([]);
  });

  it("fails closed on malformed lists and never echoes content", () => {
    expect(findCampaignCopyIssues({ lessons: null, quizQuestions: "x", scenarios: [], flashcards: [null] })).toHaveLength(4);
    expect(issuesWith("quizQuestions", { correctAnswer: "SECRET-TEXT" }).join()).not.toContain("SECRET-TEXT");
  });
});
