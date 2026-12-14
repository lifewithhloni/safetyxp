import Link from "next/link";
import { notFound } from "next/navigation";
import { Compass } from "lucide-react";
import { AppShell } from "@/components/layout/app-shell";
import { CompletionXp } from "@/components/employee/completion-xp";
import { ScenarioForm } from "@/components/employee/scenario-form";
import { requireEmployeePage } from "@/lib/auth/employee-session";
import { getScenarioForMission } from "@/services/employee/training-read.service";

/**
 * Employee Integration Phase 5: /scenario/[missionId], the employee's own scenarios.
 *
 * requireEmployeePage() verifies the session first; getScenarioForMission() runs the Phase 1 ownership
 * check and returns only id, title, situation and options for the campaign's active scenarios (no answer
 * key). Every inaccessible or invalid mission gets the same not-found. The responses are submitted once,
 * together, through POST /api/training/missions/[missionId]/scenario.
 *
 * The active and completed states render the same tree with ScenarioForm in the same place, so the form
 * keeps a just-submitted result on screen when the page refreshes into its completed state.
 */

const BACK_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]";

export default async function ScenarioPage({ params }: { params: Promise<{ missionId: string }> }) {
  const ctx = await requireEmployeePage();
  const { missionId } = await params;
  const result = await getScenarioForMission(ctx, missionId);

  if (result.state === "not_found") notFound();

  if (result.state === "content_unavailable") {
    return (
      <AppShell title="Scenario" description="Your safety training">
        <section aria-labelledby="scenario-unavailable-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <h1 id="scenario-unavailable-title" className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl">
            This scenario isn&apos;t available right now
          </h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">Please check back later or continue with your other training.</p>
          <Link href="/today" className={`mt-5 ${BACK_LINK}`}>
            Back to Today
          </Link>
        </section>
      </AppShell>
    );
  }

  const scenario = result.state === "ok" ? result.scenario : null;

  return (
    <AppShell title="Scenario" description="Your safety training">
      <article aria-labelledby="scenario-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.19em] text-[#47751d]">
          <Compass size={16} aria-hidden="true" />
          Scenario
        </p>
        <h1 id="scenario-title" className="mt-3 text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
          What would you do?
        </h1>
        {scenario ? (
          <p className="mt-3 text-sm text-slate-600">
            Choose the best response for each situation. You can submit once, and you can&apos;t change your answers afterwards.
          </p>
        ) : null}
        <div className="mt-6">
          <div role="status" aria-live="polite">
            {result.state === "completed" ? <CompletionXp xpEarned={result.completion.xpEarned} totalXp={result.completion.totalXp} /> : null}
          </div>
          <ScenarioForm
            key={missionId}
            missionId={scenario ? scenario.missionId : missionId}
            scenarios={
              scenario
                ? scenario.scenarios.map((item) => ({ id: item.id, title: item.title, situation: item.situation, options: [...item.options] }))
                : []
            }
            completed={result.state === "completed"}
          />
        </div>
      </article>
    </AppShell>
  );
}
