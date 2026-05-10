"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Loader2,
  Check,
  AlertCircle,
  Clock,
  ExternalLink,
  Sparkles,
  Play,
  Square,
  FolderTree,
  ListChecks,
} from "lucide-react";
import { FileTree } from "@/components/files/FileTree";
import { FileViewer } from "@/components/files/FileViewer";
import { Send, MessageSquare, User, Bot } from "lucide-react";
import { PlannerTab } from "@/components/planning/PlannerTab";

type Tab = "chat" | "builds" | "files";

interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  intent: "explain" | "fix" | "add" | "debug" | null;
  content: string;
  run_id: string | null;
  status: "pending" | "complete" | "failed";
  created_at: number;
}

interface Project {
  id: string;
  slug: string;
  display_name: string;
  initial_prompt: string;
  repo_path: string;
  created_at: number;
  last_active_at: number;
  status: "active" | "archived";
}

interface Run {
  id: string;
  slug: string;
  prompt: string;
  status: "planning" | "approved" | "running" | "complete" | "failed";
  created_at: number;
  updated_at: number;
}

type SessionState = "cold" | "starting" | "live" | "stopping" | "error";

interface ActiveSession {
  slug: string;
  repoPath: string;
  state: SessionState;
  startedAt: number;
  errorMessage?: string;
  recentLogs: Array<{ source: string; line: string; ts: number }>;
}

