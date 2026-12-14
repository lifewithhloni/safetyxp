import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";

/**
 * Employee Integration Phase 4: shown for every knowledge check the employee cannot open (missing,
 * someone else's, another company's, unpublished, not a quiz, or a malformed id). It says nothing about
 * which.
 */
export default function QuickCheckNotFound() {
  return (
    <AppShell title="Knowledge check" description="Your safety training">
      <section aria-labelledby="quiz-not-found-title" className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <h1 id="quiz-not-found-title" className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl">
          We couldn&apos;t find this knowledge check
        </h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">It may no longer be assigned to you. Your current training is on Today.</p>
        <Link
          href="/today"
          className="mt-5 inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]"
        >
          Back to Today
        </Link>
      </section>
    </AppShell>
  );
}
