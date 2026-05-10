// GET /api/projects/[slug]/runs
//
// Lists runs for a project with their current status + tickets. Polled by
// PlannerTab's CurrentBuildBanner so users coming back to a project mid-build
// see what's happening without having to navigate to /build/[id].

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getActor, requireProjectAccess } from "@/lib/auth-context";

export async function GET(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  const actor = await getActor(req);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const project = await db.getProjectBySlug(params.slug);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });
  const access = await requireProjectAccess(actor, project.org_id);
  if (!access.ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const runs = await db.listRunsForProject(project.id);
  // Limit to last 10. For each, attach current ticket statuses (cheap, this
  // table is small per-run).
  const top = runs.slice(0, 10);
  const enriched = await Promise.all(
    top.map(async (r) => {
      const tickets = await db.listTickets(r.id);
      return {
        id: r.id,
        slug: r.slug,
        status: r.status,
        prompt: r.prompt.slice(0, 200),
        created_at: r.created_at,
        updated_at: r.updated_at,
        tickets: tickets.map((t) => ({
          id: t.id,
          kind: t.kind,
          title: t.title,
          status: t.status,
          sequence: t.sequence,
        })),
      };
    }),
  );
  return NextResponse.json({ runs: enriched });
}
