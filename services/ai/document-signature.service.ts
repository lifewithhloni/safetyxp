import { inflateRawSync } from "node:zlib";
import { extname } from "node:path";

/**
 * Server-side file-format detection for policy documents. The file name, the browser's MIME type and the
 * request Content-Type are never proof of format: the format is decided from the bytes, and the file
 * extension must then agree with it.
 *
 * PDF: a "%PDF-<major>.<minor>" header within the first 1,024 bytes (bytes before it are tolerated, as PDF
 * readers do). No "%%EOF" is required; whether a signature-valid PDF can be read is left to the parser.
 *
 * DOCX: a bounded, read-only check of the ZIP structure. Entries are never written to disk. Every entry is
 * inflated in memory under a hard output limit equal to its declared size, so an archive whose metadata lies
 * about its sizes is rejected, and nothing a later reader (Mammoth) inflates can be larger than the
 * declared, checked sizes.
 */

export const PDF_MIME_TYPE = "application/pdf";
export const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export type DetectedDocumentFormat =
  | { format: "pdf"; mimeType: typeof PDF_MIME_TYPE; extension: ".pdf" }
  | { format: "docx"; mimeType: typeof DOCX_MIME_TYPE; extension: ".docx" };

export const DOCUMENT_SIGNATURE_LIMITS = {
  /** How far into the file the "%PDF-" header may start. */
  pdfHeaderWindowBytes: 1024,
  /** A real DOCX has tens of parts; thousands of entries only add parsing work. */
  maxZipEntries: 1000,
  /** Upper bound on the declared, and therefore checked actual, uncompressed size of all entries. */
  maxTotalUncompressedBytes: 64 * 1024 * 1024,
  /** Highest accepted uncompressed:compressed ratio, for entries and for the whole archive. */
  maxCompressionRatio: 100,
  /** Entries smaller than this skip the per-entry ratio check (tiny XML parts compress extremely well). */
  ratioCheckMinimumBytes: 1024 * 1024,
} as const;

/** Why a file was refused. The reason is for logs and tests; callers show one safe message to users. */
export type DocumentSignatureFailure = "unrecognized_format" | "invalid_docx" | "extension_mismatch";

export class DocumentSignatureError extends Error {
  constructor(readonly reason: DocumentSignatureFailure, detail: string) {
    super(detail);
    this.name = "DocumentSignatureError";
  }
}

const DOCX_MAIN_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const REQUIRED_DOCX_PARTS = ["[Content_Types].xml", "word/document.xml"] as const;

const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const EOCD_MIN_BYTES = 22;
const CENTRAL_HEADER_BYTES = 46;
const LOCAL_HEADER_BYTES = 30;
const MAX_ZIP_COMMENT_BYTES = 0xffff;

const invalidDocx = (detail: string) => new DocumentSignatureError("invalid_docx", detail);

/** Detects PDF or DOCX from the bytes, then requires the file extension to match. Throws DocumentSignatureError. */
export function validateDocumentSignature(bytes: Uint8Array, fileName: string): DetectedDocumentFormat {
  let detected: DetectedDocumentFormat;
  if (startsWithZipLocalHeader(bytes)) {
    validateDocx(bytes);
    detected = { format: "docx", mimeType: DOCX_MIME_TYPE, extension: ".docx" };
  } else if (hasPdfHeader(bytes)) {
    detected = { format: "pdf", mimeType: PDF_MIME_TYPE, extension: ".pdf" };
  } else {
    throw new DocumentSignatureError("unrecognized_format", "The bytes are neither a PDF nor a ZIP-based document.");
  }

  if (extname(fileName).toLowerCase() !== detected.extension) {
    throw new DocumentSignatureError("extension_mismatch", `The content is ${detected.format} but the extension is not ${detected.extension}.`);
  }

  return detected;
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const window = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, DOCUMENT_SIGNATURE_LIMITS.pdfHeaderWindowBytes + 8));
  const at = window.indexOf("%PDF-", 0, "latin1");
  if (at < 0 || at >= DOCUMENT_SIGNATURE_LIMITS.pdfHeaderWindowBytes) return false;
  // "%PDF-" + major version digit + "." + minor version digit, e.g. "%PDF-1.7" or "%PDF-2.0".
  return /^%PDF-[12]\.\d/.test(window.toString("latin1", at, at + 8));
}

function startsWithZipLocalHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && Buffer.from(bytes.buffer, bytes.byteOffset, 4).readUInt32LE(0) === ZIP_LOCAL_HEADER;
}

type CentralEntry = { name: string; method: number; flags: number; crc32: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number };

