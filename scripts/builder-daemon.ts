#!/usr/bin/env bun
// scripts/builder-daemon.ts
//
// Long-running worker that polls the control-plane DB for queued runs
// (status='approved') and executes them via the existing orchestrator.
//
// Designed for Phase 2 single-VM deployment: one daemon instance per VM,
// claims runs atomically via UPDATE...WHERE status='approved', has full
// local tooling (docker, uv, bun, claude CLI), works against a shared
// Cloud SQL Postgres database.
//
// Required env:
//   DATABASE_URL or DB_HOST+DB_USER+DB_PASSWORD+DB_NAME — points at Cloud SQL
//   ANTHROPIC_API_KEY — passed through to the agent SDK
//   FORGEOS_HOME       — typically /home/builder/Code/forgeos
//   FORGEOS_WORKSPACE_ROOT — typically /home/builder/Code/forgeos-projects
//
// Optional env:
//   VEDAA_BUILDER_ID   — name shown in logs (default: hostname)
//   VEDAA_POLL_MS      — poll interval (default 4000)

import { hostname } from "node:os";
import { db } from "../lib/db";
import { runBuild } from "../lib/orchestrator";

const BUILDER_ID = process.env.VEDAA_BUILDER_ID ?? hostname();
const POLL_MS = Number(process.env.VEDAA_POLL_MS ?? 4000);

interface QueuedRun {
  id: string;
  slug: string;
  prompt: string;
  plan_json: string;
  project_id: string | null;
}

let stopping = false;

function log(line: string) {
  // Daemon logs to stdout for journald; structured by [builder/<id>].
  console.log(`[builder/${BUILDER_ID}] ${new Date().toISOString()} ${line}`);
}

async function claimNextRun(): Promise<QueuedRun | null> {
  // Atomically claim: only one daemon should pick up a given run.
  // We use an UPDATE...RETURNING with a CTE to claim by oldest first.
  // (works on Postgres; SQLite path doesn't need this — single-process.)
  const pool = await getPgPool();
  const result = await pool.query<QueuedRun>(
    `UPDATE runs
     SET status = 'running', updated_at = $1
     WHERE id = (
       SELECT id FROM runs
       WHERE status = 'approved'
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, slug, prompt, plan_json, project_id`,
    [Date.now()],
  );
  return result.rows[0] ?? null;
}

// We import pg lazily so this script also runs on SQLite (local dev) without
// requiring a Postgres connection. SQLite mode just polls in-process and
// claims via a different code path.
async function getPgPool() {
  const { Pool } = await import("pg");
  // The same connection logic as lib/db-postgres.ts.
  if (
    process.env.DB_HOST &&
    process.env.DB_USER &&
    process.env.DB_PASSWORD &&
    process.env.DB_NAME
  ) {
    return new Pool({
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      ...(process.env.DB_PORT ? { port: Number(process.env.DB_PORT) } : {}),
      max: 4,
    });
  }
  if (process.env.DATABASE_URL) {
    return new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  }
  throw new Error("[builder] no DB_HOST or DATABASE_URL set");
}

async function executeRun(claimed: QueuedRun): Promise<void> {
  log(`claimed run=${claimed.id} slug=${claimed.slug}`);

  // Reconstruct the Plan from plan_json so we can pass tickets + kind to
  // runBuild. plan.kind === "deploy" tells the orchestrator to skip
  // scaffold/agents and only run the cloudbuild submission.
  let plan: { project_name?: string; tickets?: any[]; kind?: string };
  try {
    plan = JSON.parse(claimed.plan_json);
  } catch (err: any) {
    log(`run=${claimed.id} plan_json invalid: ${err.message}`);
    await markFailed(claimed.id, `invalid plan_json: ${err.message}`);
    return;
  }

  const projectName = plan.project_name ?? claimed.slug;
  const tickets = plan.tickets ?? [];

  try {
    await runBuild({
      runId: claimed.id,
      slug: claimed.slug,
      projectName,
      tickets,
      kind: plan.kind,
    });
    log(`run=${claimed.id} runBuild returned (orchestrator handles status updates)`);
  } catch (err: any) {
    log(`run=${claimed.id} runBuild threw: ${err.message ?? err}`);
    // runBuild's own catch path should already have marked failed + appended
    // a session entry. Belt-and-suspenders:
    await markFailed(claimed.id, err.message ?? String(err));
  }
}

async function markFailed(runId: string, reason: string): Promise<void> {
  try {
    await db.setRunStatus(runId, "failed");
    db.appendLog({
      run_id: runId,
      ticket_id: null,
      kind: "error",
      content: `[builder/${BUILDER_ID}] ${reason}`,
    });
  } catch (err: any) {
    log(`failed to mark run=${runId} failed: ${err.message ?? err}`);
  }
}

async function preflight(): Promise<boolean> {
  const { spawn } = await import("node:child_process");
  const checks: Array<{ name: string; cmd: string; args: string[] }> = [
    { name: "uv",     cmd: "uv",     args: ["--version"] },
    { name: "bun",    cmd: "bun",    args: ["--version"] },
    { name: "docker", cmd: "docker", args: ["info"] },
    { name: "claude", cmd: "claude", args: ["--version"] },
    { name: "gcloud", cmd: "gcloud", args: ["--version"] },
  ];
  let allOk = true;
  for (const c of checks) {
    const ok = await new Promise<boolean>((resolve) => {
      const p = spawn(c.cmd, c.args, { stdio: "ignore" });
      p.on("exit", (code) => resolve(code === 0));
      p.on("error", () => resolve(false));
      setTimeout(() => resolve(false), 5000);
    });
    log(`preflight: ${c.name} ${ok ? "✓" : "✗ MISSING"}`);
    if (!ok) allOk = false;
  }
  // Anthropic API quick liveness check
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 1, messages: [{ role: "user", content: "x" }] }),
      signal: AbortSignal.timeout(5000),
    });
    // 200 OK or 400 (still authenticated) both prove the key is valid.
    const ok = r.status === 200 || r.status === 400;
    log(`preflight: anthropic-api ${ok ? "✓" : `✗ HTTP ${r.status}`}`);
    if (!ok) allOk = false;
  } catch (err: any) {
    log(`preflight: anthropic-api ✗ ${err.message ?? err}`);
    allOk = false;
  }
  return allOk;
}

async function pollLoop(): Promise<void> {
  log("daemon started");
  log(`FORGEOS_HOME=${process.env.FORGEOS_HOME ?? "(default)"}`);
  log(`FORGEOS_WORKSPACE_ROOT=${process.env.FORGEOS_WORKSPACE_ROOT ?? "(default)"}`);
  log(`poll interval=${POLL_MS}ms`);

  const ok = await preflight();
  if (!ok) {
    log("preflight FAILED — daemon will keep polling but builds will likely fail. Fix tooling and restart.");
  } else {
    log("preflight OK — all tools available");
  }

  while (!stopping) {
    try {
      const claimed = await claimNextRun();
      if (claimed) {
        // Execute serially. Phase 2 = one builder, one concurrent run.
        // Phase 3 will add internal parallelism via the existing AgentPool.
        await executeRun(claimed);
        // Don't sleep — there might be more queued.
        continue;
      }
    } catch (err: any) {
      log(`poll error: ${err.message ?? err}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  log("daemon shutdown");
}

process.on("SIGTERM", () => {
  log("SIGTERM received, stopping after current run…");
  stopping = true;
});
process.on("SIGINT", () => {
  log("SIGINT received, stopping after current run…");
  stopping = true;
});

pollLoop().catch((err) => {
  log(`fatal: ${err?.stack ?? err}`);
  process.exit(1);
});
