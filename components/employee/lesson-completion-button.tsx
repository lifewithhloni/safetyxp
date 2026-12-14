"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import {
  LESSON_COMPLETION_MESSAGES,
  runLessonCompletion,
  type LessonCompletionViewState,
} from "@/components/employee/lesson-completion";

/**
 * Employee Integration Phase 3: the lesson page's completion control.
 *
 * It imports only the client-safe request module (no service, no database client). It shows nothing
 * about XP: the database awards it, and XP is presented in Phase 6. After a confirmed completion the
 * server page is refreshed; this component keeps its confirmation across the refresh.
 */

const PRIMARY =
  "inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#9bdc28] px-5 py-3 text-sm font-bold text-[#102a43] transition-colors hover:bg-[#b6eb6f] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#315a12]/40 disabled:cursor-not-allowed disabled:opacity-70 sm:w-auto";
const BACK_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]";

export function LessonCompletedView({ message, headingRef }: { message: string; headingRef?: React.Ref<HTMLHeadingElement> }) {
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

export function LessonCompletionButton({ missionId, completed }: { missionId: string; completed: boolean }) {
  const router = useRouter();
  const [state, setState] = useState<LessonCompletionViewState>({ status: "idle" });
  const requestIdRef = useRef<string | null>(null);
  const pendingRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const confirmed = state.status === "done" && state.completed;
  useEffect(() => {
    if (confirmed) headingRef.current?.focus();
  }, [confirmed]);

  if (confirmed) {
    return (
      <div role="status" aria-live="polite">
        <LessonCompletedView message={state.message} headingRef={headingRef} />
      </div>
    );
  }
  if (completed) return <LessonCompletedView message={LESSON_COMPLETION_MESSAGES.alreadyCompleted} />;

  const pending = state.status === "pending";
  const send = () =>
    runLessonCompletion({
      missionId,
      fetcher: fetch,
      createRequestId: () => crypto.randomUUID(),
      requestIdRef,
      pendingRef,
      setState,
      refresh: () => router.refresh(),
      navigate: (location) => router.push(location),
    });

  return (
    <div className="space-y-3">
      <button type="button" className={PRIMARY} disabled={pending} aria-busy={pending} onClick={send}>
        {pending ? <Loader2 size={16} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : null}
        {pending ? LESSON_COMPLETION_MESSAGES.pending : state.status === "done" && state.retryable ? "Try again" : "Mark lesson as complete"}
      </button>
      <p role="status" aria-live="polite" className="sr-only">
        {pending ? LESSON_COMPLETION_MESSAGES.pending : ""}
      </p>
      {state.status === "done" && !state.completed ? (
        <p role="alert" className={`text-sm ${state.tone === "warning" ? "text-amber-800" : "text-red-700"}`}>
          {state.message}
        </p>
      ) : null}
    </div>
  );
}
