"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, UploadCloud, XCircle } from "lucide-react";
import {
  POLICY_DOCUMENT_MAX_BYTES,
  POLICY_DOCUMENT_MAX_SIZE_LABEL,
  POLICY_DOCUMENT_UPLOAD_ERRORS,
} from "@/lib/uploads/policy-document-upload-limits";
import {
  DOCUMENT_EXTRACTION_FAILURE_MESSAGES,
  isDocumentExtractionFailureCode,
  type DocumentExtractionFailureCode,
} from "@/lib/uploads/document-extraction-failure";

export { POLICY_DOCUMENT_MAX_BYTES };

// The MIME types mirror SUPPORTED_MIME_TYPES in services/ai/document-analysis.service.ts; the size
// limit is shared with the upload route. They improve the experience only: the server decides.
export const POLICY_DOCUMENT_MIME_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;
const ACCEPT_ATTRIBUTE = [".pdf", ".docx", ...POLICY_DOCUMENT_MIME_TYPES].join(",");

export const UPLOAD_MESSAGES = {
  missing: "Choose a PDF or DOCX file to upload.",
  empty: "The selected file is empty.",
  unsupported: "Only PDF and DOCX files are supported.",
  tooLarge: POLICY_DOCUMENT_UPLOAD_ERRORS.tooLarge,
  duplicate: POLICY_DOCUMENT_UPLOAD_ERRORS.duplicate,
  invalid: "The document could not be uploaded. Please check the file and try again.",
  forbidden: "You don't have permission to upload documents to this policy.",
  notFound: "This policy could not be found. It may belong to another company or have been removed.",
  rateLimited: "Too many uploads. Please wait a minute and try again.",
  failed: "The document could not be uploaded. Please try again. If a file with the same name was uploaded before, rename the file first.",
  incomplete: "The upload response was incomplete. Refresh the page to check whether the document was added.",
  network: "The document could not be uploaded. Check your connection and try again.",
} as const;

export type ExtractionStatus = "ready" | "failed";

export type UploadOutcome =
  | { kind: "uploaded"; documentId: string; extractionStatus: ExtractionStatus; failureCode?: DocumentExtractionFailureCode }
  | { kind: "login"; location: string }
  | { kind: "error"; message: string }
  | { kind: "busy" };

/** The upload route's storage-name rule (sanitizeFilename), used only to predict name collisions. */
export function storageFileName(name: string) {
  return name
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 200);
}

/**
 * True when the upload route would store `name` at the same path as an existing document of this
 * policy, which it refuses (upsert: false). A convenience check only, not a security control.
 */
export function isDuplicateFileName(name: string, existingFileNames: readonly string[]) {
  const candidate = storageFileName(name);
  return existingFileNames.some((existing) => storageFileName(existing) === candidate);
}

/** Checks a selected file before any request is made. Returns an error message, or null if it can be sent. */
export function validatePolicyDocumentFile(file: File | null | undefined, existingFileNames: readonly string[] = []): string | null {
  if (!file) return UPLOAD_MESSAGES.missing;
  if (file.size === 0) return UPLOAD_MESSAGES.empty;
  if (!(POLICY_DOCUMENT_MIME_TYPES as readonly string[]).includes(file.type)) return UPLOAD_MESSAGES.unsupported;
  if (file.size > POLICY_DOCUMENT_MAX_BYTES) return UPLOAD_MESSAGES.tooLarge;
  if (isDuplicateFileName(file.name, existingFileNames)) return UPLOAD_MESSAGES.duplicate;
  return null;
}

export function policyDocumentUploadUrl(policyId: string) {
  return `/api/policies/${encodeURIComponent(policyId)}/documents/upload`;
}

