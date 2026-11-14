/**
 * In-memory stand-in for supabaseAdmin used by AI job worker tests.
 *
 * Table access supports the small query surface the job service uses. The RPCs
 * model the rules in supabase/migrations/014_phase8_durable_ai_jobs.sql (claim as replaced by 017)
 * (token ownership, leases, bounded attempts, all-or-nothing completion) so the
 * TypeScript worker can be exercised end to end. The SQL itself must still be
 * verified against Postgres.
 *
 * Migration 034 (source pins) is modelled too: the pin check constraint on insert, the immutability
 * trigger on update, and the pin checks in complete_ai_generation_job.
 */

export type FakeRow = Record<string, unknown>;
export type FakeDbError = { message: string; code?: string };

const IN_PROGRESS = ["ANALYZING", "GENERATING", "VALIDATING"];
const ACTIVE = ["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "READY_FOR_REVIEW"];
const MAX_ATTEMPTS = 3;
const CONTENT_TYPES = [
  "analysis", "flashcards", "grounding", "key_rules", "learning_objectives",
  "lessons", "quiz_questions", "scenarios", "summary",
];

export function createAiJobDbFake() {
  const tables: Record<string, FakeRow[]> = {
    ai_generation_jobs: [],
    policies: [],
    policy_documents: [],
    campaigns: [],
    generated_content: [],
    audit_logs: [],
    ai_usage_records: [],
  };

  const failures = {
    select: {} as Record<string, FakeDbError>,
    insert: {} as Record<string, FakeDbError>,
    update: {} as Record<string, FakeDbError>,
    rpc: {} as Record<string, FakeDbError>,
  };

  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  // Runs before each insert; lets a test interleave a competing write (e.g. a concurrent enqueue).
  const hooks: { beforeInsert?: (table: string, rows: FakeRow[]) => void } = {};

  // Mirrors idx_ai_generation_jobs_one_active_per_document (migration 015).
  function violatesActiveJobIndex(candidate: FakeRow) {
    return ACTIVE.includes(String(candidate.status)) && tables.ai_generation_jobs.some((row) =>
      ACTIVE.includes(String(row.status))
      && row.company_id === candidate.company_id
      && row.policy_id === candidate.policy_id
      && row.policy_document_id === candidate.policy_document_id
    );
  }
  // Mirrors ai_generation_jobs_source_pin_check (migration 034).
  function violatesSourcePinCheck(candidate: FakeRow) {
    const hash = candidate.source_text_sha256 ?? null;
    const version = candidate.source_extraction_version ?? null;
    if (hash === null && version === null) return false;
    return !(typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && version === 2);
  }

  // Mirrors the prevent_ai_generation_job_source_pin_change trigger (migration 034).
  function changesSourcePin(row: FakeRow, values: FakeRow) {
    return (["source_text_sha256", "source_extraction_version"] as const).some((column) =>
      column in values && (values[column] ?? null) !== (row[column] ?? null));
  }
  let clock = Date.parse("2026-10-19T10:00:00.000Z");

  const now = () => clock;
  const iso = (ms: number) => new Date(ms).toISOString();
  const isPast = (value: unknown) => typeof value === "string" && Date.parse(value) < clock;

  function job(id: unknown) {
    return tables.ai_generation_jobs.find((row) => row.id === id);
  }

  function from(table: string) {
    const filters: Array<(row: FakeRow) => boolean> = [];
    let pendingUpdate: FakeRow | null = null;

    const builder = {
      select: () => builder,
      order: () => builder,
      limit: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      is: (column: string, value: null) => {
        filters.push((row) => (row[column] ?? null) === value);
        return builder;
      },
      // update(...).<filters>.select().maybeSingle(): applies to the first matching row.
      update: (values: FakeRow) => {
        pendingUpdate = values;
        return builder;
      },
      maybeSingle: async () => {
        if (pendingUpdate && failures.update[table]) {
          return { data: null, error: failures.update[table] };
        }
        if (!pendingUpdate && failures.select[table]) {
          return { data: null, error: failures.select[table] };
        }
        const row = (tables[table] ?? []).find((candidate) => filters.every((filter) => filter(candidate)));
        if (row && pendingUpdate && table === "ai_generation_jobs" && changesSourcePin(row, pendingUpdate)) {
          return { data: null, error: { message: "ai_generation_job_source_pin_immutable", code: "P0001" } };
        }
        if (row && pendingUpdate) {
          Object.assign(row, pendingUpdate);
        }
        return { data: row ? { ...row } : null, error: null };
      },
      insert: async (payload: FakeRow | FakeRow[]) => {
        if (failures.insert[table]) {
          return { error: failures.insert[table] };
        }
        const rows = Array.isArray(payload) ? payload : [payload];
        hooks.beforeInsert?.(table, rows);
        if (table === "ai_generation_jobs" && rows.some(violatesSourcePinCheck)) {
          return { error: { code: "23514", message: 'new row violates check constraint "ai_generation_jobs_source_pin_check"' } };
        }
        if (table === "ai_generation_jobs" && rows.some(violatesActiveJobIndex)) {
          return {
            error: {
              code: "23505",
              message: 'duplicate key value violates unique constraint "idx_ai_generation_jobs_one_active_per_document"',
            },
          };
        }
        tables[table].push(...rows.map((row) => ({ ...row })));
        return { error: null };
      },
    };

    return builder;
  }

  const rpcHandlers: Record<string, (args: Record<string, unknown>) => { data: unknown; error: FakeDbError | null }> = {
    // Models claim_ai_generation_jobs as replaced by migration 017.
    claim_ai_generation_jobs(args) {
      for (const row of tables.ai_generation_jobs) {
        if (!IN_PROGRESS.includes(String(row.status))) continue;
        const recoveries = Number(row.lease_expiry_count ?? 0);
        if (row.lease_expires_at == null) {
          // Lease-less work was not leased by the protocol: close it once idle, never reclaim it.
          if (typeof row.updated_at === "string" && Date.parse(row.updated_at) < clock - 30 * 60_000) {
            Object.assign(row, { status: "CANCELLED", closed_reason: "legacy_interrupted" });
          }
        } else if (isPast(row.lease_expires_at) && (Number(row.attempt_count) >= MAX_ATTEMPTS || recoveries >= 1)) {
          Object.assign(row, {
            status: "FAILED",
            closed_reason: recoveries >= 1 ? "repeated_lease_expiry" : "attempts_exhausted",
            lease_expires_at: null,
            next_attempt_at: null,
          });
        }
      }

      const candidates = tables.ai_generation_jobs
        .filter((row) => Number(row.attempt_count) < MAX_ATTEMPTS)
        .filter((row) =>
          (row.status === "QUEUED" && row.generation_requested_at != null
            && (row.next_attempt_at == null || Date.parse(String(row.next_attempt_at)) <= clock))
          || (IN_PROGRESS.includes(String(row.status)) && row.lease_expires_at != null && isPast(row.lease_expires_at)
            && Number(row.lease_expiry_count ?? 0) < 1)
        )
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
        .slice(0, Number(args.p_batch_size));

      for (const row of candidates) {
        Object.assign(row, {
          lease_expiry_count: Number(row.lease_expiry_count ?? 0) + (IN_PROGRESS.includes(String(row.status)) ? 1 : 0),
          status: "ANALYZING",
          attempt_count: Number(row.attempt_count) + 1,
          claimed_at: iso(clock),
          lease_expires_at: iso(clock + Number(args.p_lease_seconds) * 1000),
          next_attempt_at: null,
          worker_token: args.p_worker_token,
          last_message: "Claimed by AI worker.",
        });
      }

      return { data: candidates.map((row) => ({ ...row })), error: null };
    },

    advance_ai_generation_job(args) {
      const row = job(args.p_job_id);
      if (!row || row.worker_token !== args.p_worker_token || !IN_PROGRESS.includes(String(row.status))) {
        return { data: false, error: null };
      }
      Object.assign(row, {
        status: args.p_status,
        last_message: args.p_message,
        lease_expires_at: iso(clock + Number(args.p_lease_seconds) * 1000),
      });
      return { data: true, error: null };
    },

    complete_ai_generation_job(args) {
      const row = job(args.p_job_id);
      if (!row) return { data: "not_found", error: null };
      if (row.worker_token !== args.p_worker_token) return { data: "not_owner", error: null };
      if (["READY_FOR_REVIEW", "APPROVED", "PUBLISHED"].includes(String(row.status))) {
        return { data: "already_completed", error: null };
      }
      if (!IN_PROGRESS.includes(String(row.status))) return { data: "not_owner", error: null };

      // Migration 034: the job's pin must still be its document's source (raised, so nothing is written).
      const raise = (message: string) => ({ data: null, error: { message, code: "P0001" } });
      if ((row.source_text_sha256 ?? null) === null || (row.source_extraction_version ?? null) === null) return raise("source_pin_missing");
      const document = tables.policy_documents.find((candidate) => candidate.id === row.policy_document_id);
      if (!document || document.company_id !== row.company_id || document.policy_id !== row.policy_id) return raise("source_pin_mismatch");
      if (document.processing_status !== "ready") return raise("source_not_ready");
      if ((document.extraction_version ?? null) !== row.source_extraction_version || (document.text_sha256 ?? null) !== row.source_text_sha256) {
        return raise("source_pin_mismatch");
      }

      const contents = args.p_contents as Array<{ content_type: string; content: unknown }>;
      const types = [...new Set(contents.map((entry) => entry.content_type))].sort();
      if (contents.length !== 9 || JSON.stringify(types) !== JSON.stringify(CONTENT_TYPES)) {
        return { data: null, error: { message: "Generated content must contain each content type exactly once", code: "P0001" } };
      }

      // All-or-nothing: check every conflict before writing any row.
      const conflict = tables.generated_content.some((existing) => existing.job_id === row.id);
      if (conflict) {
        return { data: null, error: { message: "duplicate key value violates unique constraint", code: "23505" } };
      }

      for (const entry of contents) {
        tables.generated_content.push({
          company_id: row.company_id,
          policy_id: row.policy_id,
          campaign_id: row.campaign_id,
          job_id: row.id,
          content_type: entry.content_type,
          content: entry.content,
          status: "UNDER_REVIEW",
          source_document_id: row.policy_document_id,
          created_by: row.created_by,
        });
      }
      Object.assign(row, { status: "READY_FOR_REVIEW", last_message: args.p_message, lease_expires_at: null });
      return { data: "completed", error: null };
    },

    fail_ai_generation_job(args) {
      const row = job(args.p_job_id);
      if (!row || row.worker_token !== args.p_worker_token || !IN_PROGRESS.includes(String(row.status))) {
        return { data: "not_owner", error: null };
      }
      const retry = Boolean(args.p_retryable) && Number(row.attempt_count) < MAX_ATTEMPTS;
      Object.assign(row, {
        status: retry ? "QUEUED" : "FAILED",
        next_attempt_at: retry ? iso(clock + Number(args.p_retry_delay_seconds) * 1000) : null,
        worker_token: retry ? null : row.worker_token,
        last_message: args.p_message,
        lease_expires_at: null,
      });
      return { data: row.status, error: null };
    },
  };

  async function rpc(name: string, args: Record<string, unknown>) {
    rpcCalls.push({ name, args });
    if (failures.rpc[name]) {
      return { data: null, error: failures.rpc[name] };
    }
    return rpcHandlers[name](args);
  }

  return {
    client: { from, rpc },
    tables,
    failures,
    hooks,
    rpcCalls,
    now,
    advanceClock: (ms: number) => {
      clock += ms;
    },
    iso,
  };
}

export type AiJobDbFake = ReturnType<typeof createAiJobDbFake>;
