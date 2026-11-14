import { describe, expect, it } from "@jest/globals";
import { deflateRawSync } from "node:zlib";
import {
  DOCUMENT_SIGNATURE_LIMITS,
  DOCX_MIME_TYPE,
  DocumentSignatureError,
  PDF_MIME_TYPE,
  validateDocumentSignature,
} from "./document-signature.service";

// ---------------------------------------------------------------------------
// Synthetic fixtures. The ZIP writer below can deliberately produce broken archives.
// ---------------------------------------------------------------------------

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

type ZipEntry = {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  flags?: number;
  /** Values written to the headers instead of the true ones. */
  declaredUncompressedSize?: number;
  declaredCrc32?: number;
  localName?: string;
  localMethod?: number;
  centralMethod?: number;
  localHeaderOffsetOverride?: number;
};

type ZipOptions = { centralDirectoryOffsetDelta?: number; totalEntriesOverride?: number; trailingBytes?: number; firstLocalSignature?: number };

function buildZip(entries: ZipEntry[], options: ZipOptions = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = entry.declaredCrc32 ?? crc32(entry.data);
    const uncompressed = entry.declaredUncompressedSize ?? entry.data.length;
    const name = Buffer.from(entry.name, "utf8");
    const localName = Buffer.from(entry.localName ?? entry.name, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(locals.length === 0 && options.firstLocalSignature !== undefined ? options.firstLocalSignature : 0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0, 6);
    local.writeUInt16LE(entry.localMethod ?? method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressed, 22);
    local.writeUInt16LE(localName.length, 26);
    locals.push(local, localName, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.flags ?? 0, 8);
    central.writeUInt16LE(entry.centralMethod ?? method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressed, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.localHeaderOffsetOverride ?? offset, 42);
    centrals.push(central, name);

    offset += 30 + localName.length + payload.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.totalEntriesOverride ?? entries.length, 8);
  eocd.writeUInt16LE(options.totalEntriesOverride ?? entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset + (options.centralDirectoryOffsetDelta ?? 0), 16);
  return Buffer.concat([...locals, centralDirectory, eocd, Buffer.alloc(options.trailingBytes ?? 0)]);
}

const CONTENT_TYPES_XML = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
);
const RELS_XML = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
);
const DOCUMENT_XML = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic policy text.</w:t></w:r></w:p></w:body></w:document>',
);

