/**
 * Realistic OpenAI Responses API fixtures for the provider output contract.
 *
 * POLICY_SOURCE_TEXT is the stored policy document. Every `sourceExcerpt` in
 * the valid fixtures is copied verbatim from it, while every generated field
 * (description, content, explanation, back, ...) is deliberately worded so it
 * does NOT appear in the source. Tests can therefore tell a genuine excerpt
 * check apart from one that compares the model's output with itself.
 */

export const POLICY_DOCUMENT_ID = "doc-fire-001";
export const POLICY_TITLE = "Fire Safety and Emergency Evacuation Policy";

export const POLICY_SOURCE_TEXT = `Fire Safety and Emergency Evacuation Policy

1. Purpose and Scope
This policy applies to all employees, contractors and visitors at every company site. Its purpose is to prevent fires and to make sure everyone can leave a building safely in an emergency.

2. Hazard Reporting
Any fire hazard must be reported to the shift supervisor before the end of the current task. Employees must not attempt to repair electrical faults themselves.

3. Emergency Exits
Emergency exits and escape routes must be kept clear of stock, pallets and waste at all times. Fire doors must never be wedged open.

4. Evacuation Procedure
When the fire alarm sounds, stop work immediately and leave by the nearest safe exit. Do not use lifts during an evacuation. Report to your designated assembly point and wait for the roll call.

5. Hot Work
Hot work may only start once a hot work permit has been signed by the site safety officer. A fire watch must remain in the area for 60 minutes after hot work ends.`;

export const EXCERPTS = {
  scope: "This policy applies to all employees, contractors and visitors at every company site.",
  hazardReporting: "Any fire hazard must be reported to the shift supervisor before the end of the current task.",
  exitsClear: "Emergency exits and escape routes must be kept clear of stock, pallets and waste at all times.",
  fireDoors: "Emergency exits and escape routes must be kept clear of stock, pallets and waste at all times. Fire doors must never be wedged open.",
  alarm: "When the fire alarm sounds, stop work immediately and leave by the nearest safe exit.",
  lifts: "Do not use lifts during an evacuation. Report to your designated assembly point and wait for the roll call.",
  hotWorkPermit: "Hot work may only start once a hot work permit has been signed by the site safety officer.",
  fireWatch: "A fire watch must remain in the area for 60 minutes after hot work ends.",
} as const;

function ref(section: string, excerpt: string) {
  return {
    sourceDocumentId: POLICY_DOCUMENT_ID,
    sourceSection: section,
    sourcePage: null,
    sourceExcerpt: excerpt,
    sourceReference: `${POLICY_TITLE} - ${section}`,
  };
}

export const validPolicyAnalysisOutput = {
  title: POLICY_TITLE,
  summary: "Sets out how employees prevent fires, report fire hazards and evacuate safely.",
  topics: ["Hazard reporting", "Emergency exits", "Evacuation", "Hot work"],
  learningObjectives: ["Report fire hazards correctly", "Evacuate safely when the alarm sounds"],
  keyRules: ["Report fire hazards before finishing the task", "Keep exits clear"],
  riskAreas: ["Blocked escape routes", "Unsupervised hot work"],
  importantWarnings: [EXCERPTS.fireDoors, EXCERPTS.lifts],
  sections: ["1. Purpose and Scope", "2. Hazard Reporting", "3. Emergency Exits", "4. Evacuation Procedure", "5. Hot Work"],
  ambiguities: [],
};

export const validSummaryOutput = {
  shortSummary: "Everyone on site shares responsibility for preventing fires and getting out safely when the alarm goes off.",
  keyTakeaways: [
    "Tell your shift supervisor about fire hazards straight away.",
    "Keep escape routes free of obstructions.",
    "Leave by the closest safe exit when you hear the alarm.",
  ],
  importantWarnings: ["Wedging fire doors or using lifts in an evacuation puts lives at risk."],
};

