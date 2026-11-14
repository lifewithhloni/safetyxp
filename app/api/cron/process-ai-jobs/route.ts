import { NextResponse } from "next/server";
import { executeCronJob, isCronAuthError, reportCronJobFailure, requireCronSecret } from "@/services/automation/scheduler.service";
import { processQueuedAiGenerationJobs } from "@/services/ai/ai-job.service";

// Kept below AI_JOB_LEASE_SECONDS so a run that is cut off leaves an expired lease to recover.
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    requireCronSecret(request);
    const result = await executeCronJob("process-ai-jobs", () => processQueuedAiGenerationJobs());
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    if (isCronAuthError(error)) {
      return NextResponse.json({ ok: false, error: "Forbidden." }, { status: 403 });
    }

    reportCronJobFailure(error, "process-ai-jobs");
    return NextResponse.json({ ok: false, error: "Cron job failed." }, { status: 500 });
  }
}
