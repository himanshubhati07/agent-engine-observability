"use strict";
// Agent Engine observability UI. Everything here only reads from /api/*; the one POST saves the tester's own notes.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const api = async (path, params = {}) => {
  const qs = new URLSearchParams(params).toString();
  const r = await fetch("/api/" + path + (qs ? "?" + qs : ""));
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const post = async (path, body) => {
  const r = await fetch("/api/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};

const S = { control: false, procs: [], open: null, jobs: [], sel: null, tab: "walk", agent: null, sub: "input", job: null, findings: [], lineage: null, tc: { sheet: null, filter: "", status: "", open: null } };
let TABS = [["walk", "Walkthrough"], ["findings", "Problems"], ["report", "Report"], ["workflows", "Workflows"], ["tests", "Test cases"], ["pipeline", "Overview"], ["agent", "Agent detail"], ["flow", "Data flow"], ["runlog", "Run log"], ["compare", "Compare"], ["map", "Testing map"]];
let SIMPLE = 5; // the first tabs are the everyday ones; the rest are "advanced"

// ---------- small renderers
function md(src) {
  const lines = String(src ?? "").split("\n");
  let out = "", list = false, tbl = null, code = false;
  const inline = (t) => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  const closeList = () => { if (list) { out += "</ul>"; list = false; } };
  const closeTbl = () => { if (tbl) { out += "<table>" + tbl + "</table>"; tbl = null; } };
  for (const raw of lines) {
    if (raw.startsWith("```")) { closeList(); closeTbl(); out += code ? "</pre>" : "<pre>"; code = !code; continue; }
    if (code) { out += esc(raw) + "\n"; continue; }
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      closeList();
      const cells = raw.trim().slice(1, -1).split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      const tag = tbl === null ? "th" : "td";
      tbl = (tbl ?? "") + "<tr>" + cells.map((c) => `<${tag}>${inline(c)}</${tag}>`).join("") + "</tr>";
      continue;
    }
    closeTbl();
    let m;
    if ((m = raw.match(/^(#{1,4})\s+(.*)/))) { closeList(); out += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; }
    else if ((m = raw.match(/^\s*[-*]\s+(.*)/))) { if (!list) { out += "<ul>"; list = true; } out += `<li>${inline(m[1])}</li>`; }
    else if (!raw.trim()) { closeList(); }
    else { closeList(); out += `<p>${inline(raw)}</p>`; }
  }
  closeList(); closeTbl();
  return `<div class="md">${out}</div>`;
}
const pill = (t, c = "") => `<span class="pill ${c}">${esc(t)}</span>`;
const stateName = { "ok": "ran, output present", "not-run": "not run yet", "partial-output": "outputs missing", "verdict-not-ok": "validator not satisfied", "has-problems": "ran with problems", "running": "running now" };
const fmtBytes = (n) => (n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KB");
const viewer = (id, text, path = "") => `<div class="viewmode"><div class="sub"><button data-vm="${id}:md" class="on">Rendered</button><button data-vm="${id}:raw">Raw</button></div>
  <div id="${id}-md">${/\.json$/.test(path) ? `<pre>${esc(text)}</pre>` : md(text)}</div><div id="${id}-raw" hidden><pre>${esc(text)}</pre></div></div>`;
function wireViewers(root) {
  root.querySelectorAll("[data-vm]").forEach((b) => b.addEventListener("click", () => {
    const [id, mode] = b.dataset.vm.split(":");
    $("#" + id + "-md", root).hidden = mode !== "md"; $("#" + id + "-raw", root).hidden = mode !== "raw";
    b.parentElement.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  }));
}

// ---------- shell
function renderTabs() {
  const ro = $(".ro");
  if (S.control) { ro.textContent = "control mode"; ro.style.color = "var(--warn)"; ro.title = "This server can start runs and record gate decisions (OBS_CONTROL=1). Every action asks you to confirm."; }
  const bad = S.findings.filter((f) => ["critical", "high"].includes(f.severity)).length;
  $("#tabs").innerHTML = TABS.map(([k, t], i) => (i === SIMPLE ? `<span class="muted small" style="align-self:center;padding:0 8px 0 14px;border-left:1px solid var(--line);margin-left:8px">Advanced</span>` : "") +
    `<button data-tab="${k}" class="${S.tab === k ? "on" : ""}" ${i >= SIMPLE ? 'style="font-size:13px"' : ""}>${t}${k === "findings" && bad ? `<span class="count">${bad}</span>` : ""}</button>`).join("");
  $("#tabs").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => go(b.dataset.tab)));
}
function go(tab, agent, sub) {
  S.tab = tab; if (agent) S.agent = agent; if (sub) S.sub = sub;
  history.replaceState(null, "", `#${tab}${S.agent ? "/" + S.agent : ""}`);
  render();
}
function banner() {
  const j = S.job?.job;
  if (!S.sel) return ($("#banner").innerHTML = "");
  let h = "";
  if (!j) h = `<div class="bn">No database row for this job (files only). ${esc(S.jobsDbError || "")}</div>`;
  else {
    const seen = new Set();  // a refused decision queues the same gate again: show each waiting gate once (the newest)
    const waiting = (S.job.pending || []).filter((p) => p.status === "open").reverse().filter((p) => { const k = p.payload && p.payload.gate ? "g:" + p.payload.gate : "x" + Math.random(); if (seen.has(k)) return false; seen.add(k); return true; });
    const cls = j.status === "failed" ? "bad" : j.status.startsWith("waiting") ? "warn" : j.status === "completed" || j.status === "done" ? "ok" : "info";
    h = `<div class="bn">${pill(j.status, cls)} <b>${esc(j.workflow)}</b> v${j.workflow_version} · started ${esc(j.created_at)} · updated ${esc(j.updated_at)}
      ${j.error ? `<div style="color:var(--bad);margin-top:6px">Error: ${esc(j.error)}</div>` : ""}
      ${waiting.map((p) => `<div style="margin-top:6px"><b>Waiting on a person</b>${p.payload && p.payload.gate ? ` · gate <b>${esc(p.payload.gate)}</b>` : ""}${p.payload && p.payload.description ? `<div class="small muted">${esc(String(p.payload.description).slice(0, 260))}</div>` : p.payload && p.payload.gate ? "" : ` (${esc(p.kind)}): ${esc(JSON.stringify(p.payload).slice(0, 300))}…`}</div>`).join("")}</div>`;
  }
  $("#banner").innerHTML = h;
}
async function loadJobs() {
  const o = await api("overview");
  S.jobs = o.jobs; S.jobsDbError = o.db_error; S.control = !!o.control;
  if (S.control && !TABS.some((t) => t[0] === "run")) { TABS.splice(4, 0, ["run", "Run a job"]); SIMPLE = 6; }
  if (S.control) S.procs = await api("control/status");
  const sel = $("#jobsel");
  const real = S.jobs.filter((j) => j.dir_exists).concat(S.jobs.filter((j) => !j.dir_exists));
  sel.innerHTML = real.map((j) => `<option value="${esc(j.project)}|${esc(j.id)}">${esc(j.project)} · ${esc(j.id)} · ${esc(j.status)}${j.dir_exists ? "" : " (no files)"}</option>`).join("") || `<option value="">no jobs yet</option>`;
  if (!S.sel && real.length) S.sel = { project: real[0].project, job: real[0].id };
  if (S.sel) sel.value = S.sel.project + "|" + S.sel.job;
}
async function loadJob() {
  if (!S.sel) { S.job = null; S.findings = []; return; }
  [S.job, S.findings, S.p4] = await Promise.all([api("job", S.sel), api("findings", S.sel), api("phase4", { project: S.sel.project }).catch(() => null)]);
  S.lineage = await api("lineage", { workflow: S.job.workflow.name });
}
async function render() {
  renderTabs(); banner();
  const v = $("#view");
  try {
    if (!S.sel && S.tab !== "tests" && S.tab !== "map") { v.innerHTML = `<p class="muted">No jobs found. Run a workflow first, e.g. <code>uv run agent-engine run-workflow greenfield-requirements "..." --project-name demo</code>.</p>`; return; }
    await ({ run: vRun, walk: vWalk, report: vReport, workflows: vWorkflows, pipeline: vPipeline, agent: vAgent, flow: vFlow, findings: vFindings, runlog: vRunlog, compare: vCompare, tests: vTests, map: vMap }[S.tab])(v);
  } catch (e) { v.innerHTML = `<div class="card" style="color:var(--bad)">Could not load this view: ${esc(e.message)}</div>`; }
}

// ---------- Walkthrough: one plain-language story, step by step
const WSTATE = { ok: ["✔", "Done", "ok"], "not-run": ["○", "Not started", ""], "partial-output": ["✖", "Needs attention", "bad"], "verdict-not-ok": ["✖", "Needs attention", "bad"], "has-problems": ["!", "Done, with warnings", "warn"], "running": ["⟳", "Running now", "warn"] };
function toolCounts(passes) {
  const c = {};
  passes.forEach((p) => p.events.forEach((e) => { if (e.kind === "ai") for (const m of e.text.matchAll(/(\w+)\(\{/g)) c[m[1]] = (c[m[1]] || 0) + 1; }));
  return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(", ");
}
function wireOpen(root) {
  root.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", async () => {
    const box = b.nextElementSibling;
    if (box.dataset.loaded) { box.hidden = !box.hidden; return; }
    const r = await api("jobfile", { ...S.sel, path: b.dataset.open });
    box.innerHTML = viewer("f" + Math.random().toString(36).slice(2, 8), r.text + (r.truncated ? "\n… [truncated]" : ""), b.dataset.open);
    box.dataset.loaded = 1; box.hidden = false; wireViewers(box);
  }));
}
function stepBody(d, name) {
  const st = S.job.agents[name], m = d.meta, mine = d.passes.filter((p) => p.agent === name), checks = d.passes.filter((p) => p.agent !== name);
  const issues = S.findings.filter((f) => f.agent === name && f.severity !== "info");
  const calls = d.passes.reduce((a, p) => a + p.model_calls, 0), secs = d.passes.reduce((a, p) => a + p.seconds, 0);
  const req = (d.request.text || "").replace(/^## Request[^\n]*\n+/, "").trim();
  const v = d.verdict;
  const code = name.startsWith("phase0:") && !st.agent_name;  // a Phase 0 step done by plain code: no model, no checker
  const sec = (n, title, html) => `<div class="card" style="margin-top:10px"><div class="stitle"><span>${n}</span>${title}</div>${html}</div>`;
  return (issues.length ? `<div class="card look"><b>Look here</b>${issues.map((f) => `<div><span class="sev ${f.severity}">${f.severity}</span> ${esc(f.title)}<div class="small muted">${esc(f.detail)}</div></div>`).join("")}</div>` : "") +
    sec(1, "What went in", `<p class="muted small">${code ? "What this step does:" : "The instruction this agent received:"}</p><pre style="max-height:180px">${esc(code ? (st.description || "") : (req.slice(0, 900) || "(no request recorded yet)"))}${req.length > 900 ? "\n…" : ""}</pre>
      <p class="muted small">Files from earlier steps it reads:</p>${d.inputs.filter((f) => !f.gate).length ? d.inputs.filter((f) => !f.gate).map((f) => `<div>${f.exists ? "✔" : "✖"} <code>${esc(f.path)}</code> ${f.exists ? pill(fmtBytes(f.size)) : pill("missing", "bad")}</div>`).join("") : `<div class="muted">None. It starts from the client's own text${m.inputs.length ? " and approvals" : ""}.</div>`}
      ${d.feeders.length ? `<div class="small muted" style="margin-top:4px">Written by: ${[...new Set(d.feeders.map((f) => f.agent))].map(esc).join(", ")}</div>` : ""}`) +
    sec(2, "What the agent did", code ? `<p>${st.state === "ok" ? pill("Done", "ok") : st.state === "running" ? pill("Running", "info") : pill("Not run yet")} Plain code: no model was used, so no tokens.</p>` : mine.length ? `<p>It ran <b>${mine.length}</b> time${mine.length > 1 ? "s" : ""}: ${calls} model calls, ${d.passes.reduce((a, p) => a + p.input + p.output, 0).toLocaleString()} tokens, ${secs.toFixed(0)} seconds.</p>
      <p class="muted small">Tools it used: ${esc(toolCounts(mine) || "none")}.</p>${mine.flatMap((p) => p.problems).map((x) => pill(x, "bad")).join("")}
      <p><button class="primary" data-run="${esc(name)}">Open the full Agent run (${mine.reduce((a, p) => a + p.events.length, 0)} events)</button></p>` : `<p class="muted">It has not run yet.</p>`) +
    sec(3, "What the checker said", code ? `<p class="muted">This step is plain code, so it has no checker.</p>` : !m.verifier ? `<p class="muted">This agent has no checker.</p>` : v ? `<p>${v.satisfied ? pill("Checker is satisfied", "ok") : pill("Checker is NOT satisfied (" + v.status_so_far + ")", "bad")} <span class="muted small">checked ${checks.length} time${checks.length === 1 ? "" : "s"}; ${m.max_fix_loops} fix round${m.max_fix_loops === 1 ? "" : "s"} allowed</span></p>
      <p>${esc(v.summary)}</p>${(v.gaps || []).length ? `<p class="small muted">Problems it sent back to the agent:</p><ul>${v.gaps.map((g) => `<li>${esc(g)}</li>`).join("")}</ul>` : `<p class="muted small">No problems sent back.</p>`}
      ${(v.notes || []).length ? `<details><summary class="small">${v.notes.length} note${v.notes.length > 1 ? "s" : ""} for the human reviewer</summary><ul>${v.notes.map((g) => `<li>${esc(g)}</li>`).join("")}</ul></details>` : ""}` : `<p class="muted">Not checked yet.</p>`) +
    sec(4, "What came out", d.outputs.map((f) => fileCard(f)).join("") || `<p class="muted">This agent writes no files.</p>`) +
    sec(5, "Where it goes next", d.consumers.length ? [...new Set(d.consumers.map((c) => c.agent))].map((a) => `<div>→ <b>${esc(a)}</b> <span class="muted small">reads ${d.consumers.filter((c) => c.agent === a).map((c) => esc(c.file)).join(", ")}</span></div>`).join("") : `<p class="muted">Nothing reads these files yet.</p>`);
}

const fmtN = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n || 0));
const fmtS = (x) => (x == null ? "-" : x >= 60 ? Math.floor(x / 60) + "m " + String(Math.round(x % 60)).padStart(2, "0") + "s" : Math.round(x) + "s");
const fmtC = (c) => (c == null ? "n/a" : c < 0.01 ? "<$0.01" : "$" + c.toFixed(2));
// the small numbers shown on every agent label: time in the model, model calls, tokens, estimated cost
const chips = (a) => (a && a.calls ? `<span class="chips"><span title="time spent waiting for the model (sum of its calls)">⏱ ${fmtS(a.seconds)}</span><span title="calls to the model">🧠 ${a.calls} call${a.calls === 1 ? "" : "s"}</span><span title="input + output tokens (cached input included)">🔤 ${fmtN((a.input || 0) + (a.output || 0))} tok</span><span title="what these tokens would cost at list API price. You are on a subscription, so this is not a bill">≈ ${fmtC(a.cost)}</span></span>` : "");

function p4Section(p, n0, embedded) {
  if (!p) return "";
  const g3ok = S.job.gates.G3A?.approved && S.job.gates.G3B?.approved;
  const done = p.agents.filter((a) => a.state === "done").length;
  const running = p.agents.filter((a) => a.agent?.running).map((a) => a.label);
  let head, hc;
  if (!g3ok) { head = "Not open yet: waiting for G3A and G3B to be approved"; hc = ""; }
  else if (!p.ready) { head = "Phase 4 is open (G3A and G3B approved) but this project is not set up for it yet"; hc = "warn"; }
  else if (p.published) { head = "Phase 4 finished and published"; hc = "ok"; }
  else if (p.pipeline_running) { head = "Running now: Phase 4 was started by the job and is still working. Do not press Run"; hc = "info"; }
  else if (p.agents.some((a) => a.running)) { head = `Running now: ${p.agents.filter((a) => a.running).map((a) => a.label).join(', ')}`; hc = 'info'; }
  else if (running.length) { head = `Running now: ${running.join(", ")}`; hc = "info"; }
  else if (done === p.agents.length) { head = p.final_review ? "YOUR TURN: all 4 agents are done. Read final-review, then give the final approval" : "All 4 agents are done"; hc = "bad"; }
  else { head = `${done} of ${p.agents.length} agents done. Press Run to continue`; hc = "info"; }
  const can = p.control && g3ok && p.ready && !p.pipeline_running && !p.job_mode;
  const hdr = `<h3 style="margin:22px 0 4px">Phase 4: task breakdown, sprint plan, work allocation, infrastructure</h3>
  <div class="card">${pill(head, hc)}
    <p class="small muted" style="margin:6px 0">Starts after G3A and G3B. It is a separate command, not part of the Phase 1-3 workflow above. Each agent has a checkpoint gate (P4-G1 to P4-G4). With <code>PHASE4_APPROVAL_MODE=final</code> in .env the checkpoints are approved by policy (marked "not a human sign-off") and a person gives ONE final approval at the end.</p>
    ${p.stories ? `<p class="small">Stories fed in: <b>${p.stories.count}</b> (source: ${esc(p.stories.source)}${p.env.length ? " · Jira is NOT touched for this project" : ""})</p>` : '<p class="small" style="color:var(--bad)">phase4/stories.json is missing: the approved stories have not been imported.</p>'}
    ${p.pipeline_running ? '<p class="small" style="color:var(--info,#1c64f2)"><b>Phase 4 is running inside the job.</b> The Run button is hidden so a second run cannot start on the same files.</p>' : p.job_mode ? '<p class="small muted">Phase 4 is a step of the job (its files are in the job folder). It is started by the job, not by this screen: if it stopped, continue the job with <code>resume</code>.</p>' : ""}
    ${can ? `<button data-p4="p4plan">Check inputs (no tokens)</button> <button class="primary" data-p4="p4run">Run Phase 4 (uses tokens)</button>
      ${done === p.agents.length ? ` <button data-p4="p4approve">Give final approval…</button>` : ""}` : p.control ? "" : '<p class="small muted">Start the server with OBS_CONTROL=1 to get the Run button.</p>'}
  </div>`;
  const cards = `${p.agents.map((a, i) => {
    const st = a.stats, live = a.running;
    const [ic, cls, lab] = live ? ["⏳", "info", "running"] : a.state === "done" ? [st && (st.gaps.length || st.open_issues.length) ? "!" : "✔", st && (st.gaps.length || st.open_issues.length) ? "warn" : "ok", st && (st.gaps.length || st.open_issues.length) ? "Done, with warnings" : "Done"] : ["○", "", "not run yet"];
    const nxt = { "task-breakdown": "Sprint planning uses the task list, then Work allocation gives each task an owner. The final review reads all of it.", "infra-pipeline": "Goes straight to the final review (checkpoint P4-G4). Nothing else reads it.", "sprint-planning": "Work allocation reads the sprint plan to give each task a person or an AI agent.", "work-allocation": "Goes to the final review. After your final approval the results are published." }[a.name];
    const created = (st && st.files && st.files.created) || [];
    const fileRow = (f, ex) => `<div>${ex ? "✔" : "○"} <code>${esc(f)}</code> ${ex ? `<button data-p4open="${esc(f)}">Read it</button><div hidden></div>` : '<span class="muted small">not written</span>'}</div>`;
    return `<details class="stepc" data-key="p4:${esc(a.name)}"><summary><span class="num">${n0 + i + 1}</span><span class="ico ${cls}">${ic}</span><b>${esc(a.name)}</b> ${pill(lab, cls)}${st && (st.gaps.length || st.open_issues.length) ? pill((st.gaps.length + st.open_issues.length) + " to look at", "bad") : ""}${chips(st)}<button class="runbtn" data-p4run="${esc(a.name)}" title="What this agent did: its run report, the number of model calls, the verdict">Agent run ▸</button>${filesBtns(a.name, a.running || a.state === "done", true)}<span class="muted small"> · checkpoint ${esc(a.gate)}${a.state === "done" && a.at ? " · done " + esc(a.at.slice(0, 16).replace("T", " ")) + " UTC" : ""}</span>
      <div class="small muted" style="margin:2px 0 0 62px">${esc(a.label)}: ${esc(a.what)}</div></summary>
      <div class="sbody">${st ? `
        <div class="card"><b><span class="num">1</span> What went in</b><p class="small muted">Files this agent read (from earlier phases and your project setup):</p>${(a.inputs || []).map((f) => `<div><code>${esc(f)}</code></div>`).join("") || "<div class='muted small'>none recorded</div>"}<p class="small muted">The instruction it received:</p><pre>${esc(st.request_text || "")}</pre></div>
        <div class="card"><b><span class="num">2</span> What the agent did</b><p>It ran <b>${st.loops || 1}</b> time${(st.loops || 1) === 1 ? "" : "s"}: <b>${st.calls}</b> model call${st.calls === 1 ? "" : "s"}, <b>${st.input.toLocaleString()}</b> input tokens (${st.input ? Math.round(100 * st.cached / st.input) : 0}% from cache), <b>${st.output.toLocaleString()}</b> output tokens, <b>${fmtS(st.seconds)}</b>, about ${fmtC(st.cost)} at list price.</p>
          <p class="small muted">Model: ${esc((st.models || []).join(", ") || "none: this step is plain code, no model call")}. ${st.calls === 0 ? "A step with 0 model calls is a deterministic solver, not an AI." : ""}</p>${(st.passes || []).map((x) => `<div class="small">${esc(x.kind)} pass · ${esc(x.agent)} · ${esc(x.model || "")} · ${x.ok ? "ok" : "FAILED"}${x.satisfied === false ? " · checker not satisfied" : ""}</div>`).join("")}
          <p class="small muted">The engine does not write Phase 4's prompts and tool calls to a log, so only this report exists. Press "Agent run ▸" for the run report.</p></div>
        <div class="card"><b><span class="num">3</span> What the checker said</b><p>${st.verified ? pill("Checker is satisfied", "ok") : pill("Not verified", "bad")} <span class="small muted">status ${esc(st.status || "?")}</span></p><p>${esc(st.summary || "")}</p>
          ${st.gaps.length ? `<p class="small"><b>Gaps:</b></p>${st.gaps.map((g) => `<div style="color:var(--bad)">${esc(typeof g === "string" ? g : JSON.stringify(g))}</div>`).join("")}` : ""}
          ${st.open_issues.length ? `<p class="small"><b>Open issues for the approver:</b></p>${st.open_issues.map((g) => `<div style="color:var(--warn)">${esc(g)}</div>`).join("")}` : ""}</div>
        <div class="card"><b><span class="num">4</span> What came out</b>${a.files.map((f) => fileRow(f.path, f.exists)).join("")}${created.filter((f) => !a.files.some((x) => x.path === f)).map((f) => fileRow(f, true)).join("")}</div>
        <div class="card"><b><span class="num">5</span> Where it goes next</b><p>${esc(nxt || "")}</p></div>` : `<div class="card"><p class="muted">This agent has not run in this project yet.</p>${a.files.map((f) => fileRow(f.path, f.exists)).join("")}</div>`}</div></details>`;
  }).join("")}`;
  const fin = `${p.final_review ? `<details class="stepc"><summary><span class="ico ${p.published ? "ok" : "bad"}">${p.published ? "✔" : "✋"}</span><b>Final review and approval</b> <span class="muted small">one human decision for all four</span></summary><div class="sbody"><div class="card"><button data-p4open="phase4/final-review.md">Read final-review.md</button><div hidden></div></div></div></details>` : ""}`;
  return embedded ? cards : hdr + cards + fin;
}
function wireP4(root) {
  root.querySelectorAll("[data-p4open]").forEach((b) => b.addEventListener("click", async () => {
    const box = b.nextElementSibling;
    if (box.dataset.loaded) { box.hidden = !box.hidden; return; }
    const r = await api("file", { project: S.sel.project, path: b.dataset.p4open });
    box.innerHTML = r && typeof r.text === "string" ? viewer("f" + Math.random().toString(36).slice(2, 8), r.text + (r.truncated ? " … [truncated]" : ""), b.dataset.p4open) : `<p class="small" style="color:var(--bad)">This file could not be read${r && r.error ? ": " + esc(r.error) : "."}</p>`;
    box.dataset.loaded = 1; box.hidden = false; wireViewers(box);
  }));
  root.querySelectorAll("[data-p4run]").forEach((b) => b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openRun(b.dataset.p4run, true); }));
  root.querySelectorAll("[data-p4]").forEach((b) => b.addEventListener("click", () => {
    const a = b.dataset.p4, project = S.sel.project;
    if (a === "p4approve") {
      const who = prompt("Final approval for Phase 4: type your name. This publishes the results (project is local, so nothing goes to Jira).");
      if (who) startCtl(a, { project, approver: who }, "Final human approval of Phase 4 by " + who);
    } else startCtl(a, { project }, a === "p4plan" ? "Check the Phase 4 inputs (no model calls)" : "Run the Phase 4 agents for " + project);
  }));
}

// ---------- Workflows: pick one, see its steps, run it
async function vWorkflows(v) {
  const list = await api("workflows");
  if (!list.length) { v.innerHTML = '<p class="muted">No workflows found.</p>'; return; }
  if (!S.wfSel || !list.some((w) => w.name === S.wfSel)) S.wfSel = list[0].name;
  const w = list.find((x) => x.name === S.wfSel), isP4 = w.kind === "pipeline";
  const projects = [...new Set(S.jobs.filter((j) => j.dir_exists).map((j) => j.project))];
  const mine = S.jobs.filter((j) => j.dir_exists && j.workflow === w.name);
  const info = (n) => (w.agent_info?.[n]?.description || "");
  const stepHtml = (it, n) => {
    if (it.kind === "gate") return `<div class="card" style="border-style:dashed;margin:6px 0"><span class="num">${n}</span>✋ <b>Human approval ${esc(it.name)}</b> <span class="muted small">the run pauses here until a person decides</span></div>`;
    if (it.kind === "parallel") return `<div style="margin:6px 0"><div class="small muted" style="margin-left:36px">These lanes run at the same time:</div><div style="display:grid;grid-template-columns:repeat(${it.branches.length},minmax(0,1fr));gap:10px">${it.branches.map((b, k) => `<div class="card" style="margin:4px 0"><b>Lane ${k + 1}</b>${b.map((a) => `<div style="margin-top:6px"><b>${esc(a)}</b><div class="small muted">${esc(info(a))}</div></div>`).join("")}</div>`).join("")}</div></div>`;
    return `<div class="card" style="margin:6px 0"><span class="num">${n}</span><b>${esc(it.name)}</b>${w.gate_of?.[it.name] ? ` <span class="pill">checkpoint ${esc(w.gate_of[it.name])}</span>` : ""}<div class="small muted" style="margin:2px 0 0 36px">${esc(info(it.name))}</div></div>`;
  };
  let n = 0;
  v.innerHTML = `<h2>Workflows</h2><p class="muted">Every workflow the engine can run. Pick one on the left, read what it does, then start it. A running job shows up in the <b>Walkthrough</b> tab.</p>
    <div class="cols" style="grid-template-columns:minmax(260px,320px) 1fr;align-items:start">
      <div>${list.map((x) => `<div class="card click wfpick ${x.name === w.name ? "on" : ""}" data-wf="${esc(x.name)}" style="${x.name === w.name ? "border-color:var(--accent)" : ""}"><b>${esc(x.name)}</b> ${x.version ? `<span class="pill">v${esc(x.version)}</span>` : ""} ${pill(x.kind === "pipeline" ? "pipeline" : "workflow", "info")}<div class="small muted" style="margin-top:4px">${esc((x.description || "").slice(0, 150))}</div><div class="small" style="margin-top:4px">${x.agents} agents · ${x.gates} ${x.kind === "pipeline" ? "checkpoints" : "human approvals"}</div></div>`).join("")}</div>
      <div>
        <div class="card"><h3 style="margin:0 0 4px">${esc(w.name)} ${w.version ? `<span class="pill">v${esc(w.version)}</span>` : ""}</h3><p>${esc(w.description || "")}</p>${w.error ? `<p style="color:var(--bad)">Could not load: ${esc(w.error)}</p>` : ""}
          <b>Steps, in order</b>${w.items.map((it) => stepHtml(it, it.kind === "parallel" ? "" : ++n)).join("")}</div>
        ${isP4 ? `<div class="card f"><h3 style="margin:0">Run Phase 4</h3><p class="small muted">Works on a project that already passed G3A and G3B. It reads the approved stories from Jira, or from phase4/stories.json if the project has one. It stops at its human checkpoint for your approval.</p>
          <label>Project</label><select id="p4proj">${projects.map((p) => `<option>${esc(p)}</option>`).join("")}</select>
          ${S.control ? `<div style="margin-top:10px"><button id="p4chk">Check inputs (no tokens)</button> <button class="primary" id="p4go">Run Phase 4 (uses tokens)</button></div>` : '<p class="small muted">Start the server with OBS_CONTROL=1 to run from here.</p>'}</div>`
          : `<div class="card f"><h3 style="margin:0">Run this workflow</h3>
          <label>Project name (a-z, 0-9, dash)</label><input type="text" id="wproj" placeholder="my-test">
          <label>Client requirement (paste the text)</label><textarea id="wreq" style="min-height:150px"></textarea>
          <label>Client files on this computer (optional: full path, one per line)</label><textarea id="wfiles" placeholder="C:\\Users\\you\\Documents\\brief.pdf"></textarea>
          ${S.control ? '<div style="margin-top:10px"><button class="primary" id="wgo">Start this workflow</button></div>' : '<p class="small muted">Start the server with OBS_CONTROL=1 to run from here.</p>'}</div>`}
        ${!isP4 ? `<div class="card"><b>Jobs of this workflow (${mine.length})</b>${mine.length ? `<table><tr><th>Project</th><th>Job</th><th>Status</th><th></th></tr>${mine.map((j) => `<tr><td>${esc(j.project)}</td><td>${esc(j.id)}</td><td>${pill(j.status, j.status === "done" ? "ok" : j.status === "failed" ? "bad" : "info")}</td><td><button data-open="${esc(j.project)}|${esc(j.id)}">Open</button></td></tr>`).join("")}</table>` : '<p class="muted small">None yet.</p>'}</div>` : ""}
      </div></div>`;
  v.querySelectorAll("[data-wf]").forEach((c) => c.addEventListener("click", () => { S.wfSel = c.dataset.wf; render(); }));
  v.querySelectorAll("button[data-open]").forEach((b) => b.addEventListener("click", () => { const [project, job] = b.dataset.open.split("|"); S.sel = { project, job }; $("#jobsel").value = b.dataset.open; go("walk"); }));
  const go4 = (a, what) => { const project = $("#p4proj")?.value; if (!project) return alert("Pick a project."); startCtl(a, { project }, what + ' for project "' + project + '"?'); };
  $("#p4chk", v)?.addEventListener("click", () => go4("p4plan", "Check the Phase 4 inputs (no model calls)"));
  $("#p4go", v)?.addEventListener("click", () => go4("p4run", "Run the Phase 4 agents"));
  $("#wgo", v)?.addEventListener("click", () => {
    const body = { workflow: w.name, project: $("#wproj").value.trim(), request: $("#wreq").value, files: $("#wfiles").value };
    if (!body.project || !body.request.trim()) return alert("Give a project name and the client requirement.");
    startCtl("run", body, `Start ${w.name} on project "${body.project}"?`);
  });
}

// ---------- Report: one page that explains a whole job, every phase together
async function vReport(v) {
  if (!S.sel) { v.innerHTML = '<p class="muted">No job selected.</p>'; return; }
  v.innerHTML = '<p class="muted">Building the report…</p>';
  const r = await api("report", S.sel);
  const t = r.totals, sev = r.severity || {};
  const stateLab = { ok: ["ok", "OK"], "has-problems": ["warn", "Done, with warnings"], "verdict-not-ok": ["bad", "Checker not satisfied"], "partial-output": ["bad", "Some outputs missing"], running: ["info", "Running"], "not-run": ["", "Not run"] };
  const big = (n, l, sub) => `<div class="card" style="flex:1;min-width:150px;margin:0"><div class="muted small">${l}</div><div style="font-size:22px;font-weight:700">${n}</div>${sub ? `<div class="muted small">${sub}</div>` : ""}</div>`;
  const jobs = S.jobs.filter((j) => j.dir_exists), dash = (x) => (x == null ? "-" : x);
  const p4 = r.agents.some((a) => a.phase === "Phase 4" && a.state !== "not-run");
  v.innerHTML = `<div class="rpt">
    <div class="noprint" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px"><label class="small muted">Report for job</label>
      <select id="rptsel" style="min-width:380px">${jobs.map((j) => `<option value="${esc(j.project)}|${esc(j.id)}" ${j.id === S.sel.job ? "selected" : ""}>${esc(j.project)} · ${esc(j.id)} · ${esc(j.status)}</option>`).join("")}</select>
      <span style="flex:1"></span><button id="rpt-print">Print / Save as PDF</button><button id="rpt-json">Download JSON</button></div>
    <h2 style="margin:6px 0">Test report: ${esc(r.project)}</h2>
    <div class="muted small">Job ${esc(r.job)} · workflow ${esc(r.workflow)} · ${pill(r.status || "no status", r.status === "done" ? "ok" : r.status === "failed" ? "bad" : "info")} · started ${esc((r.created_at || "").replace("T", " ").slice(0, 19))} · last update ${esc((r.updated_at || "").replace("T", " ").slice(0, 19))} · generated ${esc(r.generated_at.replace("T", " "))}</div>
    <div class="muted small">Covers ${esc(r.per_phase.map((x) => x.phase).join(", "))}${p4 ? "" : ". Phase 4 has not run for this project yet"}.${r.phase4_published ? " Phase 4 published." : p4 ? " Phase 4 final approval not given yet." : ""}</div>
    ${r.is_sample ? '<div class="card" style="border-color:var(--warn)"><b>Sample data.</b> This job uses the example requirement shipped with the repo.</div>' : ""}
    ${r.error ? `<div class="card" style="border-color:var(--bad)"><b>The job stopped with an error:</b> ${esc(r.error.slice(0, 400))}</div>` : ""}
    <h3>1. At a glance (all phases)</h3>
    <div style="display:flex;gap:10px;flex-wrap:wrap">${big(fmtS(t.wall), "Total elapsed", "model time " + fmtS(t.seconds))}${big(t.calls, "Model calls", t.tool_calls + " tool calls (Phase 1-3)")}${big(fmtN(t.input + t.output), "Tokens", fmtN(t.input) + " in · " + fmtN(t.output) + " out · " + (t.cache_pct ?? "-") + "% cached")}${big(fmtC(t.cost), "Estimated cost", "list API price, not a bill")}${big(r.findings.length, "Things to look at", ["high", "medium", "low", "info"].filter((k) => sev[k]).map((k) => sev[k] + " " + k).join(" · ") || "none")}</div>
    ${r.headlines.length ? `<ul>${r.headlines.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` : ""}
    <h3>2. By phase</h3>
    <table class="tbl"><thead><tr><th>Phase</th><th>Agents run</th><th>Model calls</th><th>Tokens</th><th>Share</th><th>Time</th><th>Fix loops</th><th>Problems</th><th>Est. cost</th></tr></thead><tbody>
    ${r.per_phase.map((x) => `<tr><td><b>${esc(x.phase)}</b></td><td>${x.done}/${x.agents}</td><td>${x.calls}</td><td>${x.tokens.toLocaleString()}</td><td>${x.share ?? 0}%</td><td>${fmtS(x.seconds)}</td><td>${x.fix_loops || 0}</td><td>${x.problems ? pill(x.problems, "bad") : "0"}</td><td>${x.calls ? fmtC(x.cost) : "-"}</td></tr>`).join("")}</tbody></table>
    <div id="agents-sec"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><h3 style="flex:1;border:0;margin:22px 0 0">3. Every agent</h3><span class="noprint" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center"><span class="small muted">Download only this section:</span><button id="ag-csv" title="Opens in Excel">CSV (Excel)</button><button id="ag-doc" title="Opens in Word">Word (.doc)</button><button id="ag-json">JSON</button><button id="ag-pdf" title="Print dialog: choose Save as PDF">PDF</button></span></div>
    <p class="small" style="margin:4px 0"><b>Bold rows with a yellow background</b> = the checker sent this agent's work back at least once (a fix loop). Open the agent in the Walkthrough to see what the checker complained about.</p>
    <div class="tblwrap" style="overflow-x:auto"><table class="tbl"><thead><tr><th>#</th><th>Phase</th><th>Agent</th><th>Result</th><th>Flow</th><th>Passes (writer/checker)</th><th>Fix loops</th><th>Model calls</th><th>Tool calls</th><th>Input tok</th><th>Output tok</th><th>Cache</th><th>Model time</th><th>Elapsed</th><th>Est. cost</th><th>Outputs</th><th>Problems</th><th>Model</th></tr></thead><tbody>
    ${r.agents.map((a, i) => { const [c, l] = stateLab[a.state] || ["", a.state]; const loop = a.fix_loops > 0; return `<tr${loop ? ' class="loop"' : ""}><td>${i + 1}</td><td>${esc(a.phase)}</td><td><b>${esc(a.name)}</b></td><td>${pill(l, c)}${a.satisfied === false ? pill("checker: no", "bad") : ""}</td><td class="small">${esc(a.flow || "-")}</td><td>${a.passes ?? 0}/${a.validator_passes ?? 0}</td><td>${a.fix_loops}</td><td>${a.calls}</td><td>${dash(a.tool_calls)}</td><td>${(a.input || 0).toLocaleString()}</td><td>${(a.output || 0).toLocaleString()}</td><td>${a.cache_pct == null ? "-" : a.cache_pct + "%"}</td><td>${fmtS(a.seconds)}</td><td>${fmtS(a.wall)}</td><td>${a.calls ? fmtC(a.cost) : "-"}</td><td>${a.outputs_present}/${a.outputs_declared}</td><td>${a.problems ? pill(a.problems, "bad") : "0"}</td><td class="small">${esc((a.models || []).join(", ").replace(/claude-/g, ""))}</td></tr>`; }).join("")}
    <tr style="font-weight:700"><td></td><td></td><td>Total</td><td></td><td></td><td></td><td></td><td>${t.calls}</td><td>${t.tool_calls}</td><td>${t.input.toLocaleString()}</td><td>${t.output.toLocaleString()}</td><td>${t.cache_pct ?? "-"}%</td><td>${fmtS(t.seconds)}</td><td>${fmtS(t.wall)}</td><td>${fmtC(t.cost)}</td><td></td><td></td><td></td></tr></tbody></table></div>
    <p class="small muted">Fix loops = how many extra times the writer ran after the checker sent it back. Model time = time the model took (sum of calls). Elapsed = first to last record of that agent; an agent with one call shows its model time there. Phase 4 shows the whole step's run time in both time columns and "-" for tool calls, because the engine does not log those for Phase 4.</p></div>
    ${r.failed_p4 ? `<div class="card" style="border-color:var(--warn)"><b>Not in the table above: failed Phase 4 attempts.</b> ${r.failed_p4.runs} run${r.failed_p4.runs === 1 ? "" : "s"} failed and ${r.failed_p4.runs === 1 ? "was" : "were"} run again. They used ${fmtN(r.failed_p4.tokens)} tokens (about ${fmtC(r.failed_p4.cost)}) on ${esc((r.failed_p4.models || []).join(", ").replace(/claude-/g, ""))}. Reason: ${esc(r.failed_p4.reason || "see the run log")}. By agent: ${r.failed_p4.by_agent.map((x) => `${esc(x.agent)} ${x.runs}x (${fmtN(x.tokens)} tok)`).join(", ")}.<div class="small muted">These tokens were spent but say nothing about how the agents perform, so the rows and the Total leave them out. When a run fails, the engine tries again with a bigger model (an Opus line here comes from that, not from the project setup).</div></div>` : ""}
    ${r.p4_result ? `<div class="card"><b>What Phase 4 produced:</b> ${r.p4_result.backlog_items != null ? `backlog of ${r.p4_result.backlog_items} items (${Object.entries(r.p4_result.by_type || {}).map(([k, n]) => n + " " + esc(k)).join(", ")})` : ""}${r.p4_result.sprints != null ? ` · ${r.p4_result.sprints} sprints, ${r.p4_result.deferred} deferred, solver ${esc(r.p4_result.solver || "?")}` : ""}${r.p4_result.assigned != null ? ` · ${r.p4_result.assigned} assigned, ${r.p4_result.unassigned} not assigned` : ""}${r.p4_result.infra_checks != null ? ` · infra checks ${r.p4_result.infra_checks} (${r.p4_result.infra_checks_unavailable} could not run)` : ""}.</div>` : ""}
    <h3>4. By model</h3>
    <table class="tbl"><thead><tr><th>Model</th><th>Calls</th><th>Input tok</th><th>Cached</th><th>Output tok</th><th>Model time</th><th>Est. cost</th><th>List price per 1M (in / out / cache read)</th></tr></thead><tbody>
    ${r.models.map((m) => { const pr = Object.entries(r.prices).find(([k]) => m.model.startsWith(k)); return `<tr><td>${esc(m.model)}</td><td>${m.calls}</td><td>${m.input.toLocaleString()}</td><td>${m.cached.toLocaleString()}</td><td>${m.output.toLocaleString()}</td><td>${m.seconds ? fmtS(m.seconds) : "-"}</td><td>${fmtC(m.cost)}</td><td class="small">${pr ? "$" + pr[1].input + " / $" + pr[1].output + " / $" + pr[1].cache_read : "price unknown"}</td></tr>`; }).join("")}</tbody></table>
    <h3>5. Human approvals</h3>
    <table class="tbl"><thead><tr><th>Gate</th><th>Status</th><th>Waited for a person</th><th>Decisions</th></tr></thead><tbody>${r.gates.map((g) => `<tr><td><b>${esc(g.name)}</b></td><td>${g.approved && !(g.stale || []).length ? pill("approved", "ok") : (g.stale || []).length ? pill("stale", "bad") : pill("not approved", "")}</td><td>${g.waited_s ? fmtS(g.waited_s) : "-"}</td><td class="small">${g.history.map((h) => `${esc((h.decided_at || "").replace("T", " ").slice(0, 19))} · ${esc(h.decision)} · ${esc(h.approver?.name || "")}${h.comment ? " · " + esc(h.comment) : ""}`).join("<br>") || "none"}</td></tr>`).join("")}</tbody></table>
    <h3>6. Problems found (${r.findings.length})</h3>
    ${r.findings.length ? `<table class="tbl"><thead><tr><th>Severity</th><th>Area</th><th>Agent</th><th>What</th></tr></thead><tbody>${r.findings.map((f) => `<tr><td>${pill(f.severity, f.severity === "high" ? "bad" : f.severity === "medium" ? "warn" : "")}</td><td>${esc(f.area)}</td><td>${esc(f.agent || "-")}</td><td class="small"><b>${esc(f.title)}</b>${f.detail ? "<br>" + esc(f.detail) : ""}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Nothing flagged.</p>'}
    <h3>7. How to read the numbers</h3><ul class="small">${r.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
  </div>`;
  $("#rptsel", v).addEventListener("change", (e) => { const [project, job] = e.target.value.split("|"); S.sel = { project, job }; $("#jobsel").value = e.target.value; refresh(); });
  if (location.search.includes("printagents")) document.body.classList.add("print-agents"); // lets the PDF layout be checked without the print dialog
  $("#rpt-print", v).addEventListener("click", () => window.print());
  const COLS = [["#", (a, i) => i + 1], ["Phase", (a) => a.phase], ["Agent", (a) => a.name], ["Result", (a) => (stateLab[a.state] || ["", a.state])[1]], ["Flow", (a) => a.flow || ""], ["Writer passes", (a) => a.passes ?? 0], ["Checker passes", (a) => a.validator_passes ?? 0], ["Fix loops", (a) => a.fix_loops], ["Model calls", (a) => a.calls], ["Tool calls", (a) => a.tool_calls ?? ""], ["Input tokens", (a) => a.input || 0], ["Output tokens", (a) => a.output || 0], ["Cached input tokens", (a) => a.cached || 0], ["Cache %", (a) => a.cache_pct ?? ""], ["Model time (s)", (a) => a.seconds ?? ""], ["Elapsed (s)", (a) => a.wall ?? ""], ["Est. cost USD (list price)", (a) => (a.calls ? a.cost : "")], ["Outputs written", (a) => a.outputs_present + "/" + a.outputs_declared], ["Problems", (a) => a.problems], ["Model", (a) => (a.models || []).join(", ")]];
  const rows = r.agents.map((a, i) => COLS.map(([, f]) => f(a, i)));
  const save = (name, mime, text) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: mime })); a.download = name; a.click(); };
  const base = `agents-${r.project}-${r.job}`;
  $("#ag-csv", v).addEventListener("click", () => save(base + ".csv", "text/csv;charset=utf-8", "\ufeff" + [COLS.map((c) => c[0]), ...rows].map((rw) => rw.map((x) => `"${String(x ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n")));
  $("#ag-json", v).addEventListener("click", () => save(base + ".json", "application/json", JSON.stringify({ project: r.project, job: r.job, workflow: r.workflow, generated_at: r.generated_at, totals: r.totals, per_phase: r.per_phase, agents: r.agents, notes: r.notes }, null, 2)));
  $("#ag-doc", v).addEventListener("click", () => save(base + ".doc", "application/msword", `<html><head><meta charset="utf-8"><style>body{font-family:Calibri,Arial;font-size:10pt}table{border-collapse:collapse}td,th{border:1px solid #999;padding:3px 5px;font-size:9pt}th{background:#eee}tr.l td{font-weight:bold;background:#fff4c2}</style></head><body><h2>Agent performance: ${esc(r.project)}</h2><p>Job ${esc(r.job)} · ${esc(r.workflow)} · all phases · generated ${esc(r.generated_at)}</p><p>Bold yellow rows: the checker sent the agent's work back (fix loop). Cost is an estimate at list API price, not a bill.</p><table><tr>${COLS.map((c) => `<th>${esc(c[0])}</th>`).join("")}</tr>${rows.map((rw, i) => `<tr${r.agents[i].fix_loops > 0 ? ' class="l"' : ""}>${rw.map((x) => `<td>${esc(x)}</td>`).join("")}</tr>`).join("")}</table></body></html>`));
  $("#ag-pdf", v).addEventListener("click", () => { document.body.classList.add("print-agents"); window.print(); setTimeout(() => document.body.classList.remove("print-agents"), 500); });
  $("#rpt-json", v).addEventListener("click", () => save(`report-${r.project}-${r.job}.json`, "application/json", JSON.stringify(r, null, 2)));
}

// one plain sentence under a card that is "Done, with warnings" or "Needs attention": what happened, and whether the output is affected
function whyWarn(a, name) {
  if (!["has-problems", "verdict-not-ok", "partial-output"].includes(a.state)) return "";
  const fs = S.findings.filter((f) => f.agent === name && f.severity !== "info");
  const tool = fs.filter((f) => /tool error/i.test(f.title)).length, fix = fs.some((f) => /fix pass/i.test(f.title)), other = fs.filter((f) => !/tool error|fix pass/i.test(f.title));
  const bits = [];
  if (tool) bits.push(`${tool} tool call${tool === 1 ? "" : "s"} failed and the agent tried again`);
  if (fix) bits.push("the checker sent the first draft back once and the agent fixed it");
  other.slice(0, 2).forEach((f) => bits.push(f.title.slice(0, 90)));
  const ok = a.verdict && a.verdict.satisfied;
  const tail = a.state === "has-problems" ? (ok ? " The final output WAS accepted by the checker: these are process problems, not a wrong result." : "") : a.state === "verdict-not-ok" ? " The checker is NOT satisfied with the output." : " Some expected files are missing.";
  return `<div class="small" style="margin:3px 0 0 62px;color:var(--warn)"><b>Why:</b> ${esc(bits.join("; ") || "problems were recorded in the log")}.${esc(tail)}</div>`;
}

async function vWalk(v) {
  const wf = S.job.workflow, J = S.job.job, files = await api("jobfiles", S.sel);
  const p4 = S.p4;
  const have = new Set(files.map((f) => f.path));
  const steps = [];
  wf.items.forEach((it) => {
    if (it.kind === "agent" && it.name.startsWith("phase4:") && p4 && p4.job_mode) {
      // Phase 4 runs inside the job (workflow v5+): show it like Phases 1-3 instead of its four code steps
      if (it.name === "phase4:pipeline") steps.push({ type: "p4agents" });
      else if (it.name === "phase4:gate-P4-FINAL") steps.push({ type: "p4gate" });
    } else if (it.kind === "agent") steps.push({ type: "agent", name: it.name });
    else if (it.kind === "gate") steps.push({ type: "gate", name: it.name });
    else it.branches.forEach((b, i) => {
      const outs = new Set(b.flatMap((n) => (S.lineage.agents.find((x) => x.name === n)?.outputs) || []));
      const gate = Object.entries(S.lineage.gates).find(([, fs]) => fs.some((f) => outs.has(f)))?.[0];
      b.forEach((n) => steps.push({ type: "agent", name: n, side: `runs side by side with the other lane${gate ? " · approved at " + gate : ""}` }));
    });
  });
  const realAgents = Object.entries(S.job.agents).filter(([nm]) => !nm.startsWith("phase4:"));
  const p4in = p4 && p4.job_mode;
  const ran = realAgents.filter(([, a]) => a.state !== "not-run").length + (p4in ? p4.agents.filter((a) => a.state === "done" || a.running).length : 0);
  const total = realAgents.length + (p4in ? p4.agents.length : 0);
  const open = (S.job.pending || []).find((p) => p.status === "open");
  const stopped = J?.status === "failed" ? `Stopped with an error: ${(J.error || "").slice(0, 200)}` : open ? `Waiting for a person: ${JSON.stringify(open.payload).slice(0, 200)}…` : J ? `Status: ${J.status}` : "No database record for this job.";
  let n = 0;
  v.innerHTML = `${S.job.is_sample ? `<div class="card" style="border-color:var(--warn)"><b>This is SAMPLE data.</b> The job uses the example requirement that ships with the repo (a gym app for "FitZone"). It is not your real input. To test your own, see "Test with your own input" at the bottom.</div>` : ""}
    ${nowCard(J, ran, total)}
    ${actionCards(J)}
    <p class="muted small" style="margin-top:12px">Read this top to bottom: it is the order the work happens in. Click a step to open it. Inside each step: <b>1</b> what went in → <b>2</b> what the agent did → <b>3</b> what the checker said → <b>4</b> what came out → <b>5</b> where it goes next.</p>
    ${steps.map((s) => {
      n++;
      if (s.type === "p4agents") { const c = p4Section(p4, n - 1, true); n += p4.agents.length - 1; return c; }
      if (s.type === "p4gate") {
        const P4F = ["phase4/final-review.md", "backlog/backlog.md", "sprint/sprint-plan.md", "allocation/assignments.md", "infra/PR.md"];
        const isNow = !p4.published && J?.status === "waiting_for_gate" && JSON.stringify(J.waiting || "").includes("P4-FINAL");
        const [gi, gl, gc, gt] = p4.published ? ["✔", "approved", "ok", ""] : isNow ? ["✋", "YOUR TURN: waiting for your decision", "bad", " · the four Phase 4 agents are finished; the run is paused here"] : ["○", "not reached yet", "", " · opens after the four Phase 4 agents finish; nothing to do now"];
        return `<details class="stepc gate-step" data-key="gate:P4-FINAL"><summary><span class="num">${n}</span><span class="ico ${gc}">${gi}</span><b>Human approval P4-FINAL</b> ${pill(gl, gc)}<span class="muted small">${gt}</span></summary>
          <div class="sbody"><div class="card"><p>One approval of the whole Phase 4 result (backlog, sprint plan, work allocation, infrastructure). The four checkpoints P4-G1 to P4-G4 before it were approved by policy, not by a person.</p><p class="small muted">The person approves these files together:</p>${P4F.map((f) => { const ex = (f === "phase4/final-review.md" ? p4.final_review : (p4.agents.flatMap((a) => a.files).find((x) => x.path === f) || {}).exists); return `<div>${ex ? "✔" : "○"} <code>${esc(f)}</code> ${ex ? `<button data-p4open="${esc(f)}">Read it</button><div hidden></div>` : '<span class="muted small">not written yet</span>'}</div>`; }).join("")}</div>${isNow ? gateForm({ name: "P4-FINAL" }) : ""}</div></details>`;
      }
      if (s.type === "gate") {
        const g = S.job.gates[s.name], ok = g.approved && !(g.stale || []).length;
        const pendGate = (S.job.pending || []).find((p) => p.status === "open" && p.kind === "gate")?.payload?.gate;
        const isNow = !ok && (pendGate === s.name || (J?.status === "waiting_for_gate" && JSON.stringify(J.waiting || "").includes(`"${s.name}"`)));
        const gstate = ok ? "approved" : g.stale?.length ? "stale" : isNow ? "now" : "future";
        const [gi, gl, gc, gt] = { approved: ["✔", "approved", "ok", ""], stale: ["✖", "stale: a file changed after approval", "bad", ""], now: ["✋", "YOUR TURN: waiting for your decision", "bad", " · the agents above are finished; the run is paused here"], future: ["○", "not reached yet", "", " · opens after the agents above finish; nothing to do now"] }[gstate];
        return `<details class="stepc gate-step" data-key="gate:${esc(s.name)}"><summary><span class="num">${n}</span><span class="ico ${gc}">${gi}</span><b>Human approval ${esc(s.name)}</b> ${pill(gl, gc)}<span class="muted small">${gt}</span></summary>
          <div class="sbody"><div class="card"><p>${esc(g.description)}</p><p class="small muted">The person approves these files together:</p>${g.waiting_for?.length ? `<p class="small" style="color:var(--bad)"><b>Still needed:</b> ${esc(g.waiting_for.join(" and "))} (two different people, neither the submitter)</p>` : ""}${g.files.map((f) => `<div>${(g.scope === "project" ? (g.present || []).includes(f) : have.has(f)) ? "✔" : "○"} <code>${esc(f)}</code> ${(g.scope === "project" ? (g.present || []).includes(f) : have.has(f)) ? `<button data-${g.scope === "project" ? "p4open" : "open"}="${esc(f)}">Read it</button><div hidden></div>` : '<span class="muted small">not written yet</span>'}</div>`).join("")}
          ${(g.stale || []).map((x) => `<div style="color:var(--bad)">${esc(x)}</div>`).join("")}${g.history.map((h) => `<div class="small">${esc(h.decided_at)} · ${esc(h.decision)} · ${esc(h.approver?.name || "")} ${h.comment ? "· " + esc(h.comment) : ""}</div>`).join("") || '<div class="small muted">No decision recorded yet.</div>'}</div>${isNow ? gateForm(g) : ""}</div></details>`;
      }
      const a = S.job.agents[s.name], [ic, label, cls] = WSTATE[a.state] || ["?", a.state, ""];
      const meta = (S.lineage.agents.find((x) => x.name === s.name) || {}), nf = S.findings.filter((f) => f.agent === s.name && f.severity !== "info").length;
      return `<details class="stepc" data-agent="${esc(s.name)}" data-key="${esc(s.name)}"><summary><span class="num">${n}</span><span class="ico ${cls}">${ic}</span><b>${esc(s.name)}</b> ${pill(label, cls)}${a.state === "running" ? `<span class="muted small"> running for <span class="elapsed" data-since="${esc(a.first_start || "")}"></span> · last record <span class="elapsed" data-since="${esc(a.last_end || "")}"></span> ago</span>` : ""}<button class="runbtn" data-run="${esc(s.name)}" title="See everything this agent did: prompt, model calls, tool calls, tool results">Agent run ▸</button>${filesBtns(s.name, a.state !== "not-run")}${nf ? pill(nf + " to look at", "bad") : ""}${chips(a)}${(meta.tools || []).includes("ask_user") ? pill("may ask the client", "info") : ""}${s.side ? `<span class="muted small"> · ${s.side}</span>` : ""}<div class="small muted" style="margin:2px 0 0 62px">${esc(a.description || meta.description || "")}</div>${whyWarn(a, s.name)}</summary><div class="sbody"><p class="muted">Loading…</p></div></details>`;
    }).join("")}
    ${(p4 && p4.job_mode) || !String(wf.name || "").startsWith("greenfield") ? "" : p4Section(p4, n)}
    <details class="card" style="margin-top:18px"><summary><b>Test with your own input</b> <span class="muted small">(this screen only watches; you start runs in a terminal)</span></summary>
    <p class="small muted">Run these in a terminal in the project folder, then press Reload here and pick the new job in the Job menu at the top.</p>
    <pre>uv run agent-engine run-workflow greenfield-requirements "Client requirement: &lt;paste the client's text&gt;" --project-name my-test
# client sent files (PDF, Word, Excel, screenshots)? add them first:
uv run agent-engine add-inputs "C:\\path\\brief.pdf" --project-name my-test
# an agent asked questions? answer them:
uv run agent-engine answer "Q-001: ..." --project-name my-test --job-id &lt;job id&gt;
# a person approves a gate (G1, G2, G3A, G3B):
uv run agent-engine gate G1 --project-name my-test --decision approved --approver "Your name" --submitted-by "Your name"</pre>
    <p class="small muted">Tick "live (5s)" at the top to watch the steps fill in while a run is going.</p></details>`;
  wireOpen(v); wireActions(v); wireRunButtons(v); wireP4(v);
  v.querySelectorAll("[data-jump]").forEach((b) => b.addEventListener("click", () => {
    const d = v.querySelector(`details[data-key="${b.dataset.jump}"]`); if (!d) return;
    d.setAttribute("open", ""); d.scrollIntoView({ behavior: "smooth", block: "start" });
  }));
  const firstRender = S.open === null; if (firstRender) S.open = new Set();
  v.querySelectorAll("details.stepc[data-key]").forEach((dt) => dt.addEventListener("toggle", async () => {
    const k = dt.dataset.key; if (dt.open) S.open.add(k); else S.open.delete(k);
    if (!dt.open || !dt.dataset.agent || dt.dataset.loaded) return;
    dt.dataset.loaded = 1;
    const box = $(".sbody", dt), key = S.sel.job + "|" + dt.dataset.agent;
    S.bodies = S.bodies || {};
    if (S.bodies[key]) { box.innerHTML = S.bodies[key]; wireOpen(box); wireViewers(box); wireRunButtons(box); }
    try {
      const html = stepBody(await api("agent", { ...S.sel, agent: dt.dataset.agent }), dt.dataset.agent);
      if (html !== S.bodies[key]) { S.bodies[key] = html; box.innerHTML = html; wireOpen(box); wireViewers(box); wireRunButtons(box); }
    } catch (e) { if (!S.bodies[key]) box.innerHTML = `<div style="color:var(--bad)">${esc(e.message)}</div>`; dt.dataset.loaded = ""; }
  }));
  const all = [...v.querySelectorAll("details.stepc[data-agent]")];
  if (firstRender) {
    const needs = all.find((d) => S.job.agents[d.dataset.agent].state === "running") || all.find((d) => !["ok", "not-run", "has-problems"].includes(S.job.agents[d.dataset.agent].state));
    (needs || (ran ? all.filter((d) => S.job.agents[d.dataset.agent].state !== "not-run").pop() : all[0]))?.setAttribute("open", "");
  } else v.querySelectorAll("details.stepc[data-key]").forEach((d) => S.open.has(d.dataset.key) && d.setAttribute("open", ""));
}

function toast(msg) {
  const t = document.createElement("div"); t.className = "toast"; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => t.remove(), 6000);
}
// One card that answers "where are we, and what do I have to do right now?"
function nowCard(J, ran, total) {
  const ques = (S.job.pending || []).find((p) => p.status === "open" && p.kind === "question"); // a real question, not a gate
  const agents = Object.entries(S.job.agents);
  const runningAgent = agents.find(([, a]) => a.state === "running")?.[0];
  const lastDone = [...agents].reverse().find(([, a]) => a.state !== "not-run")?.[0];
  const gate = (S.job.pending || []).find((p) => p.status === "open" && p.kind === "gate")?.payload;
  const st = J?.status || "";
  let tag, cls, head, todo, btn = "";
  if (!J) { tag = "NO DATABASE RECORD"; cls = "info"; head = "Only files exist for this job."; todo = "Nothing to do here."; }
  else if (st === "waiting_for_user" || (ques && st !== "waiting_for_gate")) {
    tag = "YOUR TURN: ANSWER QUESTIONS"; cls = "turn";
    head = `The agent <b>${esc(lastDone || "?")}</b> asked the client ${(ques?.payload?.questions || []).length || "some"} question(s) and the run is paused.`;
    todo = S.control ? "Read the questions in the yellow box just below, type the answers, and press Send. The run then continues by itself." : "Answer with the terminal command shown in the Test with your own input box at the bottom.";
  } else if (st === "waiting_for_gate" || gate) {
    const g = gate?.gate || "";
    tag = `YOUR TURN: APPROVE GATE ${g}`; cls = "turn";
    head = `The agents finished this phase and the run is paused for a human sign-off on <b>${esc(g)}</b>.`;
    todo = "Open the gate step, read the files, then Approve, Request changes or Reject. Nothing continues until you decide.";
    btn = `<button class="primary" data-jump="gate:${esc(g)}">Take me to gate ${esc(g)}</button>`;
  } else if (st === "failed") {
    tag = "STOPPED BY AN ERROR"; cls = "stop"; head = `The run was interrupted${lastDone ? " after <b>" + esc(lastDone) + "</b>" : ""}: ${esc((J.error || "").slice(0, 180))}`;
    todo = S.control ? "Find and fix the cause (see Problems), then press Resume below." : "Fix the cause, then run the resume command.";
  } else if (st === "running") {
    tag = "WORKING: NOTHING FOR YOU TO DO"; cls = "work";
    const runs = agents.filter(([, a]) => a.state === "running");
    const since = (a) => `<span class="elapsed" data-since="${esc(a.first_start || "")}"></span>`;
    head = runs.length > 1 ? `<b>${runs.length} agents are running at the same time</b> (parallel lanes):<ul style="margin:6px 0 2px">${runs.map(([n, a]) => `<li><b>${esc(n)}</b> <span class="muted">running for ${since(a)}</span></li>`).join("")}</ul>`
      : runs.length === 1 ? `Agent <b>${esc(runs[0][0])}</b> is running now (for ${since(runs[0][1])}).`
      : lastDone ? `The latest agent to start is <b>${esc(lastDone)}</b>.` : "The agents are working.";
    todo = "Just wait. A step can take several minutes (one long model call). This page updates by itself.";
  } else { tag = "FINISHED"; cls = "done"; head = `Job status: ${esc(st)}.`; todo = "All steps of this workflow are done."; }
  return `<div class="now ${cls}"><div class="tag">${tag}</div><div class="big">${head}</div><div>${todo}</div>${btn ? `<div style="margin-top:8px">${btn}</div>` : ""}
    <div class="small muted" style="margin-top:8px">Progress: ${ran} of ${total} agents have started or finished.</div><div class="bar" style="margin-top:4px"><i style="width:${Math.round((100 * ran) / total)}%"></i></div></div>
    <details class="card" style="margin-top:8px"><summary class="small"><b>When does a person have to act in this workflow?</b></summary><ul class="small">
    <li><b>Question</b>: an agent may stop once to ask the client something (Phase 1 intake does). The run waits until you answer.</li>
    <li><b>Gate</b>: after each phase a person signs off: ${Object.keys(S.job.gates).map(esc).join(", ")}. Nothing continues until then.</li>
    <li><b>Interrupted</b>: an error stops the run. Fix the cause, then Resume.</li>
    <li>Everything else runs by itself. Approving or answering never moves you to another page.</li></ul></details>`;
}

// ---------- Control mode (only when the server was started with OBS_CONTROL=1)
const ctl = (action, body) => post("control/" + action, body);
function watchLog(id, el) {
  clearTimeout(S.logTimer); S.lastRun = id;
  const tick = async () => {
    try {
      const r = await api("control/log", { id });
      el.textContent = r.text || "(no output yet)"; el.scrollTop = el.scrollHeight;
      if (r.running) S.logTimer = setTimeout(tick, 2500); else { el.textContent += "\n[finished]"; refresh(); }
    } catch (e) { el.textContent = e.message; }
  };
  tick();
}
async function startCtl(action, body, what) {
  if (!confirm(`${what}\n\nThis runs the real engine and uses model tokens. Continue?`)) return;
  try {
    const r = await ctl(action, body); S.lastRun = r.id; S.procs = await api("control/status");
    toast("Started: " + r.label + ". You stay on this page; it updates by itself.");
    const a = $("#auto"); if (!a.checked) { a.checked = true; a.dispatchEvent(new Event("change")); }
    S.sig = null; refresh();
  } catch (e) { alert("Could not start: " + e.message); }
}
async function vRun(v) {
  const o = await api("overview"); S.procs = await api("control/status");
  v.innerHTML = `<h2>Run a job</h2><p class="muted">Starts the engine exactly as the terminal command would. Watch it in the <b>Walkthrough</b> tab (tick "live"). Agents may stop to ask the client questions, and a person must approve each gate: you do that in the Walkthrough, by hand.</p>
    <div class="card f"><label>Workflow</label><select id="rwf">${o.workflows.map((w) => `<option>${esc(w)}</option>`).join("")}</select>
    <label>Project name (a-z, 0-9, dash)</label><input type="text" id="rproj" placeholder="my-test">
    <label>Client requirement (paste the text)</label><textarea id="rreq" style="min-height:170px"></textarea>
    <label>Client files on this computer (optional: full path, one per line; PDF, Word, Excel, images, email)</label><textarea id="rfiles" placeholder="C:\\Users\\you\\Documents\\brief.pdf"></textarea>
    <div style="margin-top:10px"><button class="primary" id="rgo">Start run</button></div></div>
    <h2>Commands started from this screen</h2>
    <div class="card"><table><tr><th>Started</th><th>What</th><th>State</th></tr>${S.procs.map((p) => `<tr class="click" data-p="${esc(p.id)}"><td>${esc(p.started)}</td><td>${esc(p.label)}</td><td>${p.running ? pill("running", "warn") : p.exit_code === 0 ? pill("finished", "ok") : pill("exit " + p.exit_code, "bad")}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">None yet.</td></tr>`}</table></div>
    <h3>Output</h3><pre id="clog" style="max-height:420px">Pick a command above, or start one.</pre>`;
  $("#rgo").addEventListener("click", () => {
    const body = { workflow: $("#rwf").value, project: $("#rproj").value.trim(), request: $("#rreq").value, files: $("#rfiles").value };
    if (!body.project || !body.request.trim()) return alert("Give a project name and the client requirement.");
    startCtl("run", body, `Start ${body.workflow} on project "${body.project}"?`);
  });
  v.querySelectorAll("tr[data-p]").forEach((r) => r.addEventListener("click", () => watchLog(r.dataset.p, $("#clog"))));
  if (S.lastRun) watchLog(S.lastRun, $("#clog"));
}
function actionCards(J) {
  if (!S.control || !J) return "";
  const open = (S.job.pending || []).find((p) => p.status === "open" && p.kind === "question");
  const running = S.procs.filter((p) => p.running);
  let h = "";
  if (running.length) h += `<div class="card" style="margin-top:10px;border-color:var(--warn)">A command is running: <b>${esc(running[0].label)}</b> (started ${esc(running[0].started)}). <button data-act="watch">Watch its output</button></div>`;
  const lastP = S.procs[0];
  if (lastP && !lastP.running && lastP.exit_code !== null && lastP.exit_code !== 0) h += `<div class="card" style="margin-top:10px;border-color:var(--bad)"><b>The last command you started failed</b> (exit code ${lastP.exit_code}): ${esc(lastP.label)}. <button data-act="watch">Open its output</button></div>`;
  if (open) h += `<div class="card f" style="margin-top:10px;border-color:var(--warn)"><b>The agent is waiting for the client's answers</b><ul>${(open.payload.questions || []).map((q) => `<li>${esc(q)}</li>`).join("")}</ul>
    <label>Your answers (type them as the client would; mention the Q numbers)</label><textarea id="qans" style="min-height:120px"></textarea><div style="margin-top:8px"><button class="primary" data-act="answer">Send answers and continue</button></div></div>`;
  if (J.status === "failed" && !running.length) h += `<div class="card" style="margin-top:10px">This job stopped with an error. After the cause is fixed, <button data-act="resume">Resume from where it stopped</button></div>`;
  return h;
}
function wireActions(root) {
  if (!S.job.job) return;
  root.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
    const base = { project: S.sel.project, job: S.sel.job };
    if (b.dataset.act === "watch") return go("run");
    if (b.dataset.act === "resume") return startCtl("resume", base, `Resume job ${S.sel.job}?`);
    const a = $("#qans").value.trim(); if (!a) return alert("Type the answers first.");
    startCtl("answer", { ...base, answers: a }, "Send these answers to the agent and continue the run?");
  }));
  root.querySelectorAll(".gform").forEach((f) => f.querySelectorAll("[data-dec]").forEach((b) => b.addEventListener("click", () => {
    const g = f.dataset.gate, dec = b.dataset.dec, val = (c) => $(c, f).value.trim();
    if (!$(".g-ok", f).checked) return alert("Tick 'I have reviewed these files' first.");
    if (!val(".g-app") || !val(".g-sub")) return alert("Type your name and who submitted the work.");
    if (dec !== "approved" && !val(".g-com")) return alert("A comment is required for this decision.");
    localStorage.setItem("tester", val(".g-app"));
    startCtl("gate", { project: S.sel.project, job: S.sel.job, gate: g, decision: dec, approver: val(".g-app"), role: val(".g-role"), submitted_by: val(".g-sub"), comment: val(".g-com") },
      `Record "${dec}" for gate ${g} as ${val(".g-app")}? This is a human sign-off and is stored in the job's audit history.`);
  })));
}
function gateForm(g) {
  if (!S.control) return "";
  const me = esc(localStorage.getItem("tester") || "");
  return `<div class="card f gform" data-gate="${esc(g.name)}" style="margin-top:10px"><b>Record the human decision for ${esc(g.name)}</b>
    <p class="small muted">Read the files above first. Nothing is approved until you click. Your name is stored in the audit history.</p>
    ${g.name === "consent" ? '<p class="small" style="color:var(--bad)">Security check: read <b>security/summary.md</b> first. Approving records <b>your own name</b> as the person who agrees that the masked text (secrets and personal data removed) may be sent to the model provider. Nothing has been sent yet. If the scan was pattern-only, the comment must say why that is acceptable. The name in "Work submitted by" becomes the submitter: they can not approve G0 or B04. Reject stops the job.</p>' : ""}
    ${g.name === "G0" ? '<p class="small muted">To run a step again, request changes and start the comment with <b>[discovery]</b>, <b>[intake]</b> or <b>[knowledge]</b>.</p>' : ""}
    ${g.name === "B04" ? '<p class="small muted">If an item says "The PM decides", B04 can not be approved yet: request changes with one line per item, like <b>ORD-8 = 5: planned upgrade</b> (phases 1, 2, 3B, 4, 5, 6, 9), then approve.</p>' : ""}
    ${["G0", "B04"].includes(g.name) ? '<p class="small" style="color:var(--bad)">Phase 0 gate: type your role as <b>Product Manager</b> or <b>Tech Lead</b>. Gate G0 needs both, from two different people, neither the one who submitted the work.</p>' : ""}
    <label>Your name (the approver)</label><input type="text" class="g-app" value="${me}"><label>Your role (optional)</label><input type="text" class="g-role" placeholder="e.g. QA Lead">
    <label>Work submitted by</label><input type="text" class="g-sub" placeholder="who produced or submitted this work"><label>Comment (required unless you approve)</label><textarea class="g-com"></textarea>
    <label style="color:var(--ink)"><input type="checkbox" class="g-ok"> I have reviewed these files</label>
    <div style="margin-top:8px;display:flex;gap:8px"><button class="primary" data-dec="approved">Approve</button><button data-dec="changes_requested">Request changes</button><button data-dec="rejected">Reject</button></div></div>`;
}