function validateDocx(bytes: Uint8Array): void {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const limits = DOCUMENT_SIGNATURE_LIMITS;

  // 1. End of central directory: must sit exactly at the end of the file (after its comment).
  const eocd = findEndOfCentralDirectory(buf);
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const centralDirectoryDisk = buf.readUInt16LE(eocd + 6);
  const entriesOnDisk = buf.readUInt16LE(eocd + 8);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const centralDirectorySize = buf.readUInt32LE(eocd + 12);
  const centralDirectoryOffset = buf.readUInt32LE(eocd + 16);

  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) throw invalidDocx("Multi-disk archives are not supported.");
  if (totalEntries === 0xffff || centralDirectorySize === 0xffffffff || centralDirectoryOffset === 0xffffffff) throw invalidDocx("ZIP64 archives are not supported.");
  if (totalEntries === 0) throw invalidDocx("The archive has no entries.");
  if (totalEntries > limits.maxZipEntries) throw invalidDocx("The archive has too many entries.");
  if (centralDirectoryOffset + centralDirectorySize !== eocd) throw invalidDocx("The central directory location is inconsistent.");

  // 2. Central directory entries.
  const entries: CentralEntry[] = [];
  const names = new Set<string>();
  let cursor = centralDirectoryOffset;
  let declaredTotal = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + CENTRAL_HEADER_BYTES > eocd || buf.readUInt32LE(cursor) !== ZIP_CENTRAL_HEADER) throw invalidDocx("A central directory entry is missing or out of bounds.");
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLength = buf.readUInt16LE(cursor + 28);
    const extraLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const startDisk = buf.readUInt16LE(cursor + 34);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const next = cursor + CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength;
    if (next > eocd) throw invalidDocx("A central directory entry runs past the central directory.");
    if (startDisk !== 0) throw invalidDocx("Multi-disk archives are not supported.");
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) throw invalidDocx("ZIP64 entries are not supported.");
    if (flags & 0x0001) throw invalidDocx("Encrypted entries are not supported.");
    if (method !== 0 && method !== 8) throw invalidDocx("Only stored and deflated entries are supported.");
    if (nameLength === 0) throw invalidDocx("An entry has an empty name.");
    const name = buf.toString("utf8", cursor + CENTRAL_HEADER_BYTES, cursor + CENTRAL_HEADER_BYTES + nameLength);
    if (name.includes("\0") || names.has(name)) throw invalidDocx("An entry name is invalid or duplicated.");
    names.add(name);

    declaredTotal += uncompressedSize;
    if (declaredTotal > limits.maxTotalUncompressedBytes) throw invalidDocx("The declared uncompressed size is too large.");
    if (method === 0 && compressedSize !== uncompressedSize) throw invalidDocx("A stored entry has inconsistent sizes.");
    if (uncompressedSize >= limits.ratioCheckMinimumBytes && (compressedSize === 0 || uncompressedSize / compressedSize > limits.maxCompressionRatio)) {
      throw invalidDocx("An entry has a suspicious compression ratio.");
    }

    entries.push({ name, method, flags, crc32, compressedSize, uncompressedSize, localHeaderOffset });
    cursor = next;
  }
  if (cursor !== eocd) throw invalidDocx("The central directory size does not match its entries.");
  if (declaredTotal > Math.max(buf.length, 1) * limits.maxCompressionRatio) throw invalidDocx("The archive has a suspicious overall compression ratio.");

  for (const part of REQUIRED_DOCX_PARTS) {
    if (!names.has(part)) throw invalidDocx(`A required DOCX part is missing.`);
  }

  // 3. Every entry's data: local header consistent with the central directory, data inside the file
  //    before the central directory, and its real inflated size and CRC equal to what was declared.
  let contentTypesXml: Buffer | null = null;
  for (const entry of entries) {
    const data = readEntryData(buf, entry, centralDirectoryOffset);
    if (entry.name === "[Content_Types].xml") contentTypesXml = data;
  }

  // 4. The package must declare a Word document main part (not a template, macro document or other OOXML type).
  if (!contentTypesXml || !contentTypesXml.toString("utf8").includes(DOCX_MAIN_CONTENT_TYPE)) {
    throw invalidDocx("The package is not a Word document.");
  }
}

function findEndOfCentralDirectory(buf: Buffer): number {
  if (buf.length < EOCD_MIN_BYTES) throw invalidDocx("The file is too short to be a ZIP archive.");
  const earliest = Math.max(0, buf.length - EOCD_MIN_BYTES - MAX_ZIP_COMMENT_BYTES);
  for (let at = buf.length - EOCD_MIN_BYTES; at >= earliest; at--) {
    if (buf.readUInt32LE(at) === ZIP_END_OF_CENTRAL_DIRECTORY && at + EOCD_MIN_BYTES + buf.readUInt16LE(at + 20) === buf.length) {
      return at;
    }
  }
  throw invalidDocx("The end of the central directory was not found.");
}

function readEntryData(buf: Buffer, entry: CentralEntry, centralDirectoryOffset: number): Buffer {
  const local = entry.localHeaderOffset;
  if (local + LOCAL_HEADER_BYTES > centralDirectoryOffset || buf.readUInt32LE(local) !== ZIP_LOCAL_HEADER) throw invalidDocx("A local file header is missing or out of bounds.");
  const localMethod = buf.readUInt16LE(local + 8);
  const localNameLength = buf.readUInt16LE(local + 26);
  const localExtraLength = buf.readUInt16LE(local + 28);
  const dataStart = local + LOCAL_HEADER_BYTES + localNameLength + localExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > centralDirectoryOffset) throw invalidDocx("Entry data runs past the start of the central directory.");
  if (localMethod !== entry.method) throw invalidDocx("A local header disagrees with the central directory.");
  if (buf.toString("utf8", local + LOCAL_HEADER_BYTES, local + LOCAL_HEADER_BYTES + localNameLength) !== entry.name) {
    throw invalidDocx("A local header name disagrees with the central directory.");
  }

  const raw = buf.subarray(dataStart, dataEnd);
  let data: Buffer;
  if (entry.method === 0) {
    data = raw;
  } else {
    try {
      // Hard limit: inflation stops as soon as the output would exceed the declared size.
      data = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } catch {
      throw invalidDocx("An entry could not be decompressed within its declared size.");
    }
  }
  if (data.length !== entry.uncompressedSize) throw invalidDocx("An entry's real size differs from its declared size.");
  if (crc32(data) !== entry.crc32) throw invalidDocx("An entry's checksum does not match.");
  return data;
}

let crcTable: Uint32Array | null = null;
function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
