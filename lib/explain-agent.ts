// lib/explain-agent.ts
//
// Handler for the 'explain' intent: user is asking a question about their
// project, expecting an in-chat answer. We ground the answer in:
//   - VEDAA.md (project identity card)
//   - codebase-index.md (file map with one-line descriptions)
//   - recent build's handoff.md if any
//   - recent chat thread (for follow-up coherence)
//
// No build, no file edits. Just a Claude call with prompt-caching-friendly
// context and a streamed text response.
//
// In Slice B this becomes a streaming endpoint (SSE). For Slice A first
// cut we return the full response text after completion.

import Anthropic from "@anthropic-ai/sdk";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import type { ProjectMessage } from "./db-sqlite";

const MODEL = process.env.VEDAA_EXPLAIN_MODEL ?? "claude-sonnet-4-5";

export interface ExplainResult {
  ok: boolean;
  content: string;
  inputTokens: number;
  outputTokens: number;
}

// Streaming variant: emits text deltas via the callback as Claude generates.
// Returns the full assembled content + token counts when done.
export interface ExplainStreamArgs {
  message: string;
  repoPath: string;
  recentMessages: ProjectMessage[];
  onDelta: (text: string) => void;
}

async function readOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return "";
  }
}

async function readLatestHandoff(repoPath: string): Promise<string> {
  // Pick the most recently modified ticket dir, return its handoff.md.
  const ticketsDir = join(repoPath, ".vedaa", "tickets");
  try {
    const entries = await readdir(ticketsDir, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    if (dirs.length === 0) return "";
    // Sort descending — ticket IDs are nanoid-ish, so this is a rough
    // recency proxy. Good enough for first cut.
    const latest = dirs.sort().reverse()[0];
    return await readOrEmpty(join(ticketsDir, latest, "handoff.md"));
  } catch {
    return "";
  }
}

function trimRecentChat(msgs: ProjectMessage[], n = 8): string {
  const slice = msgs.slice(-n);
  return slice
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n\n");
}

export async function explain(args: {
  message: string;
  repoPath: string;
  recentMessages: ProjectMessage[];
}): Promise<ExplainResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return {
      ok: false,
      content: "Cannot answer — Anthropic API key is not configured on the server.",
      inputTokens: 0,
      outputTokens: 0,
    };
  }
  const client = new Anthropic({ apiKey });

  const [vedaaMd, indexMd, handoffMd] = await Promise.all([
    readOrEmpty(join(args.repoPath, ".vedaa", "VEDAA.md")),
    readOrEmpty(join(args.repoPath, ".vedaa", "codebase-index.md")),
    readLatestHandoff(args.repoPath),
  ]);

  const systemPrompt = `You are Vedaa's project assistant. The user has built an application using Vedaa's agent platform and is asking you a question about it.

Answer concisely (under 200 words unless the user explicitly asks for detail). Ground every claim in the project files cited below. If something is unclear or not in the materials, say so — don't invent.

Format: plain prose. Use \`code\` spans for file paths and identifiers. No headings, no large lists. The user is reading this in a chat thread.`;

  const userPrompt = [
    vedaaMd ? `## Project identity (VEDAA.md):\n${vedaaMd}` : "",
    indexMd ? `## Codebase index:\n${indexMd.slice(0, 6000)}` : "",
    handoffMd ? `## Most recent build handoff:\n${handoffMd.slice(0, 4000)}` : "",
    args.recentMessages.length > 0 ? `## Recent chat:\n${trimRecentChat(args.recentMessages)}` : "",
    `## User's new question:\n${args.message}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const t0 = Date.now();
    const resp = await client.messages.create({
      model: MODEL,
      max_tokens: 1200,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    });
    const content = resp.content
      .filter((b) => b.type === "text")
      .map((b: any) => b.text)
      .join("")
      .trim();
    console.log(
      `[explain-agent] answered in ${Date.now() - t0}ms (${resp.usage.input_tokens} in, ${resp.usage.output_tokens} out)`,
    );
    return {
      ok: true,
      content,
      inputTokens: resp.usage.input_tokens,
      outputTokens: resp.usage.output_tokens,
    };
  } catch (err: any) {
    console.error(`[explain-agent] failed: ${err.message ?? err}`);
    return {
      ok: false,
      content: `Sorry — I hit an error answering that: ${err.message ?? err}`,
      inputTokens: 0,
      outputTokens: 0,
    };
  }
}

// Streaming version. Same input grounding as `explain()`, but emits text
// deltas as Claude generates them. The caller assembles the full content.
export async function explainStream(args: ExplainStreamArgs): Promise<ExplainResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    const msg = "Cannot answer — Anthropic API key is not configured on the server.";
    args.onDelta(msg);
    return { ok: false, content: msg, inputTokens: 0, outputTokens: 0 };
  }
  const client = new Anthropic({ apiKey });

  const [vedaaMd, indexMd, handoffMd] = await Promise.all([
    readOrEmpty(join(args.repoPath, ".vedaa", "VEDAA.md")),
    readOrEmpty(join(args.repoPath, ".vedaa", "codebase-index.md")),
    readLatestHandoff(args.repoPath),
  ]);

  const systemPrompt = `You are Vedaa's project assistant. The user has built an application using Vedaa's agent platform and is asking you a question about it.

Answer concisely (under 200 words unless the user explicitly asks for detail). Ground every claim in the project files cited below. If something is unclear or not in the materials, say so — don't invent.

Format: plain prose. Use \`code\` spans for file paths and identifiers. No headings, no large lists. The user is reading this in a chat thread.`;

  const userPrompt = [
    vedaaMd ? `## Project identity (VEDAA.md):\n${vedaaMd}` : "",
    indexMd ? `## Codebase index:\n${indexMd.slice(0, 6000)}` : "",
    handoffMd ? `## Most recent build handoff:\n${handoffMd.slice(0, 4000)}` : "",
    args.recentMessages.length > 0 ? `## Recent chat:\n${trimRecentChat(args.recentMessages)}` : "",
    `## User's new question:\n${args.message}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let assembled = "";
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    const t0 = Date.now();
    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 1200,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    });

    stream.on("text", (delta: string) => {
      assembled += delta;
      try { args.onDelta(delta); } catch {/* swallow downstream errors */}
    });

    const final = await stream.finalMessage();
    inputTokens = final.usage.input_tokens;
    outputTokens = final.usage.output_tokens;
    console.log(`[explain-agent.stream] done in ${Date.now() - t0}ms (${inputTokens} in, ${outputTokens} out)`);
  } catch (err: any) {
    console.error(`[explain-agent.stream] failed: ${err.message ?? err}`);
    if (!assembled) {
      assembled = `Sorry — I hit an error answering that: ${err.message ?? err}`;
      try { args.onDelta(assembled); } catch {}
    }
    return { ok: false, content: assembled, inputTokens, outputTokens };
  }

  return { ok: true, content: assembled, inputTokens, outputTokens };
}
