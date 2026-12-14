import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, jest } from "@jest/globals";
import type { PackageReviewActions } from "@/services/ai/package-review-actions";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));

import { PackageDecisionPanel, PackageDecisionView, type PackageDecisionViewProps } from "./package-decision-panel";
import { DECISION_MESSAGES } from "./package-decision";

/** R10.3-2C.4: each state of the Review Decision panel, rendered statically. */

const AVAILABLE: PackageReviewActions = { approve: { available: true, code: "available" }, reject: { available: true, code: "available" } };
const noop = () => {};
const DIGEST = "d".repeat(64);
const GROUNDING = "9".repeat(64);

function view(patch: Partial<PackageDecisionViewProps> = {}) {
  return renderToStaticMarkup(
    <PackageDecisionView
      actions={AVAILABLE} acknowledgementRequired={false} warningCount={0} state={{ status: "idle" }} mode="idle" acknowledged={false} reason="" formError={null}
      onAcknowledgedChange={noop} onReasonChange={noop} onStartApprove={noop} onConfirmApprove={noop} onStartReject={noop} onConfirmReject={noop} onCancel={noop} onRetry={noop}
      {...patch}
    />,
  );
}
const decode = (markup: string) => markup.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"");
const button = (markup: string, label: string) => markup.match(new RegExp(`<button[^>]*>(?:<svg.*?</svg>)?${label}</button>`))?.[0] ?? null;

describe("initial state", () => {
  it("offers Approve package and Reject package, with no acknowledgement when none is required", () => {
    const markup = decode(view());
    expect(markup).toContain("Review Decision");
    expect(markup).toContain("All nine content types are decided together");
    expect(button(markup, "Approve package")).not.toContain('disabled=""');
    expect(button(markup, "Reject package")).not.toContain('disabled=""');
    expect(markup).not.toContain('type="checkbox"');
    expect(markup).not.toContain("<textarea");
    expect(markup).not.toMatch(/role="status"|role="alert"/);
  });

  it("requires the grounding acknowledgement before approval can start", () => {
    const markup = decode(view({ acknowledgementRequired: true, warningCount: 2 }));
    expect(markup).toContain('type="checkbox"');
    expect(markup).toContain("I have reviewed the 2 grounding warnings shown under Grounding Information and accept them for this package.");
    expect(button(markup, "Approve package")).toContain('disabled=""');
    expect(button(markup, "Reject package")).not.toContain('disabled=""');
  });

  it("enables approval once acknowledged", () => {
    const markup = view({ acknowledgementRequired: true, warningCount: 1, acknowledged: true });
    expect(markup).toContain('checked=""');
    expect(button(markup, "Approve package")).not.toContain('disabled=""');
    expect(decode(markup)).toContain("accept it for this package");
  });
});

describe("confirmation and forms", () => {
  it("asks for confirmation before approving", () => {
    const markup = decode(view({ mode: "confirm-approve" }));
    expect(markup).toContain("Approve the whole package? All nine content types will be approved together.");
    expect(button(markup, "Confirm approval")).not.toBeNull();
    expect(button(markup, "Cancel")).not.toBeNull();
    expect(button(markup, "Reject package")).toContain('disabled=""');
  });

  it("asks for a reason before rejecting", () => {
    const markup = decode(view({ mode: "reject-form", reason: "Draft reason" }));
    expect(markup).toContain('<label for="rejection-reason"');
    expect(markup).toMatch(/<textarea[^>]*id="rejection-reason"[^>]*>Draft reason<\/textarea>/);
    expect(markup).toContain("Between 10 and 2,000 characters.");
    expect(button(markup, "Confirm rejection")).not.toBeNull();
    expect(button(markup, "Approve package")).toContain('disabled=""');
  });

  it("shows a missing reason or acknowledgement as an alert", () => {
    expect(view({ mode: "reject-form", formError: DECISION_MESSAGES.reasonRequired })).toContain(`role="alert" class="mt-4 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">${DECISION_MESSAGES.reasonRequired}`);
  });
});

