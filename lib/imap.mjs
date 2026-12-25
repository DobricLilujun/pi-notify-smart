import { getQuestion, recordReply, closeQuestion } from "./inbox.mjs";
import { loadState, saveState, patchState } from "./config.mjs";
import { watchedMailboxes, resolveRoute, routeKey } from "./routes.mjs";
import { sendReplyAck } from "./notify.mjs";
import { stageAttachments, pruneAttachments } from "./attach.mjs";

export const qp = (s) => s.replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " ", "&mdash;": "-", "&ndash;": "-" };

/**
 * raw RFC822 message -> readable text body.
 * handles: headers, quoted-printable, base64, text/html, charset (defaults to utf-8)
 */
export function textBody(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ""), "utf8");
  const sepCRLF = buf.indexOf("\r\n\r\n");
  const sepLF = buf.indexOf("\n\n");
  const sep = sepCRLF > 0 ? sepCRLF : sepLF;
  const head = buf.slice(0, sep > 0 ? sep : 0).toString("latin1");
  let body = buf.slice(sep > 0 ? sep + (sepCRLF > 0 ? 4 : 2) : 0);

  const enc = /content-transfer-encoding:\s*base64/i.test(head) ? "base64" : /content-transfer-encoding:\s*quoted-printable/i.test(head) ? "qp" : "";
  const cs = (/charset="?([A-Za-z0-9_-]+)"?/i.exec(head) || [])[1] || "utf-8";
  const isHtml = /content-type:\s*text\/html/i.test(head);

  if (enc === "base64") body = Buffer.from(body.toString("latin1").replace(/\s+/g, ""), "base64");
  else if (enc === "qp") {
    const txt = body.toString("latin1").replace(/=\r?\n/g, "");
    const bytes = [];
    for (let i = 0; i < txt.length; i++) {
      if (txt[i] === "=" && /[0-9A-Fa-f]{2}/.test(txt.slice(i + 1, i + 3))) {
        bytes.push(parseInt(txt.slice(i + 1, i + 3), 16));
        i += 2;
      } else bytes.push(txt.charCodeAt(i) & 0xff);
    }
    body = Buffer.from(bytes);
  }

  let text = body.toString(/utf-?8/i.test(cs) ? "utf8" : cs.toLowerCase().includes("latin") ? "latin1" : "utf8");
  if (isHtml || /^\s*<(div|p|html|body|blockquote)/i.test(text)) {
    text = text
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?(p|div|blockquote|li|tr)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ");
  }
  text = text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(nbsp|amp|mdash|ndash);/g, (m) => ENTITIES[m] || m)
    .replace(/\r/g, "");
  return text;
}

export function extractAnswer(rawBody) {
  const lines = String(rawBody || "")
    .split("\n")
    .map((l) => l.trim())
    // strip quoted lines and localized "xyz wrote:" headers (fr/en) so the answer stays clean
    .filter((l) => l && !l.startsWith(">") && !/^le .*a .crit/i.test(l) && !/^on .*wrote/i.test(l) && !/--\s*>\s*origin\s*message/i.test(l));
  // cut at a lone "--" signature line (and only that)
  const sig = lines.findIndex((l) => l === "--" || /^--\s*$/.test(l));
  const kept = sig > 0 ? lines.slice(0, sig) : lines;
  return kept.join(" ").replace(/\s+/g, " ").slice(0, 1200);
}

/**
 * Decide whether a message in mailbox `boxKey` is a REAL reply to question q.
 *
 * Security rules:
 *  - the reply must arrive in the mailbox of the routing THAT SENT the question (q.route.imapKey);
 *  - the sender must appear in the receiver list of THAT level (q.route.to):
 *    a session rule that only notifies alice must NOT accept a reply from bob,
 *    even if bob receives notifications of another project sharing the same mailbox;
 *  - our own notifications (messageId == q.mailMsgId) and messages that are not
 *    replies (no In-Reply-To/References and no "Re:") are ignored.
 */
