/**
 * PROMPT_VERSION 1.8: source-fidelity guidance for the generation prompts (trusted instructions only).
 *
 * A live grounding rejection showed generated rules and warnings that cited a real policy passage but
 * overstated it (a dropped condition or exception, "should" hardened into "must", an added consequence).
 * These rules tell the generator to keep the policy's meaning, not only its topic. They add no
 * validation and change no limit: the item-count ranges, the excerpt checks and the grounding gate are
 * unchanged. All examples are generic and invented; none comes from a test policy.
 *
 * Used by the key-rule, analysis, summary, lesson, quiz and flashcard prompts. Never by the scenario
 * prompt: scenario consequences are intentionally illustrative and have their own guidance.
 */

/** Meaning-preservation rules shared by every prompt that restates policy requirements. */
export const SOURCE_FIDELITY_RULES = Object.freeze([
  "Source fidelity rules (keep the policy's meaning, not only its topic):",
  "- Preserve every condition and qualification the policy states (for example \"once the permit has been signed\", \"while the guard is closed\", \"for loads over the marked weight\").",
  "- Preserve every exception the policy states (for example \"except site-issued equipment\", \"unless a supervisor has approved it in writing\").",
  "- Preserve the policy's distinction between must, should and may. \"Must\" (or \"must not\") is mandatory; \"should\" is a recommendation; \"may\" is a permission. Never turn a recommendation or a permission into a mandatory requirement.",
  "- Never add an absolute such as \"always\", \"never\", \"immediately\", \"at all times\" or \"every\" unless the policy itself states it.",
  "- A prohibition the policy states with \"must not\" may be written as \"Do not …\" or \"Never …\", provided its scope, conditions and exceptions are kept. This is only a wording choice for a stated prohibition, not permission to add an absolute anywhere else.",
  "- Never invent a deadline, time limit, frequency, number, responsibility, role, consequence or procedure that the policy does not state.",
] as const);

/** Key rules only: which rules to choose, and how many. */
export const KEY_RULE_SELECTION_RULES = Object.freeze([
  "Key rule selection:",
  "- If the policy contains its own list or summary of key rules, base your rules on that list first; take additional rules from the body text only when the policy clearly states them.",
  "- A summary list may be shorter than the body text and may leave out limiting conditions. When the list and the body text state the same rule, keep every condition, qualification and exception given in the body text; never assume the list contains every limiting condition.",
  "- If two passages appear to conflict (for example they set different conditions for the same action), do not combine them into a new rule and do not choose between them: leave that rule out.",
  "- Prefer fewer accurate, well-supported rules over additional, weaker ones. Never add a rule only to reach a larger count; the minimum count still applies.",
] as const);

/** Key rules only: generic valid/invalid examples of meaning preservation (invented wording). */
export const KEY_RULE_FIDELITY_EXAMPLES = Object.freeze([
  "Examples of meaning preservation (invented wording, not from the supplied policy):",
  "- Condition. Policy: \"Operators may enter a racking aisle only when the lift truck is parked and its key has been removed.\" Valid rule: \"You may enter a racking aisle only when the lift truck is parked and its key has been removed.\" Invalid rule: \"Never enter a racking aisle.\" (drops the condition) or \"Enter a racking aisle once the lift truck is parked.\" (drops part of the condition).",
  "- Exception. Policy: \"Personal headphones must not be worn on the production floor, except hearing protection with a built-in radio issued by the site.\" Valid rule: \"Do not wear personal headphones on the production floor, except site-issued hearing protection with a built-in radio.\" Invalid rule: \"Never wear headphones on the production floor.\" (drops the exception).",
  "- Should versus must. Policy: \"Staff should report minor spills to their team leader before the end of the shift.\" Valid rule: \"You should report minor spills to your team leader before the end of the shift.\" Invalid rule: \"You must report every spill to your team leader immediately.\" (turns should into must, widens \"minor spills\" to every spill and adds \"immediately\").",
] as const);

/** Analysis and summary warnings: only what the policy states, with no added outcomes. */
export const WARNING_FIDELITY_RULES = Object.freeze([
  "Warning rules:",
  "- List only warnings and prohibitions the policy explicitly states, keeping their conditions and exceptions.",
  "- Never add a consequence, injury, penalty, outcome or disciplinary action that the policy does not explicitly state, and never infer disciplinary consequences.",
] as const);

/**
 * Analysis only: conflicting or unclear passages are neither merged nor silently resolved, and a
 * separately stated, clearly supported prohibition is never dropped because another passage is unclear.
 */
export const CONFLICTING_SOURCE_RULE =
  "- If two passages appear to conflict, or a requirement is unclear, do not merge them and do not resolve the conflict by inventing a rule or a warning. Restate each passage only as written, where it can be represented faithfully on its own; otherwise leave the disputed combined rule or warning out. In both cases record the tension in ambiguities. Never leave out a separately stated, clearly supported prohibition only because another passage is unclear.";

/** Summary only: summarise without adding anything. */
export const SUMMARY_FIDELITY_RULES = Object.freeze([
  "Summary rules:",
  "- Summarise only information the policy supports. Do not introduce new obligations, examples, consequences, statistics or procedures.",
  "- Whenever the summary restates a requirement, keep every condition, qualification and exception that limits when, where or to whom it applies. Otherwise leave that requirement out of the summary.",
] as const);

/** Lessons only: grounded teaching text, with clearly illustrative workplace examples still allowed. */
export const LESSON_FIDELITY_RULES = Object.freeze([
  "Lesson rules:",
  "- Policy requirements and factual claims in title, description, content, learningObjectives and keyTakeaways must stay within the policy text and follow the source fidelity rules below.",
  "- workplaceExamples are still required and allowed: they are illustrative examples of everyday work, not policy text. Present each one clearly as an example, and never present an example as an actual policy requirement.",
] as const);

/** Quiz questions only: the correct answer and explanation stay supported by the policy. */
export const QUIZ_FIDELITY_RULES = Object.freeze([
  "Quiz rules:",
  "- The question, correctAnswer and explanation must follow the source fidelity rules below: keep the conditions, exceptions and must/should/may wording of the requirement being tested, and add no consequence, obligation or procedure the policy does not state.",
  "- correctAnswer must be supported by the policy text.",
] as const);

/** Flashcards only: a concise back still keeps the requirement's meaning. */
export const FLASHCARD_FIDELITY_RULES = Object.freeze([
  "Flashcard rules:",
  "- front and back must follow the source fidelity rules below. A concise back must still keep the conditions, exceptions and must/should/may wording of the requirement it states, and add no consequence, obligation or procedure the policy does not state.",
  "- back must be supported by the policy text.",
] as const);