export const validLessonListOutput = {
  lessons: [
    {
      id: "lesson-1",
      title: "Spotting and reporting fire hazards",
      description: "Learn what counts as a fire hazard and who to tell.",
      content:
        "Fire hazards include overloaded sockets, damaged cables, flammable waste and anything blocking an escape route. " +
        "As soon as you notice one, tell your shift supervisor so it can be dealt with before you move on. " +
        "Electrical faults are a specialist job: leave the repair to a qualified electrician and keep others away from the area.",
      estimatedMinutes: 8,
      workplaceExamples: ["A cleaner sees a damaged cable and tells the shift supervisor before carrying on."],
      keyTakeaways: ["Tell your supervisor about hazards straight away.","Leave electrical repairs to a specialist."],
      learningObjectives: ["Recognise common fire hazards", "Know who to report a hazard to"],
      order: 1,
      sourceReferences: [ref("2. Hazard Reporting", EXCERPTS.hazardReporting)],
      status: "AI_GENERATED",
    },
    {
      id: "lesson-2",
      title: "Evacuating safely",
      description: "Walk through what to do from the moment the alarm sounds.",
      content:
        "The alarm means everyone leaves, whatever they are doing. Put down your work, head for the closest exit that is safe to use and take the stairs. " +
        "Once outside, go to your assembly point and stay there until your name has been checked off, so wardens know nobody is left inside.",
      estimatedMinutes: 10,
      workplaceExamples: ["The alarm sounds during a stock count, so the team stops and takes the stairs."],
      keyTakeaways: ["Leave at once by the closest safe exit.","Wait at the assembly point for the roll call."],
      learningObjectives: ["Follow the evacuation procedure"],
      order: 2,
      sourceReferences: [ref("4. Evacuation Procedure", EXCERPTS.alarm)],
      status: "AI_GENERATED",
    },
    // Stage 2C: lessons 3-4 bring the list to the approved minimum of 4.
    {
      id: "lesson-3",
      title: "Keeping escape routes usable",
      description: "Why corridors and exit doors must stay free of obstructions.",
      content:
        "An escape route only works if people can move along it quickly in smoke or darkness. " +
        "Deliveries, empty boxes and rubbish left in a corridor can trap people, so clear them as soon as you see them and tell your supervisor. " +
        "Fire doors slow the spread of smoke and flames, which is why they are kept shut and never held back with a wedge.",
      estimatedMinutes: 7,
      workplaceExamples: ["A delivery is left in a corridor, so it is moved before the shift starts."],
      keyTakeaways: ["Clear escape routes as soon as they are blocked.","Never hold a fire door open."],
      learningObjectives: ["Keep escape routes free of obstructions"],
      order: 3,
      sourceReferences: [ref("3. Emergency Exits", EXCERPTS.exitsClear)],
      status: "AI_GENERATED",
    },
    {
      id: "lesson-4",
      title: "Controlling hot work",
      description: "How permits and fire watches keep welding and cutting safe.",
      content:
        "Welding, grinding and cutting throw sparks that can smoulder unseen. " +
        "Before any of this work begins, the site safety officer has to sign a permit for it. " +
        "When the job is finished, someone stays behind for a full hour to watch for anything that has started to burn.",
      estimatedMinutes: 9,
      workplaceExamples: ["A contractor waits for the signed permit before welding a bracket."],
      keyTakeaways: ["No permit, no hot work.","Someone watches the area for an hour afterwards."],
      learningObjectives: ["Know when hot work may start", "Understand the purpose of a fire watch"],
      order: 4,
      sourceReferences: [ref("5. Hot Work", EXCERPTS.hotWorkPermit)],
      status: "AI_GENERATED",
    },
  ],
};

