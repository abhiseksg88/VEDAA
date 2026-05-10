// lib/db-postgres.ts
//
// Postgres-backed implementation of the same surface as lib/db-sqlite.ts.
// Used in cloud (Cloud Run + Cloud SQL Postgres) — selected by lib/db.ts
// when DATABASE_URL is set.
//
// Notes on schema/types vs SQLite:
//  - INTEGER (ms epoch) → BIGINT (safer; ms epoch fits in BIGINT comfortably).
//  - INTEGER PRIMARY KEY AUTOINCREMENT → BIGSERIAL.
//  - SQLite returns BIGINT as string in node-postgres by default. We parse
//    them back to numbers in the row mappers since the rest of the codebase
//    expects numbers and the values fit in Number's safe range.

import { Pool, type PoolClient } from "pg";
import {
  type Project,
  type ProjectWithStats,
  type Run,
  type RunStatus,
  type Ticket,
  type TicketStatus,
  type LogLine,
  type LogKind,
  type DbSurface,
  type Org,
  type OrgRole,
  type User,
  type OrgMember,
  type ProjectMember,
  type ComplianceTier,
  type ProjectMessage,
  type ChatRole,
  type ChatIntent,
  type ChatStatus,
} from "./db-sqlite";

let _pool: Pool | null = null;
let _ready: Promise<void> | null = null;

function getPool(): Pool {
  if (_pool) return _pool;

  // Two ways to configure:
  //   1. Individual env vars (preferred in cloud — avoids URL-encoding pain
  //      when the password contains '+', '/', '=' from base64).
  //   2. DATABASE_URL connection string (convenient for local dev via proxy).
  if (process.env.DB_HOST && process.env.DB_USER && process.env.DB_PASSWORD && process.env.DB_NAME) {
    const port = process.env.DB_PORT ? Number(process.env.DB_PORT) : undefined;
    _pool = new Pool({
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      ...(port ? { port } : {}),
      max: 10,
      idleTimeoutMillis: 30_000,
    });
  } else if (process.env.DATABASE_URL) {
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
    });
  } else {
    throw new Error("[db-postgres] need either DATABASE_URL or DB_HOST+DB_USER+DB_PASSWORD+DB_NAME");
  }

  _pool.on("error", (err) => {
    console.error("[db-postgres] idle client error:", err);
  });
  return _pool;
}

