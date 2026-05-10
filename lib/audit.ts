// lib/audit.ts
//
// Append-only governance log. Every meaningful action by an actor (user,
// Planning Agent, builder agent, system) lands here with a timestamp and
// structured metadata. Used for:
//   - SOC2 / BAA evidence (who did what, when)
//   - Admin /audit page (timeline view + CSV export)
//   - Forensics when a tenant build does something unexpected
//
// Never UPDATE or DELETE rows. The only operation is `record()`. Retention
// is policy-driven (Phase 3); for now we keep everything.

import { db } from "./db";

export type ActorType = "user" | "planning_agent" | "builder_agent" | "system";

/**
 * Common action verbs. Add new ones as we grow but keep them stable —
 * downstream UIs and exports key off these strings.
 */
export type AuditAction =
  // Planning Agent lifecycle
  | "planning_session_started"
  | "plan_drafted"
  | "plan_revised"
  | "plan_approved"
  | "plan_rejected"
  | "plan_cancelled"
  // Build lifecycle
  | "build_dispatched"
  | "build_started"
  | "build_completed"
  | "build_failed"
  | "deploy_dispatched"
  | "deploy_succeeded"
  | "deploy_failed"
  // Sensitive operations
  | "secret_accessed"
  | "tenant_db_query"
  | "compliance_tier_changed"
  | "iam_changed"
  // System events
  | "stuck_run_force_failed"
  | "auto_compact_triggered"
  // Catch-all
  | (string & {});

export interface AuditRecord {
  timestamp?: number;             // defaults to Date.now()
  actor_type: ActorType;
  actor_id?: string | null;
  project_id?: string | null;
  action: AuditAction;
  resource_type?: string | null;  // 'project' | 'run' | 'plan' | 'tenant_db' | 'secret'
  resource_id?: string | null;
  metadata?: Record<string, unknown> | null;
  ip_address?: string | null;
  user_agent?: string | null;
}

/**
 * Fire-and-forget. Never throws — audit failures must not break user flows.
 * Logs to stderr so a misconfigured DB still leaves a trail.
 */
export function record(args: AuditRecord): void {
  void (async () => {
    try {
      await db.recordAuditEvent({
        timestamp: args.timestamp ?? Date.now(),
        actor_type: args.actor_type,
        actor_id: args.actor_id ?? null,
        project_id: args.project_id ?? null,
        action: args.action,
        resource_type: args.resource_type ?? null,
        resource_id: args.resource_id ?? null,
        metadata_json: args.metadata ? JSON.stringify(args.metadata) : null,
        ip_address: args.ip_address ?? null,
        user_agent: args.user_agent ?? null,
      });
    } catch (err) {
      console.error("[audit] failed to record event:", args.action, err);
    }
  })();
}
