/**
 * Employee Integration Phase 4 (owner decision D5): small client-safe helpers shared by the training
 * request modules (lesson-completion.ts, quiz-submission.ts). No imports, no state, no side effects.
 */

/** body[key] when body is a plain object that has it; otherwise undefined. */
export function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && !Array.isArray(body) && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

/** The route's own fixed message when it sent a short, plain one; otherwise the fallback. */
export function serverMessage(body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && message.length > 0 && message.length <= 300 && !/[<>]/.test(message) ? message : fallback;
}

/** The response's JSON body, or null when it has none or it does not parse. */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