export const validQuizListOutput = {
  quizQuestions: [
    {
      id: "quiz-1",
      question: "You notice a frayed cable on a workbench. What should you do?",
      options: ["Fix it with tape", "Tell your shift supervisor", "Ignore it until the weekly inspection", "Unplug it and carry on"],
      correctAnswer: "Tell your shift supervisor",
      explanation: "Hazards go to the supervisor, and staff should never attempt electrical repairs on their own.",
      difficulty: "Easy",
      xpReward: 50,
      sourceReference: ref("2. Hazard Reporting", EXCERPTS.hazardReporting),
      status: "AI_GENERATED",
    },
    {
      id: "quiz-2",
      question: "When can hot work begin?",
      options: ["Whenever the job is urgent", "After the site safety officer signs a permit", "After lunch", "Once a colleague agrees"],
      correctAnswer: "After the site safety officer signs a permit",
      explanation: "A signed permit from the safety officer is the only thing that authorises welding or cutting to start.",
      difficulty: "Medium",
      xpReward: 75,
      sourceReference: ref("5. Hot Work", EXCERPTS.hotWorkPermit),
      status: "AI_GENERATED",
    },
    // Stage 2C: questions 3-8 bring the list to the approved minimum of 8.
    ...([
      ["Who does the fire safety policy cover?", ["Office staff only", "Employees, contractors and visitors", "Managers only", "Night shift only"], "Employees, contractors and visitors", "Everyone on any company site is covered, not just permanent staff.", "1. Purpose and Scope", EXCERPTS.scope],
      ["A pallet has been left in an escape route. Is that acceptable for a short time?", ["Yes, for up to an hour", "Yes, if it is labelled", "No, escape routes stay clear at all times", "Only during deliveries"], "No, escape routes stay clear at all times", "There is no grace period: obstructions in escape routes have to go straight away.", "3. Emergency Exits", EXCERPTS.exitsClear],
      ["What do you do first when the fire alarm sounds?", ["Finish your current task", "Stop work and head for the nearest safe exit", "Phone your manager", "Collect your belongings"], "Stop work and head for the nearest safe exit", "Leaving immediately matters more than anything you are working on.", "4. Evacuation Procedure", EXCERPTS.alarm],
      ["Where should you go once you are out of the building?", ["The car park exit", "Your designated assembly point", "Home", "The reception desk"], "Your designated assembly point", "Wardens can only confirm everyone is out if people gather where the roll call happens.", "4. Evacuation Procedure", EXCERPTS.lifts],
      ["How long must the fire watch continue after hot work?", ["10 minutes", "30 minutes", "60 minutes", "Until the next shift"], "60 minutes", "Smouldering material can ignite well after the sparks stop, so the watch lasts an hour.", "5. Hot Work", EXCERPTS.fireWatch],
      ["Is it ever acceptable to wedge a fire door open?", ["Yes, on hot days", "Yes, when carrying stock", "No, never", "Only with a supervisor's permission"], "No, never", "A wedged fire door lets smoke and flames spread through the building.", "3. Emergency Exits", EXCERPTS.fireDoors],
    ] as const).map(([question, options, correctAnswer, explanation, section, excerpt], index) => ({
      id: `quiz-${index + 3}`,
      question,
      options: [...options],
      correctAnswer,
      explanation,
      difficulty: "Easy" as const,
      xpReward: 40,
      sourceReference: ref(section, excerpt),
      status: "AI_GENERATED" as const,
    })),
  ],
};

