/**
 * Phase 8 Task 2D.1: the parts of a stored lesson body the employee lesson page shows.
 *
 * Campaign lessons keep one plain-text `content` column (migration 042 copies only that). An approved
 * AI lesson's content starts with its learning objectives, written by composeLessonContent
 * (services/ai/generated-package-rules.ts) as one paragraph:
 *
 *   Learning Objective:            (or "Learning Objectives:" for more than one)
 *   - <objective>
 *
 * Only that exact leading paragraph becomes the objective section. Anything else, including every lesson
 * written before Task 2D.1 and manual lessons, is returned unchanged as paragraphs. The text is never
 * parsed as HTML or markup: the page renders every string as React text.
 */

export type LessonObjective = { label: "Learning Objective" | "Learning Objectives"; items: string[] };
export type LessonContentParts = { objective: LessonObjective | null; paragraphs: string[] };

/** Plain-text paragraphs, split on blank lines. */
export function lessonParagraphs(content: string): string[] {
  return content
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
}

function objectiveOf(paragraph: string): LessonObjective | null {
  const [heading, ...lines] = paragraph.split("\n").map((line) => line.trim());
  const label = heading === "Learning Objective:" ? "Learning Objective" : heading === "Learning Objectives:" ? "Learning Objectives" : null;
  if (!label || lines.length === 0 || !lines.every((line) => line.startsWith("- "))) return null;
  const items = lines.map((line) => line.slice(2).trim());
  return items.every((item) => item.length > 0) ? { label, items } : null;
}

export function readLessonContent(content: string): LessonContentParts {
  const paragraphs = lessonParagraphs(content);
  const objective = paragraphs.length > 0 ? objectiveOf(paragraphs[0]) : null;
  return objective ? { objective, paragraphs: paragraphs.slice(1) } : { objective: null, paragraphs };
}
