// lib/memory.ts
//
// Project memory: three markdown files written into <project>/.vedaa/ that
// give agents (and humans) a durable understanding of what a project is,
// what files it contains, and what's been done to it over time.
//
// Files written:
//   <project>/.vedaa/VEDAA.md             — project identity card (per build)
//   <project>/.vedaa/codebase-index.md    — file map (per build)
//   <project>/.vedaa/sessions.md          — append-only build log
//   <project>/.vedaa/sessions-archive.md  — overflow when sessions.md > 30 entries
//
// Two integration points in orchestrator.ts:
//   1. After successful build → writeProjectMemory(success path) writes all three
//   2. On any failure → appendSessionEntry only (never touch VEDAA/index)
//
// Memory writes are best-effort: a failure here logs loudly but never fails
// the build. The user's experience of "the build worked" is sacred.
//
// Domain tagging:
//   VEDAA.md gets a `domain:` field from inferDomain(). For V1 this is keyword
//   inference over four buckets (healthcare/insurance/finance/general). The
//   field is stored but no logic reads it tonight — it's the hook persona
//   work plugs into tomorrow.

import { mkdir, readFile, readdir, stat, writeFile, appendFile, access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join, relative } from "node:path";
import Anthropic from "@anthropic-ai/sdk";

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

export type Domain = "healthcare" | "insurance" | "finance" | "general";

export interface MemorySessionEntry {
  buildNumber: number;
  startedAt: number;
  finishedAt: number;
  status: "success" | "failed";
  prompt: string;
  failureReason?: string; // when status=failed
  changedFiles?: string[]; // optional, when we have it; V1 leaves empty
}

export interface ProjectMemoryInput {
  projectName: string;
  projectSlug: string;
  repoPath: string; // absolute path to project root (e.g. ~/Code/forgeos-projects/wellness-tracker)
  domain: Domain;
  initialPrompt: string;
  createdAt: number; // ms epoch
  session: MemorySessionEntry; // the build that just finished
}

// ─────────────────────────────────────────────────────────────────────────────
// Domain inference — V1: simple keyword classifier
// ─────────────────────────────────────────────────────────────────────────────

const DOMAIN_KEYWORDS: Record<Exclude<Domain, "general">, string[]> = {
  healthcare: [
    "patient", "clinical", "hospital", "wound", "diagnosis", "ehr", "emr",
    "medical", "doctor", "nurse", "prescription", "dose", "treatment",
    "appointment", "intake", "vitals", "rx", "icd", "cpt", "hipaa",
    "telehealth", "lab", "pharmacy", "pharma", "wellness", "fhir", "hl7",
    "encounter", "provider", "discharge",
  ],
  insurance: [
    "insurance", "claim", "policy", "premium", "deductible", "coverage",
    "underwriting", "actuarial", "broker", "carrier", "tpa",
    "prior auth", "preauth", "edi", "835", "837", "eob", "kyc", "claims",
    "member", "subscriber", "benefit",
  ],
  finance: [
    "invoice", "ledger", "transaction", "account", "balance", "tax",
    "audit", "reconcile", "reconciliation", "p&l", "ledger",
    "payroll", "expense", "revenue", "billing", "cash flow", "ach",
    "wire", "settlement", "kyc", "aml", "trade", "portfolio",
  ],
};

/**
 * V1 domain inference: keyword counting on the prompt. Returns the domain
 * with the most matches; falls back to 'general' on tie or zero matches.
 *
 * V2 idea: PM agent does this with a single Claude call as part of plan
 * generation, with much higher accuracy and proper handling of multi-domain
 * projects. For now keyword counting is good enough and free.
 */
