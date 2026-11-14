import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { getCompanyAdminSupabase } from "@/services/admin/employee-management.service";

/**
 * Company policy management.
 *
 * Since migration 028, clients cannot write public.policies directly; policies are created here,
 * on the server, with the service role. Ownership (company_id), attribution (created_by) and
 * lifecycle (status) always come from the verified administrator profile and the server, never
 * from the request body.
 */

export const POLICY_TITLE_MAX_LENGTH = 200;
export const POLICY_DESCRIPTION_MAX_LENGTH = 2_000;

const ALLOWED_INPUT_FIELDS = new Set(["title", "description"]);

export type PolicyManagementErrorCode = "invalid" | "forbidden" | "not_found" | "database";

export type PolicyStatus = "draft" | "active" | "archived";

/** One row of the admin policy directory. Never includes document text, paths or ownership fields. */
export type PolicyListItem = {
  id: string;
  title: string;
  description: string | null;
  status: PolicyStatus;
  created_at: string;
};

const POLICY_LIST_COLUMNS = "id, title, description, status, created_at";

/**
 * Document metadata for the policy detail page. Deliberately excludes storage_path and
 * extracted_text: the browser never needs where a file is stored or what it says.
 */
export type PolicyDocumentListItem = {
  id: string;
  file_name: string;
  file_type: string | null;
  file_size: number | null;
  processing_status: string;
  created_at: string;
  /**
   * When the current extraction attempt started (migration 031): set by every retry claim, null for a
   * first attempt. Used with created_at as COALESCE(processing_started_at, created_at) to decide
   * "Extraction interrupted" (recovery stage R4c). Optional only so older fixtures stay valid.
   */
  processing_started_at?: string | null;
};

export type PolicyDetail = {
  policy: PolicyListItem;
  documents: PolicyDocumentListItem[];
};

const POLICY_DOCUMENT_COLUMNS = "id, file_name, file_type, file_size, processing_status, created_at, processing_started_at";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Safe, client-presentable failure. `message` never contains database or input content. */
export class PolicyManagementError extends Error {
  constructor(
    readonly code: PolicyManagementErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "PolicyManagementError";
  }
}

/** The verified administrator, as returned by requireAuthenticatedRole. */
export type PolicyAdmin = {
  id: string;
  company_id: string;
};

export type CreatePolicyInput = {
  title: string;
  description: string | null;
};

