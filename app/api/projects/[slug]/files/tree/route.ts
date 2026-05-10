import { NextRequest, NextResponse } from "next/server";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { db } from "@/lib/db";
import { safeResolve, isHiddenByDefault } from "@/lib/files";

/**
 * Tree endpoint for the Files tab.
 *
 * GET /api/projects/<slug>/files/tree?path=<rel>&show_hidden=1
 *
 * Returns one level of the directory tree at the given path. Lazy loading:
 * the UI requests subdirectories on demand when the user expands them.
 *
 * Diagnostics (logged to bun terminal, not user-facing):
 *   [files-tree] slug=foo path=api/src show_hidden=false → 12 entries
 *   [files-tree] slug=foo path=api/src error=ENOENT
 *   [files-tree] slug=foo path=../escape error=invalid_path (security)
 */

const MAX_ENTRIES = 1000; // cap response size; node_modules has 10k+ items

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

export async function GET(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  const url = new URL(req.url);
  const relPath = url.searchParams.get("path") || "";
  const showHidden = url.searchParams.get("show_hidden") === "1";

  // Auth gate: verify org membership before touching the filesystem.
  const { getActor, requireProjectAccess } = await import("@/lib/auth-context");
  const actor = await getActor(req);
  if (!actor) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Look up the project
  const project = await db.getProjectBySlug(params.slug);
  if (!project) {
    console.warn(`[files-tree] slug=${params.slug} error=project_not_found`);
    return NextResponse.json(
      { error: "project_not_found", hint: `No project with slug "${params.slug}"` },
      { status: 404 },
    );
  }
  const access = await requireProjectAccess(actor, project.org_id);
  if (!access.ok) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  // Path safety
  const absPath = safeResolve(project.repo_path, relPath);
  if (!absPath) {
    console.warn(`[files-tree] slug=${params.slug} path=${relPath} error=invalid_path`);
    return NextResponse.json(
      { error: "invalid_path", hint: "Path escapes the project root" },
      { status: 400 },
    );
  }

  // Read the directory
  let dirents;
  try {
    dirents = await readdir(absPath, { withFileTypes: true });
  } catch (err: any) {
    if (err.code === "ENOENT") {
      console.warn(
        `[files-tree] slug=${params.slug} path=${relPath} repo=${project.repo_path} error=ENOENT`,
      );
      // Distinguish the two real cases for the UI:
      //   - hasBuilds=false: no build has run yet, the empty state is expected
      //   - hasBuilds=true:  files were generated then lost (rare — VM swap)
      // Either way, never leak the absolute filesystem path to the user.
      const runs = await db.listRunsForProject(project.id).catch(() => [] as Array<unknown>);
      const hasBuilds = runs.length > 0;
      return NextResponse.json(
        {
          error: hasBuilds ? "files_unavailable" : "no_build_yet",
          hasBuilds,
        },
        { status: 404 },
      );
    }
    if (err.code === "ENOTDIR") {
      console.warn(`[files-tree] slug=${params.slug} path=${relPath} error=ENOTDIR`);
      return NextResponse.json(
        { error: "not_a_directory", hint: "Requested path is a file, not a directory" },
        { status: 400 },
      );
    }
    if (err.code === "EACCES") {
      console.warn(`[files-tree] slug=${params.slug} path=${relPath} error=EACCES`);
      return NextResponse.json(
        { error: "permission_denied", hint: "OS denied read access to this directory" },
        { status: 403 },
      );
    }
    // Unknown error — log full and surface generic
    console.error(`[files-tree] slug=${params.slug} path=${relPath} error=${err.code || "unknown"}`, err);
    return NextResponse.json(
      { error: "read_failed", hint: err.message ?? "Failed to read directory" },
      { status: 500 },
    );
  }

  // Filter and stat
  const total = dirents.length;
  const filtered = dirents.filter((d) => {
    if (!showHidden && isHiddenByDefault(d.name)) return false;
    return true;
  });

  // Cap to MAX_ENTRIES to avoid responses for node_modules-class directories
  const truncated = filtered.length > MAX_ENTRIES;
  const limited = filtered.slice(0, MAX_ENTRIES);

  // Stat each one (parallel) for size and mtime
  const entries: TreeEntry[] = await Promise.all(
    limited.map(async (d): Promise<TreeEntry> => {
      const fullPath = join(absPath, d.name);
      try {
        const s = await stat(fullPath);
        return {
          name: d.name,
          type: d.isDirectory() ? "dir" : "file",
          size: s.size,
          modified: s.mtimeMs,
          hidden: isHiddenByDefault(d.name),
        };
      } catch {
        // Stat can fail on broken symlinks etc.; degrade gracefully
        return {
          name: d.name,
          type: d.isDirectory() ? "dir" : "file",
          size: 0,
          modified: 0,
          hidden: isHiddenByDefault(d.name),
        };
      }
    }),
  );

  // Sort: directories first, then alphabetical within each group
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  console.log(
    `[files-tree] slug=${params.slug} path=${relPath || "/"} show_hidden=${showHidden} → ${entries.length}/${total} entries${truncated ? " (truncated)" : ""}`,
  );

  const response: TreeResponse = {
    path: relPath,
    entries,
    ...(truncated ? { truncated: true, total } : {}),
  };
  return NextResponse.json(response);
}
