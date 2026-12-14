import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { isAdminRole, isAdminRoutePath, isProtectedRoutePath } from "@/lib/auth-utils";

const publicPaths = ["/", "/login", "/forgot-password", "/reset-password", "/auth/confirm", "/verify"];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isPublicPath = publicPaths.some((path) => pathname === path || pathname.startsWith("/auth/"));
  const isAdminRoute = isAdminRoutePath(pathname);

  if (isPublicPath && pathname !== "/") {
    return NextResponse.next();
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  // Without Supabase configuration the session cannot be checked, so every protected route fails closed.
  if (!supabaseUrl || !supabaseKey) {
    if (isProtectedRoutePath(pathname)) {
      const redirectUrl = request.nextUrl.clone();
      redirectUrl.pathname = "/login";
      redirectUrl.searchParams.set("redirect", pathname);
      return NextResponse.redirect(redirectUrl);
    }

    return NextResponse.next();
  }

  const response = NextResponse.next({ request: { headers: request.headers } });
  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    }
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user && isProtectedRoutePath(pathname)) {
    const redirectUrl = request.nextUrl.clone();
    redirectUrl.pathname = "/login";
    redirectUrl.searchParams.set("redirect", pathname);
    return NextResponse.redirect(redirectUrl);
  }

  if (user && pathname === "/login") {
    const { data: profile } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();

    const redirectUrl = request.nextUrl.clone();
    redirectUrl.pathname = isAdminRole(profile?.role) ? "/admin/dashboard" : "/today";
    return NextResponse.redirect(redirectUrl);
  }

  if (user && isAdminRoute) {
    const { data: profile } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();

    if (!isAdminRole(profile?.role)) {
      const redirectUrl = request.nextUrl.clone();
      redirectUrl.pathname = "/today";
      return NextResponse.redirect(redirectUrl);
    }
  }

  return response;
}

// The policy-document upload route (/api/policies/{policyId}/documents/upload, that exact shape
// only) is excluded: when middleware runs, Next.js buffers a copy of every request body and
// silently truncates it at proxyClientMaxBodySize. The route does its own authentication and
// session refresh, and Next.js returns any refreshed auth cookies on its response.
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/policies/[^/]+/documents/upload$|.*\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
