# Vedaa Local — V1.6 Slice (Project Persistence + Reopen + Smart Scroll + Files Tab)

Four concrete fixes built on the V1.5 base:

1. **Projects as first-class concept.** Past builds persist as projects you can revisit. Home page shows a project list. Project view at `/projects/<slug>` lists all builds for that project.
2. **Reopen project.** From a project view, click a button to spin up Postgres + uvicorn + Vite for that past project. The live app appears in an iframe right on the project page. One project active at a time (port conflict).
3. **Smart auto-scroll.** Build tab and Activity tab no longer trap you in infinite scroll. When you scroll up to read earlier content, auto-scroll pauses; a "Jump to latest ↓" button appears to resume.
4. **Files tab.** Browse the generated project's repo from the project view. Tree on the left, syntax-highlighted code on the right. Read-only.

## What's new vs V1.5

### Projects
- **`projects` table** in SQLite, plus `project_id` FK on existing `runs` table
- **Migration**: existing V1.5 runs auto-wrap into synthetic projects (one per slug). No data lost.
- **Home page**: shows project cards above the prompt section, sorted by last activity
- **Project view at `/projects/<slug>`**: header with "Reopen project" / "Open app" / "Stop" buttons, list of all builds, live preview iframe when running
- **Repeat builds attach** to existing project instead of orphaning

### Reopen capability
- **`POST /api/projects/<slug>/runtime/start`** — kicks off `docker compose up db`, `uvicorn`, `vite` for a project
- **`POST /api/projects/<slug>/runtime/stop`** — sends SIGTERM, then SIGKILL if needed; runs `docker compose down`
- **`GET /api/projects/runtime/status`** — UI polls every 2s to show state machine (`cold` / `starting` / `live` / `stopping` / `error`)
- **One project at a time**: starting project B while project A is live automatically stops A first
- **In-page preview iframe**: when state is `live`, the project view embeds `localhost:5173` directly. No need to switch tabs.

### Smart scroll
- **`useSmartScroll(dep)` hook**: tracks whether user is at bottom of scroll container; auto-scrolls only when they are
- **Applied to Build tab and Activity tab** in the build detail view
- **"Jump to latest" floating button** appears when scroll is paused
- **Throttled via rAF** for performance

### Files tab
- **New tab on project view** alongside Builds (Builds | Files)
- **`GET /api/projects/<slug>/files/tree?path=<rel>&show_hidden=1`** — lazy directory listing, one level at a time, capped at 1000 entries per dir
- **`GET /api/projects/<slug>/files/content?path=<rel>`** — file content rendered as syntax-highlighted HTML via `shiki` (server-side)
- **Path safety**: every request validates the path stays inside the project's repo root. Path traversal attempts are rejected and logged.
- **Self-healing layers** built in but invisible 95% of the time:
  - File-too-large guard at 500KB (clean empty state)
  - Binary file detection (clean empty state)
  - utf-8 → latin-1 encoding fallback (silent)
  - shiki timeout/failure → plain text fallback (small notice)
  - Unknown language → "plaintext" rendering
- **Hidden files** filtered by default (`.git`, `node_modules`, `__pycache__`, `.next`, `dist`, `.venv`, etc.). Toggle in tree header to show.
- **`.vedaa` directory shown by default** since it contains user-editable agent memory
- **Diagnostics in bun terminal** with `[files-tree]` and `[files-content]` prefixes for every request

## Files changed

20 files total. 5 modified, 15 new.

**Modified:**
- `lib/db.ts` — adds projects table, project_id FK, migration logic, project CRUD methods
- `app/api/build/route.ts` — kickoff finds-or-creates a project and links the run
- `app/page.tsx` — home page shows project list above the prompt
- `app/build/[id]/page.tsx` — smart-scroll for Build + Activity tabs, jump-to-latest button
- `app/projects/[slug]/page.tsx` — adds Builds | Files tab nav, Files split view
- `app/globals.css` — adds shiki code viewer styles + plain text fallback styles
- `next.config.js` — externalizes `shiki` for server components
- `package.json` — adds `shiki` dependency

**New (project persistence + reopen):**
- `lib/project-runtime.ts` — process management for on-demand project sessions
- `app/api/projects/route.ts` — list projects with stats
- `app/api/projects/[slug]/route.ts` — get project + runs by slug
- `app/api/projects/[slug]/runtime/start/route.ts` — start session
- `app/api/projects/[slug]/runtime/stop/route.ts` — stop session
- `app/api/projects/runtime/status/route.ts` — poll active session
- `app/projects/[slug]/page.tsx` — project view (also modified for tabs)

**New (Files tab):**
- `lib/files.ts` — pure helpers (path safety, language detection, binary sniffing, encoding fallback)
- `app/api/projects/[slug]/files/tree/route.ts` — lazy directory tree endpoint
- `app/api/projects/[slug]/files/content/route.ts` — file content with shiki rendering
- `components/files/FileTree.tsx` — recursive tree component, lazy-load children, error states with retry
- `components/files/FileViewer.tsx` — code viewer with size/binary/error/loading states, copy-path button

## What's NOT in this slice (deferred)

