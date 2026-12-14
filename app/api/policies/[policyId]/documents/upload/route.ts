import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
  reportUnexpectedApiError,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";
import { extractAndPersistDocumentText, SUPPORTED_MIME_TYPES } from "@/services/ai/document-analysis.service";
import { DocumentSignatureError, validateDocumentSignature } from "@/services/ai/document-signature.service";
import { createAiGenerationJob } from "@/services/ai/ai-job.service";
import { recordExtractionFailure } from "@/services/ai/document-extraction-audit.service";
import type { DocumentExtractionFailureCode } from "@/lib/uploads/document-extraction-failure";
import {
  POLICY_DOCUMENT_MAX_BYTES,
  POLICY_DOCUMENT_MAX_REQUEST_BYTES,
  POLICY_DOCUMENT_UPLOAD_ERRORS,
} from "@/lib/uploads/policy-document-upload-limits";
import { randomUUID } from "node:crypto";

// Upload, signature validation and inline extraction (up to 500 PDF pages) share one request.
// The same 60 s already used by the certificate routes; the hosting plan must allow it.
export const maxDuration = 60;

type BoundedBody =
  | { kind: "ok"; bytes: Uint8Array<ArrayBuffer> }
  | { kind: "too_large" }
  | { kind: "unreadable" };

/**
 * Reads the request body, but never more than `limit` bytes, so an oversized upload is refused
 * without being buffered or parsed. This also covers chunked requests that send no Content-Length.
 * A body that ends before its declared Content-Length (a truncated upload) is reported as
 * unreadable rather than parsed.
 */
async function readBodyWithinLimit(request: NextRequest, limit: number): Promise<BoundedBody> {
  const declared = request.headers.get("content-length");
  const declaredLength = declared !== null && /^\d+$/.test(declared.trim()) ? Number(declared.trim()) : null;
  if (declaredLength !== null && declaredLength > limit) return { kind: "too_large" };
  if (!request.body) return { kind: "ok", bytes: new Uint8Array(0) };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: "unreadable" };
  }

  if (declaredLength !== null && total !== declaredLength) return { kind: "unreadable" };

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
}

/** Parses an already size-checked body as multipart/form-data. Returns null if it is not valid multipart. */
async function parseMultipart(bytes: Uint8Array<ArrayBuffer>, contentType: string | null): Promise<FormData | null> {
  if (!contentType || !contentType.toLowerCase().startsWith("multipart/form-data")) return null;
  try {
    return await new Response(bytes, { headers: { "content-type": contentType } }).formData();
  } catch {
    return null;
  }
}

/**
 * True only for Storage's "object already exists" conflict (HTTP/statusCode 409, which storage-js
 * keeps as StorageApiError.status and .statusCode). Every other Storage error stays a 500.
 */
function isDuplicateObjectError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  return status === 409 || String(statusCode ?? "") === "409";
}

/**
 * Removes an object this request uploaded but could not record. Never throws: a failed removal is
 * reported (without the path) and leaves the object for manual cleanup.
 */
async function removeUploadedObject(storagePath: string) {
  try {
    const { error } = await supabaseAdmin.storage.from("policy-documents").remove([storagePath]);
    if (error) reportUnexpectedApiError(new Error("Failed to remove an unrecorded policy document object."), "cleanup_policy_document_object");
  } catch {
    reportUnexpectedApiError(new Error("Failed to remove an unrecorded policy document object."), "cleanup_policy_document_object");
  }
}

