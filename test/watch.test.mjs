// The external-agent watcher (Codex CLI & friends): it must notice a credit stop, ask the human,
// notice the session moved, ask again before restarting anything, and act on the answer exactly
// once. Offline: the "Codex home" and its rollout files are fixtures in /tmp, the email is mocked,
// the restart command is /bin/echo. Nothing here touches the network or a real store.
isolateStore();

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolateStore, seedConfig } from "./fixture.mjs";

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-watch-"));
const CODEX = path.join(SB, "codex");
const SESSIONS = path.join(CODEX, "sessions", "2026", "12", "29");
fs.mkdirSync(SESSIONS, { recursive: true });

process.env.PI_NOTIFY_CONFIG = seedConfig(SB);
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_CARDS_DIR = path.join(SB, "cards");
process.env.PI_NOTIFY_ATTACH_DIR = path.join(SB, "attachments");
process.env.PI_NOTIFY_RUN_ROOT = SB;
process.env.PI_NOTIFY_PAUSE = path.join(SB, "paused");
process.env.PI_NOTIFY_TL = path.join(SB, "tl.json");
process.env.PI_NOTIFY_TL_INDEX = path.join(SB, "tli.json");
process.env.PI_NOTIFY_WATCH_STATE = path.join(SB, "watch.json");
process.env.PI_NOTIFY_AGENTS = path.join(SB, "agents.json");

const RESUME_LOG = path.join(SB, "resume-ran.txt");
fs.writeFileSync(path.join(SB, "config.json"), fs.readFileSync(process.env.PI_NOTIFY_CONFIG, "utf8"));

const cfgPath = process.env.PI_NOTIFY_CONFIG;
function patchCfg(mutate) {
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  mutate(raw);
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}
patchCfg((c) => {
  c.language = "en";
  c.web.baseUrl = "http://127.0.0.1:1";
  c.watch = {
    enabled: true,
    quietSec: 120,
    agents: [
      {
        id: "codex",
        label: "Codex (work laptop)",
        kind: "codex",
        home: CODEX,
        notifyProject: "agent:codex",
        resume: { enabled: true, command: ["/bin/sh", "-c", `echo ran > ${RESUME_LOG}`], args: [] },
      },
    ],
  };
  c.email.sessions = {};
  c.email.projects = { ...c.email.projects, "agent:codex": { enabled: true, to: ["human@x.com"] } };
});

const { runWatchScan, watchStatus, inspectSession, resolveWatch, execResume } = await import("../lib/agentwatch.mjs");
const inbox = await import("../lib/inbox.mjs");
const { runWakeScan } = await import("../lib/wake.mjs");
const { loadConfig } = await import("../lib/config.mjs");
const { registerAgent, resolveHostAgent, AGENTS_PATH } = await import("../lib/agents.mjs");

let ok = 0;
const fails = [];
const t = (cond, name, extra = "") => {
  if (cond) ok++;
  else fails.push(name);
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${extra}`}`);
};

// --- fixtures -----------------------------------------------------------------------------
const NOW = Date.now() + 3600_000; // one hour ahead: recordReply/newQuestion stamp the real clock, so the scan must be "later" than them
const ago = (sec) => new Date(NOW - sec * 1000).toISOString();
function line(type, payload, ts) {
  return JSON.stringify({ timestamp: ts || ago(300), type, payload });
}
function rollout(pct, { ts = ago(300), mtimeSecAgo = 30, extra = [], id = "thr-1", cwd = SB } = {}) {
  return [
    line("session_meta", { id, cwd }, ago(3600)),
    line("event_msg", { type: "agent_message", message: "working on it" }, ts),
    line("event_msg", { type: "token_count", info: { total_token_usage: { total_tokens: 12345 } }, rate_limits: { limit_id: "codex", primary: { used_percent: pct, window_minutes: 300, resets_at: Math.floor(Date.parse(ts) / 1000) + 3600 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: Math.floor(Date.parse(ts) / 1000) + 86400 } } }, ts),
    ...extra,
  ];
}
function writeSession(name, lines, mtimeSecAgo, dir = SESSIONS) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.map((l) => l).join("\n") + "\n");
  const mt = new Date(NOW - mtimeSecAgo * 1000);
  fs.utimesSync(file, mt, mt);
  return file;
}

