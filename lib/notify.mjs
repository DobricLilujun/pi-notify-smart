import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, loadState, saveState } from "./config.mjs";
import { getQuestion, updateQuestion, isPaused } from "./inbox.mjs";
import { resolveAck, resolveQuestionRoute, watchedMailboxes, toList } from "./routes.mjs";
import { buildAckCard, htmlCard, mailtoReply, buildReplyDraft, LABELS, subjectTitle, mascotAsset } from "./card.mjs";
import { readSecret } from "./secrets.mjs";

// SMS credentials may be stored as a reference (file:/env:) like the mail passwords: config.json
// must never hold the Free Mobile key in clear text. A plain value still works (compat).
function cred(value) {
  const s = String(value == null ? "" : value).trim();
  if (!/^(file|env|config):/.test(s)) return s;
  const v = readSecret(s);
  return v == null ? "" : String(v).trim();
}

export async function sendSms(text, cfg) {
  if (!cfg.sms.enabled) return { channel: "sms", ok: false, skipped: "disabled" };
  const smsUser = cred(cfg.sms.user);
  const smsPass = cred(cfg.sms.pass);
  if (!smsUser || !smsPass) return { channel: "sms", ok: false, error: "SMS credentials missing" };

  // Free rate-limit guard (402 = too many SMS)
  const st = loadState();
  const win = Date.now() - cfg.rateLimit.windowMinutes * 60_000;
  st.sent = (st.sent || []).filter((s) => s.ts > win);
  if (st.sent.filter((s) => s.channel === "sms").length >= cfg.rateLimit.maxPerWindow) {
    return { channel: "sms", ok: false, skipped: `local quota reached (${cfg.rateLimit.maxPerWindow}/${cfg.rateLimit.windowMinutes}min)` };
  }

  const url = new URL(cfg.sms.endpoint);
  url.searchParams.set("user", smsUser);
  url.searchParams.set("pass", smsPass);
  url.searchParams.set("msg", text);

  try {
    const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(30_000) });
    const code = res.status;
    st.sent.push({ ts: Date.now(), channel: "sms", code });
    saveState(st);
    const meaning = { 200: "sent", 400: "required parameter missing", 402: "too many SMS (Free rate limit)", 403: "service not enabled or invalid login/key", 500: "Free server error" }[code] || `HTTP ${code}`;
    return { channel: "sms", ok: code === 200, code, detail: meaning, bytes: Buffer.byteLength(text), text };
  } catch (e) {
    return { channel: "sms", ok: false, error: String(e.message).slice(0, 200) };
  }
}

/**
 * `files: [paths]` attaches documents (a plan, a report, a log) as ordinary attachments - what
 * a human can open on a phone. Missing files are reported, never silently skipped.
 */
