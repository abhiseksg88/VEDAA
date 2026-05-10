"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, Check, X, ArrowRight, AlertCircle } from "lucide-react";

interface RunSummary {
  id: string;
  status: "planning" | "approved" | "running" | "complete" | "failed";
  prompt: string;
  created_at: number;
  updated_at: number;
  tickets: Array<{
    id: string;
    kind: string;
    title: string;
    status: "pending" | "running" | "complete" | "failed";
    sequence: number;
  }>;
}

const POLL_INTERVAL_MS = 3000;
const TERMINAL_STATES = new Set(["complete", "failed"]);

/**
 * Banner pinned to the top of the chat tab. Polls /api/projects/[slug]/runs
 * every 3s while there's an active run; goes silent once everything is
 * terminal (complete or failed). Lets users navigate away and back without
 * losing track of what's happening.
 */
export function CurrentBuildBanner({ slug }: { slug: string }) {
  const [activeRun, setActiveRun] = useState<RunSummary | null>(null);
  const [lastTerminalRun, setLastTerminalRun] = useState<RunSummary | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function tick() {
      if (cancelled) return;
      try {
        const r = await fetch(`/api/projects/${slug}/runs`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const runs: RunSummary[] = data.runs ?? [];
        const active = runs.find((r) => !TERMINAL_STATES.has(r.status));
        if (active) {
          setActiveRun(active);
          setLastTerminalRun(null);
          setDismissed(false);
        } else {
          setActiveRun(null);
          // Only show "just-finished" banner if the most-recent run completed
          // within the last 5 minutes — otherwise it's old news.
          const latest = runs[0];
          if (latest && TERMINAL_STATES.has(latest.status) && Date.now() - latest.updated_at < 5 * 60 * 1000) {
            setLastTerminalRun(latest);
          } else {
            setLastTerminalRun(null);
          }
        }
      } catch { /* swallow — banner is best-effort */ }
      timer = setTimeout(tick, POLL_INTERVAL_MS);
    }
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [slug]);

  if (dismissed && !activeRun) return null;
  if (!activeRun && !lastTerminalRun) return null;

  // Active build — show progress.
  if (activeRun) {
    const completedTickets = activeRun.tickets.filter((t) => t.status === "complete").length;
    const totalTickets = activeRun.tickets.length;
    const runningTicket = activeRun.tickets.find((t) => t.status === "running");
    return (
      <div className="mb-4 px-4 py-3 rounded-lg border-hairline bg-paper-deep flex items-center gap-3">
        <Loader2 size={16} className="animate-spin text-accent shrink-0" strokeWidth={2.25} />
        <div className="flex-1 min-w-0">
          <p className="font-sans text-sm font-medium text-ink truncate">
            {runningTicket
              ? `${capitalize(runningTicket.kind)} agent: ${runningTicket.title}`
              : `Build ${activeRun.status}…`}
          </p>
          <p className="font-mono text-xs text-ink-mute">
            {completedTickets}/{totalTickets} tickets · {activeRun.prompt.slice(0, 80)}
            {activeRun.prompt.length > 80 ? "…" : ""}
          </p>
        </div>
        <Link
          href={`/build/${activeRun.id}`}
          className="font-sans text-xs text-ink-mute hover:text-ink inline-flex items-center gap-1 shrink-0"
        >
          live view <ArrowRight size={11} />
        </Link>
      </div>
    );
  }

  // Recently-finished build — show outcome briefly.
  if (lastTerminalRun) {
    const ok = lastTerminalRun.status === "complete";
    return (
      <div className="mb-4 px-4 py-3 rounded-lg border-hairline bg-paper-deep flex items-center gap-3">
        {ok ? (
          <Check size={16} className="text-accent shrink-0" strokeWidth={2.5} />
        ) : (
          <AlertCircle size={16} className="text-red-600 shrink-0" strokeWidth={2.25} />
        )}
        <div className="flex-1 min-w-0">
          <p className="font-sans text-sm font-medium text-ink truncate">
            {ok ? `Last build complete · live at ${slug}.vedaa.io` : "Last build failed"}
          </p>
          <p className="font-mono text-xs text-ink-mute truncate">
            {lastTerminalRun.prompt.slice(0, 100)}
            {lastTerminalRun.prompt.length > 100 ? "…" : ""}
          </p>
        </div>
        {ok && (
          <a
            href={`https://${slug}.vedaa.io`}
            target="_blank"
            rel="noopener noreferrer"
            className="font-sans text-xs text-ink-mute hover:text-ink inline-flex items-center gap-1 shrink-0"
          >
            open <ArrowRight size={11} />
          </a>
        )}
        <button
          onClick={() => setDismissed(true)}
          className="text-ink-faint hover:text-ink-mute shrink-0"
          aria-label="dismiss"
        >
          <X size={14} strokeWidth={2.25} />
        </button>
      </div>
    );
  }
  return null;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
