/**
 * Post-grounding validation diagnostics (CP6 observability, 2026-12-08).
 *
 * When one of the six deterministic checks that run after the grounding gate rejects a generated
 * package, the worker records WHICH check failed and, where it is safe, which items and why, in the
 * failure audit event (audit_logs.metadata.validationDiagnostics, readable by company admins only).
 *
 * Privacy by construction: every builder here accepts only enumerated codes, fixed section names,
 * integers and schema paths. No function accepts free text, so generated content, policy text,
 * excerpts, raw exception messages, personal data and credentials cannot enter a diagnostic.
 * sanitizeValidationDiagnostics re-checks every field against its allowlist before anything is stored.
 * The result is bounded: at most MAX_DIAGNOSTIC_ITEMS items, path depth MAX_SCHEMA_PATH_DEPTH,
 * counts capped at MAX_FAILED_COUNT, and the serialised object kept under MAX_DIAGNOSTIC_JSON_LENGTH.
 *
 * Pure: no network, database, provider or environment access. Validation rules are not changed here.
 */

export const VALIDATION_DIAGNOSTICS_VERSION = 1 as const;

/** The six post-grounding checks, in the order the worker runs them. */
export const VALIDATION_CHECK_CODES = [
  "package_schema_invalid",
  "content_validation_failed",
  "package_rules_invalid",
  "source_excerpt_invalid",
  "key_rule_relevance_failed",
  "grounding_reference_invalid",
] as const;
export type ValidationCheckCode = (typeof VALIDATION_CHECK_CODES)[number];

/** Why an excerpt failed (validateSourceExcerpts' four item outcomes). */
export const EXCERPT_FAILURE_REASONS = ["excerpt_empty", "excerpt_omission_marker", "excerpt_too_short", "excerpt_not_found"] as const;
export type ExcerptFailureReason = (typeof EXCERPT_FAILURE_REASONS)[number];

/** Why a key rule failed the relevance check. */
export const RELEVANCE_FAILURE_REASONS = ["excerpt_does_not_support_rule"] as const;
export type RelevanceFailureReason = (typeof RELEVANCE_FAILURE_REASONS)[number];

/** Zod issue codes recorded for the package schema check; anything else is recorded as "other". */
export const SCHEMA_ISSUE_REASONS = [
  "invalid_type", "too_small", "too_big", "invalid_format", "invalid_value", "invalid_union", "unrecognized_keys", "custom", "other",
] as const;
export type SchemaIssueReason = (typeof SCHEMA_ISSUE_REASONS)[number];

/** The generated package's sections (aiGeneratedPayloadSchema keys). */
export const DIAGNOSTIC_SECTIONS = [
  "analysis", "summary", "learningObjectives", "lessons", "quizQuestions", "scenarios", "flashcards", "keyRules", "grounding",
] as const;
export type DiagnosticSection = (typeof DIAGNOSTIC_SECTIONS)[number];

export const MAX_DIAGNOSTIC_ITEMS = 10;
export const MAX_FAILED_COUNT = 1_000;
export const MAX_SCHEMA_PATH_DEPTH = 6;
export const MAX_ITEM_INDEX = 10_000;
/** The serialised diagnostic stays below 2 KB; items are dropped (and `truncated` set) to stay under it. */
export const MAX_DIAGNOSTIC_JSON_LENGTH = 2_000;

export type ItemDiagnostic = Readonly<{ section: DiagnosticSection; index: number; reason: ExcerptFailureReason | RelevanceFailureReason }>;
export type SchemaPathSegment = string | number;
export type SchemaDiagnostic = Readonly<{ path: readonly SchemaPathSegment[]; reason: SchemaIssueReason }>;

export type ValidationDiagnostics = Readonly<{
  version: typeof VALIDATION_DIAGNOSTICS_VERSION;
  check: ValidationCheckCode;
  /** How many items (or schema issues) failed in this check, capped at MAX_FAILED_COUNT. */
  failedCount: number;
  /** At most MAX_DIAGNOSTIC_ITEMS; empty for the count-only checks. */
  items: readonly (ItemDiagnostic | SchemaDiagnostic)[];
  /** True when items were left out (more failures than recorded, or the size bound). */
  truncated: boolean;
  /** Only for the excerpt checks: the source text itself was unavailable (no item was checked). */
  sourceUnavailable?: true;
}>;

/** Which item checks allow which reasons. */
const ITEM_REASONS: Readonly<Partial<Record<ValidationCheckCode, readonly string[]>>> = {
  source_excerpt_invalid: EXCERPT_FAILURE_REASONS,
  grounding_reference_invalid: EXCERPT_FAILURE_REASONS,
  key_rule_relevance_failed: RELEVANCE_FAILURE_REASONS,
};
const COUNT_ONLY_CHECKS: readonly ValidationCheckCode[] = ["content_validation_failed", "package_rules_invalid"];
const SCHEMA_PATH_STRING = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

const isOneOf = <T extends string>(value: unknown, list: readonly T[]): value is T => typeof value === "string" && (list as readonly string[]).includes(value);
const boundedIndex = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ITEM_INDEX ? value : null;
const cappedCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, MAX_FAILED_COUNT) : null;

/** A schema path segment: a bounded array index or a schema-style field name; anything else is "?". */
export function sanitizePathSegment(segment: unknown): SchemaPathSegment {
  if (typeof segment === "number") return boundedIndex(segment) ?? "?";
  if (typeof segment === "string" && SCHEMA_PATH_STRING.test(segment)) return segment;
  return "?";
}

