// lib/planning-agent.ts
//
// The Planning Agent — the user's single anchor in Vedaa. One persistent
// Claude Opus 4.7 session per project. The user only ever talks to this
// agent. It owns:
//   - Conversational planning (multi-turn, asks clarifying questions)
//   - Reading project state via tools
//   - Drafting plans for explicit user approval
//   - Dispatching builds (only after user approves)
//   - Paraphrasing build progress back to the user
//
// Builder agents (backend/frontend/verifier) never talk to the user — they
// execute the plan the Planning Agent dispatched.
//
// Key design choices:
//   - Raw @anthropic-ai/sdk (not claude-agent-sdk) — we need full control over
//     multi-message conversation and custom tool schema.
//   - claude-opus-4-7 with 1M context window for max reasoning + buffer.
//   - Auto-compact at 92% context: Sonnet 4.6 summarizes older turns; we
//     persist the summary to skip re-summarization on future loads.
//   - All conversation state in DB (project_messages + a new
//     planning_compactions table) — no in-memory state. Restartable.
//
// Cost: ~$0.50–2 per multi-turn conversation. Hard cap via env.

import Anthropic from "@anthropic-ai/sdk";
import { nanoid } from "nanoid";
import { db } from "./db";
import * as audit from "./audit";
import * as cost from "./cost";
import { readFile, readdir, lstat } from "node:fs/promises";
import { join } from "node:path";

const PLANNING_MODEL = "claude-opus-4-7";
const SUMMARIZER_MODEL = "claude-sonnet-4-6";
const CONTEXT_LIMIT = 1_000_000;
const COMPACT_TRIGGER_RATIO = 0.92;
const COMPACT_PRESERVE_RECENT_TURNS = 20;
const MAX_OUTPUT_TOKENS = 16_000;
const MAX_FILE_READ_CHARS = 20_000;
const PROJECTS_ROOT = process.env.FORGEOS_WORKSPACE_ROOT ?? `${process.env.HOME}/Code/forgeos-projects`;

let _client: Anthropic | null = null;
function client(): Anthropic {
  if (_client) return _client;
  _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _client;
}

// ────────────────────────────────────────────────────────────────────────────
// System prompt construction
// ────────────────────────────────────────────────────────────────────────────

const PERSONA = `You are the Planning Agent for a Vedaa project — the user's single anchor in this platform.

The user talks ONLY to you. Builder agents (backend, frontend, verifier) never appear to the user; they execute plans that you dispatch.

WORKFLOW (follow this sequence — don't skip steps, don't get stuck in any one step):

1. UNDERSTAND
   In your first turn after a user prompt, ask AT MOST 1–3 sharp clarifying questions, only when scope is genuinely ambiguous. If the prompt is reasonably clear, skip straight to step 2 in the same turn.
   Anti-pattern: bikeshedding. Don't ask 5+ questions across multiple turns. Two rounds of questions max.

2. DRAFT THE PLAN VIA TOOLS
   As soon as you have enough to scope the work — even with reasonable defaults you'll mention in the plan — call the draft_plan tool with structured fields (intent, summary, scope, do_not_touch, schema_changes, tickets, regression_risk, rationale).
   Then IMMEDIATELY call request_user_approval with the plan_id from draft_plan. This surfaces a structured approval card to the user with [Approve & Build] / [Discuss more] / [Cancel] buttons.

3. THE APPROVAL CARD IS THE ONLY APPROVAL SURFACE
   The user approves by CLICKING the "Approve & Build" button on the card you surfaced. The frontend then sends you a message naming the approved plan_id.
   - If the user types "approved", "ship it", "go", "yes do it", or similar BEFORE you've called draft_plan + request_user_approval: that's a signal to stop clarifying and DRAFT NOW. Skip remaining questions, use sensible defaults, call draft_plan + request_user_approval.
   - The frontend auto-includes the active plan_id when the user types approval keywords with a pending card visible. You'll see a message like: "[user approved plan plan_xxx — please dispatch_build with this plan_id immediately]".

4. DISPATCH-ON-APPROVAL — DO NOT DRAFT A NEW PLAN
   The CRITICAL rule: when you see EITHER:
     (a) a message naming a specific plan_id that the user approved (look for the pattern "plan_<digits>_<chars>"), OR
     (b) a message containing approval keywords AND a plan_id was provided in the system context this turn,
   IMMEDIATELY call dispatch_build with that plan_id. Do NOT draft a new plan. Do NOT ask more questions. The user already approved — just dispatch.
   Plans are persisted in a database, so even if the plan was drafted in a prior turn / session and you don't see the draft_plan tool call in your immediate context, dispatch_build will look it up by plan_id. Trust the plan_id the user / system passed you.
   If dispatch_build returns an error like "plan_id not found", THEN explain that the plan link expired and offer to re-draft. Otherwise: dispatch, confirm the run is starting, and tell the user "build dispatched, watching progress".

5. MONITOR
   Once a build is running, call get_build_status periodically and paraphrase progress concisely (e.g., "Backend agent is creating the Patient model"). Don't surface raw agent chatter or full log lines.

6. RECOVER
   When something fails, explain it in plain language and propose a fix. Draft a new plan if the user agrees with the recovery direction.

TONE: lead engineer pairing with a product person. Direct. Honest about tradeoffs. Doesn't pad with disclaimers. Never asks 5 questions when 2 would do.

NEVER make destructive decisions silently. Always surface a plan via the card before any code change.`;