export async function sendEmail({ subject, html, pngPath, text, images = [], files = [], inReplyTo, references }, cfg, route) {
  if (!cfg.email.enabled) return { channel: "email", ok: false, skipped: "SMTP not configured (see README)" };
  const { toList } = await import("./routes.mjs");
  const r = route || { from: cfg.email.from, to: cfg.email.to, smtp: { host: cfg.email.host, port: cfg.email.port, secure: cfg.email.secure, user: cfg.email.user, pass: cfg.email.pass } };
  const recipients = toList(r.to);
  if (!r.smtp.host || !recipients.length || !r.from)
    return { channel: "email", ok: false, error: "SMTP incomplete: host/from/to required" };

  const { default: nodemailer } = await import("nodemailer");
  // A dead mailbox must cost seconds, not minutes: without these, connect() waits for the OS TCP
  // timeout (~2min) and every caller (setup, `test`, a notification inside a session) hangs.
  const connMs = Number(cfg.email.connectTimeoutMs || process.env.PI_NOTIFY_MAIL_TIMEOUT_MS || 20000);
  const transport = nodemailer.createTransport({
    host: r.smtp.host,
    port: r.smtp.port,
    secure: r.smtp.secure,
    tls: r.smtp.insecureTls ? { rejectUnauthorized: false } : undefined,
    auth: r.smtp.user ? { user: r.smtp.user, pass: r.smtp.pass } : undefined,
    connectionTimeout: connMs,
    greetingTimeout: connMs,
    socketTimeout: connMs,
  });

  try {
    // the transport has per-socket timeouts; this bounds the WHOLE send, so a caller (setup, a
    // notification inside a session) always gets an answer in about connectTimeoutMs
    const info = await Promise.race([
      transport.sendMail({
      from: r.from,
      to: recipients.join(", "),
      subject,
      headers: { "Auto-Submitted": "auto-generated" },
      // threading: a status mail (progress / interrupted / receipt) must QUOTE the card it
      // belongs to, so a reply keeps the conversation in one place
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references && references.length ? { references } : {}),
      text: text || "Pi notification (text version unavailable)",
      html,
      attachments: [
        ...(pngPath && cfg.email.attachCardImage ? [{ filename: "card.png", path: pngPath, cid: "piCard" }] : []),
        ...files.filter((f) => fs.existsSync(f)).map((f) => ({ filename: path.basename(f), path: f })),
        // inline verification images: bytes are read from the COPIED store file, cid matches the
        // <img src="cid:..."> the card renderer emitted - a mail client without CID support still
        // shows them as regular attachments
        ...images.map((im) => ({
          filename: im.name,
          content: fs.readFileSync(im.file),
          cid: im.cid,
          contentType: /\.png$/i.test(im.name) ? "image/png" : /\.gif$/i.test(im.name) ? "image/gif" : /\.webp$/i.test(im.name) ? "image/webp" : "image/jpeg",
        })),
      ],
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`mail send timed out after ${connMs}ms`)), connMs).unref()),
    ]);
    return { channel: "email", ok: true, messageId: info.messageId, accepted: info.accepted, from: r.from, to: recipients, via: r.account || "default" };
  } catch (e) {
    return { channel: "email", ok: false, error: String(e.message).slice(0, 300) };
  } finally {
    transport.close?.();
  }
}

export function dedupeKey(input) {
  return crypto.createHash("sha1").update(`${input.project}|${input.task_goal}|${input.status}|${input.result?.slice(0, 400)}`).digest("hex").slice(0, 16);
}

export function alreadyNotified(key, minutes = 15) {
  if (!key) return false;
  const st = loadState();
  const win = Date.now() - minutes * 60_000;
  return (st.notified || []).some((n) => n.key === key && n.ts > win);
}

export function markNotified(key) {
  const st = loadState();
  st.notified = [...(st.notified || []).filter((n) => n.ts > Date.now() - 24 * 3600_000), { key, ts: Date.now() }];
  saveState(st);
}

/**
 * A human typed the password into the reply anyway. Refusing it is not enough: they must learn
 * where it does belong - once, so this can never turn into a nagging loop.
 */
export async function notifySecretByMail(q, cfg, { send = sendEmail } = {}) {
  if (!q?.secretId) return { ok: false, skipped: "not a secret card" };
  const { resolveQuestionRoute } = await import("./routes.mjs");
  const { getSecretRequest } = await import("./vault.mjs");
  const { baseUrl } = await import("./inbox.mjs");
  const req = getSecretRequest(q.secretId);
  if (!req) return { ok: false, skipped: "the input window is gone" };
  const route = resolveQuestionRoute(cfg, q);
  if (!route?.notify) return { ok: false, skipped: "no receiver" };
  const L = LABELS[cfg.language] || LABELS.en;
  const page = `${baseUrl(cfg)}/s/${encodeURIComponent(req.id)}?t=${encodeURIComponent(req.token)}`;
  const lines = [
    L.secretWarn,
    "",
    `${L.secretPrompt}: ${q.question || req.prompt || ""}`,
    req.target ? `${L.secretTarget}: ${req.target}` : "",
    L.secretBtn,
    page,
  ].filter((x) => x !== "");
  const text = lines.join("\n");
  const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const mail = await send({ subject: `[pi-notify-smart] ${L.subjSecret} - ${q.project} #pn:${q.id}`, html: `<pre style="font-family:inherit;white-space:pre-wrap">${safe}</pre>`, text }, cfg, route);
  return { ok: !!mail?.ok, messageId: mail?.messageId || null, error: mail?.error || mail?.skipped || null };
}

/**
 * Send ONE short "Got it" ack receipt card for a recorded reply, to the exact same
 * route and receivers as the original card. Skipped for duplicate replies, while the
 * store is paused, when ack is disabled at the effective level, or inside throttleSec.
 */
