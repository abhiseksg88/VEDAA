// lib/tenant-db.ts
//
// Per-tenant database provisioning on the shared Cloud SQL Postgres instance.
// Each scaffolded project gets its own database (`tenant_<slug>`) inside the
// same Cloud SQL instance that hosts the control plane — replaces the
// per-project Docker Postgres container that the orchestrator used to spin up
// via docker-compose.yml.
//
// Why a database (not a schema):
//   - The generated FastAPI/alembic/SQLAlchemy stack already consumes a
//     DATABASE_URL with a database name. Swapping the database name is a
//     one-line URL change instead of plumbing search_path through asyncpg,
//     SQLAlchemy, and alembic.
//   - Cleaner blast radius: dropping a tenant is one DROP DATABASE statement;
//     no risk of leaking objects into a shared `public` schema.
//   - Future PHI tier can swap a tenant onto a dedicated Cloud SQL instance
//     just by pointing VEDAA_TENANT_DB_HOST elsewhere — no app-code changes.
//
// Connection model:
//   - Builder VM (build time): connects via Cloud SQL Auth Proxy on
//     localhost:5435 (or whatever DB_HOST/PORT is set to in builder.env).
//   - Deployed tenant Cloud Run: connects via Unix socket /cloudsql/<conn>
//     using --add-cloudsql-instances on the per-tenant Cloud Run service.
//
// Env vars consumed:
//   DB_HOST / DB_PORT / DB_USER / DB_PASSWORD
//     The shared Cloud SQL instance, reachable from wherever this code runs
//     (builder VM = 127.0.0.1:5435 via Auth Proxy; control-plane Cloud Run =
//     /cloudsql/<conn>). Same vars the control plane already uses in
//     lib/db-postgres.ts — single source of truth.
//   VEDAA_TENANT_CLOUDSQL_CONNECTION
//     project:region:instance form of the shared Cloud SQL instance, e.g.
//     `careplix-devos:us-central1:vedaa-control`. Required for tenantDeployUrl
//     so the per-tenant Cloud Run service can mount the right Unix socket.

import { Pool } from "pg";

let _adminPool: Pool | null = null;

function pgIdent(slug: string): string {
  // Postgres identifiers: lowercase, max 63 chars, [a-z0-9_]. Vedaa slugs are
  // kebab-case; convert hyphens to underscores. Defensive cap at 50 leaves
  // room for the `tenant_` prefix.
  const safe = slug.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!safe) throw new Error(`[tenant-db] empty/invalid slug: ${JSON.stringify(slug)}`);
  return safe.slice(0, 50);
}

export function tenantDbName(slug: string): string {
  return `tenant_${pgIdent(slug)}`;
}

function adminPool(): Pool {
  if (_adminPool) return _adminPool;
  const host = process.env.DB_HOST;
  const user = process.env.DB_USER;
  const password = process.env.DB_PASSWORD;
  if (!host || !user || !password) {
    throw new Error(
      "[tenant-db] DB_HOST/DB_USER/DB_PASSWORD must be set to provision tenant databases. " +
      "On the builder VM these come from /etc/vedaa/builder.env (Cloud SQL Auth Proxy).",
    );
  }
  const port = process.env.DB_PORT ? Number(process.env.DB_PORT) : undefined;
  _adminPool = new Pool({
    host,
    ...(port ? { port } : {}),
    user,
    password,
    database: "postgres", // maintenance DB; required for CREATE/DROP DATABASE
    max: 2,
    idleTimeoutMillis: 10_000,
  });
  _adminPool.on("error", (err) => console.error("[tenant-db] admin pool error:", err));
  return _adminPool;
}

/**
 * Idempotent: creates `tenant_<slug>` if missing, returns the database name.
 * Safe to call on every build. CREATE DATABASE cannot run inside a transaction
 * — node-pg autocommits single statements, which is why we don't BEGIN here.
 *
 * The tenant role inherits CREATE/USAGE on the database via OWNER, so alembic
 * can create tables, extensions, etc. without further GRANTs.
 */
