"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

interface CostSummary {
  project: { slug: string; name: string };
  total_usd: number;
  calls: number;
  by_agent: Array<{ agent_kind: string; calls: number; total_usd: number }>;
}

function CostBody() {
  const params = useSearchParams();
  const slug = params.get("slug");
  const [data, setData] = useState<CostSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!slug) return;
    fetch(`/api/admin/cost?slug=${slug}`)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then(setData)
      .catch((e) => setError(e.message));
  }, [slug]);

  if (!slug) {
    return <p className="text-ink-mute font-sans text-sm">Pass <code>?slug=&lt;project&gt;</code></p>;
  }
  if (error) {
    return <p className="text-red-600 font-sans text-sm">Error: {error}</p>;
  }
  if (!data) return <p className="text-ink-mute font-sans text-sm">Loading…</p>;

  return (
    <div className="space-y-8">
      <div>
        <Link href={`/projects/${slug}`} className="font-mono text-xs text-ink-mute hover:text-ink">
          ← back to {data.project.name}
        </Link>
        <h1 className="font-display text-3xl font-medium mt-2">Cost · {data.project.name}</h1>
      </div>

      <div className="grid grid-cols-2 gap-6">
        <div className="p-6 border-hairline rounded-lg bg-paper">
          <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-1">
            Total
          </p>
          <p className="font-mono text-3xl font-medium">${data.total_usd.toFixed(4)}</p>
        </div>
        <div className="p-6 border-hairline rounded-lg bg-paper">
          <p className="font-sans text-xs uppercase tracking-caps text-ink-mute mb-1">
            Model calls
          </p>
          <p className="font-mono text-3xl font-medium">{data.calls.toLocaleString()}</p>
        </div>
      </div>

      <div>
        <h2 className="font-display text-lg mb-3">Breakdown by agent</h2>
        {data.by_agent.length === 0 ? (
          <p className="font-sans text-sm text-ink-mute">No usage recorded yet.</p>
        ) : (
          <table className="w-full font-sans text-sm">
            <thead>
              <tr className="border-b-hairline text-left">
                <th className="py-2 font-medium text-ink-mute">Agent</th>
                <th className="py-2 font-medium text-ink-mute text-right">Calls</th>
                <th className="py-2 font-medium text-ink-mute text-right">Cost (USD)</th>
              </tr>
            </thead>
            <tbody>
              {data.by_agent.map((r) => (
                <tr key={r.agent_kind} className="border-b-hairline">
                  <td className="py-3 font-mono text-xs">{r.agent_kind}</td>
                  <td className="py-3 text-right font-mono text-xs">{r.calls}</td>
                  <td className="py-3 text-right font-mono text-xs">${r.total_usd.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

export default function CostPage() {
  return (
    <main className="max-w-4xl mx-auto px-8 py-10">
      <Suspense fallback={<p className="text-ink-mute font-sans text-sm">Loading…</p>}>
        <CostBody />
      </Suspense>
    </main>
  );
}
