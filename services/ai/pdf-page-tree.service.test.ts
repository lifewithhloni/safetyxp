import { describe, expect, it } from "@jest/globals";
import { deflateSync } from "node:zlib";
import { countVerifiedPdfPages, PDF_PAGE_TREE_LIMITS, PdfPageTreeError } from "./pdf-page-tree.service";
import { appendPagesUpdate, buildSyntheticPdf, type SyntheticPdfOptions, type TreeSpec } from "@/test/fixtures/synthetic-pdf";

/**
 * The verifier runs on synthetic PDFs only. What real pdf.js (pdfjs-dist 5.4.296) reports for the
 * same fixtures was checked offline; it is noted where it differs from the actual page count.
 */

const count = (tree: TreeSpec, options?: SyntheticPdfOptions, max = 500) => countVerifiedPdfPages(new Uint8Array(buildSyntheticPdf(tree, options)), max);

function refusal(run: () => unknown): { reason: string; message: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof PdfPageTreeError) return { reason: error.reason, message: error.message };
    throw error;
  }
  throw new Error("expected a PdfPageTreeError");
}

describe("countVerifiedPdfPages — correct page trees", () => {
  it.each([
    ["1 page", 1, 1],
    ["100 pages, declared correctly", 100, 100],
    ["500 pages in two subtrees", { kids: [250, 250] }, 500],
    ["three levels of nesting", { kids: [{ kids: [20, { kids: [30] }] }, 70] }, 120],
    ["an inline /Pages kid", { kids: [{ kids: [3], inline: true }, 2] }, 5],
    ["an empty subtree with /Count 0", { kids: [{ kids: [] }, 4] }, 4],
  ] as Array<[string, TreeSpec, number]>)("counts %s", (_label, tree, pages) => {
    expect(count(tree)).toBe(pages);
  });

  it.each([
    ["a cross-reference stream with a PNG predictor", { xref: "stream" as const }],
    ["the page tree inside a compressed object stream", { objectStream: true }],
    ["RC4 (revision 3) with an object stream", { objectStream: true, encryption: "rc4-r3" as const }],
    ["AES-128 (revision 4) with an object stream", { objectStream: true, encryption: "aesv2-r4" as const }],
    ["AES-256 (revision 6) with an object stream", { objectStream: true, encryption: "aesv3-r6" as const }],
    ["RC4 (revision 3) with a classic table", { encryption: "rc4-r3" as const }],
  ])("counts the actual pages with %s", (_label, options) => {
    expect(count({ kids: [{ kids: [5] }, 7] }, options)).toBe(12);
  });

  it("uses the newest revision of an incrementally updated file", () => {
    expect(countVerifiedPdfPages(new Uint8Array(appendPagesUpdate(buildSyntheticPdf(2), 3)), 500)).toBe(5);
  });

  it("starts from the first-page cross-reference of a valid linearized file, and counts the real pages, not /N", () => {
    // Real pdf.js reports /N (1) for this file.
    expect(count(4, { linearizedDeclaredPages: 1 })).toBe(4);
    expect(count(4, { linearizedDeclaredPages: 4 })).toBe(4);
  });

  it("accepts exactly maxPages and refuses maxPages + 1", () => {
    expect(count(500)).toBe(500);
    expect(refusal(() => count(501))).toEqual({ reason: "too_many_pages", message: "The PDF has more than 500 pages." });
    expect(count(10, undefined, 10)).toBe(10);
    expect(refusal(() => count(11, undefined, 10)).reason).toBe("too_many_pages");
  });
});