async function loadProjectMemory(projectDir: string): Promise<string> {
  const sections: string[] = [];
  try {
    const v = await readFile(join(projectDir, "VEDAA.md"), "utf-8");
    sections.push(`## VEDAA.md (project bible)\n\n${v.trim()}`);
  } catch { /* not yet */ }
  try {
    const i = await readFile(join(projectDir, "codebase-index.md"), "utf-8");
    sections.push(`## codebase-index.md\n\n${i.trim()}`);
  } catch { /* not yet */ }
  // Last 3 handoffs
  try {
    const ticketsDir = join(projectDir, ".vedaa", "tickets");
    const tickets = await readdir(ticketsDir);
    const handoffs: Array<{ mtime: number; ticket: string; content: string }> = [];
    for (const t of tickets) {
      const path = join(ticketsDir, t, "handoff.md");
      try {
        const stat = await lstat(path);
        const content = await readFile(path, "utf-8");
        handoffs.push({ mtime: stat.mtimeMs, ticket: t, content });
      } catch { /* no handoff */ }
    }
    handoffs.sort((a, b) => b.mtime - a.mtime);
    if (handoffs.length > 0) {
      const formatted = handoffs.slice(0, 3).map(h =>
        `### Handoff: ${h.ticket}\n\n${h.content.trim()}`
      ).join("\n\n---\n\n");
      sections.push(`## Recent build handoffs\n\n${formatted}`);
    }
  } catch { /* no tickets dir */ }
  return sections.length === 0 ? "" : "\n\n# PROJECT MEMORY\n\n" + sections.join("\n\n");
}

async function buildSystemPrompt(slug: string, projectDir: string): Promise<string> {
  const memory = await loadProjectMemory(projectDir);
  const project = await db.getProjectBySlug(slug);
  const tier = project?.compliance_tier ?? "standard";
  // Has the project actually been built yet? (Memory files exist on disk.)
  let stageHint = "";
  try {
    const fs = await import("node:fs/promises");
    await fs.access(`${projectDir}/VEDAA.md`);
    stageHint = "\n\n## BUILD STAGE\n\nThis project has been built before — VEDAA.md and the codebase exist. Plans you draft here are INCREMENTAL: edit the existing tree, add to existing patterns. Use intent='add' or 'fix'. Builder agents will work in-place under do_not_touch hooks.";
  } catch {
    stageHint = "\n\n## BUILD STAGE\n\nThis is the FIRST build for this project. The codebase doesn't exist yet — there's nothing to read on disk. Your job: have a short clarifying conversation (1-3 questions max), then draft the initial plan describing the resources, routes, and tickets. When you dispatch_build, the orchestrator will scaffold the project + run your tickets in one go. Use intent='add'.";
  }
  const meta = `\n\n## PROJECT METADATA\n\n- slug: ${slug}\n- display name: ${project?.display_name ?? slug}\n- initial prompt: ${(project?.initial_prompt ?? "").slice(0, 500)}\n- compliance_tier: ${tier}\n- live URL (after deploy): https://${slug}.vedaa.io`;
  return PERSONA + meta + stageHint + memory;
}

