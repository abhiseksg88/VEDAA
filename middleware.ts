// middleware.ts
//
// Vedaa platform auth gate. Runs before every request:
//   - /auth/* and /api/auth/* are public (sign-in page + session API)
//   - everything else requires the vedaa_session cookie
//   - missing cookie on a page request → redirect to /auth/signin?next=<path>
//   - missing cookie on an API request → 401 JSON
//
// We do NOT verify the cookie's signature here — that requires the firebase-admin
// SDK which can't run on Edge runtime. We just check presence; the API routes
// re-verify before doing anything privileged (lib/auth-context.ts, /api/auth/session GET).
//
// This is the standard "fast happy-path filter, fully verify in route" pattern.

import { NextResponse, type NextRequest } from "next/server";

const COOKIE_NAME = "vedaa_session";

const PUBLIC_PATH_PREFIXES = [
  "/auth/",
  "/api/auth/",
  "/_next/",
  "/favicon",
];

const PUBLIC_EXACT = new Set<string>([
  "/auth",
]);

function isPublic(pathname: string): boolean {
  if (PUBLIC_EXACT.has(pathname)) return true;
  for (const prefix of PUBLIC_PATH_PREFIXES) {
    if (pathname.startsWith(prefix)) return true;
  }
  return false;
}

export function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (isPublic(pathname)) return NextResponse.next();

  const session = req.cookies.get(COOKIE_NAME)?.value;
  if (session) return NextResponse.next();

  // Missing session → for API routes, return JSON 401 (UI can redirect itself)
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }
  // For pages, redirect to sign-in with a `next` so we land back here.
  const url = req.nextUrl.clone();
  url.pathname = "/auth/signin";
  url.search = `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url);
}

export const config = {
  matcher: [
    // Run on everything except static asset extensions.
    "/((?!_next/static|_next/image|.*\\..*).*)",
  ],
};
