"use client";

import { Suspense, useState, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2, AlertCircle } from "lucide-react";
import { signInWithGoogle, consumeRedirectResult } from "@/lib/firebase-client";

export default function SignInPage() {
  return (
    <Suspense fallback={<SignInFallback />}>
      <SignInBody />
    </Suspense>
  );
}

function SignInFallback() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-paper">
      <Loader2 size={20} className="animate-spin text-ink-faint" />
    </div>
  );
}

function SignInBody() {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get("next") || "/";
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // On mount: handle (a) already-signed-in case OR (b) coming back from a
  // signInWithRedirect round trip with Google.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // (a) cookie already present?
      try {
        const r = await fetch("/api/auth/session");
        const d = await r.json();
        if (!cancelled && d.user) {
          router.replace(next);
          return;
        }
      } catch {/* fall through */}
      // (b) post-Google redirect?
      try {
        const result = await consumeRedirectResult();
        if (cancelled || !result) return;
        setSigning(true);
        const r2 = await fetch("/api/auth/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: result.idToken }),
        });
        const data2 = await r2.json();
        if (!r2.ok) throw new Error(data2.error ?? "Session create failed");
        router.replace(next);
      } catch (e: any) {
        if (!cancelled) {
          setError(e?.message ?? String(e));
          setSigning(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [next, router]);

  async function handleSignIn() {
    if (signing) return;
    setSigning(true);
    setError(null);
    try {
      const result = await signInWithGoogle();
      if ("redirected" in result) {
        // Page is navigating to Google. The useEffect above will pick up
        // the round-trip result when the user lands back here.
        return;
      }
      // Popup path succeeded — exchange the ID token for a session cookie.
      const r = await fetch("/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: result.idToken }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error ?? "Session create failed");
      router.replace(next);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setSigning(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-paper px-6">
      <div className="w-full max-w-sm space-y-10">
        <div className="space-y-3 text-center">
          <div className="font-display text-3xl font-medium tracking-tight">vedaa</div>
          <p className="font-sans text-sm text-ink-mute">
            Sign in with your CarePlix Google account.
          </p>
        </div>

        <button
          onClick={handleSignIn}
          disabled={signing}
          className="w-full inline-flex items-center justify-center gap-3 px-5 py-3 bg-ink text-paper rounded-md font-sans font-medium text-sm disabled:opacity-50 hover:opacity-90"
        >
          {signing ? (
            <Loader2 size={16} className="animate-spin" />
          ) : (
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
              <path
                fill="#fff"
                d="M17.64 9.2c0-.64-.06-1.25-.17-1.84H9v3.48h4.84c-.21 1.13-.84 2.08-1.79 2.72v2.26h2.9c1.7-1.56 2.69-3.87 2.69-6.62z"
              />
              <path
                fill="#fff"
                opacity="0.75"
                d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.9-2.26c-.81.54-1.84.86-3.06.86-2.35 0-4.34-1.59-5.05-3.72H.96v2.34A8.997 8.997 0 0 0 9 18z"
              />
              <path
                fill="#fff"
                opacity="0.5"
                d="M3.95 10.7A5.4 5.4 0 0 1 3.66 9c0-.59.1-1.16.29-1.7V4.96H.96A8.997 8.997 0 0 0 0 9c0 1.45.35 2.83.96 4.04l2.99-2.34z"
              />
              <path
                fill="#fff"
                opacity="0.4"
                d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A8.997 8.997 0 0 0 .96 4.96l2.99 2.34C4.66 5.17 6.65 3.58 9 3.58z"
              />
            </svg>
          )}
          <span>{signing ? "Signing in…" : "Continue with Google"}</span>
        </button>

        {error && (
          <div className="flex items-start gap-2 p-3 bg-paper-deep rounded-md border-l-4 border-l-[#A0524D]">
            <AlertCircle size={14} className="text-[#A0524D] mt-0.5 flex-shrink-0" strokeWidth={2.25} />
            <p className="font-sans text-xs text-ink leading-relaxed">{error}</p>
          </div>
        )}

        <p className="font-sans text-xs text-ink-faint text-center leading-relaxed">
          Access is restricted to allowlisted CarePlix accounts. Contact your
          admin if you need access.
        </p>
      </div>
    </div>
  );
}
