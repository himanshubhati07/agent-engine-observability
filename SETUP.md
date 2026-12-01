# Setup guide for testers

This repo is the **Observability UI** for the XCCELERA `agent-engine`. It is not the engine. It sits inside a copy of the
engine and shows what each agent was given, what it did, what its checker said, what it produced, and what went to the next
agent. With control mode on, it can also start jobs and record gate decisions.

Tested against: `XCCELERA/agent-engine`, branch `feat/workflow-engine`, commit `6efd3b6`, on Windows 11, Python 3.13.
If the engine moves on, the UI can break (see "When the engine changes" at the end).

## 1. What you need on the machine

| Need | Why | Check |
|---|---|---|
| Git | clone the engine and this repo | `git --version` |
| Python 3.13 and `uv` | the engine and the UI use the engine's virtual environment | `uv --version` |
| Docker Desktop | Postgres and Redis for jobs, gates and resume | `docker ps` |
| A model login | Claude API key, or a Claude subscription token | see section 3 |
| Access to the engine repo | it is private | ask the engine team |

The UI needs no extra packages. `openpyxl` and `psycopg` come with the engine.

## 2. Install (about 10 minutes)

```powershell
# 1. the engine
git clone https://github.com/XCCELERA/agent-engine.git
cd agent-engine
git checkout feat/workflow-engine
uv sync

# 2. this UI goes INSIDE the engine folder and must be named "observability"
git clone <URL OF THIS REPO> observability

# 3. Postgres and Redis
docker compose up -d postgres redis

# 4. settings: copy and fill in (section 3)
copy .env.example .env
```

Important: the UI finds the engine from its own location (`<engine>\observability\server.py`). If the folder is not named
`observability` and not directly inside the engine folder, it will not start.

Because the UI is a separate repo, add `observability/` to the engine's local ignore so git does not show it:
add the line `observability/` to `<engine>\.git\info\exclude`.

## 3. The `.env` file (in the engine folder, not here)

Never commit `.env`. Never paste a token into a chat, ticket or screenshot.

**Required**

| Setting | What to put |
|---|---|
| `AGENT_ENGINE_DATABASE_URL` | the Postgres from docker compose, for example `postgresql://postgres:postgres@localhost:5432/agent_engine` |
| `AGENT_ENGINE_REDIS_URL` | for example `redis://localhost:6379/0` |
| A model login, one of: | |
| - API key | `ANTHROPIC_API_KEY` |
| - Claude subscription | `SDLC_AGENT_ANTHROPIC_AUTH_MODE=subscription` and `SDLC_AGENT_ANTHROPIC_OAUTH_TOKEN` |
| Model per tier | `SDLC_AGENT_SMALL_MODEL`, `SDLC_AGENT_MEDIUM_MODEL`, `SDLC_AGENT_HIGH_MODEL` |
| **`SDLC_AGENT_STRONG_MODEL` and `SDLC_AGENT_FAST_MODEL`** | **Both are needed even if you set small, medium and high.** Phase 4 and the Phase 0 security check refuse to run without them (see section 6). Example: `anthropic:claude-sonnet-5-5` and `anthropic:claude-haiku-4-5-20251001` |

**Needed for the full greenfield run (Phase 4)**

| Setting | What to put |
|---|---|
| `PHASE4_ALLOW_SAMPLE_TEAM=true` | testing only: uses a sample team. Without it, put a `phase4-project.json` (team, calendar, tracker) in `outputs/<project>/` |
| `PHASE4_TRACKER=local` | keeps Phase 4 from writing to Jira |
| `PHASE4_PR_MODE=local` | keeps Phase 4 from opening real pull requests |

**Needed for brownfield (Phase 0)**

| Setting | What to put |
|---|---|
| `SDLC_PHASE0_SOURCES_DIR` | a private folder **outside** the outputs folder, for example `C:/aeo-src`. One sub-folder per project with `jira/` (exactly one export file) and `docs/` (optional). See "Brownfield test data" below |
| `SDLC_PHASE0_GIT_TOKEN` | only for private client repositories (read-only token) |

**Optional**

| Setting | What it does |
|---|---|
| `SDLC_AGENT_MODEL_CALL_TIMEOUT_SECONDS` | default 900. Raise it (for example 1500) if a model call is stopped with a timeout |
| `SDLC_AGENT_FRONTIER_MODEL` | model for "escalate after a failed check". Empty means retries stay on the strong model |

## 4. Start the UI

```powershell
cd agent-engine
$env:OBS_CONTROL = "1"          # optional: lets the UI start jobs and record gate decisions
.venv\Scripts\python.exe observability\server.py
```

Open http://localhost:8765 (`OBS_PORT` changes the port). The first page can take 10 to 20 seconds. Restart the server after
you change `server.py` or `.env`.

Without `OBS_CONTROL=1` the UI is read-only. With it, it starts engine commands in the background and writes their output to
`observability/data/control-logs/`.

## 5. Windows problems and what is in place

