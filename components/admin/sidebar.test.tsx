import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mockUseAuth = jest.fn();

jest.mock("@/providers/auth-provider", () => ({
  useAuth: () => mockUseAuth(),
}));

jest.mock("next/navigation", () => ({
  usePathname: () => "/admin/dashboard",
}));

import {
  ADMIN_SIGN_OUT_ERROR,
  AdminLogoutButton,
  Sidebar,
  createAdminLogoutHandler,
  replaceWithLoginPage,
} from "./sidebar";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(signOut: () => Promise<void>) {
  const navigateToLogin = jest.fn();
  const setSigningOut = jest.fn<(signingOut: boolean) => void>();
  const setError = jest.fn<(message: string | null) => void>();
  const handleLogout = createAdminLogoutHandler({ signOut, navigateToLogin, setSigningOut, setError });
  return { handleLogout, navigateToLogin, setSigningOut, setError };
}

describe("Sidebar logout control", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({
      isLoading: false,
      user: { id: "user-1", fullName: "Local Admin", role: "admin", companyId: "company-1", avatarUrl: null },
      company: { id: "company-1", name: "SafetyXP Local Test Company" },
      signOut: jest.fn(),
    });
  });

  it("renders an enabled Logout button of type button", () => {
    const markup = renderToStaticMarkup(createElement(Sidebar, { open: true, onClose: () => {} }));
    const logoutButton = markup.match(/<button[^>]*>Logout<\/button>/)?.[0];

    expect(logoutButton).toBeDefined();
    expect(logoutButton).toContain('type="button"');
    expect(logoutButton).not.toContain('disabled=""');
    expect(markup).not.toContain("Signing out…");
    expect(markup).not.toContain('role="alert"');
  });

  it("disables the button and shows Signing out… while sign-out is pending", () => {
    const markup = renderToStaticMarkup(createElement(AdminLogoutButton, { isSigningOut: true, error: null, onLogout: () => {} }));
    const button = markup.match(/<button[^>]*>[^<]*<\/button>/)?.[0];

    expect(button).toContain('type="button"');
    expect(button).toContain('disabled=""');
    expect(button).toContain(">Signing out…</button>");
    expect(markup).not.toContain(">Logout</button>");
  });

  it("shows the failure message as an alert next to an enabled button", () => {
    const markup = renderToStaticMarkup(
      createElement(AdminLogoutButton, { isSigningOut: false, error: ADMIN_SIGN_OUT_ERROR, onLogout: () => {} }),
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("We couldn&#x27;t sign you out. Please try again.");
    expect(markup.match(/<button[^>]*>Logout<\/button>/)?.[0]).not.toContain('disabled=""');
  });
});

describe("createAdminLogoutHandler", () => {
  it("calls signOut exactly once and navigates to /login only after it succeeds", async () => {
    const pending = deferred();
    const signOut = jest.fn(() => pending.promise);
    const { handleLogout, navigateToLogin, setSigningOut, setError } = setup(signOut);

    const run = handleLogout();

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(setSigningOut).toHaveBeenLastCalledWith(true);
    expect(setError).toHaveBeenLastCalledWith(null);
    expect(navigateToLogin).not.toHaveBeenCalled();

    pending.resolve();
    await run;

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(navigateToLogin).toHaveBeenCalledTimes(1);
    expect(setSigningOut).not.toHaveBeenCalledWith(false);
    expect(setError).not.toHaveBeenCalledWith(ADMIN_SIGN_OUT_ERROR);
  });

  it("does not navigate when sign-out fails, shows the error and re-enables the button", async () => {
    const signOut = jest.fn(() => Promise.reject(new Error("Sign out failed.")));
    const { handleLogout, navigateToLogin, setSigningOut, setError } = setup(signOut);

    await handleLogout();

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(navigateToLogin).not.toHaveBeenCalled();
    expect(setSigningOut.mock.calls).toEqual([[true], [false]]);
    expect(setError).toHaveBeenLastCalledWith(ADMIN_SIGN_OUT_ERROR);
  });

  it("ignores repeated clicks while sign-out is pending", async () => {
    const pending = deferred();
    const signOut = jest.fn(() => pending.promise);
    const { handleLogout, navigateToLogin } = setup(signOut);

    const first = handleLogout();
    await handleLogout();
    await handleLogout();

    expect(signOut).toHaveBeenCalledTimes(1);

    pending.resolve();
    await first;

    expect(navigateToLogin).toHaveBeenCalledTimes(1);
  });

  it("allows a retry after a failed sign-out", async () => {
    const signOut = jest
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Sign out failed."))
      .mockResolvedValueOnce(undefined);
    const { handleLogout, navigateToLogin, setError } = setup(signOut);

    await handleLogout();
    expect(navigateToLogin).not.toHaveBeenCalled();
    expect(setError).toHaveBeenLastCalledWith(ADMIN_SIGN_OUT_ERROR);

    await handleLogout();
    expect(signOut).toHaveBeenCalledTimes(2);
    expect(navigateToLogin).toHaveBeenCalledTimes(1);
    expect(setError).toHaveBeenLastCalledWith(null);
  });
});

describe("replaceWithLoginPage", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it("performs a full-page replace navigation to /login", () => {
    const replace = jest.fn();
    (globalThis as { window?: unknown }).window = { location: { replace } };

    replaceWithLoginPage();

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/login");
  });
});