export default function ProjectPage({ params }: { params: { slug: string } }) {
  const [project, setProject] = useState<Project | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null);
  const [actionPending, setActionPending] = useState<"start" | "stop" | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("chat");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);

  const pollRef = useRef<number | null>(null);

  // Load project + runs once
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/projects/${params.slug}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error ?? "Failed to load project");
        return data;
      })
      .then((data) => {
        if (cancelled) return;
        setProject(data.project);
        setRuns(data.runs ?? []);
      })
      .catch((e: any) => {
        if (!cancelled) setError(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [params.slug]);

  // Poll runtime status
  const pollStatus = useCallback(async () => {
    try {
      const r = await fetch("/api/projects/runtime/status");
      const data = await r.json();
      setActiveSession(data.session ?? null);
    } catch {
      // ignore — next tick will retry
    }
  }, []);

  useEffect(() => {
    pollStatus();
    pollRef.current = window.setInterval(pollStatus, 2000);
    return () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
    };
  }, [pollStatus]);

  // Helpers
  const isMine = activeSession?.slug === params.slug;
  const someoneElseLive = activeSession && activeSession.slug !== params.slug;
  const myState: SessionState = isMine ? activeSession!.state : "cold";

  async function handleStart() {
    if (!project) return;
    setActionPending("start");
    try {
      await fetch(`/api/projects/${project.slug}/runtime/start`, { method: "POST" });
      // Status will catch up via polling
    } finally {
      setTimeout(() => setActionPending(null), 1500);
    }
  }

  async function handleStop() {
    if (!project) return;
    setActionPending("stop");
    try {
      await fetch(`/api/projects/${project.slug}/runtime/stop`, { method: "POST" });
    } finally {
      setTimeout(() => setActionPending(null), 1500);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 size={24} className="animate-spin text-accent" strokeWidth={1.5} />
      </div>
    );
  }

  if (error || !project) {
    return (
      <div className="min-h-screen flex flex-col">
        <header className="border-b-hairline px-12 py-5 flex items-center justify-between">
          <Link
            href="/"
            className="flex items-center gap-2 font-display text-xl font-medium tracking-tight hover:text-accent transition-colors"
          >
            <ArrowLeft size={16} strokeWidth={2} />
            <span>vedaa</span>
          </Link>
        </header>
        <main className="flex-1 flex items-center justify-center px-6">
          <div className="text-center space-y-4 max-w-md">
            <div className="w-12 h-12 rounded-full bg-[#FFEDED] flex items-center justify-center mx-auto">
              <AlertCircle size={24} className="text-[#A0524D]" strokeWidth={2} />
            </div>
            <p className="font-display text-2xl text-ink">Project not found</p>
            <p className="font-sans text-base text-ink-mute">
              {error ?? `No project with slug "${params.slug}"`}
            </p>
            <Link
              href="/"
              className="inline-flex items-center gap-2 px-4 py-2 bg-ink text-paper rounded-md font-sans font-medium text-sm hover:opacity-90 transition-opacity mt-4"
            >
              <ArrowLeft size={14} strokeWidth={2.25} />
              <span>Back to projects</span>
            </Link>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="border-b-hairline px-12 py-5 flex items-center justify-between">
        <div className="flex items-center gap-6">
          <Link
            href="/"
            className="flex items-center gap-2 font-display text-xl font-medium tracking-tight hover:text-accent transition-colors"
          >
            <ArrowLeft size={16} strokeWidth={2} />
            <span>vedaa</span>
          </Link>
          <div className="text-ink-faint">/</div>
          <div className="font-display text-xl font-medium">{project.display_name}</div>
        </div>
        <RuntimeControls
          myState={myState}
          someoneElseLive={!!someoneElseLive}
          otherSlug={someoneElseLive ? activeSession!.slug : undefined}
          actionPending={actionPending}
          onStart={handleStart}
          onStop={handleStop}
        />
      </header>

      {/* Tab strip */}
      <div className="border-b-hairline bg-paper px-12 flex items-center gap-1">
        <ProjectTabButton
          active={activeTab === "chat"}
          onClick={() => setActiveTab("chat")}
          icon={<MessageSquare size={14} strokeWidth={2} />}
          label="Chat"
        />
        <ProjectTabButton
          active={activeTab === "builds"}
          onClick={() => setActiveTab("builds")}
          icon={<ListChecks size={14} strokeWidth={2} />}
          label="Builds"
          count={runs.length}
        />
        <ProjectTabButton
          active={activeTab === "files"}
          onClick={() => setActiveTab("files")}
          icon={<FolderTree size={14} strokeWidth={2} />}
          label="Files"
        />
      </div>

      {activeTab === "chat" && project && (
        <main className="flex-1 px-12 py-10">
          <div className="max-w-3xl mx-auto">
            <PlannerTab slug={project.slug} />
          </div>
        </main>
      )}

      {/* Body */}
      {activeTab === "builds" && (
        <main className="flex-1 px-12 py-10">
          <div className="max-w-3xl mx-auto space-y-10">
            {/* Live preview when this project is live */}
            {myState === "live" && (
              <section className="space-y-3">
                <div className="flex items-center gap-2 font-mono text-xs uppercase tracking-caps text-accent">
                  <span className="w-2 h-2 rounded-full bg-accent animate-pulse" />
                  <span>Live preview · localhost:5173</span>
                </div>
                <div className="rounded-lg border-hairline overflow-hidden bg-white" style={{ height: "60vh" }}>
                  <iframe
                    src="http://localhost:5173"
                    className="w-full h-full border-0"
                    title="Project preview"
                  />
                </div>
              </section>
            )}

            {/* Starting state */}
            {myState === "starting" && (
              <SessionStartingPanel session={activeSession!} />
            )}

            {/* Error state */}
            {myState === "error" && (
              <SessionErrorPanel session={activeSession!} onStop={handleStop} />
            )}

            {/* Cold state — only show "App not running" once a build has
                actually run. Pre-first-build, the empty state below is
                self-explanatory and the panel is just noise. */}
            {myState === "cold" && runs.length > 0 && (
              <ColdStatePanel
                someoneElseLive={!!someoneElseLive}
                otherSlug={someoneElseLive ? activeSession!.slug : undefined}
              />
            )}

            {/* Project info */}
            <section className="space-y-3">
              <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">
                Initial prompt
              </p>
              <p className="font-sans text-base text-ink-soft leading-relaxed">
                {project.initial_prompt}
              </p>
              <div className="flex items-center gap-4 font-mono text-xs text-ink-faint pt-2">
                <span>{project.slug}</span>
                <span>·</span>
                <span>created {formatDate(project.created_at)}</span>
                <span>·</span>
                <span>{runs.length} build{runs.length === 1 ? "" : "s"}</span>
              </div>
            </section>

            {/* Builds list */}
            <section className="space-y-4">
              <div className="flex items-baseline justify-between">
                <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">
                  Builds
                </p>
                <Link
                  href="/"
                  className="font-sans text-xs text-ink-mute hover:text-ink transition-colors inline-flex items-center gap-1.5"
                >
                  <Sparkles size={12} strokeWidth={2.25} />
                  <span>New build</span>
                </Link>
              </div>

              {runs.length === 0 ? (
                <div className="p-8 bg-paper-deep rounded-md border-hairline text-center">
                  <p className="font-sans text-sm text-ink-mute">
                    No builds yet for this project.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {runs.map((run, idx) => (
                    <BuildCard key={run.id} run={run} index={runs.length - idx} />
                  ))}
                </div>
              )}
            </section>

            {/* Project pointer — show slug-derived identity, not the
                internal absolute filesystem path (leaks the host layout). */}
            <section className="pt-6 border-t-hairline">
              <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-2">
                Project
              </p>
              <code className="font-mono text-xs text-ink-mute break-all">
                vedaa://{project.slug}
              </code>
            </section>
          </div>
        </main>
      )}

      {activeTab === "files" && (
        <main className="flex-1 grid grid-cols-[320px_1fr] min-h-0 border-t-hairline">
          <div className="border-r-hairline overflow-hidden">
            <FileTree
              slug={params.slug}
              selectedPath={selectedFile}
              onSelectFile={setSelectedFile}
            />
          </div>
          <div className="overflow-hidden">
            <FileViewer slug={params.slug} path={selectedFile} />
          </div>
        </main>
      )}

      <ProjectEnvFooter />
    </div>
  );
}

function ProjectEnvFooter() {
  const [isLocal, setIsLocal] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const h = window.location.hostname;
    setIsLocal(h === "localhost" || h === "127.0.0.1" || h.endsWith(".local"));
  }, []);
  if (!isLocal) return null;
  return (
    <footer className="border-t-hairline px-12 py-4 flex items-center justify-between font-sans text-xs text-ink-mute">
      <div>vedaa local · running on your Mac</div>
      <div className="font-mono">localhost:3000</div>
    </footer>
  );
}

