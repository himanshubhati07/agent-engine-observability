> **What it is and how it works: [docs/ABOUT.md](docs/ABOUT.md).**
> **New here? Read [SETUP.md](SETUP.md) first**: install steps, the `.env` settings, Windows fixes and known engine problems.
> This repo goes inside a copy of the engine, in a folder named `observability`.

# Observability UI (for testers)

A read-only window onto the engine: for any job, see what each agent was **given**, how it **worked**, what its
**validator** said, what it **produced**, and how that **moved to the next agent**, without touching the run.

```bash
docker compose up -d postgres redis      # the engine's own stack, if not already up
uv run python observability/server.py    # then open http://localhost:8765   (OBS_PORT changes the port)
```

No extra packages and no build step: a standard-library Python server plus one HTML page.

## It never disturbs a run

- Postgres: one short read-only connection per request (`default_transaction_read_only=on`).
- Files: `outputs/<project>/…` and `logs/transcript.log` are only opened for reading. A path the browser asks for is
  resolved and must stay inside `outputs/<project>/`.
- The server imports the agent registry, the workflow catalog and `gates.toml` to know each agent's declared inputs,
  outputs and checker. It never builds or runs an agent.
- The one thing it writes is `observability/data/test-results.json`: the tester's own Pass/Fail notes. The engine never
  reads that file.

## Screens

| Tab | What it answers |
|---|---|
| Walkthrough (start here) | The whole run as one story, top to bottom. Each step opens into five plain parts: what went in, what the agent did, what the checker said, what came out, where it goes next. Jobs built from the repo's example requirement are marked SAMPLE; a box at the bottom shows the commands to run your own input. |
| Overview | The workflow as a flow: each agent's state (ran, output present, validator not satisfied, not run), gates (approved, stale, not decided), parallel lanes, tokens and time. The banner shows the job status, its error, or the questions it waits on. |
| Agent detail | **1 Input**: the exact request message the agent got and its declared input files. **2 Process**: every model call (tokens, seconds, stop reason), tool call and tool result, from the transcript. **3 Validator**: the checker's verdict (satisfied, status, gaps, notes) and the history of every attempt. **4 Output**: each file the agent wrote, with content. **5 Hand-off**: which agents read this agent's files. |
| Data flow | A matrix of files × agents (W writes, R reads), the hand-off list, and what each gate locks. |
| Findings | Automatic "look here" checks, recomputed on every reload (below). |
| Run log | Every agent pass in order, plus the job log filtered by level. |
| Compare | Line diff of the same file in two jobs: consistency (same input twice) and correction propagation. |
| Test cases | The workbook in `NEW XCORE AGENT CHANGES/`: pick a case, run its trap input, look at the evidence, record Pass / Fail / Blocked with the actual result; export a CSV. |
| Testing map | Every testing factor, where to see its evidence, and the typical trap. |

## Control mode (optional: start runs and record gate decisions from the UI)

Off by default. Start the server with the flag to turn it on:

```bash
# PowerShell
$env:OBS_CONTROL="1"; uv run python observability/server.py
# bash
OBS_CONTROL=1 uv run python observability/server.py
```

The header then says **control mode** and three things appear:

- **Run a job** tab: pick a workflow, name the project, paste the client requirement, optionally list client files by
  full path. It runs `agent-engine run-workflow` (after `add-inputs` for the files) as a background process.
- **Walkthrough**: when an agent waits for the client, a box lists its questions and takes your answers (`answer`); a
  failed job gets a Resume button (`resume`).
- **Walkthrough, gate steps**: a form for the human decision. The tester types their own name and who submitted the work,
  ticks "I have reviewed these files", and chooses Approve, Request changes or Reject (a comment is required for the last
  two). Nothing is ever approved automatically or by default.

Every button asks for confirmation first, because it runs the real engine and uses model tokens. The UI only starts the
engine's own CLI commands, with checked arguments and no shell; it does not write to the database or the job folders itself.
Output of each started command is kept in `observability/data/control-logs/` and shown in the Run a job tab.

## What the Findings tab checks

Job error or a "running" job that has not moved for 20 minutes · declared output missing or nearly empty · validator not
satisfied, satisfied but listing gaps, or more checker passes than `max_fix_loops` · reviewer notes that were not sent
back · a tool error or an odd model stop reason in the transcript · an agent that ran although a declared input does
not exist · a gate approval gone stale because an approved file changed · instruction-like text in the client request
(a prompt-injection test input) · requirement ids that vanish between the register and later documents, or appear later
without being in the register · figures in the register that the client never wrote (possible invented detail).

These are prompts for the tester, not verdicts.

## Where the data comes from

| Shown | Source |
|---|---|
| Job status, error, waiting questions, finished steps | Postgres `jobs`, `pending_actions`, `node_runs` |
| Each agent's request message | `outputs/<project>/jobs/<job>/requests/<agent>.md` |
| Declared inputs, outputs, checker, fix loops, model tiers, tools | the agent registry and `workflows/catalog.py` |
| Files agents wrote | `outputs/<project>/jobs/<job>/` |
| Gate decisions | `…/gates/<gate>.approved.json` and `history.jsonl` |
| Model calls, tool calls, verdicts | `logs/transcript.log`, matched to a job by the output folder named in the agent's request |
| Warnings and errors | `outputs/<project>/logs/<job>.log` |

## Known limits

- The transcript is one shared file. A pass is matched to a job through the `/outputs/<project>/jobs/<job>/` path in
  its request, so very old logs from before that path existed will not match.
- Phase 4 and brownfield runs are not shown as workflows yet (they run through their own commands, not the workflow
  catalog); the file and transcript views work for any job folder that has them.
- Langfuse traces, if you configure Langfuse, show the same model calls with cost; this UI does not read them.
