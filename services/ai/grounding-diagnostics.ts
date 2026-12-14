import {
  GROUNDING_ISSUE_CATEGORIES,
  GROUNDING_ITEM_SECTIONS,
  GROUNDING_LOCATION_FIELDS,
  GROUNDING_LOCATION_SECTIONS,
  GROUNDING_SECTION_FIELDS,
  type GroundingIssueCategory,
  type GroundingItemSection,
  type GroundingLocationField,
  type GroundingLocationSection,
} from "@/services/ai/ai-schemas";
import { findSourceExcerptFailures, type SourceExcerptFailureReason } from "@/services/ai/content-validation.service";

/**
 * PROMPT_VERSION 1.6 diagnostics: what kinds of issue the grounding model reported, as counts per
 * allowlisted category and severity. Built only from the issues' `severity` and `category` codes: the
 * issue message (model-written text that may quote the policy or the generated content) is never
 * read, so it can never be stored. A missing or unknown category is counted as uncategorized and its
 * value is never copied. Self-contained and pure: no database, network, logging or environment access.
 *
 * This is diagnostics only. The grounding gate (grounding-decision.ts) is unchanged and never reads it.
 */

export const GROUNDING_ISSUE_DIAGNOSTICS_VERSION = 1;
/** Each stored count is capped here; a real result has far fewer issues. */
export const MAX_GROUNDING_ISSUE_COUNT = 1000;
/** The serialised diagnostics can never exceed this (the worst case is about 300 characters). */
export const MAX_GROUNDING_ISSUE_DIAGNOSTICS_JSON_LENGTH = 512;

const SEVERITIES = ["error", "warning"] as const;
type Severity = (typeof SEVERITIES)[number];

export type GroundingCategoryCounts = Readonly<Partial<Record<GroundingIssueCategory, number>>>;

export type GroundingIssueDiagnostics = Readonly<{
  version: typeof GROUNDING_ISSUE_DIAGNOSTICS_VERSION;
  /** Error-severity issues per category; categories with no issues are left out. */
  error: GroundingCategoryCounts;
  /** Warning-severity issues per category; categories with no issues are left out. */
  warning: GroundingCategoryCounts;
  /** Issues whose category was missing or not on the allowlist, per severity. */
  uncategorized: Readonly<Record<Severity, number>>;
}>;

const CATEGORY_SET: ReadonlySet<string> = new Set(GROUNDING_ISSUE_CATEGORIES);

const isCategory = (value: unknown): value is GroundingIssueCategory => typeof value === "string" && CATEGORY_SET.has(value);
const isSeverity = (value: unknown): value is Severity => value === "error" || value === "warning";
const capped = (count: number) => Math.min(count, MAX_GROUNDING_ISSUE_COUNT);

/** Categories in their fixed allowlist order, with only non-zero counts. */
function orderedCounts(counts: Map<GroundingIssueCategory, number>): GroundingCategoryCounts {
  const out: Partial<Record<GroundingIssueCategory, number>> = {};
  for (const category of GROUNDING_ISSUE_CATEGORIES) {
    const count = counts.get(category) ?? 0;
    if (count > 0) out[category] = capped(count);
  }
  return Object.freeze(out);
}

/**
 * Counts grounding issues by severity and category. Reads `issues` defensively: anything that is not
 * an array gives empty counts, and an issue without a valid severity is skipped (the gate already
 * fails such a result closed as INVALID_GROUNDING_RESULT).
 */
export function groundingIssueDiagnostics(issues: unknown): GroundingIssueDiagnostics {
  const counts: Record<Severity, Map<GroundingIssueCategory, number>> = { error: new Map(), warning: new Map() };
  const uncategorized: Record<Severity, number> = { error: 0, warning: 0 };
  if (Array.isArray(issues)) {
    for (const issue of issues as unknown[]) {
      const fields = (issue ?? {}) as { severity?: unknown; category?: unknown };
      if (!isSeverity(fields.severity)) continue;
      if (isCategory(fields.category)) {
        counts[fields.severity].set(fields.category, (counts[fields.severity].get(fields.category) ?? 0) + 1);
      } else {
        uncategorized[fields.severity] += 1;
      }
    }
  }
  return Object.freeze({
    version: GROUNDING_ISSUE_DIAGNOSTICS_VERSION,
    error: orderedCounts(counts.error),
    warning: orderedCounts(counts.warning),
    uncategorized: Object.freeze({ error: capped(uncategorized.error), warning: capped(uncategorized.warning) }),
  });
}

