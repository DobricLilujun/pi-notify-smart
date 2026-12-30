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
import { isolateStore } from "./fixture.mjs";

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
isolateStore(); // start from nothing: no production path may leak in
process.env.PI_NOTIFY_INBOX = INBOX;
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_RUN_ROOT = SB;
// never inherit a production CARDS_DIR from the developer shell (this machine exports it!)
process.env.PI_NOTIFY_CARDS_DIR = path.join(SB, "cards");
delete process.env.PI_NOTIFY_STORE_POINTER;
delete process.env.PI_NOTIFY_PAUSE;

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
const { getQuestion, pendingQuestions, findOpenQuestion, closeOpenQuestions, closeQuestion, recordReply, updateQuestion, newQuestion, INBOX_PATH, recoverableState, adoptProjectCards } = await import("../lib/inbox.mjs");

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

// Once the human ANSWERS a decision card by email, its thread stays open for appends,
// yet the next completed decision turn MUST NOT be silently swallowed by that old answered card.
{
  const qDec4 = getQuestion(dec4.reply.question_id);
  recordReply(qDec4.id, qDec4.token, "Go ahead with phase 2", "email");
  const decNext = await runNotify({ ...base, status: "needs_decision", result: `phase 2 done ${Date.now()}`, question: "Ready to push?" }, {});
  t(
    !decNext.reply?.reused_existing_question && !decNext.suppressed && decNext.reply?.question_id !== qDec4.id,
    "B2: an already-ANSWERED decision card never swallows the next decision turn",
    JSON.stringify({ r: decNext.reply, s: decNext.suppressed }),
  );
  // Restore qDec4 to unanswered for the reminder test below, and close decNext
  closeQuestion(decNext.reply.question_id, "test cleanup");
  updateQuestion(qDec4.id, { answered: null, answeredAt: null, replyCount: 0 });
}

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

// R3: reminder resends render through the card template with a reminder band (n/maxTotal)
const { htmlCard, normalize } = await import("../lib/card.mjs");
const { loadConfig } = await import("../lib/config.mjs");
const cfgNow = loadConfig();
const plainHtml = htmlCard(normalize({ needs_human: true, project: "demo", result: "r" }, { project: "demo", status: "needs_decision", question: "q?", output: "o" }), cfgNow);
t(plainHtml.includes('data-card="pi-notify-smart"') && !plainHtml.includes('data-band="reminder"'), "R3: non-reminder card carries card wrapper without reminder band");

setReminder(CFG_PATH, "project", "demo", { reminders: 4, intervalMin: 10 }); // maxTotal = 5
updateQuestion(qR, { emailsSent: 1, lastMailAt: Date.now() - 20 * 60_000 });
const captured = [];
const remCard = await runReminders({
  sessionId: SID,
  send: async (msg) => {
    captured.push(msg);
    return { channel: "email", ok: true, messageId: "<fake-rem-card@local>" };
  },
});
const sentRec = remCard.sent.find((s) => s.question_id === qR);
const remMsg = captured[0];
t(sentRec && sentRec.ok === true && sentRec.reminder === 2 && captured.length === 1, "R3: runReminders dispatches reminder 2/5 through send hook", JSON.stringify({ sentRec, n: captured.length }));
t(
  remMsg &&
    /^<!doctype html>/i.test(remMsg.html) &&
    remMsg.html.includes('data-card="pi-notify-smart"') &&
    remMsg.html.includes("border-radius:16px") &&
    remMsg.html.includes("pi-notify-smart ·"),
  "R3: reminder HTML carries the full card wrapper",
  remMsg?.html?.slice(0, 220),
);
t(
  remMsg &&
    remMsg.html.includes('data-band="reminder"') &&
    /REMINDER\s+2\/5/i.test(remMsg.html),
  "R3: reminder HTML carries the reminder band showing 2/5",
  remMsg?.html?.slice(0, 420),
);
t(
  remMsg && remMsg.html.includes('data-kind="reminder"') && remMsg.html.includes('data-tone="reminder"') && remMsg.html.includes("#3F5C8C"),
  "R3: a reminder resend is its OWN family (slate-blue reminder tone), not a re-dyed decision card",
  remMsg?.html?.slice(0, 420),
);
t(
  remMsg &&
    remMsg.html.includes(`#pn:${qR}`) &&
    remMsg.html.includes("fresh?") &&
    remMsg.html.includes("Close this card"),
  "R3: reminder card preserves reply tag, question, and close link",
);

