import fs from "node:fs";
import { loadConfig } from "./config.mjs";
import { judge } from "./judge.mjs";
import { normalize, smsText, pingText, renderCardImage, htmlCard, mailtoReply, LABELS } from "./card.mjs";
import { sendSms, sendEmail, dedupeKey, alreadyNotified, markNotified } from "./notify.mjs";
import { newQuestion, questionLink, optionLink, threadLink, closeLink, baseUrl as getBaseUrl, pendingQuestions, unreplied, unrepliedFor, unrepliedUnowned, claimReplies, getQuestion, setQuestionMailId, findOpenQuestion, updateQuestion, isPaused } from "./inbox.mjs";
import { loadState, saveState } from "./config.mjs";
import { startServer, probeExisting } from "./webserver.mjs";
import { resolveRoute, watchedMailboxes, toList, routeSummary, setProjectRoute, resolveReminder } from "./routes.mjs";
import { pollEmailReplies } from "./imap.mjs";

let serverPromise = null;

/** The reply link must be reachable: start the HTTP server if needed. */
export function ensureServer(cfg, keepAlive = false) {
  if (!serverPromise) {
    serverPromise = (async () => {
      const existing = await probeExisting(cfg.web.port);
      if (existing) return { reused: true, ...existing };
      return await startServer(cfg, keepAlive);
    })();
  }
  return serverPromise;
}

/**
 * Full pipeline: LLM judgement -> card -> SMS + email.
 * `status`: auto | done | needs_decision | failed
 */
