"use client";

import { Check, X, MessageSquare } from "lucide-react";

export interface ApprovalCardPlan {
  intent: "add" | "fix" | "refactor";
  summary: string;
  scope: string[];
  do_not_touch?: string[];
  schema_changes?: Array<{ operation: string; table: string; detail?: string }>;
  tickets: Array<{ kind: string; title: string; description: string }>;
  regression_risk: "low" | "medium" | "high";
  rationale: string;
}

interface Props {
  plan: ApprovalCardPlan;
  planId: string;
  message: string;
  onApprove: (planId: string) => void;
  onDiscussMore: (planId: string) => void;
  onCancel: (planId: string) => void;
  disabled?: boolean;
}

export function ApprovalCard({
  plan, planId, message, onApprove, onDiscussMore, onCancel, disabled,
}: Props) {
  const intentLabel = plan.intent.toUpperCase();
  const riskColor = {
    low: "text-accent",
    medium: "text-amber-600",
    high: "text-red-600",
  }[plan.regression_risk];

  return (
    <div className="my-4 rounded-lg border-hairline bg-white shadow-sm overflow-hidden">
      {message && (
        <div className="px-5 py-3 border-b-hairline bg-paper">
          <p className="font-sans text-sm text-ink-soft leading-relaxed">{message}</p>
        </div>
      )}

      <div className="px-5 py-4 space-y-4">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-xs uppercase tracking-caps text-ink-mute">{intentLabel}</span>
          <span className="font-display text-base font-medium text-ink">{plan.summary}</span>
        </div>

        <div>
          <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-1.5">
            Files I'll touch ({plan.scope.length})
          </p>
          <ul className="font-mono text-xs text-ink-soft space-y-0.5">
            {plan.scope.map((p) => (
              <li key={p} className="flex items-baseline gap-2">
                <span className="text-accent">+</span>
                <span>{p}</span>
              </li>
            ))}
          </ul>
        </div>

        {plan.schema_changes && plan.schema_changes.length > 0 && (
          <div>
            <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-1.5">
              Schema changes
            </p>
            <ul className="font-mono text-xs text-ink-soft space-y-0.5">
              {plan.schema_changes.map((s, i) => (
                <li key={i}>
                  • {s.operation} <span className="font-medium">{s.table}</span>
                  {s.detail ? <span className="text-ink-mute"> — {s.detail}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        )}

        {plan.do_not_touch && plan.do_not_touch.length > 0 && (
          <div>
            <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-1.5">
              Won't touch
            </p>
            <ul className="font-mono text-xs text-ink-faint space-y-0.5">
              {plan.do_not_touch.map((p) => (
                <li key={p} className="flex items-baseline gap-2">
                  <span>–</span><span>{p}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {plan.rationale && (
          <div>
            <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-1.5">
              Rationale
            </p>
            <p className="font-sans text-sm text-ink-soft leading-relaxed">{plan.rationale}</p>
          </div>
        )}

        <div className="flex items-center gap-3 pt-1 font-sans text-xs">
          <span className="text-ink-faint">Risk:</span>
          <span className={`font-medium ${riskColor}`}>{plan.regression_risk}</span>
          <span className="text-ink-faint">·</span>
          <span className="text-ink-faint">{plan.tickets.length} ticket{plan.tickets.length === 1 ? "" : "s"}</span>
        </div>
      </div>

      <div className="px-5 py-3 border-t-hairline bg-paper-deep flex items-center gap-2">
        <button
          onClick={() => onApprove(planId)}
          disabled={disabled}
          className="inline-flex items-center gap-2 px-4 py-2 bg-ink text-paper rounded-md font-sans font-medium text-sm hover:opacity-90 transition-opacity disabled:opacity-50"
        >
          <Check size={14} strokeWidth={2.5} />
          <span>Approve & Build</span>
        </button>
        <button
          onClick={() => onDiscussMore(planId)}
          disabled={disabled}
          className="inline-flex items-center gap-2 px-4 py-2 border-hairline rounded-md font-sans font-medium text-sm hover:bg-paper transition-colors disabled:opacity-50"
        >
          <MessageSquare size={14} strokeWidth={2.25} />
          <span>Discuss more</span>
        </button>
        <button
          onClick={() => onCancel(planId)}
          disabled={disabled}
          className="inline-flex items-center gap-1.5 px-3 py-2 font-sans text-sm text-ink-mute hover:text-ink transition-colors disabled:opacity-50"
        >
          <X size={14} strokeWidth={2.25} />
          <span>Cancel</span>
        </button>
      </div>
    </div>
  );
}
