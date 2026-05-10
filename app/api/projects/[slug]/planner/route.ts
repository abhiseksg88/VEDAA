// POST /api/projects/[slug]/planner
//
// Single-turn endpoint for the Planning Agent.
// Body:  { message: string, approved_plan_ids?: string[] }
// Returns: SSE stream with events:
//   { type: "text", data: string }                     — assistant text chunk
//   { type: "tool_use", data: { name, input } }        — tool invocation (audit hint)
//   { type: "approval_card", data: { plan_id, message, plan } }
//   { type: "done", data: { plans_drafted: number } }
//   { type: "error", data: string }
//
// The client persists user message + final assistant text via the chat API.
// This route just runs one Planning Agent turn.

import { NextRequest } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { runPlanningTurn } from "@/lib/planning-agent";
import { getActor, requireProjectAccess } from "@/lib/auth-context";

export async function POST(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  const actor = await getActor(req);
  if (!actor) return new Response("Unauthorized", { status: 401 });

  const project = await db.getProjectBySlug(params.slug);
  if (!project) return new Response("Project not found", { status: 404 });
  const access = await requireProjectAccess(actor, project.org_id);
  if (!access.ok) return new Response("Forbidden", { status: 403 });

  const body = await req.json().catch(() => ({}));
  const userMessage = String(body.message ?? "").trim();
  if (!userMessage) return new Response("message required", { status: 400 });
  const approvedPlanIds: string[] = Array.isArray(body.approved_plan_ids) ? body.approved_plan_ids : [];

  // Persist the user's message so it shows in the chat thread + planning
  // memory loads it on next turn.
  await db.appendChatMessage({
    id: nanoid(12),
    project_id: project.id,
    user_id: actor.user.id,
    role: "user",
    content: userMessage,
    intent: null,
    status: "complete",
  });

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (event: any) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      let assistantBuffer = "";
      try {
        const turn = await runPlanningTurn({
          slug: params.slug,
          userMessage,
          approvedPlanIds,
        });
        for await (const event of turn) {
          send(event);
          if (event.type === "text") assistantBuffer += event.data;
        }
      } catch (err: any) {
        console.error("[planner] turn failed:", err);
        send({ type: "error", data: err.message });
      } finally {
        // Persist the final assistant text so it's part of the thread.
        if (assistantBuffer.length > 0) {
          await db.appendChatMessage({
            id: nanoid(12),
            project_id: project.id,
            user_id: null,
            role: "assistant",
            content: assistantBuffer,
            intent: null,
            status: "complete",
          });
        }
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}