describe("in-flight and outcomes", () => {
  it("disables every control while a decision is being sent, and shows no outcome", () => {
    const markup = decode(view({ mode: "confirm-approve", acknowledgementRequired: true, warningCount: 2, acknowledged: true, state: { status: "pending", kind: "approve" } }));
    expect(markup).toContain(DECISION_MESSAGES.pendingApprove);
    for (const match of markup.match(/<button[^>]*>/g) ?? []) expect(match).toContain('disabled=""');
    expect(markup).toMatch(/<input type="checkbox"[^>]*disabled=""/);
    expect(markup).not.toContain("Package approved");
  });

  it("a confirmed approval shows the server-confirmed message and closes the controls", () => {
    const markup = decode(view({ state: { status: "done", kind: "approve", tone: "success", message: DECISION_MESSAGES.approved, decided: true, retryable: false } }));
    expect(markup).toContain(DECISION_MESSAGES.approved);
    expect(markup).not.toContain("<button");
    expect(markup).toContain('role="status"');
  });

  it("a confirmed rejection likewise", () => {
    const markup = decode(view({ state: { status: "done", kind: "reject", tone: "success", message: DECISION_MESSAGES.rejected, decided: true, retryable: false } }));
    expect(markup).toContain(DECISION_MESSAGES.rejected);
    expect(markup).not.toContain("<button");
  });

  it("a failure is an alert and keeps the controls available", () => {
    const markup = decode(view({ state: { status: "done", kind: "approve", tone: "error", message: "The decision could not be completed. Nothing was changed.", decided: false, retryable: false } }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Nothing was changed.");
    expect(button(markup, "Approve package")).not.toBeNull();
    expect(markup).not.toContain("Retry approval");
  });

  it("an unknown outcome offers a retry of the same decision", () => {
    const markup = decode(view({ mode: "reject-form", reason: "A sufficient reason.", state: { status: "done", kind: "reject", tone: "warning", message: DECISION_MESSAGES.retry, decided: false, retryable: true } }));
    expect(markup).toContain(DECISION_MESSAGES.retry);
    expect(button(markup, "Retry rejection")).not.toBeNull();
  });
});

describe("unavailable decisions", () => {
  it("shows why approval is unavailable while rejection stays possible", () => {
    const markup = decode(view({ actions: { approve: { available: false, code: "grounding_blocked" }, reject: { available: true, code: "available" } } }));
    expect(markup).toContain("The automated grounding check blocks approval of this package.");
    expect(button(markup, "Approve package")).toBeNull();
    expect(button(markup, "Reject package")).not.toBeNull();
  });

  it("offers no controls when no decision is available", () => {
    const markup = decode(view({ actions: { approve: { available: false, code: "package_not_reviewable" }, reject: { available: false, code: "package_not_reviewable" } } }));
    expect(markup).toContain("No decision can be made on this package.");
    expect(markup).toContain("This package is not awaiting review.");
    expect(markup).not.toMatch(/<button|<input|<textarea/);
  });
});

describe("the panel renders without exposing its request values", () => {
  it("never renders the digest or the acknowledgement hash", () => {
    const markup = renderToStaticMarkup(
      <PackageDecisionPanel
        target={{ jobId: "8d401d69-68cc-4f76-8840-5fbc84ba8494", packageDigest: DIGEST, acknowledgement: { required: true, groundingContentSha256: GROUNDING, warningCount: 2 } }}
        actions={AVAILABLE}
      />,
    );
    expect(markup).toContain("Review Decision");
    expect(markup).not.toContain(DIGEST);
    expect(markup).not.toContain(GROUNDING);
    expect(markup).not.toContain("8d401d69-68cc-4f76-8840-5fbc84ba8494");
    expect(markup).not.toMatch(/type="hidden"|data-digest|<form/);
  });
});
