// lib/files.ts
//
// Pure helpers for the Files tab. No I/O here — these are functions that
// take strings and return strings or booleans, so they're trivially testable
// and the API routes can layer real fs calls on top.

import { resolve, relative, sep, extname, basename } from "node:path";

/**
 * Resolve a user-provided relative path against a project's repo root,
 * making sure the result stays inside the root. Returns the absolute
 * resolved path, or null if the input would escape the root (e.g. "../etc").
 *
 * Used by every file API route to prevent path traversal attacks. We're
 * a local-only tool today, but this hardens us for any future cloud version
 * where users can't be trusted, and prevents accidents (a misformatted
 * URL shouldn't read /etc/passwd).
 */
export function safeResolve(repoRoot: string, relPath: string): string | null {
  // Normalize repo root to absolute. If repo_root itself is bad, that's a DB issue.
  const root = resolve(repoRoot);

  // Clean the user input: strip leading slashes, decode URL escapes already done by Next
  const cleaned = (relPath || "").replace(/^\/+/, "");

  // Resolve against root
  const target = resolve(root, cleaned);

  // Verify target is inside root. If `relative(root, target)` starts with "..", we escaped.
  const rel = relative(root, target);
  if (rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
    return null;
  }

  return target;
}

/**
 * Hidden / boring directories we don't show by default. Users can toggle
 * "show hidden" to see them. The .vedaa directory is special-cased: it's
 * shown by default because it contains user-editable agent memory files
 * that are valuable to surface.
 */
const ALWAYS_HIDE = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".next",
  "dist",
  "build",
  ".venv",
  "venv",
  ".pytest_cache",
  ".DS_Store",
  ".turbo",
  ".cache",
  "target", // Rust build dir
  ".idea",  // JetBrains
  ".vscode",
]);

export function isHiddenByDefault(name: string): boolean {
  if (ALWAYS_HIDE.has(name)) return true;
  // Dotfiles are hidden EXCEPT a few we want to surface
  if (name.startsWith(".")) {
    if (name === ".vedaa" || name === ".env.example") return false;
    return true;
  }
  return false;
}

/**
 * Map file extension to a shiki-compatible language identifier.
 * Falls back to "plaintext" for unknown extensions, which means
 * shiki will render with no highlighting but won't throw.
 */
const LANG_MAP: Record<string, string> = {
  // Python
  py: "python",
  pyi: "python",
  // TypeScript / JavaScript
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  // Web
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  // Data
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  // SQL
  sql: "sql",
  // Markdown
  md: "markdown",
  mdx: "mdx",
  // Shell
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  // Config
  ini: "ini",
  conf: "ini",
  env: "shell",
  // Misc
  dockerfile: "docker",
  rs: "rust",
  go: "go",
  c: "c",
  cpp: "cpp",
  h: "c",
  hpp: "cpp",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  rb: "ruby",
  php: "php",
};

export function detectLanguage(filename: string): string {
  const ext = extname(filename).slice(1).toLowerCase();
  if (ext && LANG_MAP[ext]) return LANG_MAP[ext];

  // Special-case files by full name
  const base = basename(filename).toLowerCase();
  if (base === "dockerfile") return "docker";
  if (base === "makefile") return "makefile";
  if (base.startsWith(".env")) return "shell";

  return "plaintext";
}

/**
 * Heuristic binary detection: read the first N bytes, check for null bytes.
 * Real binaries (images, executables) almost always have null bytes early.
 * Real text files (even unicode) rarely do.
 *
 * Cheap and good enough. Returns true if the data looks binary.
 */
export function looksBinary(buf: Buffer): boolean {
  const sampleSize = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleSize; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Decode a buffer as text, trying utf-8 first then falling back to latin-1.
 * Returns the decoded string and which encoding worked, so the UI can
 * surface "showing latin-1 encoded file" if it matters.
 */
export function decodeText(buf: Buffer): { content: string; encoding: "utf-8" | "latin-1" } {
  try {
    // Strict utf-8: throws on invalid bytes
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const content = decoder.decode(buf);
    return { content, encoding: "utf-8" };
  } catch {
    // Fall back to latin-1 (binary-safe single-byte encoding)
    const decoder = new TextDecoder("latin1");
    const content = decoder.decode(buf);
    return { content, encoding: "latin-1" };
  }
}