// T: THREE card families - the TONE (not the kind) drives colour, icon and subject
{
  const { toneOf, subjectTitle, buildReminderCard } = await import("../lib/card.mjs");
  const Le = (await import("../lib/card.mjs")).LABELS.en;
  t(
    toneOf("decision") === "action" && toneOf("failure") === "action" && toneOf("halted") === "action" &&
      toneOf("ack") === "reminder" && toneOf("progress") === "reminder" && toneOf("reminder") === "reminder" &&
      toneOf("done") === "done",
    "T: every kind maps to exactly one tone (action / reminder / done)",
  );
  const mk = (kind, over = {}) => htmlCard({ kind, project: "demo", needs_human: kind === "decision", urgency: "normal", time: "now", result: "r", output: "o", ...over }, cfgNow);
  const hAct = mk("decision");
  const hFail = mk("failure");
  const hHalt = mk("halted", { step: "x", elapsed: "1m", baseUrl: "http://x" });
  const hAck = mk("ack", { quote: "q" });
  const hProg = mk("progress", { step: "s", elapsed: "8m" });
  const hRem = buildReminderCard({ id: "q1", kind: "decision", question: "fresh?", project: "demo" }, { n: 2, maxTotal: 5 });
  const hRemHtml = htmlCard(hRem, cfgNow);
  const hDone = mk("done");
  t(
    hAct.includes('data-tone="action"') && hAct.includes("background:#B4232A") &&
      hFail.includes('data-tone="action"') && hFail.includes("background:#B4232A") &&
      hHalt.includes('data-tone="action"') && hHalt.includes("background:#B4232A"),
    "T: decision, failure and halted all render the ACTION family (crimson band)",
  );
  t(
    hAck.includes('data-tone="reminder"') && hAck.includes("background:#3F5C8C") &&
      hProg.includes('data-tone="reminder"') && hProg.includes("background:#3F5C8C") &&
      hRemHtml.includes("background:#3F5C8C"),
    "T: ack, progress and reminder resends all render the REMINDER family (slate-blue band)",
  );
  t(hDone.includes('data-tone="done"') && hDone.includes("background:#2E7D52"), "T: done renders the DONE family (green band)");
  t(
    subjectTitle("decision", Le).startsWith("⚠️ ACTION NEEDED") &&
      subjectTitle("failure", Le).startsWith("⚠️ ACTION NEEDED") &&
      subjectTitle("halted", Le).startsWith("⚠️ ACTION NEEDED"),
    "T: action subjects carry the ACTION NEEDED prefix",
  );
  t(
    subjectTitle("reminder", Le) === "🔔 REMINDER" &&
      subjectTitle("ack", Le).includes("✓") &&
      subjectTitle("progress", Le).includes("⏳"),
    "T: reminder subjects read REMINDER / Got it / STILL WORKING with their icons",
  );
  t(subjectTitle("done", Le) === "✅ Task done", "T: done subject is ✅ Task done");
}

