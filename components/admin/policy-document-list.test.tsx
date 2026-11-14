import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "@jest/globals";
import { formatDocumentType, formatExtractionStatus, formatFileSize, PolicyDocumentList } from "./policy-document-list";
import type { PolicyDocumentListItem } from "@/services/admin/policy-management.service";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const documents: PolicyDocumentListItem[] = [
  { id: "d4", file_name: "fire-v4.pdf", file_type: "application/pdf", file_size: 3_355_443, processing_status: "ready", created_at: "2026-11-06T12:00:00.000Z" },
  { id: "d3", file_name: "fire v3.docx", file_type: DOCX, file_size: 52_224, processing_status: "failed", created_at: "2026-11-05T12:00:00.000Z" },
  { id: "d2", file_name: "fire-v2.pdf", file_type: "application/pdf", file_size: 900, processing_status: "extracting", created_at: "2026-11-04T12:00:00.000Z" },
  { id: "d1", file_name: "fire-v1.pdf", file_type: "application/pdf", file_size: null, processing_status: "queued", created_at: "2026-11-03T12:00:00.000Z" },
];

const render = (items: PolicyDocumentListItem[]) => renderToStaticMarkup(createElement(PolicyDocumentList, { documents: items }));

describe("PolicyDocumentList", () => {
  it("shows each document's name, type, readable size, upload date and extraction status", () => {
    const markup = render(documents);

    expect(markup).toContain("fire-v4.pdf");
    expect(markup).toContain("fire v3.docx");
    expect(markup).toContain("PDF · 3.2 MB");
    expect(markup).toContain("DOCX · 51.0 KB");
    expect(markup).toContain("PDF · 900 B");
    expect(markup).toContain("Size unknown");
    expect(markup).toContain("6 Nov 2026");
    expect(markup).toContain('dateTime="2026-11-06T12:00:00.000Z"');
  });

  it("maps the four real processing statuses to labels", () => {
    const markup = render(documents);

    expect(markup).toContain("Text extracted");
    expect(markup).toContain("Extraction failed");
    expect(markup).toContain("Extracting text");
    expect(markup).toContain("Waiting for extraction");
  });

  it("keeps the database order (newest first) and invents no rows", () => {
    const markup = render(documents);
    const order = ["fire-v4.pdf", "fire v3.docx", "fire-v2.pdf", "fire-v1.pdf"].map((name) => markup.indexOf(name));

    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(markup.match(/<li/g)).toHaveLength(4);
  });

  it("shows a safe fallback for an unexpected status instead of the raw value or crashing", () => {
    const markup = render([{ ...documents[0], processing_status: "<b>hacked</b>" }]);

    expect(markup).toContain("Status unknown");
    expect(markup).not.toContain("hacked");
    expect(formatExtractionStatus("archived")).toBe("Status unknown");
  });

  it("shows the empty state when there are no documents", () => {
    const markup = render([]);

    expect(markup).toContain("No documents yet");
    expect(markup).not.toContain("<ul");
  });

  it("never renders storage paths or extracted text, even if a row carries them", () => {
    const leaky = { ...documents[0], storage_path: "company-a/policy/secret.pdf", extracted_text: "CONFIDENTIAL BODY" } as PolicyDocumentListItem;
    const markup = render([leaky]);

    expect(markup).not.toMatch(/company-a\/policy|CONFIDENTIAL/);
  });

  it("formats types and sizes defensively", () => {
    expect(formatDocumentType(null)).toBe("Document");
    expect(formatDocumentType("text/plain")).toBe("Document");
    expect(formatFileSize(-1)).toBe("Size unknown");
    expect(formatFileSize(20 * 1024 * 1024)).toBe("20.0 MB");
  });
});
