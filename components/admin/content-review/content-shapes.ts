/**
 * Phase 10 Stage R10.3-2C.2: reads the `data` of package content (typed `unknown` by the read service)
 * into the shapes the worker stores (ai-schemas.ts), for display only. Pure and client-safe.
 *
 * Rules:
 *   - A field the display uses is either absent, or of exactly the expected type. A present field of
 *     the wrong type (or a missing required field) makes the whole item "unrecognised". It is reported
 *     as such (never silently dropped, never partly shown as valid content).
 *   - R10.3-2C.2.1: an unrecognised result carries no data at all, only the fact that it was not
 *     recognised, so nothing from it (ids, paths, hashes, metadata, markup) can reach the page.
 *   - Fields the page never shows (the model's own `id`, `status`, `order`, xp rewards, source document
 *     ids) are not read.
 *   - Nothing is coerced, repaired or trusted: the result is only ever rendered as React text.
 */

export type SourceReferenceView = Readonly<{
  section: string | null;
  page: number | null;
  excerpt: string | null;
  reference: string | null;
}>;

export type LessonView = Readonly<{
  title: string;
  description: string | null;
  content: string;
  estimatedMinutes: number | null;
  learningObjectives: readonly string[];
  sourceReferences: readonly SourceReferenceView[];
}>;
export type QuizQuestionView = Readonly<{
  question: string;
  options: readonly string[];
  correctAnswer: string;
  explanation: string | null;
  difficulty: string | null;
  sourceReference: SourceReferenceView | null;
}>;
export type ScenarioView = Readonly<{
  title: string | null;
  situation: string;
  options: readonly string[];
  correctResponse: string;
  explanation: string | null;
  learningObjective: string | null;
  sourceReference: SourceReferenceView | null;
}>;
export type FlashcardView = Readonly<{
  front: string;
  back: string;
  category: string | null;
  difficulty: string | null;
  sourceReference: SourceReferenceView | null;
}>;
export type KeyRuleView = Readonly<{ rule: string; category: string | null; sourceReference: SourceReferenceView | null }>;
export type SummaryView = Readonly<{ shortSummary: string; keyTakeaways: readonly string[]; importantWarnings: readonly string[] }>;
export type AnalysisView = Readonly<{
  title: string | null;
  summary: string;
  topics: readonly string[];
  learningObjectives: readonly string[];
  keyRules: readonly string[];
  riskAreas: readonly string[];
  importantWarnings: readonly string[];
  sections: readonly string[];
  ambiguities: readonly string[];
}>;

/** One list entry: a recognised item, or the bare fact that it was not recognised (no data kept). */
export type ItemResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false }>;
/** A list type's data: its items, or "unrecognised" when it is not a list at all (no data kept). */
export type ListResult<T> = Readonly<{ kind: "list"; items: readonly ItemResult<T>[] }> | Readonly<{ kind: "unrecognised" }>;
/** A single-object type's data (no data kept when unrecognised). */
export type ObjectResult<T> = Readonly<{ kind: "ok"; value: T }> | Readonly<{ kind: "unrecognised" }>;

const UNRECOGNISED_ITEM: ItemResult<never> = Object.freeze({ ok: false });
const UNRECOGNISED: Readonly<{ kind: "unrecognised" }> = Object.freeze({ kind: "unrecognised" });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** Reads fields of one record; any malformed field marks the reader bad. */
function fieldReader(record: Record<string, unknown>) {
  let bad = false;
  const present = (key: string) => Object.hasOwn(record, key) && record[key] !== undefined && record[key] !== null;
  return {
    get bad() { return bad; },
    text(key: string): string | null {
      if (!present(key)) return null;
      if (!isText(record[key])) { bad = true; return null; }
      return record[key] as string;
    },
    requiredText(key: string): string {
      if (!isText(record[key])) { bad = true; return ""; }
      return record[key] as string;
    },
    textList(key: string, { required = false } = {}): string[] {
      if (!present(key)) { if (required) bad = true; return []; }
      if (!isTextList(record[key]) || (required && (record[key] as string[]).length === 0)) { bad = true; return []; }
      return record[key] as string[];
    },
    wholeNumber(key: string): number | null {
      if (!present(key)) return null;
      const value = record[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) { bad = true; return null; }
      return value;
    },
    reference(key: string): SourceReferenceView | null {
      if (!present(key)) return null;
      const reference = readSourceReference(record[key]);
      if (!reference) bad = true;
      return reference;
    },
    references(key: string): SourceReferenceView[] {
      if (!present(key)) return [];
      const value = record[key];
      if (!Array.isArray(value)) { bad = true; return []; }
      const references = value.map(readSourceReference);
      if (references.some((reference) => reference === null)) { bad = true; return []; }
      return references as SourceReferenceView[];
    },
  };
}

