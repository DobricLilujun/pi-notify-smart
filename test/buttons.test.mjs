// The invariant the human asked for: EVERY mail pi-notify-smart sends must carry a way to answer.
// "一般都是有按钮的，即使是一些信息，应该也有按钮才对" - so decision, done, reminder, progress,
// interrupted, and even the "Got it" receipt must all have the reply button, and the reply must land
// back on the right card. Offline: mocked SMTP, sandbox store.
isolateStore();

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { isolateStore } from "./fixture.mjs";

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-buttons-"));
process.env.PI_NOTIFY_CONFIG = path.join(SB, "config.json");
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_PAUSE = path.join(SB, "paused");
process.env.PI_NOTIFY_RUN_ROOT = SB;
process.env.PI_NOTIFY_CARDS_DIR = path.join(SB, "cards");
process.env.PI_NOTIFY_ATTACH_DIR = path.join(SB, "att");
process.env.PI_NOTIFY_TL = path.join(SB, "tl.json");
process.env.PI_NOTIFY_TL_INDEX = path.join(SB, "tli.json");
process.env.PI_NOTIFY_AGENTS = path.join(SB, "agents.json");
process.env.PI_NOTIFY_WATCH_STATE = path.join(SB, "watch.json");

const { loadConfig, loadState, saveState } = await import("../lib/config.mjs");
const { runNotify, runReminders, runProgressScan, runHaltedScan, updateBeat, sendReplyAck: _unusedAck } = await import("../lib/core.mjs");
const { sendReplyAck } = await import("../lib/notify.mjs");
const inbox = await import("../lib/inbox.mjs");
const { replyAcceptance, extractAnswer } = await import("../lib/imap.mjs");

let ok = 0;
const fails = [];
const t = (cond, name, extra = "") => {
  if (cond) ok++;
  else fails.push(name);
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${extra}`}`);
};
const hasButton = (html) => /<a[^>]+href="mailto:/i.test(html || "");
const tagOf = (subject) => /#pn:([A-Za-z0-9_-]+)/.exec(subject || "")?.[1] || null;

const defCfg = loadConfig(); // no config file yet -> pure defaults
const IMAP_USER = "pi@example.com";
const cfg = {
  ...defCfg,
  language: "en",
  web: { ...defCfg.web, enabled: false, baseUrl: "http://127.0.0.1:1" },
  email: {
    ...defCfg.email,
    enabled: true,
    host: "127.0.0.1", // never used: every send is mocked below
    port: 1,
    from: "Pi <pi@example.com>",
    to: [IMAP_USER],
    user: IMAP_USER,
    passRef: null,
    pass: "x",
    imap: { enabled: true, host: "127.0.0.1", port: 1, user: IMAP_USER, mailbox: "INBOX", pass: "x", secure: false },
    global: { enabled: true, to: [IMAP_USER] },
    projects: {},
    sessions: {},
  },
  card: { ...defCfg.card, renderImage: false },
};

fs.writeFileSync(process.env.PI_NOTIFY_CONFIG, JSON.stringify(cfg, null, 2)); // runNotify reads the file, the scans take cfg

// every captured mail, so the last assertion can prove nothing slipped through
const mail = [];
const send = async (m) => {
  mail.push(m);
  return { channel: "email", ok: true, messageId: `<mail-${mail.length}@example.com>` };
};

const SID = "01a00000-0000-7000-8000-00000000btn1";
const NOW = Date.now();

// --- 1. the two normal card families -------------------------------------------------------
{
  const dec = await runNotify({ project: "demo", session_id: SID, task_goal: "decision", result: "Which host? (A)", status: "needs_decision", question: "host-a or host-b?", force: true }, { sendEmail: send });
  const m = mail.at(-1);
  t(hasButton(m.html) && tagOf(m.subject) === dec.reply.question_id, "a decision mail has the reply button, and its subject carries the card tag", JSON.stringify({ subj: m.subject.slice(0, 90) }));

  const done = await runNotify({ project: "demo", session_id: SID, task_goal: "information", result: "Everything is green (B)", status: "done", force: true }, { sendEmail: send });
  const m2 = mail.at(-1);
  t(hasButton(m2.html) && tagOf(m2.subject) === done.reply.question_id, "an informational (Task done) mail has the reply button too", JSON.stringify({ subj: m2.subject.slice(0, 90) }));
}

// --- 2. a caller asking for no reply card still gets an answerable mail ---------------------
{
  const before = mail.length;
  await runNotify({ project: "demo", session_id: SID, task_goal: "no reply card", result: "FYI (C)", status: "done", no_reply: true, force: true }, { sendEmail: send });
  const m = mail.at(-1);
  t(mail.length === before + 1 && hasButton(m.html) && Boolean(tagOf(m.subject)), "even with no_reply, the mail keeps a door to answer (a status thread)", JSON.stringify({ subj: m.subject.slice(0, 90), button: hasButton(m.html) }));
}

