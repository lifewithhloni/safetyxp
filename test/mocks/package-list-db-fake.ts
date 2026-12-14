/**
 * Phase 10 Stage R10.3-2B: an in-memory Supabase client for the package list and history routes.
 *
 * Supports select (plain columns and PostgREST JSON-path aliases "alias:metadata->>key"), eq, in, the
 * (created_at, id) keyset or(), order and limit. RLS is modelled by company: a client only sees rows of
 * its company (null sees nothing; "bypass" models the service role). Writes and RPCs are tripwires
 * that record the attempt and throw. Faults make one table's reads fail or throw with raw messages
 * that must never reach a response.
 */

export type Row = Record<string, unknown>;
export type Filter = ["eq" | "in" | "or", string, unknown];
export type Call = { client: string; table: string; columns: string | null; filters: Filter[]; orders: Array<[string, boolean]>; limit: number | null };
type QueryResult = { data: unknown; error: unknown };
export type Fault = { client?: string; table: string; kind: "error" | "throw" };

export const RAW_DB_ERROR = 'ERROR 42P01: relation "audit_logs" does not exist; SELECT metadata FROM audit_logs';
export const RAW_NETWORK_ERROR = "fetch failed: connect ECONNREFUSED db.internal.example:5432";
const KEYSET = /^created_at\.lt\."([^"]+)",and\(created_at\.eq\."([^"]+)",id\.lt\."([^"]+)"\)$/;
const JSON_PATH = /^([A-Za-z_][A-Za-z0-9_]*):metadata->>([A-Za-z_][A-Za-z0-9_]*)$/;
const PLAIN = /^[a-z_][a-z0-9_]*$/;

function micros(value: unknown): bigint {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(String(value));
  if (!match) throw new Error(`fake: bad timestamp ${String(value)}`);
  return BigInt(Date.parse(`${match[1]}${match[3]}`)) * BigInt(1000) + BigInt((match[2] ?? "").padEnd(6, "0"));
}
function compare(column: string, a: unknown, b: unknown): number {
  if (column.endsWith("_at")) {
    const left = micros(a);
    const right = micros(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** PostgREST's ->> rendering: strings as is, other JSON values as their JSON text, missing as null. */
function jsonText(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function project(row: Row, columns: string): Row {
  const out: Row = {};
  for (const raw of columns.split(",").map((column) => column.trim())) {
    const path = JSON_PATH.exec(raw);
    if (path) {
      const metadata = row.metadata as Row | null | undefined;
      out[path[1]] = jsonText(metadata && typeof metadata === "object" ? metadata[path[2]] : undefined);
    } else if (PLAIN.test(raw)) {
      out[raw] = row[raw];
    } else {
      throw new Error(`fake: unsupported column ${raw}`);
    }
  }
  return out;
}

export function createPackageListDb(seed: Record<string, Row[]>, options: { faults?: Fault[] } = {}) {
  const tables = structuredClone(seed);
  const calls: Call[] = [];
  const writes: string[] = [];

  function run(call: Call, scope: string | null | "bypass"): QueryResult {
    const fault = options.faults?.find((f) => f.table === call.table && (f.client === undefined || f.client === call.client));
    if (fault?.kind === "throw") throw new Error(RAW_NETWORK_ERROR);
    if (fault?.kind === "error") return { data: null, error: { code: "42P01", message: RAW_DB_ERROR, hint: "check the schema" } };
    let rows = (tables[call.table] ?? []).filter((row) => scope === "bypass" || (scope !== null && row.company_id === scope));
    for (const [op, column, value] of call.filters) {
      if (op === "eq") rows = rows.filter((row) => row[column] === value);
      if (op === "in") rows = rows.filter((row) => (value as unknown[]).includes(row[column]));
      if (op === "or") {
        const match = KEYSET.exec(String(value));
        if (!match || match[1] !== match[2]) throw new Error(`fake: unsupported or() expression ${String(value)}`);
        rows = rows.filter((row) => compare("created_at", row.created_at, match[1]) < 0
          || (compare("created_at", row.created_at, match[1]) === 0 && String(row.id) < match[3]));
      }
    }
    rows = [...rows].sort((a, b) => {
      for (const [column, ascending] of call.orders) {
        const result = compare(column, a[column], b[column]);
        if (result !== 0) return ascending ? result : -result;
      }
      return 0;
    });
    if (call.limit !== null) rows = rows.slice(0, call.limit);
    return { data: rows.map((row) => project(row, call.columns ?? "")), error: null };
  }

  function client(name: string, scope: string | null | "bypass") {
    return {
      from(table: string) {
        const call: Call = { client: name, table, columns: null, filters: [], orders: [], limit: null };
        calls.push(call);
        const write = (op: string) => (): never => {
          writes.push(`${name}:${op}:${table}`);
          throw new Error("write attempted");
        };
        const builder = {
          select(columns: string) { call.columns = columns; return builder; },
          eq(column: string, value: unknown) { call.filters.push(["eq", column, value]); return builder; },
          in(column: string, values: unknown[]) { call.filters.push(["in", column, values]); return builder; },
          or(expression: string) { call.filters.push(["or", "", expression]); return builder; },
          order(column: string, { ascending }: { ascending: boolean }) { call.orders.push([column, ascending]); return builder; },
          limit(count: number) { call.limit = count; return builder; },
          then: (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) =>
            Promise.resolve().then(() => run(call, scope)).then(resolve, reject),
          insert: write("insert"),
          update: write("update"),
          upsert: write("upsert"),
          delete: write("delete"),
        };
        return builder;
      },
      rpc(fn: string): never {
        writes.push(`${name}:rpc:${fn}`);
        throw new Error("rpc attempted");
      },
    };
  }

  return { client, calls, writes };
}

export type PackageListDb = ReturnType<typeof createPackageListDb>;
