import { supabaseAdmin } from "@/lib/supabase/admin";

const CERTIFICATE_BUCKET = "certificates";
const CANONICAL_CERTIFICATE_PATH = /^company\/[0-9a-f-]{36}\/certificates\/[0-9a-f-]{36}\.pdf$/i;

export type CertificateObjectExistence = "present" | "absent" | "unknown";

export type CertificateObjectRemoval =
  | { ok: true }
  | { ok: false; reason: "invalid_path" | "storage_error" };

export function certificateStoragePath(companyId: string, certificateId: string) {
  return `company/${companyId}/certificates/${certificateId}.pdf`;
}

export async function storeCertificate(certificateId: string, companyId: string, pdfBytes: Uint8Array) {
  const storagePath = certificateStoragePath(companyId, certificateId);
  const { error } = await supabaseAdmin.storage
    .from(CERTIFICATE_BUCKET)
    .upload(storagePath, pdfBytes, {
      contentType: "application/pdf",
      upsert: true,
    });

  if (error) {
    throw new Error(`Failed to store certificate: ${error.message}`);
  }

  return { storagePath };
}

// storage-js resolves exists() with data:false only for HTTP 400/404 and throws on any
// other failure, so "absent" means the object was not found and "unknown" means the
// check itself could not be completed.
export async function certificateObjectExists(storagePath: string): Promise<CertificateObjectExistence> {
  try {
    const { data } = await supabaseAdmin.storage.from(CERTIFICATE_BUCKET).exists(storagePath);
    if (data === true) return "present";
    if (data === false) return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
}

// Only canonical certificate PDF paths may be removed. Removing an object that does not
// exist is not an error.
export async function removeCertificateObject(storagePath: string): Promise<CertificateObjectRemoval> {
  if (!CANONICAL_CERTIFICATE_PATH.test(storagePath)) {
    return { ok: false, reason: "invalid_path" };
  }

  try {
    const { error } = await supabaseAdmin.storage.from(CERTIFICATE_BUCKET).remove([storagePath]);
    return error ? { ok: false, reason: "storage_error" } : { ok: true };
  } catch {
    return { ok: false, reason: "storage_error" };
  }
}

export async function getSignedCertificateDownloadUrl(storagePath: string, expiresInSeconds = 120) {
  const { data, error } = await supabaseAdmin.storage
    .from(CERTIFICATE_BUCKET)
    .createSignedUrl(storagePath, expiresInSeconds);

  if (error || !data?.signedUrl) {
    throw new Error(error?.message || "Could not generate signed certificate URL.");
  }

  return data.signedUrl;
}
