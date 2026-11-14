import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildSourceExcerptRules } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

/**
 * Grounding check. The policy title, the policy text and the generated content are all untrusted
 * material, each in its own block; the generated JSON is the output being checked, never guidance.
 */
export function buildGroundingPrompt(policyTitle: string, extractedText: string, generatedJson: string, options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt(
    (securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}\n${securityRules}\n\nEvaluate grounding fidelity for generated safety training content.\nCheck if claims in the generated content (the GENERATED_CONTENT_JSON block) are traceable to source policy text (the POLICY_DOCUMENT block).\nReturn strict JSON:\n{ grounded, confidence, issues:[{message,severity}], sourceReferences[] }\n\nsourceReferences must contain at least one reference. Each sourceExcerpt is evidence and must be copied VERBATIM from the policy text in the POLICY_DOCUMENT block, never from the generated content:\n${buildSourceExcerptRules().join("\n")}`,
    [...policyBlocks(policyTitle, extractedText), { name: "GENERATED_CONTENT_JSON", text: generatedJson }],
    options,
  );
}
