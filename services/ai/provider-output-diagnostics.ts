/**
 * Structural diagnostics for an unusable provider response (invalid-JSON investigation, 2026-12-11).
 *
 * When OpenAI returns a response the provider cannot use (incomplete, empty, not JSON, or not the
 * expected schema), the provider attaches these diagnostics to the AiProviderOutputError and the
 * worker records them in the failure audit event (audit_logs.metadata.providerOutputDiagnostics,
 * readable by company admins only). They describe the SHAPE of the response, never its content.
 *
 * Why they exist: the installed SDK (openai 7.4.0, lib/ResponsesParser.js addOutputText) builds
 * `response.output_text` by concatenating, with no separator, the text of EVERY `output_text` part of
 * EVERY `message` output item. A response with two message items (for example a `commentary` phase
 * message and a `final_answer` message) or two text parts therefore yields a string such as `{...}{...}`
 * that JSON.parse rejects, although each part may be valid. These fields make that case, and the
 * other malformed-output cases, distinguishable without storing any of the text.
 *
 * Privacy by construction: every field is an enumerated code, a boolean or a bounded integer. No
 * field holds text from the response, the policy or an exception message (a JSON.parse error quotes
 * the text it failed on, so only a fixed category and the numeric position are derived from it).
 * Characters at the ends of the text are reduced to a fixed classification, never stored literally.
 * sanitizeProviderOutputDiagnostics re-checks every field against its allowlist before storage.
 *
 * Pure: no network, database, provider or environment access.
 */

export const PROVIDER_OUTPUT_DIAGNOSTICS_VERSION = 1 as const;

/** Response.status values the Responses API documents; anything else is "other", a missing value "missing". */
export const RESPONSE_STATUSES = ["completed", "incomplete", "in_progress", "queued", "failed", "cancelled", "other", "missing"] as const;
export type ResponseStatusCode = (typeof RESPONSE_STATUSES)[number];

/** Whether `response.output` was an array of objects, absent, or something else. */
export const OUTPUT_STRUCTURES = ["array", "missing", "unexpected"] as const;
export type OutputStructure = (typeof OUTPUT_STRUCTURES)[number];

/** The first non-whitespace character of the output text, classified (never stored literally). */
export const LEADING_CHARACTER_CLASSES = ["object_open", "array_open", "other", "none"] as const;
export type LeadingCharacterClass = (typeof LEADING_CHARACTER_CLASSES)[number];

/** The last non-whitespace character of the output text, classified (never stored literally). */
export const TRAILING_CHARACTER_CLASSES = ["object_close", "array_close", "other", "none"] as const;
export type TrailingCharacterClass = (typeof TRAILING_CHARACTER_CLASSES)[number];

/**
 * The JSON.parse failure, by category. Derived by matching V8's fixed message patterns; the message
 * itself (which can quote output text) is never stored. `trailing_content` is the signature of two
 * JSON values joined together: a complete value followed by more non-whitespace text.
 */
export const JSON_ERROR_CATEGORIES = [
  "unexpected_end",
  "trailing_content",
  "unexpected_token",
  "unterminated_string",
  "bad_control_character",
  "bad_escape",
  "expected_property_name",
  "expected_delimiter",
  "other",
] as const;
export type JsonErrorCategory = (typeof JSON_ERROR_CATEGORIES)[number];

/** Every count is capped here; a larger value is stored as the cap. */
export const MAX_DIAGNOSTIC_COUNT = 1_000;
/** Lengths and positions are capped here (far above any approved max_output_tokens). */
export const MAX_DIAGNOSTIC_LENGTH = 10_000_000;
/** The serialised diagnostic stays well below the validation diagnostics' 2 KB bound. */
export const MAX_PROVIDER_OUTPUT_DIAGNOSTICS_JSON_LENGTH = 1_000;

export type JsonParseDiagnostic = Readonly<{
  category: JsonErrorCategory;
  /** The character offset JSON.parse reported, or null when its message gave none. */
  position: number | null;
  /** True when `position` is exactly where one joined text part ends and the next begins. */
  positionAtPartBoundary: boolean;
  /** True when `position` is at the end of the (trailing-whitespace-trimmed) text: the signature of truncation. */
  positionAtEndOfText: boolean;
}>;

export type ProviderOutputDiagnostics = Readonly<{
  version: typeof PROVIDER_OUTPUT_DIAGNOSTICS_VERSION;
  responseStatus: ResponseStatusCode;
  outputStructure: OutputStructure;
  /** All items in `response.output` (messages, reasoning items, anything else). */
  outputItemCount: number;
  /** Items of type "message". */
  messageItemCount: number;
  /** Message items whose own status is "incomplete". */
  incompleteMessageCount: number;
  /** Message items with phase "commentary" (not the final answer). */
  commentaryMessageCount: number;
  /** `output_text` parts across all message items: what the SDK joins into `output_text`. */
  textPartCount: number;
  /** `refusal` parts across all message items (the SDK leaves these out of `output_text`). */
  refusalPartCount: number;
  /** True when more than one text part was joined into `output_text`. */
  textPartsJoined: boolean;
  /** How many text parts are each, on their own, valid JSON. */
  individuallyParsableTextPartCount: number;
  /** False when `output_text` is not exactly the text parts joined (e.g. the SDK did not build it). */
  outputTextMatchesTextParts: boolean;
  /** Length of `output_text` (0 when absent). */
  outputTextLength: number;
  leadingCharacter: LeadingCharacterClass;
  trailingCharacter: TrailingCharacterClass;
  /** Present only when the output text was parsed and JSON.parse failed. */
  jsonParse?: JsonParseDiagnostic;
}>;