// I: inline verification images - staging caps, dropped reporting, CID rendering
{
  const { stageImages } = await import("../lib/card.mjs");
  const IMGDIR = path.join(SB, "src-images");
  fs.mkdirSync(IMGDIR, { recursive: true });
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex"); // 1x1 png
  for (const n of ["shot-1.png", "plot.PNG", "pic.jpg", "web.webp"]) fs.writeFileSync(path.join(IMGDIR, n), png);
  fs.writeFileSync(path.join(IMGDIR, "notes.txt"), "not an image");
  fs.writeFileSync(path.join(IMGDIR, "huge.png"), Buffer.alloc(2 * 1024 * 1024, 7));
  const cfgImg = { notify: { images: { enabled: true, maxImages: 2, maxMbPerImage: 1.5, maxTotalMb: 3 } } };
  const r1 = stageImages([path.join(IMGDIR, "shot-1.png"), path.join(IMGDIR, "notes.txt"), path.join(IMGDIR, "plot.PNG"), path.join(IMGDIR, "pic.jpg"), path.join(IMGDIR, "huge.png"), path.join(IMGDIR, "missing.png")], { qid: "qIMGTEST", cfg: cfgImg });
  t(
    r1.staged.length === 2 && r1.staged[0].name === "img-1.png" && r1.staged[1].name === "img-2.png" && /plot\.PNG/.test(r1.staged[1].orig),
    "I: images staged with generated names (img-N.ext), originals kept for the caption",
    JSON.stringify(r1.staged),
  );
  t(
    r1.dropped.length === 4 &&
      r1.dropped.some((d) => /limit/.test(d.reason)) &&
      r1.dropped.some((d) => /not an image/.test(d.reason)),
    "I: over-limit and wrong-type drops are reported with their exact reason",
    JSON.stringify(r1.dropped),
  );
  const rHuge = stageImages([path.join(IMGDIR, "huge.png"), path.join(IMGDIR, "missing.png")], { qid: "qIMG2", cfg: cfgImg });
  t(
    rHuge.staged.length === 0 && rHuge.dropped.some((d) => /too large/.test(d.reason)) && rHuge.dropped.some((d) => /not readable/.test(d.reason)),
    "I: oversized and unreadable files are dropped with their exact reason",
    JSON.stringify(rHuge.dropped),
  );
  fs.writeFileSync(path.join(IMGDIR, "big-1.png"), Buffer.alloc(1_400_000, 1));
  fs.writeFileSync(path.join(IMGDIR, "big-2.png"), Buffer.alloc(1_400_000, 2));
  fs.writeFileSync(path.join(IMGDIR, "big-3.png"), Buffer.alloc(1_400_000, 3));
  const rTotal = stageImages(["big-1.png", "big-2.png", "big-3.png"].map((n) => path.join(IMGDIR, n)), { qid: "qIMG3", cfg: { notify: { images: { enabled: true, maxImages: 9, maxMbPerImage: 1.5, maxTotalMb: 3 } } } });
  t(rTotal.staged.length === 2 && rTotal.dropped.some((d) => /total size cap/.test(d.reason)), "I: the total size cap drops the 3rd file and says so", JSON.stringify(rTotal.dropped));
  t(fs.existsSync(path.join(SB, "cards", "qIMGTEST", "img-1.png")), "I: staged copies live under the store cards dir /<qid>/");
  const r2 = stageImages([path.join(IMGDIR, "web.webp")], { qid: null, cfg: { notify: { images: { enabled: true } } } });
  t(r2.staged.length === 1 && r2.staged[0].file.includes(path.join(SB, "cards", "tmp-")), "I: image-only cards (no question) copy into a tmp bucket inside the store");
  const r3 = stageImages([path.join(IMGDIR, "shot-1.png")], { qid: "x", cfg: { notify: { images: { enabled: false } } } });
  t(r3.staged.length === 0 && /disabled/.test(r3.dropped[0].reason), "I: notify.images.enabled=false drops everything, explicitly");
  const imgHtml = htmlCard({ kind: "decision", project: "demo", needs_human: true, urgency: "high", time: "now", result: "r", output: "o", question: "q?", images: r1.staged, imagesDropped: rHuge.dropped.concat(rTotal.dropped), }, cfgNow);
  t(
    imgHtml.includes('<img src="cid:pnimg1"') && imgHtml.includes('<img src="cid:pnimg2"') && imgHtml.includes("shot-1.png") && imgHtml.includes("too large") && imgHtml.includes("Images you need to check"),
    "I: card embeds CID images with captions AND states what was dropped and why",
  );
  t(!htmlCard({ kind: "done", project: "demo", needs_human: false, urgency: "low", time: "now", result: "r", output: "o" }, cfgNow).includes("cid:pnimg"), "I: a card without images is unchanged (no image block)");
}

