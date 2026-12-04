// Reads a real mailbox over IMAP and prints what it found (used by the E2E checks).
//   MAIL_USER=... MAIL_PASS=... MAIL_SEARCH='#pn:abc' node docker/e2e/probe.mjs
// Options via env: MAIL_HOST (default mail), MAIL_PORT (default 3143).
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const host = process.env.MAIL_HOST || "mail";
const port = Number(process.env.MAIL_PORT || 3143);
const user = process.env.MAIL_USER;
const pass = process.env.MAIL_PASS;
const search = process.env.MAIL_SEARCH || "";
const limit = Number(process.env.MAIL_LIMIT || 20);
if (!user || !pass) {
  console.log(JSON.stringify({ ok: false, error: "MAIL_USER / MAIL_PASS required" }));
  process.exit(1);
}

const client = new ImapFlow({ host, port, secure: false, tls: { rejectUnauthorized: false }, auth: { user, pass }, logger: false });
const out = [];
try {
  await client.connect();
  const lock = await client.getMailboxLock("INBOX");
  try {
    const uids = (await client.search({ ALL: true }, { uid: true })) || [];
    for (const uid of uids.slice(-limit)) {
      const m = await client.fetchOne(uid, { uid: true, source: true, envelope: true }, { mailbox: "INBOX" });
      if (!m) continue;
      const p = await simpleParser(m.source);
      const rec = {
        uid,
        subject: p.subject || "",
        from: p.from?.text || "",
        to: p.to?.text || "",
        mid: p.messageId || "",
        inReplyTo: p.inReplyTo || m.envelope?.inReplyTo || "",
        references: p.references || "",
        date: p.date ? p.date.toISOString() : "",
        text: (p.text || "").slice(0, 4000),
      };
      if (!search || (rec.subject + "\n" + rec.text).includes(search)) out.push(rec);
    }
  } finally {
    lock.release();
    await client.logout();
  }
  console.log(JSON.stringify({ ok: true, user, count: out.length, messages: out }, null, 1));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 300) }));
  process.exit(2);
}
