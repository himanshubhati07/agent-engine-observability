# About the Observability UI

What it is for, how it works inside, and what to trust and not trust. For testers and for anyone who maintains it.
Install steps are in [../SETUP.md](../SETUP.md). A screen-by-screen tour (Hinglish, with screenshots) is in [UI-GUIDE.md](UI-GUIDE.md).

## 1. Purpose

`agent-engine` runs chains of AI agents (requirements, design, architecture, tasks, sprints) with people approving at gates.
The engine's own output is files and a log. A tester cannot answer these from that alone:

- What exactly did this agent receive as input?
- What did it do (how many model calls, tools, tokens, minutes)?
- What did its checker (validator) say, and why did it send work back?
- What did it produce, and which agent reads that next?
- Where is the run now, what is it waiting for, and what does it cost?

This UI answers them in one place, without changing the run. It also lets a tester start a job and record gate decisions
(optional "control mode"), so a full test can be driven from one screen.

It is **not** part of the engine, **not** a product UI, and **not** the Studio (`pdlc-api`). It is a tester's instrument.

## 2. The idea in one picture

```
 engine run  ---- writes ---->  outputs/<project>/...      (the agents' files, gates, reports)
     |                          logs/transcript.log         (every model call, in order)
     |                          Postgres jobs table         (job status, what it waits for)
     v
 observability/server.py  ---- reads only ---->  JSON API  ---->  static/app.js (one page in the browser)
     |
     +--(control mode only)--> starts engine commands (resume, gate ...) as separate processes
```

The UI only looks at what the engine already wrote. It does not sit inside the run, so it cannot slow a run or change its result.

## 3. Where each number and card comes from

| What you see | Source |
|---|---|
| Job list, status, "waiting on" | Postgres `jobs` table, one short read-only connection per request |
| Which agents a workflow has, their declared inputs, outputs and checker | the engine's own registry and `workflows/catalog.py`, `gates.toml` (imported, never run) |
| An agent's request, model calls, tokens, seconds, tool use, checker verdict | `logs/transcript.log`, split into "passes" (one agent run = one pass) |
| Files an agent produced | `outputs/<project>/jobs/<job>/` (and project folders for Phase 0) |
| Gate state (approved, stale, waiting for whom) | the gate files the engine writes; Phase 0 uses its own approvals and security record |
| Phase 4 agents (tasks, infra, sprints, allocation) | each run's `report.json` under the job's `runs/` folder (tokens, stage budget, verdict, loops) |
| Phase 0 helper agents | the transcript, matched by agent name and the job's start time (those records carry no job id) |
| Cost | tokens times list prices in the UI (an **estimate**; a subscription has no per-token bill) |
| Test results (Pass / Fail notes) | `observability/data/test-results.json`, written by the UI, never read by the engine |

## 4. The screens

| Tab | Use it to |
|---|---|
| **Walkthrough** (start here) | Read the whole run top to bottom. A banner says what is happening and whether a person must act. Each step opens into five parts: what went in, what the agent did, what the checker said, what came out, where it goes next. Phase 4 and Phase 0 appear in the same layout as Phases 1 to 3. Gate cards show the files to read and, in control mode, a decision form |
| **Problems** | Automatic "look here" checks, recomputed on every refresh: checker not satisfied, outputs missing, model call failures, silent job, long fix loops, failed Phase 4 attempts |
| **Report** | Per agent and per phase: calls, tokens (fresh input, cache read, output), time, share of the run, flow, how long people took at gates, failed attempts and what Phase 4 produced |
| **Workflows** | Every workflow and its steps; start one (control mode) |
| **Run a job** | Start, answer an agent's questions, resume, or decide a gate (control mode) |
| **Test cases** | Opens the test-case workbook: pick a case, run its input, look at the evidence, record Pass / Fail / Blocked |
| **Overview** | The workflow as a flow with each agent's state |
| **Agent detail** | One agent in depth: input, process (every model call), validator, output, hand-off |
| **Data flow** | A files-by-agents matrix: who writes and who reads each file |
| **Run log** | Every agent pass in order, plus the job log |
| **Compare** | Line diff of the same file in two jobs (same input twice, or after a correction) |
| **Testing map** | Each testing factor, where to see its evidence, and the typical trap |

## 5. How "running", "done" and "problem" are decided

These are inferences from files and logs, not reported by the engine, so know the rules:

- **Done** for an agent: all its declared output files exist and its checker's last verdict is satisfied.
- **Running**: the job is `running` and the agent has a pass whose last record is not a final model reply, and that pass is
  within about 8 minutes of the newest activity in the job. A pass the log never closed (for example after a restart) is
  not shown as running forever.