// --- Stage L: Reminder exhaustion keeps card open & listening up to 2-day TTL, closes on direct Pi reply or expiry ---
{
  const qL = newQuestion({ project: "demo", question: "Still listening after reminders end?", sessionId: "sid-listen", kind: "decision" });
  t(
    qL.ttlMinutes === 2880 && qL.expires - qL.created >= 2879 * 60_000,
    "L: new card defaults to 2-day (2880 min) listening TTL",
    JSON.stringify({ ttl: qL.ttlMinutes, diffMin: Math.round((qL.expires - qL.created) / 60_000) }),
  );
  // Exhaust all 5 reminder emails (5 x 3h = 15h): no more reminders sent, yet card is STILL replyable
  updateQuestion(qL.id, { emailsSent: 5, lastMailAt: Date.now() - 4 * 3600_000 });
  const rAfterMax = await runReminders({ sessionId: "sid-listen", send: async () => ({ ok: true }) });
  t(rAfterMax.sent.length === 0, "L: after 5/5 reminders, no more reminder emails are sent");
  const lateReply = recordReply(qL.id, qL.token, "Yes, go ahead after 20 hours!", "email");
  t(lateReply.ok && lateReply.reply.seq === 1, "L: replying AFTER all reminders finished is still received and recorded", JSON.stringify(lateReply));
  // Direct reply in Pi closes listening immediately
  const closedCount = closeOpenQuestions({ sessionId: "sid-listen" });
  t(closedCount >= 1 && !recordReply(qL.id, qL.token, "Too late", "email").ok, "L: direct Pi reply closes the card and stops listening");
  // After 2 days without reply, the card expires and stops listening
  const qExp = newQuestion({ project: "demo", question: "Expired after 2 days?", sessionId: "sid-exp", kind: "decision" });
  updateQuestion(qExp.id, { expires: Date.now() - 1000 });
  const rExp = recordReply(qExp.id, qExp.token, "After 2 days", "email");
  t(!rExp.ok && /expired/i.test(rExp.error || ""), "L: after 2-day TTL expires, card stops listening cleanly", JSON.stringify(rExp));
  // No "Open Reply Card" button (the human is usually not on the LAN): the mail reply button is the CTA
  const linkCardHtml = htmlCard(
    { kind: "decision", project: "demo", needs_human: true, urgency: "high", time: "now", result: "r", output: "o", question: "Pick one", replyTag: `#pn:${qL.id}`, pageLink: "http://example.local:8790/q/abc?t=xyz", mailto: "mailto:a@b.com" },
    cfgNow,
  );
  t(
    !linkCardHtml.includes("Open Reply Card") && linkCardHtml.includes('href="mailto:a@b.com"'),
    "L: email card has NO Open Reply Card button and uses the mail reply button as the CTA",
  );

  // The one-click reply is a concrete plan: numbered options the human can answer with a digit
  const { buildSuggestedReply } = await import("../lib/card.mjs");
  const sug = buildSuggestedReply({ options: ["Rename the label in Chapter 4", "Rename the label in Chapter 5", "Remove one" ] });
  t(
    sug.startsWith("1. Rename the label in Chapter 4") && sug.includes("2. Rename the label in Chapter 5") && sug.includes("number"),
    "P1: one-click reply numbers the options so the human can answer with a digit",
    sug,
  );
  const sugQ = buildSuggestedReply({ question: "Push commit 159b676 to Overleaf?" }, "fallback");
  t(sugQ === "Yes — go ahead: Push commit 159b676 to Overleaf", "P2: no options -> one concrete instruction derived from the question", sugQ);
  t(buildSuggestedReply({}, "fb") === "fb" && buildSuggestedReply({}) === "Yes — continue as planned.", "P3: neutral fallback when nothing is known");

  // An already-numbered card shows its options as a clickable list too
  const optCardHtml = htmlCard(
    { kind: "decision", project: "demo", needs_human: true, urgency: "normal", time: "now", result: "r", output: "o", question: "Which label?", replyTag: "#pn:opts", options: ["Rename in Ch4", "Rename in Ch5"], mailto: "mailto:a@b.com", attachNote: "you can also attach files (appendices) to your reply" },
    cfgNow,
  );
  t(optCardHtml.includes(">1.</b> Rename in Ch4") && optCardHtml.includes(">2.</b> Rename in Ch5"), "P4: the card lists the numbered options in the body", optCardHtml.slice(optCardHtml.indexOf("Rename in Ch4") - 90, optCardHtml.indexOf("Rename in Ch4") + 30));
  t(optCardHtml.includes("appendices"), "P5: the card tells the human they can attach appendices");

  // The judge's suggested_reply becomes the pre-filled one-click text
  const { normalize } = await import("../lib/card.mjs");
  const nSug = normalize({ needs_human: true, suggested_reply: "1. Push now | 2. Wait for review (reply with the number you want)" }, { project: "demo", result: "r" });
  t(nSug.autoReply === "1. Push now | 2. Wait for review (reply with the number you want)", "P6: the model's suggested_reply becomes the one-click text", nSug.autoReply);
  const nExplicit = normalize({ needs_human: true, suggested_reply: "model idea" }, { project: "demo", result: "r", auto_reply: "human wins" });
  t(nExplicit.autoReply === "human wins", "P7: an explicit auto_reply still beats the model suggestion");

  // Appendix staging: sanitised names, caps reported, and the injected note the agent will read
  const { stageAttachments, attachmentNote, parseMultipart } = await import("../lib/attach.mjs");
  const st = stageAttachments(
    [
      { filename: "../../etc/passwd", content: Buffer.from("patch diff") },
      { filename: "plot.pdf", content: Buffer.from("pdf bytes") },
    ],
    { qid: "qAPX", cfg: cfgNow },
  );
  t(
    st.staged.length === 2 &&
      st.staged.every((a) => a.file.includes(path.join("attachments", "qAPX")) && !a.file.includes("..") && fs.existsSync(a.file)),
    "P8: appendices are stored under attachments/<qid>/ with traversal-proof names",
    JSON.stringify(st.staged.map((a) => a.file)),
  );
  t(/^APPENDICES attached by the human/.test(attachmentNote(st.staged)) && attachmentNote(st.staged).includes(st.staged[0].file), "P9: attachmentNote hands the agent the readable paths", attachmentNote(st.staged));
  t(attachmentNote([]) === null, "P10: no appendix -> no note");
  const many = stageAttachments(Array.from({ length: 9 }, (_, i) => ({ filename: `f${i}.txt`, content: Buffer.from("x") })), { qid: "qAPX2", cfg: cfgNow });
  t(many.staged.length === 5 && many.dropped.every((d) => /limit/.test(d.reason)), "P11: too many appendices are dropped with their reason", JSON.stringify(many.dropped[0]));
  const mp = parseMultipart(
    Buffer.from(`--X\r\nContent-Disposition: form-data; name="msg"\r\n\r\nhello\r\n--X\r\nContent-Disposition: form-data; name="appendix"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nBODY\r\n--X--\r\n`),
    "multipart/form-data; boundary=X",
  );
  t(mp.fields.msg === "hello" && mp.files.length === 1 && mp.files[0].filename === "a.txt" && mp.files[0].content.toString() === "BODY", "P12: multipart form fields and files parse correctly", JSON.stringify({ f: mp.fields, n: mp.files.length }));
}