const isStoredCount = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= MAX_GROUNDING_ISSUE_COUNT;

/**
 * The final check before storage: rebuilds the diagnostics from the allowlists, so only the version,
 * allowlisted category keys and bounded integer counts can be written. Anything else (an unknown key,
 * category, severity or count, or any text) is dropped; a malformed value gives null (nothing stored).
 */
export function sanitizeGroundingIssueDiagnostics(value: unknown): GroundingIssueDiagnostics | null {
  if (value === null || typeof value !== "object") return null;
  const input = value as { version?: unknown; error?: unknown; warning?: unknown; uncategorized?: unknown };
  if (input.version !== GROUNDING_ISSUE_DIAGNOSTICS_VERSION) return null;

  const rebuilt: Partial<Record<Severity, GroundingCategoryCounts>> = {};
  for (const severity of SEVERITIES) {
    const source = input[severity];
    if (source === null || typeof source !== "object" || Array.isArray(source)) return null;
    const out: Partial<Record<GroundingIssueCategory, number>> = {};
    for (const category of GROUNDING_ISSUE_CATEGORIES) {
      if (!Object.hasOwn(source, category)) continue;
      const count = (source as Record<string, unknown>)[category];
      if (!isStoredCount(count, 1)) return null;
      out[category] = count;
    }
    rebuilt[severity] = Object.freeze(out);
  }

  const uncategorized = input.uncategorized as { error?: unknown; warning?: unknown } | null | undefined;
  if (uncategorized === null || typeof uncategorized !== "object") return null;
  if (!isStoredCount(uncategorized.error, 0) || !isStoredCount(uncategorized.warning, 0)) return null;

  const result: GroundingIssueDiagnostics = Object.freeze({
    version: GROUNDING_ISSUE_DIAGNOSTICS_VERSION,
    error: rebuilt.error!,
    warning: rebuilt.warning!,
    uncategorized: Object.freeze({ error: uncategorized.error, warning: uncategorized.warning }),
  });
  return JSON.stringify(result).length <= MAX_GROUNDING_ISSUE_DIAGNOSTICS_JSON_LENGTH ? result : null;
}

// ---------------------------------------------------------------------------------------------
// PROMPT_VERSION 1.7: grounding issue locations
// ---------------------------------------------------------------------------------------------

/*
 * Where the grounding model located each issue, resolved against the server's own package. Recorded in
 * the audit event (metadata.groundingIssueLocations) so a rejection can be traced to a section, an item
 * index and a field. Built from codes only:
 * - severity, category, section and field are copied only when they are on their allowlists;
 * - the model's itemId is compared with the server-assigned ids ("lesson-1", ...; serverItemId) and only
 *   the server's own position (`index`) is kept, never the model's string;
 * - the located item's own source excerpt is re-checked with the existing excerpt rule
 *   (findSourceExcerptFailures) and only its outcome code is kept;
 * - the grounding call's own references are counted (total, verbatim in the source text, carrying the
 *   trusted document id).
 * Issue messages, excerpts, generated content and policy text are never read into the result.
 *
 * Diagnostics only: the grounding gate (grounding-decision.ts) neither reads nor depends on this.
 */

export const GROUNDING_ISSUE_LOCATIONS_VERSION = 1;
/** At most this many issue entries are kept, errors first. */
export const MAX_GROUNDING_ISSUE_LOCATION_ENTRIES = 10;
/** Item indices are capped here (a package list has far fewer items). */
export const MAX_GROUNDING_LOCATION_INDEX = 1000;
/** The serialised diagnostic never exceeds this; entries are left out (and `truncated` set) to stay under it. */
export const MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH = 1500;