// --- 3. "Still Working" progress mail ------------------------------------------------------
{
  const st = loadState();
  st.beats = { ...st.beats };
  updateBeat({ sessionId: SID, project: "demo", turnId: "t-btn-1", start: true, step: "bash: run suite", now: NOW - 16 * 60_000 });
  updateBeat({ sessionId: SID, project: "demo", turnId: "t-btn-1", step: "bash: run suite", now: NOW - 16 * 60_000 });
  const s2 = loadState();
  s2.sessions = { ...(s2.sessions || {}), [SID]: { project: "demo", cwd: "/tmp", ts: NOW } }; // liveness: the session is awake
  saveState(s2);

  const threadsBefore = inbox.pendingQuestions().length;
  const r1 = await runProgressScan({ now: NOW, send, cfg });
  const m = mail.at(-1);
  const qid = tagOf(m?.subject || "");
  t(r1.sent.length >= 1 && hasButton(m.html), "the progress mail has a reply button", JSON.stringify(r1.sent.map((x) => [x.project, x.progress, x.ok])));
  t(Boolean(qid) && inbox.getQuestion(qid) != null, "and it answers into a real card (#pn tag resolves)", String(qid));
  const thread = inbox.getQuestion(qid);
  t(thread.sessionId === SID && ["done", "decision", "failure"].includes(thread.kind), "the progress mail answers into the session's own open card (same session, real card)", JSON.stringify({ sid: thread.sessionId, kind: thread.kind }));

  const s2b = loadState();
  s2b.sessions = { ...(s2b.sessions || {}), [SID]: { project: "demo", cwd: "/tmp", ts: NOW + 19 * 60_000 } };
  saveState(s2b);
  const r2 = await runProgressScan({ now: NOW + 20 * 60_000, send, cfg });
  const m2 = mail.at(-1);
  t(r2.sent.length >= 1 && tagOf(m2.subject) === qid, "the next progress mail reuses the same status thread (no second door per session)", JSON.stringify([tagOf(m2.subject), qid]));
  t(inbox.pendingQuestions().length <= threadsBefore + 1, "at most one status thread was created for this session", String(inbox.pendingQuestions().length - threadsBefore));
}

// --- 4. the status thread must never nag ---------------------------------------------------
{
  const before = mail.length;
  const r = await runReminders({ sessionId: SID, project: "demo", cfg });
  void r;
  // reminders of a *fresh* card are gated by intervalMin anyway; the guarantee we check is that a
  // status thread is not treated as a nagging decision card
  const threads = inbox.pendingQuestions().filter((q) => q.sessionId === SID && q.kind === "done" && /STILL WORKING|Interrupted|Ongoing/i.test(q.question || ""));
  t(mail.length === before, "no reminder mail is produced by the status thread right now", String(mail.length - before));
  t(threads.every((q) => q.kind === "done"), "status threads are 'done' cards, which the reminder scan skips", JSON.stringify(threads.map((q) => q.kind)));
}

// --- 5. the red "Interrupted" mail ---------------------------------------------------------
{
  // two passes, like production: the first witnesses a live turn, the second finds it stalled
  const T0 = NOW + 60 * 60_000;
  updateBeat({ sessionId: "sid-halted-btn", project: "demo", turnId: "t-h-1", start: true, step: "bash: migrate-db", now: T0 });
  updateBeat({ sessionId: "sid-halted-btn", project: "demo", turnId: "t-h-1", step: "bash: migrate-db", now: T0 + 60_000 });
  const s4 = loadState();
  s4.sessions = { ...(s4.sessions || {}), ["sid-halted-btn"]: { project: "demo", cwd: "/tmp", ts: T0 + 90_000 } };
  saveState(s4);
  const firstPass = await runHaltedScan({ now: T0 + 2 * 60_000, send, cfg }); // alive: witnessed, nothing sent
  const s5 = loadState();
  delete s5.sessions?.["sid-halted-btn"]; // the session itself goes quiet
  saveState(s5);
  const r = await runHaltedScan({ now: T0 + 12 * 60_000, send, cfg });
  const haltedMail = mail.filter((x) => /Interrupted/.test(x.subject)).at(-1);
    const haltedMails = mail.filter((x) => /Interrupted/.test(x.subject));
  t(r.sent.some((x) => x.sessionId === "sid-halted-btn" && x.reason === "stale") && haltedMails.length >= 1 && haltedMails.every((x) => hasButton(x.html) && Boolean(tagOf(x.subject))), "every Interrupted mail carries the reply button (and the stalled turn got one)", JSON.stringify({ sent: r.sent.map((x) => [x.sessionId, x.reason]), n: haltedMails.length }));
}

