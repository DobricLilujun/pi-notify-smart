// Threads on a card: reply #1 answers, replies #2+ APPEND, "#close"/Close button ends it.
// ALL in a sandbox (PI_NOTIFY_* set BEFORE importing the project modules).
isolateStore(); // start from nothing: no production path may leak in
process.env.PI_NOTIFY_INBOX = "/tmp/pn-thread-inbox.json";
process.env.PI_NOTIFY_STATE = "/tmp/pn-thread-state.json";
process.env.PI_NOTIFY_RUN_ROOT = "/tmp/pn-thread";
process.env.PI_NOTIFY_CONFIG = "/tmp/pn-thread-config.json";
delete process.env.PI_NOTIFY_PAUSE;
// never inherit a production CARDS_DIR from the developer shell (this machine exports it!)
process.env.PI_NOTIFY_CARDS_DIR = "/tmp/pn-thread/cards";
process.env.PI_NOTIFY_ATTACH_DIR = "/tmp/pn-thread/attachments";
delete process.env.PI_NOTIFY_STORE_POINTER;

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { FIXTURE, isolateStore } from "./fixture.mjs";

const SB = process.env.PI_NOTIFY_RUN_ROOT;
fs.rmSync(SB, { recursive: true, force: true });
fs.mkdirSync(SB, { recursive: true });
fs.writeFileSync(process.env.PI_NOTIFY_INBOX, JSON.stringify({ questions: [], replies: [] }));
fs.writeFileSync(process.env.PI_NOTIFY_STATE, "{}");
{
  const src = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  src.email.projects = {};
  src.email.sessions = {};
  src.email.global = { enabled: false, to: [] };
  delete src.email.autoReplyText; // check the defaults that ship in code, not this machine's config
  delete src.email.continueReplyText;
  if (src.notify && src.notify.thread) delete src.notify.thread.dropRepeats;
  src.web.port = Number(process.env.PN_T_PORT || 8797);
  src.web.baseUrl = `http://127.0.0.1:${src.web.port}`;
  src.notify.reminder = { enabled: false, intervalMin: 30, maxTotal: 5 };
  src.timeline = { ...(src.timeline || {}), enabled: false };
  fs.writeFileSync(process.env.PI_NOTIFY_CONFIG, JSON.stringify(src, null, 2));
}

const { newQuestion, recordReply, getQuestion, repliesFor, openThreads, threadOpen, closeQuestion, findOpenQuestion, pendingQuestions, updateQuestion, dedupeReplies } = await import("../lib/inbox.mjs");
const { ATTACH_DIR } = await import("../lib/attach.mjs");
const { isThreadClose } = await import("../lib/imap.mjs");
const { resolveReminder } = await import("../lib/routes.mjs");
const { loadConfig } = await import("../lib/config.mjs");
const { startServer } = await import("../lib/webserver.mjs");

let n = 0;
const fails = [];
const ok = (c, label, extra = "") => {
  n++;
  if (c) console.log(`  ok   ${label}`);
  else {
    fails.push(label);
    console.log(`  FAIL ${label} ${String(extra).slice(0, 200)}`);
  }
};

const cfg = loadConfig();
const ROUTE = { scope: "session", to: ["alice@example.com"], from: null, account: null, imapKey: "imap.example.com:993:agent@example.com:INBOX" };

console.log("\n== threads: reply #1 answers, #2+ append ==");
const q = newQuestion({ project: "demoproj", question: "which plan?", note: "out", ttlMinutes: 120, sessionId: "sid-1", route: ROUTE, kind: "decision", autoReply: "go B" });
const r1 = recordReply(q.id, q.token, "use plan B", "email");
ok(r1.ok && r1.reply.seq === 1 && r1.mode === "answer", "reply #1 = the answer (seq 1)", JSON.stringify(r1));
const r2 = recordReply(q.id, q.token, "and add the e2e test", "email");
ok(r2.ok && r2.reply.seq === 2 && r2.mode === "append", "reply #2 = APPEND (seq 2)", JSON.stringify(r2));
const r3 = recordReply(q.id, q.token, "and a third requirement", "web");
ok(r3.ok && r3.reply.seq === 3 && r3.mode === "append", "reply #3 = APPEND again", JSON.stringify(r3));