export const GROUNDING_LOCATION_RESOLUTIONS = ["matched", "unknown_item", "section_only", "missing"] as const;
export type GroundingLocationResolution = (typeof GROUNDING_LOCATION_RESOLUTIONS)[number];

export const GROUNDING_ITEM_EXCERPT_STATUSES = ["verified", "excerpt_empty", "excerpt_omission_marker", "excerpt_too_short", "excerpt_not_found"] as const;
export type GroundingItemExcerptStatus = (typeof GROUNDING_ITEM_EXCERPT_STATUSES)[number];

export type GroundingIssueLocationEntry = Readonly<{
  severity: Severity;
  /** Null when the issue's category is missing or not on the allowlist. */
  category: GroundingIssueCategory | null;
  /** Null when the issue has no valid location (resolution "missing"). */
  section: GroundingLocationSection | null;
  /** The server's position of the matched item (from 0); null unless resolution is "matched". */
  index: number | null;
  /** Null when the model gave none, or the location is missing; "other" when the field does not belong to the section. */
  field: GroundingLocationField | null;
  resolution: GroundingLocationResolution;
  /** The matched item's own excerpt, re-checked; null unless matched (or when the source text was unavailable). */
  itemExcerpt: GroundingItemExcerptStatus | null;
}>;

export type GroundingIssueLocationDiagnostics = Readonly<{
  version: typeof GROUNDING_ISSUE_LOCATIONS_VERSION;
  /** Issues with a valid severity (capped at MAX_GROUNDING_ISSUE_COUNT). */
  issueCount: number;
  /** True when some issues are not in `entries` (more than the entry limit, or the size bound). */
  truncated: boolean;
  entries: readonly GroundingIssueLocationEntry[];
  groundingReferences: Readonly<{
    count: number;
    /** References whose excerpt passes the excerpt rule; null when the source text was unavailable. */
    verbatimCount: number | null;
    /** References whose sourceDocumentId is the trusted (pinned) document id. */
    trustedIdCount: number;
  }>;
}>;

/** The package as the worker built it. Read defensively: nothing here trusts its shape. */
export type GroundingLocationPackage = Readonly<{
  lessons?: readonly unknown[];
  quizQuestions?: readonly unknown[];
  scenarios?: readonly unknown[];
  flashcards?: readonly unknown[];
  keyRules?: readonly unknown[];
}>;

export type GroundingIssueLocationInput = Readonly<{
  issues: unknown;
  sourceReferences: unknown;
  payload: GroundingLocationPackage;
  sourceText: string;
  trustedDocumentId: string;
}>;

const SECTION_SET: ReadonlySet<string> = new Set(GROUNDING_LOCATION_SECTIONS);
const ITEM_SECTION_SET: ReadonlySet<string> = new Set(GROUNDING_ITEM_SECTIONS);
const FIELD_SET: ReadonlySet<string> = new Set(GROUNDING_LOCATION_FIELDS);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isSection = (value: unknown): value is GroundingLocationSection => typeof value === "string" && SECTION_SET.has(value);
const isItemSection = (value: unknown): value is GroundingItemSection => typeof value === "string" && ITEM_SECTION_SET.has(value);
const isField = (value: unknown): value is GroundingLocationField => typeof value === "string" && FIELD_SET.has(value);

/** The field as stored: allowlisted and belonging to its section, otherwise "other"; null stays null. */
function storedField(section: GroundingLocationSection, field: unknown): GroundingLocationField | null {
  if (field === null) return null;
  if (!isField(field)) return "other";
  return field === "other" || (GROUNDING_SECTION_FIELDS[section] as readonly string[]).includes(field) ? field : "other";
}

