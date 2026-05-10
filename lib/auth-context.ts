// lib/auth-context.ts
//
// Resolves the request actor (User + active Org + role) from the
// vedaa_session cookie set by /api/auth/session after Google sign-in.
//
// Order of precedence:
//   1. vedaa_session cookie (verified via Firebase Admin) — production path
//   2. X-Vedaa-User header in dev when VEDAA_DEV_HEADER_AUTH=1 is set — for
//      curl-based local testing without a browser
//
// Routes call `getActor(req)` and 401 if it returns null. The middleware
// already redirected unauthenticated browser traffic to /auth/signin.

import { type NextRequest } from "next/server";
import { cookies as nextCookies } from "next/headers";
import { initializeApp, getApps, applicationDefault } from "firebase-admin/app";
import { getAuth as getFbAuth } from "firebase-admin/auth";
import { db } from "./db";
import { isAllowed } from "./firebase-admin";
import type { Org, OrgRole, User } from "./db";

export interface Actor {
  user: User;
  org: Org;
  role: OrgRole;
}

const COOKIE_NAME = "vedaa_session";

function ensureAdmin() {
  if (!getApps()[0]) {
    const projectId = process.env.GCP_PROJECT_ID ?? process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    initializeApp({ credential: applicationDefault(), projectId });
  }
}

async function emailFromCookie(): Promise<string | null> {
  let session: string | undefined;
  try {
    session = nextCookies().get(COOKIE_NAME)?.value;
  } catch {
    // `cookies()` throws outside a request scope; ignore.
    return null;
  }
  if (!session) return null;
  try {
    ensureAdmin();
    const decoded = await getFbAuth().verifySessionCookie(session, /* checkRevoked */ false);
    return decoded.email ?? null;
  } catch {
    return null;
  }
}

export async function getActor(req: NextRequest | Request): Promise<Actor | null> {
  // 1. Try the verified session cookie.
  let email = await emailFromCookie();

  // 2. Dev-only header fallback (off by default).
  if (!email && process.env.VEDAA_DEV_HEADER_AUTH === "1") {
    const headers =
      req instanceof Request && "headers" in req ? (req.headers as Headers) : new Headers();
    const override = headers.get("x-vedaa-user")?.trim().toLowerCase();
    if (override) email = override;
  }

  if (!email) return null;
  if (!isAllowed(email)) {
    console.warn(`[auth-context] email=${email} not on allowlist`);
    return null;
  }

  const user = await db.getUserByEmail(email);
  if (!user) {
    console.warn(`[auth-context] no user row for email=${email} (should have been created at sign-in)`);
    return null;
  }

  const orgs = await db.listOrgsForUser(user.id);
  if (orgs.length === 0) {
    console.warn(`[auth-context] user=${email} has no org memberships`);
    return null;
  }
  const headers =
    req instanceof Request && "headers" in req ? (req.headers as Headers) : new Headers();
  const requestedOrg = headers.get("x-vedaa-org")?.trim().toLowerCase();
  const activeOrg = requestedOrg
    ? orgs.find((o) => o.slug === requestedOrg) ?? orgs[0]
    : orgs[0];

  return { user, org: activeOrg, role: activeOrg.role };
}

// Helper for routes that gate read access on org membership.
export async function requireProjectAccess(
  actor: Actor,
  projectOrgId: string | null,
): Promise<{ ok: boolean; reason?: string }> {
  if (!projectOrgId) {
    return { ok: false, reason: "project has no org_id (legacy data)" };
  }
  if (projectOrgId !== actor.org.id) {
    return { ok: false, reason: "project belongs to a different org" };
  }
  return { ok: true };
}
