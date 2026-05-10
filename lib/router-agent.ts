// lib/router-agent.ts
//
// Single-shot intent classifier for chat messages on a project. Reads the
// project's VEDAA.md (if present) for grounding context, then asks Claude
// to bucket the user's message into one of:
//
//   explain — "what does X do?", "how is auth wired?", "why does the
//             counter use UUID?". Answer from memory + repo, no build.
//
//   fix     — "the increment endpoint returns 500", "tests are failing",
//             "the button doesn't update". Targeted single-file edit.
//             (Slice B will handle this; for now we route it to 'add'.)
//
//   add     — "add a /reset endpoint", "add a delete button", "add user
//             auth". Bigger change, multi-file. Triggers a build.
//
//   debug   — "show me the last build log", "why did the verifier fail?".
//             Read-only inspection. (Also Slice B.)
//
// V2 design choice: this is its own thin Claude call (Sonnet, ~$0.01,
// ~2-5s). Cheap enough that running it on every chat message is fine.
// We don't try to handle the actual answer here — the caller dispatches
// to the right handler based on the returned intent.
//
// Failure mode: if Claude returns garbage, default to 'explain' (safest:
// no destructive action, no token spend on a build).
//
// CONTRACT KEY:
//   Input  message: string                 — raw user chat input
//          projectMemory: string | null    — VEDAA.md content if available
//          recentMessages: array (last 6)  — for thread-level context
//   Output { intent, reason, confidence }

import Anthropic from "@anthropic-ai/sdk";
import type { ChatIntent, ProjectMessage } from "./db-sqlite";

const ROUTER_MODEL = process.env.VEDAA_ROUTER_MODEL ?? "claude-sonnet-4-5";

export interface RouterDecision {
  intent: ChatIntent;
  reason: string;
  confidence: number; // 0..1
}

const SYSTEM_PROMPT = `You are a routing classifier for a vibe-coding platform called Vedaa.

A user has typed a message in the chat thread for one of their projects. Your job is to classify the message into exactly one of four buckets:

- "explain": the user is asking a question about the project. They want an answer in chat, not a code change. Examples: "what does the counter endpoint do?", "how is auth wired up?", "why did you use UUID?".

- "fix": the user is reporting a bug or asking for a small targeted edit. Single-file scope, no new features. Examples: "the increment endpoint returns 500", "tests are failing", "the button doesn't update the count", "lower the timeout to 5s".

- "add": the user is asking for a new feature, new endpoint, new page, new component, new model — anything that adds capability. This will trigger a multi-file build with backend + frontend agents. Examples: "add a /reset endpoint", "add a delete button", "add Google sign-in", "let me upload an avatar".

- "debug": the user is asking to inspect logs, build state, or runtime errors without making code changes. Examples: "show me the last build log", "why did the verifier fail?", "what's in the database now?".

Output STRICT JSON with exactly these keys: intent, reason, confidence.
- intent: one of "explain", "fix", "add", "debug"
- reason: one short sentence (under 20 words) explaining why this bucket
- confidence: a number between 0 and 1

Do not output anything other than the JSON object.`;

function trimMessages(msgs: ProjectMessage[], n = 6): string {
  const slice = msgs.slice(-n);
  return slice
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 240)}`)
    .join("\n");
}

export async function classifyIntent(args: {
  message: string;
  projectMemory: string | null;
  recentMessages?: ProjectMessage[];
}): Promise<RouterDecision> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn("[router-agent] no ANTHROPIC_API_KEY; defaulting to explain");
    return { intent: "explain", reason: "router unavailable (no API key)", confidence: 0.0 };
  }
  const client = new Anthropic({ apiKey });

  const userBlock = [
    args.projectMemory ? `## Project memory (VEDAA.md excerpt):\n${args.projectMemory.slice(0, 2000)}` : `## Project memory: (none yet)`,
    args.recentMessages && args.recentMessages.length > 0
      ? `## Recent chat:\n${trimMessages(args.recentMessages)}`
      : `## Recent chat: (this is the first message)`,
    `## User's new message:\n${args.message}`,
    `\nClassify the new message. Output JSON only.`,
  ].join("\n\n");

  try {
    const t0 = Date.now();
    const resp = await client.messages.create({
      model: ROUTER_MODEL,
      max_tokens: 200,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userBlock }],
    });
    const text = resp.content
      .filter((b) => b.type === "text")
      .map((b: any) => b.text)
      .join("")
      .trim();

    // Tolerant JSON extraction — strip code fences if Claude added them.
    const cleaned = text.replace(/```(?:json)?\n?/g, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    const intent = (parsed.intent ?? "explain") as ChatIntent;
    const reason = String(parsed.reason ?? "").slice(0, 200);
    const confidence = Math.max(0, Math.min(1, Number(parsed.confidence ?? 0.5)));

    if (!["explain", "fix", "add", "debug"].includes(intent)) {
      console.warn(`[router-agent] unexpected intent=${intent}, defaulting to explain`);
      return { intent: "explain", reason: `unparseable intent: ${intent}`, confidence: 0.1 };
    }

    console.log(`[router-agent] intent=${intent} conf=${confidence.toFixed(2)} in ${Date.now() - t0}ms`);
    return { intent, reason, confidence };
  } catch (err: any) {
    console.warn(`[router-agent] classification failed: ${err.message ?? err}; defaulting to explain`);
    return { intent: "explain", reason: `classifier failed: ${err.message ?? err}`, confidence: 0.0 };
  }
}
