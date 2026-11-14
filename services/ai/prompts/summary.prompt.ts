import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

export function buildSummaryPrompt(policyTitle: string, extractedText: string, options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt(
    (securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}\n${securityRules}\n\nGenerate employee-friendly safety policy summary content grounded only in the provided text.\nReturn strict JSON:\n{ shortSummary, keyTakeaways[], importantWarnings[] }`,
    policyBlocks(policyTitle, extractedText),
    options,
  );
}