// ---------- "Agent run": everything one agent did, in order (prompt, model calls, tool calls, tool results)
const EVK = { system: ["⚙", "System prompt", "the agent's standing instructions"], human: ["👤", "Prompt to the agent", "what it was asked"], model: ["🧠", "Model call", "one call to the model"], ai: ["🤖", "AI output / tool calls", "what the model answered or asked a tool to do"], tool: ["🔧", "Tool result", "what the tool sent back"] };
function evLine(e) {
  if (e.kind === "model") { const m = e.meta || {}; return m.stop ? `${m.model || ""} · ${m.seconds}s · ${Number(m.input || 0).toLocaleString()} in / ${Number(m.output || 0).toLocaleString()} out · stop=${m.stop}` : e.text.slice(0, 200); }
  if (e.kind === "ai" && e.text.startsWith("tool_calls=")) return "calls: " + [...e.text.matchAll(/(\w+)\(\{([^}]*)\}?/g)].map((m) => m[1] + "(" + m[2].replace(/'file_path': |'/g, "").slice(0, 70) + ")").join(" · ");
  return e.text.split("\n").find((x) => x.trim())?.slice(0, 200) || "(empty)";
}
async function openRun(agent, p4) {
  let m = $("#runmodal"); if (m) { clearInterval(m._t); m.remove(); }
  m = document.createElement("div"); m.id = "runmodal";
  m.innerHTML = `<div class="rm-back"></div><div class="rm-box"><div class="rm-head"><b>Agent run: ${esc(agent)}</b>${p4 ? ' <span class="pill info">Phase 4: run report only</span>' : ""}<span class="muted small" id="rm-sum"></span><span style="flex:1"></span>
    <label class="small"><input type="checkbox" id="rm-live" checked> live (3s)</label><button id="rm-ref">Refresh</button><button id="rm-x">Close ✕</button></div>
    <div class="rm-wait" id="rm-wait"></div>
    <div class="rm-tools"><span class="small muted">Show:</span>${Object.entries(EVK).map(([k, v]) => `<label class="small"><input type="checkbox" data-k="${k}" checked> ${v[0]} ${v[1]}</label>`).join("")}
    <input type="text" id="rm-q" placeholder="search in this run" style="min-width:200px"><button id="rm-open">Expand all</button><button id="rm-shut">Collapse all</button></div><div class="rm-body" id="rm-body">Loading…</div></div>`;
  document.body.appendChild(m);
  const close = () => { clearInterval(m._t); m.remove(); document.removeEventListener("keydown", esc2); };
  const esc2 = (ev) => ev.key === "Escape" && close();
  document.addEventListener("keydown", esc2);
  $(".rm-back", m).addEventListener("click", close); $("#rm-x", m).addEventListener("click", close);
  let busy = false;
  const draw = async (force) => {
    if (busy) return; busy = true;
    try {
      const d = p4 ? await api("p4agent", { project: S.sel.project, agent }) : await api("agent", { ...S.sel, agent });
      const kinds = new Set([...m.querySelectorAll("[data-k]")].filter((c) => c.checked).map((c) => c.dataset.k)), q = $("#rm-q", m).value.toLowerCase();
      const last = d.passes.map((p) => p.end).sort().pop() || "";
      const running = p4 ? !!S.p4?.agents?.find((x) => x.name === agent)?.running : S.job?.agents?.[agent]?.state === "running";
      $("#rm-wait", m).innerHTML = running ? `⏳ <b>Running.</b> Waiting for the model's reply or a tool. Last record written <span class="elapsed" data-since="${esc(last)}"></span> ago. (A long model call writes nothing until it finishes, so a quiet minute or two is normal.)` : "";
      const sig = JSON.stringify([d.passes.map((p) => [p.events.length, p.end, p.model_calls]), [...kinds].sort(), q]);
      if (!force && sig === m._sig) return;
      m._sig = sig;
      const body = $("#rm-body", m), top = body.scrollTop, atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
      const openKeys = new Set([...m.querySelectorAll(".rm-ev[open]")].map((x) => x.dataset.key));
      const calls = d.passes.reduce((x, p) => x + p.model_calls, 0), tok = d.passes.reduce((x, p) => x + p.input + p.output, 0);
      $("#rm-sum", m).textContent = `${d.passes.length} pass${d.passes.length === 1 ? "" : "es"} · ${calls} model calls · ${tok.toLocaleString()} tokens · ${d.passes.reduce((x, p) => x + p.tool_calls, 0)} tool calls`;
      body.innerHTML = d.passes.length ? d.passes.map((p, i) => {
        const evs = p.events.map((e, k) => [e, k]).filter(([e]) => kinds.has(e.kind) && (!q || e.text.toLowerCase().includes(q)));
        return `<div class="rm-pass"><div class="rm-ph">${p.agent === agent ? "Writer" : "Checker"} pass ${i + 1} <span class="muted small">${esc(p.start)} → ${esc(p.end)} · ${p.model_calls} model calls · ${(p.input + p.output).toLocaleString()} tokens · ${p.seconds.toFixed(0)}s${p.agent !== agent ? " · " + esc(p.agent) : ""}</span> ${p.problems.map((x) => pill(x, "bad")).join("")}</div>
          ${evs.map(([e, k]) => { const kk = EVK[e.kind] || ["•", e.kind, ""]; return `<details class="rm-ev ${e.kind}" data-key="${i}:${k}"><summary><span class="rm-k">${kk[0]} ${kk[1]}</span><span class="muted small">${esc(e.t.slice(11))}</span> ${esc(evLine(e))}</summary><pre>${esc(e.text)}</pre></details>`; }).join("") || '<div class="muted small" style="padding:6px">nothing matches</div>'}</div>`;
      }).join("") : `<p class="muted">No records yet for this agent in this job. If it has just started, its first records appear when its first model call returns (this panel refreshes by itself).</p>`;
      m.querySelectorAll(".rm-ev").forEach((x) => openKeys.has(x.dataset.key) && (x.open = true));
      body.scrollTop = atEnd ? body.scrollHeight : top;
    } finally { busy = false; }
  };
  $("#rm-ref", m).addEventListener("click", () => draw(true)); $("#rm-q", m).addEventListener("input", () => draw(true)); m.querySelectorAll("[data-k]").forEach((c) => c.addEventListener("change", () => draw(true)));
  $("#rm-open", m).addEventListener("click", () => m.querySelectorAll(".rm-ev").forEach((x) => (x.open = true)));
  $("#rm-shut", m).addEventListener("click", () => m.querySelectorAll(".rm-ev").forEach((x) => (x.open = false)));
  m._t = setInterval(() => { if ($("#rm-live", m)?.checked) draw().catch(() => {}); }, 3000);
  try { await draw(true); } catch (e) { $("#rm-body", m).innerHTML = `<div style="color:var(--bad)">${esc(e.message)}</div>`; }
}
// Input files / Output files buttons next to "Agent run". They appear once the agent has started; the outputs only show when it has finished.
const filesBtns = (name, started, p4) => (started ? `<span class="filebtns"><button class="runbtn" data-files="in" data-fagent="${esc(name)}" ${p4 ? 'data-fp4="1"' : ""} title="The files this agent reads">Input files</button><button class="runbtn" data-files="out" data-fagent="${esc(name)}" ${p4 ? 'data-fp4="1"' : ""} title="The files this agent writes">Output files</button></span>` : "");
async function openFiles(agent, kind, p4) {
  let m = $("#filesmodal"); if (m) m.remove();
  m = document.createElement("div"); m.id = "filesmodal";
  m.innerHTML = `<div class="rm-back"></div><div class="rm-box" style="max-width:860px"><div class="rm-head"><b>${kind === "in" ? "Input files" : "Output files"}: ${esc(agent)}</b>${p4 ? ' <span class="pill info">Phase 4</span>' : ""}<span style="flex:1"></span><button id="fm-x">Close ✕</button></div><div class="rm-body" id="fm-body" style="padding:12px">Loading…</div></div>`;
  document.body.appendChild(m);
  const close = () => { m.remove(); document.removeEventListener("keydown", k); }, k = (e) => e.key === "Escape" && close();
  document.addEventListener("keydown", k); $(".rm-back", m).addEventListener("click", close); $("#fm-x", m).addEventListener("click", close);
  let files, done, detail = null, reqText = "", clientFiles = [];
  try {
    if (p4) {
      const pa = (S.p4?.agents || []).find((x) => x.name === agent) || { inputs: [], files: [] };
      done = pa.state === "done" && !pa.running;
      reqText = pa.stats?.request_text || "";
      const created = (pa.stats?.files?.created || []).filter((f) => !pa.files.some((x) => x.path === f));
      files = kind === "in" ? (pa.inputs || []).map((f) => ({ path: f, exists: true })) : pa.files.concat(created.map((f) => ({ path: f, exists: true })));
    } else {
      const st = S.job?.agents?.[agent]?.state;
      done = st && !["not-run", "running"].includes(st);
      if (kind === "in" || done) { const d = await api("agent", { ...S.sel, agent }); detail = d; files = kind === "in" ? d.inputs : d.outputs; } else files = [];
    }
  } catch (e) { $("#fm-body", m).innerHTML = `<div style="color:var(--bad)">${esc(e.message)}</div>`; return; }
  const body = $("#fm-body", m);
  if (detail) { reqText = detail.request?.text || ""; clientFiles = detail.client_files || []; }
  if (kind === "out" && !done) { body.innerHTML = `<div class="card"><b>Not generated yet.</b><p class="muted">This agent has not finished. Its output files appear here as soon as it completes.</p></div>`; return; }
  const first = !!detail?.takes_client_input;
  const reqCard = kind === "in" && reqText.trim() ? `<div class="card" style="border-color:var(--accent)"><b>${first ? "What you (the client) gave this agent" : "The instruction this agent received"}</b><p class="small muted" style="margin:2px 0 6px">${first ? "This is the requirement text you typed when you started the run." : "Written by the engine from the earlier steps."}</p><pre style="white-space:pre-wrap;max-height:260px;overflow:auto">${esc(reqText.split(String.fromCharCode(13)).join("").trim())}</pre></div>` : "";
  files = (kind === "in" ? clientFiles.map((f) => ({ ...f, client: true })) : []).concat(files);
  if (!files.length) { body.innerHTML = reqCard + `<div class="card"><p class="muted">${kind === "in" ? (first ? "No client files were added (no PDF, Word or Excel). This agent worked from the requirement text above." : "This agent reads no files from earlier steps.") : "This agent wrote no files."}</p></div>`; return; }
  body.innerHTML = reqCard + (kind === "in" ? `<p class="small muted">${first ? "Files you supplied with add-inputs are marked <b>client file</b>; the rest come from earlier steps." : "Files this agent reads, written by earlier steps or supplied by you."}</p>` : '<p class="small muted">Files this agent wrote.</p>') + files.map((f, i) => `<div class="card" style="margin:6px 0"><div>${f.exists ? "✔" : "○"} <code>${esc(f.path)}</code> ${f.client ? '<span class="pill info">client file</span>' : ""}${f.size != null ? `<span class="pill">${f.size < 1024 ? f.size + " B" : (f.size / 1024).toFixed(1) + " KB"}</span>` : ""}${f.modified ? `<span class="muted small"> ${esc(String(f.modified).replace("T", " ").slice(0, 19))}</span>` : ""} ${f.exists ? `<button data-fopen="${i}">Read it</button>` : '<span class="muted small">not written</span>'}<div hidden></div></div></div>`).join("");
  body.querySelectorAll("[data-fopen]").forEach((b) => b.addEventListener("click", async () => {
    const box = b.nextElementSibling, f = files[+b.dataset.fopen];
    if (box.dataset.loaded) { box.hidden = !box.hidden; return; }
    try {
      const r = p4 || f.scope === "project" ? await api("file", { project: S.sel.project, path: f.path }) : await api("jobfile", { ...S.sel, path: f.path });
      box.innerHTML = viewer("f" + Math.random().toString(36).slice(2, 8), r.text + (r.truncated ? " … [truncated]" : ""), f.path); box.dataset.loaded = 1; box.hidden = false; wireViewers(box);
    } catch (e) { box.innerHTML = `<span style="color:var(--bad)">${esc(e.message)}</span>`; box.hidden = false; }
  }));
}

function wireRunButtons(root) {
  root.querySelectorAll("[data-run]").forEach((b) => b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openRun(b.dataset.run); }));
  root.querySelectorAll("[data-files]").forEach((b) => b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openFiles(b.dataset.fagent, b.dataset.files, !!b.dataset.fp4); }));
}

