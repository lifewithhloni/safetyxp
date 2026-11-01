// Contract tests for acquireCronLock / releaseCronLock against a stateful fake of the
// cron_job_locks table. The fake enforces the UNIQUE(job_name) constraint from
// migration 008 and applies the same filters PostgREST would, so these tests check the
// resulting lock state rather than only the calls made.
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { acquireCronLock, releaseCronLock } from "./scheduler.service";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: jest.fn() },
}));

type LockRow = {
  job_name: string;
  owner_token: string;
  lease_expires_at: string;
  acquired_at: string;
  updated_at: string;
};
type DbError = { message: string; code: string };
type Row = Record<string, unknown>;
type Filter = [operator: "eq" | "lt", column: keyof LockRow, value: string];
type Call = {
  op: "insert" | "update" | "delete";
  payload?: Partial<LockRow>;
  filters: Filter[];
  columns?: string;
};

const NOW = new Date("2026-11-01T12:00:00.000Z");
const LOCK_NAME = "certificate-issuance:company-a:employee-a:campaign-a";
const TTL_MS = 5 * 60 * 1000;

let table: Map<string, LockRow>;
let calls: Call[];
let faults: { insert?: DbError; update?: DbError; delete?: DbError };

function rowMatches(row: LockRow, filters: Filter[]) {
  return filters.every(([operator, column, value]) =>
    operator === "eq" ? row[column] === value : Date.parse(row[column]) < Date.parse(value)
  );
}

function project(row: LockRow, columns?: string) {
  if (!columns) return { ...row };
  return Object.fromEntries(columns.split(",").map((column) => column.trim()).map((column) => [column, row[column as keyof LockRow]]));
}

// Mirrors single()/maybeSingle(): one row -> data; none -> null (maybeSingle) or an error (single).
function singleResult(rows: Row[], terminal: "single" | "maybeSingle") {
  if (rows.length === 1) return { data: rows[0], error: null };
  if (rows.length === 0 && terminal === "maybeSingle") return { data: null, error: null };
  return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
}

function execute(call: Call, terminal: "single" | "maybeSingle") {
  calls.push(call);

  if (call.op === "insert") {
    if (faults.insert) return { data: null, error: faults.insert };
    const row = call.payload as LockRow;
    if (table.has(row.job_name)) {
      return {
        data: null,
        error: { code: "23505", message: 'duplicate key value violates unique constraint "cron_job_locks_job_name_key"' },
      };
    }
    table.set(row.job_name, { ...row });
    return singleResult([project(row, call.columns)], terminal);
  }

  if (call.op === "update") {
    if (faults.update) return { data: null, error: faults.update };
    const changed: Row[] = [];
    for (const [name, row] of table) {
      if (rowMatches(row, call.filters)) {
        const next = { ...row, ...call.payload };
        table.set(name, next);
        changed.push(project(next, call.columns));
      }
    }
    return singleResult(changed, terminal);
  }

  if (faults.delete) return { data: null, error: faults.delete };
  const deleted: Row[] = [];
  for (const [name, row] of table) {
    if (rowMatches(row, call.filters)) {
      table.delete(name);
      deleted.push(project(row, call.columns));
    }
  }
  return singleResult(deleted, terminal);
}

function createBuilder() {
  const call: Call = { op: "insert", filters: [] };
  const builder = {
    insert: (payload: Partial<LockRow>) => {
      call.op = "insert";
      call.payload = payload;
      return builder;
    },
    update: (payload: Partial<LockRow>) => {
      call.op = "update";
      call.payload = payload;
      return builder;
    },
    delete: () => {
      call.op = "delete";
      return builder;
    },
    eq: (column: keyof LockRow, value: string) => {
      call.filters.push(["eq", column, value]);
      return builder;
    },
    lt: (column: keyof LockRow, value: string) => {
      call.filters.push(["lt", column, value]);
      return builder;
    },
    select: (columns?: string) => {
      call.columns = columns;
      return builder;
    },
    single: () => Promise.resolve(execute(call, "single")),
    maybeSingle: () => Promise.resolve(execute(call, "maybeSingle")),
  };
  return builder;
}

