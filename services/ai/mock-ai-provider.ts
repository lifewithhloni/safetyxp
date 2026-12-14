import { learningObjectivesFromAnalysis, type AIProvider, type EmployeeRiskContext, type RiskInsight } from "@/services/ai/ai-provider";
import type { ContentGroundingResult } from "@/services/ai/ai-schemas";
import { countExcerptWords, GENERATED_ITEM_COUNT_RANGES, MIN_SOURCE_EXCERPT_WORDS, ruleSharesWordsWithExcerpt } from "@/services/ai/content-validation.service";
import type { AiProviderResponse } from "@/types/ai-content";
import type {
  PolicyDocumentMetadata,
  PolicyAnalysis,
  PolicySummary,
  LearningModule,
  QuizQuestion,
  ScenarioChallenge,
  FlashcardItem,
  KeyRule,
} from "@/types/ai-content";

function createBaseId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Like a real provider, the mock cites the document it was given: each excerpt
 * is a sentence copied verbatim from `text`, so the worker's excerpt
 * verification passes for any real document. With no usable source text (unit
 * tests that call the mock directly) it falls back to a fixed sample excerpt.
 */
export function quoteSourcePassage(text: string, index: number, fallback: string): string {
  // Only sentences that would pass the worker's evidence rule (verbatim, at least 8 words).
  const sentences = (text.match(/[^.!?\n]+[.!?]+/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 20 && countExcerptWords(sentence) >= MIN_SOURCE_EXCERPT_WORDS);
  if (sentences.length === 0) return fallback;
  return sentences[index % sentences.length];
}

/**
 * A verbatim sentence that supports `rule` (shares enough significant words with it), as a careful
 * model would cite. Falls back to the indexed passage, which then fails the relevance check exactly
 * as an unsupported real excerpt would.
 */
export function quoteSupportingPassage(text: string, rule: string, index: number, fallback: string): string {
  const sentences = (text.match(/[^.!?\n]+[.!?]+/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter((sentence) => countExcerptWords(sentence) >= MIN_SOURCE_EXCERPT_WORDS);
  return sentences.find((sentence) => ruleSharesWordsWithExcerpt(rule, sentence)) ?? quoteSourcePassage(text, index, fallback);
}

/**
 * Stage 2C: the mock returns exactly the approved minimum number of each list item. Its original
 * items come first, unchanged; the rest are generated here, each citing a verbatim sentence of the
 * document it was given (so excerpt verification behaves as for the original items).
 */
const extraCount = (type: keyof typeof GENERATED_ITEM_COUNT_RANGES, existing: number) =>
  Math.max(0, GENERATED_ITEM_COUNT_RANGES[type].min - existing);

function extraLessons(document: PolicyDocumentMetadata, text: string, existing: number): LearningModule[] {
  return Array.from({ length: extraCount("lessons", existing) }, (_, i) => ({
    id: createBaseId("lesson"),
    title: `Applying the policy in practice, part ${i + 1}`,
    description: "Work through how the policy's requirements apply during a normal shift.",
    content: "This lesson walks through the policy requirements as they apply to everyday work. For each requirement, consider when it applies, who is responsible and what a safe outcome looks like. If anything is unclear, ask your supervisor before starting the task.",
    workplaceExamples: ["Before a shift, a team checks which requirements apply to the task they are about to start."],
    keyTakeaways: ["Check which requirements apply before you start.", "Ask your supervisor when something is unclear."],
    estimatedMinutes: 6,
    objectives: ["Apply the policy requirements to daily tasks"],
    order: existing + i + 1,
    status: "AI_GENERATED" as const,
    sourceDocumentId: document.id,
    sourceSection: "Policy",
    sourceExcerpt: quoteSourcePassage(text, 9 + i, "Employees must follow site-specific emergency procedures and safety protocols."),
  }));
}

function extraQuizQuestions(document: PolicyDocumentMetadata, text: string, existing: number): QuizQuestion[] {
  return Array.from({ length: extraCount("quizQuestions", existing) }, (_, i) => ({
    id: createBaseId("quiz"),
    question: `How should policy requirement ${i + 1} be treated?`,
    options: ["Followed exactly as written", "Treated as optional guidance", "Applied only during audits", "Applied only by managers"],
    correctAnswer: "Followed exactly as written",
    explanation: "Policy requirements apply to everyone they cover, every time.",
    difficulty: "Easy" as const,
    xpReward: 40,
    status: "AI_GENERATED" as const,
    sourceDocumentId: document.id,
    sourceSection: "Policy",
    sourceExcerpt: quoteSourcePassage(text, 11 + i, "Employees must follow site-specific emergency procedures and safety protocols."),
  }));
}

function extraScenarios(document: PolicyDocumentMetadata, text: string, existing: number): ScenarioChallenge[] {
  return Array.from({ length: extraCount("scenarios", existing) }, (_, i) => ({
    id: createBaseId("scenario"),
    title: `A colleague asks you to skip a step, case ${i + 1}`,
    situation: "A colleague under time pressure suggests skipping a step the policy requires.",
    options: ["Skip the step to save time", "Follow the policy and raise the concern with a supervisor", "Let the colleague decide", "Do the step later"],
    correctResponse: "Follow the policy and raise the concern with a supervisor",
    explanation: "Time pressure never removes a policy requirement; concerns go to a supervisor.",
    consequences: [
      { option: "Skip the step to save time", consequence: "The risk the step controls is left in place and someone could be hurt." },
      { option: "Follow the policy and raise the concern with a supervisor", consequence: "The work is done safely and the pressure is dealt with by the right person." },
      { option: "Let the colleague decide", consequence: "The requirement may be missed and nobody takes responsibility for it." },
      { option: "Do the step later", consequence: "The work starts without the protection the step provides." },
    ],
    learningObjective: "Follow policy requirements under time pressure.",
    xpReward: 120,
    status: "AI_GENERATED" as const,
    sourceDocumentId: document.id,
    sourceSection: "Policy",
    sourceExcerpt: quoteSourcePassage(text, 17 + i, "Employees must follow site-specific emergency procedures and safety protocols."),
  }));
}

function extraFlashcards(document: PolicyDocumentMetadata, text: string, existing: number): FlashcardItem[] {
  return Array.from({ length: extraCount("flashcards", existing) }, (_, i) => ({
    id: createBaseId("flashcard"),
    front: `What does policy requirement ${i + 1} expect of you?`,
    back: `To follow cited requirement ${i + 1} exactly as written.`,
    category: "Policy",
    difficulty: "Easy" as const,
    status: "AI_GENERATED" as const,
    sourceDocumentId: document.id,
    sourceSection: "Policy",
    sourceExcerpt: quoteSourcePassage(text, 19 + i, "Employees must follow site-specific emergency procedures and safety protocols."),
  }));
}

/** Extra key rules restate their own cited sentence, so each shares its key words with its excerpt. */
function extraKeyRules(document: PolicyDocumentMetadata, text: string, existing: number): KeyRule[] {
  return Array.from({ length: extraCount("keyRules", existing) }, (_, i) => {
    const excerpt = quoteSourcePassage(text, 27 + i, "Employees must follow site-specific emergency procedures and safety protocols.");
    return {
      id: createBaseId("rule"),
      rule: `Follow this requirement: ${excerpt}`,
      category: "Policy",
      status: "AI_GENERATED" as const,
      sourceDocumentId: document.id,
      sourceSection: "Policy",
      sourceExcerpt: excerpt,
    };
  });
}

export class MockAIProvider implements AIProvider {
  async analyzePolicy(document: PolicyDocumentMetadata, text: string): Promise<AiProviderResponse<PolicyAnalysis>> {
    return {
      success: true,
      data: {
        documentId: document.id,
        pagesAnalyzed: document.pages,
        topics: ["Emergency response", "Hazard reporting", "PPE"],
        estimatedReadingTimeMinutes: Math.max(5, Math.ceil(text.split(/\s+/).length / 220)),
        majorSections: ["Overview", "Procedures", "Escalation"],
        sentiment: "Neutral",
        potentialAmbiguities: ["Clarify escalation threshold for repeated hazards."],
        potentialSafetySensitiveStatements: ["Never block emergency exits."],
        learningObjectives: [
          "Explain the core safety requirements in the policy.",
          "Identify workplace hazards and appropriate reporting steps.",
          "Describe correct emergency response behaviours.",
        ],
        hazards: ["Blocked emergency exits", "Unreported workplace hazards"],
        status: "AI_GENERATED",
      },
    };
  }

  async generateSummary(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, _text: string): Promise<AiProviderResponse<PolicySummary>> {
    return {
      success: true,
      data: {
        id: createBaseId("summary"),
        sourceDocumentId: document.id,
        title: `${document.name.replace(/\.[^.]+$/, "")} summary`,
        summary: `A structured summary of the ${document.name} for training purposes. The policy focuses on safety compliance, hazard prevention, and emergency response awareness.`,
        keyPoints: [
          "Employees must follow site-specific emergency procedures.",
          "Report hazards immediately and keep exits clear.",
          "Use PPE and attend all required drills.",
        ],
        warnings: [
          "Failure to follow the policy can result in safety incidents.",
          "Do not bypass emergency equipment or alarms.",
        ],
        status: "AI_GENERATED",
      },
    };
  }

  async generateLearningObjectives(_document: PolicyDocumentMetadata, analysis: PolicyAnalysis, _text: string): Promise<AiProviderResponse<string[]>> {
    return learningObjectivesFromAnalysis(analysis);
  }

  async generateLessons(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<LearningModule[]>> {
    const items: LearningModule[] = [
        {
          id: createBaseId("lesson"),
          title: "Policy overview and purpose",
          description: "Introduce the safety policy and explain why it exists.",
          content: "This policy sets out the safety rules that apply to everyone on site. It explains why the rules exist, who they apply to and what is expected of each employee. Following it protects you, your colleagues and visitors, and non-compliance can lead to serious incidents.",
          workplaceExamples: ["A new starter asks which rules apply to them and is shown the policy before beginning work."],
          keyTakeaways: ["The policy applies to everyone on site.", "Ask if you are unsure what it requires of you."],
          estimatedMinutes: 8,
          objectives: ["Define the policy scope", "Recognise why compliance matters"],
          order: 1,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 1",
          sourceExcerpt: quoteSourcePassage(text, 0, "Employees must follow site-specific emergency procedures and safety protocols."),
        },
        {
          id: createBaseId("lesson"),
          title: "Hazard identification and reporting",
          description: "Review how to identify common hazards and report them correctly.",
          content: "A hazard is anything that could cause harm, such as a blocked exit, a spill or damaged equipment. When you identify a hazard, make the area safe if you can do so without risk, then report it to your supervisor straight away using the site reporting procedure. Never assume someone else has already reported it.",
          workplaceExamples: ["A spill is noticed near a walkway, so the area is kept clear and the supervisor is told."],
          keyTakeaways: ["Report hazards straight away.", "Do not leave a hazard for someone else to report."],
          estimatedMinutes: 10,
          objectives: ["Identify hazards", "Report issues quickly"],
          order: 2,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 2",
          sourceExcerpt: quoteSourcePassage(text, 1, "Report all safety hazards immediately upon identification."),
        },
    ];
    return { success: true, data: [...items, ...extraLessons(document, text, items.length)] };
  }

  async generateQuiz(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<QuizQuestion[]>> {
    const items: QuizQuestion[] = [
        {
          id: createBaseId("quiz"),
          question: "What should you do if you find a blocked emergency exit?",
          options: ["Ignore it", "Report it immediately", "Wait until end of shift", "Move it yourself"],
          correctAnswer: "Report it immediately",
          explanation: "Blocked exits must be reported immediately so they can be cleared safely.",
          difficulty: "Easy",
          xpReward: 60,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 4.2",
          sourceExcerpt: quoteSourcePassage(text, 2, "Blocked exits must be reported immediately so they can be cleared safely."),
        },
        {
          id: createBaseId("quiz"),
          question: "Which action is required before starting hot work?",
          options: ["Check PPE", "Notify supervisor", "Confirm permit", "All of the above"],
          correctAnswer: "All of the above",
          explanation: "Hot work requires PPE, supervisor awareness, and an approved permit.",
          difficulty: "Medium",
          xpReward: 80,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 5.1",
          sourceExcerpt: quoteSourcePassage(text, 3, "Hot work requires a permit, supervisor approval, and appropriate PPE."),
        },
    ];
    return { success: true, data: [...items, ...extraQuizQuestions(document, text, items.length)] };
  }

  async generateScenarios(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<ScenarioChallenge[]>> {
    const items: ScenarioChallenge[] = [
        {
          id: createBaseId("scenario"),
          title: "Emergency exit blocked during a shift",
          situation: "A pallet is blocking the emergency exit during handover with several people nearby.",
          options: ["Ignore it", "Move it immediately", "Report and alert supervisor", "Wait for end of shift"],
          correctResponse: "Report and alert supervisor",
          explanation: "The correct choice protects people and brings the issue to a responsible authority.",
          consequences: [
            { option: "Ignore it", consequence: "People could be trapped if they need to leave quickly." },
            { option: "Move it immediately", consequence: "The exit may be cleared, but someone could be injured moving it and the cause is not dealt with." },
            { option: "Report and alert supervisor", consequence: "People nearby are warned and the exit is cleared safely." },
            { option: "Wait for end of shift", consequence: "The exit stays unusable for the rest of the shift." },
          ],
          learningObjective: "Respond safely to blocked exits.",
          xpReward: 180,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 4.2",
          sourceExcerpt: quoteSourcePassage(text, 4, "Emergency exits must never be blocked and must remain accessible at all times."),
        },
    ];
    return { success: true, data: [...items, ...extraScenarios(document, text, items.length)] };
  }

  async generateFlashcards(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<FlashcardItem[]>> {
    const items: FlashcardItem[] = [
        {
          id: createBaseId("flashcard"),
          front: "When do you need to report a hazard?",
          back: "Immediately, as soon as it is identified.",
          category: "Reporting",
          difficulty: "Easy",
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 2",
          sourceExcerpt: quoteSourcePassage(text, 5, "Report hazards immediately as soon as they are identified."),
        },
        {
          id: createBaseId("flashcard"),
          front: "What should you never do with emergency equipment?",
          back: "Do not bypass, disable, or block emergency equipment.",
          category: "Emergency Response",
          difficulty: "Medium",
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 4",
          sourceExcerpt: quoteSourcePassage(text, 6, "Never bypass, disable, or interfere with emergency equipment or alarms."),
        },
    ];
    return { success: true, data: [...items, ...extraFlashcards(document, text, items.length)] };
  }

  async generateKeyRules(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<KeyRule[]>> {
    const items: KeyRule[] = [
        {
          id: createBaseId("rule"),
          rule: "Report all safety hazards immediately.",
          category: "Reporting",
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 2",
          sourceExcerpt: quoteSupportingPassage(text, "Report all safety hazards immediately.", 7, "Report all safety hazards to your supervisor immediately upon identification."),
        },
        {
          id: createBaseId("rule"),
          rule: "Keep emergency exits clear at all times.",
          category: "Emergency Response",
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: "Section 4.2",
          sourceExcerpt: quoteSupportingPassage(text, "Keep emergency exits clear at all times.", 8, "Emergency exits must remain unobstructed and accessible at all times."),
        },
    ];
    return { success: true, data: [...items, ...extraKeyRules(document, text, items.length)] };
  }

  async validateContentGrounding(document: PolicyDocumentMetadata, text: string, _generatedPayload: unknown): Promise<AiProviderResponse<ContentGroundingResult>> {
    return {
      success: true,
      data: {
        grounded: true,
        confidence: 0.82,
        issues: analysisIssuesFromText(text),
        sourceReferences: [
          {
            sourceDocumentId: document.id,
            sourceSection: "Section 1",
            sourcePage: 1,
            sourceExcerpt: text.slice(0, 180),
            sourceReference: `${document.name} Section 1`,
          },
        ],
      },
    };
  }

  async generateRiskInsight(context: EmployeeRiskContext): Promise<AiProviderResponse<RiskInsight>> {
    const level = context.riskLevel.toLowerCase();
    return {
      success: true,
      data: {
        narrative: `${context.employeeName} has completed ${context.currentProgress}% of ${context.campaignName} with ${context.daysRemaining} days remaining and ${context.missedMissions} missed mission(s), resulting in a ${level} risk classification.`,
        topRecommendation: context.riskLevel === "CRITICAL"
          ? `Escalate immediately to ${context.employeeName}'s manager and assign a dedicated catch-up session today.`
          : `Send a personalised reminder to ${context.employeeName} and monitor progress over the next 24 hours.`,
        urgencyReason: `At the current pace, ${context.employeeName} is unlikely to complete ${context.campaignName} before the deadline, risking a compliance gap.`,
        confidence: 0.78,
      },
    };
  }
}

function analysisIssuesFromText(text: string) {
  if (text.toLowerCase().includes("may")) {
    return [{ message: "Ambiguous language detected in source policy.", severity: "warning" as const, category: "ambiguity" as const }];
  }

  return [];
}
