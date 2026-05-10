"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowRight, Loader2, Sparkles, FolderOpen, Check, AlertCircle, Clock } from "lucide-react";
import type { Plan } from "@/lib/pm-agent";

const SUGGESTIONS = [
  "a patient intake form with name, DOB, allergies, and insurance ID, that exports to PDF",
  "a vital signs tracker that records BP, heart rate, and SpO2 over time per patient",
  "an inventory dashboard for clinic supplies with low-stock alerts",
];

interface ProjectWithStats {
  id: string;
  slug: string;
  display_name: string;
  initial_prompt: string;
  repo_path: string;
  created_at: number;
  last_active_at: number;
  status: "active" | "archived";
  build_count: number;
  last_run_status: string | null;
  last_run_id: string | null;
}

export default function Home() {
  const [prompt, setPrompt] = useState("");
  const [step, setStep] = useState<"prompt" | "planning" | "review" | "building">("prompt");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectWithStats[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const router = useRouter();

  // Load existing projects on mount.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/projects")
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled && Array.isArray(data?.projects)) {
          setProjects(data.projects);
        }
      })
      .catch(() => {
        // Silent: project list is non-critical, prompt flow still works.
      })
      .finally(() => {
        if (!cancelled) setProjectsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // New planner-driven init flow: create a project stub, then redirect into
  // the project's chat tab with the prompt as a `seed` param. PlannerTab
  // auto-sends the seed and the Planning Agent takes over from there —
  // asks clarifying questions, drafts a plan, ships only after user approves.
  async function startWithPlanner() {
    if (!prompt.trim()) return;
    setStep("planning");
    setError(null);
    try {
      const r = await fetch("/api/planner/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error ?? "Could not start planner");
      router.push(`/projects/${data.slug}?seed=${encodeURIComponent(prompt)}`);
    } catch (e: any) {
      setError(e.message);
      setStep("prompt");
    }
  }

  // Kept for backwards compatibility with legacy callers; routes through
  // the new planner flow.
  const generatePlan = startWithPlanner;
  const approveAndBuild = startWithPlanner;

  return (
    <div className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="border-b-hairline px-12 py-5 flex items-center justify-between">
        <div className="font-display text-xl font-medium tracking-tight">vedaa</div>
        <EnvBadge />
      </header>

      {/* Main */}
      <main className="flex-1 flex items-start justify-center px-6 py-16">
        <div className="w-full max-w-2xl">
          {step === "prompt" && (
            <div className="space-y-12">
              {/* Existing projects, shown only when there are any */}
              {projectsLoaded && projects.length > 0 && (
                <ProjectList projects={projects} />
              )}

              <div className="space-y-4 text-center">
                <p className="text-xs font-sans uppercase tracking-caps text-ink-mute">
                  {projects.length > 0 ? "Or start a new project" : "Describe what you want"}
                </p>
                <h1 className="font-display text-5xl leading-tight tracking-tight font-medium">
                  What should we build?
                </h1>
                <p className="font-sans text-lg text-ink-soft max-w-lg mx-auto leading-relaxed">
                  In a sentence. A small AI team will draft a plan, you'll approve it, and they'll build.
                </p>
              </div>

              <div className="space-y-4">
                <textarea
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="A patient intake form with name, DOB, allergies, and insurance ID, that exports to PDF..."
                  rows={4}
                  className="w-full p-5 bg-paper-deep rounded-lg border-hairline font-sans text-base text-ink placeholder:text-ink-faint resize-none focus:outline-none focus:ring-2 focus:ring-accent/30 transition-shadow"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      generatePlan();
                    }
                  }}
                />

                <div className="flex items-center justify-between">
                  <p className="font-sans text-xs text-ink-mute">
                    ⌘+Enter to plan
                  </p>
                  <button
                    onClick={generatePlan}
                    disabled={!prompt.trim()}
                    className="inline-flex items-center gap-2 px-5 py-2.5 bg-ink text-paper rounded-md font-sans font-medium text-sm disabled:opacity-40 hover:opacity-90 transition-opacity"
                  >
                    <Sparkles size={14} strokeWidth={2.25} />
                    <span>Plan it</span>
                  </button>
                </div>
              </div>

              <div className="space-y-3">
                <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">
                  Or try one of these
                </p>
                <div className="space-y-2">
                  {SUGGESTIONS.map((s, i) => (
                    <button
                      key={i}
                      onClick={() => setPrompt(s)}
                      className="block w-full text-left p-4 bg-paper-deep hover:bg-paper-deeper rounded-md font-sans text-sm text-ink-soft hover:text-ink transition-colors border-hairline"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>

              {error && (
                <div className="p-4 bg-paper-deep rounded-md border-l-4 border-l-[#A0524D] font-sans text-sm text-ink">
                  {error}
                </div>
              )}
            </div>
          )}

          {step === "planning" && (
            <div className="text-center space-y-6 py-16">
              <Loader2 size={32} className="animate-spin mx-auto text-accent" strokeWidth={1.5} />
              <p className="font-display text-2xl text-ink">Opening planner…</p>
              <p className="font-sans text-base text-ink-soft max-w-md mx-auto">
                Setting up your project workspace. The Planning Agent will pick up
                your prompt and ask any clarifying questions before drafting a plan.
              </p>
            </div>
          )}

          {/* Legacy "review" + "building" states retired — the planner-driven
              flow redirects straight from /api/planner/init to the project's
              chat tab where the Planning Agent handles everything from there. */}
        </div>
      </main>

      <EnvFooter />
    </div>
  );
}

// Detects whether we're hitting localhost vs a real domain. Picks the label
// from window.location at render time — no env var needed, so it's always
// honest about where the user actually is. Returns nothing on SSR (renders
// empty until hydration) to avoid a flash of wrong label.
function useIsLocalHost(): boolean {
  const [isLocal, setIsLocal] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const h = window.location.hostname;
    setIsLocal(h === "localhost" || h === "127.0.0.1" || h.endsWith(".local"));
  }, []);
  return isLocal;
}