function sanitizeFilename(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 200);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ policyId: string }> }
) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return csrfBlocked;

  const rateLimited = enforceRateLimit({
    request,
    key: "policy-upload",
    maxRequests: 20,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  // Set only while this request has stored an object that no document row records yet.
  let uploadedObjectPath: string | null = null;

  try {
    const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
    if (auth.response) return auth.response;
    if (!auth.profile) return safeErrorResponse(401, "Unauthorized.");

    const { policyId } = await params;
    if (!policyId) return safeErrorResponse(400, "Missing policy ID.");

    // Verify policy belongs to the authenticated admin's company.
    const { data: policy, error: policyError } = await supabaseAdmin
      .from("policies")
      .select("id, company_id, title")
      .eq("id", policyId)
      .eq("company_id", auth.profile.company_id)
      .maybeSingle();

    if (policyError || !policy) return safeForbiddenOrNotFound();

    // The body is read with a hard ceiling (the 4 MiB file limit plus multipart framing), so an
    // oversized request gets 413 and a truncated or malformed one gets 400, never a parser 500.
    const body = await readBodyWithinLimit(request, POLICY_DOCUMENT_MAX_REQUEST_BYTES);
    if (body.kind === "too_large") return safeErrorResponse(413, POLICY_DOCUMENT_UPLOAD_ERRORS.tooLarge);
    if (body.kind === "unreadable") return safeErrorResponse(400, POLICY_DOCUMENT_UPLOAD_ERRORS.unreadable);

    const formData = await parseMultipart(body.bytes, request.headers.get("content-type"));
    if (!formData) return safeErrorResponse(400, POLICY_DOCUMENT_UPLOAD_ERRORS.unreadable);

    const file = formData.get("file");
    if (!(file instanceof File)) return safeErrorResponse(400, POLICY_DOCUMENT_UPLOAD_ERRORS.noFile);

    if (!SUPPORTED_MIME_TYPES.has(file.type)) {
      return safeErrorResponse(415, POLICY_DOCUMENT_UPLOAD_ERRORS.unsupportedType);
    }

    if (file.size > POLICY_DOCUMENT_MAX_BYTES) {
      return safeErrorResponse(413, POLICY_DOCUMENT_UPLOAD_ERRORS.tooLarge);
    }

    if (file.size === 0) {
      return safeErrorResponse(400, POLICY_DOCUMENT_UPLOAD_ERRORS.empty);
    }

    const fileBuffer = await file.arrayBuffer();

    // The format comes from the bytes, never from the file name, the browser's MIME type or the request
    // Content-Type. A refused file is never stored, recorded or queued.
    let detectedMimeType: string;
    try {
      detectedMimeType = validateDocumentSignature(new Uint8Array(fileBuffer), file.name).mimeType;
    } catch (error) {
      if (error instanceof DocumentSignatureError) {
        return safeErrorResponse(
          415,
          error.reason === "extension_mismatch"
            ? POLICY_DOCUMENT_UPLOAD_ERRORS.extensionMismatch
            : POLICY_DOCUMENT_UPLOAD_ERRORS.invalidDocument,
        );
      }
      throw error;
    }

    const safeFilename = sanitizeFilename(file.name);
    const storagePath = `${auth.profile.company_id}/${policyId}/${safeFilename}`;

    // Upload to Storage before creating the DB record. upsert: false never replaces an existing object.
    const { error: storageError } = await supabaseAdmin.storage
      .from("policy-documents")
      .upload(storagePath, fileBuffer, {
        contentType: detectedMimeType,
        upsert: false,
      });

    if (storageError) {
      // Nothing was stored by this request, so there is nothing to clean up.
      if (isDuplicateObjectError(storageError)) {
        return safeErrorResponse(409, POLICY_DOCUMENT_UPLOAD_ERRORS.duplicate);
      }
      return safeErrorResponse(500, "Document upload failed.");
    }

    // From here on this request owns the object at storagePath: it did not exist before (upsert: false).
    uploadedObjectPath = storagePath;

    const documentId = randomUUID();
    const { error: insertError } = await supabaseAdmin.from("policy_documents").insert({
      id: documentId,
      policy_id: policyId,
      company_id: auth.profile.company_id,
      file_name: file.name,
      storage_path: storagePath,
      file_type: detectedMimeType,
      file_size: file.size,
      processing_status: "queued",
    });

    if (insertError) {
      await removeUploadedObject(storagePath);
      uploadedObjectPath = null;
      return safeErrorResponse(500, "Failed to create document record.");
    }

    // The row now records the object, so it is kept from here on, whatever happens next.
    uploadedObjectPath = null;

    // Extraction runs inline on the exact bytes that passed signature validation and were stored,
    // so the object is not downloaded again. On failure the service marks the document "failed";
    // the document and its object are kept.
    let extractionSucceeded = false;
    let failureCode: DocumentExtractionFailureCode | undefined;
    try {
      await extractAndPersistDocumentText({
        policyDocumentId: documentId,
        storagePath,
        fileType: detectedMimeType,
        fileBytes: new Uint8Array(fileBuffer),
      });
      extractionSucceeded = true;
    } catch (extractionError) {
      // Reported to Sentry inside extractAndPersistDocumentText; only its fixed code leaves the server.
      failureCode = await recordExtractionFailure(extractionError, {
        policyDocumentId: documentId,
        policyId,
        companyId: auth.profile.company_id,
        userId: auth.profile.id,
        trigger: "upload",
      });
    }

    if (!extractionSucceeded) {
      // No held job for a document without usable text.
      return NextResponse.json(
        { success: true, documentId, jobId: null, extractionStatus: "failed", ...(failureCode ? { failureCode } : {}) },
        { status: 201 },
      );
    }

    let jobId: string;
    try {
      ({ jobId } = await createAiGenerationJob({
        companyId: auth.profile.company_id,
        policyId,
        policyDocumentId: documentId,
        createdBy: auth.profile.id,
        // Upload never starts paid generation by itself (as before Phase 8, when upload
        // jobs were never processed). The job is held until an admin calls /api/ai/generate.
        requestGeneration: false,
      }));
    } catch (error) {
      // The document is stored and ready, so the upload itself succeeded. /api/ai/generate creates
      // the job when generation is requested, so the response says so instead of claiming a job.
      reportUnexpectedApiError(error, "create_held_ai_job_after_upload");
      return NextResponse.json(
        {
          success: true,
          documentId,
          jobId: null,
          extractionStatus: "ready",
          jobStatus: "not_created",
          message: POLICY_DOCUMENT_UPLOAD_ERRORS.jobNotCreated,
        },
        { status: 201 },
      );
    }

    return NextResponse.json(
      {
        success: true,
        documentId,
        jobId,
        extractionStatus: "ready",
      },
      { status: 201 }
    );
  } catch (error) {
    // An object this request stored, but no row records, is removed so it is not left orphaned.
    if (uploadedObjectPath) await removeUploadedObject(uploadedObjectPath);
    reportUnexpectedApiError(error, "upload_policy_document");
    return safeErrorResponse(500, "Document upload failed.");
  }
}
