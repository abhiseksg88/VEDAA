"use client";

import { useEffect, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";

interface AuditEvent {
  id: number;
  timestamp: number;
  actor_type: string;
  actor_id: string | null;
  project_id: string | null;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  metadata_json: string | null;
}

const ACTOR_COLOR: Record<string, string> = {
  user: "text-accent",
  planning_agent: "text-blue-700",
  builder_agent: "text-purple-700",
  system: "text-ink-mute",
};

function AuditBody() {
  const params = useSearchParams();
  const slug = params.get("slug");
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    const url = slug ? `/api/admin/audit?slug=${slug}&limit=200` : `/api/admin/audit?limit=200`;
    fetch(url)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => setEvents(d.events ?? []))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [slug]);

  return (
    <div className="space-y-6">
      <div>
        {slug && (
          <Link href={`/projects/${slug}`} className="font-mono text-xs text-ink-mute hover:text-ink">
            ← back to {slug}
          </Link>
        )}
        <h1 className="font-display text-3xl font-medium mt-2">
          Audit log {slug ? `· ${slug}` : "· all projects"}
        </h1>
        <p className="font-sans text-sm text-ink-mute mt-1">
          Immutable record of every Planning Agent decision, build, deploy, and sensitive action.
        </p>
      </div>

      {error && <p className="text-red-600 font-sans text-sm">{error}</p>}
      {loading && <p className="text-ink-mute font-sans text-sm">Loading…</p>}

      {!loading && events.length === 0 && (
        <p className="font-sans text-sm text-ink-mute">
          No audit events yet. They'll start showing once builds + Planning Agent activity happen.
        </p>
      )}

      {!loading && events.length > 0 && (
        <div className="border-hairline rounded-lg overflow-hidden">
          <table className="w-full font-sans text-sm">
            <thead className="bg-paper-deep">
              <tr className="text-left">
                <th className="py-2 px-3 font-medium text-ink-mute text-xs uppercase tracking-caps">Time</th>
                <th className="py-2 px-3 font-medium text-ink-mute text-xs uppercase tracking-caps">Actor</th>
                <th className="py-2 px-3 font-medium text-ink-mute text-xs uppercase tracking-caps">Action</th>
                <th className="py-2 px-3 font-medium text-ink-mute text-xs uppercase tracking-caps">Resource</th>
                <th className="py-2 px-3 font-medium text-ink-mute text-xs uppercase tracking-caps">Detail</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => {
                const meta = e.metadata_json ? JSON.parse(e.metadata_json) : {};
                const detail =
                  meta.slug ?? meta.live_url ?? meta.error ?? meta.intent ?? meta.target_url ?? "";
                return (
                  <tr key={e.id} className="border-t-hairline hover:bg-paper-deep/50">
                    <td className="py-2 px-3 font-mono text-xs text-ink-mute whitespace-nowrap">
                      {new Date(e.timestamp).toLocaleString()}
                    </td>
                    <td className={`py-2 px-3 font-mono text-xs ${ACTOR_COLOR[e.actor_type] ?? "text-ink"}`}>
                      {e.actor_type}
                    </td>
                    <td className="py-2 px-3 font-mono text-xs text-ink">
                      {e.action}
                    </td>
                    <td className="py-2 px-3 font-mono text-xs text-ink-mute">
                      {e.resource_type ? `${e.resource_type}:${e.resource_id ?? "—"}` : "—"}
                    </td>
                    <td className="py-2 px-3 font-mono text-xs text-ink-soft truncate max-w-xs">
                      {String(detail)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function AuditPage() {
  return (
    <main className="max-w-6xl mx-auto px-8 py-10">
      <Suspense fallback={<p className="text-ink-mute font-sans text-sm">Loading…</p>}>
        <AuditBody />
      </Suspense>
    </main>
  );
}