export const validScenarioListOutput = {
  scenarios: [
    {
      id: "scenario-1",
      title: "Pallets in the corridor",
      situation: "A delivery has been stacked in the corridor leading to the rear exit just before a busy shift.",
      options: ["Leave it for the night shift", "Get the corridor cleared and tell the supervisor", "Squeeze past it", "Prop the fire door open for more room"],
      correctResponse: "Get the corridor cleared and tell the supervisor",
      explanation: "An obstructed escape route could trap people in a fire, so it has to be cleared straight away.",
      consequences: [{"option":"Leave it for the night shift","consequence":"People could be trapped if a fire starts first."},{"option":"Get the corridor cleared and tell the supervisor","consequence":"Everyone keeps a usable way out."},{"option":"Squeeze past it","consequence":"The route stays blocked for anyone leaving in a hurry."},{"option":"Prop the fire door open for more room","consequence":"Smoke could spread through the building."}],
      learningObjective: "Keep escape routes usable at all times.",
      sourceReference: ref("3. Emergency Exits", EXCERPTS.exitsClear),
      xpReward: 150,
      status: "AI_GENERATED",
    },
    // Stage 2C: scenarios 2-3 bring the list to the approved minimum of 3.
    {
      id: "scenario-2",
      title: "The welder is ready early",
      situation: "A contractor wants to start welding a bracket before the safety officer has arrived to sign anything.",
      options: ["Let them start and get the paperwork later", "Wait until the permit has been signed", "Start but keep an extinguisher nearby", "Ask a colleague to approve it"],
      correctResponse: "Wait until the permit has been signed",
      explanation: "Without the safety officer's signature, no hot work is authorised, however small the job.",
      consequences: [{"option":"Let them start and get the paperwork later","consequence":"Sparks could start a fire that nobody is prepared for."},{"option":"Wait until the permit has been signed","consequence":"The work starts with the right checks in place."},{"option":"Start but keep an extinguisher nearby","consequence":"The checks behind the permit have still been missed."},{"option":"Ask a colleague to approve it","consequence":"The work is still not authorised."}],
      learningObjective: "Never start hot work without a signed permit.",
      sourceReference: ref("5. Hot Work", EXCERPTS.hotWorkPermit),
      xpReward: 150,
      status: "AI_GENERATED",
    },
    {
      id: "scenario-3",
      title: "Alarm during a stock count",
      situation: "The alarm goes off while you are halfway through counting stock on the third floor.",
      options: ["Finish the count first", "Take the lift down quickly", "Leave by the stairs and go to the assembly point", "Wait to see if it is a drill"],
      correctResponse: "Leave by the stairs and go to the assembly point",
      explanation: "Lifts are not used during an evacuation, and everyone must be accounted for at the assembly point.",
      consequences: [{"option":"Finish the count first","consequence":"You could lose the time you need to get out."},{"option":"Take the lift down quickly","consequence":"You could be stuck in the lift."},{"option":"Leave by the stairs and go to the assembly point","consequence":"You get out and can be accounted for."},{"option":"Wait to see if it is a drill","consequence":"A real emergency could reach you first."}],
      learningObjective: "Evacuate correctly whenever the alarm sounds.",
      sourceReference: ref("4. Evacuation Procedure", EXCERPTS.lifts),
      xpReward: 150,
      status: "AI_GENERATED",
    },
  ],
};

export const validFlashcardListOutput = {
  flashcards: [
    {
      id: "flashcard-1",
      front: "Can you take the lift when the building is being evacuated?",
      back: "No - always take the stairs.",
      category: "Evacuation",
      difficulty: "Easy",
      sourceReference: ref("4. Evacuation Procedure", EXCERPTS.lifts),
      status: "AI_GENERATED",
    },
    {
      id: "flashcard-2",
      front: "How long does the fire watch stay after hot work?",
      back: "One full hour after the work stops.",
      category: "Hot Work",
      difficulty: "Medium",
      sourceReference: ref("5. Hot Work", EXCERPTS.fireWatch),
      status: "AI_GENERATED",
    },
    // Stage 2C: flashcards 3-10 bring the list to the approved minimum of 10.
    ...([
      ["Who must follow the fire safety policy?", "Every employee, contractor and visitor on site.", "Scope", "1. Purpose and Scope", EXCERPTS.scope],
      ["Who do you tell about a fire hazard?", "Your shift supervisor.", "Hazard Reporting", "2. Hazard Reporting", EXCERPTS.hazardReporting],
      ["When must a fire hazard be reported?", "Before you finish the task you are on.", "Hazard Reporting", "2. Hazard Reporting", EXCERPTS.hazardReporting],
      ["What must never be left in escape routes?", "Stock, pallets or waste.", "Emergency Exits", "3. Emergency Exits", EXCERPTS.exitsClear],
      ["May a fire door be wedged open?", "No, not under any circumstances.", "Emergency Exits", "3. Emergency Exits", EXCERPTS.fireDoors],
      ["What is the first thing to do when the alarm sounds?", "Stop working and get out by the closest safe exit.", "Evacuation", "4. Evacuation Procedure", EXCERPTS.alarm],
      ["Where do you wait after evacuating?", "At your assembly point, until the roll call.", "Evacuation", "4. Evacuation Procedure", EXCERPTS.lifts],
      ["Who signs a hot work permit?", "Only the person responsible for site safety.", "Hot Work", "5. Hot Work", EXCERPTS.hotWorkPermit],
    ] as const).map(([front, back, category, section, excerpt], index) => ({
      id: `flashcard-${index + 3}`,
      front,
      back,
      category,
      difficulty: "Easy" as const,
      sourceReference: ref(section, excerpt),
      status: "AI_GENERATED" as const,
    })),
  ],
};