// --- Stage M: Markdown rendering in email cards (tables, code blocks, lists, links, XSS-safe) ---
{
  const mdSample = [
    "## Summary",
    "",
    "| Check | Status | Count |",
    "| :--- | :---: | ---: |",
    "| Unit tests | **PASS** | `496` |",
    "| Audit | *ok* | 54 |",
    "",
    "- First item with [docs](https://example.com) and [bad](javascript:alert(1))",
    "- Raw `<script>alert(1)</script>` must stay escaped",
    "",
    "```js",
    "const x = 1 < 2;",
    "```",
  ].join("\n");
  const mdCardHtml = htmlCard(
    { kind: "done", project: "demo", needs_human: false, urgency: "low", time: "now", result: mdSample, output: mdSample },
    cfgNow,
  );
  t(
    mdCardHtml.includes("<table") &&
      mdCardHtml.includes("<th ") &&
      mdCardHtml.includes("Unit tests") &&
      mdCardHtml.includes("<strong>PASS</strong>") &&
      mdCardHtml.includes("text-align:center") &&
      mdCardHtml.includes("text-align:right"),
    "M: Markdown table renders as styled HTML table with column alignments",
  );
  t(
    mdCardHtml.includes("<pre ") &&
      mdCardHtml.includes("const x = 1 &lt; 2;") &&
      mdCardHtml.includes("<ul ") &&
      mdCardHtml.includes('href="https://example.com"'),
    "M: fenced code block, bullet list, and https link render cleanly",
  );
  t(
    !mdCardHtml.includes("<script>") &&
      mdCardHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;") &&
      !mdCardHtml.includes('href="javascript:'),
    "M: raw HTML and javascript: links are safely escaped/blocked",
  );
}

