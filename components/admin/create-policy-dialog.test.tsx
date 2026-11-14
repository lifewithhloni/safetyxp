import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, jest } from "@jest/globals";
import {
  CREATE_POLICY_MESSAGES,
  CreatePolicyForm,
  POLICIES_LOGIN_LOCATION,
  POLICY_DESCRIPTION_LIMIT,
  POLICY_TITLE_LIMIT,
  prepareCreatePolicyPayload,
  submitCreatePolicy,
  type CreatePolicyPayload,
} from "./create-policy-dialog";

function deps(fetcher: typeof fetch, payload: CreatePolicyPayload = { title: "Fire Safety", description: "Evacuation" }) {
  const savingRef = { current: false };
  const onSavingChange = jest.fn<(saving: boolean) => void>();
  return { fetcher, payload, savingRef, onSavingChange };
}

const respond = (status: number, body?: unknown) =>
  jest.fn<typeof fetch>().mockResolvedValue(
    body === undefined ? new Response(null, { status }) : Response.json(body, { status }),
  );

const sentBody = (fetcher: jest.Mock<typeof fetch>) => JSON.parse(String((fetcher.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;

describe("prepareCreatePolicyPayload", () => {
  it("trims the title and description", () => {
    expect(prepareCreatePolicyPayload("  Fire Safety  ", "  Evacuation  \n")).toEqual({ payload: { title: "Fire Safety", description: "Evacuation" } });
  });

  it("sends an empty or whitespace description as null", () => {
    expect(prepareCreatePolicyPayload("T", "")).toEqual({ payload: { title: "T", description: null } });
    expect(prepareCreatePolicyPayload("T", "   \n ")).toEqual({ payload: { title: "T", description: null } });
  });

  it("requires a title", () => {
    expect(prepareCreatePolicyPayload("", "D")).toEqual({ error: CREATE_POLICY_MESSAGES.titleRequired });
    expect(prepareCreatePolicyPayload("    ", "D")).toEqual({ error: CREATE_POLICY_MESSAGES.titleRequired });
  });

  it("enforces the 200-character title limit after trimming", () => {
    expect(prepareCreatePolicyPayload("t".repeat(POLICY_TITLE_LIMIT), "")).toEqual({ payload: { title: "t".repeat(200), description: null } });
    expect(prepareCreatePolicyPayload(`  ${"t".repeat(POLICY_TITLE_LIMIT)}  `, "")).toHaveProperty("payload");
    expect(prepareCreatePolicyPayload("t".repeat(POLICY_TITLE_LIMIT + 1), "")).toEqual({ error: CREATE_POLICY_MESSAGES.titleTooLong });
  });

  it("enforces the 2,000-character description limit after trimming", () => {
    expect(prepareCreatePolicyPayload("T", "d".repeat(POLICY_DESCRIPTION_LIMIT))).toHaveProperty("payload");
    expect(prepareCreatePolicyPayload("T", "d".repeat(POLICY_DESCRIPTION_LIMIT + 1))).toEqual({ error: CREATE_POLICY_MESSAGES.descriptionTooLong });
  });

  it("matches the server limits", () => {
    expect(POLICY_TITLE_LIMIT).toBe(200);
    expect(POLICY_DESCRIPTION_LIMIT).toBe(2000);
  });
});

describe("submitCreatePolicy", () => {
  it("posts JSON to the existing endpoint and returns the created policy id", async () => {
    const fetcher = respond(201, { policy: { id: "policy-new", title: "Fire Safety", description: "Evacuation", status: "draft", created_at: "2026-11-06T09:00:00.000Z" } });
    const input = deps(fetcher);

    await expect(submitCreatePolicy(input)).resolves.toEqual({ kind: "created", policyId: "policy-new" });
    expect(fetcher).toHaveBeenCalledWith("/api/policies", expect.objectContaining({ method: "POST", headers: { "Content-Type": "application/json" } }));
    expect(input.onSavingChange.mock.calls).toEqual([[true], [false]]);
    expect(input.savingRef.current).toBe(false);
  });

  it("sends only title and description, even if the payload object carries more", async () => {
    const fetcher = respond(201, { policy: { id: "p" } });
    const smuggled = { title: "T", description: null, company_id: "company-b", companyId: "company-b", created_by: "admin-b", status: "active", id: "x" } as unknown as CreatePolicyPayload;

    await submitCreatePolicy(deps(fetcher, smuggled));

    expect(sentBody(fetcher)).toEqual({ title: "T", description: null });
    expect(Object.keys(sentBody(fetcher)).sort()).toEqual(["description", "title"]);
  });

  it("treats a success response without a policy id as an error", async () => {
    await expect(submitCreatePolicy(deps(respond(201, { policy: {} })))).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.incomplete });
    await expect(submitCreatePolicy(deps(respond(201)))).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.incomplete });
  });

  it("shows the server's safe validation message on 400", async () => {
    const fetcher = respond(400, { error: "Policy title must be at most 200 characters." });
    await expect(submitCreatePolicy(deps(fetcher))).resolves.toEqual({ kind: "error", message: "Policy title must be at most 200 characters." });
  });

  it("falls back to a generic message on a 400 without a usable message", async () => {
    await expect(submitCreatePolicy(deps(respond(400, {})))).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.invalid });
    await expect(submitCreatePolicy(deps(respond(400)))).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.invalid });
  });

  it("redirects to login with the policies return path on 401", async () => {
    const outcome = await submitCreatePolicy(deps(respond(401, { error: "Unauthorized." })));

    expect(outcome).toEqual({ kind: "login", location: POLICIES_LOGIN_LOCATION });
    expect(POLICIES_LOGIN_LOCATION).toBe("/login?redirect=%2Fadmin%2Fpolicies");
  });

  it("shows a permission error on 403", async () => {
    await expect(submitCreatePolicy(deps(respond(403, { error: "Forbidden." })))).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.forbidden });
  });

  it("shows a rate-limit message on 429", async () => {
    await expect(submitCreatePolicy(deps(respond(429, { error: "Too many requests." })))).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.rateLimited });
  });

  it.each([500, 502, 413, 404])("shows a generic retry message on %i, never the server body", async (status) => {
    const fetcher = respond(status, { error: 'duplicate key value violates unique constraint "policies_pkey"' });
    const outcome = await submitCreatePolicy(deps(fetcher));

    expect(outcome).toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.failed });
    expect(JSON.stringify(outcome)).not.toMatch(/duplicate|policies_pkey/);
  });

  it("shows a connection message when the request fails", async () => {
    const input = deps(jest.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(submitCreatePolicy(input)).resolves.toEqual({ kind: "error", message: CREATE_POLICY_MESSAGES.network });
    expect(input.savingRef.current).toBe(false);
    expect(input.onSavingChange.mock.calls).toEqual([[true], [false]]);
  });

  it("refuses a second submission while the first is in flight", async () => {
    let release: (response: Response) => void = () => undefined;
    const fetcher = jest.fn<typeof fetch>().mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const input = deps(fetcher);

    const first = submitCreatePolicy(input);
    const second = submitCreatePolicy(input);
    await expect(second).resolves.toEqual({ kind: "busy" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    release(Response.json({ policy: { id: "policy-new" } }, { status: 201 }));
    await expect(first).resolves.toEqual({ kind: "created", policyId: "policy-new" });

    // The guard is released afterwards, so a later deliberate submission is possible.
    expect(input.savingRef.current).toBe(false);
  });
});

describe("CreatePolicyForm", () => {
  const render = (props: Partial<Parameters<typeof CreatePolicyForm>[0]> = {}) =>
    renderToStaticMarkup(createElement(CreatePolicyForm, {
      title: "",
      description: "",
      busy: false,
      error: null,
      onTitleChange: () => undefined,
      onDescriptionChange: () => undefined,
      onSubmit: () => undefined,
      onClose: () => undefined,
      ...props,
    }));

  it("is an accessible modal dialog with labelled fields and limits", () => {
    const markup = render();

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('aria-labelledby="create-policy-heading"');
    expect(markup).toContain('id="create-policy-heading"');
    expect(markup).toContain("Policy title");
    expect(markup).toContain('maxLength="200"');
    expect(markup).toContain('maxLength="2000"');
    expect(markup).toContain('aria-label="Close policy creation"');
    expect(markup).toContain(">Cancel<");
    expect(markup).toContain(">Create policy<");
  });

  it("has only title and description fields", () => {
    const markup = render();
    const names = [...markup.matchAll(/name="([^"]+)"/g)].map((match) => match[1]);

    expect(names).toEqual(["title", "description"]);
  });

  it("disables the actions and shows progress while busy", () => {
    const markup = render({ busy: true });

    expect(markup).toContain("Creating policy...");
    expect(markup.match(/disabled=""/g)?.length).toBe(3);
  });

  it("shows an error as an alert", () => {
    expect(render({ error: CREATE_POLICY_MESSAGES.forbidden })).toContain(`role="alert"`);
  });
});
