// GET /api/admin/cost?slug=<slug>
// Returns per-agent cost breakdown for a project, gated to project members.

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getActor, requireProjectAccess } from "@/lib/auth-context";

export async function GET(req: NextRequest) {
  const actor = await getActor(req);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const slug = req.nextUrl.searchParams.get("slug");
  if (!slug) return NextResponse.json({ error: "slug required" }, { status: 400 });

  const project = await db.getProjectBySlug(slug);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });
  const access = await requireProjectAccess(actor, project.org_id);
  if (!access.ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const summary = await db.summarizeProjectCost(project.id);
  return NextResponse.json({ project: { slug, name: project.display_name }, ...summary });
}
