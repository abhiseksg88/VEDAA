import { NextRequest } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const runId = params.id;
  const cursor = parseInt(req.nextUrl.searchParams.get("after") ?? "0", 10);

  const stream = new ReadableStream({
    async start(controller) {
      let lastId = cursor;
      let active = true;

      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          active = false;
        }
      };

      // Send initial status snapshot
      const run = await db.getRun(runId);
      if (run) {
        send("status", { run, tickets: await db.listTickets(runId) });
      } else {
        send("error", { message: "Run not found" });
        controller.close();
        return;
      }

      // Send any logs already in the queue
      const initial = await db.getLogsAfter(runId, lastId, 200);
      for (const line of initial) {
        send("log", line);
        lastId = line.id;
      }

      // Poll for new logs every 500ms
      const poll = setInterval(async () => {
        if (!active) {
          clearInterval(poll);
          return;
        }
        const newLines = await db.getLogsAfter(runId, lastId, 100);
        for (const line of newLines) {
          send("log", line);
          lastId = line.id;
        }
        const currentRun = await db.getRun(runId);
        if (currentRun) {
          send("status", { run: currentRun, tickets: await db.listTickets(runId) });
          if (currentRun.status === "complete" || currentRun.status === "failed") {
            // Send a final flush, then keep polling for a bit so client gets last logs
            setTimeout(() => {
              clearInterval(poll);
              try { controller.close(); } catch {}
            }, 2000);
          }
        }
      }, 500);

      req.signal.addEventListener("abort", () => {
        active = false;
        clearInterval(poll);
        try { controller.close(); } catch {}
      });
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
