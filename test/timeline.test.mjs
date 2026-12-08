// Timeline: Pi session JSONL -> one card per turn, grouped per session/project, with branch lanes.
// Sandbox: PI_NOTIFY_* + PI_NOTIFY_SESSIONS_DIR are set BEFORE importing the project modules.
isolateStore(); // start from nothing: no production path may leak in
process.env.PI_NOTIFY_RUN_ROOT = "/tmp/pn-tl";
process.env.PI_NOTIFY_TL = "/tmp/pn-tl/timeline.json";
process.env.PI_NOTIFY_TL_INDEX = "/tmp/pn-tl/timeline-index.json";
process.env.PI_NOTIFY_INBOX = "/tmp/pn-tl/inbox.json";
process.env.PI_NOTIFY_STATE = "/tmp/pn-tl/state.json";
process.env.PI_NOTIFY_CONFIG = "/tmp/pn-tl/config.json";
process.env.PI_NOTIFY_SESSIONS_DIR = "/tmp/pn-tl/sessions";
// never inherit a production CARDS_DIR from the developer shell (this machine exports it!)
process.env.PI_NOTIFY_CARDS_DIR = "/tmp/pn-tl/cards";
delete process.env.PI_NOTIFY_STORE_POINTER;

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { FIXTURE, isolateStore } from "./fixture.mjs";

const SB = process.env.PI_NOTIFY_RUN_ROOT;
const SD = process.env.PI_NOTIFY_SESSIONS_DIR;
fs.rmSync(SB, { recursive: true, force: true });
fs.mkdirSync(SD, { recursive: true });
fs.writeFileSync(process.env.PI_NOTIFY_INBOX, JSON.stringify({ questions: [], replies: [] }));
fs.writeFileSync(process.env.PI_NOTIFY_STATE, "{}");
{
  const src = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  src.timeline = { ...(src.timeline || {}), enabled: true, summarize: false }; // deterministic summaries in tests
  src.web.port = 8798;
  fs.writeFileSync(process.env.PI_NOTIFY_CONFIG, JSON.stringify(src, null, 2));
}

const TL = await import("../lib/timeline.mjs");

let n = 0;
const fails = [];
const ok = (c, label, extra = "") => {
  n++;
  if (c) console.log(`  ok   ${label}`);
  else {
    fails.push(label);
    console.log(`  FAIL ${label} ${String(extra).slice(0, 220)}`);
  }
};

