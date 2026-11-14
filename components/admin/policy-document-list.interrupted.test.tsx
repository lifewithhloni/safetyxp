import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "@jest/globals";
import {
  EXTRACTION_INTERRUPTED_AFTER_MS,
  formatDocumentStatus,
  isExtractionInterrupted,
  PolicyDocumentList,
} from "./policy-document-list";
import type { PolicyDocumentListItem } from "@/services/admin/policy-management.service";

// Recovery stage R1: "Extraction interrupted" is a display decision against one server timestamp.

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const doc = (id: string, processing_status: string, created_at: string): PolicyDocumentListItem =>
  ({ id, file_name: `${id}.pdf`, file_type: "application/pdf", file_size: 1024, processing_status, created_at });
const render = (items: PolicyDocumentListItem[], now?: number) => renderToStaticMarkup(createElement(PolicyDocumentList, { documents: items, now }));

describe("isExtractionInterrupted / formatDocumentStatus", () => {
  it("uses an explicit 10-minute threshold", () => {
    expect(EXTRACTION_INTERRUPTED_AFTER_MS).toBe(600_000);
  });

  it("keeps a queued document younger than 10 minutes waiting", () => {
    expect(isExtractionInterrupted("queued", minutesAgo(9), NOW)).toBe(false);
    expect(formatDocumentStatus("queued", minutesAgo(9), NOW)).toBe("Waiting for extraction");
  });

  it("keeps an extracting document younger than 10 minutes extracting", () => {
    expect(isExtractionInterrupted("extracting", minutesAgo(1), NOW)).toBe(false);
    expect(formatDocumentStatus("extracting", minutesAgo(1), NOW)).toBe("Extracting text");
  });

  it("shows a queued document older than 10 minutes as interrupted", () => {
    expect(formatDocumentStatus("queued", minutesAgo(11), NOW)).toBe("Extraction interrupted");
  });

  it("shows an extracting document older than 10 minutes as interrupted", () => {
    expect(formatDocumentStatus("extracting", minutesAgo(60 * 24 * 7), NOW)).toBe("Extraction interrupted");
  });

  it("is not interrupted at exactly 10 minutes, only beyond it", () => {
    const exactly = new Date(NOW - EXTRACTION_INTERRUPTED_AFTER_MS).toISOString();
    const justBeyond = new Date(NOW - EXTRACTION_INTERRUPTED_AFTER_MS - 1).toISOString();
    expect(formatDocumentStatus("extracting", exactly, NOW)).toBe("Extracting text");
    expect(formatDocumentStatus("extracting", justBeyond, NOW)).toBe("Extraction interrupted");
  });

  it("keeps ready, failed and unknown statuses as they are, however old", () => {
    expect(formatDocumentStatus("ready", minutesAgo(600), NOW)).toBe("Text extracted");
    expect(formatDocumentStatus("failed", minutesAgo(600), NOW)).toBe("Extraction failed");
    expect(formatDocumentStatus("archived", minutesAgo(600), NOW)).toBe("Status unknown");
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["not a date", "yesterday"],
    ["a bare number Date.parse would accept", "12"],
    ["a date without a time", "2026-11-01"],
    ["a date-time without a time zone", "2026-11-01T10:00:00"],
    ["an impossible date", "2026-13-45T99:99:99Z"],
  ])("never marks a document interrupted with a %s created_at", (_label, createdAt) => {
    expect(isExtractionInterrupted("extracting", createdAt as string | null | undefined, NOW)).toBe(false);
    expect(formatDocumentStatus("queued", createdAt as string | null | undefined, NOW)).toBe("Waiting for extraction");
  });

  it("never marks a document interrupted without a server timestamp, or with a future created_at", () => {
    expect(isExtractionInterrupted("extracting", minutesAgo(60), undefined)).toBe(false);
    expect(isExtractionInterrupted("extracting", minutesAgo(60), Number.NaN)).toBe(false);
    expect(isExtractionInterrupted("extracting", minutesAgo(-60), NOW)).toBe(false);
  });

  it.each([
    ["UTC with Z", "2026-11-13T11:49:00.000Z", true],
    ["PostgREST microseconds and +00:00", "2026-11-13T11:49:59.999999+00:00", true],
    ["a +02:00 offset (13:49 local = 11:49 UTC)", "2026-11-13T13:49:00+02:00", true],
    ["a -05:00 offset (06:55 local = 11:55 UTC)", "2026-11-13T06:55:00-05:00", false],
    ["a space separator and +0000", "2026-11-13 11:49:00+0000", true],
  ])("compares instants, not wall clocks: %s", (_label, createdAt, interrupted) => {
    expect(isExtractionInterrupted("extracting", createdAt, NOW)).toBe(interrupted);
  });
});

describe("PolicyDocumentList with a server timestamp", () => {
  const documents = [
    doc("old-queued", "queued", minutesAgo(30)),
    doc("old-extracting", "extracting", minutesAgo(30)),
    doc("new-extracting", "extracting", minutesAgo(2)),
    doc("ready", "ready", minutesAgo(30)),
    doc("failed", "failed", minutesAgo(30)),
    doc("odd", "archived", minutesAgo(30)),
  ];
  // Invalid created_at values are covered by the isExtractionInterrupted tests above; they are not
  // rendered here because the existing upload-date formatter (formatPolicyDate) cannot format them.

  it("renders the interrupted label only for stale queued or extracting documents", () => {
    const html = render(documents, NOW);
    expect(html.match(/Extraction interrupted/g)).toHaveLength(2);
    expect(html).toContain("Extracting text");
    expect(html).toContain("Text extracted");
    expect(html).toContain("Extraction failed");
    expect(html).toContain("Status unknown");
    expect(html).not.toContain("archived");
    // No retry is offered or implied.
    expect(html).not.toMatch(/retry|retrying|re-extract/i);
  });

  it("shows no interrupted label when no timestamp is passed (previous behaviour)", () => {
    const html = render(documents);
    expect(html).not.toContain("Extraction interrupted");
    expect(html.match(/Extracting text/g)).toHaveLength(2);
    expect(html).toContain("Waiting for extraction");
  });

  it("does not modify the documents or their stored status", () => {
    const snapshot = structuredClone(documents);
    const frozen = documents.map((item) => Object.freeze({ ...item }));
    expect(() => render(frozen, NOW)).not.toThrow();
    render(documents, NOW);
    expect(documents).toEqual(snapshot);
    expect(documents.map((item) => item.processing_status)).toEqual(["queued", "extracting", "extracting", "ready", "failed", "archived"]);
  });
});