let qq = getQuestion(q.id);
ok(qq.replyCount === 3 && qq.threadOpen === true, "the card keeps 3 replies and stays open", JSON.stringify({ rc: qq.replyCount, to: qq.threadOpen }));
ok(repliesFor(q.id).length === 3 && repliesFor(q.id)[1].answer === "and add the e2e test", "repliesFor() lists the thread in order");
ok(qq.answered === "use plan B", "the headline answer stays reply #1", JSON.stringify(qq.answered));

console.log("\n== a live thread blocks a duplicate card (reuse instead) ==");
ok(findOpenQuestion("demoproj", "sid-1", { liveThread: true })?.id === q.id, "findOpenQuestion(liveThread) finds the answered thread");
ok(!findOpenQuestion("demoproj", "sid-1"), "without liveThread it no longer counts as awaiting a first reply");
ok(!pendingQuestions().some((x) => x.id === q.id), "pendingQuestions() = cards awaiting their FIRST reply");
ok(openThreads().some((x) => x.id === q.id), "openThreads() lists it for appends");
ok(threadOpen(qq), "threadOpen(q) true while answered, not closed, not expired");

console.log("\n== each reply refreshes the TTL ==");
const before = qq.expires;
updateQuestion(q.id, { expires: Date.now() + 60_000 }); // simulate a card about to expire
const r4 = recordReply(q.id, q.token, "late requirement", "email");
qq = getQuestion(q.id);
ok(r4.ok && qq.expires > Date.now() + 100 * 60_000, "a reply restarts the 2h TTL", JSON.stringify({ before, after: qq.expires, now: Date.now() }));

console.log("\n== explicit close (#close / Close button / thread close) ==");
ok(isThreadClose(cfg, "#close") && isThreadClose(cfg, " #STOP "), "close keywords recognized", JSON.stringify(cfg.notify.thread.closeKeywords));
ok(!isThreadClose(cfg, "#close and also do X"), "a real instruction is NOT a close keyword");
ok(!isThreadClose(cfg, ""), "an empty body is not a close keyword");
const refused = recordReply(q.id, "wrong-token", "x", "web");
ok(!refused.ok && /token/.test(refused.error), "a wrong token is refused");
closeQuestion(q.id, "closed by the human (reply #close)");
const after = recordReply(q.id, q.token, "requirement after close", "email");
ok(!after.ok && /closed/.test(after.error), "a closed thread refuses further replies", JSON.stringify(after));
ok(!openThreads().some((x) => x.id === q.id), "closed: no longer an open thread");

console.log("\n== maxAppends guard ==");
const q2 = newQuestion({ project: "demoproj2", question: "card", ttlMinutes: 5, sessionId: "sid-2", route: ROUTE, kind: "done" });
updateQuestion(q2.id, { maxAppends: 2 });
recordReply(q2.id, q2.token, "a1", "email");
recordReply(q2.id, q2.token, "a2", "email");
const over = recordReply(q2.id, q2.token, "a3", "email");
ok(!over.ok && /thread full/.test(over.error), "beyond maxAppends the thread is refused", JSON.stringify(over));

