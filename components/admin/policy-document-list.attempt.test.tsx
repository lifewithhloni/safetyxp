import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, jest } from "@jest/globals";

// Recovery stage R4c: "Extraction interrupted" is judged from the current attempt's start,
// COALESCE(processing_started_at, created_at), and the admin list offers Retry for failed or
// interrupted documents only. One server timestamp (`now`) is used for every row.

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));

import {
  canRetryDocument,
  extractionAttemptStartedAt,
  isDocumentExtractionInterrupted,
  PolicyDocumentList,
} from "./policy-document-list";
import type { PolicyDocumentListItem } from "@/services/admin/policy-management.service";

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const POLICY_ID = "11111111-1111-4111-8111-111111111111";
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const doc = (id: string, processing_status: string, created_at: string, processing_started_at?: string | null): PolicyDocumentListItem =>
  ({ id, file_name: `${id}.pdf`, file_type: "application/pdf", file_size: 1024, processing_status, created_at, processing_started_at });
const render = (items: PolicyDocumentListItem[], options: { now?: number; policyId?: string } = {}) =>
  renderToStaticMarkup(createElement(PolicyDocumentList, { documents: items, now: NOW, policyId: POLICY_ID, ...options }));
const rowOf = (html: string, fileName: string) => {
  const start = html.indexOf(`${fileName}</p>`);
  const end = html.indexOf("</li>", start);
  return html.slice(start, end);
};

describe("COALESCE(processing_started_at, created_at)", () => {
  it("1. falls back to created_at for a first attempt (processing_started_at null or absent)", () => {
    expect(extractionAttemptStartedAt(doc("a", "queued", minutesAgo(30), null))).toBe(minutesAgo(30));
    expect(extractionAttemptStartedAt(doc("a", "queued", minutesAgo(30)))).toBe(minutesAgo(30));
    expect(isDocumentExtractionInterrupted(doc("a", "queued", minutesAgo(30), null), NOW)).toBe(true);
    expect(isDocumentExtractionInterrupted(doc("a", "queued", minutesAgo(5), null), NOW)).toBe(false);
  });

  it("2. a fresh retry timestamp overrides an old upload time", () => {
    const retrying = doc("a", "extracting", minutesAgo(60 * 24), minutesAgo(1));
    expect(extractionAttemptStartedAt(retrying)).toBe(minutesAgo(1));
    expect(isDocumentExtractionInterrupted(retrying, NOW)).toBe(false);
    expect(rowOf(render([retrying]), "a.pdf")).toContain("Extracting text");
    expect(rowOf(render([retrying]), "a.pdf")).not.toContain("Extraction interrupted");
  });

  it("3. an old retry timestamp is interrupted", () => {
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(60 * 24), minutesAgo(11)), NOW)).toBe(true);
    // Even when the upload itself was recent (not possible in practice, but the attempt time decides).
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(1), minutesAgo(11)), NOW)).toBe(true);
  });

  it("4. exactly ten minutes is not interrupted; 5. just over ten minutes is", () => {
    const exactly = new Date(NOW - 10 * 60_000).toISOString();
    const justOver = new Date(NOW - 10 * 60_000 - 1).toISOString();
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(600), exactly), NOW)).toBe(false);
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(600), justOver), NOW)).toBe(true);
    expect(isDocumentExtractionInterrupted(doc("a", "queued", exactly, null), NOW)).toBe(false);
    expect(isDocumentExtractionInterrupted(doc("a", "queued", justOver, null), NOW)).toBe(true);
  });

  it("6. a future retry timestamp is never interrupted", () => {
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(600), minutesAgo(-60)), NOW)).toBe(false);
  });

  it.each([
    ["not a date"],
    ["12"],
    ["2026-11-13"],
    ["2026-11-13T11:00:00"], // no time zone
    [""],
  ])("7. a malformed retry timestamp (%j) is never interrupted, even with an old upload time", (value) => {
    // COALESCE picks the non-null value, as in SQL; an unparseable one is treated as unknown.
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(600), value), NOW)).toBe(false);
  });

  it("8. missing timestamps are never interrupted", () => {
    const missing = { id: "a", file_name: "a.pdf", file_type: null, file_size: null, processing_status: "extracting" } as unknown as PolicyDocumentListItem;
    expect(isDocumentExtractionInterrupted(missing, NOW)).toBe(false);
    expect(isDocumentExtractionInterrupted(doc("a", "extracting", minutesAgo(600), minutesAgo(600)), undefined)).toBe(false);
  });

  it("9. ready and failed documents keep their status presentation, whatever the timestamps", () => {
    const html = render([
      doc("ready", "ready", minutesAgo(600), minutesAgo(600)),
      doc("failed", "failed", minutesAgo(600), minutesAgo(600)),
    ]);
    expect(rowOf(html, "ready.pdf")).toContain("Text extracted");
    expect(rowOf(html, "failed.pdf")).toContain("Extraction failed");
    expect(html).not.toContain("Extraction interrupted");
  });
});

describe("Retry action visibility in the admin document list", () => {
  const documents = [
    doc("failed", "failed", minutesAgo(30)),
    doc("interrupted", "extracting", minutesAgo(600), minutesAgo(30)),
    doc("interrupted-first", "queued", minutesAgo(30), null),
    doc("ready", "ready", minutesAgo(600)),
    doc("recent-queued", "queued", minutesAgo(2), null),
    doc("recent-extracting", "extracting", minutesAgo(600), minutesAgo(2)),
    doc("unknown", "archived", minutesAgo(600)),
  ];
  const retryButton = (fileName: string) => `aria-label="Retry text extraction for ${fileName}"`;

  it("offers Retry for failed and interrupted documents only", () => {
    const html = render(documents);
    for (const name of ["failed.pdf", "interrupted.pdf", "interrupted-first.pdf"]) expect(rowOf(html, name)).toContain(retryButton(name));
    for (const name of ["ready.pdf", "recent-queued.pdf", "recent-extracting.pdf", "unknown.pdf"]) expect(rowOf(html, name)).not.toContain("Retry");
    expect(html.match(/<button/g)).toHaveLength(3);
  });

  it("matches canRetryDocument for every row", () => {
    expect(documents.map((d) => canRetryDocument(d, NOW))).toEqual([true, true, true, false, false, false, false]);
  });

  it("does not offer Retry for an in-progress document when no server time is available", () => {
    expect(canRetryDocument(doc("a", "extracting", minutesAgo(600), minutesAgo(600)), undefined)).toBe(false);
    expect(canRetryDocument(doc("a", "failed", minutesAgo(600)), undefined)).toBe(true);
  });

  it("renders enabled, compact buttons and no feedback before any retry", () => {
    const html = render(documents);
    expect(html).not.toMatch(/disabled=""/);
    expect(html).not.toContain("Retrying");
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });

  it("renders no retry control at all without a policy id (the original list)", () => {
    const html = render(documents, { policyId: undefined });
    expect(html).not.toMatch(/retry/i);
    expect(html).not.toContain("<button");
  });

  it("keeps the order, row count and metadata-only rendering", () => {
    const leaky = { ...documents[0], storage_path: "company-a/policy/secret.pdf", extracted_text: "CONFIDENTIAL BODY", company_id: "company-a" } as PolicyDocumentListItem;
    const html = render([leaky, ...documents.slice(1)]);
    const order = documents.map((d) => html.indexOf(`${d.file_name}</p>`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html.match(/<li/g)).toHaveLength(documents.length);
    expect(html).not.toMatch(/company-a|CONFIDENTIAL|secret\.pdf/);
  });
});
