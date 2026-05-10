// lib/db-sqlite.ts
//
// Local SQLite store for projects, runs, tickets, and log lines.
// Lives at ~/.vedaa/runs.db so it survives Next.js dev server restarts.
//
// Exposes the async `db` object the rest of the codebase consumes.
// Internally uses better-sqlite3 (sync); methods are async-wrapped so the
// public contract matches the Postgres backend (lib/db-postgres.ts).
// `appendLog` is intentionally void-returning so it can be called from
// sync stdout/stderr handlers in lib/processes.ts without await.

import Database from "better-sqlite3";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

const VEDAA_HOME = join(homedir(), ".vedaa");
mkdirSync(VEDAA_HOME, { recursive: true });

const DB_PATH = join(VEDAA_HOME, "runs.db");

let _db: Database.Database | null = null;

function getDb(): Database.Database {
  if (_db) return _db;
  _db = new Database(DB_PATH);
  _db.pragma("journal_mode = WAL");

  _db.exec(`
    CREATE TABLE IF NOT EXISTS orgs (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT,
      google_sub TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS org_members (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, user_id),
      FOREIGN KEY(org_id) REFERENCES orgs(id),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS project_members (
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, user_id),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      initial_prompt TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      prompt TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      tokens_in INTEGER DEFAULT 0,
      tokens_out INTEGER DEFAULT 0,
      started_at INTEGER,
      finished_at INTEGER,
      FOREIGN KEY(run_id) REFERENCES runs(id)
    );

    CREATE TABLE IF NOT EXISTS log_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      ticket_id TEXT,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY(run_id) REFERENCES runs(id)
    );

    CREATE TABLE IF NOT EXISTS project_messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT,
      role TEXT NOT NULL,
      intent TEXT,
      content TEXT NOT NULL,
      run_id TEXT,
      status TEXT NOT NULL DEFAULT 'complete',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_log_lines_run ON log_lines(run_id, id);
    CREATE INDEX IF NOT EXISTS idx_tickets_run ON tickets(run_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_projects_last_active ON projects(last_active_at DESC);
    CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_project_messages_proj ON project_messages(project_id, created_at);
    -- idx_projects_org is created below, AFTER the ALTER TABLE that adds projects.org_id.

    -- Phase 2.5A: governance + observability
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT,
      project_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      metadata_json TEXT,
      ip_address TEXT,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_time ON audit_log(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_resource ON audit_log(resource_type, resource_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_project ON audit_log(project_id, timestamp DESC);

    CREATE TABLE IF NOT EXISTS cost_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      project_id TEXT,
      run_id TEXT,
      ticket_id TEXT,
      agent_kind TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cost_usd REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cost_ledger_project ON cost_ledger(project_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_cost_ledger_run ON cost_ledger(run_id);

    -- Phase 2.5B: planning plans persisted across HTTP turns. The planner is
    -- stateless per request — without this, dispatch_build can't find the
    -- plan_id from a prior turn and the planner re-drafts on every approval.
    CREATE TABLE IF NOT EXISTS planning_plans (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'drafted',  -- drafted | approved | dispatched | cancelled
      run_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_planning_plans_project ON planning_plans(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_planning_plans_slug ON planning_plans(slug, created_at DESC);
  `);

  // Migration: add multi-tenant columns to projects if missing.
  const projectColumns = _db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  const hasOrgId = projectColumns.some((c) => c.name === "org_id");
  if (!hasOrgId) {
    _db.exec(`ALTER TABLE projects ADD COLUMN org_id TEXT REFERENCES orgs(id)`);
  }
  const hasComplianceTier = projectColumns.some((c) => c.name === "compliance_tier");
  if (!hasComplianceTier) {
    _db.exec(`ALTER TABLE projects ADD COLUMN compliance_tier TEXT NOT NULL DEFAULT 'standard'`);
  }
  // Re-run index creation now that org_id exists (idempotent).
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(org_id, last_active_at DESC)`);

  // Backfill: ensure a CarePlix org + the connect@careplix.com user, link
  // every existing project that has no org_id to CarePlix. Idempotent.
  const careplixOrgId = "org_careplix";
  const careplixUserId = "user_connect_careplix";
  const now = Date.now();
  _db.prepare(
    `INSERT OR IGNORE INTO orgs (id, slug, display_name, created_at, status)
     VALUES (?, 'careplix', 'CarePlix', ?, 'active')`,
  ).run(careplixOrgId, now);
  _db.prepare(
    `INSERT OR IGNORE INTO users (id, email, display_name, created_at)
     VALUES (?, 'connect@careplix.com', 'CarePlix Admin', ?)`,
  ).run(careplixUserId, now);
  _db.prepare(
    `INSERT OR IGNORE INTO org_members (org_id, user_id, role, added_at)
     VALUES (?, ?, 'owner', ?)`,
  ).run(careplixOrgId, careplixUserId, now);
  _db.prepare(`UPDATE projects SET org_id = ? WHERE org_id IS NULL`).run(careplixOrgId);

  const runsColumns = _db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
  const hasProjectId = runsColumns.some((c) => c.name === "project_id");
  if (!hasProjectId) {
    _db.exec(`ALTER TABLE runs ADD COLUMN project_id TEXT REFERENCES projects(id)`);
    _db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id, created_at DESC)`);
  }

  const orphanedSlugs = _db
    .prepare(
      `SELECT DISTINCT slug, MIN(created_at) as first_seen, MAX(created_at) as last_seen, MIN(prompt) as prompt
       FROM runs WHERE project_id IS NULL
       GROUP BY slug`,
    )
    .all() as Array<{ slug: string; first_seen: number; last_seen: number; prompt: string }>;

  for (const orphan of orphanedSlugs) {
    const existing = _db
      .prepare("SELECT id FROM projects WHERE slug = ?")
      .get(orphan.slug) as { id: string } | undefined;

    let projectId: string;
    if (existing) {
      projectId = existing.id;
    } else {
      projectId = `proj_${orphan.slug}_${orphan.first_seen}`;
      const repoPath = join(homedir(), "Code", "forgeos-projects", orphan.slug);
      const displayName = orphan.slug
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
      _db.prepare(
        `INSERT INTO projects (id, slug, display_name, initial_prompt, repo_path, created_at, last_active_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
      ).run(
        projectId,
        orphan.slug,
        displayName,
        orphan.prompt,
        repoPath,
        orphan.first_seen,
        orphan.last_seen,
      );
    }

    _db.prepare("UPDATE runs SET project_id = ? WHERE slug = ? AND project_id IS NULL").run(
      projectId,
      orphan.slug,
    );
  }

  return _db;
}

export type RunStatus = "planning" | "approved" | "running" | "complete" | "failed";
export type TicketStatus = "pending" | "running" | "complete" | "failed";
export type TicketKind = "scaffold" | "backend" | "frontend" | "verifier" | "fix";
export type LogKind = "stdout" | "stderr" | "info" | "tool" | "error";
export type ProjectStatus = "active" | "archived";
export type OrgRole = "owner" | "admin" | "member";
export type ProjectRole = "owner" | "editor" | "viewer";
export type ComplianceTier = "standard" | "phi";
export type ChatRole = "user" | "assistant" | "system";
export type ChatIntent = "explain" | "fix" | "add" | "debug";
export type ChatStatus = "pending" | "complete" | "failed";

export interface ProjectMessage {
  id: string;
  project_id: string;
  user_id: string | null;
  role: ChatRole;
  intent: ChatIntent | null;
  content: string;
  run_id: string | null;
  status: ChatStatus;
  created_at: number;
  updated_at: number;
}

export interface Org {
  id: string;
  slug: string;
  display_name: string;
  created_at: number;
  status: "active" | "archived";
}

export interface User {
  id: string;
  email: string;
  display_name: string | null;
  google_sub: string | null;
  created_at: number;
  last_login_at: number | null;
}

export interface OrgMember {
  org_id: string;
  user_id: string;
  role: OrgRole;
  added_at: number;
}

export interface ProjectMember {
  project_id: string;
  user_id: string;
  role: ProjectRole;
  added_at: number;
}

export interface Project {
  id: string;
  slug: string;
  display_name: string;
  initial_prompt: string;
  repo_path: string;
  created_at: number;
  last_active_at: number;
  status: ProjectStatus;
  org_id: string | null;
  compliance_tier: ComplianceTier;
}

export interface Run {
  id: string;
  slug: string;
  prompt: string;
  plan_json: string;
  status: RunStatus;
  created_at: number;
  updated_at: number;
  project_id: string | null;
}

export interface Ticket {
  id: string;
  run_id: string;
  kind: TicketKind;
  title: string;
  description: string;
  status: TicketStatus;
  sequence: number;
  tokens_in: number;
  tokens_out: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface LogLine {
  id: number;
  run_id: string;
  ticket_id: string | null;
  kind: LogKind;
  content: string;
  timestamp: number;
}

export interface ProjectWithStats extends Project {
  build_count: number;
  last_run_status: RunStatus | null;
  last_run_id: string | null;
}

export const sqliteDb = {
  // ----- Projects -----

  async findOrCreateProject(args: {
    slug: string;
    display_name?: string;
    initial_prompt: string;
    repo_path: string;
    org_id: string;
    compliance_tier?: ComplianceTier;
  }): Promise<Project> {
    const existing = getDb()
      .prepare("SELECT * FROM projects WHERE slug = ?")
      .get(args.slug) as Project | undefined;
    if (existing) {
      return existing;
    }
    const now = Date.now();
    const id = `proj_${args.slug}_${now}`;
    const display_name =
      args.display_name ??
      args.slug
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
    const project: Project = {
      id,
      slug: args.slug,
      display_name,
      initial_prompt: args.initial_prompt,
      repo_path: args.repo_path,
      created_at: now,
      last_active_at: now,
      status: "active",
      org_id: args.org_id,
      compliance_tier: args.compliance_tier ?? "standard",
    };
    getDb()
      .prepare(
        `INSERT INTO projects (id, slug, display_name, initial_prompt, repo_path, created_at, last_active_at, status, org_id, compliance_tier)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.slug,
        project.display_name,
        project.initial_prompt,
        project.repo_path,
        project.created_at,
        project.last_active_at,
        project.status,
        project.org_id,
        project.compliance_tier,
      );
    return project;
  },

  async getProject(id: string): Promise<Project | null> {
    return (getDb().prepare("SELECT * FROM projects WHERE id = ?").get(id) as Project) ?? null;
  },

  async getProjectBySlug(slug: string): Promise<Project | null> {
    return (
      (getDb().prepare("SELECT * FROM projects WHERE slug = ?").get(slug) as Project) ?? null
    );
  },

  async listProjectsWithStats(): Promise<ProjectWithStats[]> {
    return getDb()
      .prepare(
        `SELECT
           p.*,
           (SELECT COUNT(*) FROM runs r WHERE r.project_id = p.id) as build_count,
           (SELECT r.status FROM runs r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) as last_run_status,
           (SELECT r.id FROM runs r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) as last_run_id
         FROM projects p
         WHERE p.status = 'active'
         ORDER BY p.last_active_at DESC`,
      )
      .all() as ProjectWithStats[];
  },

  async touchProject(id: string): Promise<void> {
    getDb()
      .prepare("UPDATE projects SET last_active_at = ? WHERE id = ?")
      .run(Date.now(), id);
  },

  async listRunsForProject(projectId: string): Promise<Run[]> {
    return getDb()
      .prepare("SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC")
      .all(projectId) as Run[];
  },

  // ----- Runs -----

  async createRun(args: {
    id: string;
    slug: string;
    prompt: string;
    plan: unknown;
    project_id: string;
  }): Promise<Run> {
    const now = Date.now();
    const run: Run = {
      id: args.id,
      slug: args.slug,
      prompt: args.prompt,
      plan_json: JSON.stringify(args.plan),
      status: "planning",
      created_at: now,
      updated_at: now,
      project_id: args.project_id,
    };
    getDb()
      .prepare(
        "INSERT INTO runs (id, slug, prompt, plan_json, status, created_at, updated_at, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        run.id,
        run.slug,
        run.prompt,
        run.plan_json,
        run.status,
        run.created_at,
        run.updated_at,
        run.project_id,
      );
    await sqliteDb.touchProject(args.project_id);
    return run;
  },

  async getRun(id: string): Promise<Run | null> {
    return (getDb().prepare("SELECT * FROM runs WHERE id = ?").get(id) as Run) ?? null;
  },

  async setRunStatus(id: string, status: RunStatus): Promise<void> {
    getDb()
      .prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, Date.now(), id);
    const run = await sqliteDb.getRun(id);
    if (run?.project_id) {
      await sqliteDb.touchProject(run.project_id);
    }
  },

  async listRuns(limit = 20): Promise<Run[]> {
    return getDb()
      .prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Run[];
  },

  // ----- Tickets -----

  async createTicket(t: Omit<Ticket, "tokens_in" | "tokens_out" | "started_at" | "finished_at">): Promise<Ticket> {
    const ticket: Ticket = {
      ...t,
      tokens_in: 0,
      tokens_out: 0,
      started_at: null,
      finished_at: null,
    };
    getDb()
      .prepare(
        "INSERT INTO tickets (id, run_id, kind, title, description, status, sequence, tokens_in, tokens_out, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        ticket.id,
        ticket.run_id,
        ticket.kind,
        ticket.title,
        ticket.description,
        ticket.status,
        ticket.sequence,
        ticket.tokens_in,
        ticket.tokens_out,
        ticket.started_at,
        ticket.finished_at,
      );
    return ticket;
  },

  async listTickets(runId: string): Promise<Ticket[]> {
    return getDb()
      .prepare("SELECT * FROM tickets WHERE run_id = ? ORDER BY sequence ASC")
      .all(runId) as Ticket[];
  },

  async setTicketStatus(
    id: string,
    status: TicketStatus,
    extras?: Partial<Pick<Ticket, "tokens_in" | "tokens_out">>,
  ): Promise<void> {
    const now = Date.now();
    if (status === "running") {
      getDb()
        .prepare("UPDATE tickets SET status = ?, started_at = ? WHERE id = ?")
        .run(status, now, id);
    } else if (status === "complete" || status === "failed") {
      getDb()
        .prepare(
          "UPDATE tickets SET status = ?, finished_at = ?, tokens_in = ?, tokens_out = ? WHERE id = ?",
        )
        .run(status, now, extras?.tokens_in ?? 0, extras?.tokens_out ?? 0, id);
    } else {
      getDb().prepare("UPDATE tickets SET status = ? WHERE id = ?").run(status, id);
    }
  },

  // ----- Logs -----
  // appendLog stays sync-void so it can be called from sync stdout/stderr
  // event handlers in lib/processes.ts without polluting the call sites with
  // await/.catch noise. SQLite writes are synchronous; Postgres impl
  // fire-and-forgets the network round-trip.

  appendLog(args: {
    run_id: string;
    ticket_id: string | null;
    kind: LogKind;
    content: string;
  }): void {
    getDb()
      .prepare(
        "INSERT INTO log_lines (run_id, ticket_id, kind, content, timestamp) VALUES (?, ?, ?, ?, ?)",
      )
      .run(args.run_id, args.ticket_id, args.kind, args.content, Date.now());
  },

  async getLogsAfter(runId: string, afterId: number, limit = 200): Promise<LogLine[]> {
    return getDb()
      .prepare("SELECT * FROM log_lines WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?")
      .all(runId, afterId, limit) as LogLine[];
  },

  // ----- Audit log (Phase 2.5A: governance/observability) -----

  async recordAuditEvent(args: {
    timestamp: number;
    actor_type: string;
    actor_id: string | null;
    project_id: string | null;
    action: string;
    resource_type: string | null;
    resource_id: string | null;
    metadata_json: string | null;
    ip_address: string | null;
    user_agent: string | null;
  }): Promise<void> {
    getDb()
      .prepare(
        `INSERT INTO audit_log (timestamp, actor_type, actor_id, project_id, action, resource_type, resource_id, metadata_json, ip_address, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.timestamp, args.actor_type, args.actor_id, args.project_id, args.action,
        args.resource_type, args.resource_id, args.metadata_json, args.ip_address, args.user_agent,
      );
  },

  async recordCostEvent(args: {
    timestamp: number;
    project_id: string | null;
    run_id: string | null;
    ticket_id: string | null;
    agent_kind: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
  }): Promise<void> {
    getDb()
      .prepare(
        `INSERT INTO cost_ledger (timestamp, project_id, run_id, ticket_id, agent_kind, model, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.timestamp, args.project_id, args.run_id, args.ticket_id, args.agent_kind, args.model,
        args.input_tokens, args.output_tokens, args.cost_usd,
      );
  },

  async summarizeProjectCost(projectId: string): Promise<{
    total_usd: number;
    calls: number;
    by_agent: Array<{ agent_kind: string; calls: number; total_usd: number }>;
  }> {
    const total = getDb()
      .prepare("SELECT COUNT(*) as c, COALESCE(SUM(cost_usd), 0) as t FROM cost_ledger WHERE project_id = ?")
      .get(projectId) as { c: number; t: number };
    const byAgent = getDb()
      .prepare(
        `SELECT agent_kind, COUNT(*) as calls, COALESCE(SUM(cost_usd), 0) as total_usd
         FROM cost_ledger WHERE project_id = ? GROUP BY agent_kind ORDER BY total_usd DESC`,
      )
      .all(projectId) as Array<{ agent_kind: string; calls: number; total_usd: number }>;
    return {
      total_usd: Number(total.t) || 0,
      calls: Number(total.c) || 0,
      by_agent: byAgent.map(r => ({ ...r, total_usd: Number(r.total_usd) })),
    };
  },

  async listAuditEvents(projectId: string | null, limit = 100): Promise<Array<{
    id: number; timestamp: number; actor_type: string; actor_id: string | null;
    project_id: string | null; action: string; resource_type: string | null;
    resource_id: string | null; metadata_json: string | null;
  }>> {
    const sql = projectId
      ? "SELECT * FROM audit_log WHERE project_id = ? ORDER BY timestamp DESC LIMIT ?"
      : "SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ?";
    const params = projectId ? [projectId, limit] : [limit];
    return getDb().prepare(sql).all(...params) as any;
  },

  // ----- Orgs -----

  async getOrg(id: string): Promise<Org | null> {
    return (getDb().prepare("SELECT * FROM orgs WHERE id = ?").get(id) as Org) ?? null;
  },

  async getOrgBySlug(slug: string): Promise<Org | null> {
    return (getDb().prepare("SELECT * FROM orgs WHERE slug = ?").get(slug) as Org) ?? null;
  },

  async listOrgsForUser(userId: string): Promise<Array<Org & { role: OrgRole }>> {
    return getDb()
      .prepare(
        `SELECT o.*, m.role
         FROM orgs o
         INNER JOIN org_members m ON m.org_id = o.id
         WHERE m.user_id = ? AND o.status = 'active'
         ORDER BY o.created_at ASC`,
      )
      .all(userId) as Array<Org & { role: OrgRole }>;
  },

  // ----- Users -----

  async getUser(id: string): Promise<User | null> {
    return (getDb().prepare("SELECT * FROM users WHERE id = ?").get(id) as User) ?? null;
  },

  async getUserByEmail(email: string): Promise<User | null> {
    return (getDb().prepare("SELECT * FROM users WHERE email = ?").get(email) as User) ?? null;
  },

  async upsertUserFromGoogle(args: {
    email: string;
    display_name?: string;
    google_sub: string;
  }): Promise<User> {
    const existing = (getDb()
      .prepare("SELECT * FROM users WHERE email = ?")
      .get(args.email) as User) ?? null;
    const now = Date.now();
    if (existing) {
      getDb()
        .prepare(
          "UPDATE users SET google_sub = ?, last_login_at = ?, display_name = COALESCE(?, display_name) WHERE id = ?",
        )
        .run(args.google_sub, now, args.display_name ?? null, existing.id);
      return { ...existing, google_sub: args.google_sub, last_login_at: now };
    }
    const id = `user_${args.google_sub}`;
    getDb()
      .prepare(
        `INSERT INTO users (id, email, display_name, google_sub, created_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, args.email, args.display_name ?? null, args.google_sub, now, now);
    return {
      id,
      email: args.email,
      display_name: args.display_name ?? null,
      google_sub: args.google_sub,
      created_at: now,
      last_login_at: now,
    };
  },

  // ----- Memberships -----

  async getOrgMembership(orgId: string, userId: string): Promise<OrgMember | null> {
    return (
      (getDb()
        .prepare("SELECT * FROM org_members WHERE org_id = ? AND user_id = ?")
        .get(orgId, userId) as OrgMember) ?? null
    );
  },

  async addOrgMember(args: { org_id: string; user_id: string; role: OrgRole }): Promise<void> {
    getDb()
      .prepare(
        `INSERT OR REPLACE INTO org_members (org_id, user_id, role, added_at) VALUES (?, ?, ?, ?)`,
      )
      .run(args.org_id, args.user_id, args.role, Date.now());
  },

  async getProjectMembership(projectId: string, userId: string): Promise<ProjectMember | null> {
    return (
      (getDb()
        .prepare("SELECT * FROM project_members WHERE project_id = ? AND user_id = ?")
        .get(projectId, userId) as ProjectMember) ?? null
    );
  },

  // ----- Chat (project_messages) -----

  async appendChatMessage(args: {
    id: string;
    project_id: string;
    user_id: string | null;
    role: ChatRole;
    content: string;
    intent?: ChatIntent | null;
    run_id?: string | null;
    status?: ChatStatus;
  }): Promise<ProjectMessage> {
    const now = Date.now();
    const row: ProjectMessage = {
      id: args.id,
      project_id: args.project_id,
      user_id: args.user_id,
      role: args.role,
      intent: args.intent ?? null,
      content: args.content,
      run_id: args.run_id ?? null,
      status: args.status ?? "complete",
      created_at: now,
      updated_at: now,
    };
    getDb()
      .prepare(
        `INSERT INTO project_messages (id, project_id, user_id, role, intent, content, run_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id, row.project_id, row.user_id, row.role, row.intent, row.content, row.run_id, row.status, row.created_at, row.updated_at,
      );
    return row;
  },

  async updateChatMessage(id: string, patch: Partial<Pick<ProjectMessage, "content" | "intent" | "status" | "run_id">>): Promise<void> {
    const now = Date.now();
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.content !== undefined) { sets.push("content = ?"); params.push(patch.content); }
    if (patch.intent !== undefined) { sets.push("intent = ?"); params.push(patch.intent); }
    if (patch.status !== undefined) { sets.push("status = ?"); params.push(patch.status); }
    if (patch.run_id !== undefined) { sets.push("run_id = ?"); params.push(patch.run_id); }
    if (sets.length === 0) return;
    sets.push("updated_at = ?"); params.push(now);
    params.push(id);
    getDb().prepare(`UPDATE project_messages SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  },

  async listChatMessages(projectId: string, limit = 200): Promise<ProjectMessage[]> {
    return getDb()
      .prepare(
        "SELECT * FROM project_messages WHERE project_id = ? ORDER BY created_at ASC LIMIT ?",
      )
      .all(projectId, limit) as ProjectMessage[];
  },

  // ----- Planning plans (persist drafted plans across HTTP turns) -----
  async savePlan(args: {
    id: string;
    project_id: string;
    slug: string;
    plan: unknown;
  }): Promise<void> {
    const now = Date.now();
    getDb().prepare(
      `INSERT INTO planning_plans (id, project_id, slug, plan_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'drafted', ?, ?)
       ON CONFLICT(id) DO UPDATE SET plan_json = excluded.plan_json, updated_at = excluded.updated_at`,
    ).run(args.id, args.project_id, args.slug, JSON.stringify(args.plan), now, now);
  },

  async getPlan(planId: string): Promise<{ id: string; project_id: string; slug: string; plan: any; status: string; run_id: string | null } | null> {
    const row = getDb().prepare(
      `SELECT id, project_id, slug, plan_json, status, run_id FROM planning_plans WHERE id = ?`,
    ).get(planId) as { id: string; project_id: string; slug: string; plan_json: string; status: string; run_id: string | null } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      project_id: row.project_id,
      slug: row.slug,
      plan: JSON.parse(row.plan_json),
      status: row.status,
      run_id: row.run_id,
    };
  },

  async setPlanStatus(planId: string, status: "drafted" | "approved" | "dispatched" | "cancelled", runId?: string): Promise<void> {
    const now = Date.now();
    if (runId) {
      getDb().prepare(`UPDATE planning_plans SET status = ?, run_id = ?, updated_at = ? WHERE id = ?`).run(status, runId, now, planId);
    } else {
      getDb().prepare(`UPDATE planning_plans SET status = ?, updated_at = ? WHERE id = ?`).run(status, now, planId);
    }
  },
};

export type DbSurface = typeof sqliteDb;
