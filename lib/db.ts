// lib/db.ts
//
// Database dispatcher. Picks the SQLite or Postgres backend based on the
// DATABASE_URL env var:
//   - present  → Postgres (cloud / Cloud SQL)
//   - absent   → SQLite at ~/.vedaa/runs.db (local dev)
//
// All public methods are async (return Promises) — even SQLite, so callers
// can await the same shape regardless of backend. The one exception is
// `appendLog`, which is sync void-returning so it can be called from sync
// stdout/stderr handlers in lib/processes.ts. Postgres impl fire-and-forgets
// the network round-trip internally.

import { sqliteDb, type DbSurface } from "./db-sqlite";
import { postgresDb } from "./db-postgres";

// Re-export types used by the rest of the codebase.
export type {
  RunStatus,
  TicketStatus,
  TicketKind,
  LogKind,
  ProjectStatus,
  Project,
  Run,
  Ticket,
  LogLine,
  ProjectWithStats,
  DbSurface,
  Org,
  User,
  OrgMember,
  ProjectMember,
  OrgRole,
  ProjectRole,
  ComplianceTier,
  ProjectMessage,
  ChatRole,
  ChatIntent,
  ChatStatus,
} from "./db-sqlite";

const usePostgres = !!(
  process.env.DATABASE_URL ||
  (process.env.DB_HOST && process.env.DB_USER && process.env.DB_PASSWORD && process.env.DB_NAME)
);
console.log(`[db] backend=${usePostgres ? "postgres" : "sqlite (~/.vedaa/runs.db)"}`);

export const db: DbSurface = usePostgres ? postgresDb : sqliteDb;