export function inferDomain(prompt: string): Domain {
  const text = prompt.toLowerCase();
  const scores: Record<string, number> = { healthcare: 0, insurance: 0, finance: 0 };

  for (const [domain, keywords] of Object.entries(DOMAIN_KEYWORDS)) {
    for (const kw of keywords) {
      // Word-boundary-ish match. We don't need a real tokenizer for V1.
      // Allow plurals and possessives by checking the keyword as a substring
      // bordered by non-word chars.
      const re = new RegExp(`(^|[^a-z0-9_])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9_]|$)`, "i");
      if (re.test(text)) scores[domain]++;
    }
  }

  let best: Domain = "general";
  let bestScore = 0;
  for (const [domain, score] of Object.entries(scores)) {
    if (score > bestScore) {
      best = domain as Domain;
      bestScore = score;
    }
  }
  return best;
}

// ─────────────────────────────────────────────────────────────────────────────
// Codebase walker
// ─────────────────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  ".git", "node_modules", "__pycache__", ".next", "dist", "build",
  ".venv", "venv", ".pytest_cache", ".turbo", ".cache", "target",
  ".idea", ".vscode", ".DS_Store", "coverage",
]);

const MAX_FILES = 200; // Cap for very large generated repos. We're not building
                      // ctags; we're building a one-glance file map. 200 is plenty.

interface WalkedFile {
  relPath: string; // posix-style, relative to repo root
  size: number;
}

/**
 * Walk the project tree, collect text-likely source files (excluding hidden
 * dirs, build artifacts, lock files). Returns up to MAX_FILES entries sorted
 * by relPath for stable output.
 *
 * "Text-likely" is just: small enough to be source (<200KB) and not in a
 * known-binary extension list. We don't open the file to check; the heuristic
 * is good enough for an index.
 */
async function walkRepo(repoRoot: string): Promise<WalkedFile[]> {
  const out: WalkedFile[] = [];

  async function walk(absDir: string): Promise<void> {
    if (out.length >= MAX_FILES) return;
    let dirents;
    try {
      dirents = await readdir(absDir, { withFileTypes: true });
    } catch {
      return; // permission denied, broken symlink, etc.
    }
    for (const d of dirents) {
      if (out.length >= MAX_FILES) return;
      if (SKIP_DIRS.has(d.name)) continue;
      if (d.name.startsWith(".") && d.name !== ".vedaa" && d.name !== ".env.example") {
        // hide most dotfiles from the index. Keep .vedaa visible (we want the
        // agent to see its own memory) and .env.example (template files).
        continue;
      }
      const full = join(absDir, d.name);
      if (d.isDirectory()) {
        await walk(full);
      } else if (d.isFile()) {
        // Skip things that obviously aren't source
        if (looksLikeBinary(d.name)) continue;
        try {
          const s = await stat(full);
          if (s.size > 200 * 1024) continue; // skip lockfiles, large generated files
          out.push({
            relPath: relative(repoRoot, full).split("\\").join("/"),
            size: s.size,
          });
        } catch {
          /* skip */
        }
      }
    }
  }

  await walk(repoRoot);
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}

const BINARY_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "svg",
  "mp3", "mp4", "wav", "ogg", "webm",
  "pdf", "zip", "tar", "gz", "bz2", "rar", "7z",
  "exe", "dll", "so", "dylib", "wasm",
  "ttf", "otf", "woff", "woff2", "eot",
  "pyc", "class", "o", "obj", "a", "lib",
  "lock", // pnpm-lock.yaml etc handled by size; bun.lockb caught here
]);

function looksLikeBinary(filename: string): boolean {
  const idx = filename.lastIndexOf(".");
  if (idx < 0) return false;
  return BINARY_EXT.has(filename.slice(idx + 1).toLowerCase());
}

// ─────────────────────────────────────────────────────────────────────────────
// Codebase-index.md generator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build codebase-index.md content. For each file, produce a one-line
 * description. We use a single Claude call that gets the full file list
 * and asks for a description per path. Cheaper and more consistent than
 * one call per file.
 *
 * If Claude fails or times out, we degrade to a stub: file paths only,
 * no descriptions. Better than no index.
 */