export async function provisionTenantDb(slug: string): Promise<string> {
  const dbName = tenantDbName(slug);
  const pool = adminPool();
  const exists = await pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (exists.rows.length > 0) return dbName;

  const owner = process.env.DB_USER!;
  // dbName + owner are derived from a sanitised slug + env user — both safe
  // to inline. Postgres identifier quoting still applied for defence in depth.
  await pool.query(`CREATE DATABASE "${dbName}" OWNER "${owner}"`);
  return dbName;
}

/**
 * Force-drops the tenant database, terminating any open connections first.
 * WITH (FORCE) requires PG13+; the shared instance is PG15.
 */
export async function dropTenantDb(slug: string): Promise<void> {
  const dbName = tenantDbName(slug);
  const pool = adminPool();
  await pool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
}

/**
 * Connection URL the BUILDER uses at build time (alembic, scratch queries).
 * Resolves DB_HOST/PORT/USER/PASSWORD straight from env. On the builder VM
 * these point at the Cloud SQL Auth Proxy on 127.0.0.1:5435.
 */
export function tenantBuildUrl(slug: string): string {
  const dbName = tenantDbName(slug);
  const host = process.env.DB_HOST;
  const user = process.env.DB_USER;
  const password = process.env.DB_PASSWORD;
  if (!host || !user || !password) {
    throw new Error("[tenant-db] DB_HOST/DB_USER/DB_PASSWORD must be set for tenantBuildUrl");
  }
  const port = process.env.DB_PORT ?? "5432";
  return `postgresql+asyncpg://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${dbName}`;
}

/**
 * Connection URL the DEPLOYED tenant uses at runtime, inside its own Cloud Run
 * service. Uses Unix-socket form so Cloud Run's --add-cloudsql-instances mount
 * works; the password is supplied via Secret Manager binding (not via this URL)
 * — but the URL still embeds it as a default for parity. Production deploys
 * SHOULD pass DB_PASSWORD as a separate env var via Secret Manager and
 * construct the URL inside the container.
 *
 * For the simpler v1 path, the per-tenant cloudbuild.yaml writes this URL into
 * the Cloud Run service env (`--set-env-vars=DATABASE_URL=...`) and binds the
 * password via Secret Manager. That keeps the URL readable in `gcloud run
 * services describe` output without leaking the password.
 */
export function tenantDeployUrl(slug: string, opts?: { withPassword?: boolean }): string {
  const dbName = tenantDbName(slug);
  const conn = process.env.VEDAA_TENANT_CLOUDSQL_CONNECTION;
  if (!conn) {
    throw new Error(
      "[tenant-db] VEDAA_TENANT_CLOUDSQL_CONNECTION must be set " +
      "(project:region:instance form, e.g. careplix-devos:us-central1:vedaa-control)",
    );
  }
  const user = process.env.DB_USER ?? "vedaa";
  if (opts?.withPassword) {
    const password = process.env.DB_PASSWORD ?? "";
    return `postgresql+asyncpg://${encodeURIComponent(user)}:${encodeURIComponent(password)}@/${dbName}?host=/cloudsql/${conn}`;
  }
  // No password embedded — Cloud Run reads it from Secret Manager and
  // SQLAlchemy picks it up via PGPASSWORD or libpq lookup. The control plane
  // builder uses this form to avoid leaking the password through cloudbuild
  // substitutions (which would persist in build history).
  return `postgresql+asyncpg://${encodeURIComponent(user)}@/${dbName}?host=/cloudsql/${conn}`;
}

export function tenantCloudSqlConnection(): string {
  const conn = process.env.VEDAA_TENANT_CLOUDSQL_CONNECTION;
  if (!conn) {
    throw new Error("[tenant-db] VEDAA_TENANT_CLOUDSQL_CONNECTION must be set");
  }
  return conn;
}
