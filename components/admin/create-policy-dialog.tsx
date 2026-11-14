"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { policyDetailHref } from "@/components/admin/policy-directory";

// Mirror the server limits in services/admin/policy-management.service.ts. The server stays the authority.
export const POLICY_TITLE_LIMIT = 200;
export const POLICY_DESCRIPTION_LIMIT = 2_000;
export const POLICIES_LOGIN_LOCATION = `/login?redirect=${encodeURIComponent("/admin/policies")}`;

export type CreatePolicyPayload = { title: string; description: string | null };

export type CreatePolicyOutcome =
  | { kind: "created"; policyId: string }
  | { kind: "login"; location: string }
  | { kind: "error"; message: string }
  | { kind: "busy" };

export const CREATE_POLICY_MESSAGES = {
  titleRequired: "Enter a policy title.",
  titleTooLong: `Policy title must be at most ${POLICY_TITLE_LIMIT} characters.`,
  descriptionTooLong: `Policy description must be at most ${POLICY_DESCRIPTION_LIMIT} characters.`,
  invalid: "The policy details are not valid. Please check them and try again.",
  forbidden: "You don't have permission to create policies.",
  rateLimited: "Too many requests. Please wait a minute and try again.",
  failed: "The policy could not be created. Please try again.",
  incomplete: "The policy response was incomplete. Please refresh and try again.",
  network: "The policy could not be created. Check your connection and try again.",
} as const;

/** Trims and checks the form values against the server's limits. Returns the only fields ever sent. */
export function prepareCreatePolicyPayload(title: string, description: string): { payload: CreatePolicyPayload } | { error: string } {
  const trimmedTitle = title.trim();
  const trimmedDescription = description.trim();

  if (!trimmedTitle) return { error: CREATE_POLICY_MESSAGES.titleRequired };
  if (trimmedTitle.length > POLICY_TITLE_LIMIT) return { error: CREATE_POLICY_MESSAGES.titleTooLong };
  if (trimmedDescription.length > POLICY_DESCRIPTION_LIMIT) return { error: CREATE_POLICY_MESSAGES.descriptionTooLong };

  return { payload: { title: trimmedTitle, description: trimmedDescription || null } };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function serverMessage(body: unknown) {
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" && body.error.trim()
    ? body.error
    : null;
}

/**
 * Sends the create request to POST /api/policies. Only `title` and `description` are sent: company,
 * creator and status always come from the server. Concurrent calls sharing `savingRef` are refused.
 */
export async function submitCreatePolicy({
  fetcher,
  payload,
  savingRef,
  onSavingChange,
}: {
  fetcher: typeof fetch;
  payload: CreatePolicyPayload;
  savingRef: { current: boolean };
  onSavingChange: (saving: boolean) => void;
}): Promise<CreatePolicyOutcome> {
  if (savingRef.current) {
    return { kind: "busy" };
  }

  savingRef.current = true;
  onSavingChange(true);

  try {
    const response = await fetcher("/api/policies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: payload.title, description: payload.description }),
    });
    const body = await readJson(response);

    if (response.status === 201) {
      const policy = typeof body === "object" && body !== null && "policy" in body ? (body as { policy: unknown }).policy : null;
      const policyId = typeof policy === "object" && policy !== null && "id" in policy && typeof (policy as { id: unknown }).id === "string"
        ? (policy as { id: string }).id
        : null;
      return policyId ? { kind: "created", policyId } : { kind: "error", message: CREATE_POLICY_MESSAGES.incomplete };
    }

    switch (response.status) {
      case 400:
        // The API's validation messages are generic and never echo input or database details.
        return { kind: "error", message: serverMessage(body) ?? CREATE_POLICY_MESSAGES.invalid };
      case 401:
        return { kind: "login", location: POLICIES_LOGIN_LOCATION };
      case 403:
        return { kind: "error", message: CREATE_POLICY_MESSAGES.forbidden };
      case 429:
        return { kind: "error", message: CREATE_POLICY_MESSAGES.rateLimited };
      default:
        return { kind: "error", message: CREATE_POLICY_MESSAGES.failed };
    }
  } catch {
    return { kind: "error", message: CREATE_POLICY_MESSAGES.network };
  } finally {
    savingRef.current = false;
    onSavingChange(false);
  }
}

type CreatePolicyFormProps = {
  title: string;
  description: string;
  busy: boolean;
  error: string | null;
  onTitleChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
};