function ProjectTabButton({
  active,
  onClick,
  icon,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  count?: number;
}) {
  return (
    <button
      onClick={onClick}
      className={`relative px-4 py-3 inline-flex items-center gap-2 font-sans text-sm font-medium transition-colors ${
        active ? "text-ink" : "text-ink-mute hover:text-ink"
      }`}
    >
      {icon}
      <span>{label}</span>
      {count !== undefined && (
        <span className="font-mono text-xs text-ink-faint">{count}</span>
      )}
      {active && <div className="absolute bottom-0 left-0 right-0 h-px bg-accent" />}
    </button>
  );
}

function RuntimeControls({
  myState,
  someoneElseLive,
  otherSlug,
  actionPending,
  onStart,
  onStop,
}: {
  myState: SessionState;
  someoneElseLive: boolean;
  otherSlug?: string;
  actionPending: "start" | "stop" | null;
  onStart: () => void;
  onStop: () => void;
}) {
  if (myState === "live") {
    return (
      <div className="flex items-center gap-2">
        <a
          href="http://localhost:5173"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 px-4 py-2 bg-ink text-paper rounded-md font-sans font-medium text-sm hover:opacity-90 transition-opacity"
        >
          <span>Open app</span>
          <ExternalLink size={12} strokeWidth={2.25} />
        </a>
        <button
          onClick={onStop}
          disabled={actionPending !== null}
          className="inline-flex items-center gap-2 px-4 py-2 bg-paper-deep text-ink rounded-md font-sans font-medium text-sm hover:bg-paper-deeper transition-colors border-hairline disabled:opacity-50"
        >
          {actionPending === "stop" ? (
            <Loader2 size={12} className="animate-spin" strokeWidth={2.25} />
          ) : (
            <Square size={12} strokeWidth={2.25} />
          )}
          <span>Stop</span>
        </button>
      </div>
    );
  }
  if (myState === "starting" || myState === "stopping") {
    return (
      <div className="inline-flex items-center gap-2 px-4 py-2 bg-accent-tint text-accent rounded-md font-sans font-medium text-sm">
        <Loader2 size={12} className="animate-spin" strokeWidth={2.25} />
        <span>{myState === "starting" ? "Starting…" : "Stopping…"}</span>
      </div>
    );
  }
  if (myState === "error") {
    return (
      <button
        onClick={onStop}
        className="inline-flex items-center gap-2 px-4 py-2 bg-[#FFEDED] text-[#A0524D] rounded-md font-sans font-medium text-sm hover:bg-[#FFE5E5] transition-colors"
      >
        <Square size={12} strokeWidth={2.25} />
        <span>Stop and clean up</span>
      </button>
    );
  }
  // cold
  return (
    <button
      onClick={onStart}
      disabled={actionPending !== null}
      title={someoneElseLive ? `Will stop "${otherSlug}" first` : undefined}
      className="inline-flex items-center gap-2 px-4 py-2 bg-accent text-paper rounded-md font-sans font-medium text-sm hover:bg-accent-soft transition-colors shadow-card disabled:opacity-50"
    >
      {actionPending === "start" ? (
        <Loader2 size={12} className="animate-spin" strokeWidth={2.25} />
      ) : (
        <Play size={12} strokeWidth={2.25} />
      )}
      <span>{someoneElseLive ? "Reopen (stops other)" : "Reopen project"}</span>
    </button>
  );
}

