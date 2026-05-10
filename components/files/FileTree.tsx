"use client";

import { useState, useCallback, useEffect } from "react";
import {
  Folder,
  FolderOpen,
  File,
  ChevronRight,
  ChevronDown,
  Loader2,
  AlertCircle,
  EyeOff,
  Eye,
} from "lucide-react";

interface TreeEntry {
  name: string;
  type: "file" | "dir";
  size: number;
  modified: number;
  hidden: boolean;
}

interface TreeResponse {
  path: string;
  entries: TreeEntry[];
  truncated?: boolean;
  total?: number;
}

interface FileTreeProps {
  slug: string;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
}

export function FileTree({ slug, selectedPath, onSelectFile }: FileTreeProps) {
  const [showHidden, setShowHidden] = useState(false);

  return (
    <div className="h-full flex flex-col bg-paper-deep">
      {/* Tree header */}
      <div className="px-4 py-2 border-b-hairline flex items-center justify-between">
        <p className="font-sans text-xs uppercase tracking-caps text-ink-mute">Files</p>
        <button
          onClick={() => setShowHidden((s) => !s)}
          className="inline-flex items-center gap-1.5 px-2 py-1 text-xs text-ink-mute hover:text-ink transition-colors rounded font-sans"
          title={showHidden ? "Hide system files" : "Show hidden files"}
        >
          {showHidden ? <Eye size={12} strokeWidth={2.25} /> : <EyeOff size={12} strokeWidth={2.25} />}
          <span>{showHidden ? "All" : "Visible"}</span>
        </button>
      </div>

      {/* Tree body */}
      <div className="flex-1 overflow-y-auto py-2">
        <DirectoryNode
          slug={slug}
          path=""
          name={slug}
          showHidden={showHidden}
          depth={0}
          isRoot
          selectedPath={selectedPath}
          onSelectFile={onSelectFile}
        />
      </div>
    </div>
  );
}

