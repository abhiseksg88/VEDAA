// app/api/auth/session/route.ts
//
// Session cookie management. The browser signs in via Firebase Auth, gets
// an ID token, and posts it here. We:
//   1. Verify the token with firebase-admin
//   2. Enforce the allowlist (VEDAA_AUTH_ALLOW)
//   3. Upsert the user into our users table + ensure CarePlix org membership
//   4. Set a long-lived **session cookie** that the middleware can read
//
// Why a session cookie (not the raw ID token):
//   - Firebase ID tokens expire in 1 hour; we'd be re-prompting nonstop
//   - Firebase Admin's createSessionCookie can mint cookies up to 14 days
//   - HTTP-only + Secure + SameSite=Lax keeps it out of JS hands
//
// GET — return current actor (or { user: null })
// POST { idToken } — create session
// DELETE — clear session cookie

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { initializeApp, getApps, applicationDefault } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { verifyIdToken, isAllowed } from "@/lib/firebase-admin";
import { db } from "@/lib/db";

// Sessions live up to 7 days. Cookie name is intentionally generic so any
// future second-factor / step-up doesn't require a rename.
const COOKIE_NAME = "vedaa_session";
const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function ensureAdmin() {
  if (!getApps()[0]) {
    const projectId = process.env.GCP_PROJECT_ID ?? process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    initializeApp({ credential: applicationDefault(), projectId });
  }
}

export async function GET(_req: NextRequest) {
  const jar = cookies();
  const session = jar.get(COOKIE_NAME)?.value;
  if (!session) return NextResponse.json({ user: null });

  ensureAdmin();
  try {
    const decoded = await getAuth().verifySessionCookie(session, /* checkRevoked */ false);
    if (!decoded.email || !isAllowed(decoded.email)) {
      jar.delete(COOKIE_NAME);
      return NextResponse.json({ user: null });
    }
    const user = await db.getUserByEmail(decoded.email);
    return NextResponse.json({ user, email: decoded.email });
  } catch {
    jar.delete(COOKIE_NAME);
    return NextResponse.json({ user: null });
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json()) as { idToken?: string };
  const idToken = body.idToken;
  if (!idToken) return NextResponse.json({ error: "idToken required" }, { status: 400 });

  // 1. Verify the ID token + extract identity.
  let identity;
  try {
    identity = await verifyIdToken(idToken);
  } catch (e: any) {
    return NextResponse.json({ error: `invalid token: ${e.message ?? e}` }, { status: 401 });
  }

  // 2. Allowlist gate.
  if (!isAllowed(identity.email)) {
    return NextResponse.json(
      { error: `${identity.email} is not on the access list. Contact your admin.` },
      { status: 403 },
    );
  }

  // 3. Upsert user; ensure CarePlix org membership for any new @careplix.com user.
  const user = await db.upsertUserFromGoogle({
    email: identity.email,
    display_name: identity.displayName ?? undefined,
    google_sub: identity.googleSub,
  });
  const careplix = await db.getOrgBySlug("careplix");
  if (careplix) {
    const existing = await db.getOrgMembership(careplix.id, user.id);
    if (!existing) {
      await db.addOrgMember({ org_id: careplix.id, user_id: user.id, role: "member" });
    }
  }

  // 4. Mint a session cookie from Firebase Admin.
  ensureAdmin();
  let sessionCookie: string;
  try {
    sessionCookie = await getAuth().createSessionCookie(idToken, {
      expiresIn: SESSION_DURATION_MS,
    });
  } catch (e: any) {
    return NextResponse.json({ error: `session mint failed: ${e.message ?? e}` }, { status: 500 });
  }

  const res = NextResponse.json({ ok: true, user, email: identity.email });
  res.cookies.set({
    name: COOKIE_NAME,
    value: sessionCookie,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: SESSION_DURATION_MS / 1000,
    path: "/",
  });
  return res;
}

export async function DELETE(_req: NextRequest) {
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(COOKIE_NAME);
  return res;
}
