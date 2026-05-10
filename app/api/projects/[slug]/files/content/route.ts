import { NextRequest, NextResponse } from "next/server";
import { readFile, stat } from "node:fs/promises";
import { db } from "@/lib/db";
import { safeResolve, detectLanguage, looksBinary, decodeText } from "@/lib/files";

/**
 * File content endpoint for the Files tab.
 *
 * GET /api/projects/<slug>/files/content?path=<rel>
 *
 * Returns the file's content rendered as syntax-highlighted HTML via shiki.
 * Falls back to plain text rendering if shiki fails for any reason.
 *
 * Self-healing layers:
 *   1. Size check before read — refuse files >500KB without reading
 *   2. Binary detection — first 1KB sniff for null bytes
 *   3. Encoding fallback — utf-8 → latin-1 → flag as binary
 *   4. Shiki failure → plain HTML rendering
 *   5. Unknown language → "plaintext" (shiki accepts this)
 *
 * Diagnostics surface to the user only when relevant:
 *   - encoding fallback used → small notice in viewer header
 *   - shiki failed → "syntax highlighting unavailable" notice
 *   - too large / binary → distinct empty states
 */

const MAX_FILE_SIZE = 500 * 1024; // 500KB
const SHIKI_TIMEOUT_MS = 5000;

type ContentResponse =
  | {
      // Successful render
      content: string; // shiki HTML or plain HTML
      language: string;
      size: number;
      modified: number;
      encoding: "utf-8" | "latin-1";
      highlighted: boolean; // true if shiki ran successfully
      highlightFailed?: { reason: string };
      shikiTimeMs?: number;
    }
  | {
      // Refused to render
      tooLarge?: true;
      binary?: true;
      size: number;
      hint: string;
    }
  | {
      error: string;
      hint?: string;
    };

// Lazy-import shiki at runtime; we cache the highlighter instance across requests.
let shikiHighlighter: any = null;
async function getHighlighter() {
  if (shikiHighlighter) return shikiHighlighter;
  try {
    const { createHighlighter } = await import("shiki");
    shikiHighlighter = await createHighlighter({
      themes: ["github-light"],
      langs: [
        "python",
        "typescript",
        "tsx",
        "javascript",
        "jsx",
        "html",
        "css",
        "scss",
        "json",
        "yaml",
        "toml",
        "sql",
        "markdown",
        "shell",
        "ini",
        "docker",
        "rust",
        "go",
        "c",
        "cpp",
        "java",
        "ruby",
        "php",
      ],
    });
    return shikiHighlighter;
  } catch (err: any) {
    console.error(`[files-content] shiki init failed:`, err);
    throw err;
  }
}

/** Wrap shiki call in a timeout so a slow render doesn't hang the request. */
async function highlightWithTimeout(
  highlighter: any,
  code: string,
  lang: string,
): Promise<string> {
  return Promise.race([
    Promise.resolve(highlighter.codeToHtml(code, { lang, theme: "github-light" })),
    new Promise<string>((_, reject) =>
      setTimeout(() => reject(new Error("shiki_timeout")), SHIKI_TIMEOUT_MS),
    ),
  ]);
}

