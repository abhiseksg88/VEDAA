import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getActor, requireProjectAccess } from "@/lib/auth-context";

export async function GET(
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
    const runs = await db.listRunsForProject(project.id);
    return NextResponse.json({ project, runs });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