/** The dialog body. Stateless so it can be rendered and checked without a browser. */
export function CreatePolicyForm({
  title,
  description,
  busy,
  error,
  onTitleChange,
  onDescriptionChange,
  onSubmit,
  onClose,
}: CreatePolicyFormProps) {
  return (
    <section
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-policy-heading"
      aria-describedby="create-policy-description"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) onClose();
      }}
      className="my-auto max-h-[calc(100vh-2rem)] w-full max-w-2xl overflow-y-auto rounded-3xl border border-slate-200 bg-white p-5 shadow-2xl sm:p-8"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm font-semibold text-[#315a12]">Governance</p>
          <h2 id="create-policy-heading" className="mt-1 text-2xl font-bold tracking-tight text-[#102a43]">Create policy</h2>
          <p id="create-policy-description" className="mt-2 text-sm text-slate-600">
            Create a draft policy for your company. You will upload its document next.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label="Close policy creation"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-60"
        >
          <X aria-hidden="true" size={18} />
        </button>
      </div>

      <form onSubmit={onSubmit} noValidate className="mt-7 space-y-5">
        <label className="block text-sm font-medium text-slate-700">
          Policy title <span aria-hidden="true">*</span>
          <input
            name="title"
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
            required
            aria-required="true"
            maxLength={POLICY_TITLE_LIMIT}
            autoFocus
            autoComplete="off"
            placeholder="e.g. Fire Safety and Emergency Evacuation"
            className="mt-1.5 min-h-11 w-full rounded-xl border border-slate-300 px-3 outline-none focus:border-[#90c822] focus:ring-2 focus:ring-[#9bdc28]/20"
          />
        </label>
        <label className="block text-sm font-medium text-slate-700">
          Description <span className="font-normal text-slate-500">(optional)</span>
          <textarea
            name="description"
            value={description}
            onChange={(event) => onDescriptionChange(event.target.value)}
            maxLength={POLICY_DESCRIPTION_LIMIT}
            rows={4}
            placeholder="What this policy covers and who it applies to."
            className="mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2.5 outline-none focus:border-[#90c822] focus:ring-2 focus:ring-[#9bdc28]/20"
          />
          <span className="mt-1 block text-right text-xs font-normal text-slate-500">
            {description.length}/{POLICY_DESCRIPTION_LIMIT}
          </span>
        </label>
        {error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">{error}</p> : null}
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" onClick={onClose} disabled={busy} className="min-h-11 rounded-xl border border-slate-300 px-4 text-sm font-semibold text-slate-700 disabled:opacity-60">
            Cancel
          </button>
          <button type="submit" disabled={busy} className="min-h-11 rounded-xl bg-[#9bdc28] px-5 text-sm font-semibold text-[#102a43] disabled:opacity-60">
            {busy ? "Creating policy..." : "Create policy"}
          </button>
        </div>
      </form>
    </section>
  );
}

export function CreatePolicyDialog() {
  const router = useRouter();
  const savingRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");

  function openDialog() {
    setOpen(true);
    setError(null);
    setTitle("");
    setDescription("");
    setRedirecting(false);
  }

  function closeDialog() {
    if (busy || redirecting) return;
    setOpen(false);
    setError(null);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (redirecting) return;

    const prepared = prepareCreatePolicyPayload(title, description);
    if ("error" in prepared) {
      setError(prepared.error);
      return;
    }

    setError(null);
    const outcome = await submitCreatePolicy({ fetcher: fetch, payload: prepared.payload, savingRef, onSavingChange: setBusy });

    if (outcome.kind === "created") {
      // Stay disabled while navigating so the policy cannot be submitted twice.
      setRedirecting(true);
      router.push(policyDetailHref(outcome.policyId));
    } else if (outcome.kind === "login") {
      setRedirecting(true);
      router.push(outcome.location);
    } else if (outcome.kind === "error") {
      setError(outcome.message);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#9bdc28] px-5 text-sm font-semibold text-[#102a43] transition hover:bg-[#b6eb6f]"
      >
        <Plus aria-hidden="true" size={17} />
        Create Policy
      </button>

      {open ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-[#071c2b]/60 p-4">
          <CreatePolicyForm
            title={title}
            description={description}
            busy={busy || redirecting}
            error={error}
            onTitleChange={setTitle}
            onDescriptionChange={setDescription}
            onSubmit={(event) => void handleSubmit(event)}
            onClose={closeDialog}
          />
        </div>
      ) : null}
    </>
  );
}
