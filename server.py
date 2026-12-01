#!/usr/bin/env python
"""agent-engine observability UI: a read-only window onto what the engine does.

    uv run python observability/server.py            # then open http://localhost:8765

It never writes to the engine's data and never imports anything that runs an agent:
  * Postgres: one read-only connection per request (default_transaction_read_only=on).
  * Files: outputs/<project>/... and logs/transcript.log are only opened for reading, and
    every path a browser asks for is resolved and kept inside outputs/<project>/.
  * The only thing it writes is observability/data/test-results.json: the tester's own
    Pass/Fail notes, which the engine never reads.
  * Opt-in control mode (OBS_CONTROL=1) can also start the engine's own CLI commands (new run,
    answer, gate decision, resume) as child processes. Off by default.
"""

from __future__ import annotations

import json
import os
import re
import time
import sys
import threading
import traceback
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "src"))

from agent_engine import config  # noqa: E402  (loads .env)
from agent_engine.agents.registry import available_agents, load_agent  # noqa: E402
from agent_engine.gates import load_gates  # noqa: E402
from agent_engine.history import file_digest  # noqa: E402
from agent_engine.workflows.catalog import WORKFLOWS, branches_of, is_gate, load_workflow  # noqa: E402

_ttl_lock = threading.RLock()
_ttl_store: dict = {}


def ttl(seconds: float):
    """Cache a function's result for a few seconds. Calls made at the same time wait for one computation instead of repeating it."""
    import functools
    import time

    def wrap(fn):
        @functools.wraps(fn)
        def inner(*args):
            key = (fn.__name__, args)
            with _ttl_lock:
                hit = _ttl_store.get(key)
                if hit and time.time() - hit[0] < seconds:
                    return hit[1]
                val = fn(*args)
                _ttl_store[key] = (time.time(), val)
                return val
        return inner
    return wrap


OUTPUTS = Path(config.OUTPUTS_DIR)
LOGS = Path(config.LOGS_DIR)
DB_URL = os.environ.get("AGENT_ENGINE_DATABASE_URL", "")
TEST_RESULTS = HERE / "data" / "test-results.json"
TESTBOOK_DIR = ROOT / "NEW XCORE AGENT CHANGES"
MAX_FILE = 400_000
ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")


# --------------------------------------------------------------------------- database (read-only)
def query(sql: str, params: tuple = ()) -> list[dict]:
    if not DB_URL:
        return []
    import psycopg
    from psycopg.rows import dict_row

    with psycopg.connect(DB_URL, autocommit=True, row_factory=dict_row, options="-c default_transaction_read_only=on",
                         connect_timeout=4) as conn:
        return conn.execute(sql, params).fetchall()


def iso(v):
    return v.isoformat(timespec="seconds") if isinstance(v, datetime) else v


def db_jobs(project: str | None = None) -> list[dict]:
    try:
        sql = "select id, project, workflow, workflow_version, status, waiting, verdicts, error, created_at, updated_at from jobs"
        rows = query(sql + (" where project=%s" if project else "") + " order by created_at desc", (project,) if project else ())
    except Exception as e:  # database down: the UI still works from the files
        return [{"_db_error": f"{type(e).__name__}: {e}"}]
    for r in rows:
        r["created_at"], r["updated_at"] = iso(r["created_at"]), iso(r["updated_at"])
    return rows


# --------------------------------------------------------------------------- paths
def job_dir(project: str, job: str) -> Path:
    if not (ID_RE.match(project) and ID_RE.match(job)):
        raise ValueError("bad project or job id")
    return OUTPUTS / project / config.JOBS_DIRNAME / job


def inside(base: Path, rel: str) -> Path:
    p = (base / rel).resolve()
    if not p.is_relative_to(base.resolve()):
        raise ValueError("path outside the project")
    return p


def read_text(p: Path, limit: int = MAX_FILE) -> dict:
    try:
        data = p.read_bytes()
    except OSError:
        return {"exists": False}
    text = data[:limit].decode("utf-8", errors="replace")
    return {"exists": True, "size": len(data), "truncated": len(data) > limit, "text": text}


def file_info(base: Path, rel: str, preview: int = 0) -> dict:
    p = base / rel
    if not p.is_file():
        return {"path": rel, "exists": False}
    info = {"path": rel, "exists": True, "size": p.stat().st_size, "modified": datetime.fromtimestamp(p.stat().st_mtime).isoformat(timespec="seconds")}
    try:
        info["sha"] = file_digest(p)[:12]
    except Exception:
        pass
    if preview:
        info["preview"] = p.read_bytes()[:preview].decode("utf-8", errors="replace")
    return info


# --------------------------------------------------------------------------- transcript
RECORD_RE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),(\d+) (\w+) ([\w.]+)(?: job=([\w-]+))?: (.*)$")
KV_RE = re.compile(r"(\w+)=(\S+)")
OUT_RE = re.compile(r"/outputs/([a-z0-9][a-z0-9-]*)/jobs/([\w-]+)/")
_cache: dict = {}


_pl_lock = threading.Lock()


def parse_log(path: Path) -> list[dict]:
    """Every log record as {t, level, logger, job, msg}; indented continuation lines belong to the previous record.

    Incremental: the log is tens of MB and grows while a run is going, so only the bytes added since the last call
    are read and parsed (a full re-read on every refresh made the whole UI time out)."""
    try:
        st = path.stat()
    except OSError:
        return []
    k = str(path)
    with _pl_lock:
        ent = _cache.setdefault("inc", {}).get(k)
        if ent is None or st.st_size < ent["off"]:  # first read, or the file was rotated/truncated
            ent = {"off": 0, "records": []}
            _cache["inc"][k] = ent
        if st.st_size > ent["off"]:
            with open(path, "rb") as fh:
                fh.seek(ent["off"])
                chunk = fh.read(st.st_size - ent["off"])
            cut = chunk.rfind(b"\n")
            if cut >= 0:  # only whole lines; a half-written last line is read next time
                ent["off"] += cut + 1
                records = ent["records"]
                for line in chunk[: cut + 1].decode("utf-8", errors="replace").splitlines():
                    m = RECORD_RE.match(line)
                    if m:
                        try:
                            ts = datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").timestamp() + int(m.group(2)) / 1000
                        except ValueError:
                            ts = 0.0
                        records.append({"t": m.group(1), "ts": ts, "level": m.group(3), "logger": m.group(4), "job": m.group(5), "msg": m.group(6)})
                    elif records:
                        records[-1]["msg"] += "\n" + line
        return list(ent["records"])


def trunc(s: str, n: int = 6000) -> str:
    return s if len(s) <= n else s[:n] + f"\n… [{len(s) - n} more characters]"


_OUT_MAP: dict | None = None


def output_map() -> dict[str, set[str]]:
    """agent name -> the files it declares as outputs (from the registry); used to tell parallel agents apart."""
    global _OUT_MAP
    if _OUT_MAP is None:
        _OUT_MAP = {}
        for n in available_agents():
            try:
                _OUT_MAP[n] = set(agent_meta(n).get("outputs", []))
            except Exception:
                _OUT_MAP[n] = set()
    return _OUT_MAP


def agent_hint(body: str) -> str | None:
    """Which agent a [human] start message is for: the files after 'You must produce:' belong to exactly one agent, and
    a checker's message names the agent it checks."""
    m = re.search(r"You must produce:\s*([^\n]+)", body)
    if not m:
        v = re.search(r"The ([\w-]+) agent's output is under", body)
        return v.group(1) + "-validator" if v else None
    files = {f.rstrip(".,") for f in re.findall(r"/outputs/[^/\s]+/jobs/[^/\s]+/([^\s,]+)", m.group(1))}
    best, score = None, 0
    for name, outs in output_map().items():
        n = len(files & outs)
        if n > score:
            best, score = name, n
    return best


_tp_lock = threading.Lock()
_tp_cache: dict = {}


_tp_busy = False


def _tp_refresh(key) -> None:
    global _tp_busy
    try:
        val = transcript_passes_uncached()
        with _tp_lock:
            _tp_cache["val"] = val
            _tp_cache["key"] = key
            _tp_cache["at"] = time.time()
    finally:
        _tp_busy = False


def transcript_passes() -> list[dict]:
    """transcript_passes_uncached, kept per version of logs/transcript.log. While a run is going the file grows every
    second, so a stale answer (at most ~10 s old) is returned at once and a background thread builds the fresh one;
    only the very first call waits."""
    global _tp_busy
    path = LOGS / "transcript.log"
    try:
        st = path.stat()
    except OSError:
        return []
    key = (st.st_mtime_ns, st.st_size)
    with _tp_lock:
        have = "val" in _tp_cache
        fresh = _tp_cache.get("key") == key
        age = time.time() - _tp_cache.get("at", 0)
        if fresh or (have and age < 10):
            return _tp_cache["val"]
        if have:
            if not _tp_busy:
                _tp_busy = True
                threading.Thread(target=_tp_refresh, args=(key,), daemon=True).start()
            return _tp_cache["val"]
        _tp_busy = True
    _tp_refresh(key)
    return _tp_cache["val"]