export const validKeyRuleListOutput = {
  keyRules: [
    {
      id: "rule-1",
      rule: "Keep every fire door shut; never prop it.",
      category: "Emergency Exits",
      sourceReference: ref("3. Emergency Exits", EXCERPTS.fireDoors),
      status: "AI_GENERATED",
    },
    {
      id: "rule-2",
      rule: "Take the stairs, not the lift, when leaving the building in an emergency.",
      category: "Evacuation",
      sourceReference: ref("4. Evacuation Procedure", EXCERPTS.lifts),
      status: "AI_GENERATED",
    },
    {
      id: "rule-3",
      rule: "Get a signed permit from the safety officer before any welding or cutting.",
      category: "Hot Work",
      sourceReference: ref("5. Hot Work", EXCERPTS.hotWorkPermit),
      status: "AI_GENERATED",
    },
    // Stage 2C: rules 4-8 bring the list to the approved minimum of 8. Each rule shares its key
    // words with its excerpt (validateKeyRuleEvidenceRelevance).
    ...([
      ["Report every fire hazard to your shift supervisor before you finish the task.", "Hazard Reporting", "2. Hazard Reporting", EXCERPTS.hazardReporting],
      ["Keep escape routes free of stock, pallets and waste.", "Emergency Exits", "3. Emergency Exits", EXCERPTS.exitsClear],
      ["Stop work and leave by the nearest safe exit as soon as the fire alarm sounds.", "Evacuation", "4. Evacuation Procedure", EXCERPTS.alarm],
      ["Keep a fire watch in the area for 60 minutes after hot work.", "Hot Work", "5. Hot Work", EXCERPTS.fireWatch],
      ["Remember the policy covers employees, contractors and visitors at every site.", "Scope", "1. Purpose and Scope", EXCERPTS.scope],
    ] as const).map(([rule, category, section, excerpt], index) => ({
      id: `rule-${index + 4}`,
      rule,
      category,
      sourceReference: ref(section, excerpt),
      status: "AI_GENERATED" as const,
    })),
  ],
};

export const validGroundingOutput = {
  grounded: true,
  confidence: 0.91,
  issues: [],
  sourceReferences: [ref("1. Purpose and Scope", EXCERPTS.scope)],
};

/**
 * PROMPT_VERSION 1.7: every grounding issue the provider returns carries a location. A neutral one for
 * tests that do not test locations: the package as a whole (no item id, no field).
 */
export const PACKAGE_GROUNDING_LOCATION = { section: "package", itemId: null, field: null } as const;

/** A grounding issue as the provider returns it (1.7), located at `location` (default: the whole package). */
export function groundingIssue(
  severity: "warning" | "error",
  category: string,
  message = "An issue the model reported.",
  location: Record<string, unknown> = PACKAGE_GROUNDING_LOCATION,
) {
  return { message, severity, category, location };
}

export const validRiskInsightOutput = {
  narrative: "The employee has completed 20% of the campaign with 3 days remaining and 2 missed missions.",
  topRecommendation: "Schedule a catch-up session today.",
  urgencyReason: "At this pace the campaign will not be completed before the deadline.",
  confidence: 0.8,
};

/** Valid output for each strict output format, keyed by the format name sent to the API. */
export const VALID_OUTPUT_BY_FORMAT: Record<string, unknown> = {
  policy_analysis: validPolicyAnalysisOutput,
  policy_summary: validSummaryOutput,
  lesson_list: validLessonListOutput,
  quiz_question_list: validQuizListOutput,
  scenario_list: validScenarioListOutput,
  flashcard_list: validFlashcardListOutput,
  key_rule_list: validKeyRuleListOutput,
  content_grounding_result: validGroundingOutput,
  risk_insight: validRiskInsightOutput,
};

// ---------------------------------------------------------------------------
// Invalid outputs
// ---------------------------------------------------------------------------

