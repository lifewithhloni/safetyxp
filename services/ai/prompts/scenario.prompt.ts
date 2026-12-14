import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildItemCountRule, buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

export function buildScenarioPrompt(policyTitle: string, extractedText: string, documentId = "policy-document", options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt((securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}
${securityRules}

Generate realistic workplace scenarios based ONLY on the supplied policy text.

Return a JSON object with exactly one key, "scenarios", whose value is an array of scenario objects:
{ "scenarios": [ { id, title, situation, options[], correctResponse, explanation, learningObjective, sourceReference, xpReward, status, consequences[] } ] }

Field rules:
${buildItemCountRule("scenarios")}
- situation is a realistic workplace situation that ends with a decision the employee has to make; options are the possible decisions and correctResponse is the recommended safe response.
- No two options may be the same.
- consequences has exactly one { option, consequence } for every option; option repeats that option's text exactly and consequence says, in one sentence, what could happen if the employee chose it. Keep it plausible and general: never invent penalties, statistics, injuries to named people or company procedures.
- options has at least two responses; correctResponse must equal one of the options exactly.
- explanation is your own words explaining why the response is correct under the policy.
- xpReward is an integer from 1 to 200.
- sourceReference is a single source reference object for the passage the scenario is based on.
- status must be "AI_GENERATED".

${buildSourceReferenceGuidance(documentId)}`, policyBlocks(policyTitle, extractedText), options);
}
