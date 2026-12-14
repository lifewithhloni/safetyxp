import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { PGlite, Transaction } from "@electric-sql/pglite";

/**
 * Phase 8 Task 2D: a Supabase stand-in inside this process, for the local policy-to-campaign pipeline test.
 *
 * - Database: PGlite (in memory) with the real migration files 001-049. They are only read.
 * - REST and RPC: the small part of PostgREST the pipeline uses. Every request is one transaction under the
 *   caller's own role (service_role, or authenticated with the user's id), so grants and RLS really apply.
 *   Anything unsupported fails loudly instead of being guessed.
 * - Auth: the fake session tokens handed out here. Storage: a Map (storage policies are not exercised).
 * - Network: the process-wide fetch serves only LOCAL_URL; every other fetch and every socket is refused and recorded.
 */

export const LOCAL_URL = "http://local-supabase.invalid";
export const SERVICE_KEY = "local-service-key";
export const ANON_KEY = "local-anon-key";

const MIGRATIONS_DIR = path.join(__dirname, "..", "..", "supabase", "migrations");

const PLATFORM_STUB = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
  CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), '') $$;
  CREATE SCHEMA storage; GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL UNIQUE, owner uuid, created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(), public boolean DEFAULT false, avif_autodetection boolean DEFAULT false,
    file_size_limit bigint, allowed_mime_types text[], type text NOT NULL DEFAULT 'STANDARD');
  ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id), name text,
    owner uuid, version text, metadata jsonb, UNIQUE (bucket_id, name));
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON storage.objects TO anon, authenticated, service_role;
`;

type Row = Record<string, unknown>;

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unsupported identifier in local PostgREST: ${name}`);
  return `"${name}"`;
};
const literal = (value: unknown) => `'${String(value).replace(/'/g, "''")}'`;
const columnList = (value: string) => value.split(",").map((column) => {
  // "alias:column->>key", as the review history selects from audit metadata.
  const json = /^([A-Za-z_]+):([a-z_]+)->>([A-Za-z_]+)$/.exec(column.trim());
  return json ? `${ident(json[2])}->>${literal(json[3])} AS "${json[1]}"` : ident(column.trim());
}).join(", ");

/** "(a,"b,c")" of an in.() filter. */
function inValues(list: string): string[] {
  return [...list.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((match) => (match[1] ?? match[2]).replace(/\\(.)/g, "$1"));
}

function condition(column: string, expression: string): string {
  const match = /^(not\.)?(eq|neq|lt|lte|gt|gte|is|in)\.([\s\S]*)$/.exec(expression);
  if (!match) throw new Error(`unsupported filter in local PostgREST: ${column}=${expression.slice(0, 40)}`);
  const [, not, operator, value] = match;
  const name = ident(column);
  const sql = operator === "is"
    ? `${name} IS ${{ null: "NULL", true: "TRUE", false: "FALSE" }[value] ?? "unsupported"}`
    : operator === "in"
      ? (inValues(value).length > 0 ? `${name} IN (${inValues(value).map(literal).join(", ")})` : "false")
      : `${name} ${{ eq: "=", neq: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" }[operator]} ${literal(value)}`;
  return not ? `NOT (${sql})` : `(${sql})`;
}

const NOT_FILTERS = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);

export class LocalSupabase {
  readonly files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>();
  /** Everything that tried to leave the process. Must stay empty. */
  readonly externalAttempts: string[] = [];
  /** Requests this stand-in cannot answer. Must stay empty: a page could otherwise hide the failure. */
  readonly unsupported: string[] = [];
  /** Test-only: changes the arguments of a database function call (for example to store what older code could store). */
  alterRpc: ((name: string, args: Row) => Row) | null = null;
  private readonly users = new Map<string, string>();

  private constructor(readonly db: PGlite) {}

