import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildItemCountRule, buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";
import { QUIZ_FIDELITY_RULES, SOURCE_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";

export function buildQuizPrompt(policyTitle: string, extractedText: string, documentId = "policy-document", options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt((securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}
${securityRules}

Generate policy-grounded quiz questions, using ONLY the supplied policy text.
No trick questions, no unsupported claims.

Return a JSON object with exactly one key, "quizQuestions", whose value is an array of question objects:
{ "quizQuestions": [ { id, question, options[], correctAnswer, explanation, difficulty, xpReward, sourceReference, status } ] }

Field rules:
${buildItemCountRule("quizQuestions")}
- options has at least two choices and exactly one correct answer; correctAnswer must equal one of the options exactly. No two options may be the same.
- explanation is your own words explaining why the answer is correct.
- difficulty is "Easy", "Medium" or "Hard"; xpReward is an integer from 1 to 100.
- sourceReference is a single source reference object for the passage the question tests.
- status must be "AI_GENERATED".

${QUIZ_FIDELITY_RULES.join("\n")}

${SOURCE_FIDELITY_RULES.join("\n")}

${buildSourceReferenceGuidance(documentId)}`, policyBlocks(policyTitle, extractedText), options);
}
