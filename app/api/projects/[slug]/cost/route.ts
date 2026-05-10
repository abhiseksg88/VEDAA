// GET /api/projects/[slug]/cost
//
// Returns aggregated cost stats for a project. Read-only.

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

  const summary = await db.summarizeProjectCost(project.id);
  return NextResponse.json(summary);
}
