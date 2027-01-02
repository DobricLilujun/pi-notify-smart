// Email reply acceptance rules (security: who is allowed to answer what)
// SANDBOX FIRST: inbox.mjs freezes its paths at import time -> set the env BEFORE importing project code
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-reply-"));
import { isolateStore } from "./fixture.mjs";
isolateStore(); // start from nothing: no production path may leak in
process.env.PI_NOTIFY_CONFIG = path.join(SB, "config.json");
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_PAUSE = path.join(SB, "paused");
process.env.PI_NOTIFY_RUN_ROOT = SB;
// never inherit a production CARDS_DIR from the developer shell (this machine exports it!)
process.env.PI_NOTIFY_CARDS_DIR = path.join(SB, "cards");
const { replyAcceptance } = await import("../lib/imap.mjs");
const cfg = { email: { projects: { p1: { to: ["bob@x.com"] } }, global: { enabled: true, to: ["carol@x.com"] } } };
const BOX = "imap.gmail.com:993:me@example.com:INBOX";
let ok = 0,
  fail = 0;
const t = (cond, label, extra = "") => (cond ? (ok++, console.log("  ok   " + label)) : (fail++, console.log(`  FAIL ${label} ${extra}`)));

const qSession = { id: "a", project: "demo", sessionId: "sid-1", mailMsgId: "<m1>", route: { scope: "session", to: ["alice@x.com"], imapKey: BOX } };
const base = { from: "alice@x.com", boxKey: BOX, subject: "Re: x #pn:a", inReplyTo: "<m1>", references: [], messageId: "<r1>" };
t(replyAcceptance(cfg, qSession, base).accept, "reply from the session level address is accepted");
t(!replyAcceptance(cfg, qSession, { ...base, from: "bob@x.com" }).accept, "reply from ANOTHER level address is REFUSED", JSON.stringify(replyAcceptance(cfg, qSession, { ...base, from: "bob@x.com" })));
t(!replyAcceptance(cfg, qSession, { ...base, boxKey: "imap.other.com:993:alice@x.com:INBOX" }).accept, "reply arriving in another mailbox -> refused");
t(!replyAcceptance(cfg, qSession, { ...base, messageId: "<m1>" }).accept, "our own notification is ignored");
t(!replyAcceptance(cfg, qSession, { ...base, subject: "x #pn:a", inReplyTo: null }).accept, "message with neither In-Reply-To nor Re: is ignored");
t(replyAcceptance(cfg, qSession, { ...base, subject: "Re: x #pn:a", inReplyTo: null, references: ["<m1>"] }).accept, "References are enough");

// A receipt is itself a threaded message, sometimes from the same authorized mailbox.
const { LABELS, subjectTitle } = await import("../lib/card.mjs");
const qThread = { ...qSession, ackMailMsgId: "<ack-latest>", reminderMailMsgId: "<reminder>" };
for (const lang of ["en", "zh"]) {
  const subject = `[pi-notify-smart] ${subjectTitle("ack", LABELS[lang])} · demo #pn:a`;
  t(!replyAcceptance(cfg, qThread, { ...base, subject, messageId: "<ack-older>", references: ["<m1>"] }).accept,
    `${lang}: an older unmarked receipt with References cannot start another acknowledgment`);
  t(replyAcceptance(cfg, qThread, { ...base, subject: `Re: ${subject}`, inReplyTo: "<ack-latest>" }).accept,
    `${lang}: genuine replies to the same receipt still work`);
}
t(!replyAcceptance(cfg, qThread, { ...base, messageId: "<ack-latest>" }).accept, "known receipt ID is rejected even with a reply subject");
t(!replyAcceptance(cfg, qThread, { ...base, autoSubmitted: "auto-generated" }).accept, "marked outgoing mail is not accepted as a reply");
t(replyAcceptance(cfg, qThread, { ...base, subject: "x #pn:a", inReplyTo: "<ack-latest>", autoSubmitted: "no" }).accept,
  "a human reply recognized via the receipt Message-ID still works without Re:");

