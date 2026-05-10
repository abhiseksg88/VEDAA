import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { startProjectSession } from "@/lib/project-runtime";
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

    // Don't await — start the session in the background. Client polls /status.
    // The fire-and-forget pattern matches how /api/build/route.ts kicks off builds.
    startProjectSession({
      slug: project.slug,
      repoPath: project.repo_path,
    }).catch((err) => {
      console.error(`Failed to start session for ${project.slug}:`, err);
    });

    return NextResponse.json({ ok: true, slug: project.slug });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