export function policyLoginLocation(policyId: string) {
  return `/login?redirect=${encodeURIComponent(`/admin/policies/${policyId}`)}`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

// The route's fixed 413 and 415 messages. Only these exact strings are shown; any other body (for
// example a hosting-platform 413 page, or anything unexpected) falls back to a local message.
const SERVER_MESSAGES_BY_STATUS: Record<number, readonly string[]> = {
  413: [POLICY_DOCUMENT_UPLOAD_ERRORS.tooLarge],
  415: [
    POLICY_DOCUMENT_UPLOAD_ERRORS.unsupportedType,
    POLICY_DOCUMENT_UPLOAD_ERRORS.extensionMismatch,
    POLICY_DOCUMENT_UPLOAD_ERRORS.invalidDocument,
  ],
};

function knownServerMessage(status: number, body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && (SERVER_MESSAGES_BY_STATUS[status] ?? []).includes(message) ? message : fallback;
}

/**
 * Uploads one document to the existing upload route as multipart/form-data under the field "file".
 * The Content-Type header is left to the browser so it can add the multipart boundary. The route
 * uploads, extracts text and holds an AI job in one request; this never starts generation.
 */
export async function uploadPolicyDocument({
  fetcher,
  policyId,
  file,
  uploadingRef,
  onUploadingChange,
}: {
  fetcher: typeof fetch;
  policyId: string;
  file: File;
  uploadingRef: { current: boolean };
  onUploadingChange: (uploading: boolean) => void;
}): Promise<UploadOutcome> {
  if (uploadingRef.current) {
    return { kind: "busy" };
  }

  uploadingRef.current = true;
  onUploadingChange(true);

  try {
    const formData = new FormData();
    formData.set("file", file);
    const response = await fetcher(policyDocumentUploadUrl(policyId), { method: "POST", body: formData });
    const body = await readJson(response);

    if (response.status === 201) {
      const documentId = field(body, "documentId");
      const extractionStatus = field(body, "extractionStatus");
      if (typeof documentId === "string" && (extractionStatus === "ready" || extractionStatus === "failed")) {
        const failureCode = field(body, "failureCode");
        return {
          kind: "uploaded",
          documentId,
          extractionStatus,
          ...(extractionStatus === "failed" && isDocumentExtractionFailureCode(failureCode) ? { failureCode } : {}),
        };
      }
      return { kind: "error", message: UPLOAD_MESSAGES.incomplete };
    }

    switch (response.status) {
      case 400: {
        // The route's 400 messages are fixed strings ("No file uploaded.", "Uploaded file is empty.").
        const message = field(body, "error");
        return { kind: "error", message: typeof message === "string" && message.trim() ? message : UPLOAD_MESSAGES.invalid };
      }
      case 401:
        return { kind: "login", location: policyLoginLocation(policyId) };
      case 403:
        return { kind: "error", message: UPLOAD_MESSAGES.forbidden };
      case 404:
        return { kind: "error", message: UPLOAD_MESSAGES.notFound };
      case 409:
        // The route's duplicate-object conflict: same message as the panel's own name check.
        return { kind: "error", message: UPLOAD_MESSAGES.duplicate };
      case 413:
        return { kind: "error", message: knownServerMessage(413, body, UPLOAD_MESSAGES.tooLarge) };
      case 415:
        return { kind: "error", message: knownServerMessage(415, body, UPLOAD_MESSAGES.unsupported) };
      case 429:
        return { kind: "error", message: UPLOAD_MESSAGES.rateLimited };
      default:
        return { kind: "error", message: UPLOAD_MESSAGES.failed };
    }
  } catch {
    return { kind: "error", message: UPLOAD_MESSAGES.network };
  } finally {
    uploadingRef.current = false;
    onUploadingChange(false);
  }
}

export type UploadViewState =
  | { status: "idle" }
  | { status: "uploading"; fileName: string }
  | { status: "uploaded"; fileName: string; extractionStatus: ExtractionStatus; failureCode?: DocumentExtractionFailureCode }
  | { status: "error"; message: string };

type UploadViewProps = {
  state: UploadViewState;
  selectedFileName: string | null;
  warning: string | null;
  inputRef?: React.Ref<HTMLInputElement>;
  onFileChange: (file: File | null) => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
};

/** Stateless upload panel, so every state can be rendered and checked without a browser. */
export function PolicyDocumentUploadView({ state, selectedFileName, warning, inputRef, onFileChange, onSubmit }: UploadViewProps) {
  const uploading = state.status === "uploading";

  return (
    <section aria-labelledby="policy-upload-heading" className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="policy-upload-heading" className="text-lg font-semibold text-slate-900">Upload policy document</h3>
          <p className="mt-1 text-sm text-slate-600">The document is stored securely and its text is extracted straight away.</p>
        </div>
        <span className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700">{`PDF or DOCX · up to ${POLICY_DOCUMENT_MAX_SIZE_LABEL}`}</span>
      </div>

      <form onSubmit={onSubmit} className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <label className="flex min-h-11 flex-1 cursor-pointer items-center gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 text-sm text-slate-700 hover:border-[#0b3d91]">
          <UploadCloud aria-hidden="true" className="h-5 w-5 shrink-0 text-[#0b3d91]" />
          <span className="min-w-0 truncate">{selectedFileName ?? "Choose a file"}</span>
          <input
            ref={inputRef}
            type="file"
            name="file"
            accept={ACCEPT_ATTRIBUTE}
            disabled={uploading}
            onChange={(event) => onFileChange(event.target.files?.[0] ?? null)}
            className="sr-only"
          />
        </label>
        <button
          type="submit"
          disabled={uploading || !selectedFileName || Boolean(warning)}
          className="min-h-11 rounded-xl bg-[#0b3d91] px-5 text-sm font-semibold text-white transition hover:bg-[#083069] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {uploading ? "Uploading..." : "Upload document"}
        </button>
      </form>

      {warning ? (
        <p role="alert" className="mt-4 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          {warning}
        </p>
      ) : null}

      {state.status === "uploading" ? (
        <p role="status" aria-live="polite" className="mt-4 flex items-center gap-2 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
          <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
          Uploading and extracting text…
        </p>
      ) : null}

      {state.status === "uploaded" && state.extractionStatus === "ready" ? (
        <p role="status" className="mt-4 flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span><span className="font-semibold">{state.fileName}</span> was uploaded. Text extraction complete.</span>
        </p>
      ) : null}

      {state.status === "uploaded" && state.extractionStatus === "failed" ? (
        <p role="status" className="mt-4 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <span className="font-semibold">{state.fileName}</span> was uploaded, but text extraction failed. The document is
            saved, but its text could not be read.{" "}
            {state.failureCode
              ? DOCUMENT_EXTRACTION_FAILURE_MESSAGES[state.failureCode]
              : "Check that the file is a readable, text-based PDF or DOCX."}
          </span>
        </p>
      ) : null}

      {state.status === "error" ? (
        <p role="alert" className="mt-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <XCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          {state.message}
        </p>
      ) : null}
    </section>
  );
}

/**
 * What the panel does after an upload attempt: the next view state, whether the server-rendered
 * document list must be refreshed, and where to navigate (sign-in), if anywhere.
 */
export function resolveUploadOutcome(outcome: UploadOutcome, fileName: string, current: UploadViewState): {
  state: UploadViewState;
  refresh: boolean;
  navigateTo: string | null;
} {
  switch (outcome.kind) {
    case "uploaded":
      return {
        state: {
          status: "uploaded",
          fileName,
          extractionStatus: outcome.extractionStatus,
          ...(outcome.failureCode ? { failureCode: outcome.failureCode } : {}),
        },
        refresh: true,
        navigateTo: null,
      };
    case "login":
      return { state: current, refresh: false, navigateTo: outcome.location };
    case "error":
      return { state: { status: "error", message: outcome.message }, refresh: false, navigateTo: null };
    case "busy":
      return { state: current, refresh: false, navigateTo: null };
  }
}

export function PolicyDocumentUpload({ policyId, existingFileNames }: { policyId: string; existingFileNames: string[] }) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadingRef = useRef(false);
  const [file, setFile] = useState<File | null>(null);
  const [state, setState] = useState<UploadViewState>({ status: "idle" });

  const warning = file && isDuplicateFileName(file.name, existingFileNames) ? UPLOAD_MESSAGES.duplicate : null;

  function resetInput() {
    setFile(null);
    if (inputRef.current) inputRef.current.value = "";
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uploadingRef.current) return;

    const invalid = validatePolicyDocumentFile(file, existingFileNames);
    if (invalid || !file) {
      setState({ status: "error", message: invalid ?? UPLOAD_MESSAGES.missing });
      return;
    }

    const fileName = file.name;
    const uploadingState: UploadViewState = { status: "uploading", fileName };
    setState(uploadingState);
    const outcome = await uploadPolicyDocument({
      fetcher: fetch,
      policyId,
      file,
      uploadingRef,
      onUploadingChange: () => undefined,
    });

    // Clear the chosen file either way, so the same or a renamed file can be chosen again.
    resetInput();
    const next = resolveUploadOutcome(outcome, fileName, uploadingState);
    setState(next.state.status === "uploading" ? { status: "idle" } : next.state);
    if (next.refresh) router.refresh();
    if (next.navigateTo) router.push(next.navigateTo);
  }

  return (
    <PolicyDocumentUploadView
      state={state}
      selectedFileName={file?.name ?? null}
      warning={warning}
      inputRef={inputRef}
      onFileChange={(next) => {
        setFile(next);
        if (state.status !== "uploading") setState({ status: "idle" });
      }}
      onSubmit={(event) => void handleSubmit(event)}
    />
  );
}
