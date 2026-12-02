import { getQuestion, recordReply } from "./inbox.mjs";
import { loadState, saveState } from "./config.mjs";
import { watchedMailboxes, resolveRoute, routeKey } from "./routes.mjs";

export const qp = (s) => s.replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " ", "&mdash;": "-", "&ndash;": "-" };

/**
 * message RFC822 brut -> corps texte lisible.
 * gere : en-tetes, quoted-printable, base64, text/html, charset (utf-8 par defaut)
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
    .filter((l) => l && !l.startsWith(">") && !/^le .*a .crit/i.test(l) && !/^on .*wrote/i.test(l) && !/--\s*>\s*origin\s*message/i.test(l));
  // coupe a la ligne de signature « -- » seule (et seulement ca)
  const sig = lines.findIndex((l) => l === "--" || /^--\s*$/.test(l));
  const kept = sig > 0 ? lines.slice(0, sig) : lines;
  return kept.join(" ").replace(/\s+/g, " ").slice(0, 1200);
}

/**
 * Decide si un message de la boite `boxKey` est une VRAIE reponse a la question q.
 *
 * Regles de securite :
 *  - la reponse doit arriver dans la boite du routage QUI A ENVOYE la question (q.route.imapKey) ;
 *  - l'expediteur doit figurer dans la liste de destinataires de CE niveau (q.route.to) :
 *    une regle session qui ne notifie que alice ne doit PAS accepter une reponse de bob,
 *    meme si bob recoit les notifications d'un autre projet partageant la meme boite ;
 *  - nos propres notifications (messageId == q.mailMsgId) et les messages qui ne sont pas
 *    des reponses (ni In-Reply-To/References, ni "Re:") sont ignores.
 */
export function replyAcceptance(cfg, q, msg) {
  const from = String(msg.from || "").toLowerCase();
  const qr = q.route || null;
  const liveRoute = resolveRoute(cfg, q.project, q.sessionId || null);
  const wantKey = qr?.imapKey || (liveRoute.imap?.enabled ? routeKey(liveRoute.imap) : null);
  if (wantKey && wantKey !== msg.boxKey) return { accept: false, reason: `boite mail differente du routage (${qr?.scope || liveRoute.scope})` };

  const strict = (qr?.to || []).map((x) => String(x).toLowerCase()).filter(Boolean);
  const allowed = strict.length ? strict : [...(liveRoute.to || []).map((x) => String(x).toLowerCase()), ...(msg.allowedFrom || [])].filter(Boolean);
  if (allowed.length && from && !allowed.includes(from)) return { accept: false, reason: `expediteur non autorise: ${from}` };

  const refs = [...(msg.references || []), msg.inReplyTo].filter(Boolean);
  const isReply = (q.mailMsgId && (msg.inReplyTo === q.mailMsgId || refs.includes(q.mailMsgId))) || /^\s*(re|ref|fw|fwd)\s*:/i.test(msg.subject || "");
  if (msg.messageId && msg.messageId === q.mailMsgId) return { accept: false, reason: "c'est notre propre notification" };
  if (!isReply) return { accept: false, reason: "pas une reponse (ni In-Reply-To, ni sujet Re:)" };
  return { accept: true, reason: null, from };
}

export async function pollEmailReplies(cfg) {
  if (!cfg.email.enabled) return { ok: false, skipped: "email non configure" };
  const boxes = watchedMailboxes(cfg);
  if (!boxes.length) return { ok: false, skipped: "imap non configure" };

  const mailboxes = [];
  const found = [];
  for (const box of boxes) {
    const r = await pollOne(cfg, box);
    mailboxes.push({ mailbox: `${box.imap.user}@${box.imap.host}:${box.imap.port}`, ok: r.ok, examines: r.checked ?? 0, trouvés: r.found.filter((f) => f.questionId).length, note: r.note, error: r.error || null });
    found.push(...r.found.filter((f) => f.questionId));
  }
  return { ok: mailboxes.some((x) => x.ok), mailboxes, found };
}

async function pollOne(cfg, box) {
  const imap = box.imap;
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: imap.host,
    port: imap.port || 993,
    secure: imap.secure !== false,
    auth: { user: imap.user, pass: imap.pass },
    logger: false,
  });
  const found = [];
  let checkedCount = 0;
  try {
    const { simpleParser } = await import("mailparser");
    await client.connect();
    const lock = await client.getMailboxLock(imap.mailbox || "INBOX");
    try {
      await client.mailboxOpen(imap.mailbox || "INBOX");
      // PAS de filtre \Seen : Gmail marque deja « vu » le mail qu'on s'envoie a soi-meme
      // (une reponse envoyee depuis le webmail arrive donc deja lue -> invisible en unseen).
      // On avance avec un curseur par boite (state.json:imapCursor).
      const st = loadState();
      st.imapCursor = st.imapCursor || {};
      const all = (await client.search({ subject: "#pn:" }, { uid: true })) || [];
      const maxUid = all.length ? Math.max(...all) : 0;
      let cursor = st.imapCursor[box.key];
      if (cursor === undefined) {
        // premiere passe : on ne rejoue pas tout l'historique
        st.imapCursor[box.key] = maxUid;
        saveState(st);
        return { ok: true, found, note: `curseur initialise a uid ${maxUid}` };
      }
      const uids = all.filter((u) => u > cursor);
      checkedCount = uids.length;
      for (const uid of uids.slice(-25)) {
        const msg = await client.fetchOne(uid, { envelope: true, source: true }, { uid: true });
        if (!msg) continue;
        const env = msg.envelope || {};
        const subject = env.subject || "";
        const from = (env.from?.[0]?.address || "").toLowerCase();
        const m = /#pn:([A-Za-z0-9_-]+)/.exec(subject);
        if (!m) continue;
        const q = getQuestion(m[1]);
        const seen = () => client.messageFlagsAdd(uid, ["\\Seen"], { uid: true }).catch(() => {});
        if (!q) {
          await seen();
          continue;
        }
        // la reponse doit arriver dans la boite mail du routage qui a cree la question
        // (routage = session > project > global, trace dans q.route au moment de l'envoi)
        const dec = replyAcceptance(cfg, q, { from, boxKey: box.key, subject, inReplyTo: env.inReplyTo, references: env.references || [], messageId: env.messageId });
        if (!dec.accept) {
          await seen();
          found.push({ uid, skipped: dec.reason });
          continue;
        }
        const parsed = await simpleParser(msg.source);
        const rawText = parsed.text || (parsed.html ? textBody(String(parsed.html)) : "");
        const answer = extractAnswer(rawText);
        const r = recordReply(q.id, q.token, answer || "(reponse vide)", "email");
        found.push({ uid, questionId: q.id, ok: r.ok, answer: r.ok ? r.reply.answer : r.error });
        await seen();
      }
      if (maxUid > cursor) {
        st.imapCursor[box.key] = maxUid;
        saveState(st);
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
