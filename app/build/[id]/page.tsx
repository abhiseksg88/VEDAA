"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Loader2,
  AlertCircle,
  Circle,
  ExternalLink,
  Home,
  FileText,
  FilePlus,
  FilePen,
  Terminal,
  Search,
  PlayCircle,
  Database,
  Sparkles,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { BuildOrchestraView } from "@/components/build/BuildOrchestraView";

interface Ticket {
  id: string;
  run_id: string;
  kind: string;
  title: string;
  description: string;
  status: "pending" | "running" | "complete" | "failed";
  sequence: number;
  tokens_in: number;
  tokens_out: number;
}

interface Run {
  id: string;
  slug: string;
  prompt: string;
  status: "planning" | "approved" | "running" | "complete" | "failed";
}

interface LogLine {
  id: number;
  ticket_id: string | null;
  kind: string;
  content: string;
  timestamp: number;
}

type EventKind =
  | "read"
  | "write"
  | "edit"
  | "bash"
  | "search"
  | "agent_start"
  | "agent_thought"
  | "scaffold"
  | "db"
  | "test"
  | "preview_ready"
  | "raw";

interface StructuredEvent {
  id: number;
  kind: EventKind;
  title: string;
  detail?: string;
  timestamp: number;
  ticketId: string | null;
}

