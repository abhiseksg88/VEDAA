"use client";

/**
 * BuildOrchestraView
 *
 * The replacement for raw "Build / Activity" tabs during a 10-12 min build.
 * A vertical timeline + per-agent card layout that paraphrases what's
 * happening, surfaces files-in-flight, and ticks live as the run progresses.
 *
 * Design: Linear/Stripe minimalism. No emoji-heavy "factory" or "brewing"
 * cliches; the engagement comes from precise, well-typeset live data.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Loader2, Check, X, ArrowRight, Database, Code, Eye, Rocket,
  Sparkles, FileText, ExternalLink, Wrench,
  type LucideIcon,
} from "lucide-react";

interface Run {
  id: string;
  slug: string;
  status: "planning" | "approved" | "running" | "complete" | "failed";
  prompt: string;
  created_at: number;
  updated_at: number;
}

interface Ticket {
  id: string;
  kind: "scaffold" | "backend" | "frontend" | "verifier" | "fix" | string;
  title: string;
  status: "pending" | "running" | "complete" | "failed";
  sequence: number;
  tokens_in?: number;
  tokens_out?: number;
  started_at?: number | null;
  finished_at?: number | null;
}

interface LogLine {
  id: number;
  ticket_id: string | null;
  kind: "info" | "error" | "stdout" | "tool";
  content: string;
  timestamp: number;
}

interface Props {
  runId: string;
  slug: string;
}

const POLL_MS = 2_000;
const TYPICAL_DURATION_MS = 12 * 60 * 1000;     // for ETA estimation

const AGENT_META: Record<string, { label: string; icon: LucideIcon; tagline: string }> = {
  scaffold:  { label: "Scaffold",        icon: Sparkles, tagline: "Generating project structure"        },
  backend:   { label: "Backend agent",   icon: Database, tagline: "Models, routers, migrations, tests"  },
  frontend:  { label: "Frontend agent",  icon: Code,     tagline: "Hooks, pages, routes, design"         },
  verifier:  { label: "Verifier agent",  icon: Eye,      tagline: "Running pytest + bun build"            },
  fix:       { label: "Fix agent",       icon: Wrench,   tagline: "Targeted edit"                          },
  deploy:    { label: "Deploy",           icon: Rocket,    tagline: "Pushing to Cloud Run + Netlify"        },
};

export function BuildOrchestraView({ runId, slug }: Props) {
  const [run, setRun] = useState<Run | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [loading, setLoading] = useState(true);
  const lastLogIdRef = useRef(0);

  // Poll until terminal.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function tick() {
      if (cancelled) return;
      try {
        const [statusRes, logsRes] = await Promise.all([
          fetch(`/api/runs/${runId}/status`),
          fetch(`/api/runs/${runId}/logs?afterId=${lastLogIdRef.current}`),
        ]);
        if (statusRes.ok) {
          const d = await statusRes.json();
          setRun(d.run);
          setTickets((d.tickets ?? []).sort((a: Ticket, b: Ticket) => a.sequence - b.sequence));
        }
        if (logsRes.ok) {
          const d = await logsRes.json();
          if (Array.isArray(d.logs) && d.logs.length > 0) {
            setLogs((prev) => [...prev, ...d.logs]);
            lastLogIdRef.current = d.logs[d.logs.length - 1].id;
          }
        }
      } catch { /* swallow — keep polling */ }
      setLoading(false);
      if (cancelled) return;
      // Stop polling once terminal.
      if (run?.status === "complete" || run?.status === "failed") return;
      timer = setTimeout(tick, POLL_MS);
    }
    tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [runId, run?.status]);

  // Derived state.
  const phase = useMemo(() => derivePhase(tickets, logs), [tickets, logs]);
  const stats = useMemo(() => deriveStats(tickets, logs), [tickets, logs]);
  const elapsedMs = run ? Date.now() - run.created_at : 0;
  const etaMs = run?.status === "running" || run?.status === "approved"
    ? Math.max(0, TYPICAL_DURATION_MS - elapsedMs)
    : 0;
  const isTerminal = run?.status === "complete" || run?.status === "failed";

  // Agent rows: one per ticket + virtual "scaffold" row (always first) + virtual "deploy" row (last)
  const rows = buildRows(tickets, logs, phase);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-32">
        <Loader2 size={20} className="animate-spin text-accent" strokeWidth={2.25} />
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-8 py-10 space-y-8">
      {/* Header — at-a-glance: progress, ETA, cost, status */}
      <header className="space-y-4">
        <div className="flex items-baseline justify-between">
          <h1 className="font-display text-2xl font-medium text-ink">
            {run?.status === "complete" ? `Built ${slug}` :
             run?.status === "failed"   ? `Build failed`  :
                                          `Building ${slug}`}
          </h1>
          {isTerminal && run.status === "complete" && (
            <a
              href={`https://${slug}.vedaa.io`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-4 py-2 bg-ink text-paper rounded-md font-sans text-sm font-medium hover:opacity-90 transition-opacity"
            >
              Open live site <ExternalLink size={12} strokeWidth={2.25} />
            </a>
          )}
        </div>

        {/* Progress bar */}
        <ProgressBar progress={progressFromRows(rows)} status={run?.status ?? "planning"} />

        {/* Stat strip */}
        <div className="flex items-center gap-6 font-mono text-xs text-ink-mute">
          <span>elapsed {fmtDuration(elapsedMs)}</span>
          {!isTerminal && etaMs > 0 && <span>· ETA ~{fmtDuration(etaMs)}</span>}
          <span>· {stats.filesTouched} files</span>
          {stats.testsPassed > 0 && <span>· {stats.testsPassed} tests pass</span>}
          {stats.totalTokens > 0 && (
            <span>· {(stats.totalTokens / 1000).toFixed(1)}k tokens</span>
          )}
        </div>
      </header>

      {/* Vertical timeline with agent cards */}
      <div className="relative">
        {/* spine */}
        <div className="absolute left-[14px] top-3 bottom-3 w-[1px] bg-hairline" />
        <div className="space-y-3">
          {rows.map((row, i) => (
            <AgentRow key={row.key} row={row} isLast={i === rows.length - 1} />
          ))}
        </div>
      </div>

      {/* Final celebration on success */}
      {run?.status === "complete" && (
        <div className="border-hairline rounded-lg p-6 bg-paper-deep">
          <p className="font-display text-lg text-ink mb-1">Ready.</p>
          <p className="font-sans text-sm text-ink-soft">
            Your app is live at{" "}
            <a
              href={`https://${slug}.vedaa.io`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:underline"
            >
              {slug}.vedaa.io
            </a>
            . Open it, try it, tell the planner what to change next.
          </p>
        </div>
      )}
      {run?.status === "failed" && (
        <div className="border-hairline border-red-200 rounded-lg p-6 bg-red-50">
          <p className="font-display text-lg text-red-700 mb-1">Build failed.</p>
          <p className="font-sans text-sm text-red-700">
            Check the activity log for details. The Planning Agent can help recover —
            tell it what failed and it'll draft a fix.
          </p>
        </div>
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Sub-components
// ────────────────────────────────────────────────────────────────────────────

function ProgressBar({ progress, status }: { progress: number; status: Run["status"] }) {
  const color = status === "failed" ? "bg-red-500" : "bg-accent";
  return (
    <div className="h-1 bg-paper-deep rounded-full overflow-hidden">
      <div
        className={`h-full ${color} transition-all duration-700 ease-out`}
        style={{ width: `${Math.min(100, Math.max(2, progress * 100))}%` }}
      />
    </div>
  );
}

interface Row {
  key: string;
  kind: keyof typeof AGENT_META;
  status: "pending" | "running" | "complete" | "failed";
  title: string;
  startedAt?: number | null;
  finishedAt?: number | null;
  currentActivity?: string;
  recentFiles: string[];
  ticketId?: string;
}

function AgentRow({ row }: { row: Row; isLast: boolean }) {
  const meta = AGENT_META[row.kind] ?? AGENT_META.fix;
  const Icon = meta.icon;
  const isRunning = row.status === "running";
  const isComplete = row.status === "complete";
  const isFailed = row.status === "failed";
  const isPending = row.status === "pending";

  return (
    <div className="relative pl-12">
      {/* Status node on the spine */}
      <div className="absolute left-0 top-3">
        <div className={`
          w-7 h-7 rounded-full border-hairline flex items-center justify-center
          ${isComplete ? "bg-accent text-paper border-accent" : ""}
          ${isRunning ? "bg-accent-tint text-accent border-accent" : ""}
          ${isFailed ? "bg-red-50 text-red-600 border-red-300" : ""}
          ${isPending ? "bg-paper text-ink-faint" : ""}
        `}>
          {isComplete ? <Check size={14} strokeWidth={2.5} /> :
           isRunning ? <Loader2 size={12} className="animate-spin" strokeWidth={2.25} /> :
           isFailed ? <X size={14} strokeWidth={2.5} /> :
           <Icon size={12} strokeWidth={2} />}
        </div>
      </div>

      {/* Card */}
      <div className={`
        rounded-lg border-hairline p-4 transition-all
        ${isRunning ? "bg-paper shadow-sm" : "bg-paper-deep/40"}
        ${isPending ? "opacity-50" : ""}
      `}>
        <div className="flex items-baseline justify-between mb-1">
          <div className="flex items-baseline gap-2">
            <span className="font-display text-base font-medium text-ink">{meta.label}</span>
            {row.title && row.title !== meta.label && (
              <span className="font-sans text-sm text-ink-mute">· {row.title}</span>
            )}
          </div>
          <span className="font-mono text-xs text-ink-faint">
            {isComplete && row.startedAt && row.finishedAt
              ? fmtDuration(row.finishedAt - row.startedAt)
              : isRunning && row.startedAt
                ? fmtDuration(Date.now() - row.startedAt)
                : isPending ? "queued" : ""}
          </span>
        </div>
        <p className="font-sans text-xs text-ink-mute">{meta.tagline}</p>

        {/* Currently doing — only when running */}
        {isRunning && row.currentActivity && (
          <div className="mt-3 flex items-baseline gap-2 font-mono text-xs">
            <span className="text-accent">⚡</span>
            <span className="text-ink-soft">{row.currentActivity}</span>
          </div>
        )}

        {/* Recent file activity — show 3-5 files in flight */}
        {(isRunning || isComplete) && row.recentFiles.length > 0 && (
          <div className="mt-3 space-y-1">
            {row.recentFiles.slice(-5).map((f, i) => (
              <div key={`${f}-${i}`} className="flex items-baseline gap-2 font-mono text-xs">
                <FileText size={10} strokeWidth={2} className="text-ink-faint shrink-0" />
                <span className="text-ink-soft truncate">{f}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Data extraction
// ────────────────────────────────────────────────────────────────────────────

function buildRows(tickets: Ticket[], logs: LogLine[], phase: string): Row[] {
  const rows: Row[] = [];

  // Implicit "Scaffold" row — derived from log lines, doesn't have a ticket.
  rows.push({
    key: "scaffold",
    kind: "scaffold",
    status: phaseStatus(phase, ["scaffold", "db", "migrations"], ["agents", "deploy", "live"]),
    title: "Project scaffold + tenant DB + migrations",
    recentFiles: [],
  });

  // One row per non-scaffold ticket. Scaffold tickets are merged into the row above.
  for (const t of tickets) {
    if (t.kind === "scaffold") continue;
    const ticketLogs = logs.filter((l) => l.ticket_id === t.id);
    const recentFiles = extractFileActivity(ticketLogs);
    const currentActivity = currentActivityFromLogs(ticketLogs);
    rows.push({
      key: `ticket-${t.id}`,
      kind: t.kind as keyof typeof AGENT_META,
      status: t.status,
      title: t.title,
      startedAt: t.started_at ?? null,
      finishedAt: t.finished_at ?? null,
      currentActivity,
      recentFiles,
      ticketId: t.id,
    });
  }

  // Implicit "Deploy" row.
  rows.push({
    key: "deploy",
    kind: "deploy",
    status: phaseStatus(phase, ["deploy"], ["live"]),
    title: "Cloud Run + Netlify",
    recentFiles: [],
  });

  return rows;
}

function phaseStatus(
  phase: string,
  matchActive: string[],
  matchPast: string[],
): Row["status"] {
  if (phase === "failed") return "failed";
  if (matchPast.includes(phase) || phase === "live") return "complete";
  if (matchActive.includes(phase)) return "running";
  return "pending";
}

function progressFromRows(rows: Row[]): number {
  const total = rows.length;
  let done = 0;
  for (const r of rows) {
    if (r.status === "complete") done += 1;
    else if (r.status === "running") done += 0.5;
  }
  return total === 0 ? 0 : done / total;
}

function derivePhase(tickets: Ticket[], logs: LogLine[]): string {
  const lastLog = logs[logs.length - 1]?.content ?? "";
  if (lastLog.includes("✓ live at")) return "live";
  if (lastLog.includes("[deploy]")) return "deploy";
  const running = tickets.find((t) => t.status === "running");
  if (running) return "agents";
  if (lastLog.match(/Running migrations/)) return "migrations";
  if (lastLog.match(/\[db\]/)) return "db";
  if (lastLog.match(/Scaffolding/)) return "scaffold";
  if (tickets.length > 0 && tickets.every((t) => t.status === "complete")) return "live";
  if (tickets.some((t) => t.status === "failed")) return "failed";
  return "scaffold";
}

function currentActivityFromLogs(logs: LogLine[]): string | undefined {
  // Most recent stdout line is usually the agent's narration of what it's
  // about to do ("Now creating the Patient model..."). Fall back to last
  // tool event ("Writing src/models/patient.py").
  const recent = logs.slice(-15).reverse();
  for (const l of recent) {
    if (l.kind === "stdout" && l.content.length > 10 && l.content.length < 200) {
      return l.content.trim();
    }
  }
  for (const l of recent) {
    if (l.kind === "tool") {
      return l.content;
    }
  }
  return undefined;
}

function extractFileActivity(logs: LogLine[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const l of logs) {
    if (l.kind !== "tool") continue;
    // Tool format: "[ToolName path/here]"
    const m = l.content.match(/^\[([A-Za-z]+)\s+(.+?)\]$/);
    if (!m) continue;
    const [, , detail] = m;
    if (detail.includes("/") || detail.endsWith(".py") || detail.endsWith(".tsx") || detail.endsWith(".ts")) {
      const path = detail.split(/\s/)[0];
      if (!seen.has(path)) {
        seen.add(path);
        files.push(path);
      }
    }
  }
  return files;
}

function deriveStats(tickets: Ticket[], logs: LogLine[]) {
  let filesTouched = 0;
  let testsPassed = 0;
  let totalTokens = 0;

  const seenFiles = new Set<string>();
  for (const l of logs) {
    if (l.kind === "tool") {
      const m = l.content.match(/^\[([A-Za-z]+)\s+(.+?)\]$/);
      if (m) {
        const path = m[2].split(/\s/)[0];
        if (path.includes("/")) seenFiles.add(path);
      }
    }
    // Pytest output
    const passMatch = l.content.match(/(\d+)\s+passed/);
    if (passMatch) {
      testsPassed = Math.max(testsPassed, parseInt(passMatch[1], 10));
    }
  }
  filesTouched = seenFiles.size;
  for (const t of tickets) {
    totalTokens += (t.tokens_in ?? 0) + (t.tokens_out ?? 0);
  }
  return { filesTouched, testsPassed, totalTokens };
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  return rs === 0 ? `${m}m` : `${m}m ${rs}s`;
}
