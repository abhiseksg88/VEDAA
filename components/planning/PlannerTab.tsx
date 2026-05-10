"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { MessageSquare, Send, Wrench, Loader2, ExternalLink } from "lucide-react";
import { ApprovalCard, type ApprovalCardPlan } from "./ApprovalCard";
import { CurrentBuildBanner } from "./CurrentBuildBanner";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  intent: string | null;
  run_id: string | null;
  status: string;
  created_at: number;
};

type StreamEvent =
  | { type: "text"; data: string }
  | { type: "tool_use"; data: { name: string; input: any } }
  | { type: "approval_card"; data: { plan_id: string; message: string; plan: ApprovalCardPlan } }
  | { type: "build_dispatched"; data: { run_id: string; plan_id: string } }
  | { type: "done"; data: { plans_drafted: number } }
  | { type: "error"; data: string };

interface PendingApproval {
  planId: string;
  message: string;
  plan: ApprovalCardPlan;
  // Anchor in the message stream so the card renders inline with the chat
  insertAfterIndex: number;
}

export function PlannerTab({ slug }: { slug: string }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState("");
  const [toolEvents, setToolEvents] = useState<string[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [approvedIds, setApprovedIds] = useState<Set<string>>(new Set());
  const [costSummary, setCostSummary] = useState<{ total_usd: number; calls: number } | null>(null);
  const [dispatchedRunId, setDispatchedRunId] = useState<string | null>(null);
  const seedConsumed = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const params = useSearchParams();
  const seedPrompt = params.get("seed");

  // Initial history load + cost summary.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/projects/${slug}/chat`)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        const initialMessages = d.messages ?? [];
        setMessages(initialMessages);

        // Seed flow: if homepage redirected with ?seed=<prompt> AND the chat
        // is empty (brand-new project), auto-send the seed as the first turn.
        // Otherwise the user kicks off the conversation themselves.
        if (
          seedPrompt &&
          !seedConsumed.current &&
          initialMessages.length === 0
        ) {
          seedConsumed.current = true;
          setTimeout(() => sendMessage(seedPrompt), 100);
        }
      })
      .catch(() => { /* empty thread is fine */ });
    fetch(`/api/projects/${slug}/cost`)
      .then((r) => r.ok ? r.json() : null)
      .then((d) => { if (!cancelled && d) setCostSummary(d); })
      .catch(() => { /* cost endpoint may not exist yet */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  // Auto-scroll on new content.
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, streaming, approvals.length, toolEvents.length]);

  async function sendMessage(content: string, additionalApprovedIds: string[] = []) {
    if (!content || sending) return;
    setSending(true);
    setError(null);
    setStreaming("");
    setToolEvents([]);

    // Smart-approval detection: if user types "approved" / "ship it" / "go" /
    // similar with a card pending, auto-include that card's plan_id so the
    // planner can dispatch_build instead of drafting another plan.
    const APPROVAL_KEYWORDS = /\b(approved|approve|ship\s+it|go\s+ahead|let'?s\s+ship|please\s+ship|do\s+it|yes,?\s+ship|kick\s+it\s+off)\b/i;
    let augmentedContent = content;
    let extraApprovedIds = [...additionalApprovedIds];
    if (APPROVAL_KEYWORDS.test(content) && approvals.length > 0) {
      // Most-recently-shown card is the one the user means.
      const latestApproval = approvals[approvals.length - 1];
      extraApprovedIds = [...extraApprovedIds, latestApproval.planId];
      augmentedContent = `${content}\n\n[user approved plan ${latestApproval.planId} — please dispatch_build with this plan_id immediately]`;
      // Optimistically clear the pending card so it doesn't keep rendering.
      setApprovals((a) => a.filter((c) => c.planId !== latestApproval.planId));
      setApprovedIds((s) => new Set([...s, latestApproval.planId]));
    }

    // Optimistic user message — show the user's original text, not the augmented one.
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
      const resp = await fetch(`/api/projects/${slug}/planner`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: augmentedContent,
          approved_plan_ids: [...approvedIds, ...extraApprovedIds],
        }),
      });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let assembled = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const block of events) {
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          let evt: StreamEvent;
          try { evt = JSON.parse(dataLine.slice(6)); } catch { continue; }

          if (evt.type === "text") {
            assembled += evt.data;
            setStreaming(assembled);
          } else if (evt.type === "tool_use") {
            setToolEvents((e) => [...e, evt.data.name]);
          } else if (evt.type === "approval_card") {
            setApprovals((a) => [
              ...a,
              {
                planId: evt.data.plan_id,
                message: evt.data.message,
                plan: evt.data.plan,
                insertAfterIndex: messages.length,
              },
            ]);
          } else if (evt.type === "build_dispatched") {
            // Pin the dispatched run id so the banner picks it up immediately
            // without waiting for the next 3s poll. Also add a one-shot
            // confirmation pill into the chat thread.
            setDispatchedRunId(evt.data.run_id);
          } else if (evt.type === "error") {
            throw new Error(evt.data);
          }
        }
      }

      // Refetch authoritative history (server has persisted both messages).
      const h = await fetch(`/api/projects/${slug}/chat`).then((r) => r.json());
      setMessages(h.messages ?? []);
      setStreaming("");
      // Refresh cost summary
      fetch(`/api/projects/${slug}/cost`)
        .then((r) => r.ok ? r.json() : null)
        .then((d) => { if (d) setCostSummary(d); })
        .catch(() => {});
    } catch (e: any) {
      setError(e.message);
      setMessages((m) => m.filter((msg) => msg.id !== optimistic.id));
      setDraft(content);
      setStreaming("");
    } finally {
      setSending(false);
    }
  }

  async function handleApprove(planId: string) {
    setApprovedIds((s) => new Set([...s, planId]));
    setApprovals((a) => a.filter((c) => c.planId !== planId));
    // Explicit message naming the approved plan so the planner immediately
    // calls dispatch_build with this plan_id instead of guessing.
    await sendMessage(
      `Approved plan ${planId}. Please call dispatch_build with this plan_id and start the build.`,
      [planId],
    );
  }
  function handleDiscuss(planId: string) {
    setApprovals((a) => a.filter((c) => c.planId !== planId));
    setDraft("Let's tweak this — ");
  }
  function handleCancel(planId: string) {
    setApprovals((a) => a.filter((c) => c.planId !== planId));
  }

  return (
    <div className="flex flex-col" style={{ height: "calc(100vh - 280px)" }}>
      {/* Pinned: live build status banner — shows only when something is running
          or recently finished. Lets users navigate away and back without
          losing track of in-flight work. */}
      <CurrentBuildBanner slug={slug} />

      {/* One-shot dispatch confirmation. Visible until the banner picks up
          the run on its next poll, then auto-hides via the banner's logic. */}
      {dispatchedRunId && (
        <div className="mb-3 px-4 py-2 rounded-lg bg-accent-tint border-hairline border-accent/30 flex items-center gap-3">
          <Loader2 size={14} className="animate-spin text-accent shrink-0" strokeWidth={2.25} />
          <p className="font-sans text-xs text-ink flex-1">
            Build dispatched · run <span className="font-mono">{dispatchedRunId}</span> ·
            builder agents starting…
          </p>
          <a
            href={`/build/${dispatchedRunId}`}
            className="font-sans text-xs text-ink-mute hover:text-ink inline-flex items-center gap-1"
          >
            live view <ExternalLink size={11} />
          </a>
        </div>
      )}

      {/* Messages */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto space-y-6 pr-2">
        {messages.length === 0 && !sending && (
          <div className="text-center py-16 space-y-3">
            <MessageSquare size={28} className="mx-auto text-ink-faint" strokeWidth={1.5} />
            <p className="font-display text-xl text-ink">Talk to the planner.</p>
            <p className="font-sans text-sm text-ink-mute max-w-md mx-auto">
              The planner reads your project, asks clarifying questions, drafts a scoped plan, and
              dispatches a build only after you approve. It has full memory of every prior decision.
            </p>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={m.id}>
            <MessageRow message={m} />
            {/* Render any approval cards anchored to this index */}
            {approvals
              .filter((a) => a.insertAfterIndex === i + 1)
              .map((a) => (
                <ApprovalCard
                  key={a.planId}
                  plan={a.plan}
                  planId={a.planId}
                  message={a.message}
                  onApprove={handleApprove}
                  onDiscussMore={handleDiscuss}
                  onCancel={handleCancel}
                  disabled={sending}
                />
              ))}
          </div>
        ))}
        {/* Approval cards that arrived after all messages — render at the end */}
        {approvals
          .filter((a) => a.insertAfterIndex >= messages.length)
          .map((a) => (
            <ApprovalCard
              key={a.planId}
              plan={a.plan}
              planId={a.planId}
              message={a.message}
              onApprove={handleApprove}
              onDiscussMore={handleDiscuss}
              onCancel={handleCancel}
              disabled={sending}
            />
          ))}
        {streaming && (
          <MessageRow
            message={{
              id: "streaming",
              role: "assistant",
              intent: "planner",
              content: streaming,
              run_id: null,
              status: "pending",
              created_at: Date.now(),
            }}
          />
        )}
        {sending && (
          <div className="flex items-center gap-3">
            <Loader2 size={14} className="animate-spin text-accent" strokeWidth={2.25} />
            <span className="font-sans text-xs text-ink-mute">
              {toolEvents.length > 0
                ? `Planner thinking — ${toolEvents.slice(-3).join(" · ")}`
                : "Planner thinking…"}
            </span>
          </div>
        )}
      </div>

      {/* Footer: cost summary + composer */}
      <div className="pt-4 space-y-2">
        {error && (
          <div className="px-3 py-2 rounded-md bg-red-50 border-hairline border-red-200 text-red-700 font-sans text-xs">
            {error}
          </div>
        )}
        {costSummary && (
          <div className="flex items-center justify-between font-sans text-xs text-ink-faint">
            <span>{costSummary.calls} model calls · ${costSummary.total_usd.toFixed(4)} cumulative cost</span>
            <div className="flex items-center gap-3">
              <a href={`/admin/cost?slug=${slug}`} className="hover:text-ink-mute inline-flex items-center gap-1">
                cost <ExternalLink size={11} />
              </a>
              <a href={`/admin/audit?slug=${slug}`} className="hover:text-ink-mute inline-flex items-center gap-1">
                audit <ExternalLink size={11} />
              </a>
            </div>
          </div>
        )}
        <div className="flex items-end gap-2 border-hairline rounded-lg bg-paper p-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                sendMessage(draft.trim());
              }
            }}
            placeholder="What would you like to build, change, or ask?"
            rows={2}
            className="flex-1 bg-transparent resize-none outline-none font-sans text-sm text-ink placeholder:text-ink-faint"
            disabled={sending}
          />
          <button
            onClick={() => sendMessage(draft.trim())}
            disabled={!draft.trim() || sending}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-ink text-paper rounded-md font-sans text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-40"
          >
            <Send size={13} strokeWidth={2.25} />
            <span>Send</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function MessageRow({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`max-w-[80%] ${isUser ? "" : "w-full"}`}>
        {!isUser && (
          <p className="font-sans text-xs uppercase tracking-caps text-ink-faint mb-1">
            Planner
          </p>
        )}
        <div
          className={`px-4 py-3 rounded-lg font-sans text-sm leading-relaxed whitespace-pre-wrap ${
            isUser
              ? "bg-ink text-paper"
              : "bg-paper border-hairline text-ink-soft"
          }`}
        >
          {message.content}
        </div>
      </div>
    </div>
  );
}
