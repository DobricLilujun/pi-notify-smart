// Regles d'acceptation des reponses par email (securite : qui a le droit de repondre a quoi)
// SANDBOX D'ABORD : inbox.mjs fige les chemins a son import -> regler l'env AVANT tout import du projet
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-reply-"));
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_RUN_ROOT = SB;
const { replyAcceptance } = await import("../lib/imap.mjs");
const cfg = { email: { projects: { p1: { to: ["bob@x.com"] } }, global: { enabled: true, to: ["carol@x.com"] } } };
const BOX = "imap.gmail.com:993:me@gmail.com:INBOX";
let ok = 0, fail = 0;
const t = (cond, label, extra = "") => (cond ? (ok++, console.log("  ok   " + label)) : (fail++, console.log(`  FAIL ${label} ${extra}`)));

const qSession = { id: "a", project: "demo", sessionId: "sid-1", mailMsgId: "<m1>", route: { scope: "session", to: ["alice@x.com"], imapKey: BOX } };
const base = { from: "alice@x.com", boxKey: BOX, subject: "Re: x #pn:a", inReplyTo: "<m1>", references: [], messageId: "<r1>" };
t(replyAcceptance(cfg, qSession, base).accept, "reponse de l'adresse du niveau session acceptee");
t(!replyAcceptance(cfg, qSession, { ...base, from: "bob@x.com" }).accept, "reponse d'une adresse d'UN AUTRE niveau REFUSEE", JSON.stringify(replyAcceptance(cfg, qSession, { ...base, from: "bob@x.com" })));
t(!replyAcceptance(cfg, qSession, { ...base, boxKey: "imap.other.com:993:alice@x.com:INBOX" }).accept, "reponse arrivee dans une autre boite -> refusee");
t(!replyAcceptance(cfg, qSession, { ...base, messageId: "<m1>" }).accept, "notre propre notification ignoree");
t(!replyAcceptance(cfg, qSession, { ...base, subject: "x #pn:a", inReplyTo: null }).accept, "message sans In-Reply-To ni Re: ignore");
t(replyAcceptance(cfg, qSession, { ...base, subject: "Re: x #pn:a", inReplyTo: null, references: ["<m1>"] }).accept, "References suffisent");

const qProject = { id: "b", project: "p1", sessionId: "sid-9", mailMsgId: "<m2>", route: { scope: "project", to: ["bob@x.com"], imapKey: BOX } };
t(replyAcceptance(cfg, qProject, { ...base, from: "bob@x.com", inReplyTo: "<m2>", subject: "Re: y #pn:b" }).accept, "niveau project : adresse du projet acceptee");
t(!replyAcceptance(cfg, qProject, { ...base, from: "alice@x.com", inReplyTo: "<m2>" }).accept, "niveau project : adresse d'une session autre refusee");

const legacy = { id: "c", project: "p1", sessionId: null, mailMsgId: "<m3>" }; // question sans trace de routage
t(replyAcceptance(cfg, legacy, { ...base, from: "bob@x.com", inReplyTo: "<m3>", subject: "Re: z #pn:c", allowedFrom: ["bob@x.com"] }).accept, "question heritee : repli sur le projet + boite");

// GELE: le routage d'une question ne doit jamais etre remplace par le routage courant
const { newQuestion, updateQuestion, getQuestion } = await import("../lib/inbox.mjs");
const q0 = newQuestion({ project: "demo", question: "t", route: { scope: "session", to: ["alice@x.com"], from: "Pi <alice@x.com>", account: null, imap: { enabled: true, host: "imap.gmail.com", port: 993, user: "me@gmail.com", mailbox: "INBOX", pass: "x" } } });
updateQuestion(q0.id, { note: "rafraichi", route: { scope: "global", to: ["carol@x.com"], imap: { enabled: true, host: "imap.gmail.com", port: 993, user: "me@gmail.com", mailbox: "INBOX", pass: "x" } } });
const frozen = getQuestion(q0.id);
t(frozen.route.scope === "session" && frozen.route.to[0] === "alice@x.com" && frozen.note === "rafraichi", "le route d'une question reste GELE (le texte, lui, se rafraichit)", JSON.stringify(frozen.route));
t(!replyAcceptance(cfg, frozen, { from: "carol@x.com", boxKey: BOX, subject: `Re: t #pn:${q0.id}`, inReplyTo: frozen.mailMsgId || "<m>", references: [], messageId: "<r>" }).accept, "l'adresse du niveau elargi plus tard reste refusee");

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\n== ${ok} ok / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
