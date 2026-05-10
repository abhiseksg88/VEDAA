// POST /api/planner/init
//
// Lightweight project bootstrap for the planner-driven initial flow. Creates
// a project row (no scaffold, no build), returns the slug. The homepage then
// redirects to /projects/<slug>?seed=<prompt> where PlannerTab takes over.
//
// We do NOT call pm-agent here — the Planning Agent is responsible for
// deciding the plan via its tools. This endpoint is a stub that just reserves
// a row in the projects table.

import { NextRequest, NextResponse } from "next/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { db } from "@/lib/db";
import { getActor } from "@/lib/auth-context";
import * as audit from "@/lib/audit";

function deriveSlug(prompt: string): string {
  // Take first 5 meaningful words, kebab-case, alpha-numeric only.
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .slice(0, 5);
  const slug = words.join("-").slice(0, 50).replace(/^-+|-+$/g, "");
  return slug || `project-${Date.now().toString(36)}`;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "your", "from",
  "build", "create", "make", "want", "need", "would", "should",
  "have", "has", "are", "can", "will", "let",
]);

const PROJECTS_ROOT = process.env.FORGEOS_WORKSPACE_ROOT ?? join(homedir(), "Code", "forgeos-projects");

export async function POST(req: NextRequest) {
  const actor = await getActor(req);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) return NextResponse.json({ error: "prompt required" }, { status: 400 });

  // Derive slug from prompt; ensure uniqueness via numeric suffix if collision.
  const baseSlug = deriveSlug(prompt);
  let slug = baseSlug;
  let suffix = 0;
  while (await db.getProjectBySlug(slug)) {
    suffix++;
    slug = `${baseSlug}-${suffix}`;
    if (suffix > 100) {
      return NextResponse.json({ error: "could not derive unique slug" }, { status: 500 });
    }
  }

  const displayName = slug
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  const repoPath = join(PROJECTS_ROOT, slug);

  const project = await db.findOrCreateProject({
    slug,
    display_name: displayName,
    initial_prompt: prompt,
    repo_path: repoPath,
    org_id: actor.org.id,
  });

  audit.record({
    actor_type: "user",
    actor_id: actor.user.id,
    project_id: project.id,
    action: "project_initialized",
    resource_type: "project",
    resource_id: project.id,
    metadata: { slug, prompt: prompt.slice(0, 200) },
  });

  return NextResponse.json({ slug, project_id: project.id });
}