console.log("\n== web: the card page keeps a reply form (append) + a Close button ==");
const q3 = newQuestion({ project: "webdemo", question: "deploy now?", note: "body", ttlMinutes: 120, sessionId: "sid-3", route: ROUTE, kind: "decision", autoReply: "yes go" });
const srv = await startServer(cfg, true);
ok(!!srv.server, `reply server up on ${cfg.web.port}`, srv.error || "");
const PORT = cfg.web.port;
const get = async (p) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
  return { status: r.status, body: await r.text() };
};
const post = async (p, form) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString(), redirect: "manual" });
  return { status: r.status, body: await r.text() };
};
let page = await get(`/q/${q3.id}?t=${q3.token}`);
ok(page.status === 200 && /Send this reply to Pi/.test(page.body), "page 1: the first reply form", page.body.slice(0, 120));
ok(/data-card="reply-card"/.test(page.body) && /<svg class="mascot-wrap"/.test(page.body), "page 1: reply page uses the cute card layout with animated mascot");
const postRes1 = await post(`/a/${q3.id}`, { t: q3.token, msg: "yes, but only on staging" });
ok(postRes1.status === 200 && /data-card="ack-card"/.test(postRes1.body) && /Got it — working on it!/.test(postRes1.body) && /<svg class="mascot-wrap"/.test(postRes1.body), "post reply: returns cute working confirmation card with animated mascot");
page = await get(`/q/${q3.id}?t=${q3.token}`);
ok(/Append requirement #2 to Pi/.test(page.body), "page 2: after reply #1 the form is still there = APPEND", page.body.slice(0, 200));
ok(/Close this card \(stop reminders\)/.test(page.body), "page 2: a Close button is offered");
await post(`/a/${q3.id}`, { t: q3.token, msg: "and keep the rollback plan" });
page = await get(`/q/${q3.id}?t=${q3.token}`);
const appends = (page.body.match(/➕ append/g) || []).length;
ok(appends === 1 && /#2/.test(page.body), "the thread shows reply #2 flagged as an append", `found=${appends}`);
ok(/Append requirement #3 to Pi/.test(page.body), "the next append is numbered #3");

console.log("\n== web: replying with an appendix (file attachment) ==");
const BOUND = "pnTestBoundary42";
const body = Buffer.concat([
  Buffer.from(`--${BOUND}\r\nContent-Disposition: form-data; name="t"\r\n\r\n${q3.token}\r\n`),
  Buffer.from(`--${BOUND}\r\nContent-Disposition: form-data; name="msg"\r\n\r\nplease read my patch\r\n`),
  Buffer.from(`--${BOUND}\r\nContent-Disposition: form-data; name="appendix"; filename="my notes.txt"\r\nContent-Type: text/plain\r\n\r\nappendix content here\r\n`),
  Buffer.from(`--${BOUND}--\r\n`),
]);
const apxRes = await fetch(`http://127.0.0.1:${PORT}/a/${q3.id}`, {
  method: "POST",
  headers: { "content-type": `multipart/form-data; boundary=${BOUND}` },
  body,
});
const apxHtml = await apxRes.text();
ok(apxRes.status === 200 && /Appendices received/.test(apxHtml), "multipart reply with an appendix is accepted and acknowledged", apxHtml.slice(0, 160));
const apxReplies = repliesFor(q3.id);
const withApx = apxReplies.find((r) => r.answer === "please read my patch");
ok(withApx?.attachments?.length === 1 && fs.readFileSync(withApx.attachments[0].file, "utf8") === "appendix content here", "the appendix is stored in the store and readable by path", JSON.stringify(withApx?.attachments));
ok(
  withApx.attachments[0].file.startsWith(path.join(ATTACH_DIR, q3.id) + path.sep) &&
    /^1-my_notes\.txt$/.test(path.basename(withApx.attachments[0].file)) &&
    withApx.attachments[0].orig === "my notes.txt",
  "the appendix lives under attachments/<card id>/ with a sanitised name and keeps the original",
  withApx.attachments[0].file,
);
const pageApx = await get(`/q/${q3.id}?t=${q3.token}`);
ok(/my notes\.txt/.test(pageApx.body), "the card page shows the appendix received", pageApx.body.slice(0, 100));
// `replies` is what the Pi session polls: it must carry the appendix path so the agent can read it
const { execFileSync: execApx } = await import("node:child_process");
const carried = JSON.parse(
  execApx(process.execPath, ["cli.mjs", "replies", "--session", "sid-3", "--project", "webdemo"], { env: process.env, maxBuffer: 8e6 }).toString(),
).find((r) => r.answer === "please read my patch");
ok(carried?.attachments?.[0]?.file === withApx.attachments[0].file, "cli replies carries the appendix path to the agent", JSON.stringify(carried?.attachments));
execApx(process.execPath, ["cli.mjs", "claim", withApx.id], { env: process.env, maxBuffer: 8e6 });
// the body parser must not duplicate the payload (bug found on /a)
ok(getQuestion(q3.id).replyCount === 3, "three replies recorded, payload not duplicated", JSON.stringify({ rc: getQuestion(q3.id).replyCount }));
const closedPage = await get(`/x/${q3.id}?t=${q3.token}`);
ok(/Card closed/.test(closedPage.body), "/x closes the card from the browser");
const afterClose = await get(`/q/${q3.id}?t=${q3.token}`);
ok(!/name="msg"/.test(afterClose.body) && /(Thread|Card) closed/.test(afterClose.body), "closed: no form any more", `hasForm=${/name="msg"/.test(afterClose.body)} closedShown=${/Card closed/.test(afterClose.body)}`);
const refusedWeb = await post(`/a/${q3.id}`, { t: q3.token, msg: "too late" });
ok(/question closed/.test(refusedWeb.body), "web refuses a reply to a closed card", refusedWeb.body.slice(0, 160));

console.log("\n== web: the settings page sets the reminder policy of a level ==");
const postFollow = async (p, form) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  return { status: r.status, body: await r.text() };
};
const setp = await get("/settings");
ok(setp.status === 200 && /Reminders of an unanswered card/.test(setp.body), "the settings page offers reminder fields", setp.body.slice(0, 120));
ok(/<th>reminders<\/th>/.test(setp.body), "the level tables show a reminders column");
const rsetRaw = await fetch(`http://127.0.0.1:${PORT}/settings`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ action: "reminder_set", level: "global", rem_max: "1", rem_every: "10" }).toString(), redirect: "manual" });
  const rset = await postFollow("/settings", { action: "reminder_set", level: "global", rem_max: "1", rem_every: "10" });