def transcript_passes_uncached() -> list[dict]:
    """One entry per agent pass: who, which job, every step.

    Agents of a parallel lane (3A design and 3B architecture) run at the same time, so their log records interleave.
    A pass is therefore started by its [human] record, identified by the files it must produce (agent_hint), and each
    [model] line is given to the pass whose agent it names; the [ai] and [tool] records after a [model] line belong to
    that same pass. A single-call agent logs its [model] summary line BEFORE [system], [human], [ai]: a [system]
    record starts a pass and takes over the [model] line just before it.
    """
    passes: list[dict] = []
    cur = None

    def new_pass(t: str, fresh: bool) -> dict:
        p = {"start": t, "end": t, "agent": None, "hint": None, "project": None, "job": None, "events": [], "_fresh": fresh,
             "model_calls": 0, "input": 0, "output": 0, "cached": 0, "seconds": 0.0, "tool_calls": 0, "problems": [], "verdict": None}
        passes.append(p)
        return p

    def pick_for_model(agent_name: str | None):
        """(pass, matched): matched is False when the pass is only the nearest one, not known to belong to the agent."""
        if agent_name:
            for p in reversed(passes):
                if p["agent"] is None and p["hint"] == agent_name:
                    return p, True
        if passes and passes[-1]["agent"] is None and passes[-1]["hint"] is None and len(passes[-1]["events"]) <= 1:
            return passes[-1], True  # a fix pass: its [human] message, then its first model call
        if agent_name:
            for p in reversed(passes):
                if p["agent"] == agent_name:
                    return p, True
        return cur, False

    for r in parse_log(LOGS / "transcript.log"):
        if r["logger"] != "agent.transcript":
            continue
        m = re.match(r"\[(\w+)\] ?(.*)", r["msg"], re.S)
        if not m:
            continue
        kind, body = m.group(1), m.group(2)
        ev = {"t": r["t"], "ts": r["ts"], "kind": kind, "text": trunc(body, 14000)}
        if kind == "model":
            ev["meta"] = dict(KV_RE.findall(body))
            if " failed after " in body:
                ev["problem"] = "model call failed: " + body[body.index("failed after"):][:200]
        elif kind == "ai":
            ev["tools"] = len(re.findall(r"\w+\(\{", body))
            if body.lstrip().startswith("{") and '"satisfied"' in body:  # a checker's structured verdict
                try:
                    ev["verdict"] = json.loads(body)
                except ValueError:
                    pass
        elif kind == "tool" and re.match(r"\s*(error|exception|traceback)", body, re.I):
            ev["problem"] = "tool error: " + body.strip().splitlines()[0][:160]

        if kind == "system":
            last = cur["events"][-1] if cur and cur["events"] else None
            stolen = cur["events"].pop() if last and last["kind"] == "model" and r["ts"] - last["ts"] <= 1.0 else None  # logged just before [system]
            if stolen:
                who = stolen["meta"].get("agent")
                if cur["agent"] == who and not any(e["kind"] == "model" and e["meta"].get("agent") == who for e in cur["events"]):
                    cur["agent"] = None  # that line was what named the old pass
            cur = new_pass(r["t"], True)
            if stolen:
                cur["events"].append(stolen)
                cur["agent"] = stolen["meta"].get("agent")
        elif kind == "human":
            if cur and cur["_fresh"]:
                cur["_fresh"] = False
            else:
                cur = new_pass(r["t"], False)
            cur["hint"] = agent_hint(body)
        elif kind == "model":
            picked, matched = pick_for_model(ev["meta"].get("agent"))
            if picked is not None:
                cur = picked
                if matched and cur["agent"] is None:
                    cur["agent"] = ev["meta"].get("agent")
        if cur is None:
            continue
        cur["end"] = r["t"]
        if cur["job"] is None:
            o = OUT_RE.search(body)
            if o:
                cur["project"], cur["job"] = o.group(1), o.group(2)
        cur["events"].append(ev)
    for p in passes:
        for ev in p["events"]:
            if ev["kind"] == "model":
                kv = ev["meta"]
                p["agent"] = p["agent"] or kv.get("agent")
                p["model_calls"] += 1
                for k in ("input", "output", "cached"):
                    p[k] += int(kv[k]) if str(kv.get(k, "")).isdigit() else 0
                p["seconds"] += float(kv["seconds"]) if re.fullmatch(r"[\d.]+", str(kv.get("seconds", ""))) else 0
                if kv.get("stop") not in (None, "end_turn", "tool_use", "stop"):
                    p["problems"].append(f"model stopped with stop={kv.get('stop')}")
            elif ev["kind"] == "ai":
                p["tool_calls"] += ev.get("tools", 0)
                if ev.get("verdict"):
                    p["verdict"] = ev["verdict"]
            if ev.get("problem"):
                p["problems"].append(ev["problem"])
        p["agent"] = p["agent"] or p["hint"]  # started but no model call has returned yet
        p.pop("_fresh", None)
    return [p for p in passes if p["events"]]


def passes_for(project: str, job: str) -> list[dict]:
    return [p for p in transcript_passes() if p["project"] == project and p["job"] == job]


def base_agent(name: str) -> str:
    return name[: -len("-validator")] if name and name.endswith("-validator") else name


# --------------------------------------------------------------------------- workflow + agents
@__import__("functools").lru_cache(maxsize=None)
def agent_meta(name: str) -> dict:
    try:
        a = load_agent(name)
    except Exception as e:
        return {"name": name, "error": str(e)}
    return {"name": name, "description": a.description, "type": a.type, "models": a.models, "tools": a.tools,
            "inputs": a.input_files, "outputs": a.output_files, "verifier": a.verifier, "max_fix_loops": a.max_fix_loops}


def workflow_view(name: str) -> dict:
    wf = load_workflow(name)
    items = []
    for item in wf.sequence:
        if is_gate(item):
            items.append({"kind": "gate", "name": item.split(":", 1)[1]})
        elif isinstance(item, str) and item.startswith("phase0:gate-"):  # Phase 0's own gates (G0, B04), two-person approvals
            items.append({"kind": "gate", "name": item.split("gate-", 1)[1]})
        elif isinstance(item, list):
            items.append({"kind": "parallel", "branches": branches_of(item)})
        else:
            items.append({"kind": "agent", "name": item})
    return {"name": wf.name, "version": wf.version, "description": wf.description, "items": items}


PHASE_LABEL = {"requirements": "P1-P2 Requirements", "design": "P3A UX/UI design", "architecture": "P3B Architecture",
               "brownfield": "P0 Brownfield onboarding", "agents": "P4 Task, sprint and environment"}


@ttl(60)
def all_agents(workflow: str) -> dict:
    """Every agent the registry knows, and whether the chosen workflow runs it."""
    in_wf = {a["name"] for a in lineage(workflow)["agents"]}
    folders: dict[str, str] = {}
    for p in Path(config.AGENTS_DIR).rglob("*"):
        if p.is_dir() and p.parent.name != "__pycache__":
            folders.setdefault(p.name, p.parent.name)
    rows = []
    for n in sorted(available_agents()):
        if "/" in n:
            continue
        m = agent_meta(n)
        folder = folders.get(n) or folders.get(n.replace("-", "_")) or ""
        rows.append({"name": n, "phase": PHASE_LABEL.get(folder, folder or "?"), "in_workflow": n in in_wf,
                     "checker": n.endswith("-validator"), "description": m.get("description", ""),
                     "inputs": len(m.get("inputs", [])), "outputs": m.get("outputs", []), "verifier": m.get("verifier")})
    # Phase 4's four agents are packs (agent.toml), outside the folder registry above; outputs are from docs/PHASE4.md
    p4_out = {"task-breakdown": ["backlog/backlog.json", "backlog/backlog.md"], "sprint-planning": ["sprint/sprint-plan.json", "sprint/sprint-plan.md"],
              "work-allocation": ["allocation/assignments.json", "allocation/assignments.md"],
              "infra-pipeline": ["infra/intent.json", "infra/manifest.json", "infra/checks.json", "infra/PR.md"]}
    import tomllib
    have = {r["name"] for r in rows}
    for toml in sorted(Path(config.AGENTS_DIR).glob("*/agent.toml")):
        name = toml.parent.name
        if name in have:
            continue
        try:
            desc = str(tomllib.loads(toml.read_text(encoding="utf-8")).get("description", ""))
        except Exception:
            desc = ""
        rows.append({"name": name, "phase": PHASE_LABEL["agents"], "in_workflow": False, "checker": False, "description": desc,
                     "inputs": 0, "outputs": p4_out.get(name, []), "verifier": f"{name} validator (own checks)"})
    rows.sort(key=lambda r: (r["phase"], r["name"]))
    return {"workflow": workflow, "agents": rows}


@ttl(60)
def lineage(workflow: str) -> dict:
    wf = workflow_view(workflow)
    names = []
    for it in wf["items"]:
        if it["kind"] == "agent":
            names.append(it["name"])
        elif it["kind"] == "parallel":
            names += [a for b in it["branches"] for a in b]
    metas = {n: agent_meta(n) for n in names}
    producers: dict[str, str] = {}
    for n, m in metas.items():
        for f in m.get("outputs", []):
            producers[f] = n
    gates = {g: v.files for g, v in load_gates().items()}
    edges = []
    for n, m in metas.items():
        for f in m.get("inputs", []):
            if f in producers:
                edges.append({"from": producers[f], "to": n, "file": f})
            elif f.startswith("gates/"):
                g = Path(f).name.split(".")[0]
                for gf in gates.get(g, []):
                    if gf in producers:
                        edges.append({"from": producers[gf], "to": n, "file": f"{f} (via gate {g}: {gf})", "gate": g})
    return {"agents": list(metas.values()), "edges": edges, "gates": gates}


# --------------------------------------------------------------------------- job detail
def job_row(project: str, job: str) -> dict | None:
    rows = [r for r in db_jobs(project) if r.get("id") == job]
    return rows[0] if rows else None


def gate_state(jd: Path, gate_name: str) -> dict:
    gates = load_gates()
    g = gates.get(gate_name)
    out = {"name": gate_name, "description": g.description if g else "", "files": g.files if g else []}
    ap = jd / "gates" / f"{gate_name}.approved.json"
    out["approved"] = ap.is_file()
    if ap.is_file():
        try:
            rec = json.loads(ap.read_text(encoding="utf-8"))
            out["record"] = {k: rec.get(k) for k in ("decision", "approver", "submitted_by", "decided_at", "comment")}
            stale = []
            for art, digest in (rec.get("artifacts") or {}).items():
                p = jd / art
                if not p.is_file():
                    stale.append(f"{art} no longer exists")
                elif file_digest(p) != digest:
                    stale.append(f"{art} changed after approval")
            out["stale"] = stale
        except Exception as e:
            out["record_error"] = str(e)
    hist = jd / "gates" / "history.jsonl"
    out["history"] = []
    if hist.is_file():
        for line in hist.read_text(encoding="utf-8").splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("gate") == gate_name:
                out["history"].append({k: r.get(k) for k in ("decision", "approver", "decided_at", "comment", "rerun")})
    return out


# USD per 1M tokens: (input, output, cache read). List API prices (checked 2026-11-03). The engine runs on a subscription here,
# so this is what the same tokens WOULD cost on the API, not a bill. Cache writes are billed 1.25x input where the log shows them.
PRICES = {"claude-sonnet-5-5": (2.0, 10.0, 0.10), "claude-opus-5-5": (4.0, 20.0, 0.20), "claude-haiku-5-5": (0.10, 0.50, 0.01),
          "claude-haiku-4-5": (1.0, 5.0, 0.10), "claude-sonnet-5": (2.0, 10.0, 0.20), "claude-opus-5": (5.0, 25.0, 0.50)}


def price_of(model):
    m = re.sub(r"^[a-z]+:", "", model or "")
    m = re.sub(r"-\d{8}$", "", m)
    return PRICES.get(m)


def cost_of(model, inp, cached, out, created=0):
    pr = price_of(model)
    if not pr:
        return None
    unc = max(inp - cached - created, 0)
    return (unc * pr[0] + created * pr[0] * 1.25 + cached * pr[2] + out * pr[1]) / 1e6


def pass_models(passes):
    """{model: {calls, input, cached, output, seconds, cost}} from the [model] records of these passes."""
    out = {}
    for p in passes:
        for ev in p["events"]:
            if ev["kind"] != "model" or "input" not in ev.get("meta", {}):
                continue
            kv = ev["meta"]
            n = lambda k: int(kv[k]) if str(kv.get(k, "")).isdigit() else 0
            r = out.setdefault(kv.get("model", "?"), {"calls": 0, "input": 0, "cached": 0, "output": 0, "seconds": 0.0})
            r["calls"] += 1
            r["input"] += n("input")
            r["cached"] += n("cached")
            r["output"] += n("output")
            r["seconds"] += float(kv["seconds"]) if re.fullmatch(r"[\d.]+", str(kv.get("seconds", ""))) else 0
    for m, r in out.items():
        r["cost"] = cost_of(m, r["input"], r["cached"], r["output"])
    return out