const qProject = { id: "b", project: "p1", sessionId: "sid-9", mailMsgId: "<m2>", route: { scope: "project", to: ["bob@x.com"], imapKey: BOX } };
t(replyAcceptance(cfg, qProject, { ...base, from: "bob@x.com", inReplyTo: "<m2>", subject: "Re: y #pn:b" }).accept, "project level: the project address is accepted");
t(!replyAcceptance(cfg, qProject, { ...base, from: "alice@x.com", inReplyTo: "<m2>" }).accept, "project level: another session address is refused");

const legacy = { id: "c", project: "p1", sessionId: null, mailMsgId: "<m3>" }; // question with no routing trace
t(replyAcceptance(cfg, legacy, { ...base, from: "bob@x.com", inReplyTo: "<m3>", subject: "Re: z #pn:c", allowedFrom: ["bob@x.com"] }).accept, "legacy question: falls back to the project + mailbox");

// FROZEN: a question's routing must never be replaced by the current routing
const { newQuestion, updateQuestion, getQuestion, recordReply, PAUSE_PATH } = await import("../lib/inbox.mjs");
const { loadConfig } = await import("../lib/config.mjs");
const { resolveAck } = await import("../lib/routes.mjs");
const { sendReplyAck } = await import("../lib/notify.mjs");
const q0 = newQuestion({
  project: "demo",
  question: "t",
  route: { scope: "session", to: ["alice@x.com"], from: "Pi <alice@x.com>", account: null, imap: { enabled: true, host: "imap.gmail.com", port: 993, user: "me@example.com", mailbox: "INBOX", pass: "x" } },
});
updateQuestion(q0.id, {
  note: "refreshed",
  route: { scope: "global", to: ["carol@x.com"], imap: { enabled: true, host: "imap.gmail.com", port: 993, user: "me@example.com", mailbox: "INBOX", pass: "x" } },
});
const frozen = getQuestion(q0.id);
t(frozen.route.scope === "session" && frozen.route.to[0] === "alice@x.com" && frozen.note === "refreshed", "the question route stays FROZEN (its text does get refreshed)", JSON.stringify(frozen.route));
t(!replyAcceptance(cfg, frozen, { from: "carol@x.com", boxKey: BOX, subject: `Re: t #pn:${q0.id}`, inReplyTo: frozen.mailMsgId || "<m>", references: [], messageId: "<r>" }).accept, "the address of a level broadened later stays refused");

// --- Stage B: config defaults + per-level ack policy + ack receipt card ---
const defCfg = loadConfig();
t(
  defCfg.notify?.ack?.enabled === true &&
    defCfg.notify?.ack?.throttleSec === 45 &&
    defCfg.notify?.progress?.enabled === true &&
    defCfg.notify?.progress?.firstMin === 15 &&
    defCfg.notify?.progress?.everyMin === 15 &&
    defCfg.notify?.progress?.maxCards === 4 &&
    defCfg.notify?.reminder?.intervalMin === 180 &&
    defCfg.web?.ttlMinutes === 2880 &&
    defCfg.notify?.halted?.enabled === true &&
    defCfg.notify?.halted?.afterMin === 4,
  "config defaults include notify.ack, notify.progress (15m), reminder (180m), ttl (2d), and notify.halted",
  JSON.stringify({ notify: defCfg.notify, ttl: defCfg.web?.ttlMinutes }),
);

const ackLevelCfg = {
  ...defCfg,
  email: {
    ...defCfg.email,
    enabled: true,
    from: "Pi <me@example.com>",
    host: "smtp.example.com",
    projects: { demo: { to: ["bob@x.com"] } },
    sessions: { "sid-mute": { ack: { enabled: false } } },
    global: { enabled: true, to: ["carol@x.com"] },
  },
};
t(resolveAck(ackLevelCfg, "demo", "sid-mute").enabled === false && resolveAck(ackLevelCfg, "demo", "sid-mute").source === "session", "session level can mute ack without touching global");
t(resolveAck(ackLevelCfg, "demo", "sid-other").enabled === true && resolveAck(ackLevelCfg, "demo", "sid-other").throttleSec === 45, "other sessions keep global/default ack policy");

