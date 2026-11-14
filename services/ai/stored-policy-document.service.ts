import { supabaseAdmin } from "@/lib/supabase/admin";
import { POLICY_DOCUMENT_MAX_BYTES } from "@/lib/uploads/policy-document-upload-limits";
import {
  DOCX_MIME_TYPE,
  DocumentSignatureError,
  PDF_MIME_TYPE,
  validateDocumentSignature,
  type DetectedDocumentFormat,
  type DocumentSignatureFailure,
} from "@/services/ai/document-signature.service";

/**
 * Recovery stage R2: validation of a policy document read back from Storage before extraction.
 *
 * The upload route validates the bytes it receives (size, then validateDocumentSignature) and stores
 * them at {company_id}/{policy_id}/{sanitised file name}. A later read from Storage was not validated
 * at all. This module applies the same checks to the stored bytes, using only the document's own
 * database row (never caller-supplied company, policy, size or type):
 *   1. the row's storage path is canonical for the row's company and policy (no repair, no traversal);
 *   2. the object is streamed and reading stops past the 4 MiB upload limit (never buffered beyond it);
 *   3. the bytes are non-empty, within the limit and exactly the recorded file_size;
 *   4. the existing upload validator accepts them under the original file name;
 *   5. the detected type is the recorded file_type.
 * Failures are fixed, content-free codes. Nothing here writes to the database or Storage.
 */

export type StoredPolicyDocumentFailure =
  | "stored_document_not_found"
  | "stored_record_invalid"
  | "stored_record_mismatch"
  | "stored_policy_mismatch"
  | "stored_path_invalid"
  | "stored_download_failed"
  | "stored_file_empty"
  | "stored_file_too_large"
  | "stored_file_size_mismatch"
  | "stored_signature_invalid"
  | "stored_type_mismatch";

export class StoredPolicyDocumentError extends Error {
  readonly code: StoredPolicyDocumentFailure;
  /** For stored_signature_invalid: the existing validator's reason (no file content). */
  readonly signatureReason: DocumentSignatureFailure | null;

  constructor(code: StoredPolicyDocumentFailure, signatureReason: DocumentSignatureFailure | null = null) {
    super(`The stored policy document failed validation (${code}).`);
    this.name = "StoredPolicyDocumentError";
    this.code = code;
    this.signatureReason = signatureReason;
  }
}

/** The document row fields stored-file validation relies on (all read from the database). */
export interface StoredPolicyDocumentRecord {
  id: string;
  company_id: string;
  policy_id: string;
  storage_path: string;
  file_name: string;
  file_type: string;
  file_size: number;
}

const SUPPORTED_STORED_TYPES = new Set<string>([PDF_MIME_TYPE, DOCX_MIME_TYPE]);
// The upload route's object name: sanitizeFilename keeps [a-zA-Z0-9._-] and at most 200 characters.
const STORED_OBJECT_NAME = /^[A-Za-z0-9._-]{1,200}$/;

/**
 * The storage path must be exactly {company_id}/{policy_id}/{object name}, as the upload route builds
 * it, for this document's own company and policy. Nothing is normalised or repaired.
 */
export function validateStoredPolicyDocumentPath(storagePath: unknown, owner: { companyId: string; policyId: string }): string {
  if (typeof storagePath !== "string" || storagePath.length === 0 || storagePath.length > 1024) throw new StoredPolicyDocumentError("stored_path_invalid");
  if (typeof owner.companyId !== "string" || owner.companyId.length === 0 || typeof owner.policyId !== "string" || owner.policyId.length === 0) {
    throw new StoredPolicyDocumentError("stored_path_invalid");
  }
  if (storagePath.includes("\\") || storagePath.includes("\0") || storagePath !== storagePath.trim()) throw new StoredPolicyDocumentError("stored_path_invalid");
  const segments = storagePath.split("/");
  if (segments.length !== 3) throw new StoredPolicyDocumentError("stored_path_invalid");
  const [company, policy, objectName] = segments;
  if (company !== owner.companyId || policy !== owner.policyId) throw new StoredPolicyDocumentError("stored_path_invalid");
  if (!STORED_OBJECT_NAME.test(objectName) || objectName === "." || objectName === "..") throw new StoredPolicyDocumentError("stored_path_invalid");
  return storagePath;
}

/**
 * Validates stored bytes against the document's recorded name, type and size, with the existing
 * upload validator. Returns the detected format; the caller passes these same bytes to extraction.
 */
