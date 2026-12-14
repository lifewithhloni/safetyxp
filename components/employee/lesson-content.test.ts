import { describe, expect, it } from "@jest/globals";
import { composeLessonContent } from "@/services/ai/generated-package-rules";
import { lessonParagraphs, readLessonContent } from "./lesson-content";

/**
 * Phase 8 Task 2D.1: the employee lesson page's reading of a stored lesson body. The round trip with
 * composeLessonContent keeps the generator and the page in step: what an approved package stores is what
 * the page shows as the Learning Objective section.
 */

describe("readLessonContent", () => {
  it("reads back the objectives composeLessonContent writes, leaving the rest of the lesson unchanged", () => {
    for (const objectives of [["Explain PPE."], ["Explain PPE.", "Report hazards."]]) {
      const stored = composeLessonContent("Body one.\n\nBody two.", ["Example"], ["Point"], objectives);
      const parts = readLessonContent(stored);
      expect(parts.objective).toEqual({ label: objectives.length === 1 ? "Learning Objective" : "Learning Objectives", items: objectives });
      expect(parts.paragraphs).toEqual(["Body one.", "Body two.", "Workplace examples:\n- Example", "Key takeaways:\n- Point"]);
    }
  });

  it("has no objective for a lesson composed without one, and returns its paragraphs as before", () => {
    const stored = composeLessonContent("Body.", ["Example"], ["Point"]);
    expect(readLessonContent(stored)).toEqual({ objective: null, paragraphs: lessonParagraphs(stored) });
  });

  it("accepts only the exact leading section", () => {
    for (const content of [
      "",
      "Plain lesson.",
      "Body.\n\nLearning Objective:\n- Later, not leading.",
      "Learning Objective:",
      "Learning Objective:\nNot a bullet.",
      "Learning Objective:\n- One\nNot a bullet.",
      "Learning Objective:\n-   \n\nBody.",
      "LEARNING OBJECTIVE:\n- Shouting.",
      "Learning Objective - Explain PPE.\n\nBody.",
    ]) {
      expect(readLessonContent(content)).toEqual({ objective: null, paragraphs: lessonParagraphs(content) });
    }
  });

  it("tolerates Windows line breaks and surrounding whitespace", () => {
    expect(readLessonContent("  Learning Objective:\r\n-  Explain PPE.  \r\n\r\nBody.")).toEqual({
      objective: { label: "Learning Objective", items: ["Explain PPE."] },
      paragraphs: ["Body."],
    });
  });

  it("an objective-only body yields the section and no paragraphs", () => {
    expect(readLessonContent("Learning Objectives:\n- A\n- B")).toEqual({ objective: { label: "Learning Objectives", items: ["A", "B"] }, paragraphs: [] });
  });
});
