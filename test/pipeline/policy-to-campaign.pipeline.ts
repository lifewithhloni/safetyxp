import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { NextRequest } from "next/server";
import { ANON_KEY, LOCAL_URL, LocalSupabase, SERVICE_KEY } from "./local-supabase";

/**
 * Phase 8 Task 2D: the whole policy-to-campaign workflow, locally, with the mock AI provider.
 *
 * Real: the route handlers, services, Content Review pages, PDF and DOCX parsers, supabase-js and
 * @supabase/ssr clients, and migrations 001-049 in an in-memory Postgres. Simulated: see local-supabase.ts
 * and next-stubs.tsx. No network, hosted database, Docker, OpenAI key or real document is used.
 *
 * Run: npx tsx --tsconfig test/pipeline/tsconfig.json --test test/pipeline/policy-to-campaign.pipeline.ts
 * (Jest runs it through policy-to-campaign.test.ts)
 */

// Set before any application module is loaded (they are all imported in `before`).
for (const name of Object.keys(process.env)) if (/^(OPENAI|SENTRY|NEXT_PUBLIC|SUPABASE|RESEND|AI_)/.test(name)) delete process.env[name];
Object.assign(process.env, {
  NODE_ENV: "development", AI_PROVIDER: "mock", AI_GENERATION_ENABLED: "true",
  AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT: "500", AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT: "500",
  NEXT_PUBLIC_SUPABASE_URL: LOCAL_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ANON_KEY, SUPABASE_SECRET_KEY: SERVICE_KEY, CRON_SECRET: "local-cron-secret",
});

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-00000000000c";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** A fictional policy. Every line is one sentence of at least eight words. */
const POLICY_LINES = [
  "This fictional policy applies to every employee of the Example Warehouse.",
  "Report all safety hazards to your supervisor immediately after you notice them.",
  "Keep emergency exits clear at all times, including during deliveries and stock counts.",
  "Wear the issued protective equipment in every marked area of the warehouse.",
  "Attend every scheduled evacuation drill and follow the instructions of the fire warden.",
  "Stop work and ask your supervisor whenever a required control is missing.",
  "Employees must follow every requirement of this policy during each working shift.",
  "Record each incident in the site register before the end of the shift.",
];

type Json = Record<string, unknown>;
type Handler = (request: NextRequest, context: never) => Promise<Response>;
type ContentRow = { content_type: string; status: string; content: { prompt_version: string; source_text_sha256: string; data: unknown } };
type RouteName = "policy" | "upload" | "generate" | "cron" | "approve" | "reject" | "materialize" | "campaigns" | "assign" | "publish" | "lesson";

let local: LocalSupabase;
let routes: Record<RouteName, Handler>;
let PackagePage: (props: { params: Promise<{ jobId: string }> }) => Promise<React.ReactNode>;
let ListPage: (props: { searchParams: Promise<Record<string, string>> }) => Promise<React.ReactNode>;
let LessonPage: (props: { params: Promise<{ missionId: string }> }) => Promise<React.ReactNode>;
let stubs: typeof import("./next-stubs");
let Mock: typeof import("@/services/ai/mock-ai-provider").MockAIProvider;
let makeRequest: (url: string, init: RequestInit) => NextRequest;
let findCampaignCopyIssues: typeof import("@/services/ai/generated-package-rules").findCampaignCopyIssues;
let mockCalls: string[] = [];
let openAiCalls = 0;
const countedMethods = new Map<string, unknown>();
const mockPrototype = () => Mock.prototype as unknown as Record<string, unknown>;

before(async () => {
  local = await LocalSupabase.start(async (db) => {
    await db.exec(`
      INSERT INTO auth.users (id, email) VALUES ('${ADMIN_A}', 'admin@a.test'), ('${ADMIN_B}', 'admin@b.test'), ('${EMPLOYEE_A}', 'employee@a.test');
      INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'Example A'), ('${COMPANY_B}', 'Example B');
      INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
        ('${ADMIN_A}', '${COMPANY_A}', 'admin@a.test', 'Ada', 'Admin', 'admin'),
        ('${ADMIN_B}', '${COMPANY_B}', 'admin@b.test', 'Bo', 'Admin', 'admin'),
        ('${EMPLOYEE_A}', '${COMPANY_A}', 'employee@a.test', 'Em', 'Ployee', 'employee');`);
  });
  // connection() only marks a page as dynamic and needs a running Next server; the session checks after it are real.
  (createRequire(__filename)("next/server") as Json).connection = async () => undefined;
  const { NextRequest } = await import("next/server");
  makeRequest = (url, init) => new NextRequest(url, init as never);
  stubs = await import("./next-stubs");
  routes = {
    policy: (await import("@/app/api/policies/route")).POST as Handler,
    upload: (await import("@/app/api/policies/[policyId]/documents/upload/route")).POST as Handler,
    generate: (await import("@/app/api/ai/generate/route")).POST as Handler,
    cron: (await import("@/app/api/cron/process-ai-jobs/route")).POST as unknown as Handler,
    approve: (await import("@/app/api/ai/packages/[jobId]/approve/route")).POST as Handler,
    reject: (await import("@/app/api/ai/packages/[jobId]/reject/route")).POST as Handler,
    materialize: (await import("@/app/api/ai/packages/[jobId]/materialize/route")).POST as Handler,
    campaigns: (await import("@/app/api/admin/campaigns/route")).POST as unknown as Handler,
    assign: (await import("@/app/api/admin/campaigns/[campaignId]/assignments/route")).POST as unknown as Handler,
    publish: (await import("@/app/api/admin/campaigns/[campaignId]/publish/route")).POST as Handler,
    lesson: (await import("@/app/api/training/missions/[missionId]/lesson/route")).POST as Handler,
  };
  PackagePage = (await import("@/app/admin/content-studio/[jobId]/page")).default as typeof PackagePage;
  ListPage = (await import("@/app/admin/content-studio/(list)/page")).default as typeof ListPage;
  LessonPage = (await import("@/app/lesson/[missionId]/page")).default as typeof LessonPage;
  ({ findCampaignCopyIssues } = await import("@/services/ai/generated-package-rules"));

  // Every mock provider call is counted; any call of the OpenAI provider is counted and refused.
  ({ MockAIProvider: Mock } = await import("@/services/ai/mock-ai-provider"));
  for (const name of Object.getOwnPropertyNames(Mock.prototype).filter((key) => key !== "constructor")) {
    const real = mockPrototype()[name] as (...args: unknown[]) => unknown;
    mockPrototype()[name] = function counted(this: unknown, ...args: unknown[]) { mockCalls.push(name); return real.apply(this, args); };
    countedMethods.set(name, mockPrototype()[name]);
  }
  const { OpenAIProvider } = await import("@/services/ai/providers/openai.provider");
  for (const name of Object.getOwnPropertyNames(OpenAIProvider.prototype).filter((key) => key !== "constructor")) {
    (OpenAIProvider.prototype as unknown as Json)[name] = () => { openAiCalls += 1; throw new Error("OpenAI must not be used"); };
  }
});