// ---------- fixture: a session with 3 turns and one fork (two children of the same entry) ----------
const folder = "--tmp-fixture-proj-mygame--";
const file = path.join(SD, folder, "2026-12-01T10-00-00-000Z_01a2dead-0000-7000-8000-000000000001.jsonl");
const sid = "01a2dead-0000-7000-8000-000000000001";
const L = (o) => JSON.stringify(o);
const lines = [
  L({ type: "session", version: 3, id: sid, cwd: "/tmp/fixture/proj/mygame", timestamp: "2026-12-01T10:00:00.000Z" }),
  L({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "add the retry logic to the client" }] } }),
  L({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-01T10:00:20.000Z", message: { role: "assistant", model: "test-model", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "thinking", text: "..." }, { type: "toolCall", name: "read", input: { path: "/tmp/fixture/proj/mygame/src/client.mjs" } }, { type: "toolCall", name: "edit", input: { path: "/tmp/fixture/proj/mygame/src/client.mjs" } }] } }),
  L({ type: "message", id: "t1", parentId: "a1", timestamp: "2026-12-01T10:00:25.000Z", message: { role: "toolResult", toolName: "edit", content: [{ type: "text", text: "ok" }] } }),
  L({ type: "message", id: "a2", parentId: "t1", timestamp: "2026-12-01T10:00:40.000Z", message: { role: "assistant", content: [{ type: "text", text: "retry added with backoff, tests pass" }] } }),
  // second human turn (a1b is a SECOND child of a2 -> a fork / branch in Pi's tree)
  L({ type: "message", id: "u2", parentId: "a2", timestamp: "2026-12-01T10:05:00.000Z", message: { role: "user", content: [{ type: "text", text: "now write the e2e test" }] } }),
  L({ type: "message", id: "a3", parentId: "u2", timestamp: "2026-12-01T10:05:30.000Z", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", input: { command: "node test/e2e.mjs && cat out.log" } }, { type: "text", text: "e2e green" }] } }),
  L({ type: "message", id: "a1b", parentId: "a2", timestamp: "2026-12-01T10:06:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "alternative branch: I would refactor first" }] } }),
  L({ type: "compaction", id: "c1", parentId: "a1b", timestamp: "2026-12-01T10:07:00.000Z" }),
  L({ type: "message", id: "u3", parentId: "a3", timestamp: "2026-12-01T10:10:00.000Z", message: { role: "user", content: [{ type: "text", text: "deploy to staging" }] } }),
  L({ type: "message", id: "a4", parentId: "u3", timestamp: "2026-12-01T10:12:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", input: { command: "npm run deploy" } }, { type: "text", text: "deployed on staging" }] } }),
];
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, lines.join("\n") + "\n");

console.log("\n== discover + parse a Pi session tree ==");
const found = TL.discoverSessions();
ok(found.length === 1 && found[0].sessionId === sid, "session file discovered, sessionId from its name", JSON.stringify(found).slice(0, 200));
ok(TL.projectOf("/tmp/fixture/proj/mygame", folder) === "mygame", "project inferred from the session folder/cwd");

const cfg = (await import("../lib/config.mjs")).loadConfig();
const r1 = await TL.indexAll({ cfg, summarize: false });
ok(r1.indexed === 1, "one session indexed", JSON.stringify(r1));

const tl = TL.readTL();
const turns = tl.turns[sid] || [];
ok(turns.length === 3, "3 human turns = 3 timeline cards", JSON.stringify({ n: turns.length }));
ok(turns[0].asked.startsWith("add the retry"), "card 1 keeps what the human asked");
ok(turns[0].toolCalls === 2 && turns[0].files.some((f) => f.endsWith("client.mjs")), "card 1 counted 2 tool calls + the file touched", JSON.stringify(turns[0]).slice(0, 220));
ok(turns[0].durationSec === 299, "turn duration computed from the next turn", JSON.stringify(turns.map((t) => t.durationSec)));
ok(turns[1].toolCalls === 1 && turns[1].lastText === "e2e green", "card 2 has the agent's final answer");
ok(turns[0].tokens.input === 100 && turns[0].tokens.output === 50, "tokens summed from the assistant usage");

console.log("\n== branches (Pi's id/parentId tree) ==");
const sess = tl.sessions[sid];
ok(sess.lanes >= 2 && sess.forkPoints.length === 1, "one fork detected -> 2 lanes", JSON.stringify({ lanes: sess.lanes, forks: sess.forkPoints }));
ok(turns.every((t) => typeof t.lane === "number"), "every card has a lane");

console.log("\n== summaries: cached, and free when the model is off ==");
const t0 = (TL.readTL().turns[sid] || [])[0];
const s1 = await TL.summarizeTurn(t0, cfg);
ok(!!s1.title && Array.isArray(s1.agentDid) && s1.agentDid.length >= 1, "a turn always gets a summary card", JSON.stringify(s1).slice(0, 200));
ok(s1.degraded === true || !!s1.model, "summary is either model-made or marked degraded", JSON.stringify({ d: s1.degraded, m: s1.model }));
const s2 = await TL.summarizeTurn(t0, cfg);
ok(JSON.stringify(s1) === JSON.stringify(s2), "the summary is CACHED by content hash");
const fb = TL.fallbackSummary(t0);
ok(fb.agentDid.some((x) => /tool call/.test(x)) && fb.agentDid.some((x) => /files touched/.test(x)), "fallback card mentions tools + files", JSON.stringify(fb).slice(0, 220));

console.log("\n== resumable index (only changed files are re-parsed) ==");
const r2 = await TL.indexAll({ cfg, summarize: false });
ok(r2.indexed === 0 && r2.filesFound === 1, "unchanged session is NOT re-indexed", JSON.stringify(r2));
fs.appendFileSync(file, "\n");
fs.utimesSync(file, new Date(), new Date());
const r3 = await TL.indexAll({ cfg, summarize: false });
ok(r3.indexed === 1, "a changed session IS re-indexed", JSON.stringify(r3));

console.log("\n== live turns recorded by the extension ==");
const lt = TL.recordLiveTurn({ sessionId: sid, project: "mygame", cwd: "/tmp/fixture/proj/mygame", asked: "fix the flaky test", lastText: "flaky test fixed", toolCalls: 4, tools: { bash: 3, edit: 1 }, files: ["test/flaky.mjs"], durationSec: 95 });
ok(lt.i === 3 && TL.readTL().turns[sid].length === 4, "a live turn is appended to the same session", JSON.stringify({ i: lt.i }));
ok(TL.readTL().sessions[sid].live === true, "the session is marked live");

console.log("\n== cards from inbox.json are attached to their session ==");
const { newQuestion, recordReply } = await import("../lib/inbox.mjs");
const q = newQuestion({ project: "mygame", question: "approve the deploy?", ttlMinutes: 60, sessionId: sid, route: { scope: "session", to: ["a@example.com"] }, kind: "decision" });
recordReply(q.id, q.token, "go", "email");
recordReply(q.id, q.token, "and keep the rollback", "email");
TL.syncCards(cfg);
const tlv = TL.sessionTimeline(sid, cfg);
ok(tlv.cards.length === 1 && tlv.cards[0].id === q.id, "the notification card is attached to its session", JSON.stringify(tlv.cards).slice(0, 200));
ok(tlv.cards[0].appends.length === 1 && tlv.cards[0].replyCount === 2, "the card shows its appends inside the timeline");
ok(tlv.turns.length === 4 && tlv.session.project === "mygame", "sessionTimeline() returns cards + turns + project", JSON.stringify({ n: tlv.turns.length }));

console.log("\n== overview: projects grouping sessions ==");
const ov = TL.overview();
ok(ov.projects.length === 1 && ov.projects[0].project === "mygame", "one project group", JSON.stringify(ov).slice(0, 200));
ok(ov.projects[0].sessions.length === 1 && ov.projects[0].turns >= 3, "sessions + turn counts grouped per project");
ok(ov.totals.sessions === 1 && ov.totals.cards === 1, "totals reported");
const ci = TL.cardTurnIndex(sid, tlv.cards[0].created);
ok(ci >= 0 && ci < 4, "a card can be pinned to the turn that was running", JSON.stringify({ ci }));

console.log("\n== the timeline web pages (same service, /timeline) ==");
{
  // the sandbox store holds the fixture only (the real-session pass below runs AFTER the web
  // checks, so these assertions are the same on any machine, clone or CI runner)
  await TL.indexAll({ cfg, summarize: false, dir: SD, force: true });
  TL.recordLiveTurn({ sessionId: sid, project: "mygame", cwd: "/tmp/fixture/proj/mygame", asked: "fix the flaky test", lastText: "flaky test fixed", toolCalls: 4, tools: { bash: 3, edit: 1 }, files: ["test/flaky.mjs"], durationSec: 95 });
  TL.syncCards(cfg);
  const { startServer } = await import("../lib/webserver.mjs");
  const srv = await startServer(cfg, true);
  ok(!!srv.server, `server up on ${cfg.web.port}`, srv.error || "");
  const P = cfg.web.port;
  const get = async (p2) => {
    const r = await fetch(`http://127.0.0.1:${P}${p2}`);
    return { status: r.status, body: await r.text() };
  };
  let r = await get("/timeline");
  ok(r.status === 200 && /Session timeline/.test(r.body), "/timeline answers 200", r.body.slice(0, 120));
  ok(/mygame/.test(r.body), "the project group is shown on the map");
  ok((r.body.match(/class="dot/g) || []).length > 3, "turn dots are rendered on the map", `dots=${(r.body.match(/class="dot/g) || []).length}`);
  r = await get(`/timeline/${sid}`);
  ok(r.status === 200 && /you: add the retry logic/.test(r.body), "the session page shows what the human asked", r.body.slice(0, 150));
  ok(/\u2315|branched from turn/.test(r.body) || /branch \d/.test(r.body), "branch markers are rendered");
  ok(/approve the deploy\?/.test(r.body), "the notification card appears inside the timeline", r.body.slice(0, 200));
  ok(/reply\(ies\)/.test(r.body), "the card shows its reply count");
  ok(/tool call\(s\)/.test(r.body), "chips show the tool-call count");
  r = await get("/api/timeline/overview");
  const ovj = JSON.parse(r.body);
  ok(ovj.projects?.length >= 1 && ovj.totals.turns === 4, "the JSON overview matches the sandbox fixture (no dependency on ~/.pi/agent/sessions)", JSON.stringify(ovj.totals));
  r = await get(`/api/timeline/${sid}`);
  const sj = JSON.parse(r.body);
  ok(sj.turns.length >= 4 && sj.cards.length === 1, "the JSON API returns one session with its cards", JSON.stringify({ t: sj.turns.length, c: sj.cards.length }));
  r = await get("/timeline/does-not-exist");
  ok(/turns|0/.test(r.body), "an unknown session does not crash the page");
  srv.server.close();
}

// Regression (1.3.5): timeline extension must write+close stdin and never block agent_settled / Stop
{
  const extSrc = fs.readFileSync(new URL("../extensions/pi-notify-timeline.mjs", import.meta.url), "utf8");
  ok(/p\.stdin\.end\(stdin\)/.test(extSrc), "timeline extension writes and closes child stdin (no 180s EOF hang)");
  ok(/void\s*\(async\s*\(\)\s*=>\s*\{[\s\S]{0,160}cli\(\s*\[\s*"timeline"\s*,\s*"turn"/.test(extSrc), "agent_settled runs timeline turn CLI inside fire-and-forget async IIFE");
  const handlers = {};
  const fakePi = { on: (ev, fn) => { handlers[ev] = fn; } };
  const extMod = await import("../extensions/pi-notify-timeline.mjs");
  extMod.default(fakePi);
  const fakeCtx = { cwd: "/tmp/pn-tl-ext-test", sessionManager: { getSessionId: () => "sid-tl-nonblock", getSessionName: () => "tl-nonblock" } };
  const t0 = Date.now();
  await handlers.session_start({}, fakeCtx);
  await handlers.before_agent_start({}, fakeCtx);
  await handlers.agent_settled({}, fakeCtx);
  const elapsed = Date.now() - t0;
  ok(elapsed < 1000, "timeline session_start + agent_settled return immediately without blocking", `elapsed=${elapsed}ms`);
}

// LAST, read-only: a machine that has real Pi sessions proves the parser on real data.
// After the web checks on purpose: indexing real sessions would change the sandbox store.
console.log("\n== real Pi sessions parse too (read-only, extra check on a dev machine) ==");
{
  const realDir = path.join(os.homedir(), ".pi", "agent", "sessions");
  if (fs.existsSync(realDir)) {
    const real = TL.discoverSessions(realDir);
    ok(real.length > 5, `real sessions discovered: ${real.length}`);
    const biggest = real.slice().sort((a, b) => b.size - a.size)[0];
    TL.writeTL({ v: 1, sessions: {}, turns: {}, summaries: {}, live: {}, cards: {} });
    fs.writeFileSync(process.env.PI_NOTIFY_TL_INDEX, JSON.stringify({ v: 1, files: {} }));
    const rr = await TL.indexAll({ cfg, summarize: false, limit: 12, dir: realDir });
    ok(rr.indexed >= 5, `12 real sessions indexed: ${rr.indexed}`, JSON.stringify(rr).slice(0, 200));
    const ov2 = TL.overview();
    ok(ov2.totals.turns > 20 && ov2.projects.length >= 1, `turns found in real sessions: ${ov2.totals.turns}, projects: ${ov2.projects.length}`);
    const anyTurn = Object.values(TL.readTL().turns)[0][0];
    ok(!!anyTurn && !!anyTurn.asked && typeof anyTurn.toolCalls === "number", "a real turn produced a card (asked + toolCalls)", JSON.stringify(anyTurn).slice(0, 220));
    ok(biggest.size > 0, `largest real session: ${(biggest.size / 1e6).toFixed(1)} MB`);
  } else {
    console.log("  (no real sessions directory, skipped)");
  }
}

console.log(`\n== ${n - fails.length} ok / ${fails.length} FAIL ==`);
process.exit(fails.length ? 1 : 0);