// 1) One receipt for a recorded reply, sent to the original card's frozen route & receivers
const sentAcks = [];
const mockSend = async (msg, _c, route) => {
  sentAcks.push({ msg, route });
  return { channel: "email", ok: true, messageId: `<ack-${sentAcks.length}@local>` };
};
const t0 = 1_750_000_000_000;
const r1 = recordReply(q0.id, q0.token, "Ship plan B and keep rollback", "email");
const ack1 = await sendReplyAck(q0.id, r1.reply, { cfg: ackLevelCfg, send: mockSend, now: () => t0 });
t(ack1.ok === true && sentAcks.length === 1, "one ack receipt is sent for a recorded reply", JSON.stringify(ack1));
t(
  sentAcks[0]?.route?.scope === "session" &&
    sentAcks[0]?.route?.to?.length === 1 &&
    sentAcks[0]?.route?.to[0] === "alice@x.com",
  "ack receipt goes to the same route and receivers as the original card",
  JSON.stringify(sentAcks[0]?.route),
);
t(
  sentAcks[0]?.msg?.html.includes('data-card="pi-notify-smart"') &&
    sentAcks[0]?.msg?.html.includes('data-kind="ack"') &&
    sentAcks[0]?.msg?.html.includes("Got it") &&
    sentAcks[0]?.msg?.html.includes('src="cid:pnmascot"') &&
    (sentAcks[0]?.msg?.images || []).some((im) => im.cid === "pnmascot" && /mascot-working\.gif$/.test(im.name)) &&
    sentAcks[0]?.msg?.html.includes("Ship plan B and keep rollback") &&
    sentAcks[0]?.msg?.html.includes(`#pn:${q0.id}`) &&
    sentAcks[0]?.msg?.html.includes("demo") &&
    /No reply needed/i.test(sentAcks[0]?.msg?.html),
  "ack receipt uses card template with cute mascot GIF, quotes reply verbatim, shows card id/project/time and says no reply is needed",
);

// 2) None for a duplicate reply (even well outside the throttle window)
const rDup = recordReply(q0.id, q0.token, "  ship PLAN b and keep rollback  ", "email");
t(rDup.ok && rDup.reply.duplicate === true, "repeat reply is marked duplicate");
const ackDup = await sendReplyAck(q0.id, rDup.reply, { cfg: ackLevelCfg, send: mockSend, now: () => t0 + 120_000 });
t(ackDup.ok === false && ackDup.skipped === "duplicate reply" && sentAcks.length === 1, "duplicate reply produces no ack receipt", JSON.stringify(ackDup));

// 3) Throttle suppresses a second receipt inside notify.ack.throttleSec, then allows after window
const r2 = recordReply(q0.id, q0.token, "Also add smoke test", "email");
const ackThrottled = await sendReplyAck(q0.id, r2.reply, { cfg: ackLevelCfg, send: mockSend, now: () => t0 + 10_000 });
t(ackThrottled.ok === false && ackThrottled.skipped === "throttled" && sentAcks.length === 1, "throttle suppresses a second receipt inside the window", JSON.stringify(ackThrottled));

const ackAfter = await sendReplyAck(q0.id, r2.reply, { cfg: ackLevelCfg, send: mockSend, now: () => t0 + 50_000 });
t(ackAfter.ok === true && sentAcks.length === 2 && sentAcks[1].msg.html.includes("Also add smoke test"), "receipt is sent again once outside throttleSec", JSON.stringify(ackAfter));

