// app/api/projects/[slug]/chat/stream/route.ts
//
// SSE streaming variant of the chat endpoint, scoped to the 'explain' intent.
//
// Why a separate route: 'add', 'fix', and 'debug' all return JSON-shaped
// payloads (with run_id where relevant) and don't benefit from token-by-token
// streaming. 'explain' is the one where streaming dramatically improves the
// felt experience — first byte at <1s instead of waiting for the whole answer.
//
// Flow:
//   1. classify intent (same router-agent as POST /chat)
//   2. if explain: stream tokens via SSE (kind=delta), then a final
//      assistant_message event with the persisted DB row
//   3. if NOT explain: emit a single event {kind: 'redirect'} telling the
//      client to fall back to the regular POST endpoint. Client handles.
//
// SSE events emitted:
//   - intent      { intent, reason, confidence }
//   - delta       { text }                      (only for explain)
//   - assistant_message { message, usage }      (only for explain, on close)
//   - redirect    { intent }                    (non-explain — UI re-POSTs)
//   - error       { message }
//   - done

import { NextRequest } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { getActor, requireProjectAccess } from "@/lib/auth-context";
import { classifyIntent } from "@/lib/router-agent";
import { explainStream } from "@/lib/explain-agent";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  const actor = await getActor(req);
  if (!actor) return new Response("unauthorized", { status: 401 });

  const body = (await req.json()) as { content?: string };
  const content = (body.content ?? "").trim();
  if (!content) return new Response("content required", { status: 400 });
  if (content.length > 8000) return new Response("content too long", { status: 400 });

  const project = await db.getProjectBySlug(params.slug);
  if (!project) return new Response("project_not_found", { status: 404 });
  const access = await requireProjectAccess(actor, project.org_id);
  if (!access.ok) return new Response("forbidden", { status: 403 });

  // Persist user message immediately.
  const userMsg = await db.appendChatMessage({
    id: nanoid(12),
    project_id: project.id,
    user_id: actor.user.id,
    role: "user",
    content,
  });

  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* client disconnected */
        }
      };

      try {
        // Classify intent.
        const all = await db.listChatMessages(project.id);
        const prior = all.filter((m) => m.id !== userMsg.id);

        let projectMemory: string | null = null;
        try {
          const fs = await import("node:fs/promises");
          const { join } = await import("node:path");
          projectMemory = await fs.readFile(
            join(project.repo_path, ".vedaa", "VEDAA.md"),
            "utf-8",
          );
        } catch {
          projectMemory = null;
        }

        const decision = await classifyIntent({
          message: content,
          projectMemory,
          recentMessages: prior,
        });
        await db.updateChatMessage(userMsg.id, { intent: decision.intent });
        send("intent", decision);

        if (decision.intent !== "explain") {
          // Tell the client to re-POST to the JSON endpoint, which handles
          // the non-streamy intents. Avoids duplicating their logic here.
          send("redirect", { intent: decision.intent });
          send("done", {});
          controller.close();
          return;
        }

        // Stream the explain answer. Buffer assembles concurrently.
        const result = await explainStream({
          message: content,
          repoPath: project.repo_path,
          recentMessages: prior,
          onDelta: (text) => send("delta", { text }),
        });

        // Persist the assistant message with the final assembled content.
        const assistantMsg = await db.appendChatMessage({
          id: nanoid(12),
          project_id: project.id,
          user_id: null,
          role: "assistant",
          intent: "explain",
          content: result.content,
          status: result.ok ? "complete" : "failed",
        });
        send("assistant_message", {
          message: assistantMsg,
          usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
        });
        send("done", {});
        controller.close();
      } catch (err: any) {
        send("error", { message: err.message ?? String(err) });
        try { controller.close(); } catch {}
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