export async function runNotify(input, opts = {}) {
  const cfg = loadConfig();
  const force = input.force === true;

  // pause (file ~/pi-notify/paused): no notification at all, from any entry point (CLI, MCP, extension)
  if (isPaused() && !opts.ignorePause) {
    return {
      needs_human: false,
      kind: "done",
      urgency: "low",
      model: null,
      why: "pause active",
      suppressed: "pause",
      deliveries: [{ channel: "pause", ok: false, skipped: "pause active (/pi-notify-smart resume)" }],
      delivered: [],
      warning: null,
      card: null,
    };
  }

  // LEVEL GATE: with no receiver at any level (session/project/global),
  // this notification would go nowhere -> we do not even call the LLM.
  const preRoute = resolveRoute(cfg, input.project || null, input.session_id || null);
  if (!opts.dryRun && !preRoute.notify) {
    return {
      needs_human: false,
      kind: "done",
      urgency: "low",
      model: null,
      why: preRoute.muted ? "level muted (/notify stop)" : "no receiver configured",
      suppressed: preRoute.muted ? "muted" : "no_receiver",
      deliveries: [{ channel: "route", ok: false, skipped: preRoute.muted ? "muted" : "no receiver" }],
      delivered: [],
      warning: null,
      card: null,
      route: { scope: preRoute.scope, notify: false, to: preRoute.to, from: preRoute.from, sender_error: preRoute.senderError || null, levels: preRoute.levels },
      note: preRoute.hint || "enable with /notify <email> | /notify project <email> | /notify global <email>",
    };
  }

  const verdict = await judge(input, cfg);
  const card = normalize(verdict, input);
  const route = preRoute.scope ? preRoute : resolveRoute(cfg, card.project, input.session_id || null);

  // reply question: ALWAYS (both a decision and a finished task must be able to receive
  // a follow-up / new requirements by email)
  let reply = null;
  const defaultReplyText =
    card.kind === "decision" ? cfg.email.autoReplyText : cfg.email.continueReplyText || cfg.email.autoReplyText;
  if (!input.no_reply) {
    if (cfg.web.enabled) await ensureServer(cfg);
    // one open question per project/session: update it instead of stacking nagging mails.
    // EXCLUSIVE slot rule: only decision/failure cards may reuse (and be blocked by) an open
    // question. A "done" card never reuses and never blocks: it gets its own question + email.
    const exclusive = card.kind !== "done";
    // a card whose THREAD is still open is reused too: the human may answer it several times
    let q = cfg.notify.reuseOpenQuestion && exclusive ? findOpenQuestion(card.project, input.session_id || null, { exclusiveOnly: true, liveThread: cfg.notify.thread?.enabled !== false }) : null;
    if (q) {
      // IMPORTANT: a question's routing is FROZEN at creation time (q.route).
      // It is what authorizes the sender and the reply mailbox; replacing it with the
      // current routing would let a broader level (project/global) answer a question
      // created for a private session. So we refresh the text, never the route.
      q = updateQuestion(q.id, {
        question: card.question || card.action || (card.kind === "decision" ? "Your decision is needed." : "Task done - reply to continue or add new requirements."),
        note: card.result,
        options: cfg.email.optionsAsButtons ? card.options || [] : [],
        autoReply: input.auto_reply || defaultReplyText,
        // the thread stays open while the session keeps working: each card refreshes the TTL
        expires: Date.now() + (cfg.web.ttlMinutes || 120) * 60_000,
      });
      q.reused = true;
    } else {
      q = newQuestion({
        project: card.project,
        question: card.question || card.action || (card.kind === "decision" ? "Your decision is needed." : "Task done - reply to continue or add new requirements."),
        options: cfg.email.optionsAsButtons ? card.options || [] : [],
        note: card.result,
        ttlMinutes: cfg.web.ttlMinutes,
        sessionId: input.session_id || null,
        autoReply: input.auto_reply || defaultReplyText,
        route: { scope: route.scope, to: route.to, from: route.from, account: route.account, imap: route.imap },
        kind: card.kind,
      });
    }
    const base = getBaseUrl(cfg);
    card.replyTag = `#pn:${q.id}`;
    card.autoReply = q.autoReply;
    if (cfg.web.enabled && cfg.email.showWebButtons) {
      card.links = {
        answer: questionLink(q, base),
        auto: optionLink(q, base, q.autoReply),
        options: cfg.email.optionsAsButtons ? (q.options || []).map((o) => ({ label: o, url: optionLink(q, base, o) })) : [],
      };
    }
    reply = {
      question_id: q.id,
      reply_tag: card.replyTag,
      reply_url: card.links?.answer || null,
      auto_reply_text: q.autoReply,
      reused_existing_question: !!q.reused,
      reply_by: "email",
      route_scope: route.scope,
      expires: new Date(q.expires).toISOString(),
    };
  }

  const sms = cfg.sms.mode === "card" ? smsText(card, cfg) : pingText(card, cfg);

  // subject + mailto button (labels in the configured language, no hard-coded language)
  const L = LABELS[cfg.language] || LABELS.en;
  const kindLabel = card.kind === "decision" ? L.subjDecision : card.kind === "failure" ? L.subjFailure : L.subjDone;
  const icon = card.kind === "decision" ? "⚠️" : card.kind === "failure" ? "❌" : "✅";
  const tag = reply ? ` ${card.replyTag}` : "";
  const subject = `[pi-notify-smart] ${icon} ${kindLabel} · ${card.project}${tag}`;
  if (reply) {
    // the button must reply into a mailbox whose content we actually READ (otherwise the reply is lost)
    const watched = new Set(watchedMailboxes(cfg).map((b) => String(b.imap.user || "").toLowerCase()));
    const candidates = [...toList(route.to), ...toList(cfg.email?.to)];
    const replyTarget = candidates.find((a) => watched.has(String(a).toLowerCase())) || route.toPrimary;
    card.mailto = mailtoReply({ to: replyTarget, subject, body: reply.auto_reply_text || cfg.email.autoReplyText });
    card.replyToWatched = replyTarget;
  }

  // 1) render the card WITHOUT the inline image (otherwise self-reference)
  const rendered =
    cfg.card.renderImage && !opts.skipImage ? renderCardImage({ ...card, pngCid: null }, cfg) : { html: null, png: null, error: null };
  // 2) email body = card with the inline image (+ maybe the local page link)
  const mailCard = { ...card, pngCid: rendered.png ? "piCard" : null };
  if (reply && cfg.email.showWebButtons && card.links?.answer) {
    mailCard.pageLink = card.links.answer;
  }
  const htmlBody = htmlCard(mailCard, cfg);
  const textBodyMail = [
    `${kindLabel} · ${card.project} (${card.time})`,
    "",
    card.output,
    "",
    card.needs_human ? `${L.action}: ${card.question || card.action || ""}` : `${L.action}: ${card.action || L.noAction}`,
    reply ? `
${L.hint}: ${reply.reply_tag}` : "",
    reply ? `${L.btn}: ${reply.auto_reply_text}` : "",
  ]
    .filter((x) => x !== "")
    .join("\n");

  const key = dedupeKey(input);
  const dup = !force && alreadyNotified(key);

  const deliveries = [];
  const smsWant = cfg.sms.policy === "always" || (cfg.sms.policy === "decision_only" && card.needs_human);
  let mailWant = cfg.email.policy === "all" || (cfg.email.policy === "decision_only" && card.needs_human);

  // one email notification per session and per cooldown window
  const st = loadState();
  st.mailBySession = st.mailBySession || {};
  const skey = input.session_id || `proj:${card.project}`;
  const last = st.mailBySession[skey] || 0;
  if (mailWant && cfg.notify.oneEmailPerSession && Date.now() - last < cfg.notify.perSessionCooldownSec * 1000 && !input.force) {
    mailWant = false;
    card.cooldownLeftSec = Math.ceil((cfg.notify.perSessionCooldownSec * 1000 - (Date.now() - last)) / 1000);
  }

  // one "live" notification per project/session:
  // if an open question already exists, refresh it without re-sending an email
  if (mailWant && reply?.reused_existing_question && !input.force) {
    mailWant = false;
    card.openQuestionId = reply.question_id;
  }

  if (!opts.dryRun && !dup) {
    deliveries.push(
      smsWant
        ? await sendSms(sms, cfg)
        : { channel: "sms", ok: false, skipped: `sms.policy=${cfg.sms.policy} (no human decision required)` },
    );
    deliveries.push(
      mailWant
        ? await sendEmail({ subject, html: htmlBody, pngPath: rendered.png, text: textBodyMail }, cfg, route)
        : { channel: "email", ok: false, skipped: `email.policy=${cfg.email.policy}${card.cooldownLeftSec ? ` (refresh in ${card.cooldownLeftSec}s)` : ""}` },
    );
    if (mailWant) {
      st.mailBySession[skey] = Date.now();
      saveState(st);
    }
    markNotified(key);
  }

  const deliveredChannels = deliveries.filter((d) => d.ok).map((d) => d.channel);
  if (reply) {
    const mail = deliveries.find((d) => d.channel === "email");
    if (mail?.ok) {
      const qNow = getQuestion(reply.question_id);
      updateQuestion(reply.question_id, {
        mailMsgId: mail.messageId || null,
        emailsSent: (qNow?.emailsSent || 0) + 1,
        lastMailAt: Date.now(),
      });
      reply.mail_message_id = mail.messageId || null;
      reply.emails_sent = (qNow?.emailsSent || 0) + 1;
    }
  }
  const errored = deliveries.filter((d) => !d.ok && d.error);
  const intentionalSkip = deliveries.some((d) => !d.ok && d.skipped && /cooldown|refresh|question|disabled|muted|no receiver/i.test(d.skipped));
  const warn =
    !opts.dryRun && !dup && !deliveredChannels.length && (smsWant || mailWant) && errored.length > 0 && !intentionalSkip
      ? "ALERT: no channel delivered -> the human received nothing (email not configured / sms disabled)"
      : null;

  return {
    needs_human: card.needs_human,
    kind: card.kind,
    urgency: card.urgency,
    model: verdict._model,
    judged_by: verdict._degraded ? "heuristic (invalid JSON)" : "LLM",
    why: card.why,
    card,
    sms_text: sms,
    sms_chars: sms.length,
    card_html: rendered.html,
    card_png: rendered.png,
    card_png_error: rendered.error || null,
    email_inline_image: !!(rendered.png && cfg.email.inlineCard),
    suppressed:
      card.openQuestionId || card.cooldownLeftSec
        ? card.openQuestionId
          ? `question_already_open:${card.openQuestionId}`
          : `cooldown:${card.cooldownLeftSec}s`
        : null,
    deduped: dup,
    dry_run: !!opts.dryRun,
    delivered: deliveredChannels,
    warning: warn,
    reply,
    route: {
      scope: route.scope,
      notify: route.notify,
      to: route.to,
      from: route.from,
      from_addr: route.fromAddr || null,
      account: route.account,
      sender_error: route.senderError || null,
      reply_mailbox: route.imap?.enabled ? `${route.imap.user}@${route.imap.host}:${route.imap.port}/${route.imap.mailbox}` : null,
    },
    policy: { sms: cfg.sms.policy, email: cfg.email.policy, sms_sent: smsWant, email_sent: mailWant },
    deliveries,
    note: dup
      ? "Notification already sent less than 15 min ago (identical retry) -> ignored. Use force:true to resend."
      : opts.dryRun
        ? "dry_run: nothing was sent"
        : undefined,
  };
}

