import { FileText, Sparkles } from "lucide-react";
import type { PolicyDocumentListItem } from "@/services/admin/policy-management.service";
import type { DocumentGenerationState } from "@/services/ai/policy-generation-state.service";
import { formatExtractionStatus } from "@/components/admin/policy-document-list";
import { PolicyGenerationControl } from "@/components/admin/policy-generation-control";

/**
 * Phase 10 Stage R10.3-2C.5: the "AI Training Content" section of the admin policy page. Server
 * component: one row per document with its extraction status and its AI generation state (from the
 * read-only policy-generation-state service) and that state's control. If the state could not be read,
 * the section says so and offers no action (fail closed); the rest of the policy page is unaffected.
 */

export type PolicyGenerationStatesState =
  | Readonly<{ kind: "found"; states: readonly DocumentGenerationState[] }>
  | Readonly<{ kind: "error" }>;

export function PolicyGenerationPanel({ policyId, documents, states }: {
  policyId: string;
  documents: readonly Pick<PolicyDocumentListItem, "id" | "file_name" | "processing_status">[];
  states: PolicyGenerationStatesState;
}) {
  const byDocument = states.kind === "found" ? new Map(states.states.map((state) => [state.documentId, state])) : null;
  return (
    <section aria-labelledby="policy-ai-training-content" className="space-y-3">
      <div>
        <h3 id="policy-ai-training-content" className="flex items-center gap-2 text-lg font-semibold text-slate-900">
          <Sparkles aria-hidden="true" className="h-4 w-4 text-[#0b3d91]" />
          AI Training Content
        </h3>
        <p className="mt-1 text-sm text-slate-600">
          Request AI-generated training content from a document. Every package is reviewed in AI Content Review before it can be used; nothing is published or assigned automatically.
        </p>
      </div>

      {states.kind === "error" ? (
        <p role="alert" className="rounded-3xl border border-rose-200 bg-white p-5 text-sm text-rose-800 shadow-sm">
          The AI generation status could not be loaded, so no generation action is available. Please try again later.
        </p>
      ) : documents.length === 0 ? (
        <p className="rounded-3xl border border-dashed border-slate-300 bg-slate-50 p-5 text-sm text-slate-600">Upload a document to generate training content from it.</p>
      ) : (
        <ul className="space-y-3">
          {documents.map((document) => {
            const state = byDocument?.get(document.id);
            return (
              <li key={document.id} className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="flex min-w-0 items-center gap-1.5 font-semibold text-slate-900">
                    <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
                    <span className="break-all">{document.file_name}</span>
                  </p>
                  <span className="text-xs text-slate-500">{formatExtractionStatus(document.processing_status)}</span>
                </div>
                <div className="mt-3">
                  {state ? (
                    <PolicyGenerationControl
                      policyId={policyId}
                      documentId={document.id}
                      fileName={document.file_name}
                      state={state.state}
                      jobId={state.jobId}
                      extractionReady={document.processing_status === "ready"}
                    />
                  ) : (
                    <p className="text-sm text-slate-700">The generation status of this document is not available, so no action is offered.</p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