// 4) Skipped while the store is paused
fs.writeFileSync(PAUSE_PATH, "paused");
const rPaused = recordReply(q0.id, q0.token, "Reply while paused", "email");
const ackPaused = await sendReplyAck(q0.id, rPaused.reply, { cfg: ackLevelCfg, send: mockSend, now: () => t0 + 200_000 });
fs.rmSync(PAUSE_PATH, { force: true });
t(ackPaused.ok === false && ackPaused.skipped === "pause active" && sentAcks.length === 2, "ack receipt is skipped while the store is paused", JSON.stringify(ackPaused));

// 5) A long reply is quoted generously (the complaint was "unreadable", not "too long"), and the
//    cut is announced instead of ending mid-word
const longText = "A".repeat(1200);
const rLong = recordReply(q0.id, q0.token, longText, "web");
const ackLong = await sendReplyAck(q0.id, rLong.reply, { cfg: ackLevelCfg, send: mockSend, now: () => t0 + 300_000 });
t(ackLong.ok === true && ackLong.card.quote.length <= 901 && ackLong.card.quote.endsWith("…"), "a long reply is quoted up to 900 chars in the receipt, cut marked with …", `len=${ackLong.card?.quote?.length}`);

fs.rmSync(SB, { recursive: true, force: true });
// 6) Readability: the reply keeps the human's line structure, and our quoted draft is cut away
{
  const { extractAnswer } = await import("../lib/imap.mjs");
  const quoted = [
    "Pi is asking:",
    "  重启 x8/x10 用 host-a 还是 host-b？可以删 ~/lbdrift_run 吗？",
    "",
    "Options:",
    "  1. host-a，删",
    "  2. host-b，删",
    "",
    "Answer with a number, or write your own below:",
    "",
    "My answer: 用 host-a",
    "先别删 ~/lbdrift_run",
    "",
    "On Sun, 28 Dec 2026, Pi Agent <pi@x> wrote:",
    "> 旧的卡片内容",
    "-- ",
    "sent from Pi",
  ].join("\n");
  const a = extractAnswer(quoted);
  t(a === "用 host-a\n先别删 ~/lbdrift_run", "our quoted draft is cut at the last 'My answer:' and only the human's words stay", JSON.stringify(a));
  const multi = extractAnswer("第一行要求\n第二行补充\n\n- 子项一\n- 子项二");
  t(multi === "第一行要求\n第二行补充\n\n- 子项一\n- 子项二", "line breaks and blank lines of the answer are preserved (no more one-paragraph replies)", JSON.stringify(multi));
  t(extractAnswer("1\n-- \nSig") === "1", "a bare number answer still works with the signature stripped");

  const { buildReplyDraft, normalizeOptions, buildSuggestedReply } = await import("../lib/card.mjs");
  const opts = ["1. Ignore it (content was harmless)", "  * 2. Send an apology to the colleague", "option 3: investigate no_reply"];
  t(JSON.stringify(normalizeOptions(opts)) === JSON.stringify(["Ignore it (content was harmless)", "Send an apology to the colleague", "investigate no_reply"]), "options are stripped of their own numbering so '1. 1.' can never appear", JSON.stringify(normalizeOptions(opts)));
  const draft = buildReplyDraft({ question: "Restart on host-a or host-b, and may I delete the 40 GB run folder?", options: opts });
  t(/^Pi is asking:\n {2}\S/.test(draft) && /\n {2}1\. Ignore it \(content was harmless\)\n {2}2\. Send an apology/.test(draft) && /Answer with a number, or write your own below:\n$/.test(draft), "the mail draft: question wrapped, options indented one per line, blank line under the hint", JSON.stringify(draft));
  t(!draft.includes("  1. 1.") && !buildSuggestedReply({ options: opts }).includes("1. 1."), "neither the draft nor the one-click plan ever double-number", buildSuggestedReply({ options: opts }));
  const zh = buildReplyDraft({ question: "在哪台机器重启？", options: ["host-a", "host-b"], lang: "zh" });
  t(zh.startsWith("Pi 在等你决定：") && zh.includes("回一个编号就行"), "the draft speaks the card's language", JSON.stringify(zh.slice(0, 40)));
}

console.log(`\n== ${ok} ok / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
