import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "@jest/globals";
import { formatPolicyDate, formatPolicyStatus, PolicyDirectory, policyDetailHref } from "./policy-directory";
import type { PolicyListItem } from "@/services/admin/policy-management.service";

const policies: PolicyListItem[] = [
  { id: "11111111-1111-4111-8111-111111111111", title: "Fire Safety & Evacuation", description: "Alarms, exits and assembly points.", status: "draft", created_at: "2026-11-06T09:00:00.000Z" },
  { id: "22222222-2222-4222-8222-222222222222", title: "Hot Work", description: null, status: "active", created_at: "2026-10-01T09:00:00.000Z" },
  { id: "33333333-3333-4333-8333-333333333333", title: "Legacy Ladder Policy", description: "Superseded.", status: "archived", created_at: "2025-01-15T09:00:00.000Z" },
];

const render = (items: PolicyListItem[]) => renderToStaticMarkup(createElement(PolicyDirectory, { policies: items }));

describe("PolicyDirectory", () => {
  it("renders each policy's real title, description, status and creation date", () => {
    const markup = render(policies);

    expect(markup).toContain("Fire Safety &amp; Evacuation");
    expect(markup).toContain("Alarms, exits and assembly points.");
    expect(markup).toContain("Hot Work");
    expect(markup).toContain("Legacy Ladder Policy");
    expect(markup).toContain("6 Nov 2026");
    expect(markup).toContain('dateTime="2026-11-06T09:00:00.000Z"');
    expect(markup).toContain("1 Oct 2026");
    expect(markup).toContain("15 Jan 2025");
  });

  it("labels draft, active and archived policies", () => {
    const markup = render(policies);

    expect(markup).toContain(">Draft<");
    expect(markup).toContain(">Active<");
    expect(markup).toContain(">Archived<");
    expect(formatPolicyStatus("draft")).toBe("Draft");
    expect(formatPolicyStatus("active")).toBe("Active");
    expect(formatPolicyStatus("archived")).toBe("Archived");
  });

  it("links every policy to its detail route", () => {
    const markup = render(policies);

    for (const policy of policies) {
      expect(markup).toContain(`href="/admin/policies/${policy.id}"`);
    }
    expect(markup.match(/View policy/g)).toHaveLength(3);
    expect(policyDetailHref("a/b?c")).toBe("/admin/policies/a%2Fb%3Fc");
  });

  it("omits the description when a policy has none, without placeholder text", () => {
    const markup = render([policies[1]]);

    expect(markup).toContain("Hot Work");
    expect(markup).not.toMatch(/No description|undefined|null/);
  });

  it("shows the empty state when there are no policies", () => {
    const markup = render([]);

    expect(markup).toContain("No policies yet");
    expect(markup).toContain("Create a policy to get started");
    expect(markup).not.toContain("<ul");
  });

  it("does not invent counts, metrics or data", () => {
    const markup = render(policies);

    expect(markup).not.toMatch(/\b\d+\s+(policies|documents|employees|lessons)\b/i);
    expect(markup).not.toMatch(/%|completion|progress/i);
    expect(markup.match(/<li/g)).toHaveLength(3);
  });

  it("escapes policy text rather than rendering it as HTML", () => {
    const markup = render([{ ...policies[0], title: "<script>alert(1)</script>" }]);

    expect(markup).not.toContain("<script>");
    expect(markup).toContain("&lt;script&gt;");
  });

  it("formats dates in UTC", () => {
    expect(formatPolicyDate("2026-11-06T23:30:00.000Z")).toBe("6 Nov 2026");
  });
});