/** The excerpt the worker verifies for an item: a lesson's first reference, every other item's own reference. */
function itemExcerpt(section: GroundingItemSection, item: unknown): string | undefined {
  if (!isRecord(item)) return undefined;
  const reference = section === "lessons"
    ? (Array.isArray(item.sourceReferences) ? item.sourceReferences[0] : undefined)
    : item.sourceReference;
  const excerpt = isRecord(reference) ? reference.sourceExcerpt : undefined;
  return typeof excerpt === "string" ? excerpt : undefined;
}

function excerptStatus(excerpt: string | undefined, sourceText: string): GroundingItemExcerptStatus | null {
  const result = findSourceExcerptFailures([{ excerpt }], sourceText);
  if (result.sourceUnavailable) return null;
  const failure: SourceExcerptFailureReason | undefined = result.failures[0]?.reason;
  return failure ?? "verified";
}

function locateIssue(issue: Record<string, unknown>, severity: Severity, input: GroundingIssueLocationInput): GroundingIssueLocationEntry {
  const category = isCategory(issue.category) ? issue.category : null;
  const location = issue.location;
  if (!isRecord(location) || !isSection(location.section) || !(location.itemId === null || typeof location.itemId === "string")) {
    return { severity, category, section: null, index: null, field: null, resolution: "missing", itemExcerpt: null };
  }
  const section = location.section;
  const field = storedField(section, location.field);
  const unresolved = (resolution: GroundingLocationResolution): GroundingIssueLocationEntry =>
    ({ severity, category, section, index: null, field, resolution, itemExcerpt: null });

  if (!isItemSection(section)) {
    // These sections have no item ids: any id given for them names no item.
    return unresolved(location.itemId === null ? "section_only" : "unknown_item");
  }
  if (location.itemId === null) return unresolved("section_only");

  const items = input.payload[section];
  const index = Array.isArray(items) ? items.findIndex((item) => isRecord(item) && typeof item.id === "string" && item.id === location.itemId) : -1;
  if (index < 0 || index > MAX_GROUNDING_LOCATION_INDEX) return unresolved("unknown_item");
  return { severity, category, section, index, field, resolution: "matched", itemExcerpt: excerptStatus(itemExcerpt(section, items![index]), input.sourceText) };
}

function referenceCounts(input: GroundingIssueLocationInput): GroundingIssueLocationDiagnostics["groundingReferences"] {
  const references = Array.isArray(input.sourceReferences) ? (input.sourceReferences as unknown[]) : [];
  const excerpts = references.map((reference) => {
    const excerpt = isRecord(reference) ? reference.sourceExcerpt : undefined;
    return { excerpt: typeof excerpt === "string" ? excerpt : undefined };
  });
  const check = findSourceExcerptFailures(excerpts, input.sourceText);
  const trusted = references.filter((reference) => isRecord(reference) && reference.sourceDocumentId === input.trustedDocumentId).length;
  return {
    count: capped(references.length),
    verbatimCount: check.sourceUnavailable ? null : capped(references.length - check.failures.length),
    trustedIdCount: capped(trusted),
  };
}

/**
 * Locates the grounding issues in the server's package. Errors come first, then warnings, each in the
 * order the model reported them. Issues without a valid severity are skipped (the gate already fails
 * such a result closed). Pure and defensive; the worker still guards the call so a failure here can
 * never change a grounding decision.
 */