function seedLock(overrides: Partial<LockRow> = {}) {
  const row: LockRow = {
    job_name: LOCK_NAME,
    owner_token: "owner-old",
    lease_expires_at: new Date(NOW.getTime() + TTL_MS).toISOString(),
    acquired_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
  table.set(row.job_name, row);
  return row;
}

const fromMock = supabaseAdmin.from as unknown as jest.Mock;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "queueMicrotask"] });
  table = new Map();
  calls = [];
  faults = {};
  fromMock.mockReset();
  fromMock.mockImplementation((tableName: unknown) => {
    if (tableName !== "cron_job_locks") throw new Error(`Unexpected table ${String(tableName)}`);
    return createBuilder();
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("acquireCronLock", () => {
  it("L1: inserts a new lock with the requested name, owner token and expiry", async () => {
    const lock = await acquireCronLock(LOCK_NAME, TTL_MS, "owner-1");

    const expectedExpiry = new Date(NOW.getTime() + TTL_MS).toISOString();
    expect(lock).toEqual(expect.objectContaining({
      acquired: true,
      jobName: LOCK_NAME,
      ownerToken: "owner-1",
      leaseExpiresAt: expectedExpiry,
    }));
    expect(table.get(LOCK_NAME)).toEqual({
      job_name: LOCK_NAME,
      owner_token: "owner-1",
      lease_expires_at: expectedExpiry,
      acquired_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });
    expect(calls.map((call) => call.op)).toEqual(["insert"]);
  });

  it("L2: refuses a second owner while the lock is unexpired, using an expiry-conditional takeover", async () => {
    await acquireCronLock(LOCK_NAME, TTL_MS, "owner-1");
    jest.setSystemTime(new Date(NOW.getTime() + 60_000));

    const second = await acquireCronLock(LOCK_NAME, TTL_MS, "owner-2");

    expect(second.acquired).toBe(false);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-1");
    const takeover = calls.find((call) => call.op === "update");
    expect(takeover?.filters).toEqual([
      ["eq", "job_name", LOCK_NAME],
      ["lt", "lease_expires_at", new Date(NOW.getTime() + 60_000).toISOString()],
    ]);
  });

  it.each([
    ["a PostgREST error object with code 23505", { code: "23505", message: "conflict" }],
    ["an error whose message reports a duplicate key", new Error('duplicate key value violates unique constraint "cron_job_locks_job_name_key"')],
  ])("treats %s as contention rather than acquisition", async (_label, duplicateError) => {
    seedLock();
    faults.insert = duplicateError as DbError;

    const lock = await acquireCronLock(LOCK_NAME, TTL_MS, "owner-2");

    expect(lock.acquired).toBe(false);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-old");
  });

  it("L3: lets a new owner take over an expired lock and replaces the owner token", async () => {
    seedLock({ lease_expires_at: new Date(NOW.getTime() - 1).toISOString() });

    const lock = await acquireCronLock(LOCK_NAME, TTL_MS, "owner-new");

    expect(lock.acquired).toBe(true);
    const stored = table.get(LOCK_NAME);
    expect(stored?.owner_token).toBe("owner-new");
    expect(stored?.owner_token).not.toBe("owner-old");
    expect(stored?.lease_expires_at).toBe(new Date(NOW.getTime() + TTL_MS).toISOString());
    expect(table.size).toBe(1);
  });

  it("does not take over a lock that expires exactly now", async () => {
    seedLock({ lease_expires_at: NOW.toISOString() });

    const lock = await acquireCronLock(LOCK_NAME, TTL_MS, "owner-new");

    expect(lock.acquired).toBe(false);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-old");
  });

  it("rethrows a non-duplicate insert error without touching the table", async () => {
    const permissionError = { code: "42501", message: "permission denied for table cron_job_locks" };
    faults.insert = permissionError;

    await expect(acquireCronLock(LOCK_NAME, TTL_MS, "owner-1")).rejects.toBe(permissionError);
    expect(table.size).toBe(0);
    expect(calls.map((call) => call.op)).toEqual(["insert"]);
  });

  it("rethrows a database error from the expired-lock takeover", async () => {
    seedLock({ lease_expires_at: new Date(NOW.getTime() - 1).toISOString() });
    const updateError = { code: "57014", message: "canceling statement due to statement timeout" };
    faults.update = updateError;

    await expect(acquireCronLock(LOCK_NAME, TTL_MS, "owner-new")).rejects.toBe(updateError);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-old");
  });
});

describe("releaseCronLock", () => {
  it("L4: a previous owner cannot release the lock after it was taken over", async () => {
    seedLock({ lease_expires_at: new Date(NOW.getTime() - 1).toISOString() });
    await acquireCronLock(LOCK_NAME, TTL_MS, "owner-new");

    const released = await releaseCronLock(LOCK_NAME, "owner-old");

    expect(released).toBe(false);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-new");
  });

  it("L5: the current owner releases the lock, filtering by lock name and owner token", async () => {
    await acquireCronLock(LOCK_NAME, TTL_MS, "owner-1");

    const released = await releaseCronLock(LOCK_NAME, "owner-1");

    expect(released).toBe(true);
    expect(table.has(LOCK_NAME)).toBe(false);
    const release = calls.find((call) => call.op === "delete");
    expect(release?.filters).toEqual([
      ["eq", "job_name", LOCK_NAME],
      ["eq", "owner_token", "owner-1"],
    ]);
  });

  it("releases only the named lock and leaves other locks in place", async () => {
    seedLock({ job_name: "certificate-issuance:company-b:employee-b:campaign-b", owner_token: "owner-1" });
    await acquireCronLock(LOCK_NAME, TTL_MS, "owner-1");

    await expect(releaseCronLock(LOCK_NAME, "owner-1")).resolves.toBe(true);

    expect(table.has(LOCK_NAME)).toBe(false);
    expect(table.has("certificate-issuance:company-b:employee-b:campaign-b")).toBe(true);
  });

  it("rethrows a release database error and keeps the lock", async () => {
    await acquireCronLock(LOCK_NAME, TTL_MS, "owner-1");
    const deleteError = { code: "08006", message: "connection failure" };
    faults.delete = deleteError;

    await expect(releaseCronLock(LOCK_NAME, "owner-1")).rejects.toBe(deleteError);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-1");
  });

  it("allows the lock to be acquired again after release", async () => {
    await acquireCronLock(LOCK_NAME, TTL_MS, "owner-1");
    await releaseCronLock(LOCK_NAME, "owner-1");

    const again = await acquireCronLock(LOCK_NAME, TTL_MS, "owner-2");

    expect(again.acquired).toBe(true);
    expect(table.get(LOCK_NAME)?.owner_token).toBe("owner-2");
  });
});
