// A+B+reminder behaviour:
//  B) "done" cards never occupy the exclusive open-question slot (no silent blocking, no reuse);
//     decision/failure cards DO reuse and DO get blocked by an open decision card.
//  A) direct human input in the session closes that session's open cards:
//     they stop being open, stop blocking, refuse email replies.
//  R) reminders: 30min gate, maxTotal emails cap, failures back off without burning a slot.
// SANDBOX FIRST: inbox.mjs freezes its paths at import time -> set the env BEFORE importing project code
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-cards-"));
const INBOX = path.join(SB, "inbox.json");
// fake Pi dir: model resolves but the endpoint is dead -> heuristic decision (no real LLM call)
const PI_DIR = path.join(SB, "pi");
fs.mkdirSync(PI_DIR, { recursive: true });
fs.writeFileSync(path.join(PI_DIR, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1" }));
fs.writeFileSync(path.join(PI_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: "http://127.0.0.1:1", apiKey: "x", models: [{ id: "fake-1" }] } } }));
process.env.PI_CONFIG_DIR = PI_DIR;
// the LLM last-resort fallback spawns `pi --print`; point it at a missing binary so the sandbox never boots a real Pi
process.env.PI_BIN = path.join(SB, "no-pi");
process.env.PI_NOTIFY_INBOX = INBOX;
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_RUN_ROOT = SB;

const SID = "sid-cards-1";
const CFG_PATH = path.join(SB, "config.json");
fs.writeFileSync(
  CFG_PATH,
  JSON.stringify({
    llm: { provider: "fake", model: "fake-1", timeoutMs: 2000 }, // dead endpoint -> heuristic decision
    email: {
      enabled: true,
      host: "127.0.0.1", // fake SMTP: every send fails fast (ECONNREFUSED)
      port: 1,
      secure: false,
      user: "pi@x.com",
      pass: "x",
      from: "Pi <pi@x.com>",
      to: ["pi@x.com"],
      sessions: { [SID]: { enabled: true, to: ["alice@x.com"], project: "demo", cwd: "/tmp/demo" } },
    },
    web: { enabled: false, baseUrl: "http://x.invalid" },
    sms: { enabled: false },
    card: { renderImage: false },
    notify: { oneEmailPerSession: false, perSessionCooldownSec: 0, reuseOpenQuestion: true, reminder: { enabled: true, intervalMin: 30, maxTotal: 5 } },
  }),
);
process.env.PI_NOTIFY_CONFIG = CFG_PATH;

const { runNotify, runReminders } = await import("../lib/core.mjs");
const { getQuestion, pendingQuestions, findOpenQuestion, closeOpenQuestions, closeQuestion, recordReply, updateQuestion, newQuestion } = await import("../lib/inbox.mjs");

let ok = 0,
  fail = 0;
const t = (cond, label, extra = "") => (cond ? (ok++, console.log("  ok   " + label)) : (fail++, console.log(`  FAIL ${label} ${extra}`)));

const base = { project: "demo", session_id: SID, task_goal: "g", output: "o" };
const n = 0;
const done1 = await runNotify({ ...base, status: "done", result: `r1 ${Date.now()}` }, {});
const done2 = await runNotify({ ...base, status: "done", result: `r2 ${Date.now()}` }, {});
t(done1.reply && done2.reply && done1.reply.question_id !== done2.reply.question_id, "B: two done cards get TWO separate questions", JSON.stringify([done1.reply?.question_id, done2.reply?.question_id]));
t(!done2.suppressed, "B: a second done card is NOT blocked by the first open done card", String(done2.suppressed));

const dec1 = await runNotify({ ...base, status: "needs_decision", result: `d1 ${Date.now()}`, question: "which option?" }, {});
t(dec1.reply && dec1.reply.question_id, "decision card creates its own question");
const dec2 = await runNotify({ ...base, status: "needs_decision", result: `d2 ${Date.now()}`, question: "which option now?" }, {});
t(dec2.reply?.reused_existing_question === true && dec2.suppressed === `question_already_open:${dec1.reply.question_id}`, "B: an open DECISION card reuses + blocks the next decision card", JSON.stringify({ r: dec2.reply, s: dec2.suppressed }));
const dec3 = await runNotify({ ...base, status: "done", result: `r3 ${Date.now()}` }, {});
t(!dec3.reply?.reused_existing_question, "B: a done card does NOT reuse the open decision question", JSON.stringify(dec3.reply));

// A: the human typed directly in the session -> all this session's open cards are closed
const closed = closeOpenQuestions({ sessionId: SID });
t(closed >= 4, `A: closeOpenQuestions closed the session's open cards (${closed})`);
t(pendingQuestions().filter((q) => q.sessionId === SID).length === 0, "A: no open card left for the session");
t(!findOpenQuestion("demo", SID, { exclusiveOnly: true }), "A: the exclusive slot is free again");
const rr = recordReply(dec1.reply.question_id, getQuestion(dec1.reply.question_id).token, "late reply", "web");
t(!rr.ok && /closed/i.test(rr.error || ""), "A: a closed card REFUSES a late email reply", JSON.stringify(rr));
const dec4 = await runNotify({ ...base, status: "needs_decision", result: `d4 ${Date.now()}`, question: "fresh?" }, {});
t(!dec4.reply?.reused_existing_question, "A: after the direct reply, a new decision card is FRESH (not blocked by the closed one)");

