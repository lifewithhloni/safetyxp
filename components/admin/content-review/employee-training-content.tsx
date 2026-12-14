import { CheckCircle2, GraduationCap } from "lucide-react";
import type { AiPackageContentEntry } from "@/services/ai/ai-package-read.service";
import type { PackageContentType } from "@/services/ai/package-review-eligibility";
import {
  readFlashcards,
  readLessons,
  readQuizQuestions,
  readScenarios,
  type FlashcardView,
  type LessonView,
  type QuizQuestionView,
  type ScenarioView,
} from "@/components/admin/content-review/content-shapes";
import {
  ContentItem,
  ContentTypeSection,
  LabelledList,
  ListBody,
  SourceReferenceList,
  TextBlock,
  dataOf,
  itemCount,
} from "@/components/admin/content-review/content-blocks";

/**
 * Phase 10 Stage R10.3-2C.2: the employee-facing part of a package (lessons, quiz questions, scenarios,
 * flashcards), shown to the administrator for review. Read-only: there is no answering, editing or
 * per-item action. Correct answers are shown, because the reviewer must check them.
 */

type Content = Readonly<Partial<Record<PackageContentType, AiPackageContentEntry>>>;

function AnswerOptions({ options, correct, correctLabel }: { options: readonly string[]; correct: string; correctLabel: string }) {
  const matches = options.some((option) => option === correct);
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Options</p>
      <ul className="mt-1 space-y-1">
        {options.map((option, index) => {
          const isCorrect = option === correct;
          return (
            <li key={index} className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-sm ${isCorrect ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-slate-200 bg-white text-slate-700"}`}>
              {isCorrect ? <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" /> : <span aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />}
              <span className="break-words">{option}</span>
              {isCorrect ? <span className="ml-auto shrink-0 text-xs font-semibold">{correctLabel}</span> : null}
            </li>
          );
        })}
      </ul>
      {matches ? null : (
        <div className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <p className="font-semibold">{correctLabel} does not match any option:</p>
          <p className="mt-0.5 break-words">{correct}</p>
        </div>
      )}
    </div>
  );
}

function Lesson({ lesson, index }: { lesson: LessonView; index: number }) {
  return (
    <ContentItem title={`${index + 1}. ${lesson.title}`} meta={lesson.estimatedMinutes !== null ? `${lesson.estimatedMinutes} min` : null}>
      {lesson.description ? <TextBlock className="text-slate-600">{lesson.description}</TextBlock> : null}
      <TextBlock>{lesson.content}</TextBlock>
      <LabelledList label="Learning objectives" items={lesson.learningObjectives} />
      <SourceReferenceList references={lesson.sourceReferences} />
    </ContentItem>
  );
}

function QuizQuestion({ question, index }: { question: QuizQuestionView; index: number }) {
  return (
    <ContentItem title={`${index + 1}. ${question.question}`} meta={question.difficulty}>
      <AnswerOptions options={question.options} correct={question.correctAnswer} correctLabel="Correct answer" />
      {question.explanation ? (
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Explanation</p>
          <TextBlock>{question.explanation}</TextBlock>
        </div>
      ) : null}
      <SourceReferenceList references={question.sourceReference ? [question.sourceReference] : []} label="Source reference" />
    </ContentItem>
  );
}

function Scenario({ scenario, index }: { scenario: ScenarioView; index: number }) {
  return (
    <ContentItem title={`${index + 1}. ${scenario.title ?? "Untitled scenario"}`}>
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Situation</p>
        <TextBlock>{scenario.situation}</TextBlock>
      </div>
      <AnswerOptions options={scenario.options} correct={scenario.correctResponse} correctLabel="Expected response" />
      {scenario.explanation ? (
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Explanation</p>
          <TextBlock>{scenario.explanation}</TextBlock>
        </div>
      ) : null}
      {scenario.learningObjective ? <LabelledList label="Learning objective" items={[scenario.learningObjective]} /> : null}
      <SourceReferenceList references={scenario.sourceReference ? [scenario.sourceReference] : []} label="Source reference" />
    </ContentItem>
  );
}

function Flashcard({ card, index }: { card: FlashcardView; index: number }) {
  return (
    <ContentItem title={`${index + 1}. ${card.front}`} meta={[card.category, card.difficulty].filter(Boolean).join(" · ") || null}>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Front</p>
          <TextBlock>{card.front}</TextBlock>
        </div>
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Back</p>
          <TextBlock>{card.back}</TextBlock>
        </div>
      </div>
      <SourceReferenceList references={card.sourceReference ? [card.sourceReference] : []} label="Source reference" />
    </ContentItem>
  );
}

export function EmployeeTrainingContent({ content }: { content: Content }) {
  const lessons = readLessons(dataOf(content.lessons));
  const quiz = readQuizQuestions(dataOf(content.quiz_questions));
  const scenarios = readScenarios(dataOf(content.scenarios));
  const flashcards = readFlashcards(dataOf(content.flashcards));

  return (
    <section aria-labelledby="employee-training-content" className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex items-start gap-3">
        <div className="rounded-2xl bg-[#eff5ff] p-2 text-[#0b3d91]"><GraduationCap aria-hidden="true" className="h-5 w-5" /></div>
        <div>
          <h3 id="employee-training-content" className="text-xl font-semibold text-slate-900">Employee Training Content</h3>
          <p className="mt-1 text-sm text-slate-600">
            The material intended for employees, shown here for review. Open an item to read it in full. Nothing on this page is delivered to employees.
          </p>
        </div>
      </div>
      <div className="mt-5 space-y-4">
        <ContentTypeSection type="lessons" entry={content.lessons} count={itemCount(lessons)} itemWord="lesson">
          <ListBody result={lessons} itemWord="lesson" render={(lesson, index) => <Lesson lesson={lesson} index={index} />} />
        </ContentTypeSection>
        <ContentTypeSection type="quiz_questions" entry={content.quiz_questions} count={itemCount(quiz)} itemWord="question">
          <ListBody result={quiz} itemWord="question" render={(question, index) => <QuizQuestion question={question} index={index} />} />
        </ContentTypeSection>
        <ContentTypeSection type="scenarios" entry={content.scenarios} count={itemCount(scenarios)} itemWord="scenario">
          <ListBody result={scenarios} itemWord="scenario" render={(scenario, index) => <Scenario scenario={scenario} index={index} />} />
        </ContentTypeSection>
        <ContentTypeSection type="flashcards" entry={content.flashcards} count={itemCount(flashcards)} itemWord="flashcard">
          <ListBody result={flashcards} itemWord="flashcard" render={(card, index) => <Flashcard card={card} index={index} />} />
        </ContentTypeSection>
      </div>
    </section>
  );
}