const sent = [];
const mockSend = async ({ subject, html, text }) => {
  sent.push({ subject, html, text });
  return { ok: true, messageId: `<mock-${sent.length}@x>`, accepted: ["human@x.com"] };
};
const scan = (over = {}) => runWatchScan({ cfg: null, now: NOW, send: mockSend, ...over });

// --- 1. the format: Codex's own rollout envelope, tolerant across versions -----------------
{
  const f = writeSession("rollout-ok.jsonl", rollout(12.0), 30);
  const agent = resolveWatch(loadConfig()).agents[0];
  const info = inspectSession(f, agent, loadConfig(), NOW);
  t(info.percent === 12 && info.windowMin === 300 && info.resetsAt, "token_count rate_limits: percent, window and reset time are read", JSON.stringify({ p: info.percent, w: info.windowMin }));
  t(!info.halted && info.fresh, "an active session under its limit is not 'stopped'");
  // older Codex builds report resets_in_seconds instead of resets_at
  const old = writeSession(
    "rollout-old.jsonl",
    [line("event_msg", { type: "token_count", rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_in_seconds: 1800 } } }, ago(400))],
    600,
  );
  const i2 = inspectSession(old, agent, loadConfig(), NOW);
  t(i2.percent === 100 && i2.resetsAt && i2.overQuota, "resets_in_seconds (older builds) is understood, and 100% is over quota", JSON.stringify({ p: i2.percent, r: !!i2.resetsAt }));
  fs.rmSync(old, { force: true });
}

// --- 2. credit stop -> exactly one card, in English, answering decides ----------------------
{
  const f = writeSession("rollout-halted.jsonl", rollout(100, { ts: ago(900) }), 600);
  const r1 = await scan();
  t(r1.seen >= 1 && r1.cards.length === 1 && r1.cards[0].state === "halted", "a silent session at 100% of its window raises one 'stopped' card", JSON.stringify({ seen: r1.seen, cards: r1.cards.length }));
  const card = sent[sent.length - 1];
  t(/credit \/ usage window is exhausted/.test(card.subject) && /Codex \(work laptop\)/.test(card.subject), "the card subject states the agent and the reason", card.subject);
  t(card.html.includes("100%") && /300 min window/.test(card.html) && /Restart it now/.test(card.html), "the card shows the percent, the window and the three choices", card.html.slice(0, 0));
  t(card.html.includes("working directory") || card.text.includes("/home/me/repo"), "the card says where the agent was working");
  const r2 = await scan();
  t(r2.cards.length === 0, "the same stop is never announced twice", JSON.stringify(r2.cards));
}

// --- 3. it moved again -> ask before touching anything -------------------------------------
{
  const f = path.join(SESSIONS, "rollout-halted.jsonl");
  // the human (or Codex itself) came back: a bigger file, a newer mtime
  writeSession("rollout-halted.jsonl", [...rollout(100, { ts: ago(900) }), line("event_msg", { type: "agent_message", message: "resumed after the window reset" }, ago(60))], 60);
  const r3 = await scan();
  t(r3.cards.length === 1 && r3.cards[0].state === "updated", "movement after a stop raises the 'it updated - start it?' card", JSON.stringify(r3.cards.map((c) => c.state)));
  const upd = sent.find((x) => /moved again/.test(x.subject)) || {};
  t(Boolean(upd.subject) && /Yes, start it/.test(upd.html) && /No, not yet/.test(upd.html), "that card asks, with yes/no", JSON.stringify(Object.keys(upd)) + " " + String(upd.html || "").length);
  t(/runs this command/.test(upd.html || "") && (upd.html || "").includes("echo ran"), "the card shows exactly which command a yes will run", String(upd.html || "").slice(0, 0));
  t(!fs.existsSync(RESUME_LOG), "nothing is restarted before the human answers");
  const r4 = await scan();
  t(r4.cards.length === 0, "the update is asked about once");
}