ok(/reminders of global: 1 every 10 min/.test(rset.body), "POST reminder_set writes the global policy", rset.body.slice(-300));
const cfgAfter = loadConfig();
ok(resolveReminder(cfgAfter, null, null).reminders === 1 && resolveReminder(cfgAfter, null, null).intervalMin === 10, "stored as maxTotal 2 x 10 min", JSON.stringify(cfgAfter.email?.global?.reminder));
ok(/🔁 1 × 10 min/.test((await get("/settings")).body), "the reminders column shows the global policy");
const roff = await postFollow("/settings", { action: "reminder_off", level: "global" });
ok(/reminders of global: off/.test(roff.body), "POST reminder_off disables the reminders", roff.body.slice(-200));
const runset = await postFollow("/settings", { action: "reminder_set", level: "global", rem_max: "999" });
ok(/reminders must be/.test(runset.body), "an absurd count is refused by the form too", runset.body.slice(-200));
await postFollow("/settings", { action: "reminder_unset", level: "global" });
ok(!loadConfig().email?.global?.reminder, "POST reminder_unset removes the override again");
const cs = await postFollow("/settings", { action: "cards_set", level: "global", pref: "ack", sc_throttle: "10" });
ok(/ack of global: receipt on \(throttle 10s\)/.test(cs.body), "POST cards_set writes the receipt policy from the settings page", cs.body.slice(-200));
const coff = await postFollow("/settings", { action: "cards_off", level: "global", pref: "ack" });
ok(/receipt off/.test(coff.body), "POST cards_off disables the receipt card", coff.body.slice(-200));
const cun = await postFollow("/settings", { action: "cards_unset", level: "global", pref: "ack" });
ok(/ack of global: back to default/.test(cun.body), "POST cards_unset resets the switch", cun.body.slice(-200));
ok(/Effective at GLOBAL level/.test((await get("/settings")).body), "the settings page shows the EFFECTIVE status-card values");

