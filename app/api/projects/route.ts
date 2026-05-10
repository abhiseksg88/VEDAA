import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getActor } from "@/lib/auth-context";

export async function GET(req: NextRequest) {
  try {
    const actor = await getActor(req);
    if (!actor) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    // Filter to projects in the actor's active org. Legacy projects with a
    // null org_id are excluded (they should have been backfilled during DB init).
    const all = await db.listProjectsWithStats();
    const projects = all.filter((p) => p.org_id === actor.org.id);
    return NextResponse.json({ projects, org: actor.org, user: actor.user });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