/** Returns a shallow copy of `value` without `key`. */
export function withoutKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

/** The shape the pre-C1 prompts asked for: a bare array at the root. */
export const legacyBareArrayLessonsOutput = validLessonListOutput.lessons;

export const lessonsWrongRootKeyOutput = { modules: validLessonListOutput.lessons };

export const emptyLessonListOutput = { lessons: [] };

export const lessonsMissingContentOutput = {
  lessons: validLessonListOutput.lessons.map((lesson) => withoutKey(lesson, "content")),
};

export const lessonsMissingSourceExcerptOutput = {
  lessons: validLessonListOutput.lessons.map((lesson) => ({
    ...lesson,
    sourceReferences: lesson.sourceReferences.map((reference) => withoutKey(reference, "sourceExcerpt")),
  })),
};

export const quizInvalidDifficultyOutput = {
  quizQuestions: validQuizListOutput.quizQuestions.map((question) => ({ ...question, difficulty: "Trivial" })),
};

export const scenarioXpOutOfRangeOutput = {
  scenarios: validScenarioListOutput.scenarios.map((scenario) => ({ ...scenario, xpReward: 5000 })),
};

export const flashcardsMissingSourceReferenceOutput = {
  flashcards: validFlashcardListOutput.flashcards.map((card) => withoutKey(card, "sourceReference")),
};

export const keyRulesBareArrayOutput = validKeyRuleListOutput.keyRules;

export const keyRulesWrongRootKeyOutput = { rules: validKeyRuleListOutput.keyRules };

export const emptyKeyRuleListOutput = { keyRules: [] };

export const keyRulesMissingSourceReferenceOutput = {
  keyRules: validKeyRuleListOutput.keyRules.map((rule) => withoutKey(rule, "sourceReference")),
};

export const keyRulesMissingSourceExcerptOutput = {
  keyRules: validKeyRuleListOutput.keyRules.map((rule) => ({
    ...rule,
    sourceReference: withoutKey(rule.sourceReference, "sourceExcerpt"),
  })),
};

export const keyRulesEmptyRuleOutput = {
  keyRules: validKeyRuleListOutput.keyRules.map((rule) => ({ ...rule, rule: "" })),
};

/** Passes the schema, but the second key-rule excerpt is a paraphrase that is not in the source. */
export const keyRuleParaphrasedExcerptOutput = {
  keyRules: validKeyRuleListOutput.keyRules.map((rule, index) =>
    index === 1
      ? { ...rule, sourceReference: { ...rule.sourceReference, sourceExcerpt: "Lifts should not be used if the building is being evacuated." } }
      : rule,
  ),
};

/** Passes the schema, but the first excerpt is a fabricated "policy" sentence the document never contains. */
export const keyRuleFabricatedExcerptOutput = {
  keyRules: validKeyRuleListOutput.keyRules.map((rule, index) =>
    index === 0
      ? { ...rule, sourceReference: { ...rule.sourceReference, sourceExcerpt: "Fire doors are inspected by the facilities team every Monday." } }
      : rule,
  ),
};

/**
 * Passes the schema, but the first quiz excerpt is a paraphrase that does not
 * appear in POLICY_SOURCE_TEXT, so deterministic excerpt verification must fail.
 */
export const quizParaphrasedExcerptOutput = {
  quizQuestions: validQuizListOutput.quizQuestions.map((question, index) =>
    index === 0
      ? { ...question, sourceReference: { ...question.sourceReference, sourceExcerpt: "Fire hazards should be passed on to a supervisor quickly." } }
      : question,
  ),
};

export const MALFORMED_JSON_OUTPUT_TEXT = '{"lessons": [{"id": "lesson-1", "title": "Spotting';

/** Wraps a payload in the shape returned by `client.responses.create`. */
export function responsesApiResult(payload: unknown, outputText = JSON.stringify(payload)) {
  return {
    id: "resp_fixture",
    object: "response",
    status: "completed",
    model: "gpt-4.1-mini-2025-04-14",
    output_text: outputText,
    usage: { input_tokens: 1200, output_tokens: 800, total_tokens: 2000 },
  };
}
