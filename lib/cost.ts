// lib/cost.ts
//
// Per-call cost ledger. Every Anthropic API call by any agent lands here
// with input/output token counts and computed USD cost. Used for:
//   - Per-project cost transparency in the workspace UI
//   - Foundation for per-tenant billing in Phase 3
//   - Detecting runaway sessions (alert at $X budget cap)
//
// Pricing reference (per 1M tokens, as of 2026-05; update as Anthropic publishes):
//   claude-opus-4-7         $15 in / $75 out
//   claude-sonnet-4-6       $3  in / $15 out
//   claude-haiku-4-5        $0.80 in / $4 out
//
// Sourced from the Anthropic pricing page; if a model isn't in the table we
// fall back to Sonnet rates (conservative).

import { db } from "./db";

export type AgentKind =
  | "planning"      // Planning Agent (Opus 4.7)
  | "backend"       // Builder backend agent
  | "frontend"      // Builder frontend agent
  | "verifier"      // Builder verifier agent
  | "fix"           // Builder fix agent
  | "router"        // Chat router-agent.ts
  | "explain"       // Chat explain-agent.ts
  | "summarizer"    // Auto-compact summarizer
  | "watchdog";     // Daily digest

interface PriceRow {
  inputPerMillion: number;
  outputPerMillion: number;
}

const PRICING: Record<string, PriceRow> = {
  "claude-opus-4-7":     { inputPerMillion: 15,   outputPerMillion: 75 },
  "claude-sonnet-4-6":   { inputPerMillion: 3,    outputPerMillion: 15 },
  "claude-sonnet-4-5":   { inputPerMillion: 3,    outputPerMillion: 15 }, // legacy alias
  "claude-haiku-4-5":    { inputPerMillion: 0.80, outputPerMillion: 4 },
};

const FALLBACK: PriceRow = PRICING["claude-sonnet-4-6"];

export function priceFor(model: string): PriceRow {
  const exact = PRICING[model];
  if (exact) return exact;
  // Tolerate version suffixes like "claude-sonnet-4-5-20251022".
  const family = Object.keys(PRICING).find(k => model.startsWith(k));
  return family ? PRICING[family] : FALLBACK;
}

export function computeUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = priceFor(model);
  return (
    (inputTokens / 1_000_000) * price.inputPerMillion +
    (outputTokens / 1_000_000) * price.outputPerMillion
  );
}

export interface CostEvent {
  project_id?: string | null;
  run_id?: string | null;
  ticket_id?: string | null;
  agent_kind: AgentKind;
  model: string;
  input_tokens: number;
  output_tokens: number;
}

/**
 * Fire-and-forget. Computes USD from token counts + model pricing.
 * Never throws — cost-tracking failures must not break user flows.
 */
export function record(event: CostEvent): void {
  const cost_usd = computeUsd(event.model, event.input_tokens, event.output_tokens);
  void (async () => {
    try {
      await db.recordCostEvent({
        timestamp: Date.now(),
        project_id: event.project_id ?? null,
        run_id: event.run_id ?? null,
        ticket_id: event.ticket_id ?? null,
        agent_kind: event.agent_kind,
        model: event.model,
        input_tokens: event.input_tokens,
        output_tokens: event.output_tokens,
        cost_usd,
      });
    } catch (err) {
      console.error("[cost] failed to record event:", event.agent_kind, err);
    }
  })();
}
