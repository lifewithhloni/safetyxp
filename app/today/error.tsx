"use client";

import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";

/**
 * Employee Integration Phase 2: the Today screen's error boundary (Next.js 16.3 error.js, `retry` prop).
 *
 * The message is fixed: error.message and error.digest are never shown. The training read service has
 * already reported the failure to Sentry, so nothing is logged here.
 */
export default function TodayError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <AppShell title="Home" description="Your safety training">
      <div className="mx-auto max-w-3xl space-y-5">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">Today</h1>
        <div role="alert" className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <h2 className="text-lg font-semibold text-slate-900">We couldn&apos;t load your training right now</h2>
          <p className="mt-2 text-sm leading-6 text-slate-600">Please try again in a moment.</p>
          <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center">
            <button
              type="button"
              onClick={() => retry()}
              className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#9bdc28] px-5 py-2.5 text-sm font-bold text-[#102a43] transition-colors hover:bg-[#b6eb6f] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#315a12]/40"
            >
              Try again
            </button>
            <Link
              href="/certificates"
              className="inline-flex min-h-11 items-center justify-center rounded-xl px-3 text-sm font-semibold text-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]"
            >
              View certificates
            </Link>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