function ColdStatePanel({
  someoneElseLive,
  otherSlug,
}: {
  someoneElseLive: boolean;
  otherSlug?: string;
}) {
  return (
    <section className="p-6 bg-paper-deep rounded-lg border-hairline">
      <div className="flex items-start gap-4">
        <div className="w-10 h-10 rounded-md bg-accent-tint flex items-center justify-center flex-shrink-0">
          <Play size={18} className="text-accent" strokeWidth={1.75} />
        </div>
        <div className="flex-1 space-y-2">
          <p className="font-display text-lg text-ink font-medium">App not running</p>
          <p className="font-sans text-sm text-ink-soft leading-relaxed">
            This project's preview server isn't currently active. Click <span className="font-medium">Reopen project</span> to
            start Postgres, the FastAPI backend, and the Vite frontend so you can use the app again.
          </p>
          {someoneElseLive && (
            <p className="font-sans text-sm text-ink-mute italic">
              Note: <span className="font-mono text-xs">{otherSlug}</span> is currently running. Reopening this project will stop it first.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

function SessionStartingPanel({ session }: { session: ActiveSession }) {
  const recent = session.recentLogs.slice(-15);
  return (
    <section className="space-y-4">
      <div className="p-6 bg-accent-tint rounded-lg border-hairline">
        <div className="flex items-start gap-4">
          <Loader2 size={20} className="text-accent animate-spin flex-shrink-0 mt-0.5" strokeWidth={2} />
          <div className="flex-1 space-y-2">
            <p className="font-display text-lg text-accent font-medium">Starting your project…</p>
            <p className="font-sans text-sm text-ink-soft">
              Spinning up Postgres, FastAPI backend, and Vite frontend. This typically takes 10-30 seconds.
            </p>
          </div>
        </div>
      </div>
      {recent.length > 0 && (
        <div className="bg-paper-deeper rounded-md border-hairline p-4 max-h-48 overflow-y-auto">
          <p className="font-mono text-xs uppercase tracking-caps text-ink-mute mb-2">Activity</p>
          <div className="space-y-1">
            {recent.map((line, i) => (
              <div key={i} className="font-mono text-xs text-ink-soft">
                <span className="text-ink-faint">[{line.source}]</span> {line.line}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function SessionErrorPanel({
  session,
  onStop,
}: {
  session: ActiveSession;
  onStop: () => void;
}) {
  const recent = session.recentLogs.slice(-20);
  return (
    <section className="space-y-4">
      <div className="p-6 bg-[#FFEDED] rounded-lg border-hairline">
        <div className="flex items-start gap-4">
          <AlertCircle size={20} className="text-[#A0524D] flex-shrink-0 mt-0.5" strokeWidth={2} />
          <div className="flex-1 space-y-2">
            <p className="font-display text-lg text-[#A0524D] font-medium">
              Couldn't start the project
            </p>
            <p className="font-sans text-sm text-ink-soft">
              {session.errorMessage ?? "Something went wrong while bringing up the dev environment."}
            </p>
            <button
              onClick={onStop}
              className="mt-2 inline-flex items-center gap-2 px-3 py-1.5 bg-paper text-ink rounded-md font-sans font-medium text-sm hover:bg-paper-deep transition-colors border-hairline"
            >
              <span>Clean up</span>
            </button>
          </div>
        </div>
      </div>
      {recent.length > 0 && (
        <div className="bg-paper-deeper rounded-md border-hairline p-4 max-h-64 overflow-y-auto">
          <p className="font-mono text-xs uppercase tracking-caps text-ink-mute mb-2">Activity</p>
          <div className="space-y-1">
            {recent.map((line, i) => (
              <div key={i} className="font-mono text-xs text-ink-soft">
                <span className="text-ink-faint">[{line.source}]</span> {line.line}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function BuildCard({ run, index }: { run: Run; index: number }) {
  const Icon =
    run.status === "complete"
      ? Check
      : run.status === "running" || run.status === "approved" || run.status === "planning"
        ? Loader2
        : run.status === "failed"
          ? AlertCircle
          : Clock;
  const colorClass =
    run.status === "complete"
      ? "text-accent"
      : run.status === "running" || run.status === "approved" || run.status === "planning"
        ? "text-accent animate-spin"
        : run.status === "failed"
          ? "text-[#A0524D]"
          : "text-ink-faint";

  return (
    <Link
      href={`/build/${run.id}`}
      className="block p-5 bg-paper-deep hover:bg-paper-deeper rounded-md border-hairline transition-colors"
    >
      <div className="flex items-start gap-4">
        <div className="flex flex-col items-center gap-1 min-w-[2.5rem]">
          <span className="font-mono text-xs uppercase tracking-caps text-ink-faint">
            #{String(index).padStart(2, "0")}
          </span>
          <Icon size={16} className={colorClass} strokeWidth={2.25} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline justify-between gap-3">
            <p className="font-display text-base text-ink font-medium">
              {run.prompt.length > 80 ? run.prompt.slice(0, 77) + "…" : run.prompt}
            </p>
            <span className="font-mono text-xs uppercase tracking-caps text-ink-mute flex-shrink-0">
              {run.status}
            </span>
          </div>
          <div className="flex items-center gap-3 mt-1.5 font-mono text-xs text-ink-faint">
            <span>{formatRelative(run.created_at)}</span>
            <span>·</span>
            <span className="truncate">{run.id}</span>
          </div>
        </div>
      </div>
    </Link>
  );
}

function formatRelative(ms: number): string {
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  return new Date(ms).toLocaleDateString();
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

// ─── Chat tab ─────────────────────────────────────────────────────────────
// Conversational interface with the project. Each message goes through the
// router agent (intent classification) on the server, then dispatches to:
//   explain → grounded answer in chat (live)
//   add     → kicks off a build, links to /build/<runId>
//   fix     → single-file edit (Slice B-3)
//   debug   → log summary (Slice B-4)

function ChatTab({ slug }: { slug: string }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Tokens streamed back from the explain agent before the final DB row lands.
  const [streamingDraft, setStreamingDraft] = useState<string>("");
  const scrollRef = useRef<HTMLDivElement>(null);

  // Initial history load.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/projects/${slug}/chat`)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setMessages(d.messages ?? []);
      })
      .catch(() => {
        /* silent — empty thread on first visit is fine */
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  // Auto-scroll to bottom whenever messages grow.
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, sending]);

  async function send() {
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    setStreamingDraft("");

    // Optimistic user message.
    const optimistic: ChatMessage = {
      id: `pending-${Date.now()}`,
      role: "user",
      intent: null,
      content,
      run_id: null,
      status: "pending",
      created_at: Date.now(),
    };
    setMessages((m) => [...m, optimistic]);
    setDraft("");

    try {
      // Always go through the streaming endpoint first. It tells us the
      // intent up front; if it's not 'explain' it emits a `redirect` event
      // and we fall back to the JSON POST endpoint to handle add/fix/debug.
      const resp = await fetch(`/api/projects/${slug}/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (!resp.ok || !resp.body) throw new Error(`stream failed: HTTP ${resp.status}`);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let needsJsonFallback = false;
      let assembled = "";

      readLoop: while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Parse SSE events: split on blank-line boundary.
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const block of events) {
          if (!block.trim()) continue;
          const eventLine = block.split("\n").find((l) => l.startsWith("event: "));
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (!eventLine || !dataLine) continue;
          const event = eventLine.slice(7).trim();
          let data: any = {};
          try { data = JSON.parse(dataLine.slice(6)); } catch {}
          if (event === "delta") {
            assembled += data.text ?? "";
            setStreamingDraft(assembled);
          } else if (event === "redirect") {
            needsJsonFallback = true;
            try { reader.cancel(); } catch {}
            break readLoop;
          } else if (event === "error") {
            throw new Error(data.message ?? "stream error");
          } else if (event === "done") {
            break readLoop;
          }
        }
      }

      if (needsJsonFallback) {
        // Re-POST against the JSON endpoint for add/fix/debug. The
        // streaming endpoint already persisted the user message, so the
        // JSON endpoint will create a duplicate; we accept that for now —
        // they collapse on history reload.
        const r2 = await fetch(`/api/projects/${slug}/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content }),
        });
        const data2 = await r2.json();
        if (!r2.ok) throw new Error(data2.error ?? "Send failed");
      }

      // Authoritative re-fetch of full history.
      const h = await fetch(`/api/projects/${slug}/chat`).then((r) => r.json());
      setMessages(h.messages ?? []);
      setStreamingDraft("");
    } catch (e: any) {
      setError(e.message);
      setMessages((m) => m.filter((msg) => msg.id !== optimistic.id));
      setDraft(content);
      setStreamingDraft("");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-col" style={{ height: "calc(100vh - 280px)" }}>
      {/* Messages */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto space-y-6 pr-2">
        {messages.length === 0 && !sending && (
          <div className="text-center py-16 space-y-3">
            <MessageSquare size={28} className="mx-auto text-ink-faint" strokeWidth={1.5} />
            <p className="font-display text-xl text-ink">Talk to your project.</p>
            <p className="font-sans text-sm text-ink-mute max-w-md mx-auto">
              Ask "what does this do?" to explain. Say "add a CSV export button" to build new things.
              Each message routes to the right kind of work.
            </p>
          </div>
        )}
        {messages.map((m) => (
          <ChatMessageRow key={m.id} message={m} />
        ))}
        {streamingDraft && (
          <ChatMessageRow
            message={{
              id: "streaming",
              role: "assistant",
              intent: "explain",
              content: streamingDraft,
              run_id: null,
              status: "pending",
              created_at: Date.now(),
            }}
          />
        )}
        {sending && !streamingDraft && (
          <div className="flex items-center gap-2 text-ink-mute font-sans text-sm">
            <Loader2 size={14} className="animate-spin" />
            <span>Thinking…</span>
          </div>
        )}
      </div>

      {/* Input */}
      <div className="pt-4 mt-4 border-t-hairline">
        {error && (
          <div className="mb-3 p-2 bg-paper-deep rounded-md border-l-4 border-l-[#A0524D] font-sans text-sm text-ink">
            {error}
          </div>
        )}
        <div className="flex gap-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Ask a question, request a change, or describe a feature to add…"
            rows={2}
            className="flex-1 p-3 bg-paper-deep rounded-md border-hairline font-sans text-sm text-ink placeholder:text-ink-faint resize-none focus:outline-none focus:ring-2 focus:ring-accent/30"
            disabled={sending}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button
            onClick={send}
            disabled={!draft.trim() || sending}
            className="px-4 self-stretch bg-ink text-paper rounded-md font-sans text-sm disabled:opacity-40 hover:opacity-90 flex items-center gap-2"
          >
            {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            <span>Send</span>
          </button>
        </div>
        <p className="font-sans text-xs text-ink-faint mt-2">⌘+Enter to send</p>
      </div>
    </div>
  );
}

function ChatMessageRow({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  const Icon = isUser ? User : Bot;
  return (
    <div className="flex gap-3">
      <div
        className={`w-8 h-8 rounded-md flex-shrink-0 flex items-center justify-center ${isUser ? "bg-paper-deep text-ink" : "bg-accent-tint text-accent"}`}
      >
        <Icon size={14} strokeWidth={2} />
      </div>
      <div className="flex-1 min-w-0 space-y-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs uppercase tracking-caps text-ink-mute">
            {isUser ? "you" : "vedaa"}
          </span>
          {message.intent && (
            <span className="font-mono text-xs uppercase tracking-caps text-accent bg-accent-tint px-1.5 py-0.5 rounded">
              {message.intent}
            </span>
          )}
          {message.status === "failed" && (
            <span className="font-mono text-xs uppercase tracking-caps text-[#A0524D]">failed</span>
          )}
        </div>
        <div className="font-sans text-sm text-ink leading-relaxed whitespace-pre-wrap">
          {message.content}
        </div>
        {message.run_id && (
          <Link
            href={`/build/${message.run_id}`}
            className="inline-flex items-center gap-1.5 font-mono text-xs uppercase tracking-caps text-accent hover:underline"
          >
            <Sparkles size={12} strokeWidth={2.25} />
            <span>view build · {message.run_id.slice(0, 8)}</span>
          </Link>
        )}
      </div>
    </div>
  );
}