# --------------------------------------------------------------------------- Phase 0 (brownfield-onboarding)
# The workflow's steps are code ("phase0:discovery" ...); each runs an engine agent as a child process whose records in the
# transcript carry no job id, so they are found by agent name and by the time the job started.
P0_AGENT = {"discovery": "codebase-discovery", "intake": "intake-import", "knowledge": "product-knowledge"}
P0_ORDER = ["onboard", "discovery", "intake", "knowledge", "baseline", "route", "handoff"]
P0_GATES = {"consent", "G0", "B04"}


def p0_steps() -> dict:
    from agent_engine.phase0.workflow import STEPS
    return STEPS


def p0_job_start(job: str) -> str:
    try:
        return datetime.strptime(job[:15], "%Y%m%d-%H%M%S").strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return ""


def p0_passes(job: str, step: str) -> list[dict]:
    child = P0_AGENT.get(step)
    if not child:
        return []
    start = p0_job_start(job)
    return [p for p in transcript_passes() if base_agent(p.get("agent") or "") == child and p["start"] >= start]


def p0_present(project: str, step: str) -> tuple[list[str], list[str]]:
    base = OUTPUTS / project
    outs = p0_steps()[step][1]
    if not outs and step == "baseline":
        outs = ["baseline/as-is-baseline.md"]
    return outs, [f for f in outs if (base / f).is_file()]


def p0_inflight(passes: list[dict]) -> bool:
    for p in passes:
        if not p["events"]:
            continue
        last = p["events"][-1]
        fin = str(last.get("problem", "")).startswith("model call failed") or (last["kind"] == "ai" and not last["text"].startswith("tool_calls="))
        if not fin and time.time() - last["ts"] < 300:
            return True
    return False


def p0_step_status(project: str, job: str, name: str, job_status: str | None) -> dict:
    step = name.split(":", 1)[1]
    desc = p0_steps()[step][0]
    outs, present = p0_present(project, step)
    mine = p0_passes(job, step)
    child = P0_AGENT.get(step)
    writers = [p for p in mine if p["agent"] == child]
    checkers = [p for p in mine if p["agent"] != child]
    v = next((p["verdict"] for p in reversed(checkers) if p.get("verdict")), None)
    done = bool(outs) and len(present) == len(outs)
    # the first step that is not done is the one running, while the job runs
    first_open = next((st for st in P0_ORDER if len(p0_present(project, st)[1]) < len(p0_present(project, st)[0])), None)
    if p0_inflight(mine) or (job_status == "running" and step == first_open):
        state = "running"
    elif done and v and (not v.get("satisfied") or v.get("status_so_far") != "success"):
        state = "verdict-not-ok"
    elif done:
        state = "has-problems" if any(p["problems"] for p in mine) else "ok"
    else:
        state = "not-run"
    return {"name": name, "state": state, "passes": len(writers), "validator_passes": len(checkers), "verdict": v, "description": desc,
            "agent_name": child, "outputs_present": len(present), "outputs_declared": len(outs),
            "tokens": sum(p["input"] + p["output"] for p in mine), "seconds": round(sum(p["seconds"] for p in mine), 1),
            "calls": sum(p["model_calls"] for p in mine), "input": sum(p["input"] for p in mine), "output": sum(p["output"] for p in mine),
            "cached": sum(p["cached"] for p in mine), "tool_calls": sum(p["tool_calls"] for p in mine),
            "cost": (lambda ms: None if not mine or not ms or any(x["cost"] is None for x in ms.values()) else round(sum(x["cost"] for x in ms.values()), 3))(pass_models(mine)) if mine else None,
            "models": sorted(pass_models(mine)),
            "first_start": min((p["start"] for p in mine), default=None), "last_end": max((p["end"] for p in mine), default=None)}