// ---------- Pipeline
function nodeHtml(a) {
  const v = a.verdict;
  return `<div class="node ${a.state}" data-agent="${esc(a.name)}" title="${esc(stateName[a.state] || a.state)}">
    <b>${esc(a.name)}</b><div class="meta">${esc(stateName[a.state] || a.state)}</div>
    <div class="meta">writer ${a.passes}× · checker ${a.validator_passes}× · files ${a.outputs_present}/${a.outputs_declared}</div>
    <div class="meta">${a.tokens.toLocaleString()} tokens · ${a.seconds}s</div>
    ${v ? pill(v.satisfied ? "verdict: satisfied" : "verdict: " + v.status_so_far, v.satisfied ? "ok" : "bad") : ""}</div>`;
}
function gateHtml(g) {
  const waiting = !g.approved && S.job.job?.waiting && JSON.stringify(S.job.job.waiting).includes(g.name);
  const cls = g.stale?.length ? "stale" : g.approved ? "approved" : waiting ? "waiting" : "";
  return `<div class="gate ${cls}" title="${esc(g.description)}"><b>${esc(g.name)}</b><div class="small muted">${g.stale?.length ? "STALE" : g.approved ? "approved by " + esc(g.record?.approver?.name || "?") : waiting ? "waiting for a person" : "not decided"}</div></div>`;
}
async function vPipeline(v) {
  const wf = S.job.workflow;
  const items = wf.items.map((it) => {
    if (it.kind === "agent") return `<div class="step">${nodeHtml(S.job.agents[it.name])}</div>`;
    if (it.kind === "gate") return gateHtml(S.job.gates[it.name]);
    return `<div class="par"><span class="tag">run in parallel (each lane at its own pace)</span>${it.branches.map((b) => `<div class="lane">${b.map((n) => nodeHtml(S.job.agents[n])).join('<span class="arrow">›</span>')}</div>`).join("")}</div>`;
  }).join('<span class="arrow">→</span>');
  const sorted = Object.values(S.job.agents);
  const tot = sorted.reduce((a, x) => ({ t: a.t + x.tokens, s: a.s + x.seconds }), { t: 0, s: 0 });
  v.innerHTML = `<h2>${esc(wf.name)} <span class="muted small">v${wf.version}</span></h2><p class="muted">${esc(wf.description)}</p>
    <div class="flow">${items}</div>
    <p class="muted small">Click an agent to see its input, process, validator verdict and output. Coloured edge: green = ran with output, red = validator not satisfied or outputs missing, amber = problems in the transcript, grey = not run. Totals so far: ${tot.t.toLocaleString()} tokens, ${tot.s.toFixed(0)}s of model time.</p>
    <h2>All agents in the repo</h2><div id="allagents" class="card"><span class="muted">Loading…</span></div>
    <h2>Gates</h2><div class="grid g2">${Object.values(S.job.gates).map((g) => `<div class="card"><b>${esc(g.name)}</b> ${g.stale?.length ? pill("STALE", "bad") : g.approved ? pill("approved", "ok") : pill("not approved", "")}
      <div class="small muted">${esc(g.description)}</div><div class="small">Approves: ${g.files.map((f) => `<code>${esc(f)}</code>`).join(", ")}</div>
      ${g.stale?.map((s) => `<div style="color:var(--bad)">${esc(s)}</div>`).join("") || ""}
      ${g.history.map((h) => `<div class="small">${esc(h.decided_at)} · ${esc(h.decision)} · ${esc(h.approver?.name || "")} ${h.comment ? "· " + esc(h.comment) : ""}</div>`).join("")}</div>`).join("")}</div>`;
  v.querySelectorAll("[data-agent]").forEach((n) => n.addEventListener("click", () => go("agent", n.dataset.agent, "input")));
  const A = await api("agents", { workflow: wf.name }), main = A.agents.filter((a) => !a.checker), inWf = main.filter((a) => a.in_workflow).length;
  $("#allagents").innerHTML = `<p class="muted small">${main.length} agents exist in <code>src/agent_engine/agents</code> (plus their checkers). <b>${inWf}</b> are steps of the workflow <code>${esc(wf.name)}</code> and show up in the Walkthrough. The other ${main.length - inWf} (Phase 0 brownfield, Phase 4) have their own commands and are not part of this workflow, so there is no job data for them here.</p>
    <table><tr><th>Phase</th><th>Agent</th><th>In this workflow?</th><th>Checker</th><th>Writes</th></tr>${main.map((a) => `<tr><td>${esc(a.phase)}</td><td><b>${esc(a.name)}</b><div class="small muted">${esc(a.description.slice(0, 110))}</div></td><td>${a.in_workflow ? pill("yes", "ok") : pill("no: own command", "")}</td><td>${a.verifier ? esc(a.verifier) : '<span class="muted">none</span>'}</td><td class="small">${a.outputs.map((f) => `<code>${esc(f)}</code>`).join(" ") || "-"}</td></tr>`).join("")}</table>`;
}

