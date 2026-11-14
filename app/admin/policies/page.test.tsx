import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PolicyListItem } from "@/services/admin/policy-management.service";

/**
 * /admin/policies page. The shell and dialog are replaced by plain stand-ins (they need a browser
 * router); the directory renders for real. Only listCompanyPolicies is faked.
 */

const mockList = jest.fn<() => Promise<PolicyListItem[]>>();
const mockRedirect = jest.fn<(error: unknown) => never>();

jest.mock("@/features/admin/admin-shell", () => ({
  AdminShell: ({ title, children }: { title: string; children: unknown }) => (
    <div data-shell-title={title}>{children as React.ReactNode}</div>
  ),
}));

jest.mock("@/components/admin/create-policy-dialog", () => ({
  CreatePolicyDialog: () => <button type="button">Create Policy</button>,
}));

jest.mock("@/services/admin/policy-management.service", () => ({
  listCompanyPolicies: () => mockList(),
}));

jest.mock("@/services/admin/employee-management.service", () => {
  class EmployeeAccessError extends Error {
    constructor(readonly reason: "unauthenticated" | "forbidden") {
      super(reason);
    }
  }
  return {
    EmployeeAccessError,
    redirectForEmployeeAccessError: (error: unknown) => mockRedirect(error),
  };
});

import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import AdminPoliciesPage from "./page";

const policy: PolicyListItem = { id: "policy-1", title: "Fire Safety", description: "Evacuation", status: "draft", created_at: "2026-11-06T09:00:00.000Z" };

async function renderPage() {
  return renderToStaticMarkup(await AdminPoliciesPage());
}

beforeEach(() => {
  mockList.mockReset();
  mockRedirect.mockReset().mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
});

describe("/admin/policies", () => {
  it("renders the Policies page with the Create Policy action and the company's policies", async () => {
    mockList.mockResolvedValue([policy]);
    const markup = await renderPage();

    expect(markup).toContain('data-shell-title="Policies"');
    expect(markup).toContain(">Policies</h2>");
    expect(markup).toContain("Create Policy");
    expect(markup).toContain("Fire Safety");
    expect(markup).toContain(">Draft<");
    expect(markup).toContain('href="/admin/policies/policy-1"');
  });

  it("shows the empty state when the company has no policies", async () => {
    mockList.mockResolvedValue([]);
    const markup = await renderPage();

    expect(markup).toContain("No policies yet");
    expect(markup).toContain("Create Policy");
  });

  it("shows a safe error state when loading fails", async () => {
    mockList.mockRejectedValue(new Error('relation "policies" does not exist on host db.internal'));
    const markup = await renderPage();

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Policies could not be loaded");
    expect(markup).not.toMatch(/relation|db\.internal/);
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it.each(["unauthenticated", "forbidden"] as const)("hands a %s access error to the existing redirect handler", async (reason) => {
    const error = new EmployeeAccessError(reason);
    mockList.mockRejectedValue(error);

    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith(error);
  });
});
