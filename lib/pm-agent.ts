// lib/pm-agent.ts
//
// Minimal PM agent. One Claude API call.
// Reads the user's prompt and returns a structured plan with 2-3 tickets.
//
// This is intentionally simple. The richer PM agent (clarifying questions,
// architectural decisions, plan iteration) comes in V2.

import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const PM_SYSTEM_PROMPT = `You are the Vedaa PM agent. Your job is to take a user's natural-language request for a software project and decompose it into 2 or 3 concrete tickets that downstream engineer agents can execute.

Vedaa generates Python FastAPI + React TypeScript apps. Backend uses SQLAlchemy 2.0 async, Pydantic v2, alembic migrations, structlog. Frontend uses Vite + React + TanStack Query + react-hook-form + zod + shadcn/ui primitives, theming with our warm-clinical design system.

For most prompts, the plan looks like:
1. Backend ticket — define the resource(s), CRUD endpoints, tests
2. Frontend ticket — list page, detail/form pages, TanStack Query hooks
3. (Optional) Verifier ticket — Playwright acceptance tests

You return JSON ONLY in this exact format. No prose, no markdown fences, no commentary:

{
  "project_slug": "kebab-case-name",
  "project_name": "Display Name",
  "summary": "One sentence describing what the user will get.",
  "tickets": [
    {
      "kind": "backend",
      "title": "Short title",
      "description": "Concrete instructions for the Backend agent. Specify the resource name, fields with types, endpoint shape, any non-default behaviors. This becomes the prompt the Backend agent receives."
    },
    {
      "kind": "frontend",
      "title": "Short title",
      "description": "Concrete instructions for the Frontend agent. Specify the routes, page layouts, components needed."
    }
  ]
}

Rules:
- "kind" must be one of: "backend", "frontend", "verifier"
- 2-3 tickets total
- Backend ticket comes first if there's any data model
- Pick a clear project_slug (kebab-case, no spaces, no special characters)
- Be specific in descriptions — name fields explicitly with types, name routes, name behaviors. The engineer agents work better with concrete prompts than vague ones.
- If the user's request is too vague to plan, return a tickets array with one ticket whose kind is "backend" and description starts with "AMBIGUOUS:" followed by clarifying questions.`;

export interface Ticket {
  kind: "backend" | "frontend" | "verifier" | "fix";
  title: string;
  description: string;
}

export interface Plan {
  project_slug: string;
  project_name: string;
  summary: string;
  tickets: Ticket[];
}

export async function generatePlan(userPrompt: string): Promise<Plan> {
  const response = await client.messages.create({
    model: "claude-sonnet-4-5",
    max_tokens: 2048,
    system: PM_SYSTEM_PROMPT,
    messages: [{ role: "user", content: userPrompt }],
  });

  // Extract text from response
  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");

  // Strip any markdown fences if Claude misbehaves
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  let plan: Plan;
  try {
    plan = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`PM agent returned invalid JSON: ${cleaned.slice(0, 200)}...`);
  }

  // Validate structure
  if (!plan.project_slug || !plan.tickets || !Array.isArray(plan.tickets) || plan.tickets.length === 0) {
    throw new Error("PM agent plan missing required fields");
  }

  return plan;
}