function docxEntries(): ZipEntry[] {
  return [
    { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
    { name: "_rels/.rels", data: RELS_XML },
    { name: "word/document.xml", data: DOCUMENT_XML },
  ];
}

const VALID_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1");

function expectRejected(bytes: Uint8Array, fileName: string, reason: DocumentSignatureError["reason"], message?: RegExp) {
  let caught: unknown;
  try {
    validateDocumentSignature(bytes, fileName);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DocumentSignatureError);
  expect((caught as DocumentSignatureError).reason).toBe(reason);
  if (message) expect((caught as DocumentSignatureError).message).toMatch(message);
  return caught as DocumentSignatureError;
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

describe("validateDocumentSignature — PDF", () => {
  it("accepts a valid PDF", () => {
    expect(validateDocumentSignature(VALID_PDF, "policy.pdf")).toEqual({ format: "pdf", mimeType: PDF_MIME_TYPE, extension: ".pdf" });
  });

  it("accepts a PDF header preceded by permitted leading bytes within the first 1,024 bytes", () => {
    const leading = Buffer.alloc(DOCUMENT_SIGNATURE_LIMITS.pdfHeaderWindowBytes - 8, 0x20);
    expect(validateDocumentSignature(Buffer.concat([leading, VALID_PDF]), "policy.pdf").format).toBe("pdf");
  });

  it("rejects a PDF header that starts after the first 1,024 bytes", () => {
    const leading = Buffer.alloc(DOCUMENT_SIGNATURE_LIMITS.pdfHeaderWindowBytes, 0x20);
    expectRejected(Buffer.concat([leading, VALID_PDF]), "policy.pdf", "unrecognized_format");
  });

  it("accepts a PDF that has a valid header but no %%EOF marker; the parser decides if it is readable", () => {
    expect(validateDocumentSignature(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", "latin1"), "policy.pdf").format).toBe("pdf");
  });

  it("accepts a truncated PDF at the signature stage, leaving extraction to report the failure", () => {
    expect(validateDocumentSignature(VALID_PDF.subarray(0, 20), "policy.pdf").format).toBe("pdf");
  });

  it("rejects a text file renamed .pdf", () => {
    expectRejected(Buffer.from("Plain text pretending to be a PDF document.\n"), "policy.pdf", "unrecognized_format");
  });

  it("rejects arbitrary binary renamed .pdf", () => {
    const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37 + 11) % 256));
    expectRejected(binary, "policy.pdf", "unrecognized_format");
  });

  it.each(["%PDX-1.7", "%PDF-", "%PDF-9.1", "%PDF-a.b", "PDF-1.7", "%pdf-1.7"])("rejects the malformed signature %j", (header) => {
    expectRejected(Buffer.from(`${header}\n1 0 obj\n<<>>\nendobj\n`, "latin1"), "policy.pdf", "unrecognized_format");
  });

  it("rejects an empty buffer", () => {
    expectRejected(new Uint8Array(0), "policy.pdf", "unrecognized_format");
  });
});

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

describe("validateDocumentSignature — DOCX", () => {
  it("accepts a valid DOCX built by the synthetic ZIP writer", () => {
    expect(validateDocumentSignature(buildZip(docxEntries()), "policy.docx")).toEqual({ format: "docx", mimeType: DOCX_MIME_TYPE, extension: ".docx" });
  });

  it("accepts a valid DOCX produced by a real ZIP library (JSZip, already used by the extraction tests)", async () => {
    const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
    const zip = new JSZip();
    zip.file("[Content_Types].xml", CONTENT_TYPES_XML);
    zip.folder("_rels").file(".rels", RELS_XML);
    zip.folder("word").file("document.xml", DOCUMENT_XML);
    const bytes = Buffer.from(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
    expect(validateDocumentSignature(bytes, "policy.docx").format).toBe("docx");
  });

  it("accepts stored (uncompressed) entries", () => {
    expect(validateDocumentSignature(buildZip(docxEntries().map((e) => ({ ...e, method: 0 as const }))), "policy.docx").format).toBe("docx");
  });

  it("rejects an arbitrary ZIP renamed .docx", () => {
    expectRejected(buildZip([{ name: "notes.txt", data: Buffer.from("just a zip") }]), "policy.docx", "invalid_docx", /required DOCX part/);
  });

  it("rejects a ZIP without [Content_Types].xml", () => {
    expectRejected(buildZip(docxEntries().filter((e) => e.name !== "[Content_Types].xml")), "policy.docx", "invalid_docx", /required DOCX part/);
  });

  it("rejects a ZIP without word/document.xml", () => {
    expectRejected(buildZip(docxEntries().filter((e) => e.name !== "word/document.xml")), "policy.docx", "invalid_docx", /required DOCX part/);
  });

  it("rejects an OOXML package that does not declare a Word document main part", () => {
    const entries = docxEntries().map((e) => (e.name === "[Content_Types].xml" ? { ...e, data: Buffer.from(CONTENT_TYPES_XML.toString().replace("document.main+xml", "template.main+xml")) } : e));
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /not a Word document/);
  });

  it("rejects a file with a ZIP local signature but no valid end of central directory", () => {
    const zip = buildZip(docxEntries());
    expectRejected(zip.subarray(0, zip.length - 10), "policy.docx", "invalid_docx", /end of the central directory/);
  });

  it("rejects bytes after the end of central directory record", () => {
    expectRejected(buildZip(docxEntries(), { trailingBytes: 16 }), "policy.docx", "invalid_docx", /end of the central directory/);
  });

  it("does not treat a broken local signature as a ZIP (falls back to unrecognized format)", () => {
    expectRejected(buildZip(docxEntries(), { firstLocalSignature: 0x04034b51 }), "policy.docx", "unrecognized_format");
  });

  it("rejects a corrupt central directory offset", () => {
    expectRejected(buildZip(docxEntries(), { centralDirectoryOffsetDelta: -7 }), "policy.docx", "invalid_docx", /central directory location/);
  });

  it("rejects an entry whose local header offset points outside the entry data", () => {
    const entries = docxEntries();
    entries[1] = { ...entries[1], localHeaderOffsetOverride: 0x00ffffff };
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /local file header is missing or out of bounds/);
  });

  it("rejects a local header that disagrees with the central directory", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], localName: "word/other.xml" };
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /local header name disagrees/);
  });

  it("rejects an entry count that disagrees with the central directory", () => {
    expectRejected(buildZip(docxEntries(), { totalEntriesOverride: 4 }), "policy.docx", "invalid_docx", /central directory entry is missing/);
  });

  it("rejects more entries than the entry limit", () => {
    const filler = Array.from({ length: DOCUMENT_SIGNATURE_LIMITS.maxZipEntries }, (_, i) => ({ name: `word/media/f${i}.txt`, data: Buffer.from("x"), method: 0 as const }));
    expectRejected(buildZip([...docxEntries(), ...filler]), "policy.docx", "invalid_docx", /too many entries/);
  });

  it("rejects a declared total uncompressed size above the limit", () => {
    const entries = docxEntries();
    entries.push({ name: "word/media/big.bin", data: Buffer.from("small"), declaredUncompressedSize: DOCUMENT_SIGNATURE_LIMITS.maxTotalUncompressedBytes + 1 });
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /declared uncompressed size is too large/);
  });

  it("rejects an entry with a suspicious compression ratio", () => {
    const entries = docxEntries();
    entries.push({ name: "word/media/zeros.bin", data: Buffer.alloc(2 * 1024 * 1024) });
    const error = expectRejected(buildZip(entries), "policy.docx", "invalid_docx");
    expect(error.message).toMatch(/compression ratio/);
  });

  it("stops decompression at the declared size when the real output is larger (metadata lies, hard limit applies)", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], data: Buffer.alloc(200 * 1024, 0x41), declaredUncompressedSize: 100 };
    const error = expectRejected(buildZip(entries), "policy.docx", "invalid_docx");
    expect(error.message).toMatch(/declared size/);
  });

  it("rejects an entry whose real size is smaller than declared", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], declaredUncompressedSize: DOCUMENT_XML.length + 500 };
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /real size differs/);
  });

  it("rejects an entry whose checksum does not match", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], declaredCrc32: 0x12345678 };
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /checksum/);
  });

  it("rejects corrupt deflate data", () => {
    const zip = buildZip(docxEntries());
    const at = zip.indexOf(Buffer.from("word/document.xml")) + "word/document.xml".length;
    zip.fill(0xff, at, at + 8);
    expectRejected(zip, "policy.docx", "invalid_docx", /could not be decompressed/);
  });

  it("rejects encrypted entries", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], flags: 0x0001 };
    expectRejected(buildZip(entries), "policy.docx", "invalid_docx", /Encrypted/);
  });

  it("rejects unsupported compression methods", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], centralMethod: 12, localMethod: 12 };
    const error = expectRejected(buildZip(entries), "policy.docx", "invalid_docx");
    expect(error.message).toMatch(/stored and deflated/);
  });

  it("rejects a local header whose compression method disagrees with the central directory", () => {
    const entries = docxEntries();
    entries[2] = { ...entries[2], localMethod: 0 };
    const error = expectRejected(buildZip(entries), "policy.docx", "invalid_docx");
    expect(error.message).toMatch(/disagrees/);
  });

  it("rejects duplicate entry names", () => {
    expectRejected(buildZip([...docxEntries(), { name: "word/document.xml", data: DOCUMENT_XML }]), "policy.docx", "invalid_docx", /duplicated/);
  });
});

// ---------------------------------------------------------------------------
// Extension consistency
// ---------------------------------------------------------------------------

describe("validateDocumentSignature — extension consistency", () => {
  it("rejects valid PDF bytes with a .docx extension", () => {
    expectRejected(VALID_PDF, "policy.docx", "extension_mismatch");
  });

  it("rejects valid DOCX bytes with a .pdf extension", () => {
    expectRejected(buildZip(docxEntries()), "policy.pdf", "extension_mismatch");
  });

  it("rejects a file name without an extension", () => {
    expectRejected(VALID_PDF, "policy", "extension_mismatch");
  });

  it("accepts the extension in any letter case", () => {
    expect(validateDocumentSignature(VALID_PDF, "POLICY.PDF").format).toBe("pdf");
    expect(validateDocumentSignature(buildZip(docxEntries()), "Policy.Docx").format).toBe("docx");
  });
});