describe("countVerifiedPdfPages — declared counts that disagree with the tree", () => {
  it("refuses 501 actual pages declared as 100 (real pdf.js reports and extracts 100)", () => {
    expect(refusal(() => count({ kids: [501], count: 100 }))).toEqual({ reason: "too_many_pages", message: "The PDF has more than 500 pages." });
  });

  it("refuses the same understatement inside an encrypted object stream", () => {
    expect(refusal(() => count({ kids: [501], count: 100 }, { objectStream: true, encryption: "aesv3-r6" })).reason).toBe("too_many_pages");
  });

  it("refuses 100 actual pages declared as 500", () => {
    expect(refusal(() => count({ kids: [100], count: 500 }))).toEqual({ reason: "unverifiable", message: "A page tree node's /Count does not match the pages under it." });
  });

  it("refuses an inner node whose /Count understates its pages, even when the root total is right", () => {
    expect(refusal(() => count({ kids: [{ kids: [5], count: 2 }, 3], count: 8 })).reason).toBe("unverifiable");
  });

  it("refuses an incremental update whose new root understates the pages (real pdf.js reports 2 of 5)", () => {
    expect(refusal(() => countVerifiedPdfPages(new Uint8Array(appendPagesUpdate(buildSyntheticPdf(2), 3, 2)), 500)).reason).toBe("unverifiable");
  });

  it("refuses a node without /Count instead of trusting pdf.js's recovery", () => {
    expect(refusal(() => count({ kids: [5], count: "omit" })).message).toBe("A page tree node has no valid /Count.");
  });
});

describe("countVerifiedPdfPages — malformed page trees", () => {
  it.each([
    ["missing page-tree children", "missing-kids", "A /Pages node has no /Kids."],
    ["/Kids that is not an array", "kids-not-array", "A page tree node's /Kids is not an array."],
    ["a broken page-tree reference", "broken-kid-reference", "Reference to an object that is not in the cross-reference table."],
    ["a kid that is not a dictionary", "kid-not-dictionary", "A page tree entry is not a dictionary."],
    ["a circular reference", "circular-reference", "The page tree contains a repeated or circular reference."],
    ["a repeated kid", "repeated-kid", "The page tree contains a repeated or circular reference."],
    ["a root without /Kids", "root-without-kids", "A page tree node's /Kids is not an array."],
    ["a page marked free in the cross-reference table", "free-kid-object", "Reference to a free object."],
    ["a cross-reference entry that points at another object", "wrong-object-at-offset", "Cross-reference entry does not point to the object."],
    ["a catalog that is not a dictionary", "catalog-not-dictionary", "The catalog is not a dictionary."],
    ["no startxref", "no-startxref", "No startxref."],
  ] as Array<[string, NonNullable<SyntheticPdfOptions["damage"]>, string]>)("refuses %s", (_label, damage, message) => {
    expect(refusal(() => count({ kids: [{ kids: [3] }, 2] }, { damage }))).toEqual({ reason: "unverifiable", message });
  });

  it("refuses a cross-reference offset that does not point at a cross-reference section", () => {
    expect(refusal(() => count(3, { damage: "bad-xref-offset" })).reason).toBe("unverifiable");
  });

  it("refuses a tree with no pages at all", () => {
    expect(refusal(() => count({ kids: [] })).message).toBe("The PDF has no pages.");
  });

  it("refuses non-PDF bytes, empty input and a PDF header alone", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from("hello"), Buffer.from("%PDF-1.7\n%%EOF\n")]) {
      expect(refusal(() => countVerifiedPdfPages(new Uint8Array(bytes), 500)).reason).toBe("unverifiable");
    }
  });

  it("refuses an encrypted file it cannot open with the empty user password", () => {
    const pdf = buildSyntheticPdf({ kids: [{ kids: [5] }, 7] }, { objectStream: true, encryption: "aesv2-r4" });
    // Corrupting /O changes the derived key, as a real user password would.
    const tampered = Buffer.from(pdf.toString("latin1").replace(/\/O <([0-9a-f]{2})/, (_m, b) => `/O <${b === "00" ? "11" : "00"}`), "latin1");
    expect(refusal(() => countVerifiedPdfPages(new Uint8Array(tampered), 500)).reason).toBe("unverifiable");
  });
});