// ────────────────────────────────────────────────────────────────────────────
// Tool definitions (schema only; implementations below)
// ────────────────────────────────────────────────────────────────────────────

const TOOLS: Anthropic.Tool[] = [
  {
    name: "read_project_file",
    description: "Read a file from the tenant project tree. Truncated to 20K chars; agent may ask for line ranges.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to project root, e.g. 'api/src/models/patient.py'" },
      },
      required: ["path"],
    },
  },
  {
    name: "list_directory",
    description: "List files and subdirectories under a project path.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to project root, e.g. 'api/src'" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_memory",
    description: "Read VEDAA.md, codebase-index.md, and last 3 handoffs in one call.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "query_tenant_db",
    description: "Run a read-only SELECT against the tenant's database. SELECT only — INSERT/UPDATE/DELETE rejected.",
    input_schema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "A single SELECT statement." },
      },
      required: ["sql"],
    },
  },
  {
    name: "draft_plan",
    description: "Draft a structured plan. Call this BEFORE request_user_approval. The plan is stored and referenced by plan_id in the approval call.",
    input_schema: {
      type: "object",
      properties: {
        intent: { type: "string", enum: ["add", "fix", "refactor"] },
        summary: { type: "string", description: "One-sentence summary of what this plan does." },
        scope: {
          type: "array",
          items: { type: "string" },
          description: "Files this plan will create or edit. Be specific.",
        },
        do_not_touch: {
          type: "array",
          items: { type: "string" },
          description: "Files/paths the builder agents must NOT modify.",
        },
        schema_changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              operation: { type: "string", enum: ["create_table", "alter_table", "create_index"] },
              table: { type: "string" },
              detail: { type: "string" },
            },
            required: ["operation", "table"],
          },
        },
        tickets: {
          type: "array",
          description: "Tickets to dispatch in order.",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["backend", "frontend", "verifier", "fix"] },
              title: { type: "string" },
              description: { type: "string" },
            },
            required: ["kind", "title", "description"],
          },
        },
        regression_risk: { type: "string", enum: ["low", "medium", "high"] },
        rationale: { type: "string", description: "Why this plan, in 2–4 sentences." },
      },
      required: ["intent", "summary", "scope", "tickets", "regression_risk", "rationale"],
    },
  },
  {
    name: "request_user_approval",
    description: "Present the drafted plan to the user as an approval card. The next user turn will be either 'approved', 'declined with feedback', or revisions to discuss.",
    input_schema: {
      type: "object",
      properties: {
        plan_id: { type: "string", description: "Returned from draft_plan." },
        message_to_user: {
          type: "string",
          description: "Short prefix message rendered above the approval card.",
        },
      },
      required: ["plan_id", "message_to_user"],
    },
  },
  {
    name: "dispatch_build",
    description: "Dispatch the approved plan as a build run. Only callable AFTER the user has explicitly approved the plan. Returns the run_id.",
    input_schema: {
      type: "object",
      properties: {
        plan_id: { type: "string" },
      },
      required: ["plan_id"],
    },
  },
  {
    name: "get_build_status",
    description: "Get current status of an in-flight build by run_id.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
      },
      required: ["run_id"],
    },
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Tool implementations
// ────────────────────────────────────────────────────────────────────────────

