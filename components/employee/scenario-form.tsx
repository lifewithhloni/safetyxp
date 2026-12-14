"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Info, Loader2 } from "lucide-react";
import {
  SCENARIO_MESSAGES,
  cancelConfirmation,
  confirmScenarioSubmission,
  openConfirmation,
  retryScenarioSubmission,
  type ScenarioAttempt,
  type ScenarioViewState,
} from "@/components/employee/scenario-submission";
import type { ScenarioFeedbackItem, ScenarioItemView } from "@/types/employee-training";

/**
 * Employee Integration Phase 5: the scenario form.
 *
 * It receives only the mission id and the scenarios (id, title, situation, options); it has no answer key.
 * Every scenario is answered on one page and submitted together, once, after an explicit confirmation in
 * a native modal dialog (owner decision D7). The database records the responses and completes the
 * mission whatever their correctness. Afterwards each scenario's feedback is shown in words (D1, D2):
 * no overall total or count, no pass or fail, no XP (D3).
 *
 * The scenarios are kept from the first render, so the feedback can still be labelled after the page
 * refreshes into its completed state (where the server sends no scenarios).
 */

const PRIMARY =
  "inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#9bdc28] px-5 py-3 text-sm font-bold text-[#102a43] transition-colors hover:bg-[#b6eb6f] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#315a12]/40 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto";
const SECONDARY =
  "inline-flex min-h-12 w-full items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12] sm:w-auto";
const BACK_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]";

/** Plain-text paragraphs, split on blank lines. */
function paragraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
}