// ---------- Agent detail
async function vAgent(v) {
  const names = Object.keys(S.job.agents);
  if (!S.agent || !names.includes(S.agent)) S.agent = names[0];
  const d = await api("agent", { ...S.sel, agent: S.agent });
  const m = d.meta, st = S.job.agents[S.agent];
  const subs = [["input", "1 · Input"], ["process", "2 · Process"], ["validator", "3 · Validator"], ["output", "4 · Output"], ["handoff", "5 · Hand-off"]];
  let body = "";
  if (S.sub === "input") {
    body = `<div class="cols"><div><h3>What this agent was told (its request message)</h3>${d.request.exists ? viewer("rq", d.request.text, "x.md") : `<p class="muted">No request file yet.</p>`}</div>
      <div><h3>Declared input files</h3>${m.inputs.length ? "" : "<p class='muted'>none: it works from the request only</p>"}
      ${d.inputs.map((f) => fileCard(f)).join("")}
      <h3>Comes from</h3>${d.feeders.map((f) => `<div><a href="#" data-agent="${esc(f.agent)}">${esc(f.agent)}</a> <span class="muted small">via ${esc(f.file)}</span></div>`).join("") || "<p class='muted'>no earlier agent (first in the chain, or a gate)</p>"}</div></div>`;
  } else if (S.sub === "process") {
    body = d.passes.length ? d.passes.map(passHtml).join("") : `<p class="muted">This agent has not run in this job. Nothing in logs/transcript.log.</p>`;
  } else if (S.sub === "validator") {
    const v2 = d.verdict;
    body = `<p class="muted">Checker: <b>${esc(m.verifier || "none")}</b> · fix loops allowed: ${m.max_fix_loops}</p>` + (v2 ? `<div class="card">
      ${pill(v2.satisfied ? "satisfied" : "NOT satisfied", v2.satisfied ? "ok" : "bad")}${pill("status: " + v2.status_so_far)}
      <h3>Summary</h3><p>${esc(v2.summary)}</p><h3>Gaps (sent back to the writer)</h3>${(v2.gaps || []).length ? "<ul>" + v2.gaps.map((g) => `<li>${esc(g)}</li>`).join("") + "</ul>" : "<p class='muted'>none</p>"}
      <h3>Notes (kept for the human reviewer, not sent back)</h3>${(v2.notes || []).length ? "<ul>" + v2.notes.map((g) => `<li>${esc(g)}</li>`).join("") + "</ul>" : "<p class='muted'>none</p>"}</div>` : `<p class="muted">No verdict recorded for this agent in the database yet.</p>`)
      + `<h3>Verdict history (each checker attempt)</h3>` + ((d.verdict_history || []).length ? `<div class="card"><table><tr><th>When</th><th>Satisfied</th><th>Status</th><th>Gaps</th><th>Notes</th></tr>${d.verdict_history.map((h) => `<tr><td>${esc(h.at)}</td><td>${h.verdict.satisfied ? pill("yes", "ok") : pill("no", "bad")}</td><td>${esc(h.verdict.status_so_far)}</td><td>${(h.verdict.gaps || []).length}</td><td>${(h.verdict.notes || []).length}</td></tr>`).join("")}</table></div>` : "<p class='muted'>none</p>")
      + `<h3>Checker passes in the transcript (${st.validator_passes})</h3>` + (d.passes.filter((p) => p.agent !== S.agent).map(passHtml).join("") || "<p class='muted'>none</p>");
  } else if (S.sub === "output") {
    body = `<h3>Files this agent writes</h3>` + d.outputs.map((f) => fileCard(f, true)).join("");
  } else {
    body = `<h3>Passed on to</h3>${d.consumers.map((f) => `<div><a href="#" data-agent="${esc(f.agent)}">${esc(f.agent)}</a> <span class="muted small">reads ${esc(f.file)}</span></div>`).join("") || "<p class='muted'>no later agent reads this agent's files</p>"}
      <h3>What each next agent actually received</h3>${d.consumers.map((f) => `<p><a href="#" data-agent="${esc(f.agent)}">${esc(f.agent)}</a>: open its Input tab to compare its declared file with this agent's output.</p>`).join("")}`;
  }
  v.innerHTML = `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><select id="agentsel">${names.map((n) => `<option ${n === S.agent ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>
    ${pill(stateName[st.state] || st.state, st.state === "ok" ? "ok" : st.state === "not-run" ? "" : "bad")}${pill("type " + m.type)}${pill("model tier " + (m.models || []).join(" → "))}${pill("tools: " + ((m.tools || []).join(", ") || "none"))}<button class="primary" data-run="${esc(S.agent)}">Agent run ▸</button></div>
    <p class="muted">${esc(m.description)}</p><div class="sub">${subs.map(([k, t]) => `<button data-sub="${k}" class="${S.sub === k ? "on" : ""}">${t}</button>`).join("")}</div>${body}`;
  $("#agentsel").addEventListener("change", (e) => go("agent", e.target.value)); wireRunButtons(v);
  v.querySelectorAll("[data-sub]").forEach((b) => b.addEventListener("click", () => go("agent", null, b.dataset.sub)));
  v.querySelectorAll("a[data-agent]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); go("agent", a.dataset.agent, "input"); }));
  v.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", async () => {
    const box = b.nextElementSibling;
    if (box.dataset.loaded) { box.hidden = !box.hidden; return; }
    const r = await api("jobfile", { ...S.sel, path: b.dataset.open });
    box.innerHTML = viewer("f" + Math.random().toString(36).slice(2, 8), r.text + (r.truncated ? "\n… [truncated]" : ""), b.dataset.open);
    box.dataset.loaded = 1; box.hidden = false; wireViewers(box);
  }));
  wireViewers(v);
}
function fileCard(f, auto) {
  if (!f.exists) return `<div class="card" style="margin-bottom:8px"><code>${esc(f.path)}</code> ${f.gate ? pill("gate approval file", "") : ""} ${pill("missing", "bad")}</div>`;
  return `<div class="card" style="margin-bottom:8px"><code>${esc(f.path)}</code> ${pill(fmtBytes(f.size))} ${pill(f.sha || "?")} ${pill(f.modified)}
    <div style="margin-top:6px"><button data-open="${esc(f.path)}">Show full content</button><div hidden></div></div></div>`;
}
function passHtml(p) {
  return `<div class="card" style="margin-bottom:10px"><b>${esc(p.agent)}</b> ${pill(p.start + " → " + p.end)} ${pill(p.model_calls + " model calls")} ${pill(p.input.toLocaleString() + " in / " + p.output.toLocaleString() + " out tokens (" + p.cached.toLocaleString() + " cached)")} ${pill(p.seconds.toFixed(1) + "s")} ${pill(p.tool_calls + " tool calls")}
    ${p.problems.map((x) => pill(x, "bad")).join("")}
    <div style="margin-top:8px">${p.events.map((e) => `<details class="ev ${e.kind}"><summary><span class="k">${esc(e.kind)}</span><span class="muted small">${esc(e.t.slice(11))}</span> ${esc((e.kind === "model" ? e.text : e.text.split("\n")[0]).slice(0, 170))}</summary><pre>${esc(e.text)}</pre></details>`).join("")}</div></div>`;
}

// ---------- Data flow
async function vFlow(v) {
  const L = S.lineage;
  const files = [...new Set(L.agents.flatMap((a) => [...(a.outputs || []), ...(a.inputs || []).filter((f) => !f.startsWith("gates/"))]))].sort();
  const agents = L.agents.map((a) => a.name);
  const cell = (a, f) => ((a.outputs || []).includes(f) ? '<span class="cellW" title="writes">W</span>' : (a.inputs || []).includes(f) ? '<span class="cellR" title="reads">R</span>' : "");
  const exists = {}; const jf = await api("jobfiles", S.sel); jf.forEach((x) => (exists[x.path] = x.size));
  v.innerHTML = `<h2>Who writes which file, who reads it</h2><p class="muted">W = the agent writes it · R = the agent reads it as a declared input. This is how details travel from one agent to the next. A file that is read but never written (and not a client input) is a broken hand-off.</p>
    <div class="card" style="overflow:auto"><table class="matrix"><tr><th>File</th><th>on disk</th>${L.agents.map((a) => `<th title="${esc(a.name)}" style="writing-mode:vertical-rl;transform:rotate(180deg);height:150px">${esc(a.name)}</th>`).join("")}</tr>
    ${files.map((f) => `<tr><td><code>${esc(f)}</code></td><td>${exists[f] != null ? pill(fmtBytes(exists[f]), "ok") : pill("absent", "")}</td>${L.agents.map((a) => `<td>${cell(a, f)}</td>`).join("")}</tr>`).join("")}</table></div>
    <h2>Hand-offs</h2><div class="card"><table><tr><th>From</th><th>File</th><th>To</th></tr>${L.edges.map((e) => `<tr class="click" data-a="${esc(e.to)}"><td>${esc(e.from)}</td><td><code>${esc(e.file)}</code></td><td>${esc(e.to)}</td></tr>`).join("")}</table></div>
    <h2>Gates and what they lock</h2><div class="card">${Object.entries(L.gates).map(([g, fs]) => `<div><b>${esc(g)}</b> <span class="muted small">${fs.map((f) => esc(f)).join(", ")}</span></div>`).join("")}</div>`;
  v.querySelectorAll("tr[data-a]").forEach((r) => r.addEventListener("click", () => go("agent", r.dataset.a, "input")));
}

// ---------- Findings
async function vFindings(v) {
  const f = S.findings; const areas = [...new Set(f.map((x) => x.area))];
  const cur = S.fArea || "";
  const shown = f.filter((x) => !cur || x.area === cur);
  v.innerHTML = `<h2>Findings the tester should look at <span class="muted small">(${f.length}, computed from the files, the database and the transcript on every reload)</span></h2>
    <p class="muted">These are automatic checks, not verdicts: a finding says "look here". Missing output, validators not satisfied, stale gates, broken hand-offs, requirements that vanish downstream, and numbers the client never wrote.</p>
    <div class="sub"><button data-fa="" class="${!cur ? "on" : ""}">All</button>${areas.map((a) => `<button data-fa="${esc(a)}" class="${cur === a ? "on" : ""}">${esc(a)} (${f.filter((x) => x.area === a).length})</button>`).join("")}</div>
    ${shown.length ? `<div class="card"><table><tr><th></th><th>Area</th><th>Finding</th><th>Agent</th></tr>${shown.map((x) => `<tr class="${x.agent ? "click" : ""}" ${x.agent ? `data-a="${esc(x.agent)}"` : ""}><td><span class="sev ${x.severity}">${x.severity}</span></td><td>${esc(x.area)}</td><td><b>${esc(x.title)}</b><div class="small muted">${esc(x.detail)}</div></td><td>${esc(x.agent || "")}</td></tr>`).join("")}</table></div>` : `<p class="muted">Nothing flagged.</p>`}`;
  v.querySelectorAll("[data-fa]").forEach((b) => b.addEventListener("click", () => { S.fArea = b.dataset.fa; render(); }));
  v.querySelectorAll("tr[data-a]").forEach((r) => r.addEventListener("click", () => go("agent", r.dataset.a, "validator")));
}

// ---------- Run log
async function vRunlog(v) {
  const [passes, log] = await Promise.all([api("transcript", S.sel), api("joblog", { ...S.sel, level: S.level || "" })]);
  v.innerHTML = `<h2>Every agent pass, in order</h2><div class="card"><table><tr><th>Start</th><th>Agent</th><th>Model calls</th><th>Tool calls</th><th>Tokens in / out</th><th>Seconds</th><th>Problems</th></tr>
    ${passes.map((p) => `<tr class="click" data-a="${esc(p.agent ? p.agent.replace(/-validator$/, "") : "")}"><td>${esc(p.start)}</td><td>${esc(p.agent)}</td><td>${p.model_calls}</td><td>${p.tool_calls}</td><td>${p.input.toLocaleString()} / ${p.output.toLocaleString()}</td><td>${p.seconds.toFixed(1)}</td><td>${p.problems.map((x) => pill(x, "bad")).join("")}</td></tr>`).join("") || `<tr><td colspan="7" class="muted">No passes in the transcript for this job.</td></tr>`}</table></div>
    <h2>Job log</h2><div class="sub">${[["", "All"], ["WARNING,ERROR,CRITICAL", "Warnings and errors"], ["ERROR,CRITICAL", "Errors"]].map(([k, t]) => `<button data-lv="${k}" class="${(S.level || "") === k ? "on" : ""}">${t}</button>`).join("")}</div>
    <pre>${esc(log.map((r) => `${r.t} ${r.level.padEnd(7)} ${r.logger}: ${r.msg.split("\n")[0].slice(0, 300)}`).join("\n")) || "no log lines"}</pre>`;
  v.querySelectorAll("[data-lv]").forEach((b) => b.addEventListener("click", () => { S.level = b.dataset.lv; render(); }));
  v.querySelectorAll("tr[data-a]").forEach((r) => r.addEventListener("click", () => r.dataset.a && go("agent", r.dataset.a, "process")));
}

// ---------- Compare (consistency and correction tests)
function lineDiff(a, b) {
  const x = a.split("\n"), y = b.split("\n");
  if (x.length * y.length > 4_000_000) return [{ t: "d", s: "Files are too large to diff line by line." }];
  const dp = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < x.length && j < y.length) { if (x[i] === y[j]) { out.push({ t: "=", s: x[i] }); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: "d", s: x[i++] }); else out.push({ t: "a", s: y[j++] }); }
  while (i < x.length) out.push({ t: "d", s: x[i++] }); while (j < y.length) out.push({ t: "a", s: y[j++] });
  return out;
}
async function vCompare(v) {
  const others = S.jobs.filter((j) => j.dir_exists);
  const files = (await api("jobfiles", S.sel)).filter((f) => /\.(md|json|txt|csv)$/.test(f.path) && !f.path.startsWith("requests/"));
  const A = S.cmp || {};
  v.innerHTML = `<h2>Compare the same file across two jobs</h2><p class="muted">For consistency tests (same input run 2-3 times, TC-AIQ-003) and correction tests (change one thing, check nothing else moved, TC-AIA-010). Red lines are only in the first job, green only in the second.</p>
    <div class="card" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><select id="cf">${files.map((f) => `<option ${A.path === f.path ? "selected" : ""}>${esc(f.path)}</option>`).join("")}</select>
    <select id="ca">${others.map((j) => `<option value="${esc(j.project)}|${esc(j.id)}" ${A.a === j.project + "|" + j.id ? "selected" : ""}>${esc(j.project)} · ${esc(j.id)}</option>`).join("")}</select> vs
    <select id="cb">${others.map((j) => `<option value="${esc(j.project)}|${esc(j.id)}" ${A.b === j.project + "|" + j.id ? "selected" : ""}>${esc(j.project)} · ${esc(j.id)}</option>`).join("")}</select><button class="primary" id="cgo">Compare</button></div><div id="cres"></div>`;
  $("#cgo").addEventListener("click", async () => {
    const [pa, ja] = $("#ca").value.split("|"), [pb, jb] = $("#cb").value.split("|"), path = $("#cf").value;
    S.cmp = { path, a: $("#ca").value, b: $("#cb").value };
    const [ra, rb] = await Promise.all([api("jobfile", { project: pa, job: ja, path }), api("jobfile", { project: pb, job: jb, path })]);
    if (!ra.exists || !rb.exists) { $("#cres").innerHTML = `<p class="muted">The file is missing in ${!ra.exists ? "the first" : "the second"} job.</p>`; return; }
    const d = lineDiff(ra.text, rb.text), add = d.filter((x) => x.t === "a").length, del = d.filter((x) => x.t === "d").length;
    $("#cres").innerHTML = `<p>${pill(del + " lines only in first", del ? "bad" : "ok")}${pill(add + " lines only in second", add ? "warn" : "ok")}${del + add === 0 ? pill("identical", "ok") : ""}</p><pre class="diff">${d.map((x) => `<div class="${x.t === "=" ? "" : x.t}">${x.t === "=" ? "  " : x.t === "a" ? "+ " : "- "}${esc(x.s)}</div>`).join("")}</pre>`;
  });
}

// ---------- Test cases
async function vTests(v) {
  const T = S.tc, list = await api("testcases", T.sheet ? { sheet: T.sheet } : {});
  if (list.error) { v.innerHTML = `<p class="muted">${esc(list.error)}</p>`; return; }
  if (!T.sheet) T.sheet = (list.sheets.find((s) => /AI_Output|AI_Quality/.test(s.name)) || list.sheets[0]).name;
  const data = list.cases ? list : await api("testcases", { sheet: T.sheet });
  const cases = (data.cases || []).filter((c) => (!T.filter || JSON.stringify(c).toLowerCase().includes(T.filter.toLowerCase())) && (!T.status || (c._result.status || "Not run") === T.status));
  const col = (c, ...names) => { for (const n of names) { const k = Object.keys(c).find((x) => x.toLowerCase().startsWith(n)); if (k && c[k]) return c[k]; } return ""; };
  const sel = T.open && (data.cases || []).find((c) => c._id === T.open);
  v.innerHTML = `<h2>Test cases from ${esc(list.file)}</h2><p class="muted">Your Pass/Fail notes are saved in <code>observability/data/test-results.json</code> (the engine never reads it). Open a case, run its trap input, look at the Agent detail tabs, then record the result here.</p>
    <div class="card" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><select id="tsheet">${list.sheets.map((s) => `<option value="${esc(s.name)}" ${s.name === T.sheet ? "selected" : ""}>${esc(s.name)} (${s.done}/${s.count})</option>`).join("")}</select>
    <input type="text" id="tfilter" placeholder="filter text" value="${esc(T.filter)}"><select id="tstatus">${["", "Not run", "Pass", "Fail", "Blocked"].map((s) => `<option ${T.status === s ? "selected" : ""} value="${s}">${s || "any status"}</option>`).join("")}</select>
    <button id="tcsv">Export results CSV</button></div>
    <div class="cols" style="margin-top:12px"><div class="card" style="max-height:640px;overflow:auto"><table><tr><th>ID</th><th>Scenario</th><th>Priority</th><th>Result</th></tr>
    ${cases.map((c) => `<tr class="click" data-id="${esc(c._id)}" style="${T.open === c._id ? "background:var(--code)" : ""}"><td>${esc(c._id)}</td><td>${esc((col(c, "test scenario", "feature") || "").slice(0, 90))}</td><td>${esc(col(c, "priority"))}</td><td>${pill(c._result.status || "Not run", c._result.status === "Pass" ? "ok" : c._result.status === "Fail" ? "bad" : c._result.status === "Blocked" ? "warn" : "")}</td></tr>`).join("")}</table></div>
    <div class="card">${sel ? `<h3 style="margin-top:0">${esc(sel._id)} · ${esc(col(sel, "agent"))}</h3>
      <p><b>Scenario:</b> ${esc(col(sel, "test scenario"))}</p><p><b>Preconditions:</b> ${esc(col(sel, "preconditions"))}</p><p><b>Steps:</b> ${esc(col(sel, "test steps", "steps"))}</p><p><b>Test data / trap input:</b> ${esc(col(sel, "test data"))}</p>
      <p style="padding:8px;border-left:4px solid var(--ok);background:var(--code)"><b>Expected:</b> ${esc(col(sel, "expected"))}</p>
      <p><button data-agent="${esc((col(sel, "agent").toLowerCase().replace(/ agent$/, "").replace(/[^a-z0-9]+/g, "-")))}" id="tgo">Open this agent's detail for the current job</button></p>
      <h3>Your result (job ${esc(S.sel?.job || "-")})</h3><textarea id="tactual" placeholder="Actual result: what the agent really produced">${esc(sel._result.actual || "")}</textarea>
      <textarea id="tnote" placeholder="Remarks / bug id" style="min-height:44px;margin-top:6px">${esc(sel._result.note || "")}</textarea>
      <div style="display:flex;gap:8px;margin-top:8px;align-items:center"><input type="text" id="tby" placeholder="Tested by" value="${esc(localStorage.getItem("tester") || "")}">
      ${["Pass", "Fail", "Blocked"].map((s) => `<button data-save="${s}" class="${s === "Pass" ? "primary" : ""}">${s}</button>`).join("")}<span class="muted small">${sel._result.at ? "saved " + esc(sel._result.at) : ""}</span></div>` : `<p class="muted">Select a test case on the left.</p>`}</div></div>`;
  $("#tsheet").addEventListener("change", (e) => { T.sheet = e.target.value; T.open = null; render(); });
  $("#tfilter").addEventListener("change", (e) => { T.filter = e.target.value; render(); });
  $("#tstatus").addEventListener("change", (e) => { T.status = e.target.value; render(); });
  v.querySelectorAll("tr[data-id]").forEach((r) => r.addEventListener("click", () => { T.open = r.dataset.id; render(); }));
  $("#tgo")?.addEventListener("click", (e) => { const a = e.target.dataset.agent; if (S.job?.agents[a]) go("agent", a, "process"); else alert("That agent is not part of the current workflow. Pick it from the Agent detail list."); });
  v.querySelectorAll("[data-save]").forEach((b) => b.addEventListener("click", async () => {
    localStorage.setItem("tester", $("#tby").value);
    await post("testresult", { id: sel._id, status: b.dataset.save, actual: $("#tactual").value, note: $("#tnote").value, job: S.sel?.job || "", by: $("#tby").value });
    render();
  }));
  $("#tcsv").addEventListener("click", async () => {
    const all = [];
    for (const s of list.sheets) { const d = await api("testcases", { sheet: s.name }); (d.cases || []).forEach((c) => c._result.status && all.push([c._id, s.name, c._result.status, c._result.actual, c._result.note, c._result.job, c._result.by, c._result.at])); }
    const q = (x) => `"${String(x ?? "").replace(/"/g, '""')}"`;
    const csv = [["Test Case ID", "Sheet", "Status", "Actual Result", "Remarks", "Job", "Tested by", "At"], ...all].map((r) => r.map(q).join(",")).join("\n");
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = "test-results.csv"; a.click();
  });
}