beforeEach(async () => {
  mockCalls = [];
  for (const [name, method] of countedMethods) mockPrototype()[name] = method;
  signIn(ADMIN_A);
  // Jobs left by an earlier test never run in a later one.
  await local.rows("UPDATE public.ai_generation_jobs SET status = 'CANCELLED' WHERE status = 'QUEUED'");
});

after(() => {
  assert.deepEqual(local.externalAttempts, [], "nothing may try to leave the process");
  assert.equal(openAiCalls, 0);
});

afterEach(() => {
  assert.deepEqual(local.unsupported.splice(0), [], "every request was really answered");
});

// ---------------------------------------------------------------------------
// Steps, each through its real route
// ---------------------------------------------------------------------------

function signIn(userId: string) {
  stubs.session.cookies = local.signIn(userId);
}

async function call(route: RouteName, body: unknown, params: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const form = body instanceof FormData;
  const response = await routes[route](makeRequest("http://localhost:3000/api/pipeline", {
    method: "POST",
    body: form ? body : JSON.stringify(body),
    // A fresh client address per request: rate limits are not what is tested here.
    headers: { ...(form ? {} : { "content-type": "application/json" }), "x-forwarded-for": randomUUID(), ...headers },
  }), { params: Promise.resolve(params) } as never);
  return { status: response.status, body: (await response.json()) as Json };
}

