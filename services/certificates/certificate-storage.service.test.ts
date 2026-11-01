import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  certificateObjectExists,
  certificateStoragePath,
  getSignedCertificateDownloadUrl,
  removeCertificateObject,
  storeCertificate,
} from "./certificate-storage.service";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    storage: {
      from: jest.fn(),
    },
  },
}));

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const CERTIFICATE_ID = "44444444-4444-4444-8444-444444444444";
const CANONICAL_PATH = `company/${COMPANY_ID}/certificates/${CERTIFICATE_ID}.pdf`;

const bucket = {
  upload: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  exists: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  remove: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  createSignedUrl: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
};
const storageFrom = supabaseAdmin.storage.from as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  storageFrom.mockReturnValue(bucket);
});

describe("certificateStoragePath", () => {
  it("builds the canonical certificate PDF path", () => {
    expect(certificateStoragePath(COMPANY_ID, CERTIFICATE_ID)).toBe(CANONICAL_PATH);
  });
});

describe("storeCertificate", () => {
  it("uploads to the canonical path in the certificates bucket with unchanged options", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    bucket.upload.mockResolvedValue({ data: { path: CANONICAL_PATH }, error: null });

    await expect(storeCertificate(CERTIFICATE_ID, COMPANY_ID, bytes)).resolves.toEqual({ storagePath: CANONICAL_PATH });

    expect(storageFrom).toHaveBeenCalledWith("certificates");
    expect(bucket.upload).toHaveBeenCalledWith(CANONICAL_PATH, bytes, { contentType: "application/pdf", upsert: true });
  });

  it("throws the existing error message when the upload fails", async () => {
    bucket.upload.mockResolvedValue({ data: null, error: { message: "bucket offline" } });

    await expect(storeCertificate(CERTIFICATE_ID, COMPANY_ID, new Uint8Array())).rejects.toThrow(
      "Failed to store certificate: bucket offline"
    );
  });
});

describe("certificateObjectExists", () => {
  it("returns present when storage confirms the object exists", async () => {
    bucket.exists.mockResolvedValue({ data: true, error: null });

    await expect(certificateObjectExists(CANONICAL_PATH)).resolves.toBe("present");
    expect(storageFrom).toHaveBeenCalledWith("certificates");
    expect(bucket.exists).toHaveBeenCalledWith(CANONICAL_PATH);
  });

  it("returns absent when storage reports the object is not found", async () => {
    bucket.exists.mockResolvedValue({ data: false, error: { message: "Object not found", status: 404 } });

    await expect(certificateObjectExists(CANONICAL_PATH)).resolves.toBe("absent");
  });

  it("returns unknown when the existence check throws", async () => {
    bucket.exists.mockRejectedValue(new Error("network down"));

    await expect(certificateObjectExists(CANONICAL_PATH)).resolves.toBe("unknown");
  });

  it("returns unknown for an unexpected response shape", async () => {
    bucket.exists.mockResolvedValue({ data: null, error: null });

    await expect(certificateObjectExists(CANONICAL_PATH)).resolves.toBe("unknown");
  });
});

describe("removeCertificateObject", () => {
  it("removes a canonical certificate path", async () => {
    bucket.remove.mockResolvedValue({ data: [{ name: CANONICAL_PATH }], error: null });

    await expect(removeCertificateObject(CANONICAL_PATH)).resolves.toEqual({ ok: true });
    expect(storageFrom).toHaveBeenCalledWith("certificates");
    expect(bucket.remove).toHaveBeenCalledWith([CANONICAL_PATH]);
  });

  it("treats removing an object that does not exist as success", async () => {
    bucket.remove.mockResolvedValue({ data: [], error: null });

    await expect(removeCertificateObject(CANONICAL_PATH)).resolves.toEqual({ ok: true });
  });

  it("reports a storage error without throwing", async () => {
    bucket.remove.mockResolvedValue({ data: null, error: { message: "permission denied" } });

    await expect(removeCertificateObject(CANONICAL_PATH)).resolves.toEqual({ ok: false, reason: "storage_error" });
  });

  it("reports a thrown storage failure without throwing", async () => {
    bucket.remove.mockRejectedValue(new Error("network down"));

    await expect(removeCertificateObject(CANONICAL_PATH)).resolves.toEqual({ ok: false, reason: "storage_error" });
  });

  it.each([
    ["a non-certificate prefix", `company/${COMPANY_ID}/policy-documents/${CERTIFICATE_ID}.pdf`],
    ["path traversal", `company/${COMPANY_ID}/certificates/../${CERTIFICATE_ID}.pdf`],
    ["a folder", `company/${COMPANY_ID}/certificates/`],
    ["a non-PDF object", `company/${COMPANY_ID}/certificates/${CERTIFICATE_ID}.png`],
    ["an empty path", ""],
  ])("refuses %s without calling storage", async (_label, path) => {
    await expect(removeCertificateObject(path)).resolves.toEqual({ ok: false, reason: "invalid_path" });
    expect(bucket.remove).not.toHaveBeenCalled();
  });
});

describe("getSignedCertificateDownloadUrl", () => {
  it("is unchanged: signs the path for 120 seconds by default", async () => {
    bucket.createSignedUrl.mockResolvedValue({ data: { signedUrl: "https://signed.example/x" }, error: null });

    await expect(getSignedCertificateDownloadUrl(CANONICAL_PATH)).resolves.toBe("https://signed.example/x");
    expect(bucket.createSignedUrl).toHaveBeenCalledWith(CANONICAL_PATH, 120);
  });
});