async function ensureSchema(): Promise<void> {
  if (_ready) return _ready;
  _ready = (async () => {
    const client: PoolClient = await getPool().connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS orgs (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          created_at BIGINT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active'
        );

        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          display_name TEXT,
          google_sub TEXT UNIQUE,
          created_at BIGINT NOT NULL,
          last_login_at BIGINT
        );

        CREATE TABLE IF NOT EXISTS org_members (
          org_id TEXT NOT NULL REFERENCES orgs(id),
          user_id TEXT NOT NULL REFERENCES users(id),
          role TEXT NOT NULL,
          added_at BIGINT NOT NULL,
          PRIMARY KEY (org_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id);

        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          initial_prompt TEXT NOT NULL,
          repo_path TEXT NOT NULL,
          created_at BIGINT NOT NULL,
          last_active_at BIGINT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          org_id TEXT REFERENCES orgs(id),
          compliance_tier TEXT NOT NULL DEFAULT 'standard'
        );

        -- idx_projects_org is created later, AFTER ALTER TABLE adds org_id
        -- to any pre-existing projects table that didn't have the column.

        CREATE TABLE IF NOT EXISTS project_members (
          project_id TEXT NOT NULL REFERENCES projects(id),
          user_id TEXT NOT NULL REFERENCES users(id),
          role TEXT NOT NULL,
          added_at BIGINT NOT NULL,
          PRIMARY KEY (project_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id);

        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          prompt TEXT NOT NULL,
          plan_json TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL,
          project_id TEXT REFERENCES projects(id)
        );

        CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS tickets (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          status TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          tokens_in INTEGER DEFAULT 0,
          tokens_out INTEGER DEFAULT 0,
          started_at BIGINT,
          finished_at BIGINT
        );

        CREATE INDEX IF NOT EXISTS idx_tickets_run ON tickets(run_id, sequence);

        CREATE TABLE IF NOT EXISTS log_lines (
          id BIGSERIAL PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          ticket_id TEXT,
          kind TEXT NOT NULL,
          content TEXT NOT NULL,
          timestamp BIGINT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_log_lines_run ON log_lines(run_id, id);
        CREATE INDEX IF NOT EXISTS idx_projects_last_active ON projects(last_active_at DESC);

        CREATE TABLE IF NOT EXISTS project_messages (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id),
          user_id TEXT REFERENCES users(id),
          role TEXT NOT NULL,
          intent TEXT,
          content TEXT NOT NULL,
          run_id TEXT,
          status TEXT NOT NULL DEFAULT 'complete',
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_project_messages_proj ON project_messages(project_id, created_at);

        -- Phase 2.5A: governance + observability
        --
        -- audit_log is INSERT-only. No UPDATE or DELETE policies in code.
        -- Every Planning Agent decision, every plan approval, every build
        -- dispatch, every deploy, every secret access lands here. Required
        -- for SOC2/BAA evidence and admin /audit export.
        CREATE TABLE IF NOT EXISTS audit_log (
          id BIGSERIAL PRIMARY KEY,
          timestamp BIGINT NOT NULL,
          actor_type TEXT NOT NULL,         -- user | planning_agent | builder_agent | system
          actor_id TEXT,                     -- user.id, run id, or null (system)
          project_id TEXT,                   -- null for cross-project events
          action TEXT NOT NULL,              -- e.g. plan_drafted, plan_approved, build_dispatched, deploy_succeeded
          resource_type TEXT,                -- project | run | plan | tenant_db | secret
          resource_id TEXT,
          metadata_json TEXT,                -- structured details (tokens, scope, errors, etc.)
          ip_address TEXT,                   -- user actions only
          user_agent TEXT                    -- user actions only
        );
        CREATE INDEX IF NOT EXISTS idx_audit_log_time ON audit_log(timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_resource ON audit_log(resource_type, resource_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_type, actor_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_project ON audit_log(project_id, timestamp DESC);

        -- cost_ledger is the per-call attribution table. Every Anthropic API
        -- call (Planning Agent, builder agents, watchdog summarizer) writes
        -- a row. Surfaced per-project in the workspace UI; foundation for
        -- per-tenant billing later.
        CREATE TABLE IF NOT EXISTS cost_ledger (
          id BIGSERIAL PRIMARY KEY,
          timestamp BIGINT NOT NULL,
          project_id TEXT,
          run_id TEXT,
          ticket_id TEXT,
          agent_kind TEXT NOT NULL,          -- planning | backend | frontend | verifier | router | explain | summarizer
          model TEXT NOT NULL,               -- claude-opus-4-7 | claude-sonnet-4-6 | claude-haiku-4-5
          input_tokens BIGINT NOT NULL,
          output_tokens BIGINT NOT NULL,
          cost_usd NUMERIC(12, 6) NOT NULL   -- 6-decimal precision (sub-cent)
        );
        CREATE INDEX IF NOT EXISTS idx_cost_ledger_project ON cost_ledger(project_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_cost_ledger_run ON cost_ledger(run_id);

        -- Phase 2.5B: planning plans persisted across HTTP turns. The planner
        -- is stateless per request; without persistence dispatch_build can't
        -- find the plan_id from a prior turn and the planner re-drafts every
        -- time the user clicks Approve & Build.
        CREATE TABLE IF NOT EXISTS planning_plans (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          slug TEXT NOT NULL,
          plan_json JSONB NOT NULL,
          status TEXT NOT NULL DEFAULT 'drafted',
          run_id TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_planning_plans_project ON planning_plans(project_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_planning_plans_slug ON planning_plans(slug, created_at DESC);
      `);

      // Migrations: add multi-tenant columns to projects if they don't exist.
      // Safe to run on every boot (NOT EXISTS guards prevent double-add).
      await client.query(`
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS org_id TEXT REFERENCES orgs(id);
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS compliance_tier TEXT NOT NULL DEFAULT 'standard';
        CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(org_id, last_active_at DESC);
      `);

      // Backfill: ensure CarePlix org + connect@careplix.com user, link
      // every project that has no org_id. Idempotent.
      const now = Date.now();
      await client.query(
        `INSERT INTO orgs (id, slug, display_name, created_at, status)
         VALUES ('org_careplix', 'careplix', 'CarePlix', $1, 'active')
         ON CONFLICT (id) DO NOTHING`,
        [now],
      );
      await client.query(
        `INSERT INTO users (id, email, display_name, created_at)
         VALUES ('user_connect_careplix', 'connect@careplix.com', 'CarePlix Admin', $1)
         ON CONFLICT (id) DO NOTHING`,
        [now],
      );
      await client.query(
        `INSERT INTO org_members (org_id, user_id, role, added_at)
         VALUES ('org_careplix', 'user_connect_careplix', 'owner', $1)
         ON CONFLICT (org_id, user_id) DO NOTHING`,
        [now],
      );
      await client.query(
        `UPDATE projects SET org_id = 'org_careplix' WHERE org_id IS NULL`,
      );
    } finally {
      client.release();
    }
  })();
  return _ready;
}

// ── Row mappers ──────────────────────────────────────────────────────────
// pg returns BIGINT as string by default. We coerce to number where the
// value fits in Number.MAX_SAFE_INTEGER (ms epochs and SERIAL ids do).

function toNum(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === "number") return v;
  return Number(v);
}

function projectRow(r: Record<string, unknown>): Project {
  return {
    id: String(r.id),
    slug: String(r.slug),
    display_name: String(r.display_name),
    initial_prompt: String(r.initial_prompt),
    repo_path: String(r.repo_path),
    created_at: toNum(r.created_at),
    last_active_at: toNum(r.last_active_at),
    status: r.status as Project["status"],
    org_id: (r.org_id as string | null) ?? null,
    compliance_tier: (r.compliance_tier as ComplianceTier) ?? "standard",
  };
}

function orgRow(r: Record<string, unknown>): Org {
  return {
    id: String(r.id),
    slug: String(r.slug),
    display_name: String(r.display_name),
    created_at: toNum(r.created_at),
    status: (r.status as Org["status"]) ?? "active",
  };
}

function userRow(r: Record<string, unknown>): User {
  return {
    id: String(r.id),
    email: String(r.email),
    display_name: (r.display_name as string | null) ?? null,
    google_sub: (r.google_sub as string | null) ?? null,
    created_at: toNum(r.created_at),
    last_login_at: r.last_login_at == null ? null : toNum(r.last_login_at),
  };
}

function projectStatsRow(r: Record<string, unknown>): ProjectWithStats {
  return {
    ...projectRow(r),
    build_count: toNum(r.build_count),
    last_run_status: (r.last_run_status as RunStatus | null) ?? null,
    last_run_id: (r.last_run_id as string | null) ?? null,
  };
}

function runRow(r: Record<string, unknown>): Run {
  return {
    id: String(r.id),
    slug: String(r.slug),
    prompt: String(r.prompt),
    plan_json: String(r.plan_json),
    status: r.status as RunStatus,
    created_at: toNum(r.created_at),
    updated_at: toNum(r.updated_at),
    project_id: (r.project_id as string | null) ?? null,
  };
}

function ticketRow(r: Record<string, unknown>): Ticket {
  return {
    id: String(r.id),
    run_id: String(r.run_id),
    kind: r.kind as Ticket["kind"],
    title: String(r.title),
    description: String(r.description),
    status: r.status as TicketStatus,
    sequence: toNum(r.sequence),
    tokens_in: toNum(r.tokens_in),
    tokens_out: toNum(r.tokens_out),
    started_at: r.started_at == null ? null : toNum(r.started_at),
    finished_at: r.finished_at == null ? null : toNum(r.finished_at),
  };
}

// ── Public surface (matches sqliteDb shape) ──────────────────────────────

export const postgresDb: DbSurface = {
  async findOrCreateProject(args) {
    await ensureSchema();
    const pool = getPool();
    const existing = await pool.query("SELECT * FROM projects WHERE slug = $1", [args.slug]);
    if (existing.rows[0]) return projectRow(existing.rows[0]);

    const now = Date.now();
    const id = `proj_${args.slug}_${now}`;
    const display_name =
      args.display_name ??
      args.slug
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
    const compliance_tier: ComplianceTier = args.compliance_tier ?? "standard";

    await pool.query(
      `INSERT INTO projects (id, slug, display_name, initial_prompt, repo_path, created_at, last_active_at, status, org_id, compliance_tier)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, args.slug, display_name, args.initial_prompt, args.repo_path, now, now, "active", args.org_id, compliance_tier],
    );
    return {
      id,
      slug: args.slug,
      display_name,
      initial_prompt: args.initial_prompt,
      repo_path: args.repo_path,
      created_at: now,
      last_active_at: now,
      status: "active",
      org_id: args.org_id,
      compliance_tier,
    };
  },

  async getProject(id) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM projects WHERE id = $1", [id]);
    return r.rows[0] ? projectRow(r.rows[0]) : null;
  },

  async getProjectBySlug(slug) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM projects WHERE slug = $1", [slug]);
    return r.rows[0] ? projectRow(r.rows[0]) : null;
  },

  async listProjectsWithStats() {
    await ensureSchema();
    const r = await getPool().query(
      `SELECT
         p.*,
         (SELECT COUNT(*) FROM runs r WHERE r.project_id = p.id) AS build_count,
         (SELECT r.status FROM runs r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) AS last_run_status,
         (SELECT r.id FROM runs r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) AS last_run_id
       FROM projects p
       WHERE p.status = 'active'
       ORDER BY p.last_active_at DESC`,
    );
    return r.rows.map(projectStatsRow);
  },

  async touchProject(id) {
    await ensureSchema();
    await getPool().query("UPDATE projects SET last_active_at = $1 WHERE id = $2", [Date.now(), id]);
  },

  async listRunsForProject(projectId) {
    await ensureSchema();
    const r = await getPool().query(
      "SELECT * FROM runs WHERE project_id = $1 ORDER BY created_at DESC",
      [projectId],
    );
    return r.rows.map(runRow);
  },

  async createRun(args) {
    await ensureSchema();
    const now = Date.now();
    const plan_json = JSON.stringify(args.plan);
    await getPool().query(
      `INSERT INTO runs (id, slug, prompt, plan_json, status, created_at, updated_at, project_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [args.id, args.slug, args.prompt, plan_json, "planning", now, now, args.project_id],
    );
    await postgresDb.touchProject(args.project_id);
    return {
      id: args.id,
      slug: args.slug,
      prompt: args.prompt,
      plan_json,
      status: "planning",
      created_at: now,
      updated_at: now,
      project_id: args.project_id,
    };
  },

  async getRun(id) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM runs WHERE id = $1", [id]);
    return r.rows[0] ? runRow(r.rows[0]) : null;
  },

  async setRunStatus(id, status) {
    await ensureSchema();
    await getPool().query("UPDATE runs SET status = $1, updated_at = $2 WHERE id = $3", [
      status,
      Date.now(),
      id,
    ]);
    const run = await postgresDb.getRun(id);
    if (run?.project_id) {
      await postgresDb.touchProject(run.project_id);
    }
  },

  async listRuns(limit = 20) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM runs ORDER BY created_at DESC LIMIT $1", [limit]);
    return r.rows.map(runRow);
  },

  async createTicket(t) {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO tickets (id, run_id, kind, title, description, status, sequence, tokens_in, tokens_out, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [t.id, t.run_id, t.kind, t.title, t.description, t.status, t.sequence, 0, 0, null, null],
    );
    return {
      ...t,
      tokens_in: 0,
      tokens_out: 0,
      started_at: null,
      finished_at: null,
    };
  },

  async listTickets(runId) {
    await ensureSchema();
    const r = await getPool().query(
      "SELECT * FROM tickets WHERE run_id = $1 ORDER BY sequence ASC",
      [runId],
    );
    return r.rows.map(ticketRow);
  },

  async setTicketStatus(id, status, extras) {
    await ensureSchema();
    const now = Date.now();
    if (status === "running") {
      await getPool().query(
        "UPDATE tickets SET status = $1, started_at = $2 WHERE id = $3",
        [status, now, id],
      );
    } else if (status === "complete" || status === "failed") {
      await getPool().query(
        "UPDATE tickets SET status = $1, finished_at = $2, tokens_in = $3, tokens_out = $4 WHERE id = $5",
        [status, now, extras?.tokens_in ?? 0, extras?.tokens_out ?? 0, id],
      );
    } else {
      await getPool().query("UPDATE tickets SET status = $1 WHERE id = $2", [status, id]);
    }
  },

  appendLog(args) {
    // Fire-and-forget. Errors logged to stderr but never thrown — keeps
    // sync stdout/stderr handlers in lib/processes.ts uncluttered.
    void (async () => {
      try {
        await ensureSchema();
        await getPool().query(
          "INSERT INTO log_lines (run_id, ticket_id, kind, content, timestamp) VALUES ($1, $2, $3, $4, $5)",
          [args.run_id, args.ticket_id, args.kind, args.content, Date.now()],
        );
      } catch (err) {
        console.error("[db-postgres] appendLog failed:", err);
      }
    })();
  },

  async getLogsAfter(runId, afterId, limit = 200) {
    await ensureSchema();
    const r = await getPool().query(
      "SELECT * FROM log_lines WHERE run_id = $1 AND id > $2 ORDER BY id ASC LIMIT $3",
      [runId, afterId, limit],
    );
    return r.rows.map((row: Record<string, unknown>) => ({
      id: toNum(row.id),
      run_id: String(row.run_id),
      ticket_id: (row.ticket_id as string | null) ?? null,
      kind: row.kind as LogKind,
      content: String(row.content),
      timestamp: toNum(row.timestamp),
    })) as LogLine[];
  },

  // ----- Audit log + cost ledger (Phase 2.5A) -----

  async recordAuditEvent(args) {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO audit_log (timestamp, actor_type, actor_id, project_id, action, resource_type, resource_id, metadata_json, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        args.timestamp, args.actor_type, args.actor_id, args.project_id, args.action,
        args.resource_type, args.resource_id, args.metadata_json, args.ip_address, args.user_agent,
      ],
    );
  },

  async recordCostEvent(args) {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO cost_ledger (timestamp, project_id, run_id, ticket_id, agent_kind, model, input_tokens, output_tokens, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        args.timestamp, args.project_id, args.run_id, args.ticket_id, args.agent_kind, args.model,
        args.input_tokens, args.output_tokens, args.cost_usd,
      ],
    );
  },

  async summarizeProjectCost(projectId) {
    await ensureSchema();
    const total = await getPool().query(
      "SELECT COUNT(*) as c, COALESCE(SUM(cost_usd), 0) as t FROM cost_ledger WHERE project_id = $1",
      [projectId],
    );
    const byAgent = await getPool().query(
      `SELECT agent_kind, COUNT(*) as calls, COALESCE(SUM(cost_usd), 0) as total_usd
       FROM cost_ledger WHERE project_id = $1 GROUP BY agent_kind ORDER BY total_usd DESC`,
      [projectId],
    );
    return {
      total_usd: Number(total.rows[0]?.t) || 0,
      calls: Number(total.rows[0]?.c) || 0,
      by_agent: byAgent.rows.map((r: any) => ({
        agent_kind: r.agent_kind, calls: Number(r.calls), total_usd: Number(r.total_usd),
      })),
    };
  },

  async listAuditEvents(projectId, limit = 100) {
    await ensureSchema();
    const sql = projectId
      ? "SELECT * FROM audit_log WHERE project_id = $1 ORDER BY timestamp DESC LIMIT $2"
      : "SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT $1";
    const params = projectId ? [projectId, limit] : [limit];
    const r = await getPool().query(sql, params);
    return r.rows.map((row: any) => ({
      id: Number(row.id),
      timestamp: Number(row.timestamp),
      actor_type: row.actor_type,
      actor_id: row.actor_id ?? null,
      project_id: row.project_id ?? null,
      action: row.action,
      resource_type: row.resource_type ?? null,
      resource_id: row.resource_id ?? null,
      metadata_json: row.metadata_json ?? null,
    }));
  },

  // ----- Orgs -----

  async getOrg(id) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM orgs WHERE id = $1", [id]);
    return r.rows[0] ? orgRow(r.rows[0]) : null;
  },

  async getOrgBySlug(slug) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM orgs WHERE slug = $1", [slug]);
    return r.rows[0] ? orgRow(r.rows[0]) : null;
  },

  async listOrgsForUser(userId) {
    await ensureSchema();
    const r = await getPool().query(
      `SELECT o.*, m.role
       FROM orgs o
       INNER JOIN org_members m ON m.org_id = o.id
       WHERE m.user_id = $1 AND o.status = 'active'
       ORDER BY o.created_at ASC`,
      [userId],
    );
    return r.rows.map((row: Record<string, unknown>) => ({
      ...orgRow(row),
      role: row.role as OrgRole,
    }));
  },

  // ----- Users -----

  async getUser(id) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM users WHERE id = $1", [id]);
    return r.rows[0] ? userRow(r.rows[0]) : null;
  },

  async getUserByEmail(email) {
    await ensureSchema();
    const r = await getPool().query("SELECT * FROM users WHERE email = $1", [email]);
    return r.rows[0] ? userRow(r.rows[0]) : null;
  },

  async upsertUserFromGoogle(args) {
    await ensureSchema();
    const pool = getPool();
    const existing = await pool.query("SELECT * FROM users WHERE email = $1", [args.email]);
    const now = Date.now();
    if (existing.rows[0]) {
      const u = userRow(existing.rows[0]);
      await pool.query(
        `UPDATE users SET google_sub = $1, last_login_at = $2,
         display_name = COALESCE($3, display_name) WHERE id = $4`,
        [args.google_sub, now, args.display_name ?? null, u.id],
      );
      return { ...u, google_sub: args.google_sub, last_login_at: now };
    }
    const id = `user_${args.google_sub}`;
    await pool.query(
      `INSERT INTO users (id, email, display_name, google_sub, created_at, last_login_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, args.email, args.display_name ?? null, args.google_sub, now, now],
    );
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

  async getOrgMembership(orgId, userId) {
    await ensureSchema();
    const r = await getPool().query(
      "SELECT * FROM org_members WHERE org_id = $1 AND user_id = $2",
      [orgId, userId],
    );
    if (!r.rows[0]) return null;
    return {
      org_id: String(r.rows[0].org_id),
      user_id: String(r.rows[0].user_id),
      role: r.rows[0].role as OrgRole,
      added_at: toNum(r.rows[0].added_at),
    };
  },

  async addOrgMember(args) {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO org_members (org_id, user_id, role, added_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [args.org_id, args.user_id, args.role, Date.now()],
    );
  },

  async getProjectMembership(projectId, userId) {
    await ensureSchema();
    const r = await getPool().query(
      "SELECT * FROM project_members WHERE project_id = $1 AND user_id = $2",
      [projectId, userId],
    );
    if (!r.rows[0]) return null;
    return {
      project_id: String(r.rows[0].project_id),
      user_id: String(r.rows[0].user_id),
      role: r.rows[0].role as ProjectMember["role"],
      added_at: toNum(r.rows[0].added_at),
    };
  },

  // ----- Chat -----

  async appendChatMessage(args) {
    await ensureSchema();
    const now = Date.now();
    await getPool().query(
      `INSERT INTO project_messages (id, project_id, user_id, role, intent, content, run_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [args.id, args.project_id, args.user_id, args.role, args.intent ?? null, args.content, args.run_id ?? null, args.status ?? "complete", now, now],
    );
    return {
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
    } as ProjectMessage;
  },

  async updateChatMessage(id, patch) {
    await ensureSchema();
    const sets: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    if (patch.content !== undefined) { sets.push(`content = $${i++}`); params.push(patch.content); }
    if (patch.intent !== undefined) { sets.push(`intent = $${i++}`); params.push(patch.intent); }
    if (patch.status !== undefined) { sets.push(`status = $${i++}`); params.push(patch.status); }
    if (patch.run_id !== undefined) { sets.push(`run_id = $${i++}`); params.push(patch.run_id); }
    if (sets.length === 0) return;
    sets.push(`updated_at = $${i++}`); params.push(Date.now());
    params.push(id);
    await getPool().query(`UPDATE project_messages SET ${sets.join(", ")} WHERE id = $${i}`, params);
  },

  async listChatMessages(projectId, limit = 200) {
    await ensureSchema();
    const r = await getPool().query(
      "SELECT * FROM project_messages WHERE project_id = $1 ORDER BY created_at ASC LIMIT $2",
      [projectId, limit],
    );
    return r.rows.map((row: Record<string, unknown>): ProjectMessage => ({
      id: String(row.id),
      project_id: String(row.project_id),
      user_id: (row.user_id as string | null) ?? null,
      role: row.role as ChatRole,
      intent: (row.intent as ChatIntent | null) ?? null,
      content: String(row.content),
      run_id: (row.run_id as string | null) ?? null,
      status: row.status as ChatStatus,
      created_at: toNum(row.created_at),
      updated_at: toNum(row.updated_at),
    }));
  },

  // ----- Planning plans (persist drafted plans across HTTP turns) -----

  async savePlan(args) {
    await ensureSchema();
    const now = Date.now();
    await getPool().query(
      `INSERT INTO planning_plans (id, project_id, slug, plan_json, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, 'drafted', $5, $5)
       ON CONFLICT (id) DO UPDATE SET plan_json = EXCLUDED.plan_json, updated_at = EXCLUDED.updated_at`,
      [args.id, args.project_id, args.slug, JSON.stringify(args.plan), now],
    );
  },

  async getPlan(planId) {
    await ensureSchema();
    const r = await getPool().query(
      `SELECT id, project_id, slug, plan_json, status, run_id FROM planning_plans WHERE id = $1`,
      [planId],
    );
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    // pg returns jsonb as a parsed object already
    const plan = typeof row.plan_json === "string" ? JSON.parse(row.plan_json) : row.plan_json;
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      slug: String(row.slug),
      plan,
      status: String(row.status),
      run_id: (row.run_id as string | null) ?? null,
    };
  },

  async setPlanStatus(planId, status, runId) {
    await ensureSchema();
    const now = Date.now();
    if (runId) {
      await getPool().query(
        `UPDATE planning_plans SET status = $1, run_id = $2, updated_at = $3 WHERE id = $4`,
        [status, runId, now, planId],
      );
    } else {
      await getPool().query(
        `UPDATE planning_plans SET status = $1, updated_at = $2 WHERE id = $3`,
        [status, now, planId],
      );
    }
  },
};
