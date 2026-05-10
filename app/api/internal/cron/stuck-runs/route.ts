// POST /api/internal/cron/stuck-runs
//
// Detects + force-fails stuck runs. Called by Cloud Scheduler every 5 min.
// Authenticated via VEDAA_INTERNAL_TOKEN bearer header (Cloud Scheduler injects).

import { NextRequest, NextResponse } from "next/server";
import { detectAndForceFailStuckRuns } from "@/lib/stuck-runs";

export async function POST(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!process.env.VEDAA_INTERNAL_TOKEN || token !== process.env.VEDAA_INTERNAL_TOKEN) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await detectAndForceFailStuckRuns();
    return NextResponse.json({ ok: true, ...result });
  } catch (err: any) {
    console.error("[cron/stuck-runs] failed:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