console.log("\n== web: verification images are served token-checked, traversal refused ==");
{
  const { stageImages } = await import("../lib/card.mjs");
  const { CARDS_DIR } = await import("../lib/config.mjs");
  const fsx = await import("node:fs");
  const pathx = (await import("node:path")).default;
  const src = pathx.join(SB, "shot.png");
  const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  fsx.writeFileSync(src, pngBytes);
  const q4 = newQuestion({ project: "webdemo", question: "check this screenshot?", note: "img test", ttlMinutes: 120, sessionId: "sid-img", route: ROUTE, kind: "decision", autoReply: "yes go" });
  const staged = stageImages([src], { qid: q4.id, cfg: loadConfig() });
  ok(staged.staged.length === 1, "stageImages copies the screenshot into the store under the card id", JSON.stringify(staged));
  updateQuestion(q4.id, { images: staged.staged.map((s) => ({ name: s.name, orig: s.orig, bytes: s.bytes })) });
  const pageI = await get(`/q/${q4.id}?t=${q4.token}`);
  ok(pageI.status === 200 && pageI.body.includes(`/i/${q4.id}/img-1.png?t=${q4.token}`), "the card page shows the verification image", pageI.body.slice(0, 150));
  const imgR = await fetch(`http://127.0.0.1:${PORT}/i/${q4.id}/img-1.png?t=${q4.token}`);
  const got = Buffer.from(await imgR.arrayBuffer());
  ok(imgR.status === 200 && imgR.headers.get("content-type") === "image/png" && got.equals(pngBytes), "/i serves the exact bytes with the right type for the card token", `${imgR.status} ${imgR.headers.get("content-type")}`);
  const badTok = await fetch(`http://127.0.0.1:${PORT}/i/${q4.id}/img-1.png?t=WRONG`);
  ok(badTok.status === 404, "a wrong token cannot read the image (404)", badTok.status);
  const noTok = await fetch(`http://127.0.0.1:${PORT}/i/${q4.id}/img-1.png`);
  ok(noTok.status === 404, "no token, no image (404)", noTok.status);
  const triv = await fetch(`http://127.0.0.1:${PORT}/i/${q4.id}/..%2Fconfig.json`);
  ok(triv.status === 404 || triv.status === 400, "path traversal on the image route is refused", triv.status);
  const foreign = await fetch(`http://127.0.0.1:${PORT}/i/nope/img-1.png?t=${q4.token}`);
  ok(foreign.status === 404, "an unknown card id on the image route is 404", foreign.status);
  ok(fsx.existsSync(pathx.join(CARDS_DIR, q4.id, "img-1.png")), "the served file is the store copy (never the original path)");
}

console.log("\n== CLI: thread list / show / close ==");
const { execFileSync } = await import("node:child_process");
const cli = (args) => JSON.parse(execFileSync(process.execPath, ["cli.mjs", ...args], { env: process.env, maxBuffer: 8e6 }).toString());
const tl = cli(["thread", "list", "--session", "sid-3", "--project", "webdemo"]);
ok(Array.isArray(tl.threads), "thread list answers JSON", JSON.stringify(tl).slice(0, 120));
const ts = cli(["thread", "show", q3.id]);
ok(ts.threads?.[0]?.replies?.length === 3, "thread show returns the card replies", JSON.stringify(ts).slice(0, 160));
const q4 = newQuestion({ project: "webdemo", question: "another card", ttlMinutes: 60, sessionId: "sid-4", route: ROUTE, kind: "decision" });
recordReply(q4.id, q4.token, "go", "email");
const tc = cli(["thread", "close", "--session", "sid-4", "--project", "webdemo"]);
ok(tc.closed?.includes(q4.id), "thread close closes the session's open thread", JSON.stringify(tc).slice(0, 160));
// regression: `thread close <qid>` used to be swallowed by the `show` branch and closed nothing,
// so the reminder emails kept going for a card the human had already closed.
const q5 = newQuestion({ project: "webdemo", question: "unanswered card to close by id", ttlMinutes: 60, sessionId: "sid-5", route: ROUTE, kind: "done" });
const tc2 = cli(["thread", "close", q5.id]);
ok(tc2.ok && (tc2.closed || []).includes(q5.id), "thread close <qid> closes that card by id", JSON.stringify(tc2).slice(0, 200));
ok(!pendingQuestions().some((x) => x.id === q5.id), "closing by id stops the reminders (no longer pending)");
ok(!!getQuestion(q5.id).closedAt, "the card keeps a closedAt stamp");
const tc3 = cli(["thread", "close"]);
ok(tc3.ok === false && /no scope/.test(tc3.error || ""), "thread close with no id and no scope says so instead of staying silent", JSON.stringify(tc3).slice(0, 160));
const rp = cli(["replies", "--session", "sid-3", "--project", "webdemo"]);
ok(rp.every((r) => typeof r.seq === "number" && r.mode), "cli replies carry seq + mode + thread TTL", JSON.stringify(rp[0] || {}).slice(0, 200));

// --- a repeat on the same thread: recorded for the human, never handed to the agent ---
const shippedCfg = loadConfig();
ok(shippedCfg.email.autoReplyText === "Yes — continue as planned.", "the canned one-click text is neutral (it must not read like a requirement)", JSON.stringify(shippedCfg.email.autoReplyText));
ok(shippedCfg.notify.thread.dropRepeats === true, "repeating the same words is off by default (a tapped button cannot wake the agent twice)");

