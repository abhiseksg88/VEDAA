"use client";

import { useEffect, useState } from "react";
import { Loader2, AlertCircle, FileQuestion, FileWarning, Copy, Check, FolderTree } from "lucide-react";

type ContentResponse =
  | {
      content: string;
      language: string;
      size: number;
      modified: number;
      encoding: "utf-8" | "latin-1";
      highlighted: boolean;
      highlightFailed?: { reason: string };
      shikiTimeMs?: number;
    }
  | {
      tooLarge?: true;
      binary?: true;
      size: number;
      hint: string;
    }
  | {
      error: string;
      hint?: string;
    };

interface FileViewerProps {
  slug: string;
  path: string | null;
}

export function FileViewer({ slug, path }: FileViewerProps) {
  const [data, setData] = useState<ContentResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [pathCopied, setPathCopied] = useState(false);

  useEffect(() => {
    if (!path) {
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetch(`/api/projects/${slug}/files/content?path=${encodeURIComponent(path)}`)
      .then((r) => r.json())
      .then((body) => {
        if (cancelled) return;
        setData(body);
      })
      .catch((err) => {
        if (cancelled) return;
        setData({ error: "network_error", hint: err?.message ?? "Failed to fetch" });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [slug, path]);

  // Empty state — no file selected
  if (!path) {
    return (
      <div className="h-full flex items-center justify-center bg-paper">
        <div className="text-center max-w-sm space-y-3 px-8">
          <div className="w-12 h-12 rounded-full bg-paper-deep flex items-center justify-center mx-auto">
            <FolderTree size={20} className="text-ink-faint" strokeWidth={1.75} />
          </div>
          <p className="font-display text-base text-ink">Select a file to view</p>
          <p className="font-sans text-sm text-ink-mute">
            Browse the tree on the left to see the code that was generated for this project.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-paper">
      {/* File header */}
      <div className="px-6 py-3 border-b-hairline flex items-center justify-between gap-4 flex-shrink-0">
        <div className="flex-1 min-w-0">
          <p className="font-mono text-xs text-ink truncate">{path}</p>
          {data && "highlighted" in data && (
            <FileMeta data={data} />
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={() => {
              navigator.clipboard.writeText(path).then(() => {
                setPathCopied(true);
                setTimeout(() => setPathCopied(false), 1500);
              });
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs text-ink-mute hover:text-ink transition-colors rounded font-sans"
            title="Copy path"
          >
            {pathCopied ? (
              <>
                <Check size={11} strokeWidth={2.25} className="text-accent" />
                <span className="text-accent">Copied</span>
              </>
            ) : (
              <>
                <Copy size={11} strokeWidth={2.25} />
                <span>Copy path</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* File body */}
      <div className="flex-1 overflow-auto">
        {loading && (
          <div className="h-full flex items-center justify-center">
            <Loader2 size={20} className="animate-spin text-ink-faint" strokeWidth={1.75} />
          </div>
        )}

        {!loading && data && "error" in data && (
          <ErrorState
            error={data.error}
            hint={data.hint}
          />
        )}

        {!loading && data && "tooLarge" in data && data.tooLarge && (
          <InfoState
            icon={<FileWarning size={20} className="text-[#B8730F]" strokeWidth={1.75} />}
            title="File is too large to view"
            hint={data.hint}
            iconBg="#FFF3E0"
          />
        )}

        {!loading && data && "binary" in data && data.binary && (
          <InfoState
            icon={<FileQuestion size={20} className="text-ink-mute" strokeWidth={1.75} />}
            title="Binary file"
            hint={data.hint}
            iconBg="bg-paper-deep"
          />
        )}

        {!loading && data && "content" in data && (
          <div
            className="vedaa-code-viewer"
            dangerouslySetInnerHTML={{ __html: data.content }}
          />
        )}
      </div>
    </div>
  );
}

function FileMeta({ data }: { data: Extract<ContentResponse, { highlighted: boolean }> }) {
  const parts: string[] = [];
  parts.push(formatSize(data.size));
  parts.push(data.language);
  if (data.encoding === "latin-1") parts.push("latin-1 encoding");
  if (data.highlightFailed) parts.push("plain text (highlight unavailable)");
  return (
    <p className="font-mono text-[10px] text-ink-faint mt-0.5">{parts.join(" · ")}</p>
  );
}

function ErrorState({ error, hint }: { error: string; hint?: string }) {
  const friendlyMap: Record<string, string> = {
    file_not_found: "This file no longer exists",
    project_not_found: "Project not found",
    permission_denied: "Can't read this file",
    invalid_path: "Invalid file path",
    is_a_directory: "That's a directory, not a file",
    network_error: "Network error",
    read_failed: "Couldn't read this file",
    stat_failed: "Couldn't read file metadata",
  };
  const title = friendlyMap[error] ?? "Couldn't load this file";

  return (
    <div className="h-full flex items-center justify-center px-8">
      <div className="text-center max-w-sm space-y-3">
        <div className="w-12 h-12 rounded-full bg-[#FFEDED] flex items-center justify-center mx-auto">
          <AlertCircle size={20} className="text-[#A0524D]" strokeWidth={1.75} />
        </div>
        <p className="font-display text-base text-ink">{title}</p>
        {hint && <p className="font-sans text-sm text-ink-mute">{hint}</p>}
      </div>
    </div>
  );
}

function InfoState({
  icon,
  title,
  hint,
  iconBg,
}: {
  icon: React.ReactNode;
  title: string;
  hint: string;
  iconBg?: string;
}) {
  // iconBg can be a hex color or a tailwind class
  const bgStyle = iconBg?.startsWith("#") ? { background: iconBg } : undefined;
  const bgClass = iconBg && !iconBg.startsWith("#") ? iconBg : "";
  return (
    <div className="h-full flex items-center justify-center px-8">
      <div className="text-center max-w-sm space-y-3">
        <div
          className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto ${bgClass}`}
          style={bgStyle}
        >
          {icon}
        </div>
        <p className="font-display text-base text-ink">{title}</p>
        <p className="font-sans text-sm text-ink-mute">{hint}</p>
      </div>
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