// --- Stage N: Crash persistence & recovery (atomic write + .bak fallback + session adopt) ---
{
  const qC = newQuestion({ project: "crash-proj", question: "Survive a crash?", sessionId: "sid-dead", kind: "decision" });
  const rC = recordReply(qC.id, qC.token, "Resume after crash!", "email");
  t(rC.ok, "N: reply recorded on open card before simulated crash");
  // A subsequent write advances inbox.json.bak so it contains both qC and rC
  updateQuestion(qC.id, { lastMailAt: Date.now() });
  // Simulate mid-write truncation/corruption of inbox.json during a sudden crash
  t(fs.existsSync(`${INBOX_PATH}.bak`), "N: atomic write keeps a valid inbox.json.bak backup");
  fs.writeFileSync(INBOX_PATH, "{truncated-by-crash");
  const recoveredQ = getQuestion(qC.id);
  t(
    recoveredQ && recoveredQ.id === qC.id && recoveredQ.project === "crash-proj",
    "N: truncated/corrupted inbox.json automatically recovers from inbox.json.bak",
    JSON.stringify(recoveredQ),
  );
  // Inspect recoverable state from a brand-new session in the same project
  const recBefore = recoverableState({ sessionId: "sid-new", project: "crash-proj" });
  t(
    recBefore.projectCards.some((q) => q.id === qC.id) && recBefore.projectReplies.some((r) => r.questionId === qC.id),
    "N: new session sees open card & unclaimed reply from crashed session in same project",
    JSON.stringify({ pc: recBefore.projectCards.length, pr: recBefore.projectReplies.length }),
  );
  // Adopt crashed session's open cards & unclaimed replies into the new session
  const ad = adoptProjectCards("crash-proj", "sid-new");
  const recAfter = recoverableState({ sessionId: "sid-new", project: "crash-proj" });
  t(
    ad.ok && ad.cards >= 1 && ad.replies >= 1 && recAfter.ownCards.some((q) => q.id === qC.id) && recAfter.ownReplies.some((r) => r.questionId === qC.id),
    "N: adoptProjectCards transfers open cards & pending replies to the new session",
    JSON.stringify({ ad, ownC: recAfter.ownCards.length, ownR: recAfter.ownReplies.length }),
  );
}

