// lib/stuck-runs.ts
//
// Detects runs marked status='running' for longer than the threshold and
// force-marks them failed. Catches:
//   - Builder daemon crashed mid-build
//   - Run claimed but worker process killed before status update
//   - Network partition that prevented status write
//
// Hooked from /api/internal/cron/stuck-runs (called by Cloud Scheduler every 5 min).
// Idempotent — running it twice in a row is a no-op the second time.

import { db } from "./db";
import * as audit from "./audit";

export const STUCK_RUN_THRESHOLD_MS = 30 * 60 * 1000;   // 30 minutes

export async function detectAndForceFailStuckRuns(): Promise<{
  scanned: number;
  forceFailed: string[];
}> {
  const cutoff = Date.now() - STUCK_RUN_THRESHOLD_MS;
  const candidates = await db.listRuns(200);
  const forceFailed: string[] = [];

  for (const run of candidates) {
    if (run.status !== "running") continue;
    if (run.updated_at > cutoff) continue;       // updated recently — still alive
    await db.setRunStatus(run.id, "failed");
    db.appendLog({
      run_id: run.id,
      ticket_id: null,
      kind: "error",
      content: `[stuck-run] force-failed after ${Math.round((Date.now() - run.updated_at) / 60_000)} min idle`,
    });
    audit.record({
      actor_type: "system",
      action: "stuck_run_force_failed",
      resource_type: "run",
      resource_id: run.id,
      project_id: run.project_id,
      metadata: {
        slug: run.slug,
        idle_minutes: Math.round((Date.now() - run.updated_at) / 60_000),
        threshold_ms: STUCK_RUN_THRESHOLD_MS,
      },
    });
    forceFailed.push(run.id);
  }

  return { scanned: candidates.length, forceFailed };
}
