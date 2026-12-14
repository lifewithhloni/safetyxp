import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";
import { CONFLICTING_SOURCE_RULE, SOURCE_FIDELITY_RULES, WARNING_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";

/**
 * PROMPT_VERSION 1.8: keyRules and importantWarnings restate only what the policy states, with its
 * conditions, exceptions and must/should/may wording; no added consequences or disciplinary outcomes;
 * conflicting or unclear passages go to ambiguities instead of being resolved by invention.
 */
export const ANALYSIS_FIELD_RULES = Object.freeze([
  "- keyRules lists only rules the policy actually states, following the source fidelity rules below.",
  "- importantWarnings lists only the warnings and prohibitions the policy explicitly states, with their conditions and exceptions, following the warning rules below.",
  CONFLICTING_SOURCE_RULE,
] as const);

export function buildPolicyAnalysisPrompt(policyTitle: string, extractedText: string, options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt(
    (securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}\n${securityRules}\n\nYou are a safety compliance content assistant.\nUse ONLY the supplied policy text.\nIf information is ambiguous, add it to ambiguities.\nDo not invent company-specific rules or procedures.\n\nReturn strictly valid JSON with fields:\n{ title, summary, topics[], learningObjectives[], keyRules[], riskAreas[], importantWarnings[], sections[], ambiguities[] }\n\nField rules:\n- learningObjectives lists what an employee should be able to do after the training, each specific to this policy.\n- riskAreas lists the workplace hazards the policy identifies. Do not repeat the warnings there.\n${ANALYSIS_FIELD_RULES.join("\n")}\n\n${SOURCE_FIDELITY_RULES.join("\n")}\n\n${WARNING_FIDELITY_RULES.join("\n")}`,
    policyBlocks(policyTitle, extractedText),
    options,
  );
}
