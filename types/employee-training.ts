/**
 * Employee Integration Phase 1: the only shapes the employee training read service returns.
 *
 * Every field here is safe to show to the employee. Quiz and scenario items deliberately carry no
 * answer-key, feedback, XP, source or provenance field: those columns are never selected
 * (services/employee/training-read.service.ts), and services/employee/answer-key-boundary.test.ts
 * fails if one of their names appears in this file.
 */

export type EmployeeActivityType = "lesson" | "quiz" | "scenario";

export type EmployeeContext = Readonly<{
  profileId: string;
  companyId: string;
}>;

export type TodayTask = Readonly<{
  missionId: string;
  type: EmployeeActivityType;
  title: string;
  /** From daily_missions.estimated_minutes; null when the database has none (quiz and scenario missions). */
  estimatedMinutes: number | null;
  href: string;
}>;

export type TodayTaskResult =
  | Readonly<{
      state: "ok";
      task: TodayTask;
      /**
       * campaign_participants.completion_percentage of the task's campaign, unchanged. The one value
       * behind both the progress indicator and the compliance figure.
       */
      completionPercentage: number;
      certificateIssued: boolean;
    }>
  | Readonly<{
      state: "empty";
      /**
       * Phase 2: when the employee has a published campaign but nothing left to do, that campaign's
       * campaign_participants.completion_percentage, unchanged (the most recently published one when
       * there are several). null when there is no published campaign: no percentage is invented.
       */
      completionPercentage: number | null;
      certificateIssued: boolean;
    }>;

/**
 * Phase 6: what a completed activity page may show about XP, read from the database after completion
 * (services/employee/training-read.service.ts). Each value is null when it cannot be verified.
 */
export type CompletionXpValues = Readonly<{
  /** daily_missions.xp_reward, only when it is exactly the activity's fixed award. */
  xpEarned: number | null;
  /** employee_xp.total_xp as currently stored; null when there is no row. Never summed from missions. */
  totalXp: number | null;
}>;

export type LessonView = Readonly<{
  missionId: string;
  title: string;
  description: string | null;
  /** Plain text. Render it as text, never as HTML. */
  content: string;
  estimatedMinutes: number | null;
  completed: boolean;
  /** Phase 6: only for a completed lesson; otherwise null. */
  completion: CompletionXpValues | null;
}>;

export type QuizQuestionView = Readonly<{
  id: string;
  question: string;
  options: readonly string[];
}>;

export type QuizView = Readonly<{
  missionId: string;
  /** The campaign's pass mark (a requirement, not an answer). */
  minimumQuizScore: number;
  questions: readonly QuizQuestionView[];
}>;

/**
 * Phase 4 (owner decision D1): per-question feedback, which exists only in the answer to a PASSING quiz
 * submission. The database returns it only on a pass; the submission service and the client both rebuild
 * it from exactly these fields and refuse it on any other result. It is never part of a page read.
 */
export type QuizPassFeedbackItem = Readonly<{
  questionId: string;
  selectedOptionIndex: number;
  isCorrect: boolean;
  correctAnswer: string;
  correctOptionIndex: number;
  explanation: string | null;
}>;

/** The public result of one quiz submission (POST /api/training/missions/[missionId]/quiz). No XP figure. */
export type QuizSubmissionResult = Readonly<{
  missionId: string;
  passed: boolean;
  score: number;
  minimumScore: number;
  correctCount: number;
  questionCount: number;
  attempt: number;
  replayed: boolean;
  completionPercentage: number | null;
  /** Present only when passed. */
  feedback?: readonly QuizPassFeedbackItem[];
}>;

/**
 * Phase 5 (owner decisions D1, D2): per-scenario feedback, which exists only in the answer to the one
 * scenario submission. The submission service and the client rebuild it from exactly these fields. It is
 * never part of a page read, and no overall score is derived from it.
 */
export type ScenarioFeedbackItem = Readonly<{
  scenarioId: string;
  selectedOptionIndex: number;
  isCorrect: boolean;
  correctResponse: string;
  correctOptionIndex: number;
  explanation: string | null;
}>;

/** The public result of the scenario submission (POST /api/training/missions/[missionId]/scenario). No XP, no score. */
export type ScenarioSubmissionResult = Readonly<{
  missionId: string;
  attempt: number;
  replayed: boolean;
  completionPercentage: number | null;
  feedback: readonly ScenarioFeedbackItem[];
}>;

export type ScenarioItemView = Readonly<{
  id: string;
  title: string;
  situation: string;
  options: readonly string[];
}>;

export type ScenarioView = Readonly<{
  missionId: string;
  scenarios: readonly ScenarioItemView[];
}>;

export type NotFoundResult = Readonly<{ state: "not_found" }>;
export type ContentUnavailableResult = Readonly<{ state: "content_unavailable" }>;
export type CompletedResult = Readonly<{ state: "completed"; completion: CompletionXpValues }>;

export type LessonResult = Readonly<{ state: "ok"; lesson: LessonView }> | NotFoundResult | ContentUnavailableResult;

export type QuizResult = Readonly<{ state: "ok"; quiz: QuizView }> | CompletedResult | NotFoundResult | ContentUnavailableResult;

export type ScenarioResult =
  | Readonly<{ state: "ok"; scenario: ScenarioView }>
  | CompletedResult
  | NotFoundResult
  | ContentUnavailableResult;