export function validateStoredPolicyDocument(
  bytes: Uint8Array,
  expected: { fileName: string; fileType: string; fileSize: number },
): DetectedDocumentFormat {
  if (bytes.byteLength === 0) throw new StoredPolicyDocumentError("stored_file_empty");
  if (bytes.byteLength > POLICY_DOCUMENT_MAX_BYTES) throw new StoredPolicyDocumentError("stored_file_too_large");
  if (bytes.byteLength !== expected.fileSize) throw new StoredPolicyDocumentError("stored_file_size_mismatch");
  let detected: DetectedDocumentFormat;
  try {
    detected = validateDocumentSignature(bytes, expected.fileName);
  } catch (error) {
    if (error instanceof DocumentSignatureError) throw new StoredPolicyDocumentError("stored_signature_invalid", error.reason);
    throw error;
  }
  if (detected.mimeType !== expected.fileType) throw new StoredPolicyDocumentError("stored_type_mismatch");
  return detected;
}

/** The recorded name, type and size must be usable before anything is downloaded. */
function assertRecordUsable(record: StoredPolicyDocumentRecord) {
  if (typeof record.file_name !== "string" || record.file_name.length === 0) throw new StoredPolicyDocumentError("stored_record_invalid");
  if (typeof record.file_type !== "string" || !SUPPORTED_STORED_TYPES.has(record.file_type)) throw new StoredPolicyDocumentError("stored_record_invalid");
  if (typeof record.file_size !== "number" || !Number.isInteger(record.file_size) || record.file_size < 1 || record.file_size > POLICY_DOCUMENT_MAX_BYTES) {
    throw new StoredPolicyDocumentError("stored_record_invalid");
  }
}

/**
 * Reads the document row and confirms its policy belongs to the same company. Only the document id
 * comes from the caller; company, policy, path, name, type and size come from the database.
 */
export async function loadStoredPolicyDocumentRecord(policyDocumentId: string): Promise<StoredPolicyDocumentRecord> {
  const { data: rows, error } = await supabaseAdmin
    .from("policy_documents")
    .select("id, company_id, policy_id, storage_path, file_name, file_type, file_size")
    .eq("id", policyDocumentId);
  if (error) throw new StoredPolicyDocumentError("stored_download_failed");
  const documents = Array.isArray(rows) ? rows : [];
  if (documents.length !== 1 || documents[0]?.id !== policyDocumentId) throw new StoredPolicyDocumentError("stored_document_not_found");
  const record = documents[0] as StoredPolicyDocumentRecord;

  const { data: policies, error: policyError } = await supabaseAdmin
    .from("policies")
    .select("id, company_id")
    .eq("id", record.policy_id)
    .eq("company_id", record.company_id);
  if (policyError) throw new StoredPolicyDocumentError("stored_download_failed");
  if (!Array.isArray(policies) || policies.length !== 1) throw new StoredPolicyDocumentError("stored_policy_mismatch");
  return record;
}

/** Reads a stream into memory, but never more than `limit + 1` bytes; returns null past the limit. */
async function readAtMost(stream: ReadableStream<Uint8Array>, limit: number): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Downloads (once) and validates the stored object of a document row. The returned bytes are exactly
 * the validated bytes. storage-js exposes no object size before the body is read (download() buffers
 * the whole body into a Blob; download().asStream() returns only the body stream), so the body is
 * streamed and reading stops as soon as it passes the 4 MiB upload limit.
 */
export async function downloadStoredPolicyDocument(record: StoredPolicyDocumentRecord): Promise<Buffer> {
  assertRecordUsable(record);
  const path = validateStoredPolicyDocumentPath(record.storage_path, { companyId: record.company_id, policyId: record.policy_id });

  let stream: ReadableStream<Uint8Array> | null = null;
  try {
    const { data, error } = await supabaseAdmin.storage.from("policy-documents").download(path).asStream();
    if (!error && data) stream = data as ReadableStream<Uint8Array>;
  } catch {
    stream = null;
  }
  if (!stream) throw new StoredPolicyDocumentError("stored_download_failed");

  let bytes: Buffer | null;
  try {
    bytes = await readAtMost(stream, POLICY_DOCUMENT_MAX_BYTES);
  } catch {
    throw new StoredPolicyDocumentError("stored_download_failed");
  }
  if (bytes === null) throw new StoredPolicyDocumentError("stored_file_too_large");

  validateStoredPolicyDocument(bytes, { fileName: record.file_name, fileType: record.file_type, fileSize: record.file_size });
  return bytes;
}

/**
 * The extraction service's Storage read: loads the document's row, requires the caller's path and type
 * to be exactly the row's, then downloads once and validates. Returns the validated bytes.
 */
export async function readValidatedStoredPolicyDocument(input: { policyDocumentId: string; storagePath: string; fileType: string }): Promise<Buffer> {
  const record = await loadStoredPolicyDocumentRecord(input.policyDocumentId);
  if (record.storage_path !== input.storagePath || record.file_type !== input.fileType) {
    throw new StoredPolicyDocumentError("stored_record_mismatch");
  }
  return downloadStoredPolicyDocument(record);
}