// explicit close of one card
const qm = newQuestion({ project: "demo", question: "manual", sessionId: SID, kind: "decision" });
t(closeQuestion(qm.id, "manual") && !getQuestion(qm.id) === false && getQuestion(qm.id).closedAt > 0, "close <qid> closes one card");
t(pendingQuestions().every((q) => q.id !== qm.id), "closed card no longer pending");

// R: reminders (use a card that survived the A close above)
const qR = dec4.reply.question_id;
updateQuestion(qR, { emailsSent: 1, lastMailAt: Date.now() }); // just sent -> not due
let rem = await runReminders({ sessionId: SID });
t(rem.sent.every((s) => s.question_id !== qR), "R: a card with a fresh email is NOT reminded before intervalMin");
updateQuestion(qR, { lastMailAt: Date.now() - 31 * 60_000, emailsSent: 1 }); // 31min old -> due (SMTP fails here)
rem = await runReminders({ sessionId: SID });
const s1 = rem.sent.find((s) => s.question_id === qR);
t(s1 && s1.reminder === 2 && s1.ok === false, "R: 31min-old card attempts reminder 2/5 (SMTP failure visible)", JSON.stringify(s1));
t(getQuestion(qR).emailsSent === 1, "R: a FAILED reminder does not burn one of the 5 slots");
t(Date.now() - getQuestion(qR).lastMailAt < 5_000, "R: a failed reminder backs off (lastMailAt moved)");
updateQuestion(qR, { lastMailAt: Date.now() - 31 * 60_000, emailsSent: 5 }); // cap reached
rem = await runReminders({ sessionId: SID });
t(rem.sent.every((s) => s.question_id !== qR), "R: after 5 emails total, NO more reminders");
updateQuestion(qR, { emailsSent: 2 });
const afterOk = await runReminders({ sessionId: SID });
const s3 = afterOk.sent.find((s) => s.question_id === qR);
t(s3 && s3.reminder === 3, "R: lowering the counter resumes reminders at the next number (3/5)", JSON.stringify(s3));
t(rem.intervalMin === 30 && rem.maxTotal === 5, "R: defaults 30min x 5 exposed");

// R2: the reminder policy can be set per level (session > project > global > notify.reminder)
const { setReminder, resolveReminder } = await import("../lib/routes.mjs");
setReminder(CFG_PATH, "global", null, { reminders: 4, intervalMin: 30 });
t(resolveReminder(JSON.parse(fs.readFileSync(CFG_PATH, "utf8")), "demo", SID).reminders === 4, "R2: global policy is readable (4 reminders)");
setReminder(CFG_PATH, "project", "demo", { reminders: 1, intervalMin: 10 });
setReminder(CFG_PATH, "session", SID, { reminders: 0 });
const pr = resolveReminder(JSON.parse(fs.readFileSync(CFG_PATH, "utf8")), "demo", SID);
t(pr.reminders === 0 && pr.source === "session", "R2: the session policy wins over project and global", JSON.stringify(pr));
updateQuestion(qR, { emailsSent: 1, lastMailAt: Date.now() - 4 * 3600_000 });
rem = await runReminders({ sessionId: SID });
t(rem.sent.every((s) => s.question_id !== qR), "R2: reminders 0 at the session level sends no reminder at all");
setReminder(CFG_PATH, "session", SID, null); // unset -> the project policy (1 reminder) applies
const pr2 = resolveReminder(JSON.parse(fs.readFileSync(CFG_PATH, "utf8")), "demo", SID);
t(pr2.reminders === 1 && pr2.intervalMin === 10 && pr2.source === "project", "R2: unsetting falls back to the project policy", JSON.stringify(pr2));
rem = await runReminders({ sessionId: SID });
const s4 = rem.sent.find((s) => s.question_id === qR);
t(s4 && s4.reminder === 2, "R2: the project policy allows exactly one reminder (email 2 of 2)", JSON.stringify(s4));
updateQuestion(qR, { emailsSent: 2 }); // pretend it went out: a failed SMTP attempt does not count
rem = await runReminders({ sessionId: SID });
t(rem.sent.every((s) => s.question_id !== qR), "R2: after that single reminder the project cap is reached");
const bad = setReminder(CFG_PATH, "global", null, { reminders: 999 });
t(!bad.ok && /0..50/.test(bad.error || ""), "R2: an absurd reminder count is refused", JSON.stringify(bad));
const bad2 = setReminder(CFG_PATH, "global", null, { intervalMin: 0 });
t(!bad2.ok && /minutes/.test(bad2.error || ""), "R2: an interval below 1 minute is refused", JSON.stringify(bad2));

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\n== ${ok} ok / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