export function groundingIssueLocations(input: GroundingIssueLocationInput): GroundingIssueLocationDiagnostics {
  const issues = Array.isArray(input.issues) ? (input.issues as unknown[]) : [];
  const valid = issues.filter((issue): issue is Record<string, unknown> => isRecord(issue) && isSeverity(issue.severity));
  const ordered = [...valid.filter((issue) => issue.severity === "error"), ...valid.filter((issue) => issue.severity === "warning")];

  const groundingReferences = referenceCounts(input);
  const entries: GroundingIssueLocationEntry[] = [];
  const result = (truncated: boolean): GroundingIssueLocationDiagnostics => ({
    version: GROUNDING_ISSUE_LOCATIONS_VERSION,
    issueCount: capped(valid.length),
    truncated,
    entries: [...entries],
    groundingReferences,
  });

  for (const issue of ordered.slice(0, MAX_GROUNDING_ISSUE_LOCATION_ENTRIES)) {
    entries.push(locateIssue(issue, issue.severity as Severity, input));
    // The size bound is checked with truncated: true, the larger of the two serialisations.
    if (JSON.stringify(result(true)).length > MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH) {
      entries.pop();
      return Object.freeze(result(true));
    }
  }
  return Object.freeze(result(ordered.length > entries.length));
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_GROUNDING_LOCATION_INDEX;

function sanitizeEntry(value: unknown): GroundingIssueLocationEntry | null {
  if (!isRecord(value)) return null;
  const severity = isSeverity(value.severity) ? value.severity : undefined;
  const resolution = oneOf(value.resolution, GROUNDING_LOCATION_RESOLUTIONS);
  if (!severity || !resolution) return null;

  const category = value.category === null ? null : oneOf(value.category, GROUNDING_ISSUE_CATEGORIES);
  const section = value.section === null ? null : oneOf(value.section, GROUNDING_LOCATION_SECTIONS);
  const field = value.field === null ? null : oneOf(value.field, GROUNDING_LOCATION_FIELDS);
  const index = value.index === null ? null : isIndex(value.index) ? value.index : undefined;
  const excerpt = value.itemExcerpt === null ? null : oneOf(value.itemExcerpt, GROUNDING_ITEM_EXCERPT_STATUSES);
  if (category === undefined || section === undefined || field === undefined || index === undefined || excerpt === undefined) return null;

  // The combinations the builder can produce; anything else is malformed.
  if (resolution === "missing" && (section !== null || field !== null)) return null;
  if (resolution !== "missing" && section === null) return null;
  if (resolution === "matched" ? index === null || !isItemSection(section) : index !== null || excerpt !== null) return null;
  if (section !== null && field !== null && field !== "other" && !(GROUNDING_SECTION_FIELDS[section] as readonly string[]).includes(field)) return null;

  return Object.freeze({ severity, category, section, index, field, resolution, itemExcerpt: excerpt });
}

/**
 * The final check before storage: rebuilds the location diagnostics field by field from the
 * allowlists. Unknown keys are dropped; any invalid type, value or combination gives null (nothing is
 * stored), as does a result over MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH.
 */
export function sanitizeGroundingIssueLocations(value: unknown): GroundingIssueLocationDiagnostics | null {
  if (!isRecord(value) || value.version !== GROUNDING_ISSUE_LOCATIONS_VERSION) return null;
  if (!isStoredCount(value.issueCount, 0) || typeof value.truncated !== "boolean") return null;
  if (!Array.isArray(value.entries) || value.entries.length > MAX_GROUNDING_ISSUE_LOCATION_ENTRIES || value.entries.length > value.issueCount) return null;

  const entries: GroundingIssueLocationEntry[] = [];
  for (const entry of value.entries as unknown[]) {
    const sanitized = sanitizeEntry(entry);
    if (!sanitized) return null;
    entries.push(sanitized);
  }
  if (!value.truncated && entries.length !== value.issueCount) return null;

  const references = value.groundingReferences;
  if (!isRecord(references)) return null;
  const { count, verbatimCount, trustedIdCount } = references;
  if (!isStoredCount(count, 0) || !isStoredCount(trustedIdCount, 0) || trustedIdCount > count) return null;
  if (verbatimCount !== null && (!isStoredCount(verbatimCount, 0) || verbatimCount > count)) return null;

  const result: GroundingIssueLocationDiagnostics = Object.freeze({
    version: GROUNDING_ISSUE_LOCATIONS_VERSION,
    issueCount: value.issueCount,
    truncated: value.truncated,
    entries: Object.freeze(entries),
    groundingReferences: Object.freeze({ count, verbatimCount, trustedIdCount }),
  });
  return JSON.stringify(result).length <= MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH ? result : null;
}