// --- 4. the answer decides: yes restarts (once), no closes ---------------------------------
{
  const st = JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_WATCH_STATE, "utf8"));
  const qid = Object.keys(st.cards).find((k) => st.cards[k].kind === "update");
  const q = inbox.getQuestion(qid);
  t(Boolean(qid && q), "the update card exists and is recorded in the store", JSON.stringify(Object.keys(st.cards)));
  inbox.recordReply(qid, q.token, "1", "email");
  const r5 = await scan({ now: NOW + 30_000 });
  t(r5.resumes.length === 1 && r5.resumes[0].ran === true, "answering '1' runs the configured restart command", JSON.stringify(r5.resumes));
  t(fs.existsSync(RESUME_LOG), "the restart actually executed (the command wrote its marker file)");
  t(inbox.getQuestion(qid).closedAt != null && /restart executed/.test(inbox.getQuestion(qid).closedReason), "the card is closed and says the restart was executed", inbox.getQuestion(qid).closedReason);
  const r6 = await scan({ now: NOW + 90_000 });
  t(!r6.resumes.length, "the restart is not run a second time on a later scan");
}

// --- 5. "no" is respected, and a disabled resume never runs anything ----------------------
{
  const st0 = JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_WATCH_STATE, "utf8"));
  const haltFile = Object.values(st0.sessions).find((v) => v.haltedNotifiedAt)?.key;
  // a second agent, configured but with resume.enabled left off (the safe default)
  patchCfg((c) => {
    c.watch.agents.push({ id: "codex2", label: "Codex (other box)", kind: "codex", home: path.join(SB, "codex2"), notifyProject: "agent:codex", resume: { enabled: false, command: ["/bin/sh", "-c", `echo nope >> ${RESUME_LOG}`] } });
  });
  const S2 = path.join(SB, "codex2", "sessions", "2026", "12", "29");
  fs.mkdirSync(S2, { recursive: true });
  writeSession("rollout-b.jsonl", rollout(99, { id: "thr-9", ts: ago(1200) }), 1200, S2);
  const before = fs.existsSync(RESUME_LOG) ? fs.readFileSync(RESUME_LOG, "utf8") : "";
  const r7 = await scan({ now: NOW + 120_000 });
  const halted2 = r7.cards.find((c) => c.state === "halted" && c.agent === "codex2");
  t(Boolean(halted2), "a second configured agent is watched too", JSON.stringify(r7.cards.map((c) => `${c.agent}:${c.state}`)));
  const card2 = sent.find((x) => /Codex \(other box\)/.test(x.subject)) || {};
  t(/resume.enabled is off/.test(card2.html || ""), "its card says the command is configured but NOT enabled", JSON.stringify({ s: card2.subject, len: (card2.html || "").length }));
  const st2 = JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_WATCH_STATE, "utf8"));
  const qid2 = Object.keys(st2.cards).find((k) => st2.cards[k].kind === "halted" && st2.cards[k].agentId === "codex2");
  inbox.recordReply(qid2, inbox.getQuestion(qid2).token, "3", "email");
  const r8 = await scan({ now: NOW + 180_000 });
  t(!r8.resumes.length && (fs.existsSync(RESUME_LOG) ? fs.readFileSync(RESUME_LOG, "utf8") : "") === before, "answering '3' (leave it alone) restarts nothing", JSON.stringify(r8.resumes));
  t(/human chose not to restart/.test(inbox.getQuestion(qid2).closedReason), "the card is closed with the human's choice", inbox.getQuestion(qid2).closedReason);
}

// --- 6. a quota sentence in the log stops it even without a rate_limits line ---------------
{
  patchCfg((c) => {
    c.watch.agents = c.watch.agents.filter((a) => a.id === "codex").concat([{ id: "othercli", label: "Other CLI", kind: "generic", home: path.join(SB, "othercli"), notifyProject: "agent:codex", quotaPatterns: ["credit exhausted"] }]);
  });
  const S3 = path.join(SB, "othercli");
  fs.mkdirSync(S3, { recursive: true });
  writeSession("s1.jsonl", [JSON.stringify({ ts: ago(700), type: "error", message: "credit exhausted for this plan, try again later" })], 700, S3);
  const r9 = await scan({ now: NOW + 240_000 });
  const g = r9.cards.find((c) => c.agent === "othercli");
  t(Boolean(g), "a 'generic' log + its own quota pattern is enough to detect a stop", JSON.stringify(r9.cards.map((c) => c.agent)));
  t(sent.some((x) => /try again later/.test(x.html || "")), "the agent's own words are quoted on the card");
}

