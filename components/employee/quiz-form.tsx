"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import {
  QUIZ_MESSAGES,
  runQuizSubmission,
  type QuizAttempt,
  type QuizViewState,
} from "@/components/employee/quiz-submission";
import type { QuizPassFeedbackItem, QuizQuestionView } from "@/types/employee-training";

/**
 * Employee Integration Phase 4: the knowledge check form.
 *
 * It receives only the mission id, the questions (id, text, options) and the pass mark; it has no answer
 * key. Every answer is graded by the database. Per-question feedback exists only in the answer to a
 * passing submission (owner decision D1) and is shown only then. No XP figure is shown (D2).
 *
 * The questions are kept from the first render, so the passing feedback can still be labelled after the
 * page refreshes into its completed state (where the server sends no questions).
 */

const PRIMARY =
  "inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#9bdc28] px-5 py-3 text-sm font-bold text-[#102a43] transition-colors hover:bg-[#b6eb6f] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#315a12]/40 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto";
const BACK_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]";

function optionText(question: QuizQuestionView | undefined, index: number) {
  const text = question?.options[index];
  return typeof text === "string" ? text : `Option ${index + 1}`;
}

export function QuizCompletedView({ message, headingRef }: { message: string; headingRef?: React.Ref<HTMLHeadingElement> }) {
  return (
    <div className="rounded-2xl border border-[#d4e9b4] bg-[#f8fbf4] p-5">
      <h2 ref={headingRef} tabIndex={-1} className="flex items-center gap-2 text-base font-semibold text-[#203b0c] focus:outline-none">
        <CheckCircle2 size={18} aria-hidden="true" />
        {message}
      </h2>
      <Link href="/today" className={`mt-4 ${BACK_LINK}`}>
        Back to Today
      </Link>
    </div>
  );
}