// Pure function: turns raw log lines into structured event cards.
// No new agent, no schema change. Just pattern-matching on what's already there.
function parseLogToEvents(logs: LogLine[]): StructuredEvent[] {
  const events: StructuredEvent[] = [];

  for (const line of logs) {
    const text = line.content;

    // Tool calls e.g. "[tool: Read]"
    const toolMatch = text.match(/^\[tool:\s*(\w+)\]/i);
    if (toolMatch) {
      const tool = toolMatch[1].toLowerCase();
      const map: Record<string, EventKind> = {
        read: "read",
        write: "write",
        edit: "edit",
        bash: "bash",
        glob: "search",
        grep: "search",
      };
      const kind = map[tool] ?? "raw";
      events.push({
        id: line.id,
        kind,
        title:
          tool === "glob" || tool === "grep"
            ? "Searching the codebase"
            : capitalizeToolTitle(tool),
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }

    // Verifier output: "[verifier] …" — pytest, bun build, or smoke check
    if (text.startsWith("[verifier]")) {
      const body = text.slice("[verifier]".length).trim();
      events.push({
        id: line.id,
        kind: "test",
        title: body,
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }

    // Agent invocation: "▸ backend agent: Implement ..."
    if (/^▸\s+\w+\s+agent:/i.test(text)) {
      const match = text.match(/^▸\s+(\w+)\s+agent:\s*(.+)$/i);
      if (match) {
        events.push({
          id: line.id,
          kind: "agent_start",
          title: `${capitalize(match[1])} agent starting`,
          detail: match[2],
          timestamp: line.timestamp,
          ticketId: line.ticket_id,
        });
        continue;
      }
    }

    // Scaffold: "→ Creating ..." or "✓ Scaffolded ..."
    if (text.startsWith("→ ") || text.startsWith("✓ ")) {
      const isCheck = text.startsWith("✓ ");
      events.push({
        id: line.id,
        kind: "scaffold",
        title: text.slice(2).trim(),
        detail: isCheck ? "complete" : undefined,
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }

    // DB lifecycle
    if (
      text.includes("Container") &&
      (text.includes("Started") || text.includes("Running"))
    ) {
      events.push({
        id: line.id,
        kind: "db",
        title: "Postgres container ready",
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }
    if (text.startsWith("Running migrations")) {
      events.push({
        id: line.id,
        kind: "db",
        title: "Applying database migrations",
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }
    if (text.startsWith("Starting Postgres")) {
      events.push({
        id: line.id,
        kind: "db",
        title: "Starting Postgres",
        detail: "First-time download is ~100MB; subsequent builds are instant",
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }
    if (text.startsWith("Starting uvicorn")) {
      events.push({
        id: line.id,
        kind: "db",
        title: "Starting API server",
        detail: "FastAPI on :8000",
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }

    // Plan headings from agent output: "**PLAN:**"
    if (/^\*\*PLAN:?\*\*/i.test(text)) {
      events.push({
        id: line.id,
        kind: "agent_thought",
        title: "Agent planning approach",
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }

    // Vite preview ready
    if (text.toLowerCase().includes("vite") && text.toLowerCase().includes("ready")) {
      events.push({
        id: line.id,
        kind: "preview_ready",
        title: "Frontend preview ready",
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
      continue;
    }

    // Skip noise — uvicorn reload spam, docker pull progress, etc.
    if (
      text.startsWith("[uvicorn]") ||
      text.includes("Pulling fs layer") ||
      text.includes("Downloading ") ||
      text.includes("Download complete") ||
      text.includes("Pull complete") ||
      text.includes("Extracting ") ||
      text.startsWith(" ") ||
      text.length < 4
    ) {
      continue;
    }

    // Substantive agent prose — keep as a thought event
    if (text.length > 20 && !text.startsWith("[")) {
      events.push({
        id: line.id,
        kind: "agent_thought",
        title: text.length > 120 ? text.slice(0, 117) + "…" : text,
        timestamp: line.timestamp,
        ticketId: line.ticket_id,
      });
    }
  }

  // Coalesce consecutive identical events (e.g. 7 "Reading file" in a row → 1 with ×7)
  const coalesced: StructuredEvent[] = [];
  for (const e of events) {
    const last = coalesced[coalesced.length - 1];
    if (last && last.kind === e.kind && last.title === e.title) {
      const currentCount = last.detail?.match(/^×(\d+)$/)?.[1];
      const nextCount = currentCount ? parseInt(currentCount, 10) + 1 : 2;
      last.detail = `×${nextCount}`;
    } else {
      coalesced.push({ ...e });
    }
  }

  return coalesced;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function capitalizeToolTitle(tool: string): string {
  const map: Record<string, string> = {
    read: "Reading file",
    write: "Writing file",
    edit: "Editing file",
    bash: "Running command",
  };
  return map[tool] ?? capitalize(tool);
}

type Tab = "live" | "app" | "build" | "activity";

export default function BuildPage({ params }: { params: { id: string } }) {
  const runId = params.id;
  const [run, setRun] = useState<Run | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [previewReady, setPreviewReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("live");
  const [tabAutoSwitched, setTabAutoSwitched] = useState(false);

  useEffect(() => {
    const eventSource = new EventSource(`/api/runs/${runId}/stream`);

    eventSource.addEventListener("status", (e) => {
      const data = JSON.parse((e as MessageEvent).data);
      setRun(data.run);
      setTickets(data.tickets);
      if (data.run.status === "complete") {
        setTimeout(() => setPreviewReady(true), 1500);
      }
    });

    eventSource.addEventListener("log", (e) => {
      const line = JSON.parse((e as MessageEvent).data) as LogLine;
      setLogs((prev) => [...prev, line]);
    });

    eventSource.addEventListener("error", (e) => {
      const data = e instanceof MessageEvent ? JSON.parse(e.data) : null;
      if (data?.message) setError(data.message);
    });

    return () => eventSource.close();
  }, [runId]);

  // Auto-switch to App tab once preview is ready, but only the first time —
  // respect manual tab choice afterward.
  useEffect(() => {
    if (previewReady && !tabAutoSwitched) {
      setActiveTab("app");
      setTabAutoSwitched(true);
    }
  }, [previewReady, tabAutoSwitched]);

  // Note: scroll-following behavior is handled inside each tab component
  // (BuildTab and ActivityTab use the useSmartScroll hook). This avoids the
  // V1.5 trap where the page yanked the viewport to the bottom on every log
  // line, making it impossible to scroll up to read earlier events.

  const events = useMemo(() => parseLogToEvents(logs), [logs]);

  const backendReady = useMemo(() => {
    return (
      events.some((e) => e.kind === "db" && e.title.includes("API server")) ||
      tickets.some((t) => t.kind === "backend" && t.status === "complete")
    );
  }, [events, tickets]);

  return (
    <div className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="border-b-hairline px-8 py-4 flex items-center justify-between">
        <div className="flex items-center gap-6">
          <Link
            href="/"
            className="flex items-center gap-2 font-display text-lg font-medium hover:text-accent transition-colors"
          >
            <Home size={16} strokeWidth={2} />
            <span>vedaa</span>
          </Link>
          <div className="text-ink-faint">/</div>
          <div className="font-display text-lg">{run?.slug ?? "…"}</div>
          {run && <StatusPill status={run.status} />}
        </div>
        {run?.status === "complete" && run.slug && (
          <div className="flex items-center gap-2">
            <RedeployButton slug={run.slug} />
            <a
              href={`https://${run.slug}.vedaa.io`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-4 py-2 bg-ink text-paper rounded-md font-sans font-medium text-sm hover:opacity-90 transition-opacity"
            >
              <span>Open live site</span>
              <ExternalLink size={12} strokeWidth={2.25} />
            </a>
          </div>
        )}
      </header>

      {/* Body */}
      <div className="flex-1 grid grid-cols-[280px_1fr] gap-0 min-h-0">
        {/* Left: Tickets */}
        <aside className="border-r-hairline p-6 space-y-3 overflow-y-auto">
          <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-4">
            Tickets
          </p>
          {tickets.map((t) => (
            <TicketCard key={t.id} ticket={t} />
          ))}
          {tickets.length === 0 && (
            <p className="font-sans text-sm text-ink-mute italic">Loading tickets…</p>
          )}
        </aside>

        {/* Right: Tabbed view */}
        <main className="flex flex-col min-h-0">
          {/* Tab bar */}
          <div className="border-b-hairline bg-paper flex items-center px-2">
            <TabButton
              active={activeTab === "live"}
              onClick={() => setActiveTab("live")}
              label="Live"
              count={run?.status === "running" ? "brewing" : undefined}
            />
            <TabButton
              active={activeTab === "app"}
              onClick={() => setActiveTab("app")}
              label="App"
              count={previewReady ? "ready" : undefined}
            />
            <TabButton
              active={activeTab === "build"}
              onClick={() => setActiveTab("build")}
              label="Build"
              count={`${events.length} events`}
            />
            <TabButton
              active={activeTab === "activity"}
              onClick={() => setActiveTab("activity")}
              label="Activity"
              count={`${logs.length} lines`}
            />
          </div>

          {/* Tab content */}
          <div className="flex-1 min-h-0 overflow-hidden">
            {activeTab === "live" && (
              <BuildOrchestraView runId={runId} slug={run?.slug ?? ""} />
            )}
            {activeTab === "app" && (
              <AppTab
                run={run}
                previewReady={previewReady}
                backendReady={backendReady}
                tickets={tickets}
              />
            )}
            {activeTab === "build" && <BuildTab events={events} />}
            {activeTab === "activity" && <ActivityTab logs={logs} />}
          </div>
        </main>
      </div>

      {error && (
        <div className="border-t-hairline px-8 py-3 bg-[#FFEDED] text-[#A0524D] font-sans text-sm flex items-center gap-2">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

function RedeployButton({ slug }: { slug: string }) {
  const [state, setState] = useState<"idle" | "deploying">("idle");
  const onClick = async () => {
    if (state === "deploying") return;
    setState("deploying");
    try {
      const res = await fetch(`/api/projects/${slug}/deploy`, { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        alert(`Deploy failed: ${body.error ?? res.status}`);
      } else {
        const { runId } = await res.json();
        if (runId) window.location.href = `/build/${runId}`;
      }
    } finally {
      setState("idle");
    }
  };
  return (
    <button
      onClick={onClick}
      disabled={state === "deploying"}
      className="inline-flex items-center gap-2 px-4 py-2 border-hairline rounded-md font-sans font-medium text-sm hover:bg-paper-deep transition-colors disabled:opacity-50"
    >
      <span>{state === "deploying" ? "Deploying…" : "Redeploy"}</span>
    </button>
  );
}

function StatusPill({ status }: { status: Run["status"] }) {
  const colorClass =
    status === "running"
      ? "bg-accent-tint text-accent"
      : status === "complete"
        ? "bg-accent-tint text-accent"
        : status === "failed"
          ? "bg-[#FFEDED] text-[#A0524D]"
          : "bg-paper-deep text-ink-mute";
  return (
    <span
      className={`font-mono text-xs uppercase tracking-caps px-2 py-1 rounded-md ${colorClass}`}
    >
      {status}
    </span>
  );
}

function TabButton({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count?: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-5 py-3 font-sans text-sm font-medium transition-colors relative ${
        active ? "text-ink" : "text-ink-mute hover:text-ink"
      }`}
    >
      <span className="flex items-center gap-2">
        <span>{label}</span>
        {count && (
          <span className="font-mono text-xs text-ink-faint">{count}</span>
        )}
      </span>
      {active && <div className="absolute bottom-0 left-0 right-0 h-px bg-accent" />}
    </button>
  );
}

function TicketCard({ ticket }: { ticket: Ticket }) {
  const Icon =
    ticket.status === "complete"
      ? Check
      : ticket.status === "running"
        ? Loader2
        : ticket.status === "failed"
          ? AlertCircle
          : Circle;

  const colorClass =
    ticket.status === "complete"
      ? "text-accent"
      : ticket.status === "running"
        ? "text-accent animate-spin"
        : ticket.status === "failed"
          ? "text-[#A0524D]"
          : "text-ink-faint";

  return (
    <div
      className={`p-4 rounded-md border-hairline transition-all ${
        ticket.status === "running" ? "bg-accent-tint shadow-card" : "bg-paper-deep"
      }`}
    >
      <div className="flex items-start gap-3">
        <Icon size={16} className={`${colorClass} mt-0.5 flex-shrink-0`} strokeWidth={2.25} />
        <div className="flex-1 min-w-0">
          <p className="font-mono text-xs uppercase tracking-caps text-ink-mute">
            {ticket.kind}
          </p>
          <p className="font-display text-sm font-medium text-ink mt-1">{ticket.title}</p>
          {(ticket.tokens_in > 0 || ticket.tokens_out > 0) && (
            <p className="font-mono text-xs text-ink-faint mt-2">
              {ticket.tokens_in.toLocaleString()} in · {ticket.tokens_out.toLocaleString()} out
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

type AppState =
  | "pre-build"
  | "scaffolding"
  | "backend-building"
  | "frontend-building"
  | "ready"
  | "error";

function AppTab({
  run,
  previewReady,
  backendReady,
  tickets,
}: {
  run: Run | null;
  previewReady: boolean;
  backendReady: boolean;
  tickets: Ticket[];
}) {
  const state: AppState = useMemo(() => {
    if (!run) return "pre-build";
    if (run.status === "failed") return "error";
    if (previewReady) return "ready";
    if (backendReady) return "frontend-building";
    const scaffoldDone = tickets.find((t) => t.kind === "scaffold")?.status === "complete";
    if (scaffoldDone) return "backend-building";
    return "scaffolding";
  }, [run, previewReady, backendReady, tickets]);

  if (state === "ready") {
    const liveUrl = run?.slug ? `https://${run.slug}.vedaa.io` : null;
    return (
      <div className="h-full flex flex-col bg-white">
        <div className="px-6 py-3 border-b-hairline flex items-center justify-between bg-paper">
          <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">
            {liveUrl ? `Preview · ${run!.slug}.vedaa.io` : "Preview"}
          </p>
          <div className="flex items-center gap-2 text-accent">
            <Check size={14} strokeWidth={2.5} />
            <span className="font-sans text-xs font-medium">Ready</span>
          </div>
        </div>
        <div className="flex-1 bg-white">
          {liveUrl ? (
            <iframe src={liveUrl} className="w-full h-full border-0" title="Preview" />
          ) : (
            <div className="h-full flex items-center justify-center text-ink-mute font-sans text-sm">
              No live URL yet — click Deploy to publish.
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex items-center justify-center bg-paper-deep">
      <div className="max-w-md text-center px-8">
        {state === "pre-build" && <PreBuildLoader />}
        {state === "scaffolding" && (
          <BuildingLoader
            phase="Setting up your project"
            sub="Creating folder structure, installing dependencies"
            icon="scaffold"
          />
        )}
        {state === "backend-building" && (
          <BuildingLoader
            phase="Building the backend"
            sub="Generating models, routes, and database migrations"
            icon="backend"
          />
        )}
        {state === "frontend-building" && (
          <BuildingLoader
            phase="Building the interface"
            sub="The API is live — wiring up the user interface now"
            icon="frontend"
            showApiHint
          />
        )}
        {state === "error" && (
          <div className="space-y-4">
            <div className="w-12 h-12 rounded-full bg-[#FFEDED] flex items-center justify-center mx-auto">
              <AlertCircle size={24} className="text-[#A0524D]" strokeWidth={2} />
            </div>
            <p className="font-display text-lg text-ink">Build didn't complete</p>
            <p className="font-sans text-sm text-ink-mute">
              See the Activity tab for details on what went wrong.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function PreBuildLoader() {
  return (
    <div className="space-y-4">
      <div className="w-12 h-12 rounded-full bg-paper flex items-center justify-center mx-auto border-hairline">
        <Sparkles size={20} className="text-ink-faint" strokeWidth={1.75} />
      </div>
      <p className="font-display text-lg text-ink">Preparing the build</p>
      <p className="font-sans text-sm text-ink-mute">Your app will appear here in a few minutes.</p>
    </div>
  );
}

function BuildingLoader({
  phase,
  sub,
  icon,
  showApiHint = false,
}: {
  phase: string;
  sub: string;
  icon: "scaffold" | "backend" | "frontend";
  showApiHint?: boolean;
}) {
  const Icon = icon === "scaffold" ? Wrench : icon === "backend" ? Database : PlayCircle;
  return (
    <div className="space-y-5">
      <div className="relative w-16 h-16 mx-auto">
        <div className="absolute inset-0 rounded-full bg-accent-tint animate-pulse" />
        <div className="absolute inset-0 flex items-center justify-center">
          <Icon size={24} className="text-accent" strokeWidth={2} />
        </div>
      </div>
      <div className="space-y-2">
        <p className="font-display text-lg text-ink">{phase}</p>
        <p className="font-sans text-sm text-ink-mute">{sub}</p>
      </div>
      {showApiHint && (
        <div className="mt-6 p-4 rounded-md bg-paper border-hairline text-left">
          <p className="font-mono text-xs uppercase tracking-caps text-ink-mute mb-2">
            API is live
          </p>
          <p className="font-sans text-xs text-ink-mute mb-3">
            While the UI builds, the backend is ready to query:
          </p>
          <code className="font-mono text-xs text-ink block break-all">
            curl http://localhost:8000/openapi.json
          </code>
        </div>
      )}
    </div>
  );
}

// Custom hook: auto-scrolls a container to the bottom when its dependency
// changes — but only if the user was already scrolled to (or near) the bottom.
// If the user has scrolled up to read earlier content, auto-scroll pauses
// and a "Jump to latest" button appears.
function useSmartScroll(dep: number) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isPaused, setIsPaused] = useState(false);

  const checkAtBottom = () => {
    const el = containerRef.current;
    if (!el) return true;
    // Treat "within 60px of bottom" as at-bottom — gives a small buffer for
    // imprecise scroll positions.
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    return distance < 60;
  };

  // Track scroll: when user scrolls up away from bottom, set paused.
  // When they scroll back to bottom, unpause.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let frame = 0;
    const onScroll = () => {
      // Throttle via rAF
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const atBottom = checkAtBottom();
        setIsPaused((prev) => {
          if (atBottom && prev) return false;
          if (!atBottom && !prev) return true;
          return prev;
        });
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // When dep changes (new log/event), only auto-scroll if not paused
  useEffect(() => {
    if (isPaused) return;
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [dep, isPaused]);

  const jumpToLatest = () => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setIsPaused(false);
  };

  return { containerRef, isPaused, jumpToLatest };
}

function JumpToLatestButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="absolute bottom-6 left-1/2 -translate-x-1/2 inline-flex items-center gap-2 px-4 py-2 bg-ink text-paper rounded-full font-sans text-xs font-medium shadow-lift hover:opacity-90 transition-opacity z-10"
    >
      <span>Jump to latest</span>
      <span aria-hidden="true">↓</span>
    </button>
  );
}

function BuildTab({ events }: { events: StructuredEvent[] }) {
  const { containerRef, isPaused, jumpToLatest } = useSmartScroll(events.length);
  return (
    <div className="relative h-full">
      <div ref={containerRef} className="h-full overflow-y-auto bg-paper-deep">
        <div className="max-w-3xl mx-auto px-6 py-6 space-y-2">
          {events.length === 0 && (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <Loader2 size={20} className="animate-spin text-ink-faint mb-3" />
              <p className="font-sans text-sm text-ink-mute">
                Waiting for the agents to start working…
              </p>
            </div>
          )}
          {events.map((e) => (
            <EventCard key={e.id} event={e} />
          ))}
        </div>
      </div>
      {isPaused && events.length > 0 && <JumpToLatestButton onClick={jumpToLatest} />}
    </div>
  );
}

function EventCard({ event }: { event: StructuredEvent }) {
  const config = eventConfig(event.kind);
  return (
    <div className="flex items-start gap-3 px-4 py-3 rounded-md bg-paper border-hairline">
      <div className={`mt-0.5 flex-shrink-0 ${config.color}`}>
        <config.Icon size={14} strokeWidth={2.25} />
      </div>
      <div className="flex-1 min-w-0">
        <p className="font-sans text-sm text-ink">{event.title}</p>
        {event.detail && (
          <p className="font-mono text-xs text-ink-faint mt-0.5">{event.detail}</p>
        )}
      </div>
    </div>
  );
}

function eventConfig(kind: EventKind): {
  Icon: typeof Check;
  color: string;
} {
  switch (kind) {
    case "read":
      return { Icon: FileText, color: "text-ink-mute" };
    case "write":
      return { Icon: FilePlus, color: "text-accent" };
    case "edit":
      return { Icon: FilePen, color: "text-accent" };
    case "bash":
      return { Icon: Terminal, color: "text-ink-mute" };
    case "search":
      return { Icon: Search, color: "text-ink-mute" };
    case "agent_start":
      return { Icon: PlayCircle, color: "text-accent" };
    case "agent_thought":
      return { Icon: Sparkles, color: "text-ink-faint" };
    case "scaffold":
      return { Icon: Wrench, color: "text-ink-mute" };
    case "db":
      return { Icon: Database, color: "text-accent" };
    case "test":
      return { Icon: Check, color: "text-accent" };
    case "preview_ready":
      return { Icon: PlayCircle, color: "text-accent" };
    default:
      return { Icon: Circle, color: "text-ink-faint" };
  }
}

function ActivityTab({ logs }: { logs: LogLine[] }) {
  const { containerRef, isPaused, jumpToLatest } = useSmartScroll(logs.length);
  return (
    <div className="relative h-full">
      <div ref={containerRef} className="h-full overflow-y-auto bg-paper-deep">
        {logs.map((line) => (
          <div key={line.id} className={`log-line log-${line.kind}`}>
            {line.content}
          </div>
        ))}
        {logs.length === 0 && (
          <div className="flex items-center justify-center h-full">
            <Loader2 size={20} className="animate-spin text-ink-faint" />
          </div>
        )}
      </div>
      {isPaused && logs.length > 0 && <JumpToLatestButton onClick={jumpToLatest} />}
    </div>
  );
}