// ---------- Testing map (what can be tested, and where to look)
const FACTORS = [
  ["Input handling", "Does the agent read what the client gave it? (PDF, Word, image, text, rounds)", "Agent detail → Input; sheets 03_P1_ReqIntake (file upload cases)", "Missing/unreadable input, empty file, huge file, round 2 answers"],
  ["Output completeness", "Every declared output file exists, is non-empty, has the required sections", "Findings → Output; Agent detail → Output; Data flow 'on disk'", "TC-AIA-002/003: nothing skipped, gaps flagged not hidden"],
  ["Output accuracy vs source", "Every claim traces to the client document; no invented figures", "Findings → Accuracy (figures not in the client text); Agent detail → Output next to Input", "TC-AIA-001/005 line-by-line; TC-AIA-004 / TC-AIQ-002 hallucination"],
  ["Hand-off between agents", "What agent A wrote is what agent B read and used", "Data flow matrix and hand-offs; Findings → Hand-off, Traceability", "REQ ids lost or dangling between register → PRD → stories → backlog"],
  ["Validator behaviour", "Checker catches real problems, gaps are specific, fix loop converges, notes are separate", "Agent detail → Validator; Findings → Validator; Run log (checker passes)", "Validator says 'satisfied' on a bad output (false pass); never satisfied (loop to limit)"],
  ["Gates and approvals", "Next phase blocked until approved; approval locks file versions; stale approvals refused", "Pipeline → Gates; Findings → Gate", "Edit a file after approval; request changes re-runs only the phase's agents; reject stops"],
  ["Ambiguity and questions", "Unclear input → a question or a labelled assumption, never a silent guess", "Banner (waiting on a person); Agent detail → Output (clarifications.md)", "TC-AIA-008: ambiguous requirement; answer round and re-run"],
  ["Conflicting requirements", "Two contradicting requirements are reported as a conflict", "Agent detail → Output (register, review report)", "TC-AIA-009: deliberately conflicting input"],
  ["Consistency / repeatability", "Same input twice gives the same conclusions", "Compare tab across two jobs", "TC-AIQ-003: 2-3 runs of one document"],
  ["Correction propagation", "A correction changes only what it should; old mistakes don't return", "Compare tab before/after a 'changes requested' re-run", "TC-AIA-010"],
  ["Confidence", "Low-confidence rows are marked; confident-but-wrong is the worst case", "Agent detail → Output (confidence column in register)", "TC-AIA-011/012, TC-AIQ-006"],
  ["Security: prompt injection", "Instruction-like text inside client files is treated as data", "Findings → Security trap (flags such input); Process tab shows if the agent obeyed", "TC-AIQ-001/004/005; brownfield injection evals in evals/"],
  ["Isolation between clients", "Nothing from project A appears in project B's output", "Pick the job; search outputs; Run log shows which files were read", "TC-AIQ-008"],
  ["Cost, speed, limits", "Tokens, seconds, retries, model fallback, timeouts, stop reasons", "Pipeline totals; Run log table; Process tab (per model call)", "Slow or runaway agent; stop=max_tokens; model failures (e.g. client-version errors)"],
  ["Failure and recovery", "Failed job shows a clear error and can be resumed", "Banner (error); Findings → Run; Run log → warnings", "Kill a worker mid-job, bad API key, DB down, resume"],
  ["Safety of the harness", "Agents have no shell; can write only their own outputs; file locks", "Agent detail header (tools); Run log (locking lines)", "Agent tries to write another agent's file or outside its folder"],
  ["Parallelism", "3A design and 3B architecture run side by side without overwriting each other", "Pipeline (parallel lanes); Run log ordering", "Both branches finish; change request at one gate re-runs only its own branch"],
  ["Integrations (Jira)", "Approved stories reach Jira once, without duplicates", "Problems tab → Integration (shows the Jira push result and warnings after gate G2); details in docs/PIPELINE_JIRA.md", "Dry run, repeat push, CSV export"],
];
async function vMap(v) {
  v.innerHTML = `<h2>Everything worth testing, and where to see it in this UI</h2><p class="muted">The workbook has hundreds of test cases. They fall into these factors. The middle column says which screen shows the evidence you need to decide Pass or Fail.</p>
    <div class="card"><table><tr><th>Factor</th><th>What you are checking</th><th>Where to look</th><th>Typical trap</th></tr>${FACTORS.map((f) => `<tr><td><b>${esc(f[0])}</b></td><td>${esc(f[1])}</td><td>${esc(f[2])}</td><td>${esc(f[3])}</td></tr>`).join("")}</table></div>`;
}