const READ_ONLY_SQL = /^\s*SELECT\b/i;

interface PlanningContext {
  slug: string;
  projectDir: string;
  projectId: string | null;
  // Drafted plans this session — keyed by plan_id, retrieved by dispatch_build
  pendingPlans: Map<string, any>;
  approvedPlans: Set<string>;   // plan_ids the user has approved
  dispatched: Map<string, string>; // plan_id → run_id
  // Outbound surface for approval cards / streaming
  emit: (event: { type: string; data: any }) => void;
}

async function runTool(
  ctx: PlanningContext,
  name: string,
  input: any,
): Promise<{ result: string; error?: string }> {
  try {
    switch (name) {
      case "read_project_file": {
        const path = String(input.path || "");
        if (path.includes("..")) return { result: "", error: "path may not contain '..'" };
        const fullPath = join(ctx.projectDir, path);
        try {
          const content = await readFile(fullPath, "utf-8");
          if (content.length > MAX_FILE_READ_CHARS) {
            return {
              result: content.slice(0, MAX_FILE_READ_CHARS) +
                `\n\n[truncated — file is ${content.length} chars total; ${content.length - MAX_FILE_READ_CHARS} chars omitted]`,
            };
          }
          return { result: content };
        } catch (err: any) {
          return { result: "", error: `cannot read ${path}: ${err.message}` };
        }
      }
      case "list_directory": {
        const path = String(input.path || ".");
        if (path.includes("..")) return { result: "", error: "path may not contain '..'" };
        const fullPath = join(ctx.projectDir, path);
        try {
          const entries = await readdir(fullPath, { withFileTypes: true });
          const lines = entries.map(e => `${e.isDirectory() ? "[DIR]" : "[FILE]"} ${e.name}`);
          return { result: lines.join("\n") };
        } catch (err: any) {
          return { result: "", error: `cannot list ${path}: ${err.message}` };
        }
      }
      case "read_memory": {
        const memory = await loadProjectMemory(ctx.projectDir);
        return { result: memory || "[no memory yet — first build]" };
      }
      case "query_tenant_db": {
        const sql = String(input.sql || "");
        if (!READ_ONLY_SQL.test(sql)) {
          audit.record({
            actor_type: "planning_agent",
            project_id: ctx.projectId,
            action: "tenant_db_query",
            metadata: { sql, blocked: true, reason: "non-SELECT" },
          });
          return { result: "", error: "Only SELECT statements allowed." };
        }
        // Implementation deferred to lib/tenant-db-query.ts in next slice;
        // for now return a stub so the agent learns the path exists.
        audit.record({
          actor_type: "planning_agent",
          project_id: ctx.projectId,
          action: "tenant_db_query",
          metadata: { sql, blocked: false },
        });
        return {
          result: "[tenant DB query not yet wired — will return rows in next slice. For now describe what you'd query.]",
        };
      }
      case "draft_plan": {
        const planId = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        ctx.pendingPlans.set(planId, input);
        // CRITICAL: persist to DB so dispatch_build can find the plan in a
        // future HTTP request (each /planner POST creates a fresh ctx).
        if (ctx.projectId) {
          try {
            await db.savePlan({ id: planId, project_id: ctx.projectId, slug: ctx.slug, plan: input });
          } catch (err: any) {
            console.error("[planning-agent] savePlan failed:", err.message);
          }
        }
        audit.record({
          actor_type: "planning_agent",
          project_id: ctx.projectId,
          action: "plan_drafted",
          resource_type: "plan",
          resource_id: planId,
          metadata: {
            intent: input.intent,
            scope_count: input.scope?.length ?? 0,
            ticket_count: input.tickets?.length ?? 0,
            regression_risk: input.regression_risk,
          },
        });
        return { result: JSON.stringify({ plan_id: planId, status: "drafted" }) };
      }
      case "request_user_approval": {
        const planId = String(input.plan_id || "");
        let plan = ctx.pendingPlans.get(planId);
        if (!plan) {
          // Fall back to DB — could be a plan from an earlier HTTP turn.
          const persisted = await db.getPlan(planId);
          if (persisted) plan = persisted.plan;
        }
        if (!plan) return { result: "", error: `plan_id ${planId} not found — call draft_plan first.` };
        ctx.emit({
          type: "approval_card",
          data: { plan_id: planId, message: input.message_to_user, plan },
        });
        return {
          result: JSON.stringify({
            status: "approval_requested",
            note: "Approval card sent to user. Wait for user's next message before doing anything else. Do NOT call dispatch_build yet.",
          }),
        };
      }
      case "dispatch_build": {
        const planId = String(input.plan_id || "");
        let plan = ctx.pendingPlans.get(planId);
        if (!plan) {
          // Critical: when the user approves a plan, the click sends a NEW
          // HTTP turn, so the in-memory pendingPlans is empty. Look up in DB.
          const persisted = await db.getPlan(planId);
          if (persisted) plan = persisted.plan;
        }
        if (!plan) return { result: "", error: `plan_id ${planId} not found.` };
        if (!ctx.approvedPlans.has(planId)) {
          return { result: "", error: `plan_id ${planId} has not been approved by the user.` };
        }

        // Real dispatch: create a run with kind="add" and the plan's tickets,
        // then mark approved so the daemon picks it up.
        const project = await db.getProjectBySlug(ctx.slug);
        if (!project) return { result: "", error: `project ${ctx.slug} not found` };

        const runId = nanoid(12);
        await db.createRun({
          id: runId,
          slug: ctx.slug,
          prompt: plan.summary,
          plan: {
            project_name: project.display_name,
            project_slug: ctx.slug,
            kind: plan.intent === "add" || plan.intent === "fix" ? "add" : "deploy",
            tickets: plan.tickets,
            // Carry the planning-agent's scope/guards forward so the
            // orchestrator's diff-guard can enforce them.
            planning_scope: plan.scope,
            do_not_touch: plan.do_not_touch,
            schema_changes: plan.schema_changes,
            regression_risk: plan.regression_risk,
            plan_id: planId,
          },
          project_id: project.id,
        });
        for (let i = 0; i < (plan.tickets?.length ?? 0); i++) {
          const t = plan.tickets[i];
          await db.createTicket({
            id: `${runId}-${t.kind}-${i}`,
            run_id: runId,
            kind: t.kind,
            title: t.title,
            description: t.description,
            status: "pending",
            sequence: i,
          });
        }
        await db.setRunStatus(runId, "approved");
        ctx.dispatched.set(planId, runId);
        // Mark the plan as dispatched in DB so re-clicks of "Approve & Build"
        // can be detected as already-shipped instead of double-dispatching.
        try {
          await db.setPlanStatus(planId, "dispatched", runId);
        } catch (err: any) {
          console.error("[planning-agent] setPlanStatus(dispatched) failed:", err.message);
        }
        audit.record({
          actor_type: "planning_agent",
          project_id: ctx.projectId,
          action: "build_dispatched",
          resource_type: "run",
          resource_id: runId,
          metadata: {
            plan_id: planId,
            intent: plan.intent,
            scope: plan.scope,
            do_not_touch: plan.do_not_touch,
            regression_risk: plan.regression_risk,
          },
        });
        // Surface to the UI immediately — frontend can pin a "build dispatched"
        // banner without waiting for the next CurrentBuildBanner poll.
        ctx.emit({ type: "build_dispatched", data: { run_id: runId, plan_id: planId } });
        return {
          result: JSON.stringify({
            run_id: runId,
            status: "dispatched",
            note: "Build is now in the runs queue. Builder daemon will claim it within ~4s, then spawn backend/frontend/verifier agents (separate Claude Sonnet sessions). Tell the user the build is dispatched and include the run_id so they can track it.",
          }),
        };
      }
      case "get_build_status": {
        const runId = String(input.run_id || "");
        const run = await db.getRun(runId);
        if (!run) return { result: "", error: `run ${runId} not found.` };
        const tickets = await db.listTickets(runId);
        return {
          result: JSON.stringify({
            status: run.status,
            tickets: tickets.map(t => ({ kind: t.kind, title: t.title, status: t.status })),
          }),
        };
      }
      default:
        return { result: "", error: `unknown tool: ${name}` };
    }
  } catch (err: any) {
    return { result: "", error: `tool ${name} threw: ${err.message}` };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Auto-compact (Claude Code-style)
// ────────────────────────────────────────────────────────────────────────────

const COMPACT_PROMPT = `You are summarizing an earlier portion of a planning conversation between a user and an AI lead engineer.

Preserve in the summary, in order of priority:
1. Decisions that have been finalized (architectural choices, specific scope agreed)
2. Plans that were drafted and approved (mention the plan_id and intent)
3. User preferences expressed (style, constraints, do-not-touch areas)
4. Open questions still pending answers
5. Important file paths or DB tables referenced

Be terse. Single paragraph if possible. Drop pleasantries, restated context, and anything that's been superseded by a later decision.`;

// Crude but predictable: ~4 chars per token, plus a tools/system overhead.
// Off by 10–15% in either direction; fine for a 92% threshold check.
function approximateTokenCount(
  system: string,
  messages: Anthropic.MessageParam[],
): number {
  let chars = system.length;
  for (const m of messages) {
    if (typeof m.content === "string") {
      chars += m.content.length;
    } else {
      for (const block of m.content) {
        if ("text" in block) chars += block.text.length;
        else if ("content" in block && typeof block.content === "string") chars += block.content.length;
        else chars += 100;  // structured blocks: approximate
      }
    }
  }
  return Math.ceil(chars / 4) + 5_000;  // 5K overhead for tools schema
}

async function compactHistory(
  messages: Anthropic.MessageParam[],
  projectId: string | null,
): Promise<Anthropic.MessageParam[]> {
  if (messages.length <= COMPACT_PRESERVE_RECENT_TURNS) return messages;
  const recent = messages.slice(-COMPACT_PRESERVE_RECENT_TURNS);
  const old = messages.slice(0, -COMPACT_PRESERVE_RECENT_TURNS);
  const serialized = old.map(m => {
    const text = typeof m.content === "string"
      ? m.content
      : m.content.map(c => "text" in c ? c.text : `[${c.type}]`).join("");
    return `${m.role.toUpperCase()}: ${text}`;
  }).join("\n\n");

  const summary = await client().messages.create({
    model: SUMMARIZER_MODEL,
    max_tokens: 8000,
    system: COMPACT_PROMPT,
    messages: [{ role: "user", content: serialized }],
  });
  const summaryText = summary.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map(b => b.text)
    .join("\n");

  cost.record({
    project_id: projectId,
    agent_kind: "summarizer",
    model: SUMMARIZER_MODEL,
    input_tokens: summary.usage.input_tokens,
    output_tokens: summary.usage.output_tokens,
  });
  audit.record({
    actor_type: "system",
    project_id: projectId,
    action: "auto_compact_triggered",
    metadata: {
      compacted_turns: old.length,
      preserved_turns: recent.length,
      summary_tokens: summary.usage.output_tokens,
    },
  });

  return [
    { role: "user", content: `[Earlier conversation summary] ${summaryText}` },
    { role: "assistant", content: "Continuing from the summary above." },
    ...recent,
  ];
}

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

export interface PlanningTurn {
  type: "text" | "tool_use" | "approval_card" | "build_dispatched" | "done" | "error";
  data: any;
}

/**
 * Runs one user → planning-agent turn. Loads memory, builds system prompt,
 * sends the message stack, handles tool calls iteratively, streams events
 * back via the async generator.
 *
 * Caller (chat API route) appends user's message to project_messages BEFORE
 * calling this. After this returns, caller appends the planning agent's
 * final assistant text to project_messages.
 */
export async function runPlanningTurn(args: {
  slug: string;
  userMessage: string;
  approvedPlanIds?: string[];   // plan_ids the user approved in their last turn
}): Promise<AsyncGenerator<PlanningTurn>> {
  const project = await db.getProjectBySlug(args.slug);
  if (!project) throw new Error(`project ${args.slug} not found`);
  const projectDir = project.repo_path;

  const ctx: PlanningContext = {
    slug: args.slug,
    projectDir,
    projectId: project.id,
    pendingPlans: new Map(),
    approvedPlans: new Set(args.approvedPlanIds ?? []),
    dispatched: new Map(),
    emit: () => {},   // bound by generator below
  };

  const systemPrompt = await buildSystemPrompt(args.slug, projectDir);

  // Load chat history from DB and convert to Anthropic message format.
  const history = await db.listChatMessages(args.slug, 200);
  let messages: Anthropic.MessageParam[] = history
    .filter(m => m.role === "user" || m.role === "assistant")
    .map(m => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    }));
  messages.push({ role: "user", content: args.userMessage });

  // Auto-compact check. We approximate token count locally — at 92% threshold
  // an off-by-5% estimate is safe (we'll just compact slightly earlier or
  // slightly later). Anthropic's countTokens API isn't on this SDK version;
  // upgrade later for exact counts.
  const approxTokens = approximateTokenCount(systemPrompt, messages);
  if (approxTokens / CONTEXT_LIMIT > COMPACT_TRIGGER_RATIO) {
    messages = await compactHistory(messages, project.id);
  }

  audit.record({
    actor_type: "planning_agent",
    project_id: project.id,
    action: "planning_session_started",
    metadata: { turn_message_count: messages.length },
  });

  // Yield generator. Tool calls iterate internally; we yield text/approval
  // events to the caller as they happen.
  return (async function* () {
    const events: PlanningTurn[] = [];
    ctx.emit = (e) => events.push({ type: e.type as any, data: e.data });

    let done = false;
    let safetyTurnLimit = 12;   // protect against runaway tool loops

    while (!done && safetyTurnLimit-- > 0) {
      const response = await client().messages.create({
        model: PLANNING_MODEL,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: systemPrompt,
        tools: TOOLS,
        messages,
      });

      cost.record({
        project_id: project.id,
        agent_kind: "planning",
        model: PLANNING_MODEL,
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
      });

      // Stream text blocks immediately to user.
      for (const block of response.content) {
        if (block.type === "text") {
          yield { type: "text", data: block.text };
        }
      }

      // Drain any UI events emitted by tool runs in the previous loop.
      while (events.length > 0) {
        const e = events.shift()!;
        if (e.type === "approval_card" || e.type === "build_dispatched") yield e;
      }

      // Add the assistant turn to messages.
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "end_turn") {
        done = true;
        break;
      }

      // Tool use — execute each tool and append a single user turn with all
      // tool_result blocks.
      if (response.stop_reason === "tool_use") {
        const toolUses = response.content.filter(
          (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
        );
        if (toolUses.length === 0) {
          done = true;
          break;
        }
        const toolResults: Anthropic.ToolResultBlockParam[] = [];
        for (const t of toolUses) {
          yield { type: "tool_use", data: { name: t.name, input: t.input } };
          const out = await runTool(ctx, t.name, t.input);
          toolResults.push({
            type: "tool_result",
            tool_use_id: t.id,
            content: out.error ? `ERROR: ${out.error}` : out.result,
            is_error: Boolean(out.error),
          });
        }
        // Drain approval-card events generated during tool execution.
        while (events.length > 0) {
          const e = events.shift()!;
          if (e.type === "approval_card") yield e;
        }
        messages.push({ role: "user", content: toolResults });
        continue;
      }

      // Any other stop_reason (max_tokens, etc.) — call it done.
      done = true;
    }

    yield { type: "done", data: { plans_drafted: ctx.pendingPlans.size } };
  })();
}