describe("countVerifiedPdfPages — resource bounds", () => {
  it("refuses an object stream that inflates past the decoded-size limit", () => {
    // An incremental update moves the catalog into a new object stream that is a small deflate bomb.
    const base = buildSyntheticPdf(3);
    const text = base.toString("latin1");
    const catalogNum = Number(/(\d+) 0 obj\n<< \/Type \/Catalog/.exec(text)?.[1]);
    const prev = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
    const size = Number(/\/Size (\d+)/.exec(text)?.[1]);
    const objStmNum = size;
    const xrefNum = size + 1;
    const bomb = deflateSync(Buffer.alloc(PDF_PAGE_TREE_LIMITS.maxDecodedStreamBytes + 1024));
    const objStmOffset = base.length;
    const objStm = Buffer.concat([
      Buffer.from(`${objStmNum} 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${bomb.length} >>\nstream\n`, "latin1"),
      bomb,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]);
    const xrefOffset = objStmOffset + objStm.length;
    const row = (type: number, field2: number, field3: number) => {
      const r = Buffer.alloc(7);
      r[0] = type;
      r.writeUInt32BE(field2, 1);
      r.writeUInt16BE(field3, 5);
      return r;
    };
    const rows = Buffer.concat([row(2, objStmNum, 0), row(1, objStmOffset, 0), row(1, xrefOffset, 0)]);
    const xref = Buffer.concat([
      Buffer.from(`${xrefNum} 0 obj\n<< /Type /XRef /Size ${xrefNum + 1} /W [1 4 2] /Index [${catalogNum} 1 ${objStmNum} 2] /Root ${catalogNum} 0 R /Prev ${prev} /Length ${rows.length} >>\nstream\n`, "latin1"),
      rows,
      Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`, "latin1"),
    ]);
    const bytes = Buffer.concat([base, objStm, xref]);

    expect(refusal(() => countVerifiedPdfPages(new Uint8Array(bytes), 500))).toEqual({
      reason: "unverifiable",
      message: "A stream could not be decompressed within the size limit.",
    });
  });

  it("stops counting as soon as the page limit is passed, even in a very large tree", () => {
    const started = Date.now();
    expect(refusal(() => count(3_000)).reason).toBe("too_many_pages");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("countVerifiedPdfPages — damaged input never yields a wrong count", () => {
  const variants: Array<[string, Buffer, number]> = [
    ["classic", buildSyntheticPdf({ kids: [{ kids: [2] }, 2] }), 4],
    ["object stream", buildSyntheticPdf({ kids: [{ kids: [2] }, 2] }, { objectStream: true }), 4],
    ["encrypted object stream", buildSyntheticPdf({ kids: [{ kids: [2] }, 2] }, { objectStream: true, encryption: "aesv2-r4" }), 4],
  ];

  it.each(variants)("every truncation of a %s file is refused or counted correctly", (_label, pdf, pages) => {
    for (let cut = 0; cut < pdf.length; cut += 7) {
      let result: number | string;
      try {
        result = countVerifiedPdfPages(new Uint8Array(pdf.subarray(0, cut)), 500);
      } catch (error) {
        expect(error).toBeInstanceOf(PdfPageTreeError);
        result = "refused";
      }
      expect([pages, "refused"]).toContain(result);
    }
  });

  it.each(variants)("single-byte changes in a %s file are refused or counted correctly", (_label, pdf, pages) => {
    for (let at = 0; at < pdf.length; at += 3) {
      const damaged = Buffer.from(pdf);
      damaged[at] = damaged[at] ^ 0x5a;
      let result: number | string;
      try {
        result = countVerifiedPdfPages(new Uint8Array(damaged), 500);
      } catch (error) {
        expect(error).toBeInstanceOf(PdfPageTreeError);
        result = "refused";
      }
      expect([pages, "refused"]).toContain(result);
    }
  });
});