/** Escape text for safe HTML embedding when shiki fails. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function plainHtml(code: string): string {
  return `<pre class="vedaa-plain"><code>${escapeHtml(code)}</code></pre>`;
}

export async function GET(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  const url = new URL(req.url);
  const relPath = url.searchParams.get("path") || "";

  if (!relPath) {
    return NextResponse.json<ContentResponse>(
      { error: "path_required", hint: "Provide a file path via ?path=" },
      { status: 400 },
    );
  }

  // Auth gate.
  const { getActor, requireProjectAccess } = await import("@/lib/auth-context");
  const actor = await getActor(req);
  if (!actor) {
    return NextResponse.json<ContentResponse>({ error: "unauthorized" }, { status: 401 });
  }

  const project = await db.getProjectBySlug(params.slug);
  if (!project) {
    console.warn(`[files-content] slug=${params.slug} error=project_not_found`);
    return NextResponse.json<ContentResponse>(
      { error: "project_not_found" },
      { status: 404 },
    );
  }
  const access = await requireProjectAccess(actor, project.org_id);
  if (!access.ok) {
    return NextResponse.json<ContentResponse>({ error: "forbidden" }, { status: 403 });
  }

  const absPath = safeResolve(project.repo_path, relPath);
  if (!absPath) {
    console.warn(`[files-content] slug=${params.slug} path=${relPath} error=invalid_path`);
    return NextResponse.json<ContentResponse>(
      { error: "invalid_path", hint: "Path escapes the project root" },
      { status: 400 },
    );
  }

  // Stat first to check size before reading
  let s;
  try {
    s = await stat(absPath);
  } catch (err: any) {
    if (err.code === "ENOENT") {
      console.warn(`[files-content] slug=${params.slug} path=${relPath} error=ENOENT`);
      return NextResponse.json<ContentResponse>(
        { error: "file_not_found" },
        { status: 404 },
      );
    }
    if (err.code === "EACCES") {
      console.warn(`[files-content] slug=${params.slug} path=${relPath} error=EACCES`);
      return NextResponse.json<ContentResponse>(
        { error: "permission_denied" },
        { status: 403 },
      );
    }
    console.error(`[files-content] slug=${params.slug} path=${relPath} stat error=${err.code}`, err);
    return NextResponse.json<ContentResponse>(
      { error: "stat_failed", hint: err.message },
      { status: 500 },
    );
  }

  if (s.isDirectory()) {
    return NextResponse.json<ContentResponse>(
      { error: "is_a_directory", hint: "Path is a directory, not a file. Use the tree endpoint." },
      { status: 400 },
    );
  }

  if (s.size > MAX_FILE_SIZE) {
    console.log(`[files-content] slug=${params.slug} path=${relPath} too_large=${s.size}`);
    return NextResponse.json<ContentResponse>({
      tooLarge: true,
      size: s.size,
      hint: `File is ${(s.size / 1024).toFixed(0)}KB, exceeds 500KB limit. Open in your editor instead.`,
    });
  }

  // Read the file
  let buf: Buffer;
  try {
    buf = await readFile(absPath);
  } catch (err: any) {
    console.error(`[files-content] slug=${params.slug} path=${relPath} read error=${err.code}`, err);
    return NextResponse.json<ContentResponse>(
      { error: "read_failed", hint: err.message },
      { status: 500 },
    );
  }

  // Binary detection
  if (looksBinary(buf)) {
    console.log(`[files-content] slug=${params.slug} path=${relPath} binary=true`);
    return NextResponse.json<ContentResponse>({
      binary: true,
      size: s.size,
      hint: "Binary file (likely an image or compiled artifact). Open in your editor to view.",
    });
  }

  // Decode text
  const { content: rawText, encoding } = decodeText(buf);
  const language = detectLanguage(relPath);

  // Try syntax highlighting via shiki, with timeout + fallback
  let html: string;
  let highlighted = false;
  let highlightFailed: { reason: string } | undefined;
  let shikiTimeMs: number | undefined;

  try {
    const start = Date.now();
    const highlighter = await getHighlighter();
    html = await highlightWithTimeout(highlighter, rawText, language);
    shikiTimeMs = Date.now() - start;
    highlighted = true;
    if (shikiTimeMs > 1000) {
      console.warn(`[files-content] slug=${params.slug} path=${relPath} slow_shiki=${shikiTimeMs}ms`);
    }
  } catch (err: any) {
    const reason = err?.message ?? "unknown";
    console.warn(
      `[files-content] slug=${params.slug} path=${relPath} shiki_failed=${reason} → falling back to plain text`,
    );
    html = plainHtml(rawText);
    highlightFailed = { reason };
  }

  console.log(
    `[files-content] slug=${params.slug} path=${relPath} size=${s.size} lang=${language} encoding=${encoding} highlighted=${highlighted}${shikiTimeMs ? ` shiki=${shikiTimeMs}ms` : ""}`,
  );

  return NextResponse.json<ContentResponse>({
    content: html,
    language,
    size: s.size,
    modified: s.mtimeMs,
    encoding,
    highlighted,
    ...(highlightFailed ? { highlightFailed } : {}),
    ...(shikiTimeMs ? { shikiTimeMs } : {}),
  });
}