/** A source reference's displayable fields (never its document id); null when malformed or empty. */
export function readSourceReference(value: unknown): SourceReferenceView | null {
  if (!isRecord(value)) return null;
  const read = fieldReader(value);
  const reference = {
    section: read.text("sourceSection"),
    page: read.wholeNumber("sourcePage"),
    excerpt: read.text("sourceExcerpt"),
    reference: read.text("sourceReference"),
  };
  if (read.bad) return null;
  if (reference.section === null && reference.page === null && reference.excerpt === null && reference.reference === null) return null;
  return reference;
}

function readList<T>(data: unknown, readItem: (record: Record<string, unknown>) => T | null): ListResult<T> {
  if (!Array.isArray(data)) return UNRECOGNISED;
  return {
    kind: "list",
    items: data.map((entry): ItemResult<T> => {
      const value = isRecord(entry) ? readItem(entry) : null;
      return value === null ? UNRECOGNISED_ITEM : { ok: true, value };
    }),
  };
}

function readObject<T>(data: unknown, read: (record: Record<string, unknown>) => T | null): ObjectResult<T> {
  const value = isRecord(data) ? read(data) : null;
  return value === null ? UNRECOGNISED : { kind: "ok", value };
}

export function readLessons(data: unknown): ListResult<LessonView> {
  return readList(data, (record) => {
    const read = fieldReader(record);
    const value = {
      title: read.requiredText("title"),
      description: read.text("description"),
      content: read.requiredText("content"),
      estimatedMinutes: read.wholeNumber("estimatedMinutes"),
      learningObjectives: read.textList("learningObjectives"),
      sourceReferences: read.references("sourceReferences"),
    };
    return read.bad ? null : value;
  });
}

export function readQuizQuestions(data: unknown): ListResult<QuizQuestionView> {
  return readList(data, (record) => {
    const read = fieldReader(record);
    const value = {
      question: read.requiredText("question"),
      options: read.textList("options", { required: true }),
      correctAnswer: read.requiredText("correctAnswer"),
      explanation: read.text("explanation"),
      difficulty: read.text("difficulty"),
      sourceReference: read.reference("sourceReference"),
    };
    return read.bad ? null : value;
  });
}

export function readScenarios(data: unknown): ListResult<ScenarioView> {
  return readList(data, (record) => {
    const read = fieldReader(record);
    const value = {
      title: read.text("title"),
      situation: read.requiredText("situation"),
      options: read.textList("options", { required: true }),
      correctResponse: read.requiredText("correctResponse"),
      explanation: read.text("explanation"),
      learningObjective: read.text("learningObjective"),
      sourceReference: read.reference("sourceReference"),
    };
    return read.bad ? null : value;
  });
}

export function readFlashcards(data: unknown): ListResult<FlashcardView> {
  return readList(data, (record) => {
    const read = fieldReader(record);
    const value = {
      front: read.requiredText("front"),
      back: read.requiredText("back"),
      category: read.text("category"),
      difficulty: read.text("difficulty"),
      sourceReference: read.reference("sourceReference"),
    };
    return read.bad ? null : value;
  });
}

export function readKeyRules(data: unknown): ListResult<KeyRuleView> {
  return readList(data, (record) => {
    const read = fieldReader(record);
    const value = { rule: read.requiredText("rule"), category: read.text("category"), sourceReference: read.reference("sourceReference") };
    return read.bad ? null : value;
  });
}

/** learning_objectives is a list of strings; a non-string entry is shown as unrecognised. */
export function readLearningObjectives(data: unknown): ListResult<string> {
  if (!Array.isArray(data)) return UNRECOGNISED;
  return { kind: "list", items: data.map((entry): ItemResult<string> => (isText(entry) ? { ok: true, value: entry } : UNRECOGNISED_ITEM)) };
}

export function readSummary(data: unknown): ObjectResult<SummaryView> {
  return readObject(data, (record) => {
    const read = fieldReader(record);
    const value = {
      shortSummary: read.requiredText("shortSummary"),
      keyTakeaways: read.textList("keyTakeaways"),
      importantWarnings: read.textList("importantWarnings"),
    };
    return read.bad ? null : value;
  });
}

export function readAnalysis(data: unknown): ObjectResult<AnalysisView> {
  return readObject(data, (record) => {
    const read = fieldReader(record);
    const value = {
      title: read.text("title"),
      summary: read.requiredText("summary"),
      topics: read.textList("topics"),
      learningObjectives: read.textList("learningObjectives"),
      keyRules: read.textList("keyRules"),
      riskAreas: read.textList("riskAreas"),
      importantWarnings: read.textList("importantWarnings"),
      sections: read.textList("sections"),
      ambiguities: read.textList("ambiguities"),
    };
    return read.bad ? null : value;
  });
}