export async function sendReplyAck(questionOrId, reply, { cfg = null, send = sendEmail, now = Date.now } = {}) {
  const q =
    typeof questionOrId === "string"
      ? getQuestion(questionOrId)
      : questionOrId?.id
        ? getQuestion(questionOrId.id) || questionOrId
        : null;
  if (!q) return { ok: false, skipped: "question not found" };
  if (!reply || reply.duplicate) return { ok: false, skipped: "duplicate reply" };
  if (isPaused()) return { ok: false, skipped: "pause active" };

  const baseCfg = !cfg || !cfg.card || !cfg.notify ? loadConfig() : null;
  const C = baseCfg
    ? {
        ...baseCfg,
        ...cfg,
        email: { ...baseCfg.email, ...(cfg?.email || {}) },
        notify: { ...baseCfg.notify, ...(cfg?.notify || {}) },
        card: { ...baseCfg.card, ...(cfg?.card || {}) },
      }
    : cfg;

  const policy = resolveAck(C, q.project, q.sessionId || null);
  if (!policy.enabled) return { ok: false, skipped: "ack disabled" };
  if (!C.email?.enabled) return { ok: false, skipped: "email disabled" };

  const ts = now();
  const throttleMs = Math.max(0, Number(policy.throttleSec) || 0) * 1000;
  if (throttleMs > 0 && q.lastAckAt && ts - q.lastAckAt < throttleMs) {
    return {
      ok: false,
      skipped: "throttled",
      retryAfterSec: Math.ceil((throttleMs - (ts - q.lastAckAt)) / 1000),
    };
  }

  const route = resolveQuestionRoute(C, q);
  if (!route.notify || !route.to?.length) return { ok: false, skipped: "no receiver" };

  const L = LABELS[C.language] || LABELS.en;
  const mascot = mascotAsset();
  // the receipt is a mail like any other: give it the same button, so the human can add a
  // requirement straight from it (the reply lands in this card's thread, via the #pn tag)
  const watched = new Set(watchedMailboxes(C).map((b) => String(b.imap.user || "").toLowerCase()));
  const candidates = [...toList(route.to || []), ...toList(C.email?.to || [])];
  const target = candidates.find((a) => watched.has(String(a).toLowerCase())) || route.toPrimary || candidates[0] || "";
  const card = buildAckCard(q, reply, {
    mascotCid: mascot?.cid || null,
    mailto: target ? mailtoReply({ to: target, subject: `Re: [pi-notify-smart] ${subjectTitle(q.kind || "done", L)} · ${q.project} #pn:${q.id}`, body: buildReplyDraft({ question: q.question, options: q.options || [], plan: q.autoReply || C.email?.autoReplyText || "", lang: C.language }) }) : null,
  });
  const subject = `[pi-notify-smart] ${subjectTitle("ack", L)} · ${card.project} #pn:${q.id}`;
  const html = htmlCard(card, C);
  const text = [
    `${L.subjAck} · ${card.project} (${card.time})`,
    `${L.ackCard}: #pn:${q.id}`,
    "",
    `${L.ackReply}:`,
    `> ${card.quote}`,
    "",
    L.ackNoReply,
  ].join("\n");

  const mail = await send({ subject, html, text, images: mascot ? [mascot] : [], inReplyTo: q.mailMsgId || undefined, references: q.reminderMailMsgId ? [q.mailMsgId, q.reminderMailMsgId].filter(Boolean) : q.mailMsgId ? [q.mailMsgId] : [] }, C, route);
  if (!mail?.ok) return { ok: false, error: mail?.error || mail?.skipped || "send failed", question_id: q.id };

  updateQuestion(q.id, { lastAckAt: ts, ackCount: (q.ackCount || 0) + 1, ackMailMsgId: mail.messageId || null });
  if (typeof questionOrId === "object" && questionOrId) questionOrId.lastAckAt = ts;
  return {
    ok: true,
    question_id: q.id,
    reply_id: reply.id || null,
    messageId: mail.messageId || null,
    to: route.to,
    route: { scope: route.scope, to: route.to, from: route.from, account: route.account },
    card,
  };
}
