import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildItemCountRule, buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

export function buildKeyRulePrompt(policyTitle: string, extractedText: string, documentId = "policy-document", options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt((securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}
${securityRules}

Identify the key rules employees must follow, using ONLY the supplied policy text.
Only include rules the policy actually states. If the policy text does not support a rule, leave it out.

Return a JSON object with exactly one key, "keyRules", whose value is an array of key rule objects:
{ "keyRules": [ { id, rule, category, sourceReference, status } ] }

Field rules:
${buildItemCountRule("keyRules")}
- rule is a concise, meaningful instruction written in your own words (one sentence, imperative where possible).
- rule and sourceReference.sourceExcerpt are different fields: rule is your wording, sourceExcerpt is the policy's own words that the rule is based on.
- category is a short label for the rule's topic, e.g. "Evacuation" or "Hot Work".
- sourceReference is a single source reference object for the policy passage that states the rule; its sourceSection must be the section that contains that passage.
- status must be "AI_GENERATED".

${buildSourceReferenceGuidance(documentId)}`, policyBlocks(policyTitle, extractedText), options);
}
