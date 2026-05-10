// lib/project-runtime.ts
//
// Manages on-demand "project sessions" — spawning Postgres, uvicorn, and Vite
// for a project that's not currently being built. Used by the "Reopen project"
// flow so users can revisit past projects after their dev server has died.
//
// Constraint: only ONE project session can be active at a time, because the
// ports (5433 for Postgres, 8000 for uvicorn, 5173 for Vite) are globally
// scoped on the user's Mac. Starting a new session kills any existing one.

import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";

export type SessionState = "cold" | "starting" | "live" | "stopping" | "error";

// Build environment for spawned subprocesses.
//
// Why this exists: when bun runs Vedaa's Next.js dev server, it spawns child
// processes with the parent's process.env. But process.env's PATH on macOS
// often contains only the system default (/usr/bin:/bin:/usr/sbin:/sbin)
// because bun isn't started via a login shell that sources ~/.zshrc. That
// means subprocesses can't find docker (installed at /usr/local/bin/docker),
// uv (typically ~/.local/bin/uv or /opt/homebrew/bin/uv), or other tools
// that live outside the system path.
//
// Fix: enrich PATH with the locations Mac developer tools typically install
// to, and explicitly set DOCKER_HOST to the user-scoped Docker socket so
// the docker CLI doesn't have to discover it.
function spawnEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = homedir();
  const dockerSocket = `unix://${home}/.docker/run/docker.sock`;
  const enrichedPath = [
    "/usr/local/bin",
    "/opt/homebrew/bin",
    `${home}/.local/bin`,
    `${home}/.cargo/bin`,
    process.env.PATH ?? "",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]
    .filter(Boolean)
    .join(":");
  return {
    ...process.env,
    PATH: enrichedPath,
    DOCKER_HOST: process.env.DOCKER_HOST || dockerSocket,
    ...extra,
  };
}

interface SessionEntry {
  slug: string;
  repoPath: string;
  state: SessionState;
  startedAt: number;
  errorMessage?: string;
  children: { docker?: ChildProcess; uvicorn?: ChildProcess; vite?: ChildProcess };
  recentLogs: Array<{ source: string; line: string; ts: number }>;
}

let active: SessionEntry | null = null;

// Keep last N log lines per session so the UI can show what's happening
const LOG_BUFFER_SIZE = 100;

function pushLog(entry: SessionEntry, source: string, line: string) {
  if (!line.trim()) return;
  entry.recentLogs.push({ source, line: line.trim(), ts: Date.now() });
  if (entry.recentLogs.length > LOG_BUFFER_SIZE) {
    entry.recentLogs.shift();
  }
}

function attachStreams(child: ChildProcess, entry: SessionEntry, source: string) {
  let stdoutBuf = "";
  let stderrBuf = "";
  child.stdout?.on("data", (d: Buffer) => {
    stdoutBuf += d.toString();
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const l of lines) pushLog(entry, source, l);
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderrBuf += d.toString();
    const lines = stderrBuf.split("\n");
    stderrBuf = lines.pop() ?? "";
    for (const l of lines) pushLog(entry, source, l);
  });
}

