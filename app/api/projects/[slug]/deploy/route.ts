// POST /api/projects/[slug]/deploy
//
// Enqueues a deploy-only run for an existing project. The builder daemon picks
// it up via the standard runs queue (status='approved'); the orchestrator's
// runBuild sees plan.kind === "deploy" and short-circuits to deployTenant()
// — skipping scaffold/agents/verifier and only resubmitting the per-tenant
// infra/cloudbuild.yaml.
//
// Used by both the first-time "Deploy" button and the "Redeploy" button on
// already-deployed projects. The two share one code path.

import { NextRequest, NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { runBuild } from "@/lib/orchestrator";
import { getActor, requireProjectAccess } from "@/lib/auth-context";

export async function POST(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  try {
    const actor = await getActor(req);
    if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const project = await db.getProjectBySlug(params.slug);
    if (!project) {
      return NextResponse.json({ error: "project not found" }, { status: 404 });
    }
    const access = await requireProjectAccess(actor, project.org_id);
    if (!access.ok) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    const runId = nanoid(12);
    const plan = {
      project_name: project.display_name,
      project_slug: project.slug,
      kind: "deploy",
      tickets: [],
    };

    await db.createRun({
      id: runId,
      slug: project.slug,
      prompt: `Deploy ${project.slug} to ${project.slug}.vedaa.io`,
      plan,
      project_id: project.id,
    });
    await db.setRunStatus(runId, "approved");

    // Local dev path: kick off in-process. Cloud builds are picked up by the
    // builder daemon polling Cloud SQL — no inline call needed.
    const buildMode = process.env.VEDAA_BUILD_MODE ?? "inline";
    if (buildMode === "inline") {
      runBuild({
        runId,
        slug: project.slug,
        projectName: project.display_name,
        tickets: [],
        kind: "deploy",
      }).catch((err) => {
        console.error(`Deploy ${runId} crashed:`, err);
      });
    }

    return NextResponse.json({ ok: true, runId });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
