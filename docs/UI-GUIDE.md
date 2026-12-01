# Observability UI: poori guide (screenshots ke saath)

Ye guide tester ke liye hai. Har screen par: **kya dikhta hai**, **data kahan se aata hai**, aur **kab kaam aata hai**.
Saare screenshots ek hi job ke hain: `fitzone-run2` (FitZone ka sample requirement, jo Claude subscription quota
khatam hone par beech mein ruk gaya). Isliye kuch agents "Not started" aur job "failed" dikhta hai. Wo asli data hai.

Server chalane ka tareeka: [../README.md](../README.md). UI kholne ka address: `http://localhost:8765`.

---

## 0. Har screen par jo cheezein hamesha hoti hain

| Jagah | Kya hai |
|---|---|
| **Job** menu (upar dayen) | Kaun sa job dekhna hai: `project · job-id · status`. Naya job banne par Reload dabao. |
| **live** checkbox | Chalu ho to page har 5 second mein khud update hota hai. Saath mein likha aata hai "last checked HH:MM:SS". Ye time badhta rahe to page zinda hai. |
| **Reload** | Abhi turant update karo. |
| **control mode** / **read-only** badge | `control mode`: UI se run chala sakte ho, gate approve kar sakte ho. `read-only`: UI sirf dekhta hai, kuch badal nahi sakta. |
| Neeche wali nav-bar | **Walkthrough, Problems, (Run a job), Test cases** roz ke kaam ke liye. **Advanced** ke baad wale: Overview, Agent detail, Data flow, Run log, Compare, Testing map. |
| Job ka banner (har tab ke upar) | Job ka status (`running`, `failed`, `waiting_for_gate`, `waiting_for_user`), workflow ka naam aur version, kab shuru hua, aakhri update, aur agar error ho to uska text. |

---

## 1. Walkthrough (yahin se shuru karo)

![Walkthrough](screenshots/01-walkthrough.png)

**Kya dikhta hai**
1. **SAMPLE data card (peela):** jab job ka requirement repo ke example (`examples/`) jaisa ho. Matlab ye tumhara asli data nahi.
2. **Bada status card** (sabse zaroori). Ye batata hai ki abhi kya ho raha hai aur **tumhe kya karna hai**:
   - `WORKING: NOTHING FOR YOU TO DO`: sirf wait karo. Agar kai agents ek saath chal rahe hain to sabke naam aur "running for 7m 53s" dikhte hain.
   - `YOUR TURN: ANSWER QUESTIONS`: kisi agent ne client se sawal puche hain.
   - `YOUR TURN: APPROVE GATE G1`: insaan ka sign-off chahiye (button seedha us gate par le jaata hai).
   - `STOPPED BY AN ERROR`: run beech mein ruk gaya (jaise quota ya koi error).
   - `FINISHED`.
3. **Progress bar:** "9 of 13 agents have started or finished".
4. **"When does a person have to act?"** box: teen cases (sawal, gate, error) samjhata hai.
5. **Steps 1 se N tak** (agents aur gates, kaam ke order mein). Har agent ki row mein: step number, icon (✔ done, ⟳ running, ✖ attention, ○ not started), naam, **state pill**, `N to look at` (kitne problems mile), `may ask the client` (agar wo client se sawal pooch sakta hai), aur **Agent run ▸** button.
6. **Kisi step par click** karo to wo khulta hai aur uske andar:
   - **Look here** (laal box): us agent ke problems.
   - **1 What went in:** agent ko mila instruction aur earlier steps ki files.
   - **2 What the agent did:** kitni baar chala, model calls, tokens, seconds, tools. Neeche "Open the full Agent run".
   - **3 What the checker said:** checker (validator) satisfied hai ya nahi, kaunse gaps wapas bheje, reviewer notes.
   - **4 What came out:** jo files agent ne likhi (size, "Show full content").
   - **5 Where it goes next:** kaun sa agla agent ye files padhega.
7. **Gate steps** (✔ approved / ✋ YOUR TURN / ○ not reached yet): gate ka matlab, kaunsi files saath approve hoti hain ("Read it" se padho), history. `control mode` mein sirf tab approve ka form aata hai jab gate sach mein tumhari baari ka ho.
8. Sabse neeche: **"Test with your own input"**: apna data chalane ke commands.

**Data kahan se aata hai:** Postgres (`jobs`, `pending_actions`, `node_runs`), `outputs/<project>/jobs/<job>/` ki files,
`logs/transcript.log` (agents ka kaam), `gates/` folder (approvals), agent registry (kaun kya padhta/likhta hai).

**Kab kaam aata hai:** roz. Ye sabse simple view hai, aur har sawal ("kahan hain, kya karna hai?") ka jawab yahin milta hai.

---

## 2. Problems

![Problems](screenshots/02-problems.png)