async function docxFile(lines: readonly string[]): Promise<File> {
  const JSZip = (await import("jszip" as string)).default;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${lines.map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`);
  return new File([await zip.generateAsync({ type: "arraybuffer" })], `policy-${randomUUID()}.docx`, { type: DOCX });
}

async function pdfFile(lines: readonly string[]): Promise<File> {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([595, 842]);
  lines.forEach((line, index) => page.drawText(line, { x: 40, y: 780 - index * 24, size: 10, font }));
  return new File([new Uint8Array(await pdf.save())], `policy-${randomUUID()}.pdf`, { type: "application/pdf" });
}

async function upload(file: File) {
  const created = await call("policy", { title: "Example Warehouse Safety Policy" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const policyId = (created.body.policy as { id: string }).id;
  const form = new FormData();
  form.set("file", file);
  return { policyId, ...(await call("upload", form, { policyId })) };
}

async function readyDocument(file?: File) {
  const uploaded = await upload(file ?? await docxFile(POLICY_LINES));
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.extractionStatus, "ready", JSON.stringify(uploaded.body));
  return { policyId: uploaded.policyId, documentId: uploaded.body.documentId as string, heldJobId: uploaded.body.jobId as string };
}

const requestGeneration = (doc: { policyId: string; documentId: string }) => call("generate", { policyId: doc.policyId, policyDocumentId: doc.documentId });

async function runWorker() {
  const run = await call("cron", {}, {}, { authorization: "Bearer local-cron-secret" });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  return run.body.result as Json;
}

async function generated(file?: File) {
  const doc = await readyDocument(file);
  const requested = await requestGeneration(doc);
  assert.equal(requested.status, 202, JSON.stringify(requested.body));
  await runWorker();
  return { ...doc, jobId: requested.body.jobId as string };
}

const jobOf = async (jobId: string) => (await local.rows<{ status: string; attempt_count: number }>("SELECT status, attempt_count FROM public.ai_generation_jobs WHERE id = $1", [jobId]))[0];
const contentRows = (jobId: string) => local.rows<ContentRow>("SELECT content_type, status, content FROM public.generated_content WHERE job_id = $1", [jobId]);
const dataOf = async <T = Json[]>(jobId: string, type: string) => (await contentRows(jobId)).find((row) => row.content_type === type)!.content.data as T;

async function view(jobId: string) {
  const { readAiPackage } = await import("@/services/ai/ai-package-read.service");
  const result = await readAiPackage({ jobId, verifiedCompanyId: COMPANY_A });
  assert.equal(result.kind, "found");
  return (result as Extract<typeof result, { kind: "found" }>).view;
}

/** What the Content Studio decision panel sends: the digest and acknowledgement the server gave it. */
async function decisionBody(jobId: string) {
  const shown = await view(jobId);
  const ack = shown.groundingAcknowledgement;
  return {
    requestId: randomUUID(),
    packageDigest: shown.packageDigest,
    ...(ack.required ? { groundingAcknowledgement: { acknowledged: true, groundingContentSha256: ack.groundingContentSha256, warningCount: ack.warningCount } } : {}),
  };
}

async function approved() {
  const job = await generated();
  assert.equal((await jobOf(job.jobId)).status, "READY_FOR_REVIEW");
  const decision = await call("approve", await decisionBody(job.jobId), { jobId: job.jobId });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  return job;
}

async function draftCampaign() {
  const created = await call("campaigns", { name: "Warehouse campaign", officialDeadline: new Date(Date.now() + 60 * 86_400_000).toISOString() });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.status, "draft");
  return created.body.id as string;
}

/** The employee's own lesson page, as the server renders it. */
const lessonPage = async (missionId: string) => renderToStaticMarkup(await LessonPage({ params: Promise.resolve({ missionId }) }));
const html = (text: unknown) => renderToStaticMarkup(String(text) as never);
const lessonMissions = (campaignId: string) => local.rows<{ id: string; content: string; source_item_id: string }>(
  `SELECT d.id, m.content, m.source_item_id FROM public.daily_missions d JOIN public.learning_modules m ON m.id = d.module_id
   WHERE d.campaign_id = $1 AND d.employee_id = $2 AND d.type = 'lesson' ORDER BY m.order_index`, [campaignId, EMPLOYEE_A]);

const CONTENT_TABLES = ["learning_modules", "quiz_questions", "scenarios", "flashcards"] as const;
const CAMPAIGN_TABLES = [...CONTENT_TABLES, "campaign_ai_packages"] as const;
const campaignCounts = async (campaignId: string) =>
  (await local.rows<Json>(`SELECT ${CAMPAIGN_TABLES.map((table) => `(SELECT count(*)::int FROM public.${table} WHERE campaign_id = $1) AS ${table}`).join(", ")}`, [campaignId]))[0];
const contentTotals = async () =>
  (await local.rows<Json>(`SELECT ${CAMPAIGN_TABLES.map((table) => `(SELECT count(*)::int FROM public.${table}) AS ${table}`).join(", ")}`))[0];
const EMPTY_CAMPAIGN = Object.fromEntries(CAMPAIGN_TABLES.map((table) => [table, 0]));

/** Changes the data one mock provider method returns, for one test. The provider stays the mock. */
function alterMock(method: string, change: (data: Json[]) => unknown) {
  const real = mockPrototype()[method] as (...args: unknown[]) => Promise<{ data: Json[] }>;
  mockPrototype()[method] = async function altered(this: unknown, ...args: unknown[]) {
    const response = await real.apply(this, args);
    return { ...response, data: change(response.data) };
  };
}
const firstItem = (patch: Json) => (items: Json[]) => items.map((item, index) => (index === 0 ? { ...item, ...patch } : item));

/**
 * A generated package whose stored content is changed, as code from before Task 2 could save it. Only what the
 * worker saves is changed: stored content is immutable in the database, and every trigger stays active.
 */
async function generatedWith(type: string, change: (items: Json[]) => unknown) {
  local.alterRpc = (name, args) => {
    if (name !== "complete_ai_generation_job") return args;
    const entries = args.p_contents as { content_type: string; content: { data: Json[] } }[];
    assert.ok(Array.isArray(entries), Object.keys(args).join());
    return { ...args, p_contents: entries.map((entry) => (entry.content_type === type ? { ...entry, content: { ...entry.content, data: change(entry.content.data) } } : entry)) };
  };
  try {
    return await generated();
  } finally {
    local.alterRpc = null;
  }
}

// ---------------------------------------------------------------------------
// The complete workflow
// ---------------------------------------------------------------------------

describe("policy to campaign, with the mock provider", () => {
  for (const [format, makeFile] of [["DOCX", docxFile], ["PDF", pdfFile]] as const) {
    it(`a fictional ${format} policy becomes a draft campaign, which is then published as a separate step`, async () => {
      // 1-2. Upload and extraction.
      const doc = await readyDocument(await makeFile(POLICY_LINES));
      const [document] = await local.rows<{ processing_status: string; extraction_version: number; extracted_text: string; text_sha256: string; storage_path: string }>(
        "SELECT * FROM public.policy_documents WHERE id = $1", [doc.documentId]);
      assert.equal(document.processing_status, "ready");
      assert.equal(document.extraction_version, 2);
      for (const line of POLICY_LINES) assert.ok(document.extracted_text.includes(line), line);
      assert.equal(document.text_sha256, createHash("sha256").update(document.extracted_text, "utf8").digest("hex"));
      assert.ok(local.files.has(`policy-documents/${document.storage_path}`));

      // Upload alone starts nothing.
      await runWorker();
      assert.equal((await jobOf(doc.heldJobId)).status, "QUEUED");
      assert.deepEqual(mockCalls, []);

      // 3-4. The administrator requests generation; the worker calls the mock provider once per step.
      const requested = await requestGeneration(doc);
      assert.equal(requested.status, 202);
      const jobId = requested.body.jobId as string;
      assert.equal(jobId, doc.heldJobId);
      await runWorker();
      assert.deepEqual([...mockCalls].sort(), [
        "analyzePolicy", "generateFlashcards", "generateKeyRules", "generateLearningObjectives", "generateLessons",
        "generateQuiz", "generateScenarios", "generateSummary", "validateContentGrounding",
      ]);
      assert.equal((await jobOf(jobId)).status, "READY_FOR_REVIEW");

      // 5-6. All nine content types are stored, valid and bound to the exact source text.
      const rows = await contentRows(jobId);
      assert.deepEqual(rows.map((row) => row.content_type).sort(),
        ["analysis", "flashcards", "grounding", "key_rules", "learning_objectives", "lessons", "quiz_questions", "scenarios", "summary"]);
      for (const row of rows) {
        assert.equal(row.status, "UNDER_REVIEW");
        assert.equal(row.content.prompt_version, "1.11");
        assert.equal(row.content.source_text_sha256, document.text_sha256);
      }
      // PROMPT_VERSION 1.6: the grounding result is requested issues and references first, verdict last,
      // with every field required; the completion audit records the eligible decision and the issue
      // counts per allowlisted category (codes and counts only).
      const { PROVIDER_OUTPUT_FORMATS, buildStrictTextFormat } = await import("@/services/ai/providers/openai.provider");
      const groundingFormat = buildStrictTextFormat(PROVIDER_OUTPUT_FORMATS.grounding).schema as unknown as { properties: Json; required: string[] };
      assert.deepEqual(Object.keys(groundingFormat.properties), ["issues", "sourceReferences", "grounded", "confidence"]);
      assert.deepEqual(groundingFormat.required, ["issues", "sourceReferences", "grounded", "confidence"]);
      const [completedAudit] = await local.rows<{ metadata: Json }>(
        "SELECT metadata FROM public.audit_logs WHERE entity_id = $1 AND action = 'AI Generation Completed'", [jobId]);
      const groundingAuditDecision = completedAudit.metadata.groundingDecision as Json;
      const categories = completedAudit.metadata.groundingIssueCategories as { version: number; error: Record<string, number>; warning: Record<string, number>; uncategorized: { error: number; warning: number } };
      assert.equal(groundingAuditDecision.outcome, "eligible");
      assert.equal(categories.version, 1);
      assert.deepEqual(categories.error, {});
      assert.equal(Object.values(categories.warning).reduce((sum, count) => sum + count, 0) + categories.uncategorized.warning, groundingAuditDecision.warningIssueCount);
      // PROMPT_VERSION 1.7: the completion audit also records where the issues are (codes and indices only).
      // The mock provider's issues carry no location, so each resolves as "missing"; the grounding
      // call's references are counted against the pinned document and the source text.
      const locations = completedAudit.metadata.groundingIssueLocations as { version: number; issueCount: number; truncated: boolean; entries: Json[]; groundingReferences: { count: number; verbatimCount: number; trustedIdCount: number } };
      assert.equal(locations.version, 1);
      assert.equal(locations.issueCount, groundingAuditDecision.warningIssueCount);
      assert.ok(locations.entries.every((entry) => entry.resolution === "missing" && entry.severity === "warning"));
      assert.equal(locations.groundingReferences.count, groundingAuditDecision.referenceCount);
      assert.equal(locations.groundingReferences.verbatimCount, locations.groundingReferences.count);
      assert.equal(locations.groundingReferences.trustedIdCount, locations.groundingReferences.count);
      const analysis = await dataOf<Json>(jobId, "analysis");
      const objectives = await dataOf<string[]>(jobId, "learning_objectives");
      const lessons = await dataOf(jobId, "lessons");
      const quizQuestions = await dataOf(jobId, "quiz_questions");
      const scenarios = await dataOf(jobId, "scenarios");
      const flashcards = await dataOf(jobId, "flashcards");
      const keyRules = await dataOf(jobId, "key_rules");
      assert.deepEqual(findCampaignCopyIssues({ lessons, quizQuestions, scenarios, flashcards }), []);

      // Learning objectives, and hazards apart from warnings.
      assert.deepEqual(objectives, [
        "Explain the core safety requirements in the policy.",
        "Identify workplace hazards and appropriate reporting steps.",
        "Describe correct emergency response behaviours.",
      ]);
      assert.deepEqual(analysis.learningObjectives, objectives);
      const hazards = analysis.riskAreas as string[];
      const warnings = analysis.importantWarnings as string[];
      assert.deepEqual(hazards, ["Blocked emergency exits", "Unreported workplace hazards"]);
      assert.ok(warnings.includes("Never block emergency exits.") && warnings.includes("Do not bypass emergency equipment or alarms."));
      assert.ok(hazards.every((hazard) => !warnings.includes(hazard)));

      // Server ids, and a verbatim excerpt of this document behind every item.
      const flat = (text: unknown) => String(text).replace(/\s+/g, " ").trim();
      for (const [prefix, items] of [["lesson", lessons], ["quiz", quizQuestions], ["scenario", scenarios], ["flashcard", flashcards], ["rule", keyRules]] as const) {
        assert.deepEqual(items.map((item) => item.id), items.map((_, index) => `${prefix}-${index + 1}`));
        for (const reference of items.flatMap((item) => (item.sourceReferences ?? [item.sourceReference]) as Json[])) {
          assert.equal(reference.sourceDocumentId, doc.documentId);
          assert.ok(flat(document.extracted_text).includes(flat(reference.sourceExcerpt)), flat(reference.sourceExcerpt));
        }
      }

      // 7. Content Studio: the list and the package page show it, with its details.
      assert.ok(renderToStaticMarkup(await ListPage({ searchParams: Promise.resolve({}) })).includes(jobId));
      const render = async () => renderToStaticMarkup(await PackagePage({ params: Promise.resolve({ jobId }) }));
      const page = await render();
      for (const text of [
        ...objectives, ...hazards, ...warnings, ...lessons.map((item) => item.title), ...quizQuestions.map((item) => item.question),
        ...scenarios.map((item) => item.situation), ...flashcards.map((item) => item.front), ...keyRules.map((item) => item.rule),
        "Workplace examples:", "Key takeaways:", "Possible consequences:",
      ]) {
        assert.ok(page.includes(renderToStaticMarkup(String(text) as never)), `Content Studio does not show: ${text}`);
      }
      const shown = await view(jobId);
      assert.equal(shown.eligibility.classification, "READY_FOR_REVIEW");
      assert.equal(shown.actions.approve.available, true);

      // Another company sees and decides nothing.
      signIn(ADMIN_B);
      await assert.rejects(render(), /NEXT_NOT_FOUND/);
      assert.equal((await call("approve", { requestId: randomUUID(), packageDigest: shown.packageDigest }, { jobId })).status, 404);
      signIn(ADMIN_A);

      // 8. Nothing can be copied before approval; approval itself copies and publishes nothing.
      const campaignId = await draftCampaign();
      const totals = await contentTotals();
      const early = await call("materialize", { campaignId }, { jobId });
      assert.deepEqual([early.status, early.body.outcome], [409, "package_not_approved"]);
      const decision = await call("approve", await decisionBody(jobId), { jobId });
      assert.equal(decision.status, 200, JSON.stringify(decision.body));
      assert.equal((await jobOf(jobId)).status, "APPROVED");
      assert.ok((await contentRows(jobId)).every((row) => row.status === "APPROVED"));
      assert.deepEqual(await contentTotals(), totals);
      const approvedPage = await render();
      assert.ok(approvedPage.includes("Warehouse campaign"), "the approved package page offers the draft campaign");
      assert.ok(approvedPage.includes("Ada Admin"), "the review history names the approver");

      // 9. Copy into the draft campaign, which stays an unpublished draft.
      const copied = await call("materialize", { campaignId }, { jobId });
      assert.equal(copied.status, 201, JSON.stringify(copied.body));
      assert.deepEqual(await campaignCounts(campaignId), {
        learning_modules: lessons.length, quiz_questions: quizQuestions.length, scenarios: scenarios.length, flashcards: flashcards.length, campaign_ai_packages: 1,
      });
      const campaignStatus = async () => (await local.rows<Json>("SELECT status FROM public.campaigns WHERE id = $1", [campaignId]))[0].status;
      assert.equal(await campaignStatus(), "draft");

      // 10. The campaign's own rows equal the approved content, item by item, and name their source.
      const itemNumber = (row: Json) => Number(String(row.source_item_id).split("-")[1]);
      const check = async (table: string, type: string, items: Json[], fields: Record<string, string>) => {
        const copies = (await local.rows<Json>(`SELECT t.*, g.job_id, g.content_type FROM public.${table} t
          JOIN public.generated_content g ON g.id = t.source_generated_content_id WHERE t.campaign_id = $1`, [campaignId])).sort((a, b) => itemNumber(a) - itemNumber(b));
        assert.deepEqual(copies.map((row) => row.source_item_id), items.map((item) => item.id));
        copies.forEach((row, index) => {
          for (const [column, key] of Object.entries(fields)) assert.deepEqual(row[column], items[index][key], `${table}.${column}`);
          assert.deepEqual([row.job_id, row.content_type, row.source_document_id], [jobId, type, doc.documentId]);
          assert.ok(String(row.source_reference ?? "").length > 0, `${table} has no source reference`);
        });
        return copies;
      };
      const modules = await check("learning_modules", "lessons", lessons, { title: "title", description: "description", content: "content", estimated_minutes: "estimatedMinutes" });
      assert.ok(modules.every((row) => row.status === "draft"), "copied lessons are unpublished");
      await check("quiz_questions", "quiz_questions", quizQuestions, { question: "question", options: "options", correct_answer: "correctAnswer", explanation: "explanation", difficulty: "difficulty", xp_reward: "xpReward" });
      const copiedScenarios = await check("scenarios", "scenarios", scenarios, { title: "title", situation: "situation", options: "options", correct_response: "correctResponse", explanation: "explanation", learning_objective: "learningObjective", xp_reward: "xpReward" });
      await check("flashcards", "flashcards", flashcards, { front: "front", back: "back", category: "category", difficulty: "difficulty" });
      modules.forEach((row, index) => {
        const heading = (lessons[index].learningObjectives as string[]).length === 1 ? "Learning Objective:" : "Learning Objectives:";
        assert.ok(String(row.content).startsWith(`${heading}\n${(lessons[index].learningObjectives as string[]).map((text) => `- ${text}`).join("\n")}\n\n`));
        for (const text of [...(lessons[index].workplaceExamples as string[]), ...(lessons[index].keyTakeaways as string[])]) assert.ok(String(row.content).includes(`- ${text}`));
      });
      copiedScenarios.forEach((row, index) => {
        for (const { option, consequence } of scenarios[index].consequences as { option: string; consequence: string }[]) assert.ok(String(row.explanation).includes(`- ${option}: ${consequence}`));
      });

      // Existing campaign behaviour: assign an employee, publish as its own step, and take a lesson.
      const assigned = await call("assign", { employeeIds: [EMPLOYEE_A] }, { campaignId });
      assert.ok(assigned.status < 300, JSON.stringify(assigned.body));
      assert.equal(await campaignStatus(), "draft");
      const published = await call("publish", {}, { campaignId });
      assert.equal(published.status, 200, JSON.stringify(published.body));
      assert.equal(await campaignStatus(), "published");
      assert.equal((await jobOf(jobId)).status, "APPROVED", "publishing the campaign does not change the package");
      const missions = await lessonMissions(campaignId);
      assert.equal(missions.length, lessons.length);
      signIn(EMPLOYEE_A);
      for (const mission of missions) {
        // The employee sees the lesson's own objectives in a labelled section, then its body, examples and takeaways.
        const lesson = lessons.find((item) => item.id === mission.source_item_id)!;
        const objectives = lesson.learningObjectives as string[];
        const shownLesson = await lessonPage(mission.id);
        assert.match(shownLesson, new RegExp(`<h2 id="lesson-objective-title"[^>]*>(?:<svg.*?</svg>)?Learning Objective${objectives.length === 1 ? "" : "s"}</h2>`));
        for (const text of objectives) assert.ok(shownLesson.includes(`>${html(text)}</li>`), `the objective is not listed: ${text}`);
        assert.ok(shownLesson.indexOf("lesson-objective-title") < shownLesson.indexOf(html(mission.content.split("\n\n")[1])), "the objective comes first");
        for (const text of [...mission.content.split("\n\n").slice(1), ...(lesson.workplaceExamples as string[]), ...(lesson.keyTakeaways as string[])]) {
          assert.ok(shownLesson.includes(html(text)), `the employee lesson does not show: ${text}`);
        }
        const completed = await call("lesson", { requestId: randomUUID() }, { missionId: mission.id });
        assert.equal(completed.status, 200, JSON.stringify(completed.body));
      }
    });
  }
});

describe("lessons from before the learning objective section", () => {
  it("are still approved, copied unchanged, published, shown without the section and completed", async () => {
    const OLD = "Older lesson body.\n\nSecond paragraph.";
    const job = await generatedWith("lessons", (items) => items.map(({ workplaceExamples, keyTakeaways, ...item }) => {
      assert.ok(workplaceExamples && keyTakeaways);
      return { ...item, content: OLD, learningObjectives: [] };
    }));
    const decision = await call("approve", await decisionBody(job.jobId), { jobId: job.jobId });
    assert.equal(decision.status, 200, JSON.stringify(decision.body));
    const campaignId = await draftCampaign();
    assert.equal((await call("materialize", { campaignId }, { jobId: job.jobId })).status, 201);
    assert.ok((await call("assign", { employeeIds: [EMPLOYEE_A] }, { campaignId })).status < 300);
    assert.equal((await call("publish", {}, { campaignId })).status, 200);
    const [mission] = await lessonMissions(campaignId);
    assert.equal(mission.content, OLD);
    signIn(EMPLOYEE_A);
    const page = await lessonPage(mission.id);
    assert.ok(page.includes("Older lesson body.") && page.includes("Second paragraph."));
    assert.ok(!page.includes("Learning Objective") && !page.includes("lesson-objective-title"));
    assert.equal((await call("lesson", { requestId: randomUUID() }, { missionId: mission.id })).status, 200);
  });
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

describe("documents without usable text", () => {
  it("a PDF without text is kept as failed, creates no job and cannot be generated", async () => {
    const uploaded = await upload(await pdfFile([]));
    assert.equal(uploaded.status, 201);
    assert.deepEqual([uploaded.body.extractionStatus, uploaded.body.jobId], ["failed", null]);
    assert.ok(uploaded.body.failureCode);
    const documentId = uploaded.body.documentId as string;
    assert.equal((await requestGeneration({ policyId: uploaded.policyId, documentId })).status, 409);
    assert.deepEqual(await local.rows("SELECT id FROM public.ai_generation_jobs WHERE policy_document_id = $1", [documentId]), []);
  });

  it("a file that is not a real document is refused and nothing is stored", async () => {
    const files = local.files.size;
    const uploaded = await upload(new File(["not a pdf"], "fake.pdf", { type: "application/pdf" }));
    assert.equal(uploaded.status, 415);
    assert.equal(local.files.size, files);
    assert.deepEqual(await local.rows("SELECT id FROM public.policy_documents WHERE policy_id = $1", [uploaded.policyId]), []);
  });

  it("text changed after the request fails the job before any provider call", async () => {
    const doc = await readyDocument();
    const jobId = (await requestGeneration(doc)).body.jobId as string;
    // The database refuses text that does not match its hash, so the text is replaced with its hash (and structure).
    await assert.rejects(local.rows("UPDATE public.policy_documents SET extracted_text = extracted_text || ' Tampered.' WHERE id = $1", [doc.documentId]), /sha256_mismatch/);
    await local.rows("DELETE FROM public.policy_document_structures WHERE policy_document_id = $1", [doc.documentId]);
    await local.rows(`UPDATE public.policy_documents SET extracted_text = extracted_text || ' Tampered.',
      text_sha256 = encode(sha256(convert_to(extracted_text || ' Tampered.', 'UTF8')), 'hex') WHERE id = $1`, [doc.documentId]);
    await runWorker();
    assert.equal((await jobOf(jobId)).status, "FAILED");
    assert.deepEqual(mockCalls, []);
    assert.deepEqual(await contentRows(jobId), []);
  });
});

describe("invalid AI output never reaches review or a campaign", () => {
  const CASES: [string, string, (items: Json[]) => unknown][] = [
    ["too few items", "generateFlashcards", (items) => items.slice(0, 1)],
    ["a missing required field", "generateQuiz", firstItem({ question: undefined })],
    ["whitespace-only lesson text", "generateLessons", firstItem({ content: " \n " })],
    ["missing workplace examples", "generateLessons", firstItem({ workplaceExamples: [] })],
    ["a missing scenario consequence", "generateScenarios", (items) => firstItem({ consequences: (items[0].consequences as unknown[]).slice(1) })(items)],
    ["repeated answer options", "generateQuiz", (items) => firstItem({ options: [items[0].correctAnswer, items[0].correctAnswer] })(items)],
    ["an answer that is not an option", "generateQuiz", firstItem({ correctAnswer: "Something else" })],
    ["an excerpt that is not in the document", "generateLessons", firstItem({ sourceExcerpt: "This sentence was never part of the uploaded policy document at all." })],
  ];
  for (const [label, method, change] of CASES) {
    it(label, async () => {
      alterMock(method, change);
      const totals = await contentTotals();
      const { jobId } = await generated();
      assert.ok(mockCalls.includes(method));
      assert.deepEqual(await contentRows(jobId), []);
      const job = await jobOf(jobId);
      assert.deepEqual([job.status, job.attempt_count], ["FAILED", 1]);

      // Nothing to approve and nothing to copy.
      const campaignId = await draftCampaign();
      assert.ok((await call("approve", { requestId: randomUUID(), packageDigest: "0".repeat(64) }, { jobId })).status >= 400);
      assert.equal((await call("materialize", { campaignId }, { jobId })).status, 409);
      assert.deepEqual(await campaignCounts(campaignId), EMPTY_CAMPAIGN);
      assert.deepEqual(await contentTotals(), totals);
    });
  }

  it("output that is not even a list is never saved: it counts as a temporary failure and fails after three attempts", async () => {
    alterMock("generateLessons", () => "not a list");
    const { jobId } = await generated();
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      assert.deepEqual(await jobOf(jobId), { status: "QUEUED", attempt_count: attempt - 1 });
      await local.rows("UPDATE public.ai_generation_jobs SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [jobId]);
      await runWorker();
    }
    assert.deepEqual(await jobOf(jobId), { status: "FAILED", attempt_count: 3 });
    assert.deepEqual(await contentRows(jobId), []);
  });

  it("duplicate and overlong model ids are replaced by server ids, so the package still copies", async () => {
    for (const [method, id] of [["generateLessons", "same"], ["generateQuiz", "x".repeat(500)], ["generateScenarios", "same"], ["generateFlashcards", "same"]]) {
      alterMock(method, (items) => items.map((item) => ({ ...item, id })));
    }
    const { jobId } = await approved();
    const campaignId = await draftCampaign();
    assert.equal((await call("materialize", { campaignId }, { jobId })).status, 201);
    for (const table of CONTENT_TABLES) {
      const ids = (await local.rows<{ source_item_id: string }>(`SELECT source_item_id FROM public.${table} WHERE campaign_id = $1`, [campaignId])).map((row) => row.source_item_id);
      assert.ok(ids.length > 0);
      assert.equal(new Set(ids).size, ids.length);
      assert.ok(ids.every((id) => /^(lesson|quiz|scenario|flashcard)-\d+$/.test(id)), ids.join());
    }
  });
});

describe("invalid stored packages", () => {
  const CASES: [string, string, (items: Json[]) => unknown][] = [
    ["duplicate ids", "flashcards", (items) => items.map((item) => ({ ...item, id: "flashcard-1" }))],
    ["a blank field", "scenarios", firstItem({ situation: "  " })],
    ["an overlong id", "lessons", firstItem({ id: "x".repeat(201) })],
  ];
  for (const [label, type, change] of CASES) {
    it(`${label}: approval is refused, rejection works, and the document can be generated again`, async () => {
      const job = await generatedWith(type, change);
      assert.deepEqual((await view(job.jobId)).eligibility.reasons, ["CONTENT_NOT_COPYABLE"]);
      const refused = await call("approve", await decisionBody(job.jobId), { jobId: job.jobId });
      assert.deepEqual([refused.status, refused.body.outcome], [409, "package_invalid"]);
      assert.equal((await jobOf(job.jobId)).status, "READY_FOR_REVIEW");

      const { requestId, packageDigest } = await decisionBody(job.jobId);
      const rejected = await call("reject", { requestId, packageDigest, reason: "The stored content is invalid." }, { jobId: job.jobId });
      assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
      const again = await requestGeneration(job);
      assert.equal(again.status, 202, JSON.stringify(again.body));
      assert.notEqual(again.body.jobId, job.jobId);
      await runWorker();
      assert.equal((await jobOf(again.body.jobId as string)).status, "READY_FOR_REVIEW");
    });
  }
});

describe("campaign-copy failures leave nothing behind", () => {
  it("migration 042 refuses an invalid package that was approved outside the application", async () => {
    // Only the flashcards, the last content type, are invalid.
    const job = await generatedWith("flashcards", (items) => items.map((item) => ({ ...item, id: "flashcard-1" })));
    const body = await decisionBody(job.jobId);
    const ack = body.groundingAcknowledgement;
    await local.rows("SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, $4, $5, $6)",
      [job.jobId, ADMIN_A, body.packageDigest, ack?.groundingContentSha256 ?? null, ack?.warningCount ?? null, body.requestId]);
    assert.equal((await jobOf(job.jobId)).status, "APPROVED");
    const campaignId = await draftCampaign();
    const refused = await call("materialize", { campaignId }, { jobId: job.jobId });
    assert.deepEqual([refused.status, refused.body.outcome], [409, "package_content_invalid"]);
    assert.deepEqual(await campaignCounts(campaignId), EMPTY_CAMPAIGN);
  });

  it("a database failure in the middle of the copy rolls everything back, and a later copy succeeds", async () => {
    const { jobId } = await approved();
    const campaignId = await draftCampaign();
    // Test-only fault in the in-memory database: the second flashcard cannot be written.
    await local.db.exec(`
      CREATE FUNCTION public.pipeline_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.source_item_id = 'flashcard-2' THEN RAISE EXCEPTION 'disk failure' USING ERRCODE = '58030'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER pipeline_test_fault BEFORE INSERT ON public.flashcards FOR EACH ROW EXECUTE FUNCTION public.pipeline_test_fault();`);
    try {
      const failed = await call("materialize", { campaignId }, { jobId });
      assert.deepEqual([failed.status, failed.body.outcome], [500, "materialization_failed"]);
      assert.deepEqual(await campaignCounts(campaignId), EMPTY_CAMPAIGN);
    } finally {
      await local.db.exec("DROP TRIGGER pipeline_test_fault ON public.flashcards; DROP FUNCTION public.pipeline_test_fault();");
    }
    assert.equal((await call("materialize", { campaignId }, { jobId })).status, 201);
  });

  it("another company's, a missing and a published campaign are refused", async () => {
    const { jobId } = await approved();
    signIn(ADMIN_B);
    const foreign = await draftCampaign();
    signIn(ADMIN_A);
    for (const campaignId of [foreign, randomUUID()]) {
      assert.equal((await call("materialize", { campaignId }, { jobId })).status, 404);
      assert.deepEqual(await campaignCounts(campaignId), EMPTY_CAMPAIGN);
    }
    const published = await draftCampaign();
    const first = await approved();
    assert.equal((await call("materialize", { campaignId: published }, { jobId: first.jobId })).status, 201);
    const publication = await call("publish", {}, { campaignId: published });
    assert.equal(publication.status, 200, JSON.stringify(publication.body));
    const counts = await campaignCounts(published);
    assert.equal((await call("materialize", { campaignId: published }, { jobId })).status, 409);
    assert.deepEqual(await campaignCounts(published), counts);
  });
});

describe("duplicate processing and retries", () => {
  it("repeated requests, worker runs, approvals and copies have one effect", async () => {
    const doc = await readyDocument();
    const [one, two] = await Promise.all([requestGeneration(doc), requestGeneration(doc)]);
    assert.equal(one.body.jobId, two.body.jobId);
    const jobId = one.body.jobId as string;
    await Promise.all([runWorker(), runWorker()]);
    await runWorker();
    assert.equal(mockCalls.filter((name) => name === "analyzePolicy").length, 1);
    assert.equal((await contentRows(jobId)).length, 9);

    const body = await decisionBody(jobId);
    assert.equal((await call("approve", body, { jobId })).status, 200);
    assert.equal((await call("approve", body, { jobId })).status, 200, "the same request is answered again");
    assert.equal((await call("approve", { ...body, requestId: randomUUID() }, { jobId })).status, 409);
    assert.equal((await local.rows("SELECT id FROM public.audit_logs WHERE entity_id = $1 AND action ILIKE '%approved%'", [jobId])).length, 1);

    const campaignId = await draftCampaign();
    const copies = await Promise.all([call("materialize", { campaignId }, { jobId }), call("materialize", { campaignId }, { jobId })]);
    assert.deepEqual(copies.map((copy) => copy.status).sort(), [200, 201]);
    const counts = await campaignCounts(campaignId);
    assert.equal((await call("materialize", { campaignId }, { jobId })).status, 200);
    assert.deepEqual(await campaignCounts(campaignId), counts);
    assert.equal(counts.campaign_ai_packages, 1);

    const again = await requestGeneration(doc);
    assert.deepEqual([again.status, again.body.code], [409, "APPROVED_PACKAGE_EXISTS"]);
  });

  it("a temporary provider failure stores nothing, and the next attempt completes the same job", async () => {
    const real = mockPrototype().generateScenarios;
    mockPrototype().generateScenarios = async () => { throw new Error("temporary mock failure"); };
    const { jobId } = await generated();
    let job = await jobOf(jobId);
    assert.deepEqual([job.status, job.attempt_count], ["QUEUED", 1]);
    assert.deepEqual(await contentRows(jobId), []);

    mockPrototype().generateScenarios = real;
    await runWorker();
    assert.equal((await jobOf(jobId)).status, "QUEUED", "the retry delay is respected");
    await local.rows("UPDATE public.ai_generation_jobs SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [jobId]);
    await runWorker();
    job = await jobOf(jobId);
    assert.deepEqual([job.status, job.attempt_count], ["READY_FOR_REVIEW", 2]);
    assert.equal((await contentRows(jobId)).length, 9);
  });

  it("three temporary failures end the job without content", async () => {
    mockPrototype().generateQuiz = async () => { throw new Error("temporary mock failure"); };
    const { jobId } = await generated();
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      await local.rows("UPDATE public.ai_generation_jobs SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [jobId]);
      await runWorker();
    }
    const job = await jobOf(jobId);
    assert.deepEqual([job.status, job.attempt_count], ["FAILED", 3]);
    assert.deepEqual(await contentRows(jobId), []);
  });
});

describe("isolation", () => {
  it("every usage record names the mock provider, and the network guard is active and was never needed", async () => {
    const usage = await local.rows<Json>("SELECT DISTINCT model FROM public.ai_usage_records");
    assert.deepEqual(usage, [{ model: "mock" }]);
    assert.deepEqual(local.externalAttempts, []);
    await assert.rejects(fetch("https://api.openai.com/v1/responses"));
    assert.deepEqual(local.externalAttempts.splice(0), ["fetch https://api.openai.com"]);
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(openAiCalls, 0);
  });
});
