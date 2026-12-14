import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";
import { SOURCE_FIDELITY_RULES, SUMMARY_FIDELITY_RULES, WARNING_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";

/**
 * PROMPT_VERSION 1.8: the summary adds nothing the policy does not support, keeps its qualifications,
 * and its importantWarnings follow the same warning rules as the analysis.
 */
export function buildSummaryPrompt(policyTitle: string, extractedText: string, options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt(
    (securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}\n${securityRules}\n\nGenerate employee-friendly safety policy summary content grounded only in the provided text.\nReturn strict JSON:\n{ shortSummary, keyTakeaways[], importantWarnings[] }\n\n${SUMMARY_FIDELITY_RULES.join("\n")}\n\n${SOURCE_FIDELITY_RULES.join("\n")}\n\n${WARNING_FIDELITY_RULES.join("\n")}`,
    policyBlocks(policyTitle, extractedText),
    options,
  );
}
