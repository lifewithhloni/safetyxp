import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { verifyCertificate } from "./certificate-verification.service";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

const VERIFICATION_CODE = "a".repeat(32);
const FUTURE = new Date(Date.now() + 86400000).toISOString();
const PAST = new Date(Date.now() - 86400000).toISOString();

let storedRow: Record<string, unknown> | null;

function mockLookup() {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: storedRow, error: null }),
  };
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
}

function row(status: string, expiresAt: string | null) {
  return {
    certificate_number: "SXP-2026-ABCDEF12",
    status,
    issued_at: "2026-01-01T00:00:00.000Z",
    expires_at: expiresAt,
    campaigns: { name: "Fire Safety" },
    companies: { name: "Example Co" },
    profiles: { first_name: "Thandi", last_name: "Mokoena" },
  };
}

describe("verifyCertificate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedRow = null;
    mockLookup();
  });

  it.each([
    ["issued", FUTURE, "VALID"],
    ["issued", null, "VALID"],
    ["issued", PAST, "EXPIRED"],
    ["expired", FUTURE, "EXPIRED"],
    ["revoked", FUTURE, "REVOKED"],
    ["generating", FUTURE, "INVALID"],
    ["failed", FUTURE, "INVALID"],
    ["eligible", FUTURE, "INVALID"],
  ])("reports a stored %s certificate (expires %s) as %s", async (status, expiresAt, expected) => {
    storedRow = row(status, expiresAt);

    const result = await verifyCertificate(VERIFICATION_CODE);

    expect(result?.verificationStatus).toBe(expected);
    expect(result?.certificateStatus).toBe(status);
  });

  it("only reports VALID for issued, unexpired certificates", async () => {
    for (const status of ["generating", "failed", "eligible", "revoked", "expired"]) {
      storedRow = row(status, FUTURE);
      const result = await verifyCertificate(VERIFICATION_CODE);
      expect(result?.verificationStatus).not.toBe("VALID");
    }
  });

  it("returns null when no certificate matches the code", async () => {
    const result = await verifyCertificate(VERIFICATION_CODE);

    expect(result).toBeNull();
  });

  it("rejects short verification codes without a lookup", async () => {
    const result = await verifyCertificate("short");

    expect(result).toBeNull();
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
  });
});
