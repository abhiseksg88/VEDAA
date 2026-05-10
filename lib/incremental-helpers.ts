// lib/incremental-helpers.ts
//
// Helpers for kind="add" incremental builds:
//   - snapshotProjectFiles: capture pre-build file mtimes so we can compute
//     "what did the agent change?" after the build
//   - checkDiffGuard: compare snapshot to current state; flag any edits
//     that fall outside the Planning Agent's approved scope or hit
//     do_not_touch paths
//   - regenerateCodebaseIndex: re-run a lightweight tree walk to refresh
//     codebase-index.md so memory matches reality before the next turn

import { readdir, lstat, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

const SKIP_DIRS = new Set([
  "node_modules", ".venv", ".git", ".vedaa", "dist", ".next",
  "__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache",
]);

export type FileSnapshot = Map<string, number>;   // relative-path → mtimeMs

export async function snapshotProjectFiles(projectDir: string): Promise<FileSnapshot> {
  const map: FileSnapshot = new Map();
  await walk(projectDir, projectDir, async (rel, stat) => {
    map.set(rel, Number(stat.mtimeMs));
  });
  return map;
}

async function walk(
  root: string,
  dir: string,
  fn: (rel: string, stat: Awaited<ReturnType<typeof lstat>>) => Promise<void>,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    const stat = await lstat(full);
    if (stat.isDirectory()) {
      await walk(root, full, fn);
    } else if (stat.isFile()) {
      const rel = relative(root, full);
      await fn(rel, stat);
    }
  }
}

/**
 * Returns warnings for files that:
 *   - were created/edited but are outside the Planning Agent's `scope`
 *   - were edited despite being in `do_not_touch`
 *
 * Empty array = clean. Non-empty = the agent went outside its lane.
 * Each warning is a human-readable string suitable for the build log.
 */
export async function checkDiffGuard(
  projectDir: string,
  before: FileSnapshot,
  scope: string[],
  doNotTouch: string[],
): Promise<string[]> {
  const after = await snapshotProjectFiles(projectDir);
  const warnings: string[] = [];

  // Quick prefix-match helper for both arrays.
  const matches = (file: string, patterns: string[]) =>
    patterns.some(p => file === p || file.startsWith(p.endsWith("/") ? p : p + "/"));

  for (const [file, afterMtime] of after) {
    const beforeMtime = before.get(file);
    const changed = beforeMtime === undefined || afterMtime > beforeMtime;
    if (!changed) continue;

    if (matches(file, doNotTouch)) {
      warnings.push(`do_not_touch violated: ${file}`);
      continue;
    }
    // Empty scope = no constraint. Non-empty = file must be in scope.
    if (scope.length > 0 && !matches(file, scope)) {
      warnings.push(`out-of-scope edit: ${file}`);
    }
  }
  return warnings;
}

/**
 * Lightweight regeneration of codebase-index.md by walking the project tree.
 * Doesn't replace the rich AI-summarized version that lib/memory.ts generates
 * after a successful build — this is a quick refresh used between turns of
 * an incremental session so the Planning Agent's next read sees current files.
 */
export async function regenerateCodebaseIndex(projectDir: string, slug: string): Promise<void> {
  const lines: string[] = [
    `# Codebase index — ${slug}`,
    ``,
    `_Auto-generated tree walk. Per-module summaries are written by_`,
    `_lib/memory.ts after each successful build. This file is refreshed_`,
    `_between incremental builds so the Planning Agent sees current state._`,
    ``,
  ];
  // Group by top-level directory.
  const byTop = new Map<string, string[]>();
  await walk(projectDir, projectDir, async (rel) => {
    const top = rel.split("/")[0];
    if (!byTop.has(top)) byTop.set(top, []);
    byTop.get(top)!.push(rel);
  });
  const tops = [...byTop.keys()].sort();
  for (const t of tops) {
    lines.push(`## ${t}/`);
    lines.push("");
    const files = byTop.get(t)!.sort();
    for (const f of files.slice(0, 200)) {
      lines.push(`- ${f}`);
    }
    if (files.length > 200) {
      lines.push(`- _…and ${files.length - 200} more files_`);
    }
    lines.push("");
  }
  await writeFile(join(projectDir, "codebase-index.md"), lines.join("\n"), "utf-8");
}
