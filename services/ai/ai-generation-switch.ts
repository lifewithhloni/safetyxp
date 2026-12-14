/**
 * Phase 8 Stage S1: the central AI generation kill switch.
 *
 * AI generation (job release, job claims, provider creation and every provider HTTP request) is
 * allowed only when the server-side environment variable AI_GENERATION_ENABLED is exactly the string
 * "true". Anything else (missing, empty, "false", "TRUE", " true", "1", "yes", ...) disables it: the
 * switch fails closed.
 *
 * The value is read on every call, never cached at module load, so tests and any runtime that
 * re-reads its environment see the current value. In a Vercel deployment the environment is fixed per
 * deployment: changing the value takes effect after a redeploy. For an immediate stop, revoke or
 * rotate the provider API key. A request already accepted by the provider cannot be recalled; it
 * finishes or ends under the existing timeout, AbortSignal and job deadline.
 *
 * There is deliberately no client-side (NEXT_PUBLIC_) variant and no request parameter that can
 * affect it. The value is never logged.
 */

export const AI_GENERATION_ENABLED_VARIABLE = "AI_GENERATION_ENABLED";
export const AI_GENERATION_DISABLED_CODE = "ai_generation_disabled";
export const AI_GENERATION_DISABLED_MESSAGE = "AI generation is currently unavailable.";

/** Raised wherever AI generation would start or continue while the switch is off. */
export class AiGenerationDisabledError extends Error {
  readonly code = AI_GENERATION_DISABLED_CODE;

  constructor() {
    super(AI_GENERATION_DISABLED_MESSAGE);
    this.name = "AiGenerationDisabledError";
  }
}

/** True only when AI_GENERATION_ENABLED is exactly "true" (read at call time). */
export function isAiGenerationEnabled(): boolean {
  return process.env[AI_GENERATION_ENABLED_VARIABLE] === "true";
}

/** Throws AiGenerationDisabledError unless AI generation is enabled. */
export function assertAiGenerationEnabled(): void {
  if (!isAiGenerationEnabled()) {
    throw new AiGenerationDisabledError();
  }
}

/** True when `error`, or any error in its `cause` chain, is an AiGenerationDisabledError. */
export function isAiGenerationDisabledError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (current instanceof AiGenerationDisabledError) return true;
    current = typeof current === "object" && current !== null && "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}
