import type { ReactNode } from "react";

/**
 * Phase 8 Task 2D: the few Next.js request APIs that need a running Next server. Used only through
 * test/pipeline/tsconfig.json; the application's own code is never replaced, except the decorative page frames.
 */

/** The signed-in browser's cookies for the request being simulated. */
export const session: { cookies: { name: string; value: string }[] } = { cookies: [] };

export async function cookies() {
  return { getAll: () => session.cookies, get: (name: string) => session.cookies.find((cookie) => cookie.name === name), set() {} };
}
export async function headers() {
  return new Headers();
}
export function notFound(): never {
  throw new Error("NEXT_NOT_FOUND");
}
export function redirect(url: string): never {
  throw new Error(`NEXT_REDIRECT ${url}`);
}
export const permanentRedirect = redirect;
export const useRouter = () => ({ refresh() {}, push() {}, replace() {} });
export const usePathname = () => "/admin/content-studio";
export const useSearchParams = () => new URLSearchParams();

export function AppShell({ children }: { children: ReactNode }) {
  return <main>{children}</main>;
}

export function AdminShell({ children }: { children: ReactNode }) {
  return <main>{children}</main>;
}