export function sanitizeSchemaPath(path: unknown): SchemaPathSegment[] {
  if (!Array.isArray(path)) return [];
  return path.slice(0, MAX_SCHEMA_PATH_DEPTH).map(sanitizePathSegment);
}

/** Keeps a diagnostic under the size bound by dropping trailing items; never drops the check itself. */
function bounded(diagnostics: ValidationDiagnostics): ValidationDiagnostics {
  let items = diagnostics.items.slice(0, MAX_DIAGNOSTIC_ITEMS);
  let truncated = diagnostics.truncated || items.length < diagnostics.items.length;
  const build = () => Object.freeze({ ...diagnostics, items: Object.freeze(items), truncated });
  let result = build();
  while (items.length > 0 && JSON.stringify(result).length > MAX_DIAGNOSTIC_JSON_LENGTH) {
    items = items.slice(0, -1);
    truncated = true;
    result = build();
  }
  return result;
}

/** Content validation and package rules: the check and how many problems it found, nothing more. */
export function countOnlyDiagnostics(check: "content_validation_failed" | "package_rules_invalid", failedCount: number): ValidationDiagnostics {
  return bounded({ version: VALIDATION_DIAGNOSTICS_VERSION, check, failedCount: cappedCount(failedCount) ?? 0, items: [], truncated: false });
}

/** Excerpt, relevance and grounding-reference checks: failing items by section, index and reason code. */
export function itemDiagnostics(
  check: "source_excerpt_invalid" | "grounding_reference_invalid" | "key_rule_relevance_failed",
  failures: readonly { section: DiagnosticSection; index: number; reason: ExcerptFailureReason | RelevanceFailureReason }[],
  options: { sourceUnavailable?: boolean } = {},
): ValidationDiagnostics {
  const allowed = ITEM_REASONS[check] ?? [];
  const items: ItemDiagnostic[] = [];
  for (const failure of failures) {
    const index = boundedIndex(failure.index);
    if (!isOneOf(failure.section, DIAGNOSTIC_SECTIONS) || index === null || !isOneOf(failure.reason, allowed)) continue;
    items.push(Object.freeze({ section: failure.section, index, reason: failure.reason as ItemDiagnostic["reason"] }));
  }
  return bounded({
    version: VALIDATION_DIAGNOSTICS_VERSION,
    check,
    failedCount: cappedCount(failures.length) ?? 0,
    items,
    truncated: false,
    ...(options.sourceUnavailable && check !== "key_rule_relevance_failed" ? { sourceUnavailable: true as const } : {}),
  });
}

/** The package schema check: Zod issue codes and sanitised paths only (never Zod's message or input). */
export function schemaDiagnostics(issues: readonly { code?: unknown; path?: unknown }[]): ValidationDiagnostics {
  const items: SchemaDiagnostic[] = issues.map((issue) => Object.freeze({
    path: Object.freeze(sanitizeSchemaPath(issue.path)),
    reason: isOneOf(issue.code, SCHEMA_ISSUE_REASONS) ? issue.code : "other",
  }));
  return bounded({ version: VALIDATION_DIAGNOSTICS_VERSION, check: "package_schema_invalid", failedCount: cappedCount(issues.length) ?? 0, items, truncated: false });
}

/**
 * The final gate before a diagnostic is stored: rebuilds it field by field from allowlists, so an
 * unexpected field or value can never reach the audit log. Returns null for anything malformed.
 */
export function sanitizeValidationDiagnostics(value: unknown): ValidationDiagnostics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== VALIDATION_DIAGNOSTICS_VERSION || !isOneOf(record.check, VALIDATION_CHECK_CODES)) return null;
  const failedCount = cappedCount(record.failedCount);
  if (failedCount === null || typeof record.truncated !== "boolean" || !Array.isArray(record.items)) return null;
  const check = record.check;

  const items: (ItemDiagnostic | SchemaDiagnostic)[] = [];
  if (check === "package_schema_invalid") {
    for (const item of record.items as unknown[]) {
      const entry = (item ?? {}) as { path?: unknown; reason?: unknown };
      if (!Array.isArray(entry.path) || !isOneOf(entry.reason, SCHEMA_ISSUE_REASONS)) return null;
      items.push(Object.freeze({ path: Object.freeze(sanitizeSchemaPath(entry.path)), reason: entry.reason }));
    }
  } else if (!COUNT_ONLY_CHECKS.includes(check)) {
    const allowed = ITEM_REASONS[check] ?? [];
    for (const item of record.items as unknown[]) {
      const entry = (item ?? {}) as { section?: unknown; index?: unknown; reason?: unknown };
      const index = boundedIndex(entry.index);
      if (!isOneOf(entry.section, DIAGNOSTIC_SECTIONS) || index === null || !isOneOf(entry.reason, allowed)) return null;
      items.push(Object.freeze({ section: entry.section, index, reason: entry.reason as ItemDiagnostic["reason"] }));
    }
  } else if ((record.items as unknown[]).length > 0) {
    return null;
  }

  const sourceUnavailable = record.sourceUnavailable === true && (check === "source_excerpt_invalid" || check === "grounding_reference_invalid");
  if (record.sourceUnavailable !== undefined && !sourceUnavailable) return null;
  return bounded({
    version: VALIDATION_DIAGNOSTICS_VERSION,
    check,
    failedCount,
    items,
    truncated: record.truncated,
    ...(sourceUnavailable ? { sourceUnavailable: true as const } : {}),
  });
}
