import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

export function buildPolicyAnalysisPrompt(policyTitle: string, extractedText: string, options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt(
    (securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}\n${securityRules}\n\nYou are a safety compliance content assistant.\nUse ONLY the supplied policy text.\nIf information is ambiguous, add it to ambiguities.\nDo not invent company-specific rules or procedures.\n\nReturn strictly valid JSON with fields:\n{ title, summary, topics[], learningObjectives[], keyRules[], riskAreas[], importantWarnings[], sections[], ambiguities[] }`,
    policyBlocks(policyTitle, extractedText),
    options,
  );
}
