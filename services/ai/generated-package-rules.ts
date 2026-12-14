/**
 * Phase 8 Task 2: rules a generated training package must meet BEFORE it can be reviewed, so that an
 * approved package can always be copied into a draft campaign.
 *
 * materialize_ai_generation_package (migration 042) refuses a whole package when an item breaks its
 * rules, and after approval the document cannot be generated again (migration 041). The same rules are
 * therefore applied here, before anything is saved, and again before approval. These checks are never
 * looser than migration 042 (supabase/tests/generated-package-rules.test.mjs runs both on the same
 * packages); some are stricter (whitespace of every kind, repeated answer options, text PostgreSQL
 * cannot store).
 *
 * Pure: no imports, no I/O. Messages name the item and the rule, never generated or policy text.
 */

/** Migration 042: an item id may have at most this many characters. */
export const MAX_ITEM_ID_LENGTH = 200;

export const ITEM_ID_PREFIXES = {
  lessons: "lesson",
  quizQuestions: "quiz",
  scenarios: "scenario",
  flashcards: "flashcard",
  keyRules: "rule",
} as const;

/**
 * The id of the item at `index` (from 0) in its list: "lesson-1", "quiz-2", ... Assigned by the server
 * for every item; the model's own ids are never used. Unique within a content type by construction,
 * which is the scope migration 042 requires (the content row's UUID identifies the package).
 */
export function serverItemId(type: keyof typeof ITEM_ID_PREFIXES, index: number): string {
  return `${ITEM_ID_PREFIXES[type]}-${index + 1}`;
}

// ---------------------------------------------------------------------------------------------
// Employee-facing text
// ---------------------------------------------------------------------------------------------

const bulletList = (items: readonly string[]) => items.map((item) => `- ${item.trim()}`).join("\n");

/**
 * The lesson body employees read: its learning objectives (Task 2D.1), the generated text, then its
 * workplace examples and key takeaways. Campaigns copy only `content`, so the sections are part of it.
 * Plain text; blank lines separate the paragraphs the lesson page renders. An empty list adds no section.
 */
export function composeLessonContent(
  content: string,
  workplaceExamples: readonly string[],
  keyTakeaways: readonly string[],
  learningObjectives: readonly string[] = [],
): string {
  // An empty body stays empty, so it fails validation instead of being hidden by the added sections.
  if (!content.trim()) return content;
  return [
    ...(learningObjectives.length > 0 ? [`${learningObjectives.length === 1 ? "Learning Objective" : "Learning Objectives"}:\n${bulletList(learningObjectives)}`] : []),
    content.trim(),
    ...(workplaceExamples.length > 0 ? [`Workplace examples:\n${bulletList(workplaceExamples)}`] : []),
    ...(keyTakeaways.length > 0 ? [`Key takeaways:\n${bulletList(keyTakeaways)}`] : []),
  ].join("\n\n");
}

export type ScenarioConsequence = { option: string; consequence: string };

/** The scenario feedback employees read after answering: the explanation, then what each choice could lead to. */
export function composeScenarioExplanation(explanation: string, consequences: readonly ScenarioConsequence[]): string {
  if (!explanation.trim() || consequences.length === 0) return explanation;
  return `${explanation.trim()}\n\nPossible consequences:\n${bulletList(consequences.map((item) => `${item.option.trim()}: ${item.consequence.trim()}`))}`;
}

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

type Item = Record<string, unknown>;

const isItem = (value: unknown): value is Item => typeof value === "object" && value !== null && !Array.isArray(value);

/** Non-blank text that PostgreSQL can store (no NUL character and no unpaired surrogate). */
function isUsableText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\u0000") && !/\p{Surrogate}/u.test(value);
}

const isWholeNumber = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const normalized = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

function isUsableReference(value: unknown): boolean {
  return isItem(value) && ["sourceDocumentId", "sourceSection", "sourceExcerpt", "sourceReference"].every((key) => isUsableText(value[key]));
}

function missingText(item: Item, keys: readonly string[], label: string): string[] {
  return keys.filter((key) => !isUsableText(item[key])).map((key) => `${label} has no usable ${key}.`);
}

function optionIssues(options: unknown, answer: unknown, label: string): string[] {
  if (!Array.isArray(options) || options.length < 2 || !options.every(isUsableText)) return [`${label} needs at least two usable answer options.`];
  const issues: string[] = [];
  if (new Set(options.map(normalized)).size !== options.length) issues.push(`${label} repeats an answer option.`);
  if (!isUsableText(answer) || !options.includes(answer)) issues.push(`${label} has a correct answer that is not one of its options.`);
  return issues;
}