export function ScenarioCompletedView({ message, headingRef }: { message: string; headingRef?: React.Ref<HTMLHeadingElement> }) {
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

export function ScenarioFeedbackList({ scenarios, feedback }: { scenarios: readonly ScenarioItemView[]; feedback: readonly ScenarioFeedbackItem[] }) {
  const byId = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  return (
    <ol className="mt-5 space-y-4">
      {feedback.map((item) => {
        const scenario = byId.get(item.scenarioId);
        const response = scenario?.options[item.selectedOptionIndex];
        return (
          <li key={item.scenarioId} className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-sm font-semibold text-slate-900">{scenario?.title ?? "Scenario"}</p>
            <p className="mt-2 flex items-start gap-2 text-sm text-slate-800">
              {item.isCorrect ? (
                <CheckCircle2 size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-[#315a12]" />
              ) : (
                <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
              )}
              <span className="font-semibold">
                {item.isCorrect ? SCENARIO_MESSAGES.chosenRecommended : SCENARIO_MESSAGES.differentRecommended}
              </span>
            </p>
            <p className="mt-1 text-sm text-slate-700">
              <span className="font-semibold">Your response:</span> {typeof response === "string" ? response : `Option ${item.selectedOptionIndex + 1}`}
            </p>
            <p className="mt-1 text-sm text-slate-700">
              <span className="font-semibold">Recommended response:</span> {item.correctResponse}
            </p>
            {item.explanation ? <p className="mt-1 whitespace-pre-line break-words text-sm text-slate-600">{item.explanation}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}

export function ScenarioForm(props: { missionId: string; scenarios: readonly ScenarioItemView[]; completed: boolean }) {
  const router = useRouter();
  // Kept from the first render: after submission the refreshed page sends no scenarios.
  const [scenarios] = useState(props.scenarios);
  const [selections, setSelections] = useState<Record<string, number>>({});
  const [state, setState] = useState<ScenarioViewState>({ status: "idle" });
  const attemptRef = useRef<ScenarioAttempt | null>(null);
  const pendingRef = useRef(false);
  const resultRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);

  const status = state.status;

  // The native modal dialog follows the view state: opened (focus on "Go back and review answers", the
  // safe action) only while confirming, closed for every other state.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (status === "confirming") {
      if (!dialog.open) {
        if (typeof dialog.showModal === "function") dialog.showModal();
        else dialog.setAttribute("open", "");
      }
      backButtonRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [status]);

  useEffect(() => {
    if (status === "submitted" || status === "completed") resultRef.current?.focus();
  }, [status]);

  if (state.status === "submitted") {
    return (
      <div role="status" aria-live="polite">
        <div className="rounded-2xl border border-[#d4e9b4] bg-[#f8fbf4] p-5">
          <h2 ref={resultRef} tabIndex={-1} className="flex items-center gap-2 text-base font-semibold text-[#203b0c] focus:outline-none">
            <CheckCircle2 size={18} aria-hidden="true" />
            {state.message}
          </h2>
          <ScenarioFeedbackList scenarios={scenarios} feedback={state.feedback} />
          <Link href="/today" className={`mt-5 ${BACK_LINK}`}>
            Back to Today
          </Link>
        </div>
      </div>
    );
  }
  if (state.status === "completed" || props.completed) {
    return <ScenarioCompletedView message={SCENARIO_MESSAGES.completed} headingRef={state.status === "completed" ? resultRef : undefined} />;
  }

  const pending = state.status === "pending";
  const uncertain = state.status === "uncertain";
  const locked = pending || uncertain || state.status === "confirming";
  const answered = scenarios.filter((scenario) => typeof selections[scenario.id] === "number").length;
  const allAnswered = answered === scenarios.length && scenarios.length > 0;

  const runArgs = () => ({
    missionId: props.missionId,
    scenarios,
    selections,
    fetcher: fetch,
    createRequestId: () => crypto.randomUUID(),
    attemptRef,
    pendingRef,
    setState,
    refresh: () => router.refresh(),
    navigate: (location: string) => router.push(location),
  });

  const goBack = () => {
    setState((current) => cancelConfirmation(current));
    submitButtonRef.current?.focus();
  };

  return (
    <form
      className="space-y-6"
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (uncertain) void retryScenarioSubmission(state, runArgs());
        else setState((current) => openConfirmation(current, scenarios, selections));
      }}
    >
      {scenarios.map((scenario) => (
        <fieldset key={scenario.id} disabled={locked} className="rounded-2xl border border-slate-200 p-4 sm:p-5">
          <legend className="px-1 text-base font-semibold text-slate-900">{scenario.title}</legend>
          <div className="mt-2 space-y-3 text-sm leading-6 text-slate-700">
            {paragraphs(scenario.situation).map((paragraph, index) => (
              <p key={index} className="whitespace-pre-line break-words">
                {paragraph}
              </p>
            ))}
          </div>
          <div className="mt-4 space-y-2">
            {scenario.options.map((option, optionIndex) => {
              const id = `s-${scenario.id}-${optionIndex}`;
              return (
                <label
                  key={optionIndex}
                  htmlFor={id}
                  className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-slate-200 px-3 py-2.5 text-sm text-slate-800 has-[:checked]:border-[#315a12] has-[:checked]:bg-[#f8fbf4] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#315a12]"
                >
                  <input
                    id={id}
                    type="radio"
                    name={`scenario-${scenario.id}`}
                    value={optionIndex}
                    checked={selections[scenario.id] === optionIndex}
                    onChange={() => setSelections((current) => ({ ...current, [scenario.id]: optionIndex }))}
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
          {pending ? SCENARIO_MESSAGES.pending : `Answered ${answered} of ${scenarios.length}`}
        </p>
        {!allAnswered && !uncertain ? (
          <p id="scenario-submit-hint" className="text-sm text-slate-600">
            {SCENARIO_MESSAGES.unanswered}
          </p>
        ) : null}
        <button
          ref={submitButtonRef}
          type="submit"
          className={PRIMARY}
          disabled={pending || state.status === "confirming" || (!uncertain && !allAnswered)}
          aria-busy={pending}
          aria-describedby={!allAnswered && !uncertain ? "scenario-submit-hint" : undefined}
        >
          {pending ? <Loader2 size={16} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : null}
          {pending ? SCENARIO_MESSAGES.pending : uncertain ? "Try again" : "Submit responses"}
        </button>
        {state.status === "uncertain" || state.status === "error" ? (
          <p role="alert" className={`text-sm ${state.status === "uncertain" ? "text-amber-800" : "text-red-700"}`}>
            {state.message}
          </p>
        ) : null}
      </div>

      <dialog
        ref={dialogRef}
        aria-labelledby="scenario-confirm-title"
        aria-describedby="scenario-confirm-description"
        className="m-auto w-[min(32rem,calc(100%-2rem))] rounded-2xl border border-slate-200 p-6 text-slate-900 shadow-xl backdrop:bg-slate-900/40"
        onCancel={(event) => {
          // Escape is "Go back and review answers".
          event.preventDefault();
          goBack();
        }}
      >
        <h2 id="scenario-confirm-title" className="text-lg font-semibold">
          Submit your responses?
        </h2>
        <div id="scenario-confirm-description" className="mt-2 space-y-1 text-sm leading-6 text-slate-700">
          <p>All of your scenario responses will be submitted together.</p>
          <p>You can only submit once, and you can&apos;t change your answers afterwards.</p>
        </div>
        <div className="mt-5 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button ref={backButtonRef} type="button" className={SECONDARY} onClick={goBack}>
            Go back and review answers
          </button>
          <button
            type="button"
            className={PRIMARY}
            disabled={state.status !== "confirming"}
            onClick={() => void confirmScenarioSubmission(state, runArgs())}
          >
            Confirm submission
          </button>
        </div>
      </dialog>
    </form>
  );
}
