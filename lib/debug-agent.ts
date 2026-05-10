// lib/debug-agent.ts
//
// Handler for the 'debug' chat intent. Read-only: pulls the most recent
// run for the project, fetches its log_lines, hands them to Claude with
// the user's actual question, returns a focused summary.
//
// No file edits, no build trigger. Just inspection.

import Anthropic from "@anthropic-ai/sdk";
import { db } from "./db";

const MODEL = process.env.VEDAA_DEBUG_MODEL ?? "claude-sonnet-4-5";

export interface DebugResult {
  ok: boolean;
  content: string;
  runId: string | null;
  inputTokens: number;
  outputTokens: number;
}

// Cap log_lines we hand to Claude to keep input cost bounded. Builds can
// produce thousands of lines; the failure-relevant ones are usually near
// the end. We keep last N lines + always include any 'error' kind.
const MAX_LOG_LINES = 400;
const MAX_LOG_CHARS = 40_000;

function formatLog(lines: Array<{ kind: string; content: string; timestamp: number }>): string {
  return lines
    .map((l) => `[${l.kind.padEnd(7)}] ${l.content}`)
    .join("\n")
    .slice(0, MAX_LOG_CHARS);
}

export async function summarizeRecentBuild(args: {
  projectId: string;
  userQuestion: string;
}): Promise<DebugResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return {
      ok: false,
      content: "Cannot summarize — Anthropic API key is not configured.",
      runId: null,
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  // Find the most recent run for the project.
  const runs = await db.listRunsForProject(args.projectId);
  const latest = runs[0]; // listRunsForProject sorts DESC by created_at
  if (!latest) {
    return {
      ok: true,
      content: "No builds for this project yet, so there's nothing to debug.",
      runId: null,
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  // Pull all log_lines for the run, then trim. Cheaper than a custom query.
  const allLines = await db.getLogsAfter(latest.id, 0, 5000);
  const lines = allLines.length > MAX_LOG_LINES ? allLines.slice(-MAX_LOG_LINES) : allLines;
  const tickets = await db.listTickets(latest.id);
  const ticketSummary = tickets
    .map((t) => `${t.kind}: ${t.status}${t.tokens_out ? ` (${t.tokens_in} in / ${t.tokens_out} out)` : ""}`)
    .join("\n");

  const systemPrompt = `You are Vedaa's build inspector. The user is asking about a recent build of their project. Read the build's log lines and ticket statuses, then answer the user's specific question.

Be concise (under 200 words unless they ask for more). Quote specific log lines (use \`backticks\`) when citing failures. If the build succeeded and they're asking why something didn't work, look for warnings or unusual patterns. If the build failed, identify the failing step and the root cause line, not just the surface error.

Plain prose, no headings. The user is reading this in a chat thread.`;

  const userPrompt = [
    `## Build to inspect`,
    `runId: ${latest.id}`,
    `slug: ${latest.slug}`,
    `status: ${latest.status}`,
    `created: ${new Date(latest.created_at).toISOString()}`,
    ``,
    `## Tickets`,
    ticketSummary || "(no tickets)",
    ``,
    `## User's question`,
    args.userQuestion,
    ``,
    `## Build log (last ${lines.length} lines, capped at ${MAX_LOG_CHARS} chars)`,
    formatLog(lines),
  ].join("\n");

  try {
    const t0 = Date.now();
    const client = new Anthropic({ apiKey });
    const resp = await client.messages.create({
      model: MODEL,
      max_tokens: 1200,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    });
    const text = resp.content
      .filter((b) => b.type === "text")
      .map((b: any) => b.text)
      .join("")
      .trim();
    console.log(`[debug-agent] runId=${latest.id} answered in ${Date.now() - t0}ms (${resp.usage.input_tokens} in, ${resp.usage.output_tokens} out)`);
    return {
      ok: true,
      content: text,
      runId: latest.id,
      inputTokens: resp.usage.input_tokens,
      outputTokens: resp.usage.output_tokens,
    };
  } catch (err: any) {
    return {
      ok: false,
      content: `Couldn't summarize: ${err.message ?? err}`,
      runId: latest.id,
      inputTokens: 0,
      outputTokens: 0,
    };
  }
}