- **Silent job**: the job says `running` but the model log has had no activity for a long time. After a deliberate stop this
  is expected: the database keeps saying `running`.
- **Failed attempts (Phase 4)**: the numbers in the report are the successful runs. Failed attempts are shown apart with their
  tokens and reason, so a failure does not hide or inflate the real cost.
- **Tokens**: "fresh input" is text the model read for the first time, "cache read" is text re-read from the provider's cache
  (about 5% of the price), "output" is what it wrote. Many tokens usually mean many tool turns, not long answers.

## 6. Control mode (optional)

Start the server with `OBS_CONTROL=1`. The UI can then start engine commands in the background (`run-workflow`, `answer`,
`resume`, `gate`, Phase 4 commands). Their output goes to `observability/data/control-logs/` and the page shows
"The last command you started failed (exit code N). Open its output."

- On Windows the commands go through `winfix.py` (see SETUP.md section 5).
- Greenfield gates (G1, G2, G3A, G3B) use the engine's `gate` command.
- Phase 0 gates (security check, G0, B04) use `winfix.py p0gate`, which runs the same engine code the Studio worker runs,
  because the engine's `gate` command does not know them.
- The UI never approves anything by itself. A person fills in the form and presses the button. The engine still enforces its
  own rules (two different people at G0, a comment when the scan was pattern-only, and so on) and the UI shows its refusals.

## 7. What it writes

Only `observability/data/` (test notes and control logs). It never writes into `outputs/`, `logs/` or the database.
In control mode it starts engine processes that do write there, as the engine normally would.

## 8. Security and limits

- No login. It listens on localhost. Do not expose the port.
- File reads are limited to the project's own folder (the path is resolved and checked).
- Control mode can start jobs that spend tokens and record decisions under any name typed in. Use it on your own machine only.
- It trusts the engine's file layout. After an engine update, check the UI still loads (SETUP.md section 11).
- The transcript parser reads a large log (60 MB or more in long tests). It parses new lines only and refreshes in the
  background, so the first load after a start can take 10 to 20 seconds.
- Costs are estimates. Prices are fixed in the UI and may lag the provider's.

## 9. HTTP endpoints (read-only unless marked)

| Endpoint | Returns |
|---|---|
| `GET /api/overview` | all jobs, workflows, engine facts, whether control mode is on |
| `GET /api/job?project=&job=` | one job: gates, agents with state, pending actions |
| `GET /api/agent`, `/api/agents`, `/api/p4agent` | one agent in depth; the agent list; a Phase 4 agent |
| `GET /api/phase4?project=` | Phase 4 state: stories, stage results, running flag, final review |
| `GET /api/report?project=&job=` | the report (tokens, time, cost, flow, gates, failed attempts) |
| `GET /api/findings` | the automatic "look here" list |
| `GET /api/lineage` | the files-by-agents matrix and hand-offs |
| `GET /api/transcript`, `/api/joblog` | model calls of a pass; the job log |
| `GET /api/file`, `/api/jobfile`, `/api/jobfiles` | a file from the project or job folder (checked to stay inside it) |
| `GET /api/workflows` | the workflow catalog |
| `GET /api/testcases` | the test-case workbook |
| `GET /api/control/status`, `/api/control/log` | commands the UI started and their output |
| `POST /api/control/<action>` | **control mode**: start, answer, resume, gate, Phase 4 actions |
| `POST /api/testresult` | **writes** a tester's Pass / Fail note to `data/test-results.json` |

## 10. Files in this repo

| Path | Role |
|---|---|
| `server.py` | the whole backend: reading files, log parsing, status rules, report, control mode (standard library only) |
| `static/index.html`, `app.js`, `style.css` | the page (plain JavaScript, no build step) |
| `winfix.py` | runs engine commands on Windows with the child-process fix, and `p0gate` for Phase 0 gates |
| `docs/` | this document, the screen guide, a Word version and screenshots |
| `SETUP.md` | install, `.env`, Windows fixes, known engine problems |

## 11. Glossary

- **Pass**: one run of one agent (or of its checker), from its first model call to its last.
- **Validator / checker**: a second agent that reads the first one's output and sends work back if it is not good enough.
- **Fix loop**: the cycle of a checker sending work back and the agent redoing it. Costs tokens.
- **Gate**: a stop where a person must approve, request changes or reject. Nothing continues until then.
- **Phase 0**: onboarding an existing product (code, Jira export, documents) into a baseline. **Phases 1 to 2**: requirements.
  **Phase 3A** design, **3B** architecture. **Phase 4**: tasks, sprint plan, assignments, environments, then final approval (P4-FINAL).
- **Stale gate**: a gate approved earlier whose input files changed since, so it needs a new decision.