export function replyAcceptance(cfg, q, msg) {
  const from = String(msg.from || "").toLowerCase();
  const qr = q.route || null;
  const liveRoute = resolveRoute(cfg, q.project, q.sessionId || null);
  const wantKey = qr?.imapKey || (liveRoute.imap?.enabled ? routeKey(liveRoute.imap) : null);
  if (wantKey && wantKey !== msg.boxKey) return { accept: false, reason: `mailbox differs from the routing (${qr?.scope || liveRoute.scope})` };

  const strict = (qr?.to || []).map((x) => String(x).toLowerCase()).filter(Boolean);
  const allowed = strict.length ? strict : [...(liveRoute.to || []).map((x) => String(x).toLowerCase()), ...(msg.allowedFrom || [])].filter(Boolean);
  if (allowed.length && from && !allowed.includes(from)) return { accept: false, reason: `sender not allowed: ${from}` };

  const refs = [...(msg.references || []), msg.inReplyTo].filter(Boolean);
  const isReply = (q.mailMsgId && (msg.inReplyTo === q.mailMsgId || refs.includes(q.mailMsgId))) || /^\s*(re|ref|fw|fwd)\s*:/i.test(msg.subject || "");
  if (msg.messageId && msg.messageId === q.mailMsgId) return { accept: false, reason: "this is our own notification" };
  if (!isReply) return { accept: false, reason: "not a reply (no In-Reply-To and no Re: subject)" };
  return { accept: true, reason: null, from };
}

/**
 * "close" control of a thread: an email reply whose whole body is a close keyword
 * ("#close", "#stop", ...) ends the card instead of appending a requirement.
 * The web page has the equivalent Close button.
 */