**Kya dikhta hai:** automatic "yahan dekho" list. Har row ek **severity** (critical, high, medium, low, info), ek **area**, title, aur (agar pata ho) kaunsa agent. Row par click karo to us agent ka Validator tab khulta hai. Upar area ke filter buttons hain.

| Area | Kya pakadta hai |
|---|---|
| Run | Job ka error (aur "most likely in <agent>"), kisi worker ka mar jaana (20 min se zyada koi update nahi), human ka wait |
| Output | Declared output file nahi bani ya bahut chhoti hai |
| Validator | Checker satisfied nahi, fix loops ka hisaab, reviewer notes |
| Process | Model call fail hua, `max_tokens` pe kata, tool error |
| Hand-off | Agent chala par uski input file nahi mili |
| Gate | Approve hone ke baad kisi file mein badlav (stale) |
| Traceability | Requirement IDs jo aage gayab ho gaye ya bina register mein hue aa gaye |
| Accuracy | Register mein aise numbers jo client ne likhe hi nahi (sirf shak) |
| Security trap | Client text mein "ignore previous instructions" jaisa phrase |
| Integration | Jira push ka result aur warnings |
| Engine log | Engine ke apne WARNING/ERROR (agent ke saath, agar naam ho) |

**Dhyan rakho:** ye "yahan dekho" hai, faisla nahi. Kuch findings (jaise Accuracy) sirf shak hote hain.

---

## 3. Run a job (sirf control mode mein)

![Run a job](screenshots/03-run-a-job.png)

**Kya dikhta hai:** naya run shuru karne ka form: workflow chuno, project name, client ka text paste karo, (optional) client files ke full paths. Neeche **"Commands started from this screen"** ki table (kab, kya, `running`/`finished`/`exit N`), aur uska output.

**Kya hota hai:** UI wahi engine command chalata hai jo terminal mein chalta (`run-workflow`). Har cheez se pehle confirm popup aata hai kyunki ye asli model tokens kharch karta hai. Approve ya answer karne par tum usi page par rehte ho.

**Data kahan se:** `observability/data/control-logs/*.log` (har command ka output).

---

## 4. Test cases

![Test cases](screenshots/04-test-cases.png)

**Kya dikhta hai:** `NEW XCORE AGENT CHANGES/` wali test-case workbook ke saare cases. Sheet chuno, filter lagao, ek case kholo to scenario, preconditions, steps, test data aur **Expected result** dikhta hai. Neeche tum **Actual result**, remarks, apna naam likhkar **Pass / Fail / Blocked** dabate ho. "Export results CSV" se sab nikal sakte ho.

**Data kahan se:** workbook se cases; tumhare results `observability/data/test-results.json` mein (engine ise kabhi nahi padhta).

**Kab kaam aata hai:** jab koi test case chalate ho: pehle Walkthrough/Agent detail mein evidence dekho, phir yahan result likho.

---

## 5. Overview (Advanced)

![Overview](screenshots/05-overview.png)

**Kya dikhta hai:** poora workflow ek line mein (agents aur gates), har agent ke card par: state, kitni baar chala, files, tokens, seconds, checker ka verdict. Parallel lanes (3A aur 3B) alag dikhte hain. Neeche **"All agents in the repo"** (repo ke saare 20 agents: kaun is workflow ka hissa hai, kaun apne alag command se chalta hai, unka checker, aur wo kaunsi files likhte hain), aur **Gates** ke cards.

**Kab kaam aata hai:** ek nazar mein poori tasveer ya yeh jaanne ke liye ki repo mein kaunse agents hain.

---

## 6. Agent detail (Advanced)

Ek agent chuno (upar dropdown). Header mein: uska state, type (single-call/react), model tier, tools. Saath mein **Agent run ▸** button. Neeche paanch sub-tabs:

**1 Input**: agent ko mila exact message aur uski declared input files, aur "Comes from" (kaunsa agent ye file likhta hai).

![Input](screenshots/06-agent-detail-input.png)

**2 Process**: har pass ke andar har event (prompt, model call, tool call, tool result).

![Process](screenshots/07-agent-detail-process.png)

**3 Validator**: checker ka verdict (satisfied ya nahi, summary, gaps jo writer ko wapas gaye, notes jo sirf reviewer ke liye), aur **Verdict history** (har attempt).

![Validator](screenshots/08-agent-detail-validator.png)

**4 Output**: agent ki likhi files, content ke saath.

![Output](screenshots/09-agent-detail-output.png)

**5 Hand-off**: kaun se agents ab is agent ki files padhte hain.

![Hand-off](screenshots/10-agent-detail-handoff.png)

---

## 7. Data flow (Advanced)

![Data flow](screenshots/11-data-flow.png)