async function waitForPort(checkUrl: string, timeoutMs: number, intervalMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(checkUrl, { signal: AbortSignal.timeout(2000) });
      if (res.ok || res.status === 404) {
        // 200 or 404 both mean a server is listening (404 = path not found, but server is up)
        return true;
      }
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * Force-kill any process listening on the ports we need (5433 Postgres,
 * 8000 uvicorn, 5173 vite), and bring down any docker-compose stack at
 * the project's repo path. This is the safety net that makes Reopen
 * robust to leaked processes from previous sessions — Next.js HMR can
 * orphan our spawned children when source files change, and we have no
 * reliable way to track them across module reloads.
 *
 * Best-effort: silently ignores failures (e.g. nothing on the port).
 */
async function cleanupPortsAndContainers(
  repoPath: string,
  pushLogFn?: (source: string, line: string) => void,
): Promise<void> {
  const log = (line: string) => pushLogFn?.("system", line);

  // 1) Kill any process listening on our target ports.
  // `lsof -ti :8000,5173,5433` lists PIDs; `xargs kill -9` force-kills them.
  // The shell `|| true` ensures non-zero exit (e.g. nothing to kill) doesn't fail us.
  log("Cleaning up any orphan processes on :8000, :5173, :5433…");
  await new Promise<void>((resolve) => {
    const killer = spawn(
      "sh",
      ["-c", "lsof -ti :8000,5173,5433 2>/dev/null | xargs kill -9 2>/dev/null || true"],
      { stdio: "ignore", env: spawnEnv() },
    );
    killer.on("exit", () => resolve());
    killer.on("error", () => resolve());
    setTimeout(() => resolve(), 3000); // hard cap
  });

  // 2) Bring down any docker-compose stack at this repo path.
  // Catches cases where a previous session crashed before stop fully ran,
  // or where Postgres is in a weird state from yesterday.
  log("Stopping any existing docker-compose stack…");
  await new Promise<void>((resolve) => {
    const down = spawn("docker", ["compose", "down"], {
      cwd: repoPath,
      stdio: "ignore",
      env: spawnEnv(),
    });
    down.on("exit", () => resolve());
    down.on("error", () => resolve());
    setTimeout(() => resolve(), 5000); // hard cap
  });

  // 3) Brief settle time so the OS releases the ports
  await new Promise((r) => setTimeout(r, 500));
  log("✓ Ports cleared");
}

/**
 * Start a project session. If another session is active, kill it first.
 * Returns the resulting session state. Resolves once Postgres + uvicorn are ready
 * (Vite is started but not awaited — it's typically up within a few seconds).
 */
export async function startProjectSession(args: {
  slug: string;
  repoPath: string;
}): Promise<{ ok: boolean; state: SessionState; error?: string }> {
  // If something is already live or starting, stop it first.
  if (active) {
    if (active.slug === args.slug && (active.state === "live" || active.state === "starting")) {
      // Already running this project — nothing to do
      return { ok: true, state: active.state };
    }
    await stopProjectSession();
  }

  const entry: SessionEntry = {
    slug: args.slug,
    repoPath: args.repoPath,
    state: "starting",
    startedAt: Date.now(),
    children: {},
    recentLogs: [],
  };
  active = entry;

  try {
    // ── Step 0: clean up any orphans from previous sessions ─────────────────
    // This is the safety net for the bug where Next.js HMR or crashed sessions
    // leave uvicorn/vite/postgres processes alive on our ports. Without this,
    // a second Reopen will spawn new children that immediately collide with
    // the old ones (uvicorn dies with "Errno 48: Address already in use").
    await cleanupPortsAndContainers(args.repoPath, (source, line) =>
      pushLog(entry, source, line),
    );

    // ── Step 1: docker compose up -d db ─────────────────────────────────────
    pushLog(entry, "system", `Starting project session for ${args.slug}`);
    pushLog(entry, "system", "Bringing up Postgres via docker compose…");

    const docker = spawn("docker", ["compose", "up", "-d", "db"], {
      cwd: args.repoPath,
      env: spawnEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    entry.children.docker = docker;
    attachStreams(docker, entry, "docker");

    const dockerExit = await new Promise<number>((resolve) => {
      docker.on("exit", (code) => resolve(code ?? -1));
      docker.on("error", () => resolve(-1));
    });

    if (dockerExit !== 0) {
      entry.state = "error";
      entry.errorMessage = `docker compose up failed with code ${dockerExit}`;
      pushLog(entry, "system", `✗ ${entry.errorMessage}`);
      return { ok: false, state: "error", error: entry.errorMessage };
    }

    // Brief wait for Postgres to actually accept connections after container is up
    await new Promise((r) => setTimeout(r, 2000));

    // ── Step 2: spawn uvicorn ──────────────────────────────────────────────
    pushLog(entry, "system", "Starting uvicorn on :8000…");
    const uvicorn = spawn(
      "uv",
      ["run", "uvicorn", "src.main:app", "--reload", "--port", "8000"],
      {
        cwd: join(args.repoPath, "api"),
        env: spawnEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    entry.children.uvicorn = uvicorn;
    attachStreams(uvicorn, entry, "uvicorn");

    uvicorn.on("exit", (code) => {
      pushLog(entry, "uvicorn", `process exited with code ${code}`);
      if (active === entry && entry.state === "live") {
        // uvicorn died unexpectedly while live
        entry.state = "error";
        entry.errorMessage = `uvicorn died (exit ${code})`;
      }
    });

    // Wait for uvicorn to be reachable
    pushLog(entry, "system", "Waiting for API to become reachable…");
    const uvicornUp = await waitForPort("http://localhost:8000/healthz", 15000);
    if (!uvicornUp) {
      entry.state = "error";
      entry.errorMessage = "uvicorn did not become reachable within 15s";
      pushLog(entry, "system", `✗ ${entry.errorMessage}`);
      // Fall through — we still try vite, maybe user wants to debug
    } else {
      pushLog(entry, "system", "✓ API reachable on :8000");
    }

    // ── Step 3: spawn vite ─────────────────────────────────────────────────
    pushLog(entry, "system", "Starting Vite on :5173…");
    const vite = spawn("bun", ["run", "dev"], {
      cwd: join(args.repoPath, "web"),
      env: spawnEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    entry.children.vite = vite;
    attachStreams(vite, entry, "vite");

    vite.on("exit", (code) => {
      pushLog(entry, "vite", `process exited with code ${code}`);
    });

    // Best-effort wait for Vite — don't fail the session if it's slow
    const viteUp = await waitForPort("http://localhost:5173", 8000);
    if (viteUp) {
      pushLog(entry, "system", "✓ Vite reachable on :5173");
    } else {
      pushLog(
        entry,
        "system",
        "⚠ Vite not reachable yet — it may still be starting. Try refreshing the preview in a few seconds.",
      );
    }

    // If uvicorn never came up, the session is in error state but stays alive
    // so the user can see the logs.
    if (entry.state !== "error") {
      entry.state = "live";
      pushLog(entry, "system", `✓ Project ${args.slug} is live`);
    }

    return {
      ok: entry.state === "live",
      state: entry.state,
      error: entry.errorMessage,
    };
  } catch (err: any) {
    entry.state = "error";
    entry.errorMessage = err?.message ?? String(err);
    pushLog(entry, "system", `✗ Session start failed: ${entry.errorMessage}`);
    return { ok: false, state: "error", error: entry.errorMessage };
  }
}

/**
 * Stop the currently active session. Sends SIGTERM to all spawned children,
 * waits briefly, then SIGKILL if needed. Also runs `docker compose down` to
 * cleanly stop the Postgres container.
 */
export async function stopProjectSession(): Promise<void> {
  if (!active) return;
  const entry = active;
  entry.state = "stopping";
  pushLog(entry, "system", "Stopping project session…");

  // Kill uvicorn and vite via SIGTERM, then SIGKILL after grace period
  for (const [name, child] of Object.entries(entry.children)) {
    if (!child) continue;
    if (name === "docker") continue; // docker process already exited; we'll docker compose down below
    try {
      child.kill("SIGTERM");
    } catch {}
  }

  // Give them 3 seconds to exit, then force-kill
  await new Promise((r) => setTimeout(r, 3000));
  for (const [name, child] of Object.entries(entry.children)) {
    if (!child || name === "docker") continue;
    try {
      if (!child.killed) child.kill("SIGKILL");
    } catch {}
  }

  // Bring down Postgres
  try {
    const down = spawn("docker", ["compose", "down"], {
      cwd: entry.repoPath,
      env: spawnEnv(),
      stdio: ["ignore", "ignore", "ignore"],
    });
    await new Promise<void>((resolve) => {
      down.on("exit", () => resolve());
      down.on("error", () => resolve());
      // Don't wait forever
      setTimeout(() => resolve(), 5000);
    });
  } catch {
    // Best effort
  }

  // Belt-and-suspenders: kill anything still on our ports after graceful stop.
  // Catches orphans we may have lost track of (e.g. uvicorn's reload subprocess
  // that doesn't always die when its parent gets SIGTERM).
  await new Promise<void>((resolve) => {
    const killer = spawn(
      "sh",
      ["-c", "lsof -ti :8000,5173,5433 2>/dev/null | xargs kill -9 2>/dev/null || true"],
      { stdio: "ignore", env: spawnEnv() },
    );
    killer.on("exit", () => resolve());
    killer.on("error", () => resolve());
    setTimeout(() => resolve(), 3000);
  });

  pushLog(entry, "system", "✓ Session stopped");
  if (active === entry) {
    active = null;
  }
}

/**
 * Get the currently active session metadata, if any. Used by the UI to
 * render state-aware buttons.
 */
export function getActiveSession(): {
  slug: string;
  repoPath: string;
  state: SessionState;
  startedAt: number;
  errorMessage?: string;
  recentLogs: Array<{ source: string; line: string; ts: number }>;
} | null {
  if (!active) return null;
  return {
    slug: active.slug,
    repoPath: active.repoPath,
    state: active.state,
    startedAt: active.startedAt,
    errorMessage: active.errorMessage,
    recentLogs: [...active.recentLogs],
  };
}

// Cleanup on process exit
process.on("SIGINT", () => {
  if (active) {
    for (const child of Object.values(active.children)) {
      try { child?.kill("SIGTERM"); } catch {}
    }
  }
});
process.on("SIGTERM", () => {
  if (active) {
    for (const child of Object.values(active.children)) {
      try { child?.kill("SIGTERM"); } catch {}
    }
  }
});