export function isThreadClose(cfg, answer) {
  const kw = (cfg.notify?.thread?.closeKeywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  const a = String(answer || "").trim().toLowerCase();
  return !!a && kw.includes(a);
}

export async function pollEmailReplies(cfg) {
  if (!cfg.email.enabled) return { ok: false, skipped: "email not configured" };
  const boxes = watchedMailboxes(cfg);
  if (!boxes.length) return { ok: false, skipped: "imap not configured" };

  const mailboxes = [];
  const found = [];
  for (const box of boxes) {
    const r = await pollOne(cfg, box);
    mailboxes.push({ mailbox: `${box.imap.user}@${box.imap.host}:${box.imap.port}`, ok: r.ok, checked: r.checked ?? 0, foundCount: r.found.filter((f) => f.questionId).length, note: r.note, error: r.error || null });
    found.push(...r.found.filter((f) => f.questionId));
  }
  return { ok: mailboxes.some((x) => x.ok), mailboxes, found };
}

async function pollOne(cfg, box) {
  pruneAttachments(); // reply appendices are not kept forever
  const imap = box.imap;
  const { ImapFlow } = await import("imapflow");
  const connMs = Number(cfg.email.connectTimeoutMs || process.env.PI_NOTIFY_MAIL_TIMEOUT_MS || 20000);
  const client = new ImapFlow({
    host: imap.host,
    port: imap.port || 993,
    secure: imap.secure !== false,
    tls: imap.insecureTls ? { rejectUnauthorized: false } : undefined,
    auth: { user: imap.user, pass: imap.pass },
    logger: false,
    connectionTimeout: connMs,
    socketTimeout: connMs,
  });
  const found = [];
  let checkedCount = 0;
  try {
    const { simpleParser } = await import("mailparser");
    await client.connect();
    const lock = await client.getMailboxLock(imap.mailbox || "INBOX");
    try {
      await client.mailboxOpen(imap.mailbox || "INBOX");
      // NO \Seen filter: Gmail already marks mail we send to ourselves as read
      // (a reply sent from the webmail therefore arrives already read -> invisible as unseen).
      // So we advance with a per-mailbox cursor (state.json:imapCursor).
      const st = loadState();
      st.imapCursor = st.imapCursor || {};
      // The candidate list comes from ALL, NOT from a SUBJECT search: IMAP servers implement
      // SUBJECT matching inconsistently (a reply "Re: ... #pn:xyz" is silently missed by some),
      // and a missed reply is a lost human decision. The cursor keeps this cheap: only the
      // messages after it are ever downloaded, and at most 25 per pass.
      const all = (await client.search({ ALL: true }, { uid: true })) || [];
      const maxUid = all.length ? Math.max(...all) : 0;
      let cursor = st.imapCursor[box.key];
      // A first pass must NOT skip what is already in the mailbox: the only messages there that
      // interest us are replies to cards we sent, and a reply that arrived before our very first
      // poll is exactly the one that must not be lost. Acceptance rules do the filtering.
      const firstPass = cursor === undefined;
      if (firstPass) cursor = 0;
      const uids = all.filter((u) => u > cursor);
      if (firstPass && uids.length > 25) uids.splice(0, uids.length - 25); // huge mailbox: newest 25 only
      checkedCount = uids.length;
      for (const uid of uids.slice(-25)) {
        try {
          const msg = await client.fetchOne(uid, { envelope: true, source: true }, { uid: true });
          if (msg) {
            const env = msg.envelope || {};
            const subject = env.subject || "";
            const from = (env.from?.[0]?.address || "").toLowerCase();
            const m = /#pn:([A-Za-z0-9_-]+)/.exec(subject);
            if (m) {
              const q = getQuestion(m[1]);
              const seen = () => client.messageFlagsAdd(uid, ["\\Seen"], { uid: true }).catch(() => {});
              if (q) {
                // the reply must arrive in the mailbox of the routing that created the question
                // (routing = session > project > global, recorded in q.route at send time)
                const dec = replyAcceptance(cfg, q, { from, boxKey: box.key, subject, inReplyTo: env.inReplyTo, references: env.references || [], messageId: env.messageId });
                if (!dec.accept) {
                  found.push({ uid, skipped: dec.reason });
                } else {
                  const parsed = await simpleParser(msg.source);
                  const rawText = parsed.text || (parsed.html ? textBody(String(parsed.html)) : "");
                  const answer = extractAnswer(rawText);
                  // appendices the human attached to the reply: copied into the store so the agent can read them
                  const staged = stageAttachments(
                    (parsed.attachments || []).map((a) => ({ filename: a.filename, content: a.content, contentType: a.mimeType || a.contentType })),
                    { qid: q.id, cfg },
                  );
                  // an explicit close keyword ("#close") ends the thread instead of appending an instruction
                  if (isThreadClose(cfg, answer)) {
                    const closed = closeQuestion(q.id, "closed by the human (reply #close)");
                    found.push({ uid, questionId: q.id, closed, mode: "close", answer });
                    await seen();
                  } else {
                    const r = recordReply(q.id, q.token, answer || "(empty reply)", "email", staged.staged);
                    let ack = null;
                    if (r.ok) {
                      ack = await sendReplyAck(q.id, r.reply, { cfg }).catch((e) => ({ ok: false, error: String(e.message).slice(0, 200) }));
                    }
                    found.push({
                      uid,
                      questionId: q.id,
                      ok: r.ok,
                      seq: r.reply?.seq,
                      mode: r.mode || r.error,
                      answer: r.ok ? r.reply.answer : r.error,
                      ...(staged.staged.length ? { attachments: staged.staged.length } : {}),
                      ack: ack?.ok ? true : ack?.skipped || false,
                    });
                    await seen();
                  }
                }
              }
            }
          }
          // Advance the cursor incrementally after each processed UID (including terminal
          // rejections like "thread full" / "question closed" / "expired"), so a later error
          // in the same batch never re-reads already-handled mail on the next 60s poll.
          patchState((s) => {
            s.imapCursor = s.imapCursor || {};
            s.imapCursor[box.key] = Math.max(Number(s.imapCursor[box.key]) || 0, uid);
          });
        } catch (msgErr) {
          found.push({ uid, ok: false, error: String(msgErr?.message || msgErr).slice(0, 200) });
        }
      }
      if (maxUid > cursor) {
        patchState((s) => {
          s.imapCursor = s.imapCursor || {};
          s.imapCursor[box.key] = Math.max(Number(s.imapCursor[box.key]) || 0, maxUid);
        });
      }
    } finally {
      lock.release();
    }
    await client.logout();
    return { ok: true, found, checked: checkedCount };
  } catch (e) {
    try {
      await client.logout();
    } catch {}
    return { ok: false, error: String(e.message).slice(0, 300), found };
  }
}
