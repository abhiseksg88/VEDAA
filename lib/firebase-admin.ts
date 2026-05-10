// lib/firebase-admin.ts
//
// Server-side Firebase Admin. Used by API route handlers to verify ID
// tokens issued by the client SDK after a Google sign-in.
//
// Uses Application Default Credentials:
//   - Local: `gcloud auth application-default login` provides ADC
//   - Cloud Run: the runtime service account is auto-detected
//
// Two failure modes worth knowing:
//   1. Token expired (default 1-hour TTL) → client must getIdToken() again
//   2. Token email not in VEDAA_AUTH_ALLOW → reject as 403

import { initializeApp, getApps, applicationDefault, cert, type App } from "firebase-admin/app";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";

let _app: App | null = null;

function getApp(): App {
  if (_app) return _app;
  const existing = getApps()[0];
  if (existing) {
    _app = existing;
    return _app;
  }
  const projectId = process.env.GCP_PROJECT_ID ?? process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  _app = initializeApp({
    credential: applicationDefault(),
    projectId,
  });
  return _app;
}

export interface VerifiedIdentity {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string | null;
  // Google `sub` claim — stable Google subject identifier.
  // Firebase exposes the original sub via `firebase.identities['google.com']`.
  googleSub: string;
}

export async function verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
  const decoded: DecodedIdToken = await getAuth(getApp()).verifyIdToken(idToken, /* checkRevoked */ false);
  if (!decoded.email) {
    throw new Error("token has no email claim");
  }
  if (decoded.email_verified === false) {
    throw new Error("email is not verified");
  }
  // For Google sign-in, the firebase token includes a `firebase.identities`
  // map: { 'google.com': ['<sub>'] }. Use that as the stable identifier.
  const fb = (decoded as any).firebase as
    | { identities?: Record<string, string[]> }
    | undefined;
  const googleSub = fb?.identities?.["google.com"]?.[0] ?? decoded.uid;
  return {
    uid: decoded.uid,
    email: decoded.email,
    emailVerified: !!decoded.email_verified,
    displayName: (decoded.name as string | undefined) ?? null,
    googleSub,
  };
}

// Allowlist enforcement. Accepts:
//   - Full emails: "alice@example.com"
//   - Bare domains: "example.com"  (matches any user at example.com)
// Read from VEDAA_AUTH_ALLOW (comma-separated). Empty = deny all.
export function isAllowed(email: string): boolean {
  const raw = (process.env.VEDAA_AUTH_ALLOW ?? "").trim();
  if (!raw) return false;
  const lower = email.toLowerCase();
  const domain = lower.includes("@") ? lower.split("@")[1] : "";
  for (const entry of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (entry === lower) return true;
    if (entry === domain) return true;
  }
  return false;
}