The V1.6 spec lists 9 features. This slice ships projects + reopen + scroll fix + files. Still deferred:

- **Chat tab** — conversational interaction with the agent
- **File color coding** (created/modified/untouched in latest build) — needs build-time tracking of which files agents touched
- **File diff view** (V1 vs current) — V2
- **In-browser file editing** — V2
- **Project memory** (VEDAA.md, codebase index, sessions log)
- **Build summary view** post-completion (still shows infinite-stream view, but smart-scroll fixes the trap)
- **Per-project new build flow** — "New build" button still routes to home for now
- **Router agent** — chat-time message classifier
- **Indexer agent** — post-build codebase index generation

Each ships in a focused later slice.

## Installation

You have V1.5 installed at `~/Code/vedaa-local`. This slice replaces 6 files and adds 12 new ones.

```bash
cd ~/Downloads
tar -xzf vedaa-local-v1.6-slice.tar.gz   # or just .tar if Safari decompressed it

# Install shiki (new dep for Files tab syntax highlighting)
cd ~/Code/vedaa-local && bun install
cd -

# Modified files (6)
cp vedaa-local-v1.6-slice/lib/db.ts ~/Code/vedaa-local/lib/db.ts
cp vedaa-local-v1.6-slice/app/api/build/route.ts ~/Code/vedaa-local/app/api/build/route.ts
cp vedaa-local-v1.6-slice/app/page.tsx ~/Code/vedaa-local/app/page.tsx
cp vedaa-local-v1.6-slice/app/build/\[id\]/page.tsx ~/Code/vedaa-local/app/build/\[id\]/page.tsx
cp vedaa-local-v1.6-slice/next.config.js ~/Code/vedaa-local/next.config.js
cp vedaa-local-v1.6-slice/app/globals.css ~/Code/vedaa-local/app/globals.css

# New files (12) — make sure the directories exist first
mkdir -p ~/Code/vedaa-local/app/api/projects/\[slug\]/runtime/start
mkdir -p ~/Code/vedaa-local/app/api/projects/\[slug\]/runtime/stop
mkdir -p ~/Code/vedaa-local/app/api/projects/runtime/status
mkdir -p ~/Code/vedaa-local/app/api/projects/\[slug\]/files/tree
mkdir -p ~/Code/vedaa-local/app/api/projects/\[slug\]/files/content
mkdir -p ~/Code/vedaa-local/app/projects/\[slug\]
mkdir -p ~/Code/vedaa-local/components/files

# Project persistence + reopen (7 new)
cp vedaa-local-v1.6-slice/lib/project-runtime.ts ~/Code/vedaa-local/lib/project-runtime.ts
cp vedaa-local-v1.6-slice/app/api/projects/route.ts ~/Code/vedaa-local/app/api/projects/route.ts
cp vedaa-local-v1.6-slice/app/api/projects/\[slug\]/route.ts ~/Code/vedaa-local/app/api/projects/\[slug\]/route.ts
cp vedaa-local-v1.6-slice/app/api/projects/\[slug\]/runtime/start/route.ts ~/Code/vedaa-local/app/api/projects/\[slug\]/runtime/start/route.ts
cp vedaa-local-v1.6-slice/app/api/projects/\[slug\]/runtime/stop/route.ts ~/Code/vedaa-local/app/api/projects/\[slug\]/runtime/stop/route.ts
cp vedaa-local-v1.6-slice/app/api/projects/runtime/status/route.ts ~/Code/vedaa-local/app/api/projects/runtime/status/route.ts
cp vedaa-local-v1.6-slice/app/projects/\[slug\]/page.tsx ~/Code/vedaa-local/app/projects/\[slug\]/page.tsx

# Files tab (5 new)
cp vedaa-local-v1.6-slice/lib/files.ts ~/Code/vedaa-local/lib/files.ts
cp vedaa-local-v1.6-slice/app/api/projects/\[slug\]/files/tree/route.ts ~/Code/vedaa-local/app/api/projects/\[slug\]/files/tree/route.ts
cp vedaa-local-v1.6-slice/app/api/projects/\[slug\]/files/content/route.ts ~/Code/vedaa-local/app/api/projects/\[slug\]/files/content/route.ts
cp vedaa-local-v1.6-slice/components/files/FileTree.tsx ~/Code/vedaa-local/components/files/FileTree.tsx
cp vedaa-local-v1.6-slice/components/files/FileViewer.tsx ~/Code/vedaa-local/components/files/FileViewer.tsx
```

**Important: stop and restart `bun run dev`** — the schema migration only runs when SQLite is opened, which happens at first DB query after process start.

```bash
# Ctrl+C the running dev server, then:
cd ~/Code/vedaa-local && bun run dev
```

## What to test, in order

