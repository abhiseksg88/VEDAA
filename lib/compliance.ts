// lib/compliance.ts
//
// Compliance-tier enforcement. Each project has compliance_tier ∈ {standard, phi}.
// PHI-tier projects must NEVER deploy through the standard tenant pipeline
// (Netlify + shared Cloud Run). They route through a per-tenant all-GCP pipeline
// that supports BAA — Cloud Run + Cloud SQL + Cloud Storage all in the customer's
// project, with appropriate logging.
//
// This guard is called from the orchestrator (and Planning Agent) before any
// deploy. It's a hard gate: returns false → caller must abort.

import { db } from "./db";
import * as audit from "./audit";

export type ComplianceTier = "standard" | "phi";

export async function canDeployStandardTier(projectId: string | null): Promise<{
  ok: boolean;
  reason: string | null;
  tier: ComplianceTier | "unknown";
}> {
  if (!projectId) {
    return { ok: true, reason: null, tier: "unknown" };  // legacy flows pre-multi-tenant
  }
  const project = await db.getProject(projectId);
  if (!project) {
    return { ok: false, reason: "project not found", tier: "unknown" };
  }
  const tier = (project.compliance_tier ?? "standard") as ComplianceTier;
  if (tier === "phi") {
    audit.record({
      actor_type: "system",
      action: "compliance_block",
      project_id: projectId,
      resource_type: "project",
      resource_id: projectId,
      metadata: {
        tier: "phi",
        attempted: "standard_tier_deploy",
        reason: "PHI projects require dedicated all-GCP pipeline (not yet implemented)",
      },
    });
    return {
      ok: false,
      reason: "PHI-tier projects can only deploy through the dedicated all-GCP pipeline. Standard-tier deploy refused.",
      tier: "phi",
    };
  }
  return { ok: true, reason: null, tier: "standard" };
}
