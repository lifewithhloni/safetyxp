import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, jest } from "@jest/globals";
import type { DocumentGenerationStateKind } from "@/services/ai/policy-generation-state.service";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));

import { PolicyGenerationControl, PolicyGenerationControlView, type PolicyGenerationControlViewProps } from "./policy-generation-control";
import { GENERATION_MESSAGES } from "./policy-generation-request";

/** R10.3-2C.5: each state of a document's generation control, rendered statically. */

const JOB = "a1000000-0000-4000-8000-0000000e0001";
const noop = () => {};
function view(patch: Partial<PolicyGenerationControlViewProps> = {}) {
  return renderToStaticMarkup(
    <PolicyGenerationControlView fileName="ladder-policy.pdf" state="NO_JOB" jobId={null} extractionReady view={{ status: "idle" }} onStart={noop} onConfirm={noop} onCancel={noop} {...patch} />,
  ).replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"");
}
const buttons = (markup: string) => (markup.match(/<button[^>]*>.*?<\/button>/g) ?? []).map((b) => b.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]+>/g, ""));

describe("the action offered per state", () => {
  it.each<[DocumentGenerationStateKind, string | null, string]>([
    ["NO_JOB", "Generate training content", "No training content has been generated from this document."],
    ["FAILED", "Generate new package", "The last generation attempt failed."],
    ["CANCELLED", "Generate new package", "The last generation job was cancelled."],
    ["REJECTED", "Generate new package", "The last package was rejected."],
    ["HELD", "Request generation", "A generation job is prepared and waiting for a request."],
    ["REQUESTED", null, "Generation requested. The job is queued for the background worker."],
    ["IN_PROGRESS", null, "Training content is being generated."],
    ["READY_FOR_REVIEW", null, "A generated package is waiting for review."],
    ["APPROVED_OR_PUBLISHED", null, "An approved package already exists for this document, so no new package can be generated."],
    ["INCONSISTENT", null, "The generation status could not be determined, so no action is available."],
  ])("%s", (state, action, text) => {
    const markup = view({ state, jobId: state === "NO_JOB" || state === "INCONSISTENT" ? null : JOB });
    expect(markup).toContain(text);
    expect(buttons(markup)).toEqual(action ? [action] : []);
  });

  it("links to the package for review-ready, approved and rejected packages, and to the in-progress list", () => {
    expect(view({ state: "READY_FOR_REVIEW", jobId: JOB })).toContain(`href="/admin/content-studio/${JOB}">Review package</a>`);
    expect(view({ state: "APPROVED_OR_PUBLISHED", jobId: JOB })).toContain(`href="/admin/content-studio/${JOB}">View package</a>`);
    expect(view({ state: "REJECTED", jobId: JOB })).toContain(`href="/admin/content-studio/${JOB}">View package</a>`);
    expect(view({ state: "REQUESTED", jobId: JOB })).toContain('href="/admin/content-studio?view=in_progress">View in AI Content Review</a>');
    expect(view({ state: "IN_PROGRESS", jobId: JOB })).toContain('href="/admin/content-studio?view=in_progress"');
  });

  it("offers nothing until text extraction is ready", () => {
    for (const state of ["NO_JOB", "HELD", "FAILED", "REJECTED"] as const) {
      const markup = view({ state, extractionReady: false, jobId: state === "NO_JOB" ? null : JOB });
      expect(buttons(markup)).toEqual([]);
      expect(markup).toContain("Text extraction must finish successfully before training content can be generated.");
    }
  });
});

describe("confirmation", () => {
  it("names the document, explains review and costs, and asks to confirm", () => {
    const markup = view({ view: { status: "confirming" } });
    expect(markup).toContain("Generate training content for “ladder-policy.pdf”?");
    expect(markup).toContain("AI will prepare a training package from this document for administrator review.");
    expect(markup).toContain("It is not published or assigned to employees automatically.");
    expect(markup).toContain("Generation uses AI processing capacity and may incur costs.");
    expect(buttons(markup)).toEqual(["Confirm", "Cancel"]);
  });

  it("a rejected package's new generation says a new package is created and the old one is unchanged", () => {
    const markup = view({ state: "REJECTED", jobId: JOB, view: { status: "confirming" } });
    expect(markup).toContain("Generate new package for “ladder-policy.pdf”?");
    expect(markup).toContain("A new package will be created. The previous package and its review history stay unchanged.");
    expect(markup).toContain("may incur costs");
  });

  it("releasing a held job says no second job is created", () => {
    const markup = view({ state: "HELD", jobId: JOB, view: { status: "confirming" } });
    expect(markup).toContain("no second job is created");
  });
});

describe("in flight and outcomes", () => {
  it("disables both buttons while the request is pending", () => {
    const markup = view({ view: { status: "pending" } });
    expect(markup).toContain(GENERATION_MESSAGES.pending);
    for (const button of markup.match(/<button[^>]*>/g) ?? []) expect(button).toContain('disabled=""');
  });

  it("a server-confirmed job shows the message and a link to it, and closes the action", () => {
    const markup = view({ view: { status: "done", tone: "success", message: GENERATION_MESSAGES.queued, jobId: JOB } });
    expect(markup).toContain(GENERATION_MESSAGES.queued);
    expect(markup).toContain(`href="/admin/content-studio/${JOB}">Open in AI Content Review</a>`);
    expect(buttons(markup)).toEqual([]);
  });

  it("a failure is an alert with no job link, and the action can be chosen again deliberately", () => {
    const markup = view({ view: { status: "done", tone: "error", message: GENERATION_MESSAGES.disabled, jobId: null } });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(GENERATION_MESSAGES.disabled);
    expect(markup).not.toContain("Open in AI Content Review");
    expect(buttons(markup)).toEqual(["Generate training content"]);
  });
});

describe("the wrapper", () => {
  it("renders the idle control", () => {
    const markup = renderToStaticMarkup(
      <PolicyGenerationControl policyId="a1000000-0000-4000-8000-00000000f001" documentId="a1000000-0000-4000-8000-0000000d0001" fileName="ladder-policy.pdf" state="NO_JOB" jobId={null} extractionReady />,
    );
    expect(markup).toContain('aria-label="Generate training content for ladder-policy.pdf"');
    expect(markup).not.toMatch(/<form|type="hidden"/);
  });
});