const qRep = newQuestion({ project: "demorep", question: "ship it?", ttlMinutes: 30, sessionId: "sid-4", route: ROUTE, kind: "decision" });
const repA = recordReply(qRep.id, qRep.token, "Confirm: continue with the plan from your last turn.", "email");
ok(repA.ok && !repA.reply.duplicate, "reply #1 on a fresh card is a real answer", JSON.stringify(repA).slice(0, 120));
const repB = recordReply(qRep.id, qRep.token, "  confirm: CONTINUE with the plan  from your last turn. ", "email");
ok(repB.ok && repB.reply.duplicate === true, "the same words again (spacing/case ignored) are marked as a repeat", JSON.stringify(repB.reply).slice(0, 160));
const repC = recordReply(qRep.id, qRep.token, "now also cap the retries", "email");
ok(repC.ok && !repC.reply.duplicate, "different words after a repeat are still real appends");
const injRep = cli(["replies", "--session", "sid-4", "--project", "demorep"]);
ok(injRep.some((r) => r.seq === 1) && !injRep.some((r) => r.seq === 2) && injRep.some((r) => r.seq === 3), "the agent sees #1 and #3, never the repeat #2", JSON.stringify(injRep.map((r) => r.seq)));
ok(repliesFor(qRep.id).length === 3, "the human page still shows all three (nothing hidden from the human)");
const pageRep = await get(`/q/${qRep.id}?t=${qRep.token}`);
ok(pageRep.status === 200 && /duplicate|重复/i.test(pageRep.body), "the page marks the repeat instead of pretending it never happened", String(pageRep.body.match(/duplicate|重复/)));
// the canned button text on a card with no explicit autoReply comes from the shippedCfg default
const qCanned = newQuestion({ project: "democanned", question: "needs a decision", ttlMinutes: 30, route: ROUTE, kind: "decision" });
ok(qCanned.autoReply === null, "a question without an explicit autoReply carries no baked sentence");

// --- tidying data written before the repeat guard existed: `thread dedupe` ---
const qLeg = newQuestion({ project: "demoleg", question: "card from before 1.3.3", ttlMinutes: 30, sessionId: "sid-5", route: ROUTE, kind: "decision" });
{
  const raw = JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_INBOX, "utf8"));
  const same = "Confirm: continue with the plan from your last turn.";
  raw.replies.push({ id: "legacy1", questionId: qLeg.id, project: "demoleg", question: qLeg.question, answer: same, source: "email", at: Date.now(), consumed: true, seq: 1, mode: "answer" });
  for (let i = 2; i <= 4; i++) raw.replies.push({ id: `legacy${i}`, questionId: qLeg.id, project: "demoleg", question: qLeg.question, answer: same, source: "email", at: Date.now(), consumed: false, seq: i, mode: "append" });
  raw.questions.find((x) => x.id === qLeg.id).replyCount = 4;
  fs.writeFileSync(process.env.PI_NOTIFY_INBOX, JSON.stringify(raw));
}
const dryRun = dedupeReplies({ dryRun: true });
ok(dryRun.marked === 3, "--dry finds the three legacy repeats", JSON.stringify(dryRun).slice(0, 140));
const legBefore = JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_INBOX, "utf8")).replies.filter((r) => r.questionId === qLeg.id);
ok(!legBefore.some((r) => r.duplicate), "--dry changes nothing on disk (the legacy replies are untouched)", JSON.stringify(legBefore.map((r) => [r.seq, !!r.duplicate])));
const realRun = dedupeReplies();
ok(realRun.marked === 3 && realRun.dryRun === false, "running it marks the legacy repeats", JSON.stringify(realRun).slice(0, 140));
ok(cli(["replies", "--session", "sid-5", "--project", "demoleg"]).length === 0, "and none of them reach the agent", JSON.stringify(cli(["replies", "--session", "sid-5", "--project", "demoleg"]).map((r) => r.seq)));
ok(dedupeReplies().marked === 0, "running it twice finds nothing new");
ok(repliesFor(qLeg.id).length === 4, "the human still sees all four replies on the card");

console.log(`\n== ${n - fails.length} ok / ${fails.length} FAIL ==`);
if (srv.server) srv.server.close();
process.exit(fails.length ? 1 : 0);
