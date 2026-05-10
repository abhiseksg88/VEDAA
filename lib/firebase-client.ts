// lib/firebase-client.ts
//
// Browser-side Firebase Auth setup. Exports a singleton `auth` instance and
// the helpers the sign-in page needs (Google sign-in popup, sign-out,
// onAuthStateChanged convenience).
//
// All config values are NEXT_PUBLIC_* — they're public per Firebase's
// design (the apiKey identifies the project; it does NOT authorize
// arbitrary access).

"use client";

import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut as fbSignOut,
  type Auth,
  type User,
} from "firebase/auth";

const config = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

let _app: FirebaseApp | null = null;
let _auth: Auth | null = null;

export function getFirebaseAuth(): Auth {
  if (_auth) return _auth;
  if (!config.apiKey || !config.authDomain || !config.projectId || !config.appId) {
    throw new Error(
      "[firebase-client] missing NEXT_PUBLIC_FIREBASE_* env vars",
    );
  }
  _app = getApps()[0] ?? initializeApp(config);
  _auth = getAuth(_app);
  return _auth;
}

// Try popup first (faster UX); if the browser blocks it OR the popup is
// closed, fall back to redirect (full page navigation to Google and back).
// This is the most reliable pattern across Chrome / Safari / Firefox in
// 2025-2026 — popup blockers are getting more aggressive.
export async function signInWithGoogle(): Promise<{ idToken: string; user: User } | { redirected: true }> {
  const auth = getFirebaseAuth();
  const provider = new GoogleAuthProvider();
  try {
    const result = await signInWithPopup(auth, provider);
    const idToken = await result.user.getIdToken(true);
    return { idToken, user: result.user };
  } catch (err: any) {
    const code: string = err?.code ?? "";
    const popupFailures = [
      "auth/popup-blocked",
      "auth/popup-closed-by-user",
      "auth/cancelled-popup-request",
      "auth/operation-not-supported-in-this-environment",
    ];
    if (popupFailures.includes(code)) {
      await signInWithRedirect(auth, provider);
      return { redirected: true };
    }
    throw err;
  }
}

// Call on page load. If the URL contains a Firebase redirect-completion
// state (post-Google return), exchange it for an ID token. Returns null
// if there's nothing to consume (normal page load).
export async function consumeRedirectResult(): Promise<{ idToken: string; user: User } | null> {
  const auth = getFirebaseAuth();
  const result = await getRedirectResult(auth);
  if (!result) return null;
  const idToken = await result.user.getIdToken(true);
  return { idToken, user: result.user };
}

export async function signOut(): Promise<void> {
  const auth = getFirebaseAuth();
  await fbSignOut(auth);
}
