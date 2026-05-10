// GET /api/admin/audit?slug=<slug>&limit=<n>
// Returns the last N audit events for a project (or platform-wide if no slug).

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getActor, requireProjectAccess } from "@/lib/auth-context";

export async function GET(req: NextRequest) {
  const actor = await getActor(req);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const slug = req.nextUrl.searchParams.get("slug");
  const limitParam = parseInt(req.nextUrl.searchParams.get("limit") ?? "100", 10);
  const limit = Math.min(Math.max(limitParam, 1), 500);

  let projectId: string | null = null;
  if (slug) {
    const project = await db.getProjectBySlug(slug);
    if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });
    const access = await requireProjectAccess(actor, project.org_id);
    if (!access.ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    projectId = project.id;
  }
  // No slug = platform-wide; only allow project owners (best-effort gate; tighten later).
  // For now we just require an authenticated user.

  const events = await db.listAuditEvents(projectId, limit);
  return NextResponse.json({ events });
}
