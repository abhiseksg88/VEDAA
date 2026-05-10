// lib/orchestrator.ts
//
// The thing that actually runs a build end-to-end:
//   1. Scaffold the project
//   2. Start uvicorn for the project's backend
//   3. Run Backend agent
//   4. Run Frontend agent (orchestrator regenerates types between)
//   5. Start vite for the project's frontend
//   6. Mark run complete
//
// Logs everything to db.appendLog. Updates ticket statuses.
// Long-running uvicorn and vite stay running so the preview iframe works.

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { db } from "./db";
import type { Plan, Ticket as PMTicket } from "./pm-agent";
import { spawnTracked, spawnDetached, killProcsByLabel } from "./processes";
import { spawn } from "node:child_process";

// Force-kill anything listening on Vedaa's reserved tenant-runtime ports
// before spawning a fresh stack. Catches leaked uvicorn/vite from prior
// builds whose tracked-process map entry didn't survive (e.g. Next.js HMR
// reloaded the orchestrator module mid-build, orphaning children).
// Aggressively free :8000 and :5173 before a fresh build. Why this is harder
// than `lsof | kill`: a stale uvicorn from the *previous* tenant build can
// outlive its own runBuild scope (orphaned by Next.js HMR or daemon restart),
// and lsof sometimes can't see it across short windows. We layer:
//   1. fuser -k -9 — kills regardless of process owner, more reliable than lsof
//   2. pkill -f — pattern-matches uvicorn/vite command lines (defence in depth)
//   3. lsof | kill -9 — covers anything fuser/pkill missed
//   4. ss-poll — wait until port is *actually* free; fail loudly if not
//
// Stale uvicorn on :8000 caused the most subtle bug we've hit: the new build's
// `bun run gen:api` would hit the OLD project's uvicorn and get its schema,
// causing the frontend agent to generate code for the wrong API. Worth being
// aggressive about prevention.
async function freeReservedPorts(emit: (line: string) => void): Promise<void> {
  emit("[ports] clearing :8000 :5173 holders…");
  const cleanupCmd = [
    // fuser kills any process holding the port, regardless of owner
    "fuser -k -9 8000/tcp 2>/dev/null || true",
    "fuser -k -9 5173/tcp 2>/dev/null || true",
    // pkill on common command-line patterns of leaked tenant runtimes
    "pkill -9 -f 'uvicorn src.main:app' 2>/dev/null || true",
    "pkill -9 -f 'bun run dev' 2>/dev/null || true",
    "pkill -9 -f 'vite' 2>/dev/null || true",
    // Belt-and-suspenders: lsof method as a final pass
    "lsof -ti :8000,5173 2>/dev/null | xargs -r kill -9 2>/dev/null || true",
  ].join(" ; ");
  await new Promise<void>((resolve) => {
    const p = spawn("sh", ["-c", cleanupCmd], { stdio: "ignore" });
    p.on("exit", () => resolve());
    p.on("error", () => resolve());
    setTimeout(() => resolve(), 5000);
  });

  // Poll until both ports are actually free. SO_REUSEADDR + TIME_WAIT means
  // the OS may take a second to release the socket after the holder dies.
  // Cap at 10s — if the port's still bound, throw a clear error rather than
  // silently letting uvicorn fail to bind later.
  const portIsFree = async (port: number): Promise<boolean> => {
    return new Promise((resolve) => {
      const p = spawn("sh", ["-c", `ss -lnt | awk '{print $4}' | grep -q ':${port}$' && exit 1 || exit 0`]);
      p.on("exit", (code) => resolve(code === 0));
      p.on("error", () => resolve(true)); // ss missing → assume free, don't block
      setTimeout(() => resolve(false), 1000);
    });
  };
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    const [p8, p5] = await Promise.all([portIsFree(8000), portIsFree(5173)]);
    if (p8 && p5) {
      emit("[ports] :8000 and :5173 confirmed free");
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  // 10s elapsed and a port is still bound — surface this loudly. Otherwise
  // the build silently uses a leaked port's schema (the bug we just hit).
  throw new Error(
    "[ports] could not free :8000 and/or :5173 within 10s — a stale uvicorn/vite is holding them. " +
    "Check builder VM with `ss -lntp | grep -E ':(8000|5173) '` and kill manually.",
  );
}
import {
  writeProjectMemory,
  appendSessionOnly,
  inferDomain,
  type MemorySessionEntry,
} from "./memory";
import { runVerifier, runSmokeCheck } from "./verifier";
import { runAgentSession, type AgentName } from "./agent-session";
import { AgentPool, AgentPoolExhaustedError } from "./agent-pool";
import { provisionTenantDb, dropTenantDb, tenantBuildUrl, tenantDbName } from "./tenant-db";
import { rm } from "node:fs/promises";
import * as audit from "./audit";
import { canDeployStandardTier } from "./compliance";
import { snapshotProjectFiles, checkDiffGuard, regenerateCodebaseIndex } from "./incremental-helpers";

const FORGEOS_HOME = process.env.FORGEOS_HOME ?? join(homedir(), "Code", "forgeos");
const PROJECTS_ROOT = process.env.FORGEOS_WORKSPACE_ROOT ?? join(homedir(), "Code", "forgeos-projects");

/**
 * Submits the per-tenant infra/cloudbuild.yaml to deploy api → Cloud Run + web → Netlify.
 * Returns { ok, exitCode, url } so callers can decide what to log. Used both
 * during auto-deploy (inline at end of runBuild) and from the manual Deploy
 * endpoint (POST /api/projects/[slug]/deploy).
 *
 * Pre-conditions:
 *   - projectDir exists with infra/cloudbuild.yaml (scaffold ran)
 *   - VEDAA_TENANT_CLOUDSQL_CONNECTION set in env
 *   - The tenant's `tenant_<slug>` DB has been provisioned and migrated
 */
export async function deployTenant(args: {
  runId: string;
  slug: string;
  projectDir: string;
  emit: (kind: "info" | "error", content: string) => void;
}): Promise<{ ok: boolean; exitCode: number }> {
  const { runId, slug, projectDir, emit } = args;
  const cloudsqlConn = process.env.VEDAA_TENANT_CLOUDSQL_CONNECTION;
  if (!cloudsqlConn) {
    emit("error", "[deploy] VEDAA_TENANT_CLOUDSQL_CONNECTION not set — cannot deploy without Cloud SQL wiring");
    return { ok: false, exitCode: -1 };
  }
  // PHI tier guard — refuse standard-tier deploy for PHI projects.
  const runForCompliance = await db.getRun(runId);
  const compliance = await canDeployStandardTier(runForCompliance?.project_id ?? null);
  if (!compliance.ok) {
    emit("error", `[deploy] BLOCKED by compliance: ${compliance.reason}`);
    return { ok: false, exitCode: -2 };
  }

  emit("info", `[deploy] submitting infra/cloudbuild.yaml — tenant will go live at https://${slug}.vedaa.io`);
  audit.record({
    actor_type: "system",
    actor_id: runId,
    action: "deploy_dispatched",
    resource_type: "run",
    resource_id: runId,
    metadata: { slug, target_url: `https://${slug}.vedaa.io` },
  });
  const result = await spawnTracked({
    runId,
    label: "cloud-deploy",
    cmd: "gcloud",
    args: [
      "builds", "submit",
      "--config=infra/cloudbuild.yaml",
      `--substitutions=SHORT_SHA=run-${runId},_SLUG=${slug},_DB_NAME=${tenantDbName(slug)},_CLOUDSQL_CONNECTION=${cloudsqlConn}`,
      "--project=careplix-devos",
      ".",
    ],
    cwd: projectDir,
  });
  if (result.exitCode !== 0) {
    emit("error", `[deploy] cloudbuild failed (exit ${result.exitCode}). Click Redeploy to retry.`);
    audit.record({
      actor_type: "system",
      actor_id: runId,
      action: "deploy_failed",
      resource_type: "run",
      resource_id: runId,
      metadata: { slug, exit_code: result.exitCode },
    });
    return { ok: false, exitCode: result.exitCode };
  }
  emit("info", `[deploy] ✓ live at https://${slug}.vedaa.io (DNS+SSL via Netlify settles in ~30s)`);
  audit.record({
    actor_type: "system",
    actor_id: runId,
    action: "deploy_succeeded",
    resource_type: "run",
    resource_id: runId,
    metadata: { slug, live_url: `https://${slug}.vedaa.io` },
  });
  return { ok: true, exitCode: 0 };
}

export async function runBuild(args: { runId: string; slug: string; projectName: string; tickets: PMTicket[]; kind?: string }): Promise<void> {
  const { runId, slug, projectName, tickets } = args;
  let kind = args.kind;
  const projectDir = join(PROJECTS_ROOT, slug);
  const startedAt = Date.now();

  // Deploy-only run: triggered by POST /api/projects/[slug]/deploy. Skips
  // scaffold + agents + verifier; just resubmits the per-tenant cloudbuild
  // against the existing project dir on the builder VM. Used for both first-
  // time Deploy and Redeploy.
  if (kind === "deploy") {
    await db.setRunStatus(runId, "running");
    if (!existsSync(projectDir)) {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "error", content: `[deploy] project dir ${projectDir} missing — run a full build first` });
      await db.setRunStatus(runId, "failed");
      return;
    }
    const result = await deployTenant({
      runId,
      slug,
      projectDir,
      emit: (k, content) => db.appendLog({ run_id: runId, ticket_id: null, kind: k, content }),
    });
    await db.setRunStatus(runId, result.ok ? "complete" : "failed");
    return;
  }

  // ── kind="add" — incremental build (Planning Agent dispatched) ─────────
  // Skip scaffold + DB wipe. Run alembic upgrade (Planning Agent guarantees
  // additive changes via schema_changes guardrail). Builder agents work in
  // the existing tree, scoped to the approved plan's `scope` and respecting
  // `do_not_touch`. Memory injection in agent-session.ts gives them full
  // context of prior decisions.
  if (kind === "add") {
    // Initial planner-driven build: project dir doesn't exist yet because
    // /api/planner/init only creates the DB row, not the scaffold. Fall
    // through to the regular scaffold+build path (kind=undefined).
    if (!existsSync(projectDir)) {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `[add] no project dir yet — falling through to initial scaffold + build` });
      kind = undefined;
      // (Fall through to the V2 runtime block below — same flow as a fresh build.)
    }
  }
  if (kind === "add") {
    await db.setRunStatus(runId, "running");
    const _runAdd = await db.getRun(runId);
    audit.record({
      actor_type: "system",
      actor_id: runId,
      project_id: _runAdd?.project_id ?? null,
      action: "incremental_build_started",
      resource_type: "run",
      resource_id: runId,
      metadata: { slug, ticket_count: tickets.length, kind: "add" },
    });

    await freeReservedPorts((line) =>
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: line }),
    );

    // Snapshot project files BEFORE the build so the diff guard can detect
    // out-of-scope edits. Stored as path → mtime map.
    const preBuildSnapshot = await snapshotProjectFiles(projectDir);

    // Run alembic upgrade against the existing tenant DB (additive migrations only).
    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "[add] running alembic upgrade (additive)…" });
    const alembicAdd = await spawnTracked({
      runId,
      label: "alembic-add",
      cmd: "uv",
      args: ["run", "alembic", "upgrade", "head"],
      cwd: join(projectDir, "api"),
    });
    if (alembicAdd.exitCode !== 0) {
      audit.record({
        actor_type: "system", actor_id: runId, project_id: _runAdd?.project_id ?? null,
        action: "build_failed", resource_type: "run", resource_id: runId,
        metadata: { slug, kind: "add", step: "alembic", exit_code: alembicAdd.exitCode },
      });
      await db.setRunStatus(runId, "failed");
      return;
    }

    // Restart uvicorn so /openapi.json reflects any pre-existing routes.
    spawnDetached({ runId, label: "uvicorn", cmd: "uv",
      args: ["run", "uvicorn", "src.main:app", "--port", "8000"],
      cwd: join(projectDir, "api") });
    for (let i = 0; i < 30; i++) {
      try { const r = await fetch("http://localhost:8000/healthz"); if (r.ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }

    // Run builder agents on planning-agent's tickets. Each agent inherits
    // project memory + the scope/do_not_touch hooks via CONTEXT.md.
    const agentPool = new AgentPool({ maxConcurrent: 4, maxTotalAgents: 12 });
    const dbTickets = await db.listTickets(runId);
    for (const ticket of dbTickets) {
      if (ticket.kind === "verifier") continue;
      if (!["backend", "frontend", "fix"].includes(ticket.kind)) continue;
      await db.setTicketStatus(ticket.id, "running");
      try {
        const result = await agentPool.run(() =>
          runAgentSession({
            agentName: ticket.kind as AgentName,
            projectDir,
            ticketId: ticket.id,
            ticketDescription: ticket.description,
            projectId: _runAdd?.project_id ?? null,
            runId,
            emit: (k, content) => db.appendLog({ run_id: runId, ticket_id: ticket.id, kind: k, content }),
          }),
        );
        if (!result.ok) {
          await db.setTicketStatus(ticket.id, "failed", { tokens_in: result.inputTokens, tokens_out: result.outputTokens });
          throw new Error(`${ticket.kind} agent failed: ${result.errorMessage ?? "unknown"}`);
        }
        await db.setTicketStatus(ticket.id, "complete", { tokens_in: result.inputTokens, tokens_out: result.outputTokens });
      } catch (err: any) {
        db.appendLog({ run_id: runId, ticket_id: ticket.id, kind: "error", content: err.message });
        await db.setRunStatus(runId, "failed");
        return;
      }
    }

    // Diff guard: ensure agents didn't touch files outside planning-agent's scope.
    try {
      const planJson = JSON.parse(_runAdd?.plan_json ?? "{}");
      const scope: string[] = Array.isArray(planJson.planning_scope) ? planJson.planning_scope : [];
      const doNotTouch: string[] = Array.isArray(planJson.do_not_touch) ? planJson.do_not_touch : [];
      const diffWarnings = await checkDiffGuard(projectDir, preBuildSnapshot, scope, doNotTouch);
      if (diffWarnings.length > 0) {
        for (const w of diffWarnings) {
          db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `[diff-guard] ${w}` });
        }
      }
    } catch (err: any) {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `[diff-guard] skipped: ${err.message}` });
    }

    // Refresh codebase-index.md so memory stays in sync with reality.
    try {
      await regenerateCodebaseIndex(projectDir, slug);
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "[memory] codebase-index.md refreshed" });
    } catch { /* best-effort */ }

    // Auto-deploy after successful incremental build.
    let deployState: "skipped" | "ok" | "failed" = "skipped";
    if (process.env.VEDAA_AUTO_DEPLOY === "1") {
      const result = await deployTenant({
        runId, slug, projectDir,
        emit: (k, content) => db.appendLog({ run_id: runId, ticket_id: null, kind: k, content }),
      });
      deployState = result.ok ? "ok" : "failed";
    }

    await db.setRunStatus(runId, "complete");
    audit.record({
      actor_type: "system", actor_id: runId, project_id: _runAdd?.project_id ?? null,
      action: "incremental_build_completed", resource_type: "run", resource_id: runId,
      metadata: { slug, deploy_state: deployState, duration_ms: Date.now() - startedAt },
    });
    return;
  }

  // V2 runtime: per-build agent pool. Caps simultaneous Anthropic calls and
  // total agents spawned. spawn_agent (next slice) will share this pool.
  const agentPool = new AgentPool({ maxConcurrent: 4, maxTotalAgents: 12 });

  await db.setRunStatus(runId, "running");

  // Audit: build started. Captures who/what/when for governance evidence.
  // project_id resolution is best-effort; missing project still records.
  const _runForAudit = await db.getRun(runId);
  audit.record({
    actor_type: "system",
    actor_id: runId,
    project_id: _runForAudit?.project_id ?? null,
    action: "build_started",
    resource_type: "run",
    resource_id: runId,
    metadata: { slug, projectName, ticket_count: tickets.length },
  });

  // Pre-flight: kill anything stale on our reserved ports. Runs even if the
  // project doesn't exist yet, so it's safe before scaffold.
  await freeReservedPorts((line) =>
    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: line }),
  );

  try {
    // ── Step 1: Scaffold (idempotent rebuild) ────────────────────────────
    // Every "Approve & Build" is treated as a clean rebuild: we wipe any
    // existing project dir on disk AND drop the tenant DB before scaffolding.
    // This guarantees that picking the same slug twice never lands in a stale
    // half-state (the platform problem we hit before — old src/config.py +
    // mismatched alembic revisions). Picking the SAME slug = SAME outcome,
    // every time, regardless of prior history.
    const scaffoldTicket = await db.createTicket({
      id: `${runId}-scaffold`,
      run_id: runId,
      kind: "scaffold",
      title: "Scaffolding project",
      description: `Creating ${slug} from warm-clinical template`,
      status: "pending",
      sequence: -1,
    });
    await db.setTicketStatus(scaffoldTicket.id, "running");

    if (existsSync(projectDir)) {
      db.appendLog({ run_id: runId, ticket_id: scaffoldTicket.id, kind: "info", content: `[reset] removing prior ${slug} project dir for clean rebuild` });
      await rm(projectDir, { recursive: true, force: true });
    }
    try {
      db.appendLog({ run_id: runId, ticket_id: scaffoldTicket.id, kind: "info", content: `[reset] dropping prior tenant DB ${tenantDbName(slug)} (idempotent)` });
      await dropTenantDb(slug);
    } catch (err: any) {
      // Drop failures are non-fatal — provisionTenantDb is idempotent and
      // CREATE DATABASE on an existing DB is a no-op there. Log and continue.
      db.appendLog({ run_id: runId, ticket_id: scaffoldTicket.id, kind: "info", content: `[reset] dropTenantDb soft-failed: ${err.message ?? err}` });
    }

    db.appendLog({ run_id: runId, ticket_id: scaffoldTicket.id, kind: "info", content: `Scaffolding ${slug}…` });
    const scaffoldResult = await spawnTracked({
      runId,
      ticketId: scaffoldTicket.id,
      label: "scaffold",
      cmd: "bash",
      args: [join(FORGEOS_HOME, "scripts", "scaffold.sh"), projectName, slug],
      env: {
        FORGEOS_HOME,
        FORGEOS_WORKSPACE_ROOT: PROJECTS_ROOT,
        FORGEOS_THEME: "warm-clinical",
      },
    });

    if (scaffoldResult.exitCode !== 0) {
      await db.setTicketStatus(scaffoldTicket.id, "failed");
      throw new Error(`Scaffold failed (exit ${scaffoldResult.exitCode})`);
    }
    await db.setTicketStatus(scaffoldTicket.id, "complete");

    // ── Step 2: Provision tenant DB on shared Cloud SQL + run alembic ────
    // Replaces the per-project Docker Postgres container. Each tenant gets
    // its own database (`tenant_<slug>`) inside the shared `vedaa-control`
    // Cloud SQL instance. See lib/tenant-db.ts for rationale.
    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `[db] provisioning tenant database ${tenantDbName(slug)} on shared Cloud SQL…` });
    const dbUrl = (() => {
      try {
        return tenantBuildUrl(slug);
      } catch (err: any) {
        throw new Error(
          `Tenant DB env missing: ${err.message}. The builder VM must have ` +
          `DB_HOST/DB_USER/DB_PASSWORD set (Cloud SQL Auth Proxy).`,
        );
      }
    })();
    try {
      await provisionTenantDb(slug);
    } catch (err: any) {
      throw new Error(`provisionTenantDb failed: ${err.message ?? err}`);
    }
    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `[db] tenant DB ready` });

    // Force-write api/.env with the build-time DATABASE_URL so alembic uses
    // the right tenant DB regardless of whatever scaffold.sh may have written.
    // The tenant's deployed Cloud Run service gets its DATABASE_URL set at
    // deploy time by infra/cloudbuild.yaml (Unix-socket form).
    await writeFile(
      join(projectDir, "api", ".env"),
      [
        `DATABASE_URL=${dbUrl}`,
        `CORS_ORIGINS=["http://localhost:5173"]`,
        `FIREBASE_PROJECT_ID=`,
        `ENVIRONMENT=dev`,
        ``,
      ].join("\n"),
      "utf-8",
    );

    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "Running migrations…" });
    const alembic = await spawnTracked({
      runId,
      label: "alembic",
      cmd: "uv",
      args: ["run", "alembic", "upgrade", "head"],
      cwd: join(projectDir, "api"),
    });
    if (alembic.exitCode !== 0) {
      throw new Error(`alembic upgrade failed (exit ${alembic.exitCode}). Check api/alembic/versions and DATABASE_URL.`);
    }

    // ── Step 3: Start uvicorn (detached, stays running) ──────────────────
    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "Starting uvicorn on :8000…" });
    spawnDetached({
      runId,
      label: "uvicorn",
      cmd: "uv",
      args: ["run", "uvicorn", "src.main:app", "--reload", "--port", "8000"],
      cwd: join(projectDir, "api"),
    });

    // Wait for uvicorn to come up
    let uvicornReady = false;
    for (let i = 0; i < 20; i++) {
      try {
        const res = await fetch("http://localhost:8000/healthz");
        if (res.ok) { uvicornReady = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!uvicornReady) {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "error", content: "Uvicorn failed to start within 10s" });
    }

    // ── Step 4: Run engineer agents ──────────────────────────────────────
    // Track whether we've completed any backend ticket since the last API
    // refresh. If yes, before the next frontend ticket runs we restart
    // uvicorn (so --reload misses don't leave stale routes) and regen
    // web/src/api/schema.d.ts so the frontend agent sees fresh types.
    let apiNeedsRefresh = false;

    for (const ticket of tickets) {
      const ticketRow = (await db.listTickets(runId)).find((t) => t.kind === ticket.kind && t.title === ticket.title);
      if (!ticketRow) continue; // shouldn't happen

      // Pre-frontend gate: if backend just finished, bounce uvicorn + regen schema.
      if (ticket.kind === "frontend" && apiNeedsRefresh) {
        db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "[refresh] bouncing uvicorn so --reload doesn't miss new routes…" });
        killProcsByLabel(runId, "uvicorn");
        await new Promise((r) => setTimeout(r, 1500));
        // Re-apply migrations in case backend agent generated new ones.
        await spawnTracked({
          runId, label: "alembic-refresh",
          cmd: "uv", args: ["run", "alembic", "upgrade", "head"],
          cwd: join(projectDir, "api"),
        });
        // Restart uvicorn (detached, no --reload this time — we just restarted it).
        spawnDetached({
          runId, label: "uvicorn",
          cmd: "uv", args: ["run", "uvicorn", "src.main:app", "--port", "8000"],
          cwd: join(projectDir, "api"),
        });
        // Wait for it to come up.
        let ready = false;
        for (let i = 0; i < 30; i++) {
          try {
            const r = await fetch("http://localhost:8000/healthz");
            if (r.ok) { ready = true; break; }
          } catch {}
          await new Promise((r) => setTimeout(r, 500));
        }
        if (!ready) {
          db.appendLog({ run_id: runId, ticket_id: null, kind: "error", content: "[refresh] uvicorn did not come back within 15s" });
        } else {
          db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "[refresh] uvicorn back up; regenerating openapi types…" });
          await spawnTracked({
            runId, label: "gen-api",
            cmd: "bun", args: ["run", "gen:api"],
            cwd: join(projectDir, "web"),
          });
          db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "[refresh] schema.d.ts regenerated" });
        }
        apiNeedsRefresh = false;
      }

      await db.setTicketStatus(ticketRow.id, "running");
      db.appendLog({ run_id: runId, ticket_id: ticketRow.id, kind: "info", content: `▸ ${ticket.kind} agent: ${ticket.title}` });

      // Verifier ticket: run the real verifier (pytest + bun build) inline.
      // Strict mode: any check failure marks the ticket failed and aborts
      // the build (consistent with how engineer-agent failures are handled).
      if (ticket.kind === "verifier") {
        const verifier = await runVerifier({ runId, ticketId: ticketRow.id, projectDir });
        if (!verifier.ok) {
          await db.setTicketStatus(ticketRow.id, "failed");
          throw new Error(`verifier failed: ${verifier.summary}`);
        }
        await db.setTicketStatus(ticketRow.id, "complete");
        continue;
      }

      // V2 runtime: in-process Claude Agent SDK call instead of spawning a
      // forgeos bun subprocess. Same Anthropic SDK + same prompts, just no
      // process hop — and a scoped .vedaa/tickets/<id>/ context dir is
      // created/read so future sub-agents inherit task state cleanly.
      if (ticket.kind === "backend" || ticket.kind === "frontend" || ticket.kind === "fix") {
        try {
          // Resolve project_id once for cost-ledger attribution. Cheap;
          // db.getRun is in-memory after the first call this run.
          const runForCost = await db.getRun(runId);
          const result = await agentPool.run(() =>
            runAgentSession({
              agentName: ticket.kind as AgentName,
              projectDir,
              ticketId: ticketRow.id,
              ticketDescription: ticket.description,
              projectId: runForCost?.project_id ?? null,
              runId,
              emit: (kind, content) => {
                db.appendLog({ run_id: runId, ticket_id: ticketRow.id, kind, content });
              },
            }),
          );
          if (!result.ok) {
            await db.setTicketStatus(ticketRow.id, "failed", {
              tokens_in: result.inputTokens,
              tokens_out: result.outputTokens,
            });
            throw new Error(`${ticket.kind} agent failed: ${result.errorMessage ?? "unknown error"}`);
          }
          await db.setTicketStatus(ticketRow.id, "complete", {
            tokens_in: result.inputTokens,
            tokens_out: result.outputTokens,
          });
          // After a backend ticket completes, the API surface may have
          // changed. Mark for refresh so the next frontend ticket sees
          // fresh routes.
          if (ticket.kind === "backend") {
            apiNeedsRefresh = true;
          }
        } catch (err) {
          if (err instanceof AgentPoolExhaustedError) {
            db.appendLog({ run_id: runId, ticket_id: ticketRow.id, kind: "error", content: err.message });
            await db.setTicketStatus(ticketRow.id, "failed");
          }
          throw err;
        }
        continue;
      }

      // Fallback: any other ticket kind we haven't moved to the V2 runtime
      // yet still uses the legacy subprocess hop.
      const result = await spawnTracked({
        runId,
        ticketId: ticketRow.id,
        label: `agent-${ticket.kind}`,
        cmd: "bun",
        args: ["run", join(FORGEOS_HOME, "orchestrator", "index.ts"), slug, ticket.description, "--agent", ticket.kind],
        env: { FORGEOS_HOME, FORGEOS_WORKSPACE_ROOT: PROJECTS_ROOT, FORGEOS_DB_PORT: "5433" },
      });

      if (result.exitCode !== 0) {
        await db.setTicketStatus(ticketRow.id, "failed", { tokens_in: result.tokensIn, tokens_out: result.tokensOut });
        throw new Error(`${ticket.kind} agent failed (exit ${result.exitCode})`);
      }
      await db.setTicketStatus(ticketRow.id, "complete", { tokens_in: result.tokensIn, tokens_out: result.tokensOut });
    }

    // ── Step 5: Start vite (detached, stays running) ─────────────────────
    db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: "Starting Vite on :5173…" });
    spawnDetached({
      runId,
      label: "vite",
      cmd: "bun",
      args: ["run", "dev"],
      cwd: join(projectDir, "web"),
    });

    // Give vite a few seconds to come up
    await new Promise((r) => setTimeout(r, 3000));

    // Best-effort liveness smoke against /healthz and /. Never fails the build.
    await runSmokeCheck({ runId });

    // ── Step 6: Cloud deploy (optional) ──────────────────────────────────
    // Auto-deploy is gated by VEDAA_AUTO_DEPLOY=1. With it OFF (the new default),
    // every build stops here and the user clicks "Deploy" in the UI to push to
    // <slug>.vedaa.io. The Deploy endpoint enqueues a kind:"deploy" run that
    // hits the same deployTenant() function below.
    let deployState: "skipped" | "ok" | "failed" = "skipped";
    if (process.env.VEDAA_AUTO_DEPLOY === "1") {
      const result = await deployTenant({
        runId,
        slug,
        projectDir,
        emit: (k, content) => db.appendLog({ run_id: runId, ticket_id: null, kind: k, content }),
      });
      deployState = result.ok ? "ok" : "failed";
    }

    await db.setRunStatus(runId, "complete");
    if (deployState === "ok") {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `✓ Build complete and deployed → https://${slug}.vedaa.io` });
    } else if (deployState === "failed") {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `✓ Build complete. Deploy failed — click Redeploy in the UI to retry.` });
    } else {
      db.appendLog({ run_id: runId, ticket_id: null, kind: "info", content: `✓ Build complete. Click Deploy in the UI to publish to https://${slug}.vedaa.io` });
    }

    // Audit: build completed. Includes deploy outcome + duration for SLO calc.
    audit.record({
      actor_type: "system",
      actor_id: runId,
      project_id: _runForAudit?.project_id ?? null,
      action: deployState === "ok" ? "build_completed" : (deployState === "failed" ? "deploy_failed" : "build_completed"),
      resource_type: "run",
      resource_id: runId,
      metadata: {
        slug,
        deploy_state: deployState,
        live_url: deployState === "ok" ? `https://${slug}.vedaa.io` : null,
        duration_ms: Date.now() - startedAt,
      },
    });

    // ── Memory write (success) ────────────────────────────────────────────
    // Best-effort: must NEVER fail the build. All errors are caught inside
    // writeProjectMemory itself; this catch is belt-and-suspenders.
    try {
      const run = await db.getRun(runId);
      const project = run?.project_id ? await db.getProject(run.project_id) : null;
      if (run && project) {
        const buildNumber = (await db.listRunsForProject(project.id)).length;
        const session: MemorySessionEntry = {
          buildNumber,
          startedAt,
          finishedAt: Date.now(),
          status: "success",
          prompt: run.prompt,
        };
        await writeProjectMemory({
          projectName: project.display_name,
          projectSlug: project.slug,
          repoPath: projectDir,
          domain: inferDomain(project.initial_prompt),
          initialPrompt: project.initial_prompt,
          createdAt: project.created_at,
          session,
        });
      } else {
        console.warn(`[memory-write] runId=${runId} project not loaded — memory write skipped`);
      }
    } catch (err: any) {
      console.error(`[memory-write] post-build memory write threw (caught): ${err.message ?? err}`);
    }
  } catch (err: any) {
    db.appendLog({ run_id: runId, ticket_id: null, kind: "error", content: `Build failed: ${err.message}` });
    await db.setRunStatus(runId, "failed");

    // Audit: build failed. Captures error message for forensics.
    audit.record({
      actor_type: "system",
      actor_id: runId,
      project_id: _runForAudit?.project_id ?? null,
      action: "build_failed",
      resource_type: "run",
      resource_id: runId,
      metadata: {
        slug,
        error: err.message ?? String(err),
        duration_ms: Date.now() - startedAt,
      },
    });

    // ── Memory write (failure) ─────────────────────────────────────────────
    // Append a session entry recording the failure. Don't touch VEDAA.md or
    // codebase-index.md — project state didn't meaningfully change.
    try {
      const run = await db.getRun(runId);
      const project = run?.project_id ? await db.getProject(run.project_id) : null;
      if (run && project) {
        const buildNumber = (await db.listRunsForProject(project.id)).length;
        const session: MemorySessionEntry = {
          buildNumber,
          startedAt,
          finishedAt: Date.now(),
          status: "failed",
          prompt: run.prompt,
          failureReason: err.message ?? "unknown error",
        };
        await appendSessionOnly(projectDir, session, project.slug);
      }
    } catch (memErr: any) {
      console.error(`[memory-write] failure-path memory write threw (caught): ${memErr.message ?? memErr}`);
    }
  }
}