1. **Child processes fail (`NotImplementedError`).** The engine runs jobs on a Windows event loop that cannot start child
   processes, so Phase 4 and Phase 0 fail when they start one. The UI starts the engine through `winfix.py`, which swaps that
   one function at run time (no engine file is changed). **From a terminal, run engine commands through it too:**
   `.venv\Scripts\python.exe observability\winfix.py resume --project-name <project> --job-id <id>`
2. **260-character path limit.** Phase 4 copies files into deep folders and fails with `[Errno 2]` / "261 chars".
   Fix: keep the real outputs folder short and link to it.
   ```powershell
   mkdir C:\aeo ; mkdir C:\ael
   # move <engine>\outputs to C:\aeo, then:
   cmd /c mklink /J "<engine>\outputs" "C:\aeo"
   ```
   The UI and `winfix.py` then set `AGENT_ENGINE_OUTPUTS_DIR=C:/aeo` and use `C:\ael` for short logs. The permanent fix is the
   Windows "Long paths" setting (needs admin) or a short engine path such as `C:\ae`.
3. **Phase 0 gate decisions.** `agent-engine gate` knows only the gates in `gates.toml`. The Phase 0 gates (`consent`, `G0`,
   `B04`) are not there, so the UI records them through `winfix.py p0gate ...`, which runs the same engine code the Studio
   worker runs.

## 6. Known engine problems we found (tell the engine team)

| Problem | What you see | Workaround |
|---|---|---|
| Phase 4 needs `STRONG` and `FAST` models | job fails: `No model provider credentials found` (`phase4/pipeline.py:51`, `config.py:124`) | set both in `.env` (section 3) |
| Phase 0 consent needs `STRONG` or `FAST` | `the engine names no model provider (SDLC_AGENT_STRONG_MODEL)` (`brownfield/security.py:181`) | same |
| Phase 4 needs a team | `no team for this Phase 4 run` | `PHASE4_ALLOW_SAMPLE_TEAM=true` or a team file |
| Phase 0 needs a sources folder | `SDLC_PHASE0_SOURCES_DIR is not set` | set it; it is missing from `.env.example` |
| Real Jira CSV / Cloud JSON exports have no export date | `this export does not say when it was taken; pass --exported-at` and the workflow cannot pass it | for tests use the simple JSON format with an `"exported"` date (below) |
| `child processes` fail on Windows | `NotImplementedError` | `winfix.py` |

## 7. Brownfield test data

```
C:\aeo-src\<project>\
    jira\    exactly ONE export file
    docs\    optional documents
    repo\    a local checkout (or repos\<service>\), or give repository addresses in the job
```

A Jira export that works in the workflow today (the simple format, with an export date):

```json
{"project": "ORD", "exported": "2026-12-01",
 "issues": [{"key": "ORD-1", "type": "Story", "summary": "Customer can place an order",
             "description": "...", "status": "Done", "priority": "High", "created": "2026-11-01T10:00:00Z"}]}
```

Use only data you are allowed to use. Phase 0 masks secrets and personal data before a model sees the text, but it is a safety
net, not permission to use real client material.

## 8. The people rules (the engine enforces them)

- Greenfield gates: `G1`, `G2`, `G3A`, `G3B`, then `P4-FINAL`. A person decides each one by hand. Do not approve for someone else.
- Phase 0: **Security check** (a named person, who becomes the "submitter"), **G0** (a Product Manager and a Tech Lead, two
  different people, neither the submitter), **B04** (a Product Manager). Use different names for each role when testing.
- The comment is required when the security scan was pattern-only. Say why it is acceptable.

## 9. Quick check that it works

1. `docker ps` shows `agent-engine-db` and `agent-engine-redis` healthy.
2. http://localhost:8765 loads and the job list fills in.
3. "Run a job" (control mode) starts `greenfield-requirements`. A first run reaches gate G1 and stops for you.
4. The Report tab shows tokens, time and cost per agent.

## 10. Things people usually miss

- **Cost and quota.** A real greenfield run to Phase 3 used about 100% of one subscription window in our tests. Phase 4 adds
  more. Fix loops (a checker sending work back) are about 29% of the tokens. Plan the quota before a full run.
- **Stopping a run.** Stop the `winfix.py` process. A stopped job still says `running` in the database; resume it with the
  command in section 5. The step that was in flight starts again from its beginning.
- **Prices in the UI are estimates** at list prices, not your invoice. A subscription has no per-token bill.
- **`observability/data/`** holds your own test notes and control logs. It is ignored by git. Do not share it.
- **Ports.** UI 8765, Postgres 5432, Redis 6379.
- **The test-case sheet** (Test cases tab) reads the Excel files in `<engine>\NEW XCORE AGENT CHANGES\`. If that folder is
  missing, only that tab is empty.
- **Security of the UI.** It has no login. Run it on your own machine (it listens on localhost). Do not expose the port.

## 11. When the engine changes

The UI imports the engine (`agent_engine.config`, `workflows.catalog`, `gates`, `phase0.workflow`, `phase4`). After you update
the engine, check the UI still loads. The last break we saw: `agent_engine.brownfield.workflow` was moved to
`agent_engine.phase0.workflow`. If a tab shows an import error, look there first.
