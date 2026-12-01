"""Run `python -m agent_engine <args>` on Windows with the child-process fix; used by the control buttons.

On Windows the engine runs workflows on a SelectorEventLoop (psycopg needs it), and that loop cannot start child
processes, so Phase 4's `asyncio.create_subprocess_exec` raises NotImplementedError (the job fails with that error
when the pipeline or the publish step starts). Here the same child is started with subprocess.run in a worker thread.
Only the engine's module attribute is replaced at run time; no engine file is changed.

Windows also stops paths at 260 characters. Phase 4 works on copies under LOGS_DIR/parallel/..., so the child gets a
short logs folder (C:\\ael) for them when it exists. Usage: python observability/winfix.py <engine arguments>
"""
import asyncio
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from agent_engine import config  # noqa: E402
from agent_engine.phase4 import workflow as w  # noqa: E402

SHORT_LOGS = os.environ.get("OBS_SHORT_LOGS", r"C:\ael")


async def _run_logged(job_dir, log_name, cmd, env):
    if SHORT_LOGS and os.path.isdir(SHORT_LOGS):
        env = {**env, "AGENT_ENGINE_LOGS_DIR": SHORT_LOGS}
    live = Path(config.LOGS_DIR) / "phase4" / job_dir.name / log_name
    live.parent.mkdir(parents=True, exist_ok=True)
    header = f"\n===== {' '.join(cmd[2:])} =====\n".encode()

    def go() -> int:
        with live.open("wb") as out:
            out.write(header)
            out.flush()
            return subprocess.run(cmd, stdout=out, stderr=subprocess.STDOUT, env=env, cwd=str(config.ENGINE_ROOT),
                                  stdin=subprocess.DEVNULL).returncode

    code = await asyncio.to_thread(go)
    output = live.read_bytes()
    log = job_dir / w.LOG_DIR / log_name
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open("ab") as f:
        f.write(output)
    return code, output[len(header):].decode("utf-8", errors="replace")


w._run_logged = _run_logged

from agent_engine.cli import main  # noqa: E402


def p0gate(argv: list[str]) -> int:
    """Phase 0 gates (consent, G0, B04) are not in gates.toml, so `agent-engine gate` refuses them. The Studio queues the decision
    with the job and a worker runs it through runs.run_claimed; this does the same in this process (the same code path).
    Usage: p0gate <gate> --project-name P --job-id J --decision D --approver N [--approver-role R] --submitted-by S [--comment C]"""
    import argparse

    from agent_engine.engine import runs
    from agent_engine.store import open_store

    ap = argparse.ArgumentParser()
    ap.add_argument("gate")
    ap.add_argument("--project-name", required=True)
    ap.add_argument("--job-id", required=True)
    ap.add_argument("--decision", required=True, choices=["approved", "changes_requested", "rejected"])
    ap.add_argument("--approver", required=True)
    ap.add_argument("--approver-role", default="")
    ap.add_argument("--submitted-by", required=True)
    ap.add_argument("--comment", default="")
    a = ap.parse_args(argv)

    async def go() -> int:
        async with open_store() as store:
            job = await store.get_job(a.job_id)
            if not job or job["project"] != a.project_name:
                print(f"ERROR: no job {a.job_id} on {a.project_name}")
                return 1
            if job["status"] != "waiting_for_gate" or (job.get("waiting") or {}).get("gate") != a.gate:
                print(f"ERROR: job {a.job_id} is {job['status']}, not waiting on gate {a.gate}")
                return 1
            job["resume"] = {
                "value": {"decision": a.decision, "comment": a.comment},
                "approval": {"approver": {"name": a.approver, "role": a.approver_role}, "submitted_by": {"name": a.submitted_by}},
            }
            return await runs.run_claimed(store, job)

    return runs.run_async(go())


if len(sys.argv) > 1 and sys.argv[1] == "p0gate":
    raise SystemExit(p0gate(sys.argv[2:]))
sys.argv = ["agent_engine", *sys.argv[1:]]
main()
