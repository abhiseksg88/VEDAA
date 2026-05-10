// lib/processes.ts
//
// Tracks long-running child processes per run. Streams their stdout/stderr
// into the database as log lines. Kills processes cleanly on cancel/exit.

import { spawn, type ChildProcess } from "node:child_process";
import { db } from "./db";

interface ProcEntry {
  pid: number;
  child: ChildProcess;
  runId: string;
  ticketId: string | null;
  label: string;
}

const procs = new Map<string, ProcEntry>(); // key: `${runId}:${label}`

export interface SpawnArgs {
  runId: string;
  ticketId?: string | null;
  label: string; // e.g. "scaffold", "backend-agent", "uvicorn", "vite"
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export function spawnTracked(opts: SpawnArgs): Promise<{ exitCode: number; tokensIn: number; tokensOut: number }> {
  return new Promise((resolve) => {
    const child = spawn(opts.cmd, opts.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const key = `${opts.runId}:${opts.label}`;
    procs.set(key, {
      pid: child.pid!,
      child,
      runId: opts.runId,
      ticketId: opts.ticketId ?? null,
      label: opts.label,
    });

    let tokensIn = 0;
    let tokensOut = 0;

    const lineBuffer = { stdout: "", stderr: "" };

    function flushLine(stream: "stdout" | "stderr", data: Buffer) {
      lineBuffer[stream] += data.toString();
      const lines = lineBuffer[stream].split("\n");
      lineBuffer[stream] = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;

        // Capture token usage from orchestrator output (lines like "✓ backend done. 50 in + 8000 out tokens.")
        const tokenMatch = line.match(/(\d+)\s+in\s+\+\s+(\d+)\s+out\s+tokens/);
        if (tokenMatch) {
          tokensIn += parseInt(tokenMatch[1], 10);
          tokensOut += parseInt(tokenMatch[2], 10);
        }

        db.appendLog({
          run_id: opts.runId,
          ticket_id: opts.ticketId ?? null,
          kind: stream === "stdout" ? "stdout" : "stderr",
          content: line,
        });
      }
    }

    child.stdout?.on("data", (d) => flushLine("stdout", d));
    child.stderr?.on("data", (d) => flushLine("stderr", d));

    child.on("exit", (code) => {
      // Flush any partial buffered content
      if (lineBuffer.stdout.trim()) {
        db.appendLog({ run_id: opts.runId, ticket_id: opts.ticketId ?? null, kind: "stdout", content: lineBuffer.stdout });
      }
      if (lineBuffer.stderr.trim()) {
        db.appendLog({ run_id: opts.runId, ticket_id: opts.ticketId ?? null, kind: "stderr", content: lineBuffer.stderr });
      }
      procs.delete(key);
      resolve({ exitCode: code ?? -1, tokensIn, tokensOut });
    });

    child.on("error", (err) => {
      db.appendLog({ run_id: opts.runId, ticket_id: opts.ticketId ?? null, kind: "error", content: `spawn error: ${err.message}` });
      procs.delete(key);
      resolve({ exitCode: -1, tokensIn, tokensOut });
    });
  });
}

// Spawn a long-running process (uvicorn, vite) without awaiting completion.
// Returns immediately with the spawn key so caller can kill it later.
export function spawnDetached(opts: SpawnArgs): string {
  const child = spawn(opts.cmd, opts.args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });

  const key = `${opts.runId}:${opts.label}`;
  procs.set(key, { pid: child.pid!, child, runId: opts.runId, ticketId: opts.ticketId ?? null, label: opts.label });

  const lineBuffer = { stdout: "", stderr: "" };

  function flush(stream: "stdout" | "stderr", data: Buffer) {
    lineBuffer[stream] += data.toString();
    const lines = lineBuffer[stream].split("\n");
    lineBuffer[stream] = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      db.appendLog({
        run_id: opts.runId,
        ticket_id: opts.ticketId ?? null,
        kind: stream === "stdout" ? "stdout" : "stderr",
        content: `[${opts.label}] ${line}`,
      });
    }
  }

  child.stdout?.on("data", (d) => flush("stdout", d));
  child.stderr?.on("data", (d) => flush("stderr", d));
  child.on("exit", (code) => {
    db.appendLog({ run_id: opts.runId, ticket_id: opts.ticketId ?? null, kind: "info", content: `[${opts.label}] exited with code ${code}` });
    procs.delete(key);
  });

  return key;
}

export function killProc(key: string): boolean {
  const entry = procs.get(key);
  if (!entry) return false;
  try {
    entry.child.kill("SIGTERM");
    setTimeout(() => {
      if (procs.has(key)) entry.child.kill("SIGKILL");
    }, 3000);
    return true;
  } catch {
    return false;
  }
}

export function killAllForRun(runId: string): number {
  let killed = 0;
  for (const [key, entry] of procs.entries()) {
    if (entry.runId === runId) {
      try {
        entry.child.kill("SIGTERM");
        killed++;
      } catch {}
    }
  }
  return killed;
}

// Kill all tracked procs for `runId` whose label matches the given label.
// Used by the orchestrator to bounce a long-running uvicorn between
// backend and frontend ticket runs so --reload doesn't miss new files.
export function killProcsByLabel(runId: string, label: string): number {
  let killed = 0;
  for (const [, entry] of procs.entries()) {
    if (entry.runId === runId && entry.label === label) {
      try {
        entry.child.kill("SIGTERM");
        killed++;
      } catch {}
    }
  }
  return killed;
}

export function listProcs(runId?: string): Array<{ key: string; pid: number; label: string }> {
  return Array.from(procs.entries())
    .filter(([_, e]) => !runId || e.runId === runId)
    .map(([key, e]) => ({ key, pid: e.pid, label: e.label }));
}

// Cleanup on process exit
process.on("SIGINT", () => {
  for (const entry of procs.values()) {
    try { entry.child.kill("SIGTERM"); } catch {}
  }
  process.exit(0);
});