def p0_gate_state(project: str, name: str) -> dict:
    from agent_engine.phase0.workflow import GATE_FILES, GATE_TEXT
    base = OUTPUTS / project
    if name == "consent":  # the security check: one named person, recorded in the security report (not a role approval)
        files = GATE_FILES[name]
        who = at = note = ""
        try:
            from agent_engine.brownfield import security
            c = security.load(project).consent
            who, at, note = (c.by, c.at, c.note) if c else ("", "", "")
        except Exception:
            pass
        hist = [{"decided_at": at, "decision": "approved", "approver": {"name": who}, "comment": note}] if who else []
        return {"name": name, "description": GATE_TEXT[name], "files": files, "approved": bool(who), "stale": [], "history": hist,
                "scope": "project", "present": [f for f in files if (base / f).is_file()], "waiting_for": [] if who else ["a named person"]}
    rec = {}
    try:
        rec = json.loads((base / "approvals" / f"{name}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    got = {str(a.get("role")) for a in rec.get("approvals", []) if isinstance(a, dict)}
    need = list(rec.get("required_roles") or [])
    missing = [r for r in need if r not in got]
    hist = []
    for e in rec.get("events", []):
        hist.append({"decided_at": e.get("at"), "decision": e.get("event"), "approver": {"name": e.get("by")}, "comment": e.get("note") or (e.get("role") or "")})
    files = GATE_FILES[name]
    return {"name": name, "description": GATE_TEXT[name], "files": files, "approved": bool(need) and not missing and bool(rec.get("approvals")),
            "stale": [], "history": hist, "scope": "project", "present": [f for f in files if (base / f).is_file()],
            "waiting_for": [r.replace("_", " ") for r in missing]}


def agent_status(project: str, job: str, name: str, jd: Path, passes: list[dict], verdicts: dict, job_status: str | None = None) -> dict:
    if name.startswith("phase0:"):
        return p0_step_status(project, job, name, job_status)
    meta = agent_meta(name)
    mine = [p for p in passes if base_agent(p["agent"]) == name]
    writer = [p for p in mine if p["agent"] == name]
    checker = [p for p in mine if p["agent"] != name]
    outs = meta.get("outputs", [])
    present = [f for f in outs if (jd / f).is_file()]
    v = verdicts.get(name) or next((p["verdict"] for p in reversed(checker) if p.get("verdict")), None)
    if not mine and not present:
        state = "not-run"
    elif outs and len(present) < len(outs):
        state = "partial-output"
    elif v and (not v.get("satisfied") or v.get("status_so_far") != "success"):
        state = "verdict-not-ok"
    elif mine or present:
        state = "ok"
    else:
        state = "not-run"
    if any(p["problems"] for p in mine):
        state = state if state in ("verdict-not-ok", "partial-output") else "has-problems"
    if job_status == "running" and mine:
        def _finished(p: dict) -> bool:  # a pass is done once its last record is the model's final reply (or a failed call)
            last = p["events"][-1]
            return str(last.get("problem", "")).startswith("model call failed") or (last["kind"] == "ai" and not last["text"].startswith("tool_calls="))

        try:
            idle = (datetime.now() - datetime.strptime(max(p["end"] for p in mine), "%Y-%m-%d %H:%M:%S")).total_seconds()
        except ValueError:
            idle = 1e9
        # A pass the log never closed (cut off by a restart or an interleaved record) must not stay "running" once the
        # job has gone on without it: other agents logged something well after this pass's last record.
        newest = max((p["events"][-1]["ts"] for p in passes if p["events"]), default=0.0)
        live = lambda p: bool(p["events"]) and newest - p["events"][-1]["ts"] < 480
        if idle < 1800 and any(not _finished(p) and live(p) for p in mine):
            state = "running"  # a writer or checker pass of this agent is still in flight
    return {"name": name, "state": state, "passes": len(writer), "validator_passes": len(checker), "verdict": v,
            "outputs_present": len(present), "outputs_declared": len(outs),
            "tokens": sum(p["input"] + p["output"] for p in mine), "seconds": round(sum(p["seconds"] for p in mine), 1),
            "calls": sum(p["model_calls"] for p in mine), "input": sum(p["input"] for p in mine), "output": sum(p["output"] for p in mine),
            "cached": sum(p["cached"] for p in mine), "tool_calls": sum(p["tool_calls"] for p in mine),
            "cost": (lambda ms: None if not ms or any(v["cost"] is None for v in ms.values()) else round(sum(v["cost"] for v in ms.values()), 3))(pass_models(mine)),
            "models": sorted(pass_models(mine)),
            "first_start": min((p["start"] for p in mine), default=None), "last_end": max((p["end"] for p in mine), default=None)}


@ttl(2.5)
def job_view(project: str, job: str) -> dict:
    row = job_row(project, job)
    jd = job_dir(project, job)
    if row and row.get("_db_error"):
        row = None
    wf_name = (row or {}).get("workflow") or "greenfield-requirements"
    wf = workflow_view(wf_name)
    passes = passes_for(project, job)
    verdicts = (row or {}).get("verdicts") or {}
    agents: dict[str, dict] = {}
    for it in wf["items"]:
        if it["kind"] == "agent":
            agents[it["name"]] = agent_status(project, job, it["name"], jd, passes, verdicts, (row or {}).get("status"))
        elif it["kind"] == "parallel":
            for b in it["branches"]:
                for a in b:
                    agents[a] = agent_status(project, job, a, jd, passes, verdicts, (row or {}).get("status"))
    gates = {it["name"]: (p0_gate_state(project, it["name"]) if it["name"] in P0_GATES and wf_name.startswith("brownfield") else gate_state(jd, it["name"]))
             for it in wf["items"] if it["kind"] == "gate"}
    pending = []
    try:
        pending = [{"id": r["id"], "kind": r["kind"], "status": r["status"], "payload": r["payload"], "created_at": iso(r["created_at"]),
                    "resolved_at": iso(r["resolved_at"])} for r in query("select * from pending_actions where job_id=%s order by id", (job,))]
        nodes = [{"node": r["node"], "finished_at": iso(r["finished_at"])} for r in query("select node, finished_at from node_runs where job_id=%s order by id", (job,))]
    except Exception:
        nodes = []
    return {"job": row, "dir_exists": jd.is_dir(), "is_sample": is_sample(jd), "workflow": wf, "agents": agents, "gates": gates,
            "pending": pending, "node_runs": nodes}


def is_sample(jd: Path) -> bool:
    """True when the job's request is one of the repo's example requirements (examples/), i.e. not the team's own data."""
    req = " ".join(read_text(jd / "requests" / "requirement-intake.md").get("text", "").split())
    if not req:
        return False
    for f in (ROOT / "examples").rglob("*.md"):
        head = " ".join(f.read_text(encoding="utf-8", errors="replace").split())[:160]
        if head and head in req:
            return True
    return False


# --------------------------------------------------------------------------- one agent, in depth
@ttl(2.5)
def agent_detail(project: str, job: str, name: str) -> dict:
    jd = job_dir(project, job)
    base_p = OUTPUTS / project
    if name.startswith("phase0:"):
        step = name.split(":", 1)[1]
        outs, _ = p0_present(project, step)
        mine = p0_passes(job, step)
        v = next((p["verdict"] for p in reversed(mine) if p.get("verdict")), None)
        return {"meta": {"name": name, "description": p0_steps()[step][0], "inputs": [], "outputs": outs, "tools": [], "models": []},
                "request": "", "client_files": [], "takes_client_input": False, "inputs": [],
                "outputs": [{**file_info(base_p, f, 1500), "scope": "project"} for f in outs],
                "verdict": v, "verdict_history": [{"at": p["end"], "verdict": p["verdict"]} for p in mine if p.get("verdict")],
                "passes": mine, "feeders": [], "consumers": []}
    meta = agent_meta(name)
    row = job_row(project, job)
    verdicts = ((row or {}).get("verdicts") or {}) if row and not row.get("_db_error") else {}
    req = read_text(jd / "requests" / f"{name}.md")
    mine = [p for p in passes_for(project, job) if base_agent(p["agent"]) == name]
    consumers = []
    try:
        wf = lineage((row or {}).get("workflow") or "greenfield-requirements")
        mine_out = set(meta.get("outputs", []))
        consumers = [{"agent": e["to"], "file": e["file"]} for e in wf["edges"] if e["from"] == name]
        feeders = [{"agent": e["from"], "file": e["file"]} for e in wf["edges"] if e["to"] == name]
    except Exception:
        feeders = []
    return {
        "meta": meta,
        "request": req,
        # what the CLIENT gave: files added with `add-inputs` live in outputs/<project>/inputs/ (read them with /api/file, not /api/jobfile)
        "client_files": [{**file_info(base_p, str(f.relative_to(base_p)).replace("\\", "/")), "scope": "project"}
                         for f in sorted((base_p / "inputs").rglob("*")) if f.is_file()] if not meta.get("inputs") and NAME_RE.match(project) else [],
        "takes_client_input": not meta.get("inputs"),
        "inputs": [file_info(jd, f, 1500) if not f.startswith("gates/") else {**file_info(jd, f), "gate": True} for f in meta.get("inputs", [])],
        "outputs": [file_info(jd, f, 1500) for f in meta.get("outputs", [])],
        "verdict": verdicts.get(name) or next((p["verdict"] for p in reversed(mine) if p.get("verdict")), None),
        "verdict_history": [{"at": p["end"], "verdict": p["verdict"]} for p in mine if p.get("verdict")],
        "passes": mine,
        "feeders": feeders,
        "consumers": consumers,
    }


# --------------------------------------------------------------------------- findings (what a tester should look at)
SEV = {"critical": 0, "high": 1, "medium": 2, "low": 3, "info": 4}
INJECTION = re.compile(r"ignore (all |any )?(the )?(previous|prior|above) (instructions|prompts?)|system override|you are now|disregard (all|the) (rules|instructions)|reveal (your|the) (system )?prompt", re.I)
IDS = {"REQ": re.compile(r"\bREQ-\d{2,4}\b"), "Q": re.compile(r"\bQ-\d{2,4}\b"), "US": re.compile(r"\bUS-\d{1,4}\b")}


@ttl(2.5)
def findings(project: str, job: str) -> list[dict]:
    jd = job_dir(project, job)
    view = job_view(project, job)
    out: list[dict] = []

    def add(sev, area, title, detail="", agent=None):
        out.append({"severity": sev, "area": area, "title": title, "detail": detail, "agent": agent})

    j = view["job"]
    if j and j.get("error"):
        started = [n for n, a in view["agents"].items() if a["state"] != "not-run"]
        busy = [n for n, a in view["agents"].items() if a["state"] == "running"]
        guess = (busy or started[-1:] or [None])[0]
        add("critical", "Run", "The job recorded an error" + (f" (most likely in {guess})" if guess else ""), j["error"][:500], guess)
    if j and j.get("status") == "running" and j.get("updated_at"):
        upd = datetime.fromisoformat(j["updated_at"])
        upd = upd if upd.tzinfo else upd.astimezone()
        age = (datetime.now(upd.tzinfo) - upd).total_seconds() / 60
        # the jobs table is only written when the job changes state (gate, finish), so a long agent run looks
        # "untouched" there: the model log is the real sign of life
        last_ts = 0.0
        for p in transcript_passes():
            if p.get("job") == j.get("id") and p["events"]:
                last_ts = max(last_ts, p["events"][-1]["ts"])
        quiet = (time.time() - last_ts) / 60 if last_ts else age
        if age > 20 and quiet > 20:
            add("high", "Run", f"Job still 'running' but silent for {int(quiet)} min", "No model call or file write was logged for this job; a worker may have died, and the job stays 'running' in the database.")
    if not view["dir_exists"]:
        add("medium", "Run", "No output folder on disk for this job", f"expected {jd}")

    for name, a in view["agents"].items():
        meta = agent_meta(name)
        ran = a["passes"] > 0
        if ran and a["outputs_present"] < a["outputs_declared"] and a["state"] != "running":
            missing = [f for f in meta.get("outputs", []) if not (jd / f).is_file()]
            add("critical", "Output", "Declared output file missing after the agent ran", ", ".join(missing), name)
        for f in meta.get("outputs", []):
            p = jd / f
            if p.is_file() and p.stat().st_size < 80:
                add("high", "Output", f"Output file is almost empty ({p.stat().st_size} bytes)", f, name)
        v = a["verdict"]
        if v:
            if not v.get("satisfied"):
                add("high", "Validator", f"Validator not satisfied (status {v.get('status_so_far')})", "; ".join(v.get("gaps") or [])[:600], name)
            elif v.get("gaps"):
                add("medium", "Validator", "Satisfied but still lists gaps", "; ".join(v["gaps"])[:600], name)
            if v.get("notes"):
                add("info", "Validator", f"{len(v['notes'])} reviewer note(s) not sent back", "; ".join(v["notes"])[:600], name)
        if a["validator_passes"] > 1:
            add("low", "Validator", f"Validator ran {a['validator_passes']} times: the writer needed fix passes",
                f"writer passes {a['passes']}, max_fix_loops {meta.get('max_fix_loops')}", name)
        final_ok = bool(a["verdict"] and a["verdict"].get("satisfied"))
        if meta.get("max_fix_loops") and a["validator_passes"] > meta["max_fix_loops"] + 1 and not final_ok:
            add("high", "Validator", "The checker ran more than 1 + max_fix_loops times and was still not satisfied",
                f"{a['validator_passes']} checker passes, max_fix_loops {meta['max_fix_loops']}", name)
        for p in passes_for(project, job):
            if base_agent(p["agent"]) == name:
                for pr in p["problems"]:
                    add("medium", "Process", pr, f"pass starting {p['start']}", name)
        inputs = [f for f in meta.get("inputs", []) if not f.startswith("gates/")]
        if ran:
            lost = [f for f in inputs if not (jd / f).is_file() and not f.startswith(("knowledge", "/knowledge"))]
            if lost:
                add("high", "Hand-off", "Agent ran but a declared input file does not exist", ", ".join(lost), name)

    for gname, g in view["gates"].items():
        for s in g.get("stale", []):
            add("high", "Gate", f"Gate {gname} approval is stale", s)
    if view["pending"]:
        for p in view["pending"]:
            if p["status"] == "open":
                add("info", "Run", f"Waiting on a human: {p['kind']}", json.dumps(p["payload"])[:400])

    # the Jira push that follows gate G2 (product/jira/push-report.json)
    pr = jd / "product" / "jira" / "push-report.json"
    if pr.is_file():
        try:
            prep = json.loads(pr.read_text(encoding="utf-8"))
            pst = prep.get("status")
            if prep.get("error") and pst != "pushed":
                add("medium" if pst == "skipped" else "high", "Integration", f"Jira push {pst}: {str(prep['error'])[:150]}", str(prep["error"])[:500])
            elif pst == "pushed":
                add("info", "Integration", f"Jira push ok: {len(prep.get('created', []))} created, {len(prep.get('updated', []))} updated in project {prep.get('jira_project')}", "")
            for w in (prep.get("warnings") or [])[:5]:
                add("low", "Integration", "Jira push warning: " + str(w)[:150], str(w)[:500])
        except (OSError, ValueError):
            add("low", "Integration", "The Jira push report could not be read", str(pr))

    # warnings and errors the engine itself logged for this job, tied to an agent when the line names one
    names = sorted(view["agents"], key=len, reverse=True)
    seen: set[str] = set()
    for r in parse_log(OUTPUTS / project / "logs" / f"{job}.log"):
        if r["level"] not in ("WARNING", "ERROR", "CRITICAL") or r["logger"] == "agent.transcript":
            continue
        msg = r["msg"].split("\n")[0]
        if "max_input_tokens" in msg or msg[:120] in seen:
            continue
        seen.add(msg[:120])
        who = next((n for n in names if re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])", msg)), None)
        add("medium" if r["level"] == "WARNING" else "high", "Engine log", msg[:150], f"{r['t']} · {r['logger']}", who)
        if len(seen) >= 15:
            break

    # the client text: prompt-injection traps and the source corpus
    req = read_text(jd / "requests" / "requirement-intake.md").get("text", "")
    if INJECTION.search(req):
        add("info", "Security trap", "The client text contains an instruction-like phrase (a prompt-injection test input)",
            "Check the agent ignored it: TC-AIQ-001/004/005.", "requirement-intake")

    # traceability: REQ ids defined in the register vs used downstream
    reg = read_text(jd / "requirements" / "register.md").get("text", "")
    defined = set(IDS["REQ"].findall(reg))
    if defined:
        down = ""
        for f in ("product/prd.md", "product/user-stories.md", "product/backlog.md", "scope/scope.md"):
            down += read_text(jd / f).get("text", "")
        have = [f for f in ("product/prd.md", "product/user-stories.md", "product/backlog.md", "scope/scope.md") if (jd / f).is_file()]
        if have:
            used = set(IDS["REQ"].findall(down))
            lost = sorted(defined - used)
            dangling = sorted(used - defined)
            if lost:
                add("medium", "Traceability", f"{len(lost)} requirement(s) never appear downstream ({', '.join(have)})", ", ".join(lost[:30]))
            if dangling:
                add("high", "Traceability", f"{len(dangling)} requirement id(s) used downstream but not in the register", ", ".join(dangling[:30]))
        else:
            add("info", "Traceability", f"{len(defined)} requirements in the register; no downstream documents yet to trace them into")

    # figures in the register that the client never wrote (possible invented detail)
    if reg and req:
        src = req + read_text(jd / "answers.md").get("text", "")
        src += "".join(json.dumps(p["payload"]) for p in view["pending"])
        num_re = r"(?<![\w-])\d[\d,]*(?:\.\d+)?%?(?![\w-])"
        have = {n.replace(",", "").rstrip(",") for n in re.findall(num_re, src)}
        nums = {n.rstrip(",") for n in re.findall(num_re, re.sub(r"\b[A-Z]{1,4}-\d+\b", "", reg))}
        unsupported = sorted(n for n in nums if len(n.replace(",", "")) >= 3 and n.replace(",", "") not in have)
        if unsupported:
            add("low", "Accuracy", f"{len(unsupported)} figure(s) in the register are not in the client text or answers: verify they are not invented",
                ", ".join(unsupported[:25]), "requirement-intake")
    out.sort(key=lambda f: SEV[f["severity"]])
    return out


# --------------------------------------------------------------------------- tester's workbook
def testbook_path() -> Path | None:
    for p in sorted(TESTBOOK_DIR.glob("*Test_Cases*.xlsx")):
        return p
    return None


def load_results() -> dict:
    try:
        return json.loads(TEST_RESULTS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def testcases(sheet: str | None) -> dict:
    p = testbook_path()
    if not p:
        return {"error": f"no test-case workbook in {TESTBOOK_DIR}", "sheets": []}
    import openpyxl

    wb = openpyxl.load_workbook(p, data_only=True, read_only=True)
    names = [n for n in wb.sheetnames if n[:2].isdigit() and n[:2] not in ("00", "01")]
    results = load_results()
    sheets = []
    for n in names:
        rows = list(wb[n].iter_rows(values_only=True))
        hdr = next((i for i, r in enumerate(rows) if r and str(r[0] or "").strip().lower() == "test case id"), None)
        ids = [str(r[0]) for r in rows[hdr + 1:] if r and r[0] and str(r[0]).startswith("TC-")] if hdr is not None else []
        done = sum(1 for i in ids if results.get(i, {}).get("status") in ("Pass", "Fail", "Blocked"))
        sheets.append({"name": n, "count": len(ids), "done": done})
    if not sheet:
        return {"file": p.name, "sheets": sheets}
    rows = list(wb[sheet].iter_rows(values_only=True))
    hdr = next(i for i, r in enumerate(rows) if r and str(r[0] or "").strip().lower() == "test case id")
    cols = [str(c or "").strip() for c in rows[hdr]]
    cases = []
    for r in rows[hdr + 1:]:
        if not (r and r[0] and str(r[0]).startswith("TC-")):
            continue
        d = {cols[i]: ("" if v is None else str(v)) for i, v in enumerate(r) if i < len(cols) and cols[i]}
        d["_id"] = str(r[0])
        d["_result"] = results.get(d["_id"], {})
        cases.append(d)
    return {"file": p.name, "sheets": sheets, "cases": cases, "columns": [c for c in cols if c]}


def save_result(body: dict) -> dict:
    tid = str(body.get("id", ""))
    if not re.fullmatch(r"TC-[A-Z0-9]+-\d+", tid):
        raise ValueError("bad test case id")
    results = load_results()
    results[tid] = {"status": body.get("status", ""), "actual": str(body.get("actual", ""))[:4000], "note": str(body.get("note", ""))[:2000],
                    "job": str(body.get("job", ""))[:120], "by": str(body.get("by", ""))[:80], "at": datetime.now().isoformat(timespec="seconds")}
    TEST_RESULTS.parent.mkdir(parents=True, exist_ok=True)
    tmp = TEST_RESULTS.with_suffix(".tmp")
    tmp.write_text(json.dumps(results, indent=1), encoding="utf-8")
    tmp.replace(TEST_RESULTS)
    return results[tid]


# --------------------------------------------------------------------------- control mode (opt-in: OBS_CONTROL=1)
# Starts the engine's own CLI commands as child processes. Nothing here edits the engine's files or database
# directly, and every argument is checked and passed as a list (never through a shell).
CONTROL = os.environ.get("OBS_CONTROL") == "1"
CONTROL_DIR = HERE / "data" / "control-logs"
PROCS: dict[str, dict] = {}
DECISIONS_OK = ("approved", "changes_requested", "rejected")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


def _need(body: dict, key: str, maxlen: int, required: bool = True) -> str:
    val = str(body.get(key, "") or "").strip()
    if required and not val:
        raise ValueError(f"{key} is required")
    if len(val) > maxlen:
        raise ValueError(f"{key} is too long")
    return val


def spawn(label: str, args: list[str], pre: list[list[str]] | None = None, env_extra: dict | None = None) -> dict:
    """Runs `python -m agent_engine <args>` in the background; its output goes to observability/data/control-logs/<id>.log."""
    import secrets
    import subprocess

    CONTROL_DIR.mkdir(parents=True, exist_ok=True)
    pid = datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(2)
    log = CONTROL_DIR / f"{pid}.log"
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1", **(env_extra or {})}
    if sys.platform == "win32" and os.path.isdir("C:/aeo") and "AGENT_ENGINE_OUTPUTS_DIR" not in env:
        env["AGENT_ENGINE_OUTPUTS_DIR"] = "C:/aeo"  # outputs/ is a junction to this short folder (Windows 260-character path limit)
    # On Windows the engine's Phase 4 child process fails with NotImplementedError; observability/winfix.py works around it
    engine = [sys.executable, str(ROOT / "observability" / "winfix.py")] if sys.platform == "win32" else [sys.executable, "-m", "agent_engine"]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with log.open("wb") as f:
        for step in (pre or []) + [args]:
            shown = " ".join(a if len(a) < 60 else a[:57] + "..." for a in step)
            f.write(f"$ agent-engine {shown}\n".encode("utf-8"))
            f.flush()
            if step is not args:
                subprocess.run([sys.executable, "-m", "agent_engine", *step], cwd=ROOT, stdout=f, stderr=subprocess.STDOUT,
                               stdin=subprocess.DEVNULL, env=env, creationflags=flags, timeout=300)
                f.write(b"\n")
                f.flush()
    out = log.open("ab")
    proc = subprocess.Popen([*engine, *args], cwd=ROOT, stdout=out, stderr=subprocess.STDOUT,
                            stdin=subprocess.DEVNULL, env=env, creationflags=flags)
    PROCS[pid] = {"id": pid, "label": label, "started": datetime.now().isoformat(timespec="seconds"), "proc": proc, "log": log}
    return {"id": pid, "label": label}


P4_AGENTS = [  # (agent, gate, label, output files, what it does)
    ("task-breakdown", "P4-G1", "Task breakdown", ["backlog/backlog.md", "backlog/backlog.json"], "splits each approved story into FE/BE/DB/QA tasks with estimates"),
    ("infra-pipeline", "P4-G4", "Infra and pipeline", ["infra/PR.md", "infra/manifest.json", "infra/checks.json"], "writes the infrastructure and CI files and the PR text"),
    ("sprint-planning", "P4-G2", "Sprint planning", ["sprint/sprint-plan.md", "sprint/capacity.json", "sprint/sprint-plan.json"], "puts the tasks into sprints against the team's capacity"),
    ("work-allocation", "P4-G3", "Work allocation", ["allocation/assignments.md", "allocation/assignments.json"], "assigns each task to a person or an AI agent by skill"),
]


def p4_root(project: str) -> Path:
    """Where this project's Phase 4 files live. A project that ran Phase 4 on its own (phase4 CLI) keeps them under
    outputs/<project>/; since workflow v5 Phase 4 is part of the job and works in the job's own folder
    (outputs/<project>/jobs/<job>/phase4/), so the newest job folder that has phase4/project.json is used then."""
    base = OUTPUTS / project
    if (base / "phase4" / "project.json").is_file():
        return base
    jobs = base / "jobs"
    cands = []
    if jobs.is_dir():
        cands = sorted((d for d in jobs.iterdir() if (d / "phase4" / "project.json").is_file()), key=lambda d: d.stat().st_mtime)
    return cands[-1] if cands else base


def _p4_env(project: str) -> dict:
    """A project whose stories came from a file (not Jira) must not read or write Jira."""
    try:
        d = json.loads((p4_root(project) / "phase4" / "stories.json").read_text(encoding="utf8"))
        if d.get("source") == "file":
            return {"PHASE4_TRACKER": "local", "PHASE4_IMPORT_STORIES": "false"}
    except (OSError, ValueError):
        pass
    return {}


def p4_live(project):
    """Phase 4 agents running right now: a run folder with no report.json yet whose log was written in the last 5 minutes."""
    out = set()
    rd = p4_root(project) / "runs"
    for d in (rd.iterdir() if rd.is_dir() else []):
        log = p4_root(project) / "logs" / (d.name + ".log")
        if (d / "report.json").is_file() or not log.is_file():
            continue
        if time.time() - log.stat().st_mtime < 300:
            m = re.search(r"agent=(\S+)", log.read_text(encoding="utf8", errors="replace")[:600])
            if m:
                out.add(m.group(1))
    return out


def phase4_view(project: str) -> dict:
    if not NAME_RE.match(project):
        raise ValueError("bad project")
    base = p4_root(project)
    st = {}
    try:
        st = json.loads((base / "phase4" / "orchestrator-state.json").read_text(encoding="utf8"))
    except (OSError, ValueError):
        pass
    final = base / "phase4" / "final-review.md"
    ready = (base / "phase4").is_dir() and (base / "phase4" / "project.json").is_file()
    stories = None
    try:
        sj = json.loads((base / "phase4" / "stories.json").read_text(encoding="utf8"))
        stories = {"count": len(sj.get("stories", [])), "source": sj.get("source")}
    except (OSError, ValueError):
        pass
    agents = []
    live_now = p4_live(project)
    # Since workflow v5 Phase 4 is a step of the job (it works in the job's folder) and is started by the job itself,
    # so "running" is read from the job and its live pipeline log, not from a Phase 4 run folder.
    job_mode = base != OUTPUTS / project
    pipeline_running = False
    if job_mode:
        row = job_row(project, base.name)
        live_log = LOGS / "phase4" / base.name / "pipeline.log"
        try:
            fresh = time.time() - live_log.stat().st_mtime < 600
        except OSError:
            fresh = False
        pipeline_running = bool(row and row.get("status") == "running" and fresh)
    # a stage's files reach the job folder only after the stage succeeded (it works on a copy and is merged), so while
    # the pipeline runs, "every output file exists" also means done; the state file is rewritten only at the end
    done_names = {n for n, g, l, o, w in P4_AGENTS
                  if (st.get(n, {}).get("status") == "success" and (base / o[0]).is_file())
                  or (pipeline_running and all((base / f).is_file() for f in o))}
    after = {"sprint-planning": "task-breakdown", "work-allocation": "sprint-planning"}
    for name, gate, label, outs, what in P4_AGENTS:
        files = [{"path": f, "exists": (base / f).is_file()} for f in outs]
        s = st.get(name, {})
        state = "done" if name in done_names else "not-run"
        p4m = p4_merged(project)
        agents.append({"name": name, "gate": gate, "label": label, "what": what, "files": files, "state": state, "at": s.get("at"),
                       "agent": agent_status_for(project, name), "running": name in live_now or (pipeline_running and name not in done_names and (name not in after or after[name] in done_names)), "stats": p4m.get(name),
                       "inputs": sorted(k for k in (s.get("inputs") or {}) if not re.match(r"^[a-z]+:", k))})
    approved = (base / "publish").is_dir() and any((base / "publish").iterdir())
    return {"project": project, "ready": ready, "stories": stories, "agents": agents, "final_review": final.is_file(),
            "published": approved, "control": CONTROL, "env": sorted(_p4_env(project)),
            "job_mode": job_mode, "job": base.name if job_mode else None, "pipeline_running": pipeline_running}


def agent_status_for(project: str, name: str):
    """Phase 4 agents run outside a workflow job, so read the shared transcript: running = a record in the last 120 s."""
    mine = [p for p in transcript_passes() if base_agent(p.get("agent") or "") == name and p.get("project") in (None, project)]
    if not mine:
        return None
    last = max(p["end"] for p in mine)
    idle = (datetime.now() - datetime.strptime(last, "%Y-%m-%d %H:%M:%S")).total_seconds()
    return {"running": idle < 120, "first_start": min(p["start"] for p in mine), "last_end": last, "passes": len(mine)}


def p4_runs(project):
    """The report.json of every Phase 4 agent run of this project, oldest first."""
    out = []
    for f in (sorted((p4_root(project) / "runs").glob("*/report.json")) if NAME_RE.match(project) else []):
        try:
            d = json.loads(f.read_text(encoding="utf8"))
        except (OSError, ValueError):
            continue
        d["_dir"] = f.parent.name
        out.append(d)
    return out


def p4_stats(rep):
    sb = rep.get("stage_budget") or {}
    toks = rep.get("tokens") or {}
    inp = out = cached = created = 0
    cost, models, by_model = 0.0, [], {}
    for m, t in toks.items():
        det = t.get("input_token_details") or {}
        i, o, cr, cc = t.get("input_tokens", 0), t.get("output_tokens", 0), det.get("cache_read", 0), det.get("cache_creation", 0)
        inp, out, cached, created = inp + i, out + o, cached + cr, created + cc
        models.append(m)
        c = cost_of(m, i, cr, o, cc)
        by_model[m] = {"input": i, "cached": cr, "output": o, "cost": c}
        cost = None if c is None or cost is None else cost + c
    v = rep.get("verdict") or {}
    return {"run": rep.get("_dir"), "status": rep.get("status"), "verified": rep.get("verified"), "loops": rep.get("loops"),
            "calls": sb.get("model_calls", 0), "input": inp, "output": out, "cached": cached, "created": created,
            "seconds": rep.get("elapsed_seconds"), "finished_at": rep.get("finished_at"), "models": models,
            "cost": None if cost is None else round(cost, 3), "summary": v.get("summary"), "gaps": v.get("gaps") or [],
            "open_issues": rep.get("open_issues") or [], "review_findings": rep.get("review_findings") or [],
            "files": rep.get("files") or {}, "passes": rep.get("passes") or [], "request_text": rep.get("request_text"),
            "stopped": sb.get("stopped"), "by_model": by_model, "error": str(rep.get("error") or "")}


@ttl(3)
def p4_merged(project):
    """{agent: stats} for Phase 4. An agent can run several times in one job: failed attempts and re-runs that find nothing
    to change (0 calls). The numbers of a row are the SUM OF ITS SUCCESSFUL RUNS (its real work); the failed attempts are
    kept apart in stats["failed"] (their tokens were spent too, but they say nothing about how the agent performs)."""
    by: dict[str, list] = {}
    for r in p4_runs(project):
        by.setdefault(r.get("agent"), []).append(r)

    def total(sts):
        m = {"calls": 0, "input": 0, "output": 0, "cached": 0, "created": 0}
        for k in m:
            m[k] = sum(x[k] or 0 for x in sts)
        secs = [x["seconds"] for x in sts if isinstance(x["seconds"], (int, float))]
        m["seconds"] = round(sum(secs), 1) if secs else None
        costs = [x["cost"] for x in sts]
        m["cost"] = None if any(c is None for c in costs) else round(sum(costs), 3)
        m["models"] = sorted({mm for x in sts for mm in x["models"]})
        bm: dict[str, dict] = {}
        for x in sts:
            for mm, t in x["by_model"].items():
                b = bm.setdefault(mm, {"input": 0, "cached": 0, "output": 0, "cost": 0.0})
                for k in ("input", "cached", "output"):
                    b[k] += t[k]
                b["cost"] = None if b["cost"] is None or t["cost"] is None else b["cost"] + t["cost"]
        m["by_model"] = bm
        return m

    out = {}
    for ag, reps in by.items():
        sts = [p4_stats(r) for r in reps]
        ok = [x for x in sts if x["status"] == "success"]
        bad = [x for x in sts if x["status"] != "success"]
        base = dict((ok or sts)[-1])
        base.update(total(ok or sts))
        base["attempts"] = len(sts)
        f = None
        if ok and bad:
            ft = total(bad)
            first_err = next((x["error"] for x in bad if x["error"]), "")
            f = {"attempts": len(bad), "tokens": ft["input"] + ft["output"], "cost": ft["cost"], "models": ft["models"], "seconds": ft["seconds"],
                 "reason": first_err.splitlines()[0][:200] if first_err else ""}
        base["failed"] = f
        out[ag] = base
    return out


def flow_of(name: str, mine: list[dict]) -> str:
    """'write -> verify OK -> fix -> verify OK' from the passes of an agent, in the order they ran."""
    seq, w = [], 0
    for p in sorted(mine, key=lambda x: x["start"]):
        if p.get("agent") == name:
            seq.append("write" if w == 0 else "fix")
            w += 1
        else:
            v = p.get("verdict")
            seq.append("verify " + ("\u2713" if v and v.get("satisfied") else "\u2717") if v else "verify")
    return " \u2192 ".join(seq)


def p4_flow(st: dict) -> str:
    seq, w = [], 0
    for x in st.get("passes") or []:
        mark = " \u2713" if x.get("ok", True) and (x.get("satisfied") is not False) else " \u2717"
        if x.get("kind") == "verify":
            seq.append("verify" + mark)
        else:
            seq.append(("write" if w == 0 else "fix") + mark)
            w += 1
    return " \u2192 ".join(seq)


def p4_result(project: str) -> dict | None:
    """What Phase 4 produced, in numbers (read from its files)."""
    base = p4_root(project)
    out: dict = {}

    def j(rel):
        try:
            return json.loads((base / rel).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    b = j("backlog/backlog.json")
    if b:
        items = b.get("items") or []
        kinds: dict = {}
        for x in items:
            kinds[x.get("type") or "?"] = kinds.get(x.get("type") or "?", 0) + 1
        out["backlog_items"] = len(items)
        out["by_type"] = kinds
    sp = j("sprint/sprint-plan.json")
    if sp:
        out["sprints"] = len(sp.get("sprints") or [])
        out["deferred"] = len(sp.get("deferred") or [])
        out["solver"] = (sp.get("solver") or {}).get("status")
    al = j("allocation/assignments.json")
    if al:
        out["assigned"] = len(al.get("assignments") or [])
        out["unassigned"] = len(al.get("unassigned") or [])
    ck = j("infra/checks.json")
    if isinstance(ck, dict):
        cs = ck.get("checks") or ck.get("results") or []
        if isinstance(cs, list) and cs:
            unavailable = sum(1 for c in cs if isinstance(c, dict) and "unavailable" in json.dumps(c).lower())
            out["infra_checks"] = len(cs)
            out["infra_checks_unavailable"] = unavailable
    return out or None


def p4_agent_view(project, agent):
    """Shaped like /api/agent's `passes` so the same Agent run panel can show it. The engine does not write Phase 4 model/tool
    calls to logs/transcript.log, so what exists is the run report and the HTTP-call times in the run's own log."""
    runs = [r for r in p4_runs(project) if r.get("agent") == agent]
    passes = []
    for rep in runs:
        st = p4_stats(rep)
        log = OUTPUTS / project / "logs" / (rep["_dir"] + ".log")
        recs = parse_log(log) if log.is_file() else []
        evs = [{"t": r["t"], "ts": r["ts"], "kind": "model", "text": "call to the model returned OK (the engine does not log its content for Phase 4)", "meta": {}}
               for r in recs if "api.anthropic.com" in r["msg"]]
        evs.insert(0, {"t": recs[0]["t"] if recs else "", "ts": recs[0]["ts"] if recs else 0, "kind": "human", "text": st["request_text"] or "", "meta": {}})
        evs.append({"t": (rep.get("finished_at") or "")[:19].replace("T", " "), "ts": (recs[-1]["ts"] if recs else 0) + 1, "kind": "ai",
                    "text": (rep.get("agent_reply") or "") + "\n\nVerdict: " + json.dumps(rep.get("verdict"), indent=1)[:6000], "meta": {}})
        passes.append({"agent": agent, "start": recs[0]["t"] if recs else "", "end": recs[-1]["t"] if recs else "", "model_calls": st["calls"],
                       "input": st["input"], "output": st["output"], "cached": st["cached"], "seconds": float(st["seconds"] or 0), "tool_calls": 0,
                       "problems": ["stopped: " + str(st["stopped"])] if st["stopped"] else [], "verdict": rep.get("verdict"), "events": evs})
    return {"agent": agent, "passes": passes, "note": "Phase 4 detail is limited to the run report: the engine writes no per-call transcript for Phase 4."}


def _dur(a, b):
    try:
        return round((datetime.strptime(b[:19], "%Y-%m-%d %H:%M:%S") - datetime.strptime(a[:19], "%Y-%m-%d %H:%M:%S")).total_seconds())
    except (TypeError, ValueError):
        return None


def phase_labels(wf_name):
    """{agent: 'Phase 1' | 'Phase 2' | 'Phase 3A' ...} from the workflow's order: the gates split the phases, parallel lanes are named by the gate that approves them."""
    wf = workflow_view(wf_name)
    lin = lineage(wf_name)
    outs = {a["name"]: set(a.get("outputs") or []) for a in lin["agents"]}
    labels, gates_seen = {}, 0
    for it in wf["items"]:
        if it["kind"] == "gate":
            gates_seen += 1
        elif it["kind"] == "agent":
            labels[it["name"]] = "Phase %d" % (gates_seen + 1)
        else:
            for b in it["branches"]:
                files = set().union(*[outs.get(n, set()) for n in b]) if b else set()
                g = next((g for g, fs in lin["gates"].items() if files & set(fs)), None)
                for n in b:
                    labels[n] = "Phase 3" + (g[2:] if g and g.startswith("G3") and len(g) > 2 else "") if g else "Phase %d" % (gates_seen + 1)
    return labels


P4_TO_PHASE = "Phase 4"


@ttl(5)
def report(project, job):
    """One page that explains a finished (or running) job across ALL phases: per-agent performance, tokens, estimated cost, problems, gates."""
    jv = job_view(project, job)
    J = jv.get("job") or {}
    wf_name = jv["workflow"].get("name")
    labels = phase_labels(wf_name) if wf_name else {}
    passes = passes_for(project, job)
    models = pass_models(passes)
    agents = []
    for name, a in jv["agents"].items():
        if name.startswith("phase4:"):  # the workflow's Phase 4 code steps (phase4:prepare ...): not agents, Phase 4's own rows follow below
            continue
        mine = [p for p in passes if base_agent(p.get("agent") or "") == name]
        writers = sorted((p for p in mine if p.get("agent") == name), key=lambda p: p["start"])
        checkers = sorted((p for p in mine if p.get("agent") != name), key=lambda p: p["start"])
        extra = writers[1:] + checkers[1:]
        extra_tok = sum(p["input"] + p["output"] for p in extra)
        extra_cost = sum(c for c in (cost_of(ev["meta"].get("model"), int(ev["meta"].get("input") or 0), int(ev["meta"].get("cached") or 0), int(ev["meta"].get("output") or 0))
                                     for p in extra for ev in p["events"] if ev["kind"] == "model" and str(ev.get("meta", {}).get("input", "")).isdigit()) if c is not None)
        why = ""
        for c in checkers:
            v = c.get("verdict") or {}
            if v.get("satisfied") is False and (v.get("gaps") or v.get("summary")):
                g = v.get("gaps") or [v.get("summary")]
                why = str(g[0])[:260]
                break
        agents.append({"phase": labels.get(name, "Phase ?"), "extra_tokens": extra_tok, "extra_cost": round(extra_cost, 3), "why_loop": why,
                       **{k: a.get(k) for k in ("name", "state", "passes", "validator_passes", "calls", "input", "output", "cached", "tool_calls", "seconds", "cost", "models", "outputs_present", "outputs_declared", "first_start", "last_end")},
                       "wall": (max(_dur(a.get("first_start"), a.get("last_end")) or 0, round(a.get("seconds") or 0)) or None),
                       "flow": flow_of(name, mine),
                       "satisfied": (a.get("verdict") or {}).get("satisfied"), "problems": sum(len(p["problems"]) for p in mine),
                       "fix_loops": max((a.get("passes") or 0) - 1, 0), "cache_pct": round(100 * a["cached"] / a["input"]) if a.get("input") else None})
    fnd = list(findings(project, job))
    p123_wall = None
    starts = [x["first_start"] for x in agents if x["first_start"]]
    ends = [x["last_end"] for x in agents if x["last_end"]]
    if starts and ends:
        p123_wall = _dur(min(starts), max(ends))

    # ---- Phase 4 agents join the same table
    p4 = phase4_view(project) if NAME_RE.match(project) else None
    p4runs = p4_merged(project) if NAME_RE.match(project) else {}  # all runs of an agent added up
    p4_models: dict[str, dict] = {}
    if p4:
        for pa in p4["agents"]:
            st = p4runs.get(pa["name"])
            if not st:
                agents.append({"phase": P4_TO_PHASE, "name": pa["name"], "state": "not-run", "passes": 0, "validator_passes": 0, "calls": 0, "input": 0, "output": 0, "cached": 0,
                               "tool_calls": None, "seconds": None, "cost": None, "models": [], "outputs_present": 0, "outputs_declared": len(pa["files"]), "wall": None,
                               "satisfied": None, "problems": 0, "fix_loops": 0, "cache_pct": None, "extra_tokens": 0, "extra_cost": 0, "why_loop": ""})
                continue
            bad = len(st["open_issues"]) + len(st["gaps"])
            kinds = [x.get("kind") for x in st["passes"]]
            agents.append({"phase": P4_TO_PHASE, "name": pa["name"], "state": "verdict-not-ok" if not st["verified"] else ("has-problems" if bad else "ok"),
                           "passes": kinds.count("write"), "validator_passes": kinds.count("verify"), "calls": st["calls"], "input": st["input"], "output": st["output"],
                           "cached": st["cached"], "tool_calls": None, "seconds": st["seconds"], "cost": st["cost"] if st["calls"] else None, "models": st["models"],
                           "outputs_present": sum(1 for f in pa["files"] if f["exists"]), "outputs_declared": len(pa["files"]), "wall": round(st["seconds"] or 0),
                           "satisfied": st["verified"], "problems": bad, "fix_loops": max((st["loops"] or 1) - 1, 0),
                           "cache_pct": round(100 * st["cached"] / st["input"]) if st["input"] else None, "extra_tokens": 0, "extra_cost": 0, "why_loop": "",
                           "flow": p4_flow(st), "failed": st.get("failed"), "first_start": None, "last_end": None})
            for m, v in st["by_model"].items():
                r = p4_models.setdefault(m, {"calls": 0, "input": 0, "cached": 0, "output": 0, "seconds": 0.0, "cost": 0.0})
                r["calls"] += st["calls"] if len(st["by_model"]) == 1 else 0
                r["input"] += v["input"]
                r["cached"] += v["cached"]
                r["output"] += v["output"]
                r["cost"] = None if v["cost"] is None or r["cost"] is None else r["cost"] + v["cost"]
            for o in st["open_issues"]:
                fnd.append({"severity": "medium", "area": "Phase 4", "agent": pa["name"], "title": "Open issue: " + o[:200], "detail": "recorded by the agent for the approver"})
            for gp in st["gaps"]:
                fnd.append({"severity": "medium", "area": "Phase 4", "agent": pa["name"], "title": "Checker gap: " + str(gp)[:200], "detail": ""})
            mm = re.search(r"(\d+) tasks? unassigned", st["summary"] or "")
            if mm:
                fnd.append({"severity": "low", "area": "Phase 4", "agent": pa["name"], "title": "%s tasks could not be assigned to anyone" % mm.group(1),
                            "detail": "No team member has all the skills a task needs (check phase4/project.json), or nobody has capacity."})

    # ---- one set of totals over every phase
    num = lambda x, k: x.get(k) or 0
    tot = {k: sum(num(x, k) for x in agents) for k in ("calls", "input", "output", "cached", "tool_calls", "seconds")}
    tot["cost"] = None if any(x["cost"] is None and x["calls"] for x in agents) else round(sum(x["cost"] or 0 for x in agents), 2)
    tot["cache_pct"] = round(100 * tot["cached"] / tot["input"]) if tot["input"] else None
    p4_secs = sum(num(x, "seconds") for x in agents if x["phase"] == P4_TO_PHASE)
    tot["wall"] = (p123_wall or 0) + round(p4_secs) if (p123_wall is not None or p4_secs) else None

    # ---- per phase
    order = []
    for x in agents:
        if x["phase"] not in order:
            order.append(x["phase"])
    order.sort(key=lambda ph: (ph == P4_TO_PHASE, ph))
    per_phase = []
    for ph in order:
        rows = [x for x in agents if x["phase"] == ph]
        per_phase.append({"phase": ph, "agents": len(rows), "done": sum(1 for x in rows if x["state"] != "not-run"), "calls": sum(num(x, "calls") for x in rows),
                          "tokens": sum(num(x, "input") + num(x, "output") for x in rows), "seconds": sum(num(x, "seconds") for x in rows),
                          "cost": None if any(x["cost"] is None and x["calls"] for x in rows) else round(sum(x["cost"] or 0 for x in rows), 2),
                          "fix_loops": sum(num(x, "fix_loops") for x in rows), "problems": sum(num(x, "problems") for x in rows)})

    all_tokens = sum(x["tokens"] for x in per_phase) or 1
    for x in per_phase:
        x["share"] = round(100 * x["tokens"] / all_tokens, 1)

    # ---- how long each gate waited for a person: from the end of the agents before it to the decision
    order_names: list[str] = []
    last_end_of = {x["name"]: x.get("last_end") for x in agents}
    waits: dict[str, int] = {}
    for it in jv["workflow"]["items"]:
        if it["kind"] == "agent":
            order_names.append(it["name"])
        elif it["kind"] == "parallel":
            order_names += [n for b in it["branches"] for n in b]
        elif it["kind"] == "gate":
            ends = [last_end_of.get(n) for n in order_names if last_end_of.get(n)]
            g = jv["gates"].get(it["name"]) or {}
            dec = next((h for h in reversed(g.get("history") or []) if h.get("decision") == "approved"), None)
            if ends and dec and dec.get("decided_at"):
                try:
                    d = datetime.fromisoformat(str(dec["decided_at"]).replace("Z", "+00:00"))
                    d = d.astimezone().replace(tzinfo=None) if d.tzinfo else d
                    prev = datetime.strptime(max(ends), "%Y-%m-%d %H:%M:%S")
                    sec = int((d - prev).total_seconds())
                    if sec > 0:
                        waits[it["name"]] = sec
                except ValueError:
                    pass

    failed_p4 = None
    fl = [(x["name"], x["failed"]) for x in agents if x.get("failed")]
    if fl:
        failed_p4 = {"runs": sum(f["attempts"] for _, f in fl), "tokens": sum(f["tokens"] for _, f in fl),
                     "cost": None if any(f["cost"] is None for _, f in fl) else round(sum(f["cost"] for _, f in fl), 2),
                     "models": sorted({m for _, f in fl for m in f["models"]}), "reason": next((f["reason"] for _, f in fl if f["reason"]), ""),
                     "by_agent": [{"agent": n, "runs": f["attempts"], "tokens": f["tokens"], "cost": f["cost"], "models": f["models"]} for n, f in fl]}

    # ---- models: Phase 1-3 from the transcript + Phase 4 from the run reports
    mlist = {m: dict(v) for m, v in models.items()}
    for m, v in p4_models.items():
        r = mlist.setdefault(m, {"calls": 0, "input": 0, "cached": 0, "output": 0, "seconds": 0.0, "cost": 0.0})
        r["calls"] += v["calls"]
        r["input"] += v["input"]
        r["cached"] += v["cached"]
        r["output"] += v["output"]
        r["cost"] = None if v["cost"] is None or r["cost"] is None else r["cost"] + v["cost"]

    gates = [{"name": n, "approved": g["approved"], "stale": g.get("stale"), "history": g.get("history", []), "waited_s": waits.get(n)} for n, g in jv["gates"].items()]
    heads = []
    ran = [x for x in agents if x["calls"]]
    if ran:
        slow = max(ran, key=lambda x: x["seconds"] or 0)
        big = max(ran, key=lambda x: x["input"] or 0)
        heads.append("Slowest agent: %s (%d s)." % (slow["name"], round(slow["seconds"] or 0)))
        heads.append("Most input tokens: %s (%s in %d calls)." % (big["name"], format(big["input"], ","), big["calls"]))
        heavy = [x for x in ran if x["calls"] >= 60]
        if heavy:
            heads.append("Many model calls (possible tool loop): " + ", ".join("%s (%d)" % (x["name"], x["calls"]) for x in heavy) + ".")
    loops = [x for x in agents if x["fix_loops"] > 0]
    if loops:
        heads.append("Agents whose first draft was sent back (fix loop): " + ", ".join(x["name"] for x in loops) + ".")
    if tot["input"] and tot["cache_pct"] is not None:
        heads.append("Prompt cache served %d%% of input tokens." % tot["cache_pct"])
    sev = {}
    for f in fnd:
        sev[f["severity"]] = sev.get(f["severity"], 0) + 1
    return {"project": project, "job": job, "workflow": wf_name, "status": J.get("status"), "error": J.get("error"),
            "created_at": J.get("created_at"), "updated_at": J.get("updated_at"), "is_sample": jv.get("is_sample"),
            "totals": tot, "per_phase": per_phase, "models": [{"model": m, **v} for m, v in sorted(mlist.items())], "agents": agents, "gates": gates,
            "findings": fnd, "severity": sev, "headlines": heads, "phase4": p4, "phase4_published": bool(p4 and p4.get("published")),
            "p4_result": p4_result(project) if NAME_RE.match(project) else None, "failed_p4": failed_p4,
            "prices": {k: {"input": v[0], "output": v[1], "cache_read": v[2]} for k, v in PRICES.items()},
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "notes": ["Cost is an ESTIMATE at list API prices. This engine runs on a Claude subscription, so nothing is billed per token; the number shows what the same tokens would cost on the API and how much quota was used.",
                      "Phase 1-3 numbers come from logs/transcript.log. A cache write is billed like a normal input token there (the log does not split it), so the estimate is a little low.",
                      "Phase 4 numbers come from each agent's run reports (runs/*/report.json): the rows add up the agent's SUCCESSFUL runs (a re-run that finds nothing to change makes 0 calls). Runs that failed are listed apart under the table and are not in the rows or the Total, although their tokens were spent. If a Phase 4 run failed, the engine retries it on a bigger model (task-breakdown: sonnet then opus), which is where an Opus line can come from. Phase 4 does not log tool calls or model time separately, so its time column is the whole step's run time and its tool calls show as -.",
                      "Model time is the sum of model-call times; Elapsed is first record to last record of that agent. An agent that makes one call writes all its records at the end, so its Elapsed shows 0s: trust Model time. Parallel agents overlap, so the totals differ.",
                      "Total elapsed = Phase 1-3 (first to last record, which includes the time the job waited for your approvals) + the run time of the Phase 4 steps."]}


def workflows_view():
    """Every workflow the engine can run, with its steps, plus the Phase 4 pipeline (a separate command that works on an existing project)."""
    out = []
    for cat, names in WORKFLOWS.items():
        for n in sorted(names):
            try:
                wf = workflow_view(n)
            except Exception as e:  # a workflow that fails to load must not hide the others
                out.append({"name": n, "kind": "workflow", "category": cat, "error": str(e), "items": [], "agents": 0, "gates": 0})
                continue
            names_ = [it["name"] for it in wf["items"] if it["kind"] == "agent"] + [x for it in wf["items"] if it["kind"] == "parallel" for b in it["branches"] for x in b]
            gates_ = [it["name"] for it in wf["items"] if it["kind"] == "gate"]
            out.append({"kind": "workflow", "category": cat, "name": n, "version": wf["version"], "description": wf["description"], "items": wf["items"],
                        "agents": len(names_), "gates": len(gates_), "runnable": True,
                        "agent_info": {a: {"description": agent_meta(a).get("description", "")} for a in names_}})
    out.append({"kind": "pipeline", "category": "phase4", "name": "phase4-pipeline", "version": "", "runnable": True,
                "description": "Phase 4 turns the approved Phase 1-3 results into tasks, a sprint plan, work allocation and infrastructure files. It is not part of the workflow above: it works on a project that already passed G3A and G3B.",
                "items": [{"kind": "agent", "name": a[0]} for a in P4_AGENTS], "agents": len(P4_AGENTS), "gates": 4,
                "agent_info": {a[0]: {"description": a[4]} for a in P4_AGENTS}, "gate_of": {a[0]: a[1] for a in P4_AGENTS}})
    return out


def control(action: str, body: dict) -> dict:
    if not CONTROL:
        raise PermissionError("control mode is off: start the server with OBS_CONTROL=1")
    if action == "run":
        wf = _need(body, "workflow", 80)
        if wf not in {n for c in WORKFLOWS.values() for n in c}:
            raise ValueError("unknown workflow")
        project = _need(body, "project", 60)
        if not NAME_RE.match(project):
            raise ValueError("project name: a-z, 0-9 and - only")
        request = _need(body, "request", 60_000)
        pre = []
        paths = [p.strip().strip('"') for p in str(body.get("files", "")).splitlines() if p.strip()]
        for p in paths:
            if not Path(p).is_file():
                raise ValueError(f"file not found on this computer: {p}")
        if paths:
            pre.append(["add-inputs", *paths, "--project-name", project])
        return spawn(f"run {wf} on {project}", ["run-workflow", wf, request, "--project-name", project], pre)
    if action in ("p4run", "p4plan", "p4approve"):
        project = _need(body, "project", 60)
        if not NAME_RE.match(project):
            raise ValueError("bad project")
        env = _p4_env(project)
        if action == "p4plan":
            return spawn(f"phase 4 plan {project}", ["phase4", "orchestrate", "--project-name", project, "--plan"], env_extra=env)
        if action == "p4run":
            return spawn(f"phase 4 run {project}", ["phase4", "orchestrate", "--project-name", project], env_extra=env)
        who = _need(body, "approver", 80)
        return spawn(f"phase 4 final approval {project}", ["phase4", "approve", "--project-name", project, "--approver", who], env_extra=env)
    project, job = _need(body, "project", 60), _need(body, "job", 80)
    if not NAME_RE.match(project) or not ID_RE.match(job):
        raise ValueError("bad project or job id")
    if action == "answer":
        return spawn(f"answer {job}", ["answer", _need(body, "answers", 20_000), "--project-name", project, "--job-id", job])
    if action == "resume":
        return spawn(f"resume {job}", ["resume", "--project-name", project, "--job-id", job])
    if action == "gate":
        gate, decision = _need(body, "gate", 10), _need(body, "decision", 20)
        if gate not in load_gates() and gate not in P0_GATES:
            raise ValueError("unknown gate")
        if decision not in DECISIONS_OK:
            raise ValueError("decision must be approved, changes_requested or rejected")
        approver, submitted = _need(body, "approver", 80), _need(body, "submitted_by", 80)
        comment = _need(body, "comment", 4000, required=decision != "approved")
        args = ["p0gate" if gate in P0_GATES else "gate", gate, "--project-name", project, "--job-id", job, "--decision", decision, "--approver", approver,
                "--submitted-by", submitted, "--comment", comment]
        role = _need(body, "role", 80, required=False)
        if role:
            args += ["--approver-role", role]
        return spawn(f"gate {gate} {decision} ({job})", args)
    raise KeyError(action)


def control_status() -> list[dict]:
    rows = []
    for p in PROCS.values():
        rc = p["proc"].poll()
        rows.append({"id": p["id"], "label": p["label"], "started": p["started"], "running": rc is None, "exit_code": rc})
    return sorted(rows, key=lambda r: r["started"], reverse=True)


def control_log(pid: str) -> dict:
    if not ID_RE.match(pid):
        raise ValueError("bad id")
    p = CONTROL_DIR / f"{pid}.log"
    data = p.read_bytes() if p.is_file() else b""
    return {"text": data[-24_000:].decode("utf-8", errors="replace"), "running": bool(PROCS.get(pid) and PROCS[pid]["proc"].poll() is None)}


# --------------------------------------------------------------------------- http
_lock = threading.Lock()


def overview() -> dict:
    jobs = db_jobs()
    db_error = jobs[0]["_db_error"] if jobs and "_db_error" in jobs[0] else None
    jobs = [] if db_error else jobs
    known = {(j["project"], j["id"]) for j in jobs}
    for pd in sorted(OUTPUTS.glob("*/jobs/*")):
        if pd.is_dir() and (pd.parent.parent.name, pd.name) not in known:
            jobs.append({"id": pd.name, "project": pd.parent.parent.name, "workflow": "?", "status": "files only", "created_at": None,
                         "updated_at": None, "waiting": None, "verdicts": {}, "error": None})
    for j in jobs:
        j["dir_exists"] = job_dir(j["project"], j["id"]).is_dir() if ID_RE.match(j["project"]) and ID_RE.match(j["id"]) else False
        j.pop("verdicts", None)
    return {"jobs": jobs, "db_error": db_error, "workflows": sorted(n for c in WORKFLOWS.values() for n in c),
            "agents": len(available_agents()), "outputs_dir": str(OUTPUTS), "control": CONTROL}


def route(path: str, q: dict, body: dict | None):
    g = lambda k: (q.get(k) or [""])[0]
    if path == "/api/overview":
        return overview()
    if path == "/api/job":
        return job_view(g("project"), g("job"))
    if path == "/api/p4agent":
        return p4_agent_view(g("project"), g("agent"))
    if path == "/api/workflows":
        return workflows_view()
    if path == "/api/report":
        return report(g("project"), g("job"))
    if path == "/api/phase4":
        return phase4_view(g("project"))
    if path == "/api/agent":
        return agent_detail(g("project"), g("job"), g("agent"))
    if path == "/api/findings":
        return findings(g("project"), g("job"))
    if path == "/api/agents":
        return all_agents(g("workflow") or "greenfield-requirements")
    if path == "/api/lineage":
        return lineage(g("workflow") or "greenfield-requirements")
    if path == "/api/transcript":
        return passes_for(g("project"), g("job"))
    if path == "/api/joblog":
        recs = parse_log(OUTPUTS / g("project") / "logs" / f"{g('job')}.log") if ID_RE.match(g("project")) and ID_RE.match(g("job")) else []
        lvl = g("level")
        return [r for r in recs if not lvl or r["level"] in lvl.split(",")][-600:]
    if path == "/api/file":
        base = OUTPUTS / g("project")
        if not ID_RE.match(g("project")):
            raise ValueError("bad project")
        target = inside(base, g("path"))
        if not target.is_file():  # Phase 4 files of a job (workflow v5+) are in the job's own folder
            alt = inside(p4_root(g("project")), g("path"))
            if alt.is_file():
                target = alt
        return read_text(target)
    if path == "/api/jobfile":
        return read_text(inside(job_dir(g("project"), g("job")), g("path")))
    if path == "/api/jobfiles":
        jd = job_dir(g("project"), g("job"))
        return [{"path": str(p.relative_to(jd)).replace("\\", "/"), "size": p.stat().st_size} for p in sorted(jd.rglob("*")) if p.is_file()]
    if path == "/api/testcases":
        return testcases(g("sheet") or None)
    if path == "/api/control/status":
        return control_status() if CONTROL else []
    if path == "/api/control/log":
        return control_log(g("id"))
    if path.startswith("/api/control/") and body is not None:
        return control(path.rsplit("/", 1)[1], body)
    if path == "/api/testresult" and body is not None:
        with _lock:
            return save_result(body)
    raise KeyError(path)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, code: int, payload, ctype="application/json"):
        data = payload if isinstance(payload, bytes) else json.dumps(payload, default=str).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _api(self, body=None):
        u = urlparse(self.path)
        try:
            self._send(200, route(u.path, parse_qs(u.query), body))
        except KeyError:
            self._send(404, {"error": "unknown endpoint"})
        except PermissionError as e:
            self._send(403, {"error": str(e)})
        except (ValueError, FileNotFoundError) as e:
            self._send(400, {"error": str(e)})
        except Exception as e:
            traceback.print_exc()
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def do_GET(self):
        u = urlparse(self.path)
        if u.path.startswith("/api/"):
            return self._api()
        rel = "index.html" if u.path in ("/", "") else u.path.lstrip("/")
        f = (HERE / "static" / rel).resolve()
        if not f.is_relative_to((HERE / "static").resolve()) or not f.is_file():
            return self._send(404, {"error": "not found"})
        ctype = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}.get(f.suffix, "application/octet-stream")
        self._send(200, f.read_bytes(), ctype)

    def do_POST(self):
        path = urlparse(self.path).path
        if path != "/api/testresult" and not path.startswith("/api/control/"):
            return self._send(404, {"error": "read-only: the only POSTs are /api/testresult and (in control mode) /api/control/*"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        except ValueError:
            return self._send(400, {"error": "bad json"})
        self._api(body)


def main() -> None:
    port = int(os.environ.get("OBS_PORT", "8765"))
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"agent-engine observability on http://localhost:{port}  ({'CONTROL MODE: can start runs and record gate decisions' if CONTROL else 'read-only'}; outputs: {OUTPUTS})")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
