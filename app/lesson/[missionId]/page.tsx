import Link from "next/link";
import { notFound } from "next/navigation";
import { BookOpenCheck, Clock3, Target } from "lucide-react";
import { AppShell } from "@/components/layout/app-shell";
import { CompletionXp } from "@/components/employee/completion-xp";
import { LessonCompletionButton } from "@/components/employee/lesson-completion-button";
import { readLessonContent } from "@/components/employee/lesson-content";
import { requireEmployeePage } from "@/lib/auth/employee-session";
import { getLessonForMission } from "@/services/employee/training-read.service";

/**
 * Employee Integration Phase 3: /lesson/[missionId], the employee's own published lesson.
 *
 * requireEmployeePage() verifies the session first; getLessonForMission() runs the Phase 1 ownership
 * check (owner, company, published campaign, participant, lesson type) through the RLS-limited client.
 * Every inaccessible or invalid mission gets the same not-found. Lesson content is plain text, rendered
 * as React text paragraphs; it is never parsed as HTML. Completion goes through the lesson route
 * (POST /api/training/missions/[missionId]/lesson) and the database decides everything. Phase 6: a
 * completed lesson shows the stored values read by the service, never anything from the request.
 * Task 2D.1: a lesson's leading learning objectives are shown as their own labelled section
 * (components/employee/lesson-content.ts); lessons without them render exactly as before.
 */

const BACK_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]";

export default async function LessonPage({ params }: { params: Promise<{ missionId: string }> }) {
  const ctx = await requireEmployeePage();
  const { missionId } = await params;
  const result = await getLessonForMission(ctx, missionId);

  if (result.state === "not_found") notFound();

  if (result.state === "content_unavailable") {
    return (
      <AppShell title="Lesson" description="Your safety training">
        <section aria-labelledby="lesson-unavailable-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <h1 id="lesson-unavailable-title" className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl">
            This lesson isn&apos;t available right now
          </h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">Please check back later or continue with your other training.</p>
          <Link href="/today" className={`mt-5 ${BACK_LINK}`}>
            Back to Today
          </Link>
        </section>
      </AppShell>
    );
  }

  const { lesson } = result;
  const { objective, paragraphs } = readLessonContent(lesson.content);

  return (
    <AppShell title="Lesson" description="Your safety training">
      <article aria-labelledby="lesson-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.19em] text-[#47751d]">
          <BookOpenCheck size={16} aria-hidden="true" />
          Lesson
        </p>
        <h1 id="lesson-title" className="mt-3 break-words text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
          {lesson.title}
        </h1>
        {lesson.description ? <p className="mt-3 break-words text-base leading-7 text-slate-600">{lesson.description}</p> : null}
        {lesson.estimatedMinutes !== null ? (
          <p className="mt-3 inline-flex items-center gap-2 text-sm text-slate-600">
            <Clock3 size={15} aria-hidden="true" />
            About {lesson.estimatedMinutes} min
          </p>
        ) : null}

        {objective ? (
          <section aria-labelledby="lesson-objective-title" className="mt-6 rounded-2xl border border-[#d4e5c3] bg-[#f5f9f0] p-4 sm:p-5">
            <h2 id="lesson-objective-title" className="flex items-center gap-2 text-sm font-semibold text-[#203b0c]">
              <Target size={16} aria-hidden="true" />
              {objective.label}
            </h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-base leading-7 text-slate-800">
              {objective.items.map((item, index) => (
                <li key={index} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="mt-6 space-y-4 border-t border-slate-100 pt-6 text-base leading-7 text-slate-800">
          {paragraphs.map((paragraph, index) => (
            <p key={index} className="whitespace-pre-line break-words">
              {paragraph}
            </p>
          ))}
        </div>

        <div className="mt-8 border-t border-slate-100 pt-6">
          <div role="status" aria-live="polite">
            {lesson.completion ? <CompletionXp xpEarned={lesson.completion.xpEarned} totalXp={lesson.completion.totalXp} /> : null}
          </div>
          <LessonCompletionButton missionId={lesson.missionId} completed={lesson.completed} />
        </div>
      </article>
    </AppShell>
  );
}