// --- Stage O: Anti-blocking hardening (delivery-only dedupe/cooldown, session isolation, LLM budget) ---
{
  const { alreadyNotified, dedupeKey } = await import("../lib/notify.mjs");
  const { llmJson } = await import("../lib/llm.mjs");

  // 1) Failed SMTP delivery must NOT mark dedupe or cooldown: an immediate retry must succeed
  const retryPayload = { project: "demo", session_id: SID, task_goal: "retry test", result: `retry-body-${Date.now()}`, status: "done" };
  const failRes = await runNotify(retryPayload, { sendEmail: async () => ({ channel: "email", ok: false, error: "SMTP temporary outage" }) });
  t(
    failRes.delivered.length === 0 && !alreadyNotified(dedupeKey(retryPayload)),
    "O1: failed SMTP delivery does NOT trigger dedupe lock (retry stays allowed)",
    JSON.stringify({ delivered: failRes.delivered, dup: alreadyNotified(dedupeKey(retryPayload)) }),
  );
  const okRes = await runNotify(retryPayload, { sendEmail: async () => ({ channel: "email", ok: true, messageId: "<ok@test>" }) });
  t(
    okRes.delivered.includes("email") && alreadyNotified(dedupeKey(retryPayload)),
    "O2: immediate retry after SMTP failure succeeds and THEN records dedupe",
    JSON.stringify({ delivered: okRes.delivered, dup: alreadyNotified(dedupeKey(retryPayload)) }),
  );
  closeQuestion(failRes.reply?.question_id, "test cleanup");
  closeQuestion(okRes.reply?.question_id, "test cleanup");

  // 2) An unowned (sessionId=null, e.g. MCP) open decision card must NEVER block a named session
  const qMcp = newQuestion({ project: "demo", question: "MCP unowned open card", sessionId: null, kind: "decision" });
  closeOpenQuestions({ sessionId: SID });
  const namedDec = await runNotify(
    { project: "demo", session_id: SID, task_goal: "named session", result: `named-${Date.now()}`, status: "needs_decision", question: "Named session decision?" },
    { sendEmail: async () => ({ channel: "email", ok: true, messageId: "<named@test>" }) },
  );
  t(
    !namedDec.reply?.reused_existing_question && namedDec.reply?.question_id !== qMcp.id && namedDec.delivered.includes("email"),
    "O3: unowned (sessionId=null) MCP decision card never blocks a named session",
    JSON.stringify({ reused: namedDec.reply?.reused_existing_question, qid: namedDec.reply?.question_id, mcpId: qMcp.id, delivered: namedDec.delivered }),
  );
  closeQuestion(qMcp.id, "test cleanup");
  closeQuestion(namedDec.reply?.question_id, "test cleanup");

  // 3) LLM: bounded budget (seconds, not minutes), one attempt per endpoint, never a lost card
  t(cfgNow.llm?.totalBudgetMs === 12000 && cfgNow.llm?.maxTokens === 400, "O4: the judge runs on a short hard budget (12s overall, 400 tokens out)", JSON.stringify(cfgNow.llm));
  let calls500 = 0;
  const dead = [{ provider: "dead", model: "m", baseUrl: "http://x.invalid/v1", apiKey: "" }];
  const t500 = Date.now();
  const r500 = await llmJson({
    system: "s",
    user: "u",
    candidates: dead,
    cfg: { llm: { timeoutMs: 2000, totalBudgetMs: 3000 } },
    fetchImpl: async () => {
      calls500++;
      return { ok: false, status: 500, text: async () => "upstream error" };
    },
  });
  t(
    calls500 === 1 && r500.parsed === null && Date.now() - t500 < 3000,
    "O5: HTTP 500 is retried only once per endpoint (plain retry only on 400/422) and the budget holds",
    JSON.stringify({ calls500, ms: Date.now() - t500 }),
  );
  // a notification whose judge is dead must STILL be delivered
  const hung = await runNotify(
    { project: "demo", session_id: SID, task_goal: "hung judge", result: `Should I ship it? ${Date.now()}`, status: "needs_decision" },
    { sendEmail: async () => ({ channel: "email", ok: true, messageId: "<hung@test>" }) },
  );
  t(
    hung.delivered.includes("email") && hung.card?.degraded === true && /ship it/.test(hung.card?.question || ""),
    "O8: a hung/dead judge still delivers the card, carrying the agent's own question",
    JSON.stringify({ delivered: hung.delivered, q: hung.card?.question, deg: hung.card?.degraded }),
  );
  closeQuestion(hung.reply?.question_id, "test cleanup");

  // 3b) A text-only reader gets the same numbered choices, one per line
  {
    let mail = null;
    const rTxt = await runNotify(
      { project: "demo", session_id: SID, task_goal: "text part", result: `Should I deploy now? ${Date.now()}`, status: "needs_decision", question: "Deploy now?", options: ["1. Ship it", "2. Hold off", "Roll it back"], force: true },
      { sendEmail: async (m) => { mail = m; return { channel: "email", ok: true, messageId: "<txt@test>" }; } },
    );
    const text = mail?.text || "";
    t(/^Options:\n {2}1\. Ship it\n {2}2\. Hold off\n {2}3\. Roll it back\n/m.test(text), "the plain-text mail lists the options one per line, indented and numbered", JSON.stringify(text.slice(0, 240)));
    t(/reply with the number/.test(text), "and says you can answer with a number");
    t((mail?.html || "").split("text-indent:-28px").length - 1 === 3, "the HTML card shows the same three options with a hanging indent", String((mail?.html || "").split("text-indent:-28px").length - 1));
    closeQuestion(rTxt.reply?.question_id, "test cleanup");
  }

  // 4) "Task done" (kind="done") cards NEVER send reminder emails, and replying to a newer card
  // supersedes/closes older unanswered cards of the same session
  const qDoneOld = newQuestion({ project: "demo", question: "Task done", sessionId: "sid-sup", kind: "done" });
  updateQuestion(qDoneOld.id, { lastMailAt: Date.now() - 4 * 3600_000, emailsSent: 1 });
  const rDoneRem = await runReminders({ sessionId: "sid-sup", send: async () => ({ ok: true }) });
  t(rDoneRem.sent.length === 0, "O6: informational kind='done' cards NEVER send reminder emails", JSON.stringify(rDoneRem.sent));

  const qDecOld = newQuestion({ project: "demo", question: "Old decision", sessionId: "sid-sup", kind: "decision" });
  const qDecNew = newQuestion({ project: "demo", question: "New decision", sessionId: "sid-sup", kind: "decision" });
  updateQuestion(qDecOld.id, { created: qDecNew.created - 60_000 });
  recordReply(qDecNew.id, qDecNew.token, "Proceed with new decision", "email");
  t(
    !!getQuestion(qDecOld.id)?.closedAt && !!getQuestion(qDoneOld.id)?.closedAt && !getQuestion(qDecNew.id)?.closedAt,
    "O7: replying to a newer card automatically closes older unanswered cards of the same session",
    JSON.stringify({ oldDec: getQuestion(qDecOld.id)?.closedReason, oldDone: getQuestion(qDoneOld.id)?.closedReason }),
  );
  closeOpenQuestions({ sessionId: "sid-sup" });
}

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\n== ${ok} ok / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
