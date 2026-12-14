import Link from "next/link";
import { notFound } from "next/navigation";
import { ListChecks } from "lucide-react";
import { AppShell } from "@/components/layout/app-shell";
import { CompletionXp } from "@/components/employee/completion-xp";
import { QuizForm } from "@/components/employee/quiz-form";
import { requireEmployeePage } from "@/lib/auth/employee-session";
import { getQuizForMission } from "@/services/employee/training-read.service";

/**
 * Employee Integration Phase 4: /quick-check/[missionId], the employee's own knowledge check.
 *
 * requireEmployeePage() verifies the session first; getQuizForMission() runs the Phase 1 ownership check
 * and returns only id, question and options for the campaign's active questions (no answer key). Every
 * inaccessible or invalid mission gets the same not-found. Answers are graded by the database through
 * POST /api/training/missions/[missionId]/quiz.
 *
 * The active and completed states render the same tree with QuizForm in the same place, so the form
 * keeps a just-passed result on screen when the page refreshes into its completed state.
 */

const percentFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

const BACK_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]";

export default async function QuickCheckPage({ params }: { params: Promise<{ missionId: string }> }) {
  const ctx = await requireEmployeePage();
  const { missionId } = await params;
  const result = await getQuizForMission(ctx, missionId);

  if (result.state === "not_found") notFound();

  if (result.state === "content_unavailable") {
    return (
      <AppShell title="Knowledge check" description="Your safety training">
        <section aria-labelledby="quiz-unavailable-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <h1 id="quiz-unavailable-title" className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl">
            This knowledge check isn&apos;t available right now
          </h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">Please check back later or continue with your other training.</p>
          <Link href="/today" className={`mt-5 ${BACK_LINK}`}>
            Back to Today
          </Link>
        </section>
      </AppShell>
    );
  }

  const quiz = result.state === "ok" ? result.quiz : null;

  return (
    <AppShell title="Knowledge check" description="Your safety training">
      <article aria-labelledby="quiz-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.19em] text-[#47751d]">
          <ListChecks size={16} aria-hidden="true" />
          Knowledge check
        </p>
        <h1 id="quiz-title" className="mt-3 text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
          Knowledge check
        </h1>
        {quiz ? (
          <p className="mt-3 text-sm text-slate-600">
            Answer every question. You need {percentFormat.format(quiz.minimumQuizScore)}% to pass.
          </p>
        ) : null}
        <div className="mt-6">
          <div role="status" aria-live="polite">
            {result.state === "completed" ? <CompletionXp xpEarned={result.completion.xpEarned} totalXp={result.completion.totalXp} /> : null}
          </div>
          <QuizForm
            key={missionId}
            missionId={quiz ? quiz.missionId : missionId}
            questions={quiz ? quiz.questions.map((question) => ({ id: question.id, question: question.question, options: [...question.options] })) : []}
            minimumQuizScore={quiz ? quiz.minimumQuizScore : null}
            completed={result.state === "completed"}
          />
        </div>
      </article>
    </AppShell>
  );
}
