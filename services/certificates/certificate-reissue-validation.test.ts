import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import {
  CertificateReissueError,
  isReissueReasonCode,
  REISSUE_REASON_CODES,
  resolveVerificationBaseUrl,
} from "./certificate.service";

const env = process.env as Record<string, string | undefined>;
const originalSiteUrl = env.NEXT_PUBLIC_SITE_URL;
const originalNodeEnv = env.NODE_ENV;

function restore(key: string, value: string | undefined) {
  if (value === undefined) {
    delete env[key];
  } else {
    env[key] = value;
  }
}

beforeEach(() => {
  delete env.NEXT_PUBLIC_SITE_URL;
  env.NODE_ENV = "test";
});

afterEach(() => {
  restore("NEXT_PUBLIC_SITE_URL", originalSiteUrl);
  restore("NODE_ENV", originalNodeEnv);
});

describe("isReissueReasonCode", () => {
  it("accepts exactly the four approved reason codes", () => {
    expect(REISSUE_REASON_CODES).toEqual(["name_correction", "details_correction", "document_reissue", "other"]);
    for (const code of REISSUE_REASON_CODES) {
      expect(isReissueReasonCode(code)).toBe(true);
    }
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a number", 1],
    ["an object", { reasonCode: "other" }],
    ["an array", ["other"]],
    ["an empty string", ""],
    ["a differently cased code", "OTHER"],
    ["a padded code", " other "],
    ["an unknown code", "recertification"],
    ["free text", "Employee asked for a new copy after a name change"],
  ])("rejects %s", (_label, value) => {
    expect(isReissueReasonCode(value)).toBe(false);
  });
});

describe("resolveVerificationBaseUrl", () => {
  it.each([
    ["https://app.example.com", "https://app.example.com"],
    ["https://app.example.com/", "https://app.example.com"],
    ["  https://APP.Example.com/  ", "https://app.example.com"],
    ["https://app.example.com:8443", "https://app.example.com:8443"],
    ["https://app.example.com:443/", "https://app.example.com"],
  ])("accepts and normalises %s", (value, expected) => {
    env.NEXT_PUBLIC_SITE_URL = value;

    expect(resolveVerificationBaseUrl()).toBe(expected);
  });

  it("accepts HTTPS in production", () => {
    env.NODE_ENV = "production";
    env.NEXT_PUBLIC_SITE_URL = "https://app.example.com";

    expect(resolveVerificationBaseUrl()).toBe("https://app.example.com");
  });

  it.each(["development", "test"])("accepts HTTP outside production (%s)", (nodeEnv) => {
    env.NODE_ENV = nodeEnv;
    env.NEXT_PUBLIC_SITE_URL = "http://localhost:3000";

    expect(resolveVerificationBaseUrl()).toBe("http://localhost:3000");
  });

  it("rejects HTTP in production", () => {
    env.NODE_ENV = "production";
    env.NEXT_PUBLIC_SITE_URL = "http://app.example.com";

    expect(resolveVerificationBaseUrl()).toBeNull();
  });

  it.each([
    ["a missing", undefined],
    ["an empty", ""],
    ["a whitespace-only", "   "],
  ])("rejects %s value without falling back to localhost", (_label, value) => {
    if (value !== undefined) env.NEXT_PUBLIC_SITE_URL = value;

    expect(resolveVerificationBaseUrl()).toBeNull();
  });

  it.each([
    ["no scheme", "app.example.com"],
    ["a relative path", "/verify"],
    ["an invalid host", "https://exa mple.com"],
    ["a scheme only", "https://"],
    ["an unsupported scheme", "ftp://app.example.com"],
    ["a javascript URL", "javascript:alert(1)"],
  ])("rejects a malformed or unsupported value (%s)", (_label, value) => {
    env.NEXT_PUBLIC_SITE_URL = value;

    expect(resolveVerificationBaseUrl()).toBeNull();
  });

  it.each([
    ["a username", "https://user@app.example.com"],
    ["a username and password", "https://user:secret@app.example.com"],
  ])("rejects credentials (%s)", (_label, value) => {
    env.NEXT_PUBLIC_SITE_URL = value;

    expect(resolveVerificationBaseUrl()).toBeNull();
  });

  it.each([
    ["a path", "https://app.example.com/app"],
    ["a nested path", "https://app.example.com/app/verify/"],
    ["a double slash path", "https://app.example.com//"],
    ["a query string", "https://app.example.com/?next=/verify"],
    ["an empty query", "https://app.example.com/?"],
    ["a fragment", "https://app.example.com/#top"],
    ["an empty fragment", "https://app.example.com#"],
  ])("rejects non-origin input (%s)", (_label, value) => {
    env.NEXT_PUBLIC_SITE_URL = value;

    expect(resolveVerificationBaseUrl()).toBeNull();
  });
});

describe("CertificateReissueError", () => {
  it("carries the code, a fixed safe message and no optional metadata by default", () => {
    const error = new CertificateReissueError("not_reissuable");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CertificateReissueError);
    expect(error.name).toBe("CertificateReissueError");
    expect(error.code).toBe("not_reissuable");
    expect(error.message).toBe("Only currently issued certificates can be reissued.");
    expect(error).not.toHaveProperty("replacementCertificateId");
    expect(error).not.toHaveProperty("originalCertificateId");
    expect(error).not.toHaveProperty("failedChecks");
  });

  it("keeps optional replacement, original and failed-check metadata", () => {
    const checks = ["participant", "stored_pdf"] as const;
    const error = new CertificateReissueError("replacement_issued_original_not_revoked", {
      replacementCertificateId: "replacement-id",
      originalCertificateId: "original-id",
      failedChecks: checks,
    });

    expect(error.replacementCertificateId).toBe("replacement-id");
    expect(error.originalCertificateId).toBe("original-id");
    expect(error.failedChecks).toEqual(["participant", "stored_pdf"]);
    expect(Object.isFrozen(error.failedChecks)).toBe(true);
    expect(error.message).toContain("Manual administrator action is required.");
  });

  it("never exposes raw database or storage error text in its message or serialisation", () => {
    const raw = new Error('duplicate key value violates unique constraint "certificates_pkey" at storage/objects 0xDEADBEEF');

    const error = new CertificateReissueError("lookup_failed", { originalCertificateId: "original-id" }, raw);

    expect(error.message).toBe("The certificate could not be loaded.");
    expect(error.message).not.toContain("DEADBEEF");
    expect(JSON.stringify(error)).not.toContain("DEADBEEF");
    expect(String(error)).not.toContain("DEADBEEF");
    expect(error.cause).toBe(raw);
  });

  it("does not set a cause when none is supplied", () => {
    expect(new CertificateReissueError("expired")).not.toHaveProperty("cause");
  });
});