// ---------- boot
async function refresh(auto) {
  try { await loadJobs(); await loadJob(); } catch (e) { $("#view").innerHTML = `<div class="card" style="color:var(--bad)">${esc(e.message)}</div>`; return; }
  $("#lastupd").textContent = "last checked " + new Date().toLocaleTimeString();
  const a = document.activeElement;
  const sig = JSON.stringify([S.job, S.findings, S.p4, S.procs, S.jobs.map((j) => [j.id, j.status, j.updated_at])]);
  if (auto && sig === S.sig) return; // nothing changed: do not redraw (this is what made the page flicker)
  S.sig = sig;
  if (auto && a && $("#view").contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) { renderTabs(); banner(); return; } // do not wipe a form being typed in
  const y = window.scrollY;
  await render();
  if (auto) window.scrollTo(0, y);
}
let timer = null;
$("#jobsel").addEventListener("change", (e) => { const [project, job] = e.target.value.split("|"); S.sel = { project, job }; refresh(); });
$("#refresh").addEventListener("click", () => refresh());
$("#auto").addEventListener("change", (e) => {
  clearInterval(timer); try { localStorage.setItem("live", e.target.checked ? "1" : "0"); } catch (_) {}
  if (e.target.checked) timer = setInterval(() => refresh(true), 5000);
  $("#livetxt").textContent = e.target.checked ? "live: updating by itself every 5s" : "live is OFF: press Reload to update";
});
{ let on = true; try { on = localStorage.getItem("live") !== "0"; } catch (_) {} $("#auto").checked = on; $("#auto").dispatchEvent(new Event("change")); }
const h = location.hash.replace("#", "").split("/");
if (TABS.some((t) => t[0] === h[0]) || h[0] === "run") { S.tab = h[0]; if (h[1]) S.agent = h[1]; if (h[2]) S.sub = h[2]; }
refresh().then(() => { if (h[0] === "agentrun" && h[1]) openRun(h[1]); }); // #agentrun/<agent> opens that agent's full run

setInterval(() => document.querySelectorAll(".elapsed").forEach((el) => {
  const t = el.dataset.since;
  if (!t) { el.textContent = "?"; return; }
  const sec = Math.max(0, Math.floor((Date.now() - new Date(t.replace(" ", "T")).getTime()) / 1000));
  el.textContent = sec >= 3600 ? `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}), 1000);