/** Checks one list: its items, then the ids (present, short enough, unique). */
function listIssues(value: unknown, name: string, check: (item: Item, label: string) => string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) return [`The package has no ${name} items.`];
  const issues: string[] = [];
  const ids = new Set<string>();
  value.forEach((item: unknown, index) => {
    const label = `${name} ${index + 1}`;
    if (!isItem(item)) {
      issues.push(`${label} is malformed.`);
      return;
    }
    if (!isUsableText(item.id)) issues.push(`${label} has no usable id.`);
    else if (item.id.length > MAX_ITEM_ID_LENGTH) issues.push(`${label} has an id longer than ${MAX_ITEM_ID_LENGTH} characters.`);
    else if (ids.has(item.id)) issues.push(`${label} repeats an id.`);
    else ids.add(item.id);
    issues.push(...check(item, label));
  });
  return issues;
}

const DIFFICULTIES: readonly unknown[] = ["Easy", "Medium", "Hard"];

/** The four content types that are copied into a campaign, as stored in generated_content. */
export type CopyableContent = { lessons: unknown; quizQuestions: unknown; scenarios: unknown; flashcards: unknown };

/**
 * Why this content could not be copied into a campaign; empty when it can. Deliberately does not
 * require the newer lesson and scenario details, so it can also judge packages made before them.
 */
export function findCampaignCopyIssues(content: CopyableContent): string[] {
  return [
    ...listIssues(content.lessons, "Lesson", (item, label) => [
      ...missingText(item, ["title", "description", "content"], label),
      ...(isWholeNumber(item.estimatedMinutes, 5, 15) ? [] : [`${label} must take 5 to 15 minutes.`]),
      ...(isWholeNumber(item.order, 1, 2_147_483_647) ? [] : [`${label} has an invalid order.`]),
      ...(Array.isArray(item.sourceReferences) && item.sourceReferences.length > 0 && item.sourceReferences.every(isUsableReference)
        ? [] : [`${label} has no usable source reference.`]),
    ]),
    ...listIssues(content.quizQuestions, "Quiz question", (item, label) => [
      ...missingText(item, ["question", "explanation"], label),
      ...(DIFFICULTIES.includes(item.difficulty) ? [] : [`${label} has an invalid difficulty.`]),
      ...(isWholeNumber(item.xpReward, 1, 100) ? [] : [`${label} has an invalid XP reward.`]),
      ...(isUsableReference(item.sourceReference) ? [] : [`${label} has no usable source reference.`]),
      ...optionIssues(item.options, item.correctAnswer, label),
    ]),
    ...listIssues(content.scenarios, "Scenario", (item, label) => [
      ...missingText(item, ["title", "situation", "explanation", "learningObjective"], label),
      ...(isWholeNumber(item.xpReward, 1, 200) ? [] : [`${label} has an invalid XP reward.`]),
      ...(isUsableReference(item.sourceReference) ? [] : [`${label} has no usable source reference.`]),
      ...optionIssues(item.options, item.correctResponse, label),
    ]),
    ...listIssues(content.flashcards, "Flashcard", (item, label) => [
      ...missingText(item, ["front", "back", "category"], label),
      ...(DIFFICULTIES.includes(item.difficulty) ? [] : [`${label} has an invalid difficulty.`]),
      ...(isUsableReference(item.sourceReference) ? [] : [`${label} has no usable source reference.`]),
    ]),
  ];
}

/** A newly generated package: everything above, plus the training details every new package must have. */
export function findGeneratedPackageIssues(
  payload: CopyableContent & { learningObjectives: unknown; keyRules: unknown },
): string[] {
  const usableList = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(isUsableText);
  const items = (value: unknown): Item[] => (Array.isArray(value) ? value.filter(isItem) : []);

  const issues = findCampaignCopyIssues(payload);
  issues.push(...listIssues(payload.keyRules, "Key rule", (item, label) => missingText(item, ["rule", "category"], label)));
  if (!usableList(payload.learningObjectives)) issues.push("The package has no usable learning objectives.");

  items(payload.lessons).forEach((lesson, index) => {
    if (!usableList(lesson.learningObjectives)) issues.push(`Lesson ${index + 1} has no usable learning objectives.`);
    if (!usableList(lesson.workplaceExamples)) issues.push(`Lesson ${index + 1} has no usable workplace examples.`);
    if (!usableList(lesson.keyTakeaways)) issues.push(`Lesson ${index + 1} has no usable key takeaways.`);
  });

  items(payload.scenarios).forEach((scenario, index) => {
    const label = `Scenario ${index + 1}`;
    const consequences = scenario.consequences;
    if (!Array.isArray(consequences) || !consequences.every((entry) => isItem(entry) && isUsableText(entry.option) && isUsableText(entry.consequence))) {
      issues.push(`${label} has no usable consequences.`);
      return;
    }
    const options: unknown[] = Array.isArray(scenario.options) ? scenario.options : [];
    const covered = new Set(consequences.map((entry) => (entry as ScenarioConsequence).option));
    if (consequences.length !== options.length || covered.size !== options.length || !options.every((option) => covered.has(option as string))) {
      issues.push(`${label} must give exactly one consequence for each option.`);
    }
  });

  return issues;
}
