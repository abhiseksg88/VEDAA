// app/api/projects/[slug]/chat/route.ts
//
// Chat endpoint for a project.
//
// GET — return chat history (last 200 messages).
// POST — append a user message, run the router agent to classify intent,
//        dispatch to the right handler.
//
// Slice A (this file):
//   - 'explain' intent: synchronous, calls lib/explain-agent.ts, returns
//     the assistant message inline.
//   - 'add' / 'fix' / 'debug': for now, persisted as a user message with
//     intent set, and the response says "this intent isn't wired yet —
//     coming in Slice B." A 503-equivalent so the UI can flag it cleanly.
//
// Slice B will:
//   - Stream the explain response via SSE
//   - Wire 'add' → kick off /api/build with a generated plan
//   - Wire 'fix' → spawn a single-file targeted edit agent session
//   - Wire 'debug' → read logs, summarize

import { NextRequest, NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { getActor, requireProjectAccess } from "@/lib/auth-context";
import { classifyIntent } from "@/lib/router-agent";
import { explain } from "@/lib/explain-agent";
import { generatePlan } from "@/lib/pm-agent";
import { runBuild } from "@/lib/orchestrator";

export async function GET(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  try {
    const actor = await getActor(req);
    if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const project = await db.getProjectBySlug(params.slug);
    if (!project) return NextResponse.json({ error: "project_not_found" }, { status: 404 });
    const access = await requireProjectAccess(actor, project.org_id);
    if (!access.ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });

    const messages = await db.listChatMessages(project.id);
    return NextResponse.json({ messages });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  try {
    const actor = await getActor(req);
    if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const body = (await req.json()) as { content?: string };
    const content = (body.content ?? "").trim();
    if (!content) return NextResponse.json({ error: "content is required" }, { status: 400 });
    if (content.length > 8000) return NextResponse.json({ error: "content too long (max 8000 chars)" }, { status: 400 });

    const project = await db.getProjectBySlug(params.slug);
    if (!project) return NextResponse.json({ error: "project_not_found" }, { status: 404 });
    const access = await requireProjectAccess(actor, project.org_id);
    if (!access.ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });

    // 1. Persist user message immediately.
    const userMsg = await db.appendChatMessage({
      id: nanoid(12),
      project_id: project.id,
      user_id: actor.user.id,
      role: "user",
      content,
    });

    // 2. Pull recent chat for the router + handler.
    const all = await db.listChatMessages(project.id);
    const prior = all.slice(0, -1); // exclude the just-appended user msg

    // 3. Read VEDAA.md for routing context (best-effort).
    let projectMemory: string | null = null;
    try {
      const fs = await import("node:fs/promises");
      const { join } = await import("node:path");
      projectMemory = await fs.readFile(join(project.repo_path, ".vedaa", "VEDAA.md"), "utf-8");
    } catch {
      projectMemory = null;
    }

    // 4. Classify intent.
    const decision = await classifyIntent({
      message: content,
      projectMemory,
      recentMessages: prior,
    });

    // Store the intent on the user message (post-hoc) for analytics + future routing.
    await db.updateChatMessage(userMsg.id, { intent: decision.intent });

    // 5. Dispatch.
    if (decision.intent === "explain") {
      const result = await explain({
        message: content,
        repoPath: project.repo_path,
        recentMessages: prior,
      });
      const assistantMsg = await db.appendChatMessage({
        id: nanoid(12),
        project_id: project.id,
        user_id: null,
        role: "assistant",
        intent: "explain",
        content: result.content,
        status: result.ok ? "complete" : "failed",
      });
      return NextResponse.json({
        userMessage: { ...userMsg, intent: decision.intent },
        decision,
        assistantMessage: assistantMsg,
        usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
      });
    }

    const buildMode = (process.env.VEDAA_BUILD_MODE ?? "inline").toLowerCase();
    if ((decision.intent === "add" || decision.intent === "fix") && buildMode === "off") {
      const stub = await db.appendChatMessage({
        id: nanoid(12),
        project_id: project.id,
        user_id: null,
        role: "assistant",
        intent: decision.intent,
        content: `That looks like an "${decision.intent}" — it would trigger a build, which this Vedaa instance has disabled. Run \`bun run dev\` on your Mac and try this from http://localhost:3000.`,
        status: "complete",
      });
      return NextResponse.json({
        userMessage: { ...userMsg, intent: decision.intent },
        decision,
        assistantMessage: stub,
        deferred: true,
      });
    }
    if (decision.intent === "add") {
      // Generate a plan from the chat message, but pin slug + display_name
      // to THIS project so the orchestrator reuses the existing repo
      // (skips scaffold) and lets the engineer agents iterate.
      try {
        const planRaw = await generatePlan(content);
        const plan = {
          ...planRaw,
          project_slug: project.slug,
          project_name: project.display_name,
        };

        const runId = nanoid(12);
        await db.createRun({
          id: runId,
          slug: project.slug,
          prompt: content,
          plan,
          project_id: project.id,
        });
        for (let i = 0; i < plan.tickets.length; i++) {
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

        // In queue mode, leave it for the builder daemon. In inline mode,
        // run it in-process here (local dev).
        if (buildMode === "inline") {
          runBuild({
            runId,
            slug: project.slug,
            projectName: project.display_name,
            tickets: plan.tickets,
          }).catch((err) => {
            console.error(`[chat→build] runId=${runId} crashed:`, err);
          });
        }

        const ticketSummary = plan.tickets.map((t) => `${t.kind}: ${t.title}`).join("; ");
        const assistantMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "add",
          content: `Building "${plan.summary}" — ${ticketSummary}. Watch progress in the build view; the preview will refresh when it's done.`,
          run_id: runId,
          status: "complete",
        });

        return NextResponse.json({
          userMessage: { ...userMsg, intent: decision.intent },
          decision,
          assistantMessage: assistantMsg,
          runId,
        });
      } catch (err: any) {
        const failMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "add",
          content: `Couldn't kick off the build: ${err.message ?? err}. Try rephrasing the request.`,
          status: "failed",
        });
        return NextResponse.json({
          userMessage: { ...userMsg, intent: decision.intent },
          decision,
          assistantMessage: failMsg,
          error: err.message ?? String(err),
        }, { status: 500 });
      }
    }

    if (decision.intent === "fix") {
      // Single-ticket "fix" run. No PM agent — the user's message IS the
      // ticket. Smaller blast radius than 'add'.
      try {
        const runId = nanoid(12);
        const planForRecord = {
          project_slug: project.slug,
          project_name: project.display_name,
          summary: `Fix: ${content.slice(0, 100)}`,
          tickets: [
            { kind: "fix" as const, title: content.slice(0, 80), description: content },
          ],
        };
        await db.createRun({
          id: runId,
          slug: project.slug,
          prompt: content,
          plan: planForRecord,
          project_id: project.id,
        });
        await db.createTicket({
          id: `${runId}-fix-0`,
          run_id: runId,
          kind: "fix",
          title: content.slice(0, 80),
          description: content,
          status: "pending",
          sequence: 0,
        });
        await db.setRunStatus(runId, "approved");

        if (buildMode === "inline") {
          runBuild({
            runId,
            slug: project.slug,
            projectName: project.display_name,
            tickets: planForRecord.tickets,
          }).catch((err) => {
            console.error(`[chat→fix] runId=${runId} crashed:`, err);
          });
        }

        const assistantMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "fix",
          content: `On it. Spinning up a fix agent — it'll inspect the relevant files, make the smallest correct change, and run tests. Watch progress in the build view.`,
          run_id: runId,
          status: "complete",
        });
        return NextResponse.json({
          userMessage: { ...userMsg, intent: decision.intent },
          decision,
          assistantMessage: assistantMsg,
          runId,
        });
      } catch (err: any) {
        const failMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "fix",
          content: `Couldn't start the fix: ${err.message ?? err}`,
          status: "failed",
        });
        return NextResponse.json({
          userMessage: { ...userMsg, intent: decision.intent },
          decision,
          assistantMessage: failMsg,
          error: err.message ?? String(err),
        }, { status: 500 });
      }
    }

    if (decision.intent === "debug") {
      // Read-only log summary. Pulls log_lines for the project's most
      // recent run and asks Claude to summarize what happened.
      try {
        const { summarizeRecentBuild } = await import("@/lib/debug-agent");
        const result = await summarizeRecentBuild({
          projectId: project.id,
          userQuestion: content,
        });
        const assistantMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "debug",
          content: result.content,
          run_id: result.runId,
          status: result.ok ? "complete" : "failed",
        });
        return NextResponse.json({
          userMessage: { ...userMsg, intent: decision.intent },
          decision,
          assistantMessage: assistantMsg,
          usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
        });
      } catch (err: any) {
        const failMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "debug",
          content: `Couldn't summarize logs: ${err.message ?? err}`,
          status: "failed",
        });
        return NextResponse.json({
          userMessage: { ...userMsg, intent: decision.intent },
          decision,
          assistantMessage: failMsg,
          error: err.message ?? String(err),
        }, { status: 500 });
      }
    }

    // Unknown intent fallback (shouldn't happen — router only emits the 4).
    const placeholder = await db.appendChatMessage({
      id: nanoid(12),
      project_id: project.id,
      user_id: null,
      role: "assistant",
      intent: decision.intent,
      content: `Unrecognized intent "${decision.intent}". Try rephrasing.`,
      status: "complete",
    });
    return NextResponse.json({
      userMessage: { ...userMsg, intent: decision.intent },
      decision,
      assistantMessage: placeholder,
      deferred: true,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? String(err) }, { status: 500 });
  }
}