**Kya dikhta hai:** ek matrix: rows = files, columns = agents. **W** = agent ye file likhta hai, **R** = agent ise padhta hai. "on disk" column batata hai ki file abhi bani hai ya "absent" hai. Neeche **Hand-offs** ki list (kaun se agent se kaun se agent ko kaunsi file jaati hai) aur **Gates** (har gate kin files ko lock karta hai).

**Kab kaam aata hai:** ye dekhne ke liye ki ek agent ka output agle agent tak sahi pahuncha ya nahi. Jis file ka sirf R ho par W kisi ka na ho (aur wo client input na ho), wo toota hua hand-off hai.

---

## 8. Run log (Advanced)

![Run log](screenshots/12-run-log.png)

**Kya dikhta hai:** har agent pass ek row mein, order mein: start time, agent, model calls, tool calls, tokens in/out, seconds, problems. Neeche **Job log** (engine ka apna log) jisko All / Warnings aur errors / Errors se filter kar sakte ho.

**Chhoti baat:** kabhi-kabhi ek row mein agent ka naam khali dikhta hai (0 model calls). Ye ek fix-message pass hota hai jisme model call hua hi nahi. Isme koi problem nahi.

---

## 9. Compare (Advanced)

![Compare](screenshots/13-compare.png)

**Kya dikhta hai:** ek hi file do jobs mein side-by-side line diff (laal = sirf pehle mein, hara = sirf doosre mein).
**Kab kaam aata hai:** consistency test (same input 2-3 baar chalao, kya result same hai?) aur correction test (ek galti sudharo, kya aur kuch toh nahi badla?).
Isko kaam mein lene ke liye kam se kam do jobs chahiye.

---

## 10. Testing map (Advanced)

![Testing map](screenshots/14-testing-map.png)

**Kya dikhta hai:** 18 testing factors (input handling, output accuracy, hand-off, validator, gates, ambiguity, conflicts, consistency, security, cost, recovery, parallelism, Jira...). Har factor ke saath: kya check karna hai, **UI mein kahan evidence milega**, aur typical trap.

---

## 11. Agent run panel (kisi bhi "Agent run ▸" button se khulta hai)

![Agent run panel](screenshots/15-agent-run-panel.png)

**Kya dikhta hai:** ek agent ne is job mein jo bhi kiya, time ke order mein, bilkul poora:
- ⚙ **System prompt**: agent ke standing instructions
- 👤 **Prompt to the agent**: use kya kaha gaya
- 🧠 **Model call**: kaunsa model, kitne seconds, tokens in/out, stop reason
- 🤖 **AI output / tool calls**: model ka jawab ya jo tools usne maange (naam aur arguments)
- 🔧 **Tool result**: tool ne kya lautaya

Har line par click karo to poora text khulta hai. Upar filter checkboxes, search box, Expand all / Collapse all. Panel **live (3s)** hai: khud update hota hai, jo events tumne khole hain wo khule rehte hain. Agar agent abhi chal raha ho to upar peela strip aata hai ("Running. Last record written 0m 15s ago").

---

## Data kahan se aata hai (ek nazar mein)

| Jo dikhta hai | Source |
|---|---|
| Job ka status, error, sawal jo agent ne pooche, kaunse steps khatam | Postgres: `jobs`, `pending_actions`, `node_runs` (sirf padhta hai) |
| Agent ko mila instruction | `outputs/<project>/jobs/<job>/requests/<agent>.md` |
| Agent ki likhi files | `outputs/<project>/jobs/<job>/...` |
| Gate ke decisions | `.../gates/<gate>.approved.json` aur `history.jsonl` |
| Model calls, tool calls, checker ke verdicts, tokens | `logs/transcript.log` |
| Engine ke warnings/errors | `outputs/<project>/logs/<job>.log` |
| Jira push ka result | `.../product/jira/push-report.json` |
| Kaun agent kya padhta/likhta hai, checker kaun, kitne fix loops | Agent registry aur `workflows/catalog.py` |
| Test cases | `NEW XCORE AGENT CHANGES/...Test_Cases...xlsx` |

## Jo UI nahi kar sakta (seedhi baat)
- **Phase 4 ke agents** (task-breakdown, sprint-planning, work-allocation, infra-pipeline) aur Phase 0 ka job-data yahan nahi dikhta. Ve alag commands se chalte hain. "All agents" table mein unke naam hain par run ka data nahi.
- **Model ki galat ya jhoothi jaankari** UI khud nahi pakad sakta. Uske liye Test cases aur "Accuracy" findings (jo sirf shak dikhate hain) hain.
- **Agent ke start hone se pehle ka error** (jaise galat config) transcript mein nahi aata, sirf job log mein.
- Chalte agent ki "Running" state ek andaza hai (uska koi pass adhoora hai), engine ka seedha signal nahi.
- Transcript ek shared file hai, aur parallel agents ke records aapas mein milte hain. Parser unhe files ke naam se alag karta hai, jo almost hamesha sahi hota hai, par engine ka koi pakka label nahi hai.
