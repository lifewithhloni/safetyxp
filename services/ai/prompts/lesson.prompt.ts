import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildItemCountRule, buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

export function buildLessonPrompt(policyTitle: string, extractedText: string, documentId = "policy-document", options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt((securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}
${securityRules}

Generate ordered lesson modules for policy training, using ONLY the supplied policy text.
Each lesson must take 5-15 minutes.

Return a JSON object with exactly one key, "lessons", whose value is an array of lesson objects:
{ "lessons": [ { id, title, description, content, estimatedMinutes, learningObjectives[], order, sourceReferences[], status } ] }

Field rules:
${buildItemCountRule("lessons")}
- description is a one or two sentence summary of the lesson.
- content is the full lesson body that employees will read. It must be complete teaching text, not a repeat of description.
- order starts at 1 and increases by 1.
- sourceReferences contains at least one source reference for the policy passage(s) the lesson teaches.
- status must be "AI_GENERATED".

${buildSourceReferenceGuidance(documentId)}`, policyBlocks(policyTitle, extractedText), options);
}