export type CreatedPolicy = {
  id: string;
  title: string;
  description: string | null;
  status: "draft";
  created_at: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a create-policy request body. Only `title` and an optional `description` are accepted;
 * any other field, including company_id, companyId, created_by, status and id, is rejected rather
 * than ignored, so client-supplied ownership or lifecycle values never pass silently.
 */
export function validateCreatePolicyInput(value: unknown): CreatePolicyInput {
  if (!isPlainObject(value)) {
    throw new PolicyManagementError("invalid", "Policy details must be a JSON object.");
  }

  const unexpected = Object.keys(value).filter((key) => !ALLOWED_INPUT_FIELDS.has(key));
  if (unexpected.length > 0) {
    throw new PolicyManagementError("invalid", "Policy details contain fields that cannot be set.");
  }

  if (typeof value.title !== "string") {
    throw new PolicyManagementError("invalid", "Policy title is required.");
  }
  const title = value.title.trim();
  if (title.length === 0) {
    throw new PolicyManagementError("invalid", "Policy title is required.");
  }
  if (title.length > POLICY_TITLE_MAX_LENGTH) {
    throw new PolicyManagementError("invalid", `Policy title must be at most ${POLICY_TITLE_MAX_LENGTH} characters.`);
  }

  let description: string | null = null;
  if (value.description !== undefined && value.description !== null) {
    if (typeof value.description !== "string") {
      throw new PolicyManagementError("invalid", "Policy description must be text.");
    }
    const trimmed = value.description.trim();
    if (trimmed.length > POLICY_DESCRIPTION_MAX_LENGTH) {
      throw new PolicyManagementError("invalid", `Policy description must be at most ${POLICY_DESCRIPTION_MAX_LENGTH} characters.`);
    }
    description = trimmed.length > 0 ? trimmed : null;
  }

  return { title, description };
}

/**
 * Creates a draft policy owned by the administrator's company.
 *
 * `admin` must be the verified profile from requireAuthenticatedRole; `input` is the untrusted
 * request body and is validated here. The audit entry is best-effort: a failed audit write is
 * reported, but never undoes or fails an already-created policy.
 */
export async function createCompanyPolicy(admin: PolicyAdmin, input: unknown): Promise<CreatedPolicy> {
  if (!admin?.id || !admin.company_id) {
    throw new PolicyManagementError("forbidden", "Company admin access required.");
  }

  const policy = validateCreatePolicyInput(input);

  const { data, error } = await supabaseAdmin
    .from("policies")
    .insert({
      company_id: admin.company_id,
      created_by: admin.id,
      title: policy.title,
      description: policy.description,
      status: "draft",
    })
    .select("id, title, description, status, created_at")
    .single<CreatedPolicy>();

  if (error || !data) {
    throw new PolicyManagementError("database", "Could not create the policy.", { cause: error });
  }

  const { error: auditError } = await supabaseAdmin.from("audit_logs").insert({
    company_id: admin.company_id,
    user_id: admin.id,
    action: "Policy Created",
    entity_type: "policy",
    entity_id: data.id,
    // IDs only: no title, description or document content.
    metadata: { policyId: data.id, companyId: admin.company_id, createdBy: admin.id },
  });

  if (auditError) {
    reportServerError(auditError, {
      component: "policies",
      operation: "write_audit_log",
      failure_scope: "best_effort",
    });
  }

  return {
    id: data.id,
    title: data.title,
    description: data.description,
    status: data.status,
    created_at: data.created_at,
  };
}

/**
 * Lists the verified administrator's company policies, newest first, for the admin directory.
 *
 * Reads go through the administrator's own RLS-scoped session (never the service role), and are
 * additionally filtered by the verified company id. Throws EmployeeAccessError when the caller is
 * not an authenticated company administrator, and a safe PolicyManagementError on database failure.
 */
export async function listCompanyPolicies(): Promise<PolicyListItem[]> {
  const { supabase, profile } = await getCompanyAdminSupabase();

  const { data, error } = await supabase
    .from("policies")
    .select(POLICY_LIST_COLUMNS)
    .eq("company_id", profile.company_id)
    .order("created_at", { ascending: false });

  if (error) {
    throw new PolicyManagementError("database", "Could not load company policies.", { cause: error });
  }

  return (data ?? []) as PolicyListItem[];
}

/**
 * Loads one policy of the verified administrator's company and its document metadata, newest
 * document first, for the admin detail page.
 *
 * Like listCompanyPolicies, reads go through the administrator's RLS-scoped session and are also
 * filtered by the verified company id. A malformed id and another company's policy both produce the
 * same not_found error, so the page cannot be used to probe for policies in other companies.
 */
export async function getCompanyPolicyDetail(policyId: string): Promise<PolicyDetail> {
  const { supabase, profile } = await getCompanyAdminSupabase();

  if (typeof policyId !== "string" || !UUID_PATTERN.test(policyId)) {
    throw new PolicyManagementError("not_found", "Policy not found.");
  }

  const { data: policy, error: policyError } = await supabase
    .from("policies")
    .select(POLICY_LIST_COLUMNS)
    .eq("id", policyId)
    .eq("company_id", profile.company_id)
    .maybeSingle<PolicyListItem>();

  if (policyError) {
    throw new PolicyManagementError("database", "Could not load the policy.", { cause: policyError });
  }
  if (!policy) {
    throw new PolicyManagementError("not_found", "Policy not found.");
  }

  const { data: documents, error: documentsError } = await supabase
    .from("policy_documents")
    .select(POLICY_DOCUMENT_COLUMNS)
    .eq("policy_id", policy.id)
    .eq("company_id", profile.company_id)
    .order("created_at", { ascending: false });

  if (documentsError) {
    throw new PolicyManagementError("database", "Could not load the policy documents.", { cause: documentsError });
  }

  return { policy, documents: (documents ?? []) as PolicyDocumentListItem[] };
}
