import { FileText } from "lucide-react";
import { EmptyState } from "@/components/admin/empty-state";
import { formatPolicyDate } from "@/components/admin/policy-directory";
import { PolicyDocumentRetry } from "@/components/admin/policy-document-retry";
import type { PolicyDocumentListItem } from "@/services/admin/policy-management.service";

const PDF_MIME = "application/pdf";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// The processing_status values written by services/ai/document-analysis.service.ts and the upload route.
const EXTRACTION_STATUS: Record<string, { label: string; className: string }> = {
  queued: { label: "Waiting for extraction", className: "bg-slate-100 text-slate-700" },
  extracting: { label: "Extracting text", className: "bg-sky-50 text-sky-800" },
  ready: { label: "Text extracted", className: "bg-emerald-50 text-emerald-700" },
  failed: { label: "Extraction failed", className: "bg-rose-50 text-rose-700" },
};

export function formatExtractionStatus(status: string) {
  return EXTRACTION_STATUS[status]?.label ?? "Status unknown";
}

/**
 * Recovery stage R1: extraction runs only inside the upload request (maxDuration 60 s), so a document
 * still "queued" or "extracting" more than 10 minutes after its current attempt started (R4c:
 * extractionAttemptStartedAt, i.e. COALESCE(processing_started_at, created_at)) was interrupted. This
 * is a display decision only: the stored processing_status is never changed by it.
 */
export const EXTRACTION_INTERRUPTED_AFTER_MS = 10 * 60 * 1000;
const IN_PROGRESS_STATUSES = new Set(["queued", "extracting"]);
const INTERRUPTED_STATUS = { label: "Extraction interrupted", className: "bg-amber-50 text-amber-800" };
// A full ISO 8601 date-time with an explicit time zone (what PostgREST returns for timestamptz).
// Anything looser (Date.parse accepts e.g. "12") is treated as unknown, never as interrupted.
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

/**
 * True only for a queued or extracting document whose valid created_at is more than
 * EXTRACTION_INTERRUPTED_AFTER_MS before `nowMs` (one request-time timestamp taken on the server).
 * A missing or invalid timestamp, a missing `nowMs`, or a future created_at is never interrupted.
 */
export function isExtractionInterrupted(status: string, createdAt: string | null | undefined, nowMs: number | undefined): boolean {
  if (!IN_PROGRESS_STATUSES.has(status) || typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  if (typeof createdAt !== "string" || !ISO_TIMESTAMP.test(createdAt.trim())) return false;
  const created = Date.parse(createdAt.trim());
  if (!Number.isFinite(created)) return false;
  return nowMs - created > EXTRACTION_INTERRUPTED_AFTER_MS;
}

/** The label shown for a document: its stored status, or "Extraction interrupted" (display only). */
export function formatDocumentStatus(status: string, createdAt: string | null | undefined, nowMs: number | undefined) {
  return isExtractionInterrupted(status, createdAt, nowMs) ? INTERRUPTED_STATUS.label : formatExtractionStatus(status);
}

type DocumentTimestamps = Pick<PolicyDocumentListItem, "created_at" | "processing_started_at">;

/**
 * Recovery stage R4c: when the current extraction attempt started, i.e. migration 031's
 * COALESCE(processing_started_at, created_at). A retry claim sets processing_started_at; a first
 * attempt leaves it null and falls back to created_at. As in SQL, a non-null value is used even if it
 * cannot be parsed, and isExtractionInterrupted then treats it as never interrupted.
 */
export function extractionAttemptStartedAt(document: DocumentTimestamps): string | null | undefined {
  return document.processing_started_at ?? document.created_at;
}

/** isExtractionInterrupted, judged from the current attempt's start rather than the upload time. */
export function isDocumentExtractionInterrupted(document: DocumentTimestamps & { processing_status: string }, nowMs: number | undefined): boolean {
  return isExtractionInterrupted(document.processing_status, extractionAttemptStartedAt(document), nowMs);
}

/**
 * Whether the list offers "Retry": a failed or interrupted document. A presentation convenience
 * only: the retry route's claim (migration 031) decides eligibility on the server.
 */
export function canRetryDocument(document: DocumentTimestamps & { processing_status: string }, nowMs: number | undefined): boolean {
  return document.processing_status === "failed" || isDocumentExtractionInterrupted(document, nowMs);
}

export function formatDocumentType(fileType: string | null) {
  if (fileType === PDF_MIME) return "PDF";
  if (fileType === DOCX_MIME) return "DOCX";
  return "Document";
}

export function formatFileSize(bytes: number | null) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "Size unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ExtractionStatusBadge({ status, createdAt, nowMs }: { status: string; createdAt: string | null | undefined; nowMs: number | undefined }) {
  const known = isExtractionInterrupted(status, createdAt, nowMs) ? INTERRUPTED_STATUS : EXTRACTION_STATUS[status];
  return (
    <span className={`inline-flex shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${known?.className ?? "bg-slate-100 text-slate-700"}`}>
      {formatDocumentStatus(status, createdAt, nowMs)}
    </span>
  );
}

/**
 * Uploaded documents of one policy, as stored. Shows metadata only: never storage paths or text.
 * `now` is one request-time timestamp (ms) taken on the server, so every row is judged against the
 * same instant; without it no document is shown as interrupted. With `policyId` (the admin policy
 * page), each row also gets its retry control (R4c), offered for failed or interrupted documents.
 */
export function PolicyDocumentList({ documents, now, policyId }: { documents: PolicyDocumentListItem[]; now?: number; policyId?: string }) {
  if (documents.length === 0) {
    return (
      <EmptyState
        title="No documents yet"
        description="Upload the policy document above. Its text is extracted as soon as the upload finishes."
      />
    );
  }

  return (
    <ul aria-label="Uploaded documents" className="divide-y divide-slate-100 overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
      {documents.map((document) => (
        <li key={document.id} className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#eaf2ff] text-[#0b3d91]">
              <FileText aria-hidden="true" className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <p className="break-all font-semibold text-slate-900">{document.file_name}</p>
              <p className="mt-1 text-sm text-slate-500">
                {formatDocumentType(document.file_type)} · {formatFileSize(document.file_size)} · Uploaded{" "}
                <time dateTime={document.created_at}>{formatPolicyDate(document.created_at)}</time>
              </p>
            </div>
          </div>
          {policyId ? (
            <PolicyDocumentRetry
              policyId={policyId}
              documentId={document.id}
              fileName={document.file_name}
              retryable={canRetryDocument(document, now)}
            >
              <ExtractionStatusBadge status={document.processing_status} createdAt={extractionAttemptStartedAt(document)} nowMs={now} />
            </PolicyDocumentRetry>
          ) : (
            <ExtractionStatusBadge status={document.processing_status} createdAt={extractionAttemptStartedAt(document)} nowMs={now} />
          )}
        </li>
      ))}
    </ul>
  );
}
