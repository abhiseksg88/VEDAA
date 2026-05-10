// lib/verifier.ts
//
// Real verifier (replaces the V1 stub). Runs as a "verifier" ticket inside
// the agent loop, after backend + frontend agents and while uvicorn is up.
//
// Two checks today:
//   1. uv run pytest        — backend tests (incl. integration via httpx ASGI)
//   2. bun run build        — frontend type + bundle check (tsc -b && vite build)
//
// Plus a post-vite smoke check (runSmokeCheck) that hits /healthz and / on
// the live preview ports. Smoke is best-effort: it logs warnings but does
// NOT fail the build, since vite/uvicorn timing on the user's Mac is flaky.
//
// Output convention: every verifier-emitted log line is prefixed with
// "[verifier]" so the build view can classify them as test events.

import { join } from "node:path";
import { db } from "./db";
import { spawnTracked } from "./processes";

export interface VerifierStep {
  name: string;
  ok: boolean;
  exitCode: number;
}

export interface VerifierResult {
  ok: boolean;
  steps: VerifierStep[];
  summary: string;
}

export async function runVerifier(args: {
  runId: string;
  ticketId: string;
  projectDir: string;
}): Promise<VerifierResult> {
  const { runId, ticketId, projectDir } = args;
  const steps: VerifierStep[] = [];

  const emit = (content: string) =>
    db.appendLog({ run_id: runId, ticket_id: ticketId, kind: "info", content });

  emit("[verifier] running pytest…");
  const pytest = await spawnTracked({
    runId,
    ticketId,
    label: "verifier-pytest",
    cmd: "uv",
    args: ["run", "pytest", "--tb=short", "-q"],
    cwd: join(projectDir, "api"),
  });
  const pytestOk = pytest.exitCode === 0;
  steps.push({ name: "pytest", ok: pytestOk, exitCode: pytest.exitCode });
  emit(
    pytestOk
      ? "[verifier] ✓ pytest passed"
      : `[verifier] ✗ pytest failed (exit ${pytest.exitCode})`,
  );

  emit("[verifier] running bun run build…");
  const bunBuild = await spawnTracked({
    runId,
    ticketId,
    label: "verifier-bun-build",
    cmd: "bun",
    args: ["run", "build"],
    cwd: join(projectDir, "web"),
  });
  const bunOk = bunBuild.exitCode === 0;
  steps.push({ name: "bun-build", ok: bunOk, exitCode: bunBuild.exitCode });
  emit(
    bunOk
      ? "[verifier] ✓ frontend build passed"
      : `[verifier] ✗ frontend build failed (exit ${bunBuild.exitCode})`,
  );

  const ok = steps.every((s) => s.ok);
  const summary = steps.map((s) => `${s.ok ? "✓" : "✗"} ${s.name}`).join(" · ");
  emit(`[verifier] ${ok ? "✓ all checks passed" : "✗ verifier failed"}: ${summary}`);

  return { ok, steps, summary };
}

// Best-effort liveness check after the orchestrator starts vite. Always
// returns; logs results. Never throws, never fails the build.
export async function runSmokeCheck(args: { runId: string }): Promise<void> {
  const { runId } = args;
  const checks: Array<{ name: string; url: string }> = [
    { name: "api /healthz", url: "http://localhost:8000/healthz" },
    { name: "web /", url: "http://localhost:5173/" },
  ];

  for (const c of checks) {
    try {
      const r = await fetch(c.url, { signal: AbortSignal.timeout(3000) });
      if (r.ok) {
        db.appendLog({
          run_id: runId,
          ticket_id: null,
          kind: "info",
          content: `[verifier] ✓ smoke ${c.name} → ${r.status}`,
        });
      } else {
        db.appendLog({
          run_id: runId,
          ticket_id: null,
          kind: "error",
          content: `[verifier] ✗ smoke ${c.name} → ${r.status}`,
        });
      }
    } catch (e: any) {
      db.appendLog({
        run_id: runId,
        ticket_id: null,
        kind: "error",
        content: `[verifier] ✗ smoke ${c.name} unreachable: ${e?.message ?? e}`,
      });
    }
  }
}