  static async start(seed: (db: PGlite) => Promise<void>): Promise<LocalSupabase> {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    await db.exec(PLATFORM_STUB);
    const files = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name) && name.slice(0, 3) <= "049").sort();
    for (const name of files) {
      const sql = readFileSync(path.join(MIGRATIONS_DIR, name), "utf8");
      // pgcrypto does not exist in PGlite; 001 only uses the built-in gen_random_uuid().
      await db.exec(name.startsWith("001_") ? sql.replace(/create extension if not exists pgcrypto;/i, "") : sql);
    }
    await seed(db);
    const local = new LocalSupabase(db);
    local.guardNetwork();
    return local;
  }

  /** The cookies of a browser signed in as `userId` (the real @supabase/ssr client reads them). */
  signIn(userId: string) {
    const token = `local-user-${userId}`;
    this.users.set(token, userId);
    const value = JSON.stringify({
      access_token: token, refresh_token: "none", token_type: "bearer", expires_in: 86_400,
      expires_at: Math.floor(Date.now() / 1000) + 86_400, user: { id: userId },
    });
    return [{ name: "sb-local-supabase-auth-token", value: `base64-${Buffer.from(value).toString("base64url")}` }];
  }

  /** Direct superuser access, for assertions and test-only faults. */
  async rows<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params)).rows;
  }

  private guardNetwork() {
    globalThis.fetch = async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      const url = new URL(request.url);
      if (url.origin !== LOCAL_URL) {
        this.externalAttempts.push(`fetch ${url.origin}`);
        throw new Error("The pipeline test refuses every network request.");
      }
      return this.serve(request, url).catch((error: unknown) => {
        this.unsupported.push(`${request.method} ${url.pathname}: ${String(error)}`);
        throw error;
      });
    };
    net.Socket.prototype.connect = ((...args: unknown[]) => {
      this.externalAttempts.push(`socket ${JSON.stringify(args[0])?.slice(0, 100)}`);
      throw new Error("The pipeline test refuses every socket.");
    }) as typeof net.Socket.prototype.connect;
  }

  private async serve(request: Request, url: URL): Promise<Response> {
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /i, "");
    const userId = this.users.get(bearer) ?? null;
    const role = userId ? "authenticated" : request.headers.get("apikey") === SERVICE_KEY ? "service_role" : "anon";

    if (url.pathname === "/auth/v1/user") {
      return userId
        ? Response.json({ id: userId, aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" })
        : Response.json({ code: 401, error_code: "bad_jwt", msg: "invalid token" }, { status: 401 });
    }
    if (url.pathname.startsWith("/storage/v1/object/")) return this.serveStorage(request, decodeURIComponent(url.pathname.slice("/storage/v1/object/".length)), role);
    if (!url.pathname.startsWith("/rest/v1/")) throw new Error(`unsupported local request: ${url.pathname}`);

    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
    try {
      return await this.db.transaction(async (tx) => {
        await tx.query("SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true)", [userId ?? "", role]);
        const target = url.pathname.slice("/rest/v1/".length);
        // Catalogue reads happen before the role is taken on; the statement itself runs under it.
        return target.startsWith("rpc/")
          ? this.serveRpc(tx, target.slice(4), this.rpcArguments(target.slice(4), body), role)
          : this.serveTable(tx, request, url, target, body, role);
      }) as Response;
    } catch (error) {
      const { code, message, detail, hint } = error as { code?: string; message?: string; detail?: string; hint?: string };
      if (!code) throw error;
      return Response.json({ code, message, details: detail ?? null, hint: hint ?? null }, { status: code === "42501" ? 403 : code === "23505" ? 409 : 400 });
    }
  }

  private rpcArguments(name: string, body: string | null): Row {
    const args = body ? (JSON.parse(body) as Row) : {};
    return this.alterRpc ? this.alterRpc(name, args) : args;
  }

  private async serveTable(tx: Transaction, request: Request, url: URL, table: string, body: string | null, role: string): Promise<Response> {
    const query = url.searchParams;
    const name = `public.${ident(table)}`;
    const filters = [...query].filter(([key]) => !NOT_FILTERS.has(key));
    const where = filters.length > 0 ? ` WHERE ${filters.map(([column, expression]) => condition(column, expression)).join(" AND ")}` : "";
    const select = query.get("select");
    const columns = !select || select === "*" ? "*" : columnList(select);
    const prefer = request.headers.get("prefer") ?? "";
    const returning = prefer.includes("return=representation") || request.method === "GET";

    let sql: string;
    if (request.method === "GET") {
      const order = query.get("order")?.split(",").map((part) => {
        const [column, ...modifiers] = part.split(".");
        return `${ident(column)}${modifiers.includes("desc") ? " DESC" : " ASC"}${modifiers.includes("nullsfirst") ? " NULLS FIRST" : modifiers.includes("nullslast") ? " NULLS LAST" : ""}`;
      }).join(", ");
      sql = `SELECT ${columns} FROM ${name}${where}${order ? ` ORDER BY ${order}` : ""}`;
      for (const key of ["limit", "offset"]) if (query.has(key)) sql += ` ${key.toUpperCase()} ${Number(query.get(key))}`;
    } else if (request.method === "POST") {
      const parsed = JSON.parse(body!) as Row | Row[];
      const entries = Array.isArray(parsed) ? parsed : [parsed];
      const keys = [...new Set(entries.flatMap((entry) => Object.keys(entry)))].map(ident).join(", ");
      const conflict = query.get("on_conflict") ? ` (${columnList(query.get("on_conflict")!)})` : "";
      const resolution = prefer.includes("resolution=ignore-duplicates") ? ` ON CONFLICT${conflict} DO NOTHING`
        : prefer.includes("resolution=merge-duplicates") ? ` ON CONFLICT${conflict} DO UPDATE SET ${keys.split(", ").map((key) => `${key} = EXCLUDED.${key}`).join(", ")}` : "";
      sql = `INSERT INTO ${name} (${keys}) SELECT ${keys} FROM json_populate_recordset(null::${name}, ${literal(JSON.stringify(entries))}::json)${resolution}`;
    } else if (request.method === "PATCH") {
      const values = JSON.parse(body!) as Row;
      const source = `json_populate_record(null::${name}, ${literal(JSON.stringify(values))}::json)`;
      sql = `UPDATE ${name} SET ${Object.keys(values).map((key) => `${ident(key)} = (SELECT ${ident(key)} FROM ${source})`).join(", ")}${where}`;
    } else if (request.method === "DELETE") {
      sql = `DELETE FROM ${name}${where}`;
    } else {
      throw new Error(`unsupported method in local PostgREST: ${request.method}`);
    }

    await tx.exec(`SET LOCAL ROLE ${role}`);
    if (!returning) {
      await tx.exec(sql);
      return new Response(null, { status: request.method === "POST" ? 201 : 204 });
    }
    const statement = request.method === "GET" ? sql : `${sql} RETURNING ${columns}`;
    const result = await tx.query<{ r: string }>(`WITH q AS (${statement}) SELECT coalesce(json_agg(q), '[]'::json)::text AS r FROM q`);
    return this.answer(JSON.parse(result.rows[0].r) as unknown[], request);
  }

  private answer(rows: unknown[], request: Request): Response {
    const status = request.method === "POST" ? 201 : 200;
    if (!(request.headers.get("accept") ?? "").includes("application/vnd.pgrst.object+json")) {
      return Response.json(rows, { status, headers: { "content-range": rows.length > 0 ? `0-${rows.length - 1}/${rows.length}` : "*/0" } });
    }
    return rows.length === 1
      ? Response.json(rows[0], { status })
      : Response.json({ code: "PGRST116", message: "Cannot coerce the result to a single JSON object", details: `The result contains ${rows.length} rows`, hint: null }, { status: 406 });
  }

  private async serveRpc(tx: Transaction, name: string, args: Row, role: string): Promise<Response> {
    const names = Object.keys(args);
    const candidates = (await tx.query<{ names: string[]; types: string[]; defaults: number; set: boolean; void: boolean }>(`
      SELECT coalesce(p.proargnames[1:p.pronargs], '{}') AS names, p.pronargdefaults AS defaults, p.proretset AS set, p.prorettype = 'void'::regtype AS void,
        ARRAY(SELECT format_type(t, null) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY u(t, n) ORDER BY n) AS types
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1`, [name])).rows
      .filter((fn) => names.every((arg) => fn.names.includes(arg)) && fn.names.filter((arg) => !names.includes(arg)).length <= fn.defaults);
    if (candidates.length !== 1) {
      return Response.json({ code: "PGRST202", message: `Could not find the function public.${name}`, details: null, hint: null }, { status: 404 });
    }
    const [fn] = candidates;
    const call = names.map((arg) => {
      const value = args[arg];
      const type = fn.types[fn.names.indexOf(arg)];
      if (value === null) return `${ident(arg)} => NULL::${type}`;
      if (type.endsWith("[]")) return `${ident(arg)} => ARRAY(SELECT json_array_elements_text(${literal(JSON.stringify(value))}::json))::${type}`;
      return `${ident(arg)} => ${literal(type === "json" || type === "jsonb" ? JSON.stringify(value) : value)}::${type}`;
    }).join(", ");
    await tx.exec(`SET LOCAL ROLE ${role}`);
    const invocation = `public.${ident(name)}(${call})`;
    if (fn.void) {
      await tx.exec(`SELECT ${invocation}`);
      return new Response(null, { status: 204 });
    }
    const result = await tx.query<{ r: string | null }>(fn.set
      ? `SELECT coalesce(json_agg(q), '[]'::json)::text AS r FROM ${invocation} q`
      : `SELECT to_json(q)::text AS r FROM (SELECT ${invocation} AS q) s`);
    return new Response(result.rows[0].r ?? "null", { status: 200, headers: { "content-type": "application/json" } });
  }

  private async serveStorage(request: Request, key: string, role: string): Promise<Response> {
    if (role !== "service_role") throw new Error("the pipeline uses Storage only through the service role");
    if (request.method === "POST") {
      if (this.files.has(key)) return Response.json({ statusCode: "409", error: "Duplicate", message: "The resource already exists" }, { status: 400 });
      this.files.set(key, { bytes: new Uint8Array(await request.arrayBuffer()), type: request.headers.get("content-type") ?? "" });
      return Response.json({ Key: key, Id: randomUUID() });
    }
    if (request.method === "DELETE") {
      const { prefixes } = (await request.json()) as { prefixes: string[] };
      for (const prefix of prefixes) this.files.delete(`${key}/${prefix}`);
      return Response.json([]);
    }
    const file = this.files.get(key.replace(/^authenticated\//, ""));
    return file ? new Response(file.bytes, { headers: { "content-type": file.type } }) : Response.json({ statusCode: "404", error: "not_found", message: "Object not found" }, { status: 400 });
  }
}