// --- 7. off is off, and status explains the setup ------------------------------------------
{
  patchCfg((c) => {
    c.watch.enabled = false;
  });
  const off = await scan({});
t(Array.isArray(off.skipped) && /watch disabled/.test(off.skipped[0]?.reason || "") && off.cards.length === 0, "with watch.enabled=false nothing is scanned, and the reason is a reportable object", JSON.stringify(off.skipped));
  patchCfg((c) => {
    c.watch.enabled = true;
  });
  const st = watchStatus();
  t(st.enabled && st.agents.length >= 2 && st.agents.some((a) => a.exists) && st.agents.some((a) => a.resumeEnabled), "watch status reports agents, whether their home exists and whether auto-restart is on", JSON.stringify(st.agents.map((a) => [a.id, a.exists, a.resumeEnabled])));
}

// --- 8. the orphan-reply wake fix: a session-less card still gets its session --------------
{
  const SID = "01a20000-0000-7000-8000-000000000001";
  const st = fs.existsSync(process.env.PI_NOTIFY_STATE) ? JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_STATE, "utf8")) : {};
  st.sessions = { [SID]: { project: "demo-proj", cwd: "/tmp/demo", ts: NOW - 3600_000 } };
  fs.writeFileSync(process.env.PI_NOTIFY_STATE, JSON.stringify(st));

  const q = inbox.newQuestion({ project: "demo-proj", question: "which host?", options: ["host-a", "host-b"], kind: "decision" }); // sessionId: null, as MCP cards are
  inbox.updateQuestion(q.id, { emailsSent: 1, lastMailAt: NOW - 200_000 });
  inbox.recordReply(q.id, q.token, "host-b", "email");

  const hits = [];
  const fakeFetch = async (url, opts) => {
    hits.push({ url, body: opts.body });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  const r = await runWakeScan({ fetchImpl: fakeFetch, now: NOW + 400_000, warn: false });
  t(r.woken.length === 1 && r.woken[0].how === "project-fallback" && r.woken[0].sessionId === SID, "a reply on a session-less card wakes the project's most recent session", JSON.stringify(r.woken.map((w) => [w.sessionId, w.how])));
  t(hits.length === 1 && hits[0].url.includes(SID), "the wake is a real POST to pi-web for exactly that session", JSON.stringify(hits.map((h) => h.url)));
  t(inbox.getQuestion(q.id).sessionId === SID, "the card is adopted by that session so the next reply is routed exactly", inbox.getQuestion(q.id).sessionId);

  // nothing at all to wake: reported, not silent
  const q2 = inbox.newQuestion({ project: "ghost-proj", question: "anything?", kind: "decision" });
  inbox.recordReply(q2.id, q2.token, "still waiting", "email");
  const r2 = await runWakeScan({ fetchImpl: fakeFetch, now: NOW + 500_000, warn: false });
  t(r2.skipped.some((s) => /no session to wake/.test(s.reason || "") && s.project === "ghost-proj"), "when nothing can be woken, the scan says why instead of dropping it", JSON.stringify(r2.skipped));
}

// --- 9. the process-tree registry: how an MCP card learns its session ---------------------
{
  registerAgent({ pid: process.pid, sessionId: "sess-abc", project: "demo-proj", cwd: SB });
  const hit = resolveHostAgent({ fromPid: process.pid, cwd: SB });
  t(hit?.sessionId === "sess-abc" && hit.how === "process-tree", "a CLI/extension call registers pid -> session, and the ancestor chain resolves it back", JSON.stringify(hit));
  const hit2 = resolveHostAgent({ fromPid: 999999, cwd: SB });
  t(hit2?.sessionId === "sess-abc" && hit2.how === "cwd-unique", "when only one live session shares the cwd, that one is used (and only then)", JSON.stringify(hit2?.how));
  fs.rmSync(path.join(SB, "other-cwd"), { recursive: true, force: true });
}

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\nwatch.test: ${ok} ok, ${fails.length} fail`);
if (fails.length) process.exit(1);