function EnvBadge() {
  const isLocal = useIsLocalHost();
  if (isLocal) {
    return (
      <div className="font-mono text-xs uppercase tracking-caps text-accent bg-accent-tint px-2 py-1 rounded-md">
        local
      </div>
    );
  }
  return null;
}

function EnvFooter() {
  const isLocal = useIsLocalHost();
  if (!isLocal) return null;
  return (
    <footer className="border-t-hairline px-12 py-4 flex items-center justify-between font-sans text-xs text-ink-mute">
      <div>vedaa local · running on your Mac</div>
      <div className="font-mono">localhost:3000</div>
    </footer>
  );
}

function ProjectList({ projects }: { projects: ProjectWithStats[] }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">
          Your projects
        </p>
        <p className="font-sans text-xs text-ink-faint">{projects.length} total</p>
      </div>
      <div className="space-y-2">
        {projects.map((p) => (
          <ProjectCard key={p.id} project={p} />
        ))}
      </div>
    </div>
  );
}

function ProjectCard({ project }: { project: ProjectWithStats }) {
  return (
    <Link
      href={`/projects/${project.slug}`}
      className="block p-5 bg-paper-deep hover:bg-paper-deeper rounded-md border-hairline transition-colors group"
    >
      <div className="flex items-start gap-4">
        <div className="w-10 h-10 rounded-md bg-accent-tint flex items-center justify-center flex-shrink-0 mt-0.5">
          <FolderOpen size={18} className="text-accent" strokeWidth={1.75} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="font-display text-lg text-ink font-medium truncate">
              {project.display_name}
            </h3>
            <RunStatusPill status={project.last_run_status} />
          </div>
          <p className="font-sans text-sm text-ink-mute mt-1 line-clamp-2">
            {project.initial_prompt}
          </p>
          <div className="flex items-center gap-4 mt-2 font-mono text-xs text-ink-faint">
            <span>
              {project.build_count} build{project.build_count === 1 ? "" : "s"}
            </span>
            <span>·</span>
            <span>{formatRelative(project.last_active_at)}</span>
          </div>
        </div>
      </div>
    </Link>
  );
}

function RunStatusPill({ status }: { status: string | null }) {
  if (!status) {
    return (
      <span className="font-mono text-xs uppercase tracking-caps text-ink-faint">
        new
      </span>
    );
  }
  const Icon =
    status === "complete"
      ? Check
      : status === "running" || status === "approved" || status === "planning"
        ? Loader2
        : status === "failed"
          ? AlertCircle
          : Clock;
  const colorClass =
    status === "complete"
      ? "text-accent"
      : status === "running" || status === "approved" || status === "planning"
        ? "text-accent animate-spin"
        : status === "failed"
          ? "text-[#A0524D]"
          : "text-ink-faint";
  return (
    <span className="flex items-center gap-1.5">
      <Icon size={12} className={colorClass} strokeWidth={2.25} />
      <span className="font-mono text-xs uppercase tracking-caps text-ink-mute">
        {status}
      </span>
    </span>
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

function PlanReview({
  plan,
  prompt,
  onApprove,
  onEdit,
}: {
  plan: Plan;
  prompt: string;
  onApprove: () => void;
  onEdit: () => void;
}) {
  return (
    <div className="space-y-8">
      <div className="space-y-3 text-center">
        <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">Plan</p>
        <h2 className="font-display text-4xl text-ink leading-tight tracking-tight font-medium">
          {plan.project_name}
        </h2>
        <p className="font-sans text-base text-ink-soft max-w-xl mx-auto leading-relaxed">
          {plan.summary}
        </p>
      </div>

      <div className="bg-paper-deep rounded-lg border-hairline p-2 space-y-1">
        {plan.tickets.map((t, i) => (
          <div key={i} className="p-5 space-y-2">
            <div className="flex items-baseline justify-between">
              <span className="font-mono text-xs uppercase tracking-caps text-accent">
                {String(i + 1).padStart(2, "0")} · {t.kind}
              </span>
            </div>
            <h3 className="font-display text-lg text-ink font-medium">{t.title}</h3>
            <p className="font-sans text-sm text-ink-soft leading-relaxed">{t.description}</p>
            {i < plan.tickets.length - 1 && <div className="border-t-hairline pt-1" />}
          </div>
        ))}
      </div>

      <div className="flex items-center justify-end gap-2">
        <button
          onClick={onEdit}
          className="px-4 py-2 font-sans text-sm text-ink-soft hover:text-ink transition-colors"
        >
          Edit prompt
        </button>
        <button
          onClick={onApprove}
          className="inline-flex items-center gap-2 px-5 py-2.5 bg-accent text-paper rounded-md font-sans font-medium text-sm hover:bg-accent-soft transition-colors shadow-card"
        >
          <span>Approve and build</span>
          <ArrowRight size={14} strokeWidth={2.25} />
        </button>
      </div>

      <p className="font-sans text-xs text-ink-mute text-center">
        The build will scaffold your project, run the engineer agents, and open a live preview when ready.
      </p>
    </div>
  );
}
