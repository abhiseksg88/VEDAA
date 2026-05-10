# Vedaa Local

The local end-to-end development experience for Vedaa. Runs entirely on your Mac. Wraps the existing ForgeOS CLI orchestrator with a clean web UI that lets you describe what you want, approve a plan, and watch the agents build it.

## Prerequisites

You need ForgeOS B.1.1 installed at `~/Code/forgeos/`. If `forge themes` works in your terminal, you're set.

You need Anthropic API access (`ANTHROPIC_API_KEY`) — same key you've been using for ForgeOS.

You need `bun`, `uv`, `docker`, and `gcloud` already installed (which you do — they're what ForgeOS needs).

## Install

```bash
cd ~/Downloads
tar -xzf vedaa-local.tar.gz
mv vedaa-local ~/Code/
cd ~/Code/vedaa-local
bun install
```

## Configure

```bash
cp .env.example .env.local
```

Edit `.env.local` and set:
- `ANTHROPIC_API_KEY=sk-ant-...` — your existing key

If your ForgeOS install isn't at `~/Code/forgeos/`, also set `FORGEOS_HOME`. If your projects directory isn't at `~/Code/forgeos-projects/`, set `FORGEOS_WORKSPACE_ROOT`.

## Run

```bash
bun run dev
```

Open http://localhost:3000 in your browser.

## How to use

1. **On the home page**, type what you want to build. Example: *"a vital signs tracker that records BP, heart rate, and SpO2 over time per patient"* — or click one of the suggestion chips.

2. **Click "Plan it"**. The PM agent reads your prompt and writes a 2-3 ticket plan: backend (data model + CRUD), frontend (pages + forms), optionally verifier.

3. **Review the plan**. Hit "Approve and build" when it looks right.

4. **Watch the build**. The build view shows the ticket list on the left, agent activity streaming in the center, and the live preview at the bottom once everything's running. Realistic time end-to-end: 12-15 minutes (scaffold + deps install + backend agent + frontend agent + servers).

5. **Open the preview**. The iframe at the bottom shows the running app on `localhost:5173`. Or click "Open in new tab" to use it standalone. Try it: create a patient, see the row appear, delete it, etc.

## What this is

A **local-only** experience. Everything runs on your Mac. No cloud services involved (besides Anthropic API for agents). No CodeSandbox, no Cloud Run, no auth.

The point is to feel the loop: prompt → plan → approval → build → preview. Once we know it feels right, we layer the cloud version on top in subsequent weeks.

## What this isn't

- Not the cloud product. That's Phase 2 (CodeSandbox SDK + Web UI shell at vedaa.io).
- Not the Playwright Verifier agent — that's deferred to next week. The "verifier" ticket kind is recognized but skipped for now.
- Not a rich PM agent. This is the minimal version: one Claude API call, returns 2-3 tickets. The richer planner with clarifying questions and architectural reasoning comes later.
- Not an editor. Code editing happens in your normal IDE if you want; Vedaa just runs the agents.

## Troubleshooting

**"PM agent returned invalid JSON"** — Claude occasionally adds prose around the JSON. Try the same prompt again, or rephrase.

**Build hangs at "Starting Postgres"** — Docker Desktop isn't running. Start it.

**Build hangs at "Starting uvicorn"** — Port 8000 might be in use. `lsof -i :8000` to check, kill the process, retry.

**Preview iframe shows "refused to connect"** — Vite hasn't started yet. Wait 10 seconds and refresh the build page. If still blank, check the activity log for vite errors.

**ANTHROPIC_API_KEY is invalid** — Make sure `.env.local` exists and has `ANTHROPIC_API_KEY=sk-ant-...` (no quotes around the value, no trailing spaces).

**"Project already exists"** — A prior run created a project with the same slug. Either delete it (`forge delete <slug>` in your ForgeOS terminal) or rephrase your prompt to get a different slug.

## What's saved where

- **Run history**: `~/.vedaa/runs.db` (SQLite). All your prompts, plans, and log streams persist here.
- **Generated projects**: `~/Code/forgeos-projects/<slug>/` (same as ForgeOS CLI). They stay there after the run completes.

## Next steps in the build plan

After you've used this for a few projects and given feedback:
- Week 2: Playwright Verifier agent (validates that generated apps actually work end-to-end)
- Week 3: Richer PM agent (clarifying questions, plan iteration)
- Week 4-7: CodeSandbox SDK integration + Web UI shell (the cloud version at vedaa.io)
- Week 6-7: Soft demo to 3-5 healthcare leads from CarePlix network
- Week 9-12: First paying design partners