async function buildCodebaseIndex(args: {
  files: WalkedFile[];
  projectName: string;
  initialPrompt: string;
  repoPath: string;
  client: Anthropic;
}): Promise<string> {
  const now = new Date().toISOString();
  const fileList = args.files.map((f) => `- ${f.relPath} (${formatSize(f.size)})`).join("\n");

  // For very small repos (<5 files), descriptions add little value and are
  // mostly hallucinated. Just write the stub.
  if (args.files.length < 5) {
    return stubIndex(args.projectName, fileList, now);
  }

  // Read a sample of files inline so Claude has actual code to ground its
  // descriptions in. Cap at first ~8KB total to keep input cost bounded.
  const samples = await readFileSamples(args.repoPath, args.files, 8 * 1024);

  const prompt = `You are documenting a generated project's file structure.

Project: ${args.projectName}
Original request: ${args.initialPrompt}

Below is the file list, with content samples for representative files. Produce a one-line description of each file's purpose. Be specific about what the file does, not generic.

If a file's purpose isn't clear from the available samples, write "scaffold" or describe the apparent intent honestly. Don't invent capabilities.

Output format: STRICT YAML. One key per file path, value is the one-line description. No prose, no other keys, no markdown headers. Example:
\`\`\`yaml
api/src/main.py: "FastAPI app entry, mounts /patients router"
api/src/models.py: "SQLAlchemy + Pydantic models for Patient"
\`\`\`

Files:
${fileList}

${samples ? `\nContent samples:\n${samples}\n` : ""}

Now produce the YAML.`;

  let descriptions: Record<string, string> = {};
  try {
    const resp = await args.client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 4000,
      messages: [{ role: "user", content: prompt }],
    });
    const text = resp.content
      .filter((b) => b.type === "text")
      .map((b: any) => b.text)
      .join("");
    descriptions = parseYamlDescriptions(text);
  } catch (err: any) {
    console.warn(`[memory-write] codebase-index Claude call failed: ${err.message ?? err} → falling back to stub`);
    return stubIndex(args.projectName, fileList, now);
  }

  // Build the markdown — group by top-level directory
  const grouped: Record<string, Array<{ relPath: string; desc: string }>> = {};
  for (const f of args.files) {
    const top = f.relPath.includes("/") ? f.relPath.split("/")[0] : "(root)";
    if (!grouped[top]) grouped[top] = [];
    grouped[top].push({
      relPath: f.relPath,
      desc: descriptions[f.relPath] ?? "(no description)",
    });
  }

  const lines: string[] = [
    `# Codebase Index`,
    ``,
    `last_indexed: ${now}`,
    `total_files: ${args.files.length}`,
    ``,
  ];

  // Order: source dirs first, then root, then everything else alphabetically
  const orderedKeys = Object.keys(grouped).sort((a, b) => {
    if (a === "(root)") return 1;
    if (b === "(root)") return -1;
    return a.localeCompare(b);
  });

  for (const key of orderedKeys) {
    lines.push(`## ${key}/`);
    lines.push("");
    for (const entry of grouped[key]) {
      // For root files, show just filename in heading; for nested, show full path
      const display = key === "(root)" ? entry.relPath : entry.relPath.slice(key.length + 1);
      lines.push(`- \`${display}\` — ${entry.desc}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function stubIndex(projectName: string, fileList: string, timestamp: string): string {
  return `# Codebase Index

last_indexed: ${timestamp}

> Index generated without per-file descriptions (Claude call skipped or failed).
> File list only.

${fileList}
`;
}

/**
 * Read a sample of files for the index Claude call. Reads the smallest few
 * files in full and the start of larger ones, up to a total byte cap.
 */
async function readFileSamples(
  repoRoot: string,
  files: WalkedFile[],
  maxTotalBytes: number,
): Promise<string> {
  const parts: string[] = [];
  let used = 0;
  // Prefer entry-point-y files first (main.py, App.tsx, etc.) by walking sorted
  const priority = files
    .map((f, i) => ({
      f,
      i,
      score:
        /\b(main|index|app|router|server|schema|models|db)\b/.test(f.relPath.toLowerCase()) ? 0 : 1,
    }))
    .sort((a, b) => a.score - b.score || a.f.size - b.f.size);

  for (const { f } of priority) {
    if (used >= maxTotalBytes) break;
    try {
      const content = await readFile(join(repoRoot, f.relPath), "utf-8");
      const sample = content.slice(0, Math.min(2000, maxTotalBytes - used));
      parts.push(`--- ${f.relPath} ---\n${sample}\n`);
      used += sample.length + f.relPath.length + 10;
    } catch {
      /* skip unreadable */
    }
  }
  return parts.join("\n");
}

/**
 * Parse the YAML-ish output Claude returns. We don't need a full YAML parser;
 * we just want `key: value` lines. Keys can be quoted or not. Values can be
 * quoted or not. Tolerant of fenced code blocks.
 */
function parseYamlDescriptions(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  // Strip code fence
  const cleaned = text.replace(/```(?:yaml|yml)?\n?/g, "").replace(/```/g, "");
  for (const line of cleaned.split("\n")) {
    const match = line.match(/^\s*(['"]?)([^'"\n]+?)\1:\s*(['"]?)(.+?)\3\s*$/);
    if (match) {
      const key = match[2].trim();
      const value = match[4].trim();
      if (key && value) out[key] = value;
    }
  }
  return out;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

// ─────────────────────────────────────────────────────────────────────────────
// VEDAA.md generator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generate VEDAA.md content. PM-style summary that grounds every claim in
 * actual files. Falls back to a stub if Claude fails.
 */
async function buildVedaaMd(args: {
  input: ProjectMemoryInput;
  files: WalkedFile[];
  client: Anthropic;
}): Promise<string> {
  const samples = await readFileSamples(args.input.repoPath, args.files, 6 * 1024);

  const prompt = `You are writing a project identity card. The reader is a teammate (human or AI agent) who needs to understand what this project is at a glance.

Project name: ${args.input.projectName}
Domain: ${args.input.domain}
Original request: ${args.input.initialPrompt}
Total files: ${args.files.length}

File samples (representative content):
${samples}

Write a markdown document with these sections:

## What this is
Two sentences max. State what the project does, grounded in the file samples and the original request. Don't invent features that aren't visible.

## Stack
Bulleted list of major frameworks/libraries actually used. Reference the file paths that prove each.

## Conventions
Bulleted list of code conventions actually visible in the samples (route prefix, error format, naming style, etc.). 3-6 items max. Skip a section rather than fabricate.

## Current state
Bulleted list of capabilities the user can see today. Each bullet must be backed by file evidence. If a feature is partial, say so.

## Known gaps
Bulleted list of things obviously incomplete (placeholder auth, no tests, no deployment config, etc.). 2-4 items max. Be honest, not exhaustive.

OUTPUT ONLY THE MARKDOWN BODY. Do NOT include front matter, title, or anything before "## What this is". The system will prepend metadata.`;

  let body: string;
  try {
    const resp = await args.client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 1500,
      messages: [{ role: "user", content: prompt }],
    });
    body = resp.content
      .filter((b) => b.type === "text")
      .map((b: any) => b.text)
      .join("")
      .trim();
  } catch (err: any) {
    console.warn(`[memory-write] VEDAA.md Claude call failed: ${err.message ?? err} → falling back to stub`);
    body = stubVedaaBody(args.input);
  }

  // Prepend metadata header
  const created = new Date(args.input.createdAt).toISOString().slice(0, 10);
  const lastBuilt = new Date(args.input.session.finishedAt).toISOString();

  return `# ${args.input.projectName}

domain: ${args.input.domain}
slug: ${args.input.projectSlug}
created: ${created}
last_built: ${lastBuilt}

${body}
`;
}

function stubVedaaBody(input: ProjectMemoryInput): string {
  return `## What this is
${input.initialPrompt}

## Stack
- API: FastAPI
- Web: Vite + React
- DB: Postgres

## Current state
Generated project. Content summary unavailable — see codebase-index.md for the file list.

## Known gaps
- Memory generation degraded (LLM call failed); regenerate on next build.`;
}

// ─────────────────────────────────────────────────────────────────────────────
// sessions.md append + cap-at-30 rotation
// ─────────────────────────────────────────────────────────────────────────────

const SESSIONS_CAP = 30;

/**
 * Append a session entry to sessions.md (newest at top). If sessions.md
 * already contains 30 entries, the oldest entries are moved to
 * sessions-archive.md to keep the active log short.
 */
async function appendSessionEntry(
  vedaaDir: string,
  entry: MemorySessionEntry,
): Promise<void> {
  const sessionsPath = join(vedaaDir, "sessions.md");
  const archivePath = join(vedaaDir, "sessions-archive.md");

  const newBlock = formatSessionBlock(entry);

  // Read existing sessions.md (or empty header)
  let existing = "";
  try {
    existing = await readFile(sessionsPath, "utf-8");
  } catch {
    existing = "";
  }

  // Parse existing into header + entry blocks
  // Each entry starts with "## " and is separated by blank lines.
  const { header, entries } = splitSessions(existing);
  entries.unshift(newBlock); // newest first

  // Cap and archive
  if (entries.length > SESSIONS_CAP) {
    const overflow = entries.slice(SESSIONS_CAP);
    const kept = entries.slice(0, SESSIONS_CAP);

    // Append overflow to archive
    let archive = "";
    try {
      archive = await readFile(archivePath, "utf-8");
    } catch {
      archive = "# Build Sessions Archive\n\nOlder build sessions, rotated out of `sessions.md` to keep the active log short.\n\n";
    }
    // Append in same newest-first order
    archive += overflow.join("\n\n") + "\n";
    await writeFile(archivePath, archive, "utf-8");

    // Write capped sessions.md
    await writeFile(
      sessionsPath,
      (header || defaultSessionsHeader()) + "\n" + kept.join("\n\n") + "\n",
      "utf-8",
    );
  } else {
    await writeFile(
      sessionsPath,
      (header || defaultSessionsHeader()) + "\n" + entries.join("\n\n") + "\n",
      "utf-8",
    );
  }
}

function defaultSessionsHeader(): string {
  return `# Build Sessions

Newest at top. Old entries auto-rotate to \`sessions-archive.md\` after ${SESSIONS_CAP}.
`;
}

function splitSessions(text: string): { header: string; entries: string[] } {
  if (!text.trim()) return { header: "", entries: [] };
  const lines = text.split("\n");
  // Header runs from line 0 until the first "## " line
  let firstEntry = lines.findIndex((l) => l.startsWith("## "));
  if (firstEntry < 0) {
    return { header: text.trim(), entries: [] };
  }
  const header = lines.slice(0, firstEntry).join("\n").trimEnd();
  const rest = lines.slice(firstEntry).join("\n").trim();
  // Split by blank-line-then-## boundary
  const entries = rest
    .split(/\n\n(?=## )/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { header, entries };
}

function formatSessionBlock(entry: MemorySessionEntry): string {
  const ts = new Date(entry.startedAt);
  const date = ts.toISOString().slice(0, 10);
  const time = ts.toISOString().slice(11, 16);
  const elapsed = formatElapsed(entry.finishedAt - entry.startedAt);
  const statusGlyph = entry.status === "success" ? "✓ success" : "✗ failed";
  const lines = [
    `## ${date} ${time} · Build #${entry.buildNumber} · ${statusGlyph}`,
    `**Prompt:** ${entry.prompt}`,
  ];
  if (entry.changedFiles && entry.changedFiles.length > 0) {
    lines.push(`**Changed:** ${entry.changedFiles.join(", ")}`);
  }
  if (entry.status === "failed" && entry.failureReason) {
    lines.push(`**Failed at:** ${entry.failureReason}`);
  }
  lines.push(`**Build time:** ${elapsed}`);
  return lines.join("\n");
}

function formatElapsed(ms: number): string {
  if (ms < 0 || !isFinite(ms)) return "?";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Full project memory write — runs after a successful build. Writes all
 * three files. Catches and logs everything; never throws (memory failure
 * must NOT fail the build).
 */
export async function writeProjectMemory(input: ProjectMemoryInput): Promise<void> {
  const vedaaDir = join(input.repoPath, ".vedaa");

  try {
    await mkdir(vedaaDir, { recursive: true });
  } catch (err: any) {
    console.error(`[memory-write] could not create ${vedaaDir}: ${err.message}`);
    return;
  }

  // Walk repo once, share the file list across both writers
  let files: WalkedFile[];
  try {
    files = await walkRepo(input.repoPath);
  } catch (err: any) {
    console.error(`[memory-write] walkRepo failed: ${err.message}`);
    files = [];
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn(`[memory-write] no ANTHROPIC_API_KEY; writing stub VEDAA.md and codebase-index.md`);
  }
  const client = apiKey ? new Anthropic({ apiKey }) : null;

  // 1. VEDAA.md
  try {
    const t0 = Date.now();
    const content = client
      ? await buildVedaaMd({ input, files, client })
      : `# ${input.projectName}

domain: ${input.domain}
slug: ${input.projectSlug}
created: ${new Date(input.createdAt).toISOString().slice(0, 10)}
last_built: ${new Date(input.session.finishedAt).toISOString()}

${stubVedaaBody(input)}
`;
    await writeFile(join(vedaaDir, "VEDAA.md"), content, "utf-8");
    console.log(`[memory-write] slug=${input.projectSlug} VEDAA.md written (${Date.now() - t0}ms, ${files.length} files indexed)`);
  } catch (err: any) {
    console.error(`[memory-write] VEDAA.md write failed: ${err.message}`);
  }

  // 2. codebase-index.md
  try {
    const t0 = Date.now();
    const content = client
      ? await buildCodebaseIndex({
          files,
          projectName: input.projectName,
          initialPrompt: input.initialPrompt,
          repoPath: input.repoPath,
          client,
        })
      : stubIndex(
          input.projectName,
          files.map((f) => `- ${f.relPath} (${formatSize(f.size)})`).join("\n"),
          new Date().toISOString(),
        );
    await writeFile(join(vedaaDir, "codebase-index.md"), content, "utf-8");
    console.log(`[memory-write] slug=${input.projectSlug} codebase-index.md written (${Date.now() - t0}ms)`);
  } catch (err: any) {
    console.error(`[memory-write] codebase-index.md write failed: ${err.message}`);
  }

  // 3. sessions.md
  try {
    await appendSessionEntry(vedaaDir, input.session);
    console.log(`[memory-write] slug=${input.projectSlug} sessions.md updated (build #${input.session.buildNumber} ${input.session.status})`);
  } catch (err: any) {
    console.error(`[memory-write] sessions.md append failed: ${err.message}`);
  }
}

/**
 * Append-only session log — used on build failure. Doesn't touch VEDAA.md
 * or codebase-index.md (the project state didn't change meaningfully).
 */
export async function appendSessionOnly(
  repoPath: string,
  entry: MemorySessionEntry,
  slug: string,
): Promise<void> {
  const vedaaDir = join(repoPath, ".vedaa");
  try {
    await mkdir(vedaaDir, { recursive: true });
    await appendSessionEntry(vedaaDir, entry);
    console.log(`[memory-write] slug=${slug} sessions.md failure entry recorded (build #${entry.buildNumber})`);
  } catch (err: any) {
    console.error(`[memory-write] failure-entry write failed: ${err.message}`);
  }
}

/**
 * Read all three memory files for a project. Returns null entries for files
 * that don't exist. Used by chat tab tomorrow to provide context to agents.
 */
export async function readProjectMemory(repoPath: string): Promise<{
  vedaa: string | null;
  index: string | null;
  sessions: string | null;
}> {
  const vedaaDir = join(repoPath, ".vedaa");
  const [vedaa, index, sessions] = await Promise.all([
    readFileOrNull(join(vedaaDir, "VEDAA.md")),
    readFileOrNull(join(vedaaDir, "codebase-index.md")),
    readFileOrNull(join(vedaaDir, "sessions.md")),
  ]);
  return { vedaa, index, sessions };
}

async function readFileOrNull(path: string): Promise<string | null> {
  try {
    await access(path, fsConstants.R_OK);
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}
