import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** R10.3-2C.1: the AI Content Review entry in the admin sidebar (and nowhere in employee navigation). */

let mockPathname = "/admin/dashboard";

jest.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: "user-1", fullName: "Local Admin", role: "admin", companyId: "company-1", avatarUrl: null },
    company: { id: "company-1", name: "SafetyXP Local Test Company" },
    signOut: jest.fn(),
  }),
}));

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

import { adminNavigation } from "@/services/admin";
import { employeeExperienceNavigation, employeeNavItems, getNavigationItemsForRole } from "@/constants/navigation";
import { Sidebar } from "./sidebar";

function renderSidebar(pathname: string) {
  mockPathname = pathname;
  return renderToStaticMarkup(createElement(Sidebar, { open: true, onClose: () => {} }));
}

/** The labels of links marked aria-current="page". */
function activeLabels(markup: string) {
  return [...markup.matchAll(/<a[^>]*aria-current="page"[^>]*>.*?<span class="block truncate font-medium">([^<]*)<\/span>/g)].map((match) => match[1]);
}

describe("admin navigation definition", () => {
  beforeEach(() => {
    mockPathname = "/admin/dashboard";
  });

  it("adds exactly one AI Content Review entry for /admin/content-studio, after Policies", () => {
    const entries = adminNavigation.filter((item) => item.href === "/admin/content-studio");
    expect(entries).toEqual([{ label: "AI Content Review", href: "/admin/content-studio", description: "Generated training packages", icon: "content-review" }]);
    const hrefs = adminNavigation.map((item) => item.href);
    expect(hrefs.indexOf("/admin/content-studio")).toBe(hrefs.indexOf("/admin/policies") + 1);
  });

  it("keeps every existing entry, in order, with no duplicates", () => {
    expect(adminNavigation.map((item) => item.href)).toEqual([
      "/admin",
      "/admin/employees",
      "/admin/learning-campaigns",
      "/admin/policies",
      "/admin/content-studio",
      "/admin/reports",
      "/admin/certificates",
      "/admin/settings",
    ]);
    expect(new Set(adminNavigation.map((item) => item.href)).size).toBe(adminNavigation.length);
    expect(new Set(adminNavigation.map((item) => item.label)).size).toBe(adminNavigation.length);
  });

  it("is not part of any employee navigation", () => {
    const employeeHrefs = [
      ...employeeNavItems.map((item) => item.href),
      ...employeeExperienceNavigation.map((item) => item.href),
      ...getNavigationItemsForRole("employee").map((item) => item.href),
    ];
    expect(employeeHrefs.some((href) => href.startsWith("/admin/content-studio"))).toBe(false);
    expect(getNavigationItemsForRole("employee").map((item) => item.href)).not.toContain("/admin");
  });
});

describe("admin sidebar rendering", () => {
  it("renders the AI Content Review link with an icon", () => {
    const markup = renderSidebar("/admin/dashboard");
    const link = markup.match(/<a[^>]*href="\/admin\/content-studio"[^>]*>.*?<\/a>/)?.[0];
    expect(link).toBeDefined();
    expect(link).toContain("<svg");
    expect(link).toContain(">AI Content Review<");
    expect(link).toContain(">Generated training packages<");
    expect(link).not.toContain("aria-current");
  });

  it.each(["/admin/content-studio", "/admin/content-studio/8d401d69-68cc-4f76-8840-5fbc84ba8494"])("highlights only AI Content Review on %s", (pathname) => {
    expect(activeLabels(renderSidebar(pathname))).toEqual(["AI Content Review"]);
  });

  it("does not highlight AI Content Review on other admin pages", () => {
    expect(activeLabels(renderSidebar("/admin/policies"))).toEqual(["Policies"]);
    expect(activeLabels(renderSidebar("/admin/employees"))).toEqual(["Employees"]);
  });

  it("renders every navigation entry", () => {
    const markup = renderSidebar("/admin/dashboard");
    for (const item of adminNavigation) expect(markup).toContain(`href="${item.href}"`);
  });
});