/** Direct question to the human (not a task report): SMS + email with buttons. */
export async function askHuman(input, opts = {}) {
  return runNotify(
    {
      project: input.project,
      task_goal: input.reason || "A human decision is expected",
      result: input.note || "",
      status: "needs_decision",
      question: input.question,
      options: input.options || [],
      artifacts: input.artifacts || [],
      hard_requirement: "The agent is blocked waiting for the human reply",
      force: input.force,
    },
    opts,
  );
}

/** short readable list of the thread close keywords ("#close / #stop / #end") */
function closeKeywords(cfg) {
  return (cfg.notify?.thread?.closeKeywords || ["#close"]).slice(0, 3).join(" / ");
}

/**
 * Reminders for unanswered cards (notify.reminder: intervalMin x maxTotal).
 * Resends the SAME question by email (same #pn: tag -> the reply still injects),
 * showing "Reminder n/maxTotal". Stops after maxTotal emails in total (the first one counts).
 * Filter: { sessionId, project } -> only questions owned the same way as the notifier.
 */
export async function runReminders({ sessionId = null, project = null } = {}) {
  const cfg = loadConfig();
  const R = cfg.notify.reminder || {};
  if (!cfg.email.enabled) return { sent: [], skipped: "email disabled" };
  const seenPolicies = [];
  const L = LABELS[cfg.language] || LABELS.en;
  const base = getBaseUrl(cfg);
  const escH = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const out = [];
  for (const q0 of pendingQuestions()) {
    if (q0.replyCount) continue; // the thread already has a reply: no more nagging, appends stay possible
    if (sessionId && q0.sessionId !== sessionId) continue;
    if (project && q0.project !== project) continue;
    // the reminder policy is resolved per card, through the routing levels (session > project > global)
    const P = resolveReminder(cfg, q0.project, q0.sessionId || null);
    seenPolicies.push(`${P.source}:${P.enabled ? P.maxTotal - 1 : "off"}`);
    if (!P.enabled || P.maxTotal <= 1) continue; // 0 reminders: the first email was the last one
    const intervalMs = Math.max(60_000, P.intervalMin * 60_000);
    const maxTotal = P.maxTotal;
    const sentCount = q0.emailsSent ?? 1; // pre-counter question: its first email already went out
    if (sentCount >= maxTotal) continue;
    if (Date.now() - (q0.lastMailAt || q0.created) < intervalMs) continue;
    const route = resolveRoute(cfg, q0.project, q0.sessionId || null);
    if (!route.notify) continue;
    const n = sentCount + 1;
    const link = questionLink(q0, base);
    const subject = `[pi-notify-smart] \ud83d\udd01 ${L.subjReminder} ${n}/${maxTotal} · ${q0.project} #pn:${q0.id}`;
    const text = [
      `${L.subjReminder} ${n}/${maxTotal} · ${q0.project}`,
      "",
      q0.question,
      q0.note ? String(q0.note).slice(0, 1500) : "",
      "",
      `${L.hint}: #pn:${q0.id}`,
      link,
      `${q0.replyCount ? `thread: ${q0.replyCount} reply(ies) already received` : "this card is unanswered"}`,
      `Close this card and stop the reminders: ${closeLink(q0, base)}`,
      `(or just reply  ${closeKeywords(cfg)}  to this email)`,
    ]
      .filter((x) => x !== "")
      .join("\n");
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111827">` +
      `<p><b>\ud83d\udd01 ${escH(L.subjReminder)} ${n}/${maxTotal}</b> · ${escH(q0.project)}</p>` +
      `<p style="font-size:17px">${escH(q0.question)}</p>` +
      (q0.note ? `<pre style="white-space:pre-wrap;color:#374151">${escH(String(q0.note).slice(0, 1500))}</pre>` : "") +
      `<p>${escH(L.hint)}: <b>#pn:${q0.id}</b></p>` +
      `<p><a href="${link}">${escH(link)}</a></p>` +
      (q0.replyCount ? `<p style="color:#6b7280">thread: <b>${q0.replyCount}</b> reply(ies) already received - answer this same email again to ADD a requirement</p>` : "") +
      `<p><a href="${closeLink(q0, base)}" style="color:#6b7280">Close this card (stop reminders)</a> · or reply <code>${escH(closeKeywords(cfg))}</code></p>` +
      `<p style="color:#6b7280">pi-notify · ${escH(base)}</p></div>`;
    const mail = await sendEmail({ subject, html, text }, cfg, route);
    // on failure: back off (lastMailAt moves) but do NOT consume one of the 5 slots
    updateQuestion(q0.id, { lastMailAt: Date.now(), ...(mail.ok ? { emailsSent: n, reminderMailMsgId: mail.messageId || null } : {}) });
    out.push({ question_id: q0.id, reminder: n, ok: !!mail.ok, error: mail.error || mail.skipped || null });
  }
  const dft = resolveReminder(cfg, project, sessionId);
  return {
    sent: out,
    intervalMin: dft.intervalMin,
    maxTotal: dft.maxTotal,
    reminders: Math.max(0, dft.maxTotal - 1),
    source: dft.source,
    policies: [...new Set(seenPolicies)],
  };
}

export { pendingQuestions, unreplied, unrepliedFor, unrepliedUnowned, claimReplies, getQuestion, pollEmailReplies };