/** The response fields read here. Everything is `unknown`: the shape is what is being diagnosed. */
export type DiagnosableResponse = { status?: unknown; output?: unknown; output_text?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const capCount = (value: number) => Math.min(Math.max(0, Math.trunc(value)), MAX_DIAGNOSTIC_COUNT);
const capLength = (value: number) => Math.min(Math.max(0, Math.trunc(value)), MAX_DIAGNOSTIC_LENGTH);

function statusCode(status: unknown): ResponseStatusCode {
  if (status === undefined || status === null) return "missing";
  return (RESPONSE_STATUSES as readonly unknown[]).includes(status) && status !== "other" && status !== "missing"
    ? (status as ResponseStatusCode)
    : "other";
}

function leadingClass(text: string): LeadingCharacterClass {
  const trimmed = text.trimStart();
  if (!trimmed) return "none";
  return trimmed[0] === "{" ? "object_open" : trimmed[0] === "[" ? "array_open" : "other";
}

function trailingClass(text: string): TrailingCharacterClass {
  const trimmed = text.trimEnd();
  if (!trimmed) return "none";
  const last = trimmed[trimmed.length - 1];
  return last === "}" ? "object_close" : last === "]" ? "array_close" : "other";
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** A JSON.parse error reduced to a fixed category; the message is matched, never kept. */
export function classifyJsonParseError(error: unknown): { category: JsonErrorCategory; position: number | null } {
  const message = error instanceof Error ? error.message : "";
  const positionMatch = /at position (\d+)/.exec(message);
  const position = positionMatch ? capLength(Number(positionMatch[1])) : null;
  const category: JsonErrorCategory =
    /Unexpected end of JSON input/.test(message) ? "unexpected_end"
    : /Unexpected non-whitespace character after JSON/.test(message) ? "trailing_content"
    : /Unterminated string in JSON/.test(message) ? "unterminated_string"
    : /Bad control character in string literal/.test(message) ? "bad_control_character"
    : /Bad (escaped|Unicode escape) character/.test(message) ? "bad_escape"
    : /Expected property name/.test(message) ? "expected_property_name"
    : /Expected (',' or|':' after)/.test(message) ? "expected_delimiter"
    : /Unexpected token/.test(message) ? "unexpected_token"
    : "other";
  return { category, position };
}

/**
 * Builds the structural diagnostics for a response. `parseError` is the JSON.parse error when the
 * output text failed to parse (omit it otherwise). Never throws, whatever the response looks like.
 */
export function buildProviderOutputDiagnostics(response: DiagnosableResponse | null | undefined, parseError?: unknown): ProviderOutputDiagnostics {
  const source: DiagnosableResponse = isRecord(response) ? response : {};
  const output = source.output;
  const outputStructure: OutputStructure = output === undefined || output === null
    ? "missing"
    : Array.isArray(output) && output.every(isRecord) ? "array" : "unexpected";
  const items: Record<string, unknown>[] = Array.isArray(output) ? output.filter(isRecord) : [];

  let messageItemCount = 0;
  let incompleteMessageCount = 0;
  let commentaryMessageCount = 0;
  let refusalPartCount = 0;
  const textParts: string[] = [];
  for (const item of items) {
    if (item.type !== "message") continue;
    messageItemCount += 1;
    if (item.status === "incomplete") incompleteMessageCount += 1;
    if (item.phase === "commentary") commentaryMessageCount += 1;
    if (!Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!isRecord(part)) continue;
      if (part.type === "output_text" && typeof part.text === "string") textParts.push(part.text);
      else if (part.type === "refusal") refusalPartCount += 1;
    }
  }

  const outputText = typeof source.output_text === "string" ? source.output_text : "";
  const diagnostics: ProviderOutputDiagnostics = {
    version: PROVIDER_OUTPUT_DIAGNOSTICS_VERSION,
    responseStatus: statusCode(source.status),
    outputStructure,
    outputItemCount: capCount(Array.isArray(output) ? output.length : 0),
    messageItemCount: capCount(messageItemCount),
    incompleteMessageCount: capCount(incompleteMessageCount),
    commentaryMessageCount: capCount(commentaryMessageCount),
    textPartCount: capCount(textParts.length),
    refusalPartCount: capCount(refusalPartCount),
    textPartsJoined: textParts.length > 1,
    individuallyParsableTextPartCount: capCount(textParts.filter(parses).length),
    outputTextMatchesTextParts: textParts.join("") === outputText,
    outputTextLength: capLength(outputText.length),
    leadingCharacter: leadingClass(outputText),
    trailingCharacter: trailingClass(outputText),
  };
  if (parseError === undefined) return diagnostics;

  const { category, position } = classifyJsonParseError(parseError);
  // Offsets inside output_text where one joined part ends and the next begins.
  const boundaries = new Set<number>();
  let offset = 0;
  for (const part of textParts.slice(0, -1)) {
    offset += part.length;
    boundaries.add(offset);
  }
  return {
    ...diagnostics,
    jsonParse: {
      category,
      position,
      positionAtPartBoundary: position !== null && boundaries.has(position),
      positionAtEndOfText: position !== null && position >= outputText.trimEnd().length,
    },
  };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function boundedInteger(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, max) : null;
}

/**
 * Rebuilds diagnostics from the allowlists, field by field, so nothing outside the bounded shape can
 * be stored. Returns null when a required field is missing or invalid.
 */
export function sanitizeProviderOutputDiagnostics(value: unknown): ProviderOutputDiagnostics | null {
  if (!isRecord(value) || value.version !== PROVIDER_OUTPUT_DIAGNOSTICS_VERSION) return null;
  const responseStatus = oneOf(value.responseStatus, RESPONSE_STATUSES);
  const outputStructure = oneOf(value.outputStructure, OUTPUT_STRUCTURES);
  const leadingCharacter = oneOf(value.leadingCharacter, LEADING_CHARACTER_CLASSES);
  const trailingCharacter = oneOf(value.trailingCharacter, TRAILING_CHARACTER_CLASSES);
  const counts = {
    outputItemCount: boundedInteger(value.outputItemCount, MAX_DIAGNOSTIC_COUNT),
    messageItemCount: boundedInteger(value.messageItemCount, MAX_DIAGNOSTIC_COUNT),
    incompleteMessageCount: boundedInteger(value.incompleteMessageCount, MAX_DIAGNOSTIC_COUNT),
    commentaryMessageCount: boundedInteger(value.commentaryMessageCount, MAX_DIAGNOSTIC_COUNT),
    textPartCount: boundedInteger(value.textPartCount, MAX_DIAGNOSTIC_COUNT),
    refusalPartCount: boundedInteger(value.refusalPartCount, MAX_DIAGNOSTIC_COUNT),
    individuallyParsableTextPartCount: boundedInteger(value.individuallyParsableTextPartCount, MAX_DIAGNOSTIC_COUNT),
    outputTextLength: boundedInteger(value.outputTextLength, MAX_DIAGNOSTIC_LENGTH),
  };
  if (!responseStatus || !outputStructure || !leadingCharacter || !trailingCharacter) return null;
  if (typeof value.textPartsJoined !== "boolean" || typeof value.outputTextMatchesTextParts !== "boolean") return null;
  if (Object.values(counts).some((count) => count === null)) return null;

  let jsonParse: JsonParseDiagnostic | undefined;
  if (value.jsonParse !== undefined) {
    const raw = value.jsonParse;
    if (!isRecord(raw)) return null;
    const category = oneOf(raw.category, JSON_ERROR_CATEGORIES);
    const position = raw.position === null ? null : boundedInteger(raw.position, MAX_DIAGNOSTIC_LENGTH);
    if (!category || (raw.position !== null && position === null)) return null;
    if (typeof raw.positionAtPartBoundary !== "boolean" || typeof raw.positionAtEndOfText !== "boolean") return null;
    jsonParse = { category, position, positionAtPartBoundary: raw.positionAtPartBoundary, positionAtEndOfText: raw.positionAtEndOfText };
  }

  const sanitized: ProviderOutputDiagnostics = {
    version: PROVIDER_OUTPUT_DIAGNOSTICS_VERSION,
    responseStatus,
    outputStructure,
    outputItemCount: counts.outputItemCount!,
    messageItemCount: counts.messageItemCount!,
    incompleteMessageCount: counts.incompleteMessageCount!,
    commentaryMessageCount: counts.commentaryMessageCount!,
    textPartCount: counts.textPartCount!,
    refusalPartCount: counts.refusalPartCount!,
    textPartsJoined: value.textPartsJoined,
    individuallyParsableTextPartCount: counts.individuallyParsableTextPartCount!,
    outputTextMatchesTextParts: value.outputTextMatchesTextParts,
    outputTextLength: counts.outputTextLength!,
    leadingCharacter,
    trailingCharacter,
    ...(jsonParse ? { jsonParse } : {}),
  };
  // Every field is fixed-size, so this cannot trip; it guards against a future field breaking the bound.
  return JSON.stringify(sanitized).length < MAX_PROVIDER_OUTPUT_DIAGNOSTICS_JSON_LENGTH ? sanitized : null;
}
