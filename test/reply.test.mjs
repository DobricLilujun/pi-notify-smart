// Email reply acceptance rules (security: who is allowed to answer what)
// SANDBOX FIRST: inbox.mjs freezes its paths at import time -> set the env BEFORE importing project code
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-reply-"));
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_RUN_ROOT = SB;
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

const qProject = { id: "b", project: "p1", sessionId: "sid-9", mailMsgId: "<m2>", route: { scope: "project", to: ["bob@x.com"], imapKey: BOX } };
t(replyAcceptance(cfg, qProject, { ...base, from: "bob@x.com", inReplyTo: "<m2>", subject: "Re: y #pn:b" }).accept, "project level: the project address is accepted");
t(!replyAcceptance(cfg, qProject, { ...base, from: "alice@x.com", inReplyTo: "<m2>" }).accept, "project level: another session address is refused");

const legacy = { id: "c", project: "p1", sessionId: null, mailMsgId: "<m3>" }; // question with no routing trace
t(replyAcceptance(cfg, legacy, { ...base, from: "bob@x.com", inReplyTo: "<m3>", subject: "Re: z #pn:c", allowedFrom: ["bob@x.com"] }).accept, "legacy question: falls back to the project + mailbox");

// FROZEN: a question's routing must never be replaced by the current routing
const { newQuestion, updateQuestion, getQuestion } = await import("../lib/inbox.mjs");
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

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\n== ${ok} ok / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