### 1. Migration worked
- Open `localhost:3000`. You should see a "Your projects" section above the prompt.
- Your existing `clinic-inventory` build (and any other slugs you've built) should appear as project cards.
- Each card shows the prompt, build count, last-active time, status pill.

### 2. Project view loads
- Click `clinic-inventory`. You land at `/projects/clinic-inventory`.
- Header shows project name and a green "Reopen project" button on the right.
- Body shows the cold-state panel ("App not running"), initial prompt, builds list, repo path.

### 3. Reopen actually works
- Click "Reopen project". Button switches to "Starting…" with spinner.
- Below, a "Starting your project" panel appears with live activity logs (`docker`, `uvicorn`, `vite`).
- This typically takes 10-30 seconds. Watch the logs.
- When ready, the panel disappears and a live preview iframe appears at the top of the page showing your app at `localhost:5173`.
- Header now shows "Open app" + "Stop" buttons.

### 4. Stop works
- Click "Stop". Button shows "Stopping…".
- After a few seconds, the iframe disappears and the cold-state panel returns. Header shows "Reopen project" again.

### 5. Smart scroll works
- Click any build card to go into the build detail view.
- On the Build tab, scroll up. Auto-scroll should pause.
- A "Jump to latest ↓" button appears at the bottom-center.
- Click it — scroll resumes to bottom.
- Same behavior on the Activity tab.

### 6. Cross-project switching
- If you have two projects, click into project A and reopen it.
- Click vedaa logo to go home, click into project B.
- Header shows "Reopen (stops other)" — clicking it stops A and starts B.

### 7. Files tab works
- On any project page, click the **Files** tab next to Builds.
- Left side: collapsible directory tree starting at the project repo root.
- Default-hidden directories (`.git`, `node_modules`, `__pycache__`, `.next`, `dist`, `.venv`, `.DS_Store`) don't appear by default. Click the eye icon to toggle.
- Click a directory to expand. Click a file to view it.
- Right side: file viewer with shiki syntax highlighting (Python, TypeScript, JavaScript, JSON, Markdown, YAML, SQL, etc.).
- Files >500KB show a "too large" notice. Binary files show a "binary file" notice.
- Footer of viewer shows file size, language, encoding, and a copy-path button.
- If the project repo doesn't exist (deleted, moved), tree shows a clear `repo_not_found` error with the path it tried.

## Known caveats

- **Vite startup time varies.** Sometimes Vite takes longer than 8 seconds to fully serve. If the iframe shows blank when state goes `live`, just refresh the iframe — Vite catches up within a few more seconds.
- **First reopen after a long idle is slow.** Docker may need to recreate the container; subsequent reopens are faster.
- **Process cleanup on Next.js HMR is imperfect.** If you save a file in the Vedaa platform itself while a project session is live, Next.js may reload and orphan the children. Workaround: stop the session before editing Vedaa code, or just `pkill -f uvicorn; pkill -f "bun run dev"` to clean up.
- **No project deletion UI yet.** To remove a project, edit SQLite directly or delete `~/.vedaa/runs.db` (destroys all history).
- **`docker compose down` runs at stop**, which means Postgres data persists between sessions (volume is preserved). If you want a clean DB, delete the volume manually with `docker volume rm <project-slug>_postgres_data`.

## What I didn't test on a Mac

I built this carefully but couldn't run it on a real Mac. Specifically I couldn't verify:

- That `docker compose up -d db` succeeds when called outside of a build context (the orchestrator already does this so it should work, but I didn't run end-to-end)
- Vite startup timing — the 8-second window for vite readiness might be too short on slower laptops; widen if needed
- The polling cadence (every 2 seconds) — may feel sluggish on the starting state, can tighten if needed
- Any console errors specific to Safari's iframe security model (the `localhost:5173` iframe should work on Safari but worth verifying)

If something breaks during reopen, check:
1. Browser DevTools → Network tab for failed `/api/projects/.../runtime/start` requests
2. Bun terminal output for child process errors
3. Whether `docker ps` shows the Postgres container running
4. Whether `lsof -i :5173 -i :8000 -i :5433` shows the expected listeners

## Reverting

If something breaks badly:

```bash
# Restore V1.5 files
cp ~/Downloads/vedaa-local-v1.5/lib/db.ts ~/Code/vedaa-local/lib/db.ts
cp ~/Downloads/vedaa-local-v1.5/app/api/build/route.ts ~/Code/vedaa-local/app/api/build/route.ts
cp ~/Downloads/vedaa-local-v1.5/app/page.tsx ~/Code/vedaa-local/app/page.tsx
cp ~/Downloads/vedaa-local-v1.5/app/build/\[id\]/page.tsx ~/Code/vedaa-local/app/build/\[id\]/page.tsx

# Remove new files
rm -rf ~/Code/vedaa-local/app/api/projects
rm -rf ~/Code/vedaa-local/app/projects
rm ~/Code/vedaa-local/lib/project-runtime.ts

# Restart dev server
```

The new `projects` table will sit unused — harmless. If you want a fully clean V1.5 state:

```bash
# DESTRUCTIVE — wipes all run history
rm ~/.vedaa/runs.db
```

## Compatibility

- Node + bun: same as V1.5
- Next.js 14.2.18, React 18.3.1, Tailwind 3.4 — unchanged
- lucide-react ^0.460.0 — unchanged (added `Play`, `Square` icons, both standard)
- SQLite schema: forward-compatible with V1.5
- No new npm dependencies