export function QuizPassFeedbackList({ questions, feedback }: { questions: readonly QuizQuestionView[]; feedback: readonly QuizPassFeedbackItem[] }) {
  const byId = new Map(questions.map((question) => [question.id, question]));
  return (
    <ol className="mt-5 space-y-4">
      {feedback.map((item, index) => {
        const question = byId.get(item.questionId);
        return (
          <li key={item.questionId} className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-sm font-semibold text-slate-900">
              {index + 1}. {question?.question ?? "Question"}
            </p>
            <p className="mt-2 flex items-start gap-2 text-sm text-slate-800">
              {item.isCorrect ? (
                <CheckCircle2 size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-[#315a12]" />
              ) : (
                <XCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-red-700" />
              )}
              <span>
                <span className="font-semibold">{item.isCorrect ? "Correct." : "Incorrect."}</span> Your answer: {optionText(question, item.selectedOptionIndex)}
              </span>
            </p>
            <p className="mt-1 text-sm text-slate-700">
              <span className="font-semibold">Correct answer:</span> {item.correctAnswer}
            </p>
            {item.explanation ? <p className="mt-1 whitespace-pre-line break-words text-sm text-slate-600">{item.explanation}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}

export function QuizForm(props: {
  missionId: string;
  questions: readonly QuizQuestionView[];
  minimumQuizScore: number | null;
  completed: boolean;
}) {
  const router = useRouter();
  // Kept from the first render: after a pass the refreshed page sends no questions.
  const [questions] = useState(props.questions);
  const [selections, setSelections] = useState<Record<string, number>>({});
  const [state, setState] = useState<QuizViewState>({ status: "idle" });
  const attemptRef = useRef<QuizAttempt | null>(null);
  const pendingRef = useRef(false);
  const resultRef = useRef<HTMLHeadingElement>(null);

  const status = state.status;
  useEffect(() => {
    if (status === "passed" || status === "failed" || status === "completed") resultRef.current?.focus();
  }, [status]);

  if (state.status === "passed") {
    return (
      <div role="status" aria-live="polite">
        <div className="rounded-2xl border border-[#d4e9b4] bg-[#f8fbf4] p-5">
          <h2 ref={resultRef} tabIndex={-1} className="flex items-center gap-2 text-base font-semibold text-[#203b0c] focus:outline-none">
            <CheckCircle2 size={18} aria-hidden="true" />
            {state.message}
          </h2>
          <QuizPassFeedbackList questions={questions} feedback={state.feedback} />
          <Link href="/today" className={`mt-5 ${BACK_LINK}`}>
            Back to Today
          </Link>
        </div>
      </div>
    );
  }
  if (state.status === "completed" || props.completed) {
    return <QuizCompletedView message={QUIZ_MESSAGES.completed} headingRef={state.status === "completed" ? resultRef : undefined} />;
  }

  const pending = state.status === "pending";
  const uncertain = state.status === "uncertain";
  const locked = pending || uncertain;
  const answered = questions.filter((question) => typeof selections[question.id] === "number").length;
  const allAnswered = answered === questions.length && questions.length > 0;

  const send = () =>
    runQuizSubmission({
      missionId: props.missionId,
      questions,
      selections,
      fetcher: fetch,
      createRequestId: () => crypto.randomUUID(),
      attemptRef,
      pendingRef,
      setState,
      clearSelections: () => setSelections({}),
      refresh: () => router.refresh(),
      navigate: (location) => router.push(location),
    });

  return (
    <form
      className="space-y-6"
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {state.status === "failed" ? (
        <div role="status" aria-live="polite" className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
          <h2 ref={resultRef} tabIndex={-1} className="text-base font-semibold text-amber-900 focus:outline-none">
            {state.message}
          </h2>
          <p className="mt-1 text-sm text-amber-900">Your answers have been cleared. Try again when you&apos;re ready.</p>
        </div>
      ) : null}

      {questions.map((question, questionIndex) => (
        <fieldset key={question.id} disabled={locked} className="rounded-2xl border border-slate-200 p-4 sm:p-5">
          <legend className="px-1 text-base font-semibold text-slate-900">
            {questionIndex + 1}. {question.question}
          </legend>
          <div className="mt-3 space-y-2">
            {question.options.map((option, optionIndex) => {
              const id = `q-${question.id}-${optionIndex}`;
              return (
                <label
                  key={optionIndex}
                  htmlFor={id}
                  className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-slate-200 px-3 py-2.5 text-sm text-slate-800 has-[:checked]:border-[#315a12] has-[:checked]:bg-[#f8fbf4] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#315a12]"
                >
                  <input
                    id={id}
                    type="radio"
                    name={`question-${question.id}`}
                    value={optionIndex}
                    checked={selections[question.id] === optionIndex}
                    onChange={() => setSelections((current) => ({ ...current, [question.id]: optionIndex }))}
                    className="h-4 w-4 shrink-0 accent-[#315a12]"
                  />
                  <span className="break-words">{option}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}

      <div className="space-y-3 border-t border-slate-100 pt-5">
        <p role="status" aria-live="polite" className="text-sm text-slate-600">
          {pending ? QUIZ_MESSAGES.pending : `Answered ${answered} of ${questions.length}`}
        </p>
        {!allAnswered && !uncertain ? (
          <p id="quiz-submit-hint" className="text-sm text-slate-600">
            {QUIZ_MESSAGES.unanswered}
          </p>
        ) : null}
        <button
          type="submit"
          className={PRIMARY}
          disabled={pending || (!uncertain && !allAnswered)}
          aria-busy={pending}
          aria-describedby={!allAnswered && !uncertain ? "quiz-submit-hint" : undefined}
        >
          {pending ? <Loader2 size={16} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : null}
          {pending ? QUIZ_MESSAGES.pending : uncertain ? "Try again" : "Submit answers"}
        </button>
        {state.status === "uncertain" || state.status === "error" ? (
          <p role="alert" className={`text-sm ${state.status === "uncertain" ? "text-amber-800" : "text-red-700"}`}>
            {state.message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
