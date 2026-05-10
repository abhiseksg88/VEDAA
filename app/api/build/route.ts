import { NextRequest, NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { homedir } from "node:os";
import { join } from "node:path";
import { db } from "@/lib/db";
import { runBuild } from "@/lib/orchestrator";
import { getActor, requireProjectAccess } from "@/lib/auth-context";
import type { Plan } from "@/lib/pm-agent";

export async function POST(req: NextRequest) {
  try {
    const actor = await getActor(req);
    if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    // VEDAA_BUILD_MODE controls who actually runs the orchestrator:
    //   inline (default) — runBuild() is called in-process. Local dev,
    //                      where the Mac has docker/uv/bun/claude available.
    //   queue            — write the run as status='approved' and return
    //                      runId. A separate builder daemon (Phase 2 GCE
    //                      VM via scripts/builder-daemon.ts) polls and
    //                      executes. Cloud Run uses this.
    //   off              — return 501 with a hint. For deployments where
    //                      no builder is reachable yet.
    const buildMode = (process.env.VEDAA_BUILD_MODE ?? "inline").toLowerCase();
    if (buildMode === "off") {
      return NextResponse.json(
        {
          error: "Builds aren't enabled on this Vedaa instance.",
          hint: "Run `bun run dev` on your Mac and use http://localhost:3000.",
        },
        { status: 501 },
      );
    }

    const { prompt, plan } = (await req.json()) as { prompt: string; plan: Plan };

    if (!plan || !plan.project_slug || !plan.tickets) {
      return NextResponse.json({ error: "plan is required" }, { status: 400 });
    }

    // If a project with this slug already exists, it must belong to the
    // actor's active org. Otherwise we'd silently let a different org's
    // build pipeline write into an existing project.
    const existingProject = await db.getProjectBySlug(plan.project_slug);
    if (existingProject) {
      const access = await requireProjectAccess(actor, existingProject.org_id);
      if (!access.ok) {
        return NextResponse.json({ error: "forbidden: project belongs to a different org" }, { status: 403 });
      }
    }

    // V1.6 slice: find or create the project for this slug, then link the run.
    // This means starting a fresh build with the same slug as an existing project
    // adds a new run to that project, rather than orphaning it.
    const repoPath = join(homedir(), "Code", "forgeos-projects", plan.project_slug);
    const project = await db.findOrCreateProject({
      slug: plan.project_slug,
      display_name: plan.project_name,
      initial_prompt: prompt,
      repo_path: repoPath,
      org_id: actor.org.id,
    });

    const runId = nanoid(12);
    await db.createRun({
      id: runId,
      slug: plan.project_slug,
      prompt,
      plan,
      project_id: project.id,
    });

    // Insert tickets in DB (sequence preserved from plan order)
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

    if (buildMode === "inline") {
      // Local dev path: kick off in-process.
      runBuild({
        runId,
        slug: plan.project_slug,
        projectName: plan.project_name,
        tickets: plan.tickets,
      }).catch((err) => {
        console.error(`Build ${runId} crashed:`, err);
      });
    }
    // queue mode: leave status='approved'; the builder daemon picks it up.

    return NextResponse.json({ runId, slug: plan.project_slug, projectId: project.id, mode: buildMode });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
