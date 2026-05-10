// lib/agent-session.ts
//
// V2 agent runtime — single-agent session via Claude Agent SDK.
// Replaces the per-ticket subprocess hop into ~/Code/forgeos/orchestrator
// with an in-process call against the same SDK.
//
// What this brings over from the ForgeOS orchestrator:
//   - Loads agent system prompts from ~/Code/forgeos/prompts/<name>.md
//   - Bash safety guard (blocks rm -rf / gcloud auth / etc.)
//   - Streams assistant text + tool calls to a callback
//   - Captures token usage for db.setTicketStatus
//
// What it adds:
//   - Scoped context file: <project>/.vedaa/tickets/<ticketId>/CONTEXT.md
//     written before the run, read by the agent (the cwd already includes
//     this dir so file references work naturally).
//   - Handoff file: <project>/.vedaa/tickets/<ticketId>/handoff.md
//     produced by the agent's final output. Picked up by the parent.
//   - notes.md / todo.md placeholders the agent can fill at will.
//
// Deferred to next slice (intentionally NOT here):
//   - spawn_agent tool (sub-agent topology). Requires a depth tracker + a
//     shared session pool. Land it when chat-first UX needs it.
//   - messages.jsonl inter-agent log. Same.

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { HookInput, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { mkdir, readFile, writeFile, access, readdir, lstat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import * as cost from "./cost";

const FORGEOS_HOME = process.env.FORGEOS_HOME ?? join(homedir(), "Code", "forgeos");
const MODEL = process.env.VEDAA_AGENT_MODEL ?? "claude-sonnet-4-5";

export type AgentName = "backend" | "frontend" | "fix";

export interface AgentSessionResult {
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  handoff: string | null;
  errorMessage?: string;
}

export interface AgentSessionArgs {
  agentName: AgentName;
  projectDir: string;
  ticketId: string;
  ticketDescription: string;
  // Optional attribution for the cost ledger. When passed, every Anthropic
  // call's token usage is logged against this project_id + run_id.
  projectId?: string | null;
  runId?: string | null;
  // Per-line callback used to stream agent narration + tool calls into the
  // build view's log_lines table. The orchestrator wires this to db.appendLog.
  emit: (kind: "info" | "tool" | "stdout" | "error", content: string) => void;
}

// ────────────────────────────────────────────────────────────────────────────
// Bash guard
// ────────────────────────────────────────────────────────────────────────────

const BLOCKED_BASH = /\b(rm\s+-rf\s+\/|gcloud\s+auth|kubectl\s+delete|terraform\s+apply|firebase\s+deploy|docker\s+system\s+prune|:\(\)\{)/;

async function bashGuard(input: HookInput): Promise<SyncHookJSONOutput> {
  if (input.hook_event_name !== "PreToolUse") return { continue: true };
  if (input.tool_name !== "Bash") return { continue: true };
  const cmd = (input.tool_input as { command?: string })?.command ?? "";
  if (BLOCKED_BASH.test(cmd)) {
    console.error(`[agent-session] guard blocked: ${cmd}`);
    return {
      decision: "block",
      reason: `Blocked by Vedaa guardrail: ${cmd}`,
    };
  }
  return { continue: true };
}

// ────────────────────────────────────────────────────────────────────────────
// Scoped context file system
// ────────────────────────────────────────────────────────────────────────────

async function ensureTicketDir(projectDir: string, ticketId: string): Promise<string> {
  const dir = join(projectDir, ".vedaa", "tickets", ticketId);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function writeContextFile(
  ticketDir: string,
  args: { agentName: AgentName; ticketDescription: string; projectDir: string },
): Promise<void> {
  const scopeMap: Record<AgentName, string> = {
    backend: "api/ only",
    frontend: "web/ only",
    fix: "scoped edit — pick the smallest blast radius (api/ OR web/)",
  };
  const lines = [
    `# Ticket context`,
    ``,
    `**Agent:** ${args.agentName}`,
    `**Scope:** ${scopeMap[args.agentName]}`,
    `**Project:** \`${args.projectDir}\``,
    ``,
    `## Task`,
    ``,
    args.ticketDescription,
    ``,
    `## Required protocol`,
    ``,
    `Follow your system prompt's REQUIRED PROTOCOL exactly. Run through the`,
    `self-checklist before declaring done. When finished, write your handoff to`,
    `\`.vedaa/tickets/${args.agentName === "backend" ? "<ticket>" : "<ticket>"}/handoff.md\``,
    `inside this project — the parent reads it.`,
    ``,
    `Use \`notes.md\` (in this directory) for working memory. Use \`todo.md\` for`,
    `your task list. Both are auto-flushed across sub-agent calls.`,
    ``,
  ];
  await writeFile(join(ticketDir, "CONTEXT.md"), lines.join("\n"), "utf-8");

  // Touch todo.md and notes.md if not present so the agent knows they exist.
  for (const name of ["todo.md", "notes.md"]) {
    const path = join(ticketDir, name);
    try {
      await access(path, fsConstants.F_OK);
    } catch {
      await writeFile(
        path,
        name === "todo.md"
          ? `# Todo\n\n- [ ] (agent fills this in)\n`
          : `# Notes\n\n(working memory)\n`,
        "utf-8",
      );
    }
  }
}

async function readHandoff(ticketDir: string): Promise<string | null> {
  try {
    return await readFile(join(ticketDir, "handoff.md"), "utf-8");
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Project memory injection (CLAUDE.md-style)
// ────────────────────────────────────────────────────────────────────────────
//
// Every successful build writes three memory artifacts (see lib/memory.ts):
//   - VEDAA.md            project intent + decisions + conventions
//   - codebase-index.md   file tree + per-module summaries
//   - .vedaa/tickets/*/handoff.md   per-build summary
//
// These have always been WRITTEN. They were never READ by future agents,
// so each build started cold. This function fixes that — it loads the memory
// at the start of every agent session and prepends it to the system prompt.
//
// First-build resilience: when none of these files exist (fresh scaffold),
// we return empty; the agent runs against the bare prompt as it always did.

async function readRecentHandoffs(projectDir: string, limit: number): Promise<Array<{ ticket: string; content: string }>> {
  const ticketsDir = join(projectDir, ".vedaa", "tickets");
  try {
    const entries = await readdir(ticketsDir);
    const handoffs: { mtime: number; content: string; ticket: string }[] = [];
    for (const ticket of entries) {
      const handoffPath = join(ticketsDir, ticket, "handoff.md");
      try {
        const stat = await lstat(handoffPath);
        const content = await readFile(handoffPath, "utf-8");
        handoffs.push({ mtime: stat.mtimeMs, content, ticket });
      } catch { /* no handoff for this ticket */ }
    }
    handoffs.sort((a, b) => b.mtime - a.mtime);
    return handoffs.slice(0, limit).map(h => ({ ticket: h.ticket, content: h.content }));
  } catch {
    return [];
  }
}

async function loadProjectMemory(projectDir: string): Promise<string> {
  const sections: string[] = [];

  try {
    const vedaa = await readFile(join(projectDir, "VEDAA.md"), "utf-8");
    sections.push(`## Project bible (VEDAA.md)\n\n${vedaa.trim()}`);
  } catch { /* not yet written */ }

  try {
    const idx = await readFile(join(projectDir, "codebase-index.md"), "utf-8");
    sections.push(`## Codebase index\n\n${idx.trim()}`);
  } catch { /* not yet written */ }

  const handoffs = await readRecentHandoffs(projectDir, 3);
  if (handoffs.length > 0) {
    const formatted = handoffs
      .map(h => `### Build handoff (${h.ticket})\n\n${h.content.trim()}`)
      .join("\n\n---\n\n");
    sections.push(`## Recent build handoffs\n\n${formatted}`);
  }

  if (sections.length === 0) return "";

  return [
    "═══════════════════════════════════════════════════════════════",
    "# PROJECT MEMORY",
    "",
    "Below is persistent memory accumulated from prior builds of this project.",
    "Treat it as authoritative for conventions, patterns, and prior decisions.",
    "Don't redo work already done; don't contradict prior decisions without",
    "a clear reason; do follow the file/route patterns established here.",
    "═══════════════════════════════════════════════════════════════",
    "",
    sections.join("\n\n"),
    "",
    "═══════════════════════════════════════════════════════════════",
    "",
  ].join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// Run a single agent
// ────────────────────────────────────────────────────────────────────────────

function loadPrompt(name: AgentName): string {
  const path = join(FORGEOS_HOME, "prompts", `${name}.md`);
  try {
    // sync read at module-call time is fine; prompts are small (~8KB)
    // and the function is called once per ticket.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    return fs.readFileSync(path, "utf-8");
  } catch (err: any) {
    throw new Error(`[agent-session] failed to load prompt at ${path}: ${err.message}`);
  }
}

export async function runAgentSession(args: AgentSessionArgs): Promise<AgentSessionResult> {
  const { agentName, projectDir, ticketId, ticketDescription, emit } = args;

  // 1. Set up the scoped context dir.
  const ticketDir = await ensureTicketDir(projectDir, ticketId);
  await writeContextFile(ticketDir, { agentName, ticketDescription, projectDir });
  emit("info", `[agent-session] ${agentName} ticket=${ticketId} context written to .vedaa/tickets/${ticketId}/`);

  // 1a. Load persistent project memory and prepend it to the agent's system
  // prompt. Empty on first build (none of the memory files exist yet) — agent
  // runs against bare prompt as it always did. On subsequent builds the agent
  // inherits VEDAA.md, codebase-index.md, and the last 3 handoffs.
  const projectMemory = await loadProjectMemory(projectDir);
  if (projectMemory.length > 0) {
    emit("info", `[agent-session] ${agentName} project memory loaded (${projectMemory.length} chars)`);
  }

  // 2. Build the user prompt. The agent reads CONTEXT.md from cwd-relative
  //    path, which lets us keep the prompt compact and consistent.
  const relCtx = `.vedaa/tickets/${ticketId}/CONTEXT.md`;
  const userPrompt = [
    `You are working on the project at ${projectDir}.`,
    ``,
    `Read your task and constraints from \`${relCtx}\` first.`,
    `Use \`.vedaa/tickets/${ticketId}/{todo,notes}.md\` as working memory.`,
    ``,
    `When you finish (or get blocked), write your final summary to`,
    `\`.vedaa/tickets/${ticketId}/handoff.md\` — be specific about what changed,`,
    `what tests you ran, and what's left. The parent orchestrator reads this file.`,
  ].join("\n");

  let inputTokens = 0;
  let outputTokens = 0;
  let errorMessage: string | undefined;

  try {
    // VEDAA_CLAUDE_PATH points at a global `claude` binary (e.g.
    // /usr/local/bin/claude on the builder VM). Set on systems where bun
    // didn't auto-install the platform-specific @anthropic-ai/claude-agent-sdk-*
    // package next to the SDK. Local Mac dev leaves it unset and the SDK
    // falls back to its bundled binary.
    const claudePathOverride = process.env.VEDAA_CLAUDE_PATH;

    for await (const message of query({
      prompt: userPrompt,
      options: {
        model: MODEL,
        cwd: projectDir,
        systemPrompt: projectMemory + loadPrompt(agentName),
        allowedTools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
        maxTurns: 80,
        permissionMode: "acceptEdits",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [bashGuard] }],
        },
        ...(claudePathOverride ? { pathToClaudeCodeExecutable: claudePathOverride } : {}),
      },
    })) {
      if (message.type === "assistant") {
        for (const block of (message as any).message?.content ?? []) {
          if (typeof block === "object" && block && "text" in block && block.text) {
            emit("stdout", block.text);
          } else if (typeof block === "object" && block && "name" in block && block.name) {
            // Richer tool events: include the file path for Read/Write/Edit
            // and the bash command for Bash. The BuildOrchestraView parses
            // these to surface live activity ("Writing api/src/models/patient.py").
            const input = (block as any).input;
            let detail = "";
            if (input && typeof input === "object") {
              const path = input.file_path ?? input.path ?? input.pattern;
              const cmd = input.command;
              if (path) {
                const rel = String(path).replace(projectDir, "").replace(/^\//, "");
                detail = ` ${rel}`;
              } else if (cmd) {
                detail = ` ${String(cmd).slice(0, 80)}`;
              }
            }
            emit("tool", `[${block.name}${detail}]`);
          }
        }
      } else if (message.type === "result") {
        const usage = (message as any).usage;
        inputTokens = usage?.input_tokens ?? 0;
        outputTokens = usage?.output_tokens ?? 0;
        // Cost-ledger attribution. Fire-and-forget; never throws.
        if (inputTokens > 0 || outputTokens > 0) {
          cost.record({
            project_id: args.projectId ?? null,
            run_id: args.runId ?? null,
            ticket_id: ticketId,
            agent_kind: agentName,
            model: MODEL,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
          });
        }
      }
    }
  } catch (err: any) {
    errorMessage = err?.message ?? String(err);
    emit("error", `[agent-session] ${agentName} threw: ${errorMessage}`);
  }

  const handoff = await readHandoff(ticketDir);
  const ok = !errorMessage;
  emit(
    ok ? "info" : "error",
    `[agent-session] ${agentName} ${ok ? "complete" : "failed"}. ${inputTokens} in + ${outputTokens} out tokens.${handoff ? " handoff written." : ""}`,
  );

  return { ok, inputTokens, outputTokens, handoff, errorMessage };
}