function DirectoryNode({
  slug,
  path,
  name,
  showHidden,
  depth,
  isRoot = false,
  selectedPath,
  onSelectFile,
}: {
  slug: string;
  path: string;
  name: string;
  showHidden: boolean;
  depth: number;
  isRoot?: boolean;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(isRoot);
  const [data, setData] = useState<TreeResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<
    { kind: "no_build_yet" } | { kind: "files_unavailable" } | { kind: "other"; message: string } | null
  >(null);

  const fetchTree = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const url = `/api/projects/${slug}/files/tree?path=${encodeURIComponent(path)}${showHidden ? "&show_hidden=1" : ""}`;
      const res = await fetch(url);
      const body = await res.json();
      if (!res.ok) {
        if (body.error === "no_build_yet") setError({ kind: "no_build_yet" });
        else if (body.error === "files_unavailable") setError({ kind: "files_unavailable" });
        else setError({ kind: "other", message: body.error ?? "Failed to load" });
        setData(null);
      } else {
        setData(body);
      }
    } catch (err: any) {
      setError({ kind: "other", message: err?.message ?? "Network error" });
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [slug, path, showHidden]);

  // Auto-expand root on mount; also re-fetch when showHidden flips
  useEffect(() => {
    if (expanded) {
      fetchTree();
    }
  }, [expanded, fetchTree]);

  const indent = depth * 12;

  return (
    <div>
      {/* Header row (clickable) */}
      <button
        onClick={() => setExpanded((e) => !e)}
        className="w-full text-left flex items-center gap-1.5 py-1 px-2 hover:bg-paper-deeper transition-colors rounded"
        style={{ paddingLeft: indent + 8 }}
      >
        {expanded ? (
          <ChevronDown size={12} className="text-ink-faint flex-shrink-0" strokeWidth={2.25} />
        ) : (
          <ChevronRight size={12} className="text-ink-faint flex-shrink-0" strokeWidth={2.25} />
        )}
        {expanded ? (
          <FolderOpen size={14} className="text-accent flex-shrink-0" strokeWidth={1.75} />
        ) : (
          <Folder size={14} className="text-ink-mute flex-shrink-0" strokeWidth={1.75} />
        )}
        <span className="font-mono text-xs text-ink truncate">{name}</span>
      </button>

      {/* Expanded content */}
      {expanded && (
        <>
          {loading && (
            <div className="py-1 px-2 flex items-center gap-2" style={{ paddingLeft: indent + 32 }}>
              <Loader2 size={11} className="animate-spin text-ink-faint" strokeWidth={2.25} />
              <span className="font-mono text-xs text-ink-faint">Loading…</span>
            </div>
          )}
          {error?.kind === "no_build_yet" && (
            <div
              className="py-3 px-2 font-sans text-xs text-ink-mute leading-relaxed"
              style={{ paddingLeft: indent + 32 }}
            >
              No files yet — your first build hasn't run. Talk to the planner in <span className="font-medium">Chat</span> to kick one off.
            </div>
          )}
          {error?.kind === "files_unavailable" && (
            <div
              className="py-2 px-2 flex items-start gap-2 text-ink-mute"
              style={{ paddingLeft: indent + 32 }}
            >
              <AlertCircle size={11} strokeWidth={2.25} className="mt-0.5 flex-shrink-0" />
              <div className="space-y-1">
                <p className="font-sans text-xs">Files aren't available right now. They'll regenerate on the next build.</p>
                <button
                  onClick={fetchTree}
                  className="font-sans text-xs underline hover:no-underline"
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          {error?.kind === "other" && (
            <div
              className="py-2 px-2 flex items-start gap-2 text-[#A0524D]"
              style={{ paddingLeft: indent + 32 }}
            >
              <AlertCircle size={11} strokeWidth={2.25} className="mt-0.5 flex-shrink-0" />
              <div className="space-y-1">
                <p className="font-sans text-xs">{error.message}</p>
                <button
                  onClick={fetchTree}
                  className="font-sans text-xs underline hover:no-underline"
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          {data && data.entries.length === 0 && (
            <div
              className="py-1 px-2 font-mono text-xs text-ink-faint italic"
              style={{ paddingLeft: indent + 32 }}
            >
              empty
            </div>
          )}
          {data &&
            data.entries.map((entry) => {
              const childPath = path ? `${path}/${entry.name}` : entry.name;
              if (entry.type === "dir") {
                return (
                  <DirectoryNode
                    key={childPath}
                    slug={slug}
                    path={childPath}
                    name={entry.name}
                    showHidden={showHidden}
                    depth={depth + 1}
                    selectedPath={selectedPath}
                    onSelectFile={onSelectFile}
                  />
                );
              }
              return (
                <FileNode
                  key={childPath}
                  path={childPath}
                  name={entry.name}
                  size={entry.size}
                  depth={depth + 1}
                  selected={selectedPath === childPath}
                  onClick={() => onSelectFile(childPath)}
                />
              );
            })}
          {data?.truncated && (
            <div
              className="py-1 px-2 font-mono text-xs text-ink-faint italic"
              style={{ paddingLeft: indent + 32 }}
            >
              {data.total} entries — showing first 1000
            </div>
          )}
        </>
      )}
    </div>
  );
}

function FileNode({
  path,
  name,
  size,
  depth,
  selected,
  onClick,
}: {
  path: string;
  name: string;
  size: number;
  depth: number;
  selected: boolean;
  onClick: () => void;
}) {
  const indent = depth * 12;
  return (
    <button
      onClick={onClick}
      className={`w-full text-left flex items-center gap-1.5 py-1 px-2 transition-colors rounded ${
        selected ? "bg-accent-tint text-ink" : "hover:bg-paper-deeper text-ink"
      }`}
      style={{ paddingLeft: indent + 8 }}
      title={path}
    >
      <span className="w-3 flex-shrink-0" /> {/* spacer for chevron alignment */}
      <File
        size={14}
        className={selected ? "text-accent flex-shrink-0" : "text-ink-faint flex-shrink-0"}
        strokeWidth={1.75}
      />
      <span className="font-mono text-xs truncate flex-1">{name}</span>
      {size > 0 && (
        <span className="font-mono text-[10px] text-ink-faint flex-shrink-0">
          {formatSize(size)}
        </span>
      )}
    </button>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}