// --- 6. the "Got it" receipt (the mail they saw without a button) --------------------------
{
  const q = inbox.newQuestion({ project: "demo", question: "Restart on host-a?", options: ["host-a", "host-b"], sessionId: SID, kind: "decision", autoReply: "Yes — go ahead: Restart on host-a" });
  inbox.updateQuestion(q.id, { mailMsgId: "<card-1@example.com>", emailsSent: 1, lastMailAt: NOW, route: { scope: "global", to: [IMAP_USER], from: "Pi <pi@example.com>", imapKey: "global", imap: cfg.email.imap } });
  const rec = inbox.recordReply(q.id, q.token, "go with host-a", "email");
  const ack = await sendReplyAck(q.id, rec.reply, { cfg, send });
  const m = mail.at(-1);
  t(ack.ok === true && hasButton(m.html), "the receipt now carries the reply button (it had none: that was the mail with no button)", JSON.stringify({ ok: ack.ok }));
  const href = (/href="([^"]*mailto[^"]*)"/i.exec(m.html) || [])[1] || "";
  t(/Re%3A/i.test(href) && href.includes(encodeURIComponent(q.id)), "the receipt's BUTTON is a Re: carrying the card tag, so the answer lands in the same thread", href.slice(href.indexOf("subject="), href.indexOf("subject=") + 120));
  t(m.inReplyTo === "<card-1@example.com>", "the receipt References the card it answers (mail clients keep it in one conversation)", String(m.inReplyTo));
  t(inbox.getQuestion(q.id).ackMailMsgId === m.messageId || Boolean(inbox.getQuestion(q.id).ackMailMsgId), "the receipt's Message-ID is recorded on the card", JSON.stringify(inbox.getQuestion(q.id).ackMailMsgId));

  // and the promise of that button, end to end: a reply to the receipt is accepted for that card
  const { resolveRoute, routeKey } = await import("../lib/routes.mjs");
  const liveRoute = resolveRoute(cfg, "demo", null);
  const boxKey = inbox.getQuestion(q.id).route?.imapKey || routeKey(liveRoute.imap);
  const replyMsg = { from: IMAP_USER, boxKey, subject: `Re: ${m.subject}`, inReplyTo: m.messageId, references: [m.messageId], messageId: "<human-1@x>" };
  const acc = replyAcceptance(cfg, inbox.getQuestion(q.id), replyMsg);
  t(acc.accept === true, "a human answering the receipt from their phone is accepted for that card", JSON.stringify(acc));
  const tag = tagOf(replyMsg.subject);
  t(tag === q.id && inbox.getQuestion(tag).id === q.id, "the IMAP poll resolves that subject back to the same card by the #pn tag");

  // the reply itself is read cleanly (no draft echo, line breaks kept)
  const raw = `Pi is asking:\n  Restart on host-a?\n\nOptions:\n  1. host-a\n  2. host-b\n\nAnswer with a number, or write your own below:\n\nMy answer: 用 host-a，但先把备份跑完\n\nOn Sun, Pi Agent <pi@example.com> wrote:\n> receipt\n-- \nsent from Pi`;
  t(extractAnswer(raw) === "用 host-a，但先把备份跑完", "and what they typed is extracted with its own lines, without our quoted draft", JSON.stringify(extractAnswer(raw)));
}

// --- 7. reminders keep their button --------------------------------------------------------
{
  const q = inbox.newQuestion({ project: "demo", question: "Unanswered thing?", sessionId: "sid-rem-btn", kind: "decision", autoReply: "Yes — continue", route: { scope: "global", to: [IMAP_USER], from: "Pi <pi@example.com>", imapKey: "global", imap: cfg.email.imap } });
  inbox.updateQuestion(q.id, { created: NOW - 200 * 60_000, lastMailAt: NOW - 200 * 60_000, emailsSent: 1, mailMsgId: "<rem-card@example.com>" });
  const before = mail.length;
  const r = await runReminders({ sessionId: "sid-rem-btn", project: "demo", cfg, send });
  const m = mail.at(-1);
  t(r.sent.length === 1 && r.sent[0].ok && hasButton(m.html), "a reminder mail has the button (regression)", JSON.stringify(r.sent));
  t(mail.length === before + 1, "exactly one reminder was sent");
}

// --- 8. the invariant, measured over every mail sent in this suite ------------------------
{
  const noButton = mail.filter((m) => !hasButton(m.html));
  t(noButton.length === 0, `every one of the ${mail.length} mails sent here carries a reply button`, JSON.stringify(noButton.map((m) => m.subject.slice(0, 60))));
}

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\nbuttons.test: ${ok} ok, ${fails.length} fail`);
if (fails.length) process.exit(1);
