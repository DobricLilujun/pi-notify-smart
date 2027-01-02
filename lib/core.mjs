import fs from "node:fs";
import { loadConfig } from "./config.mjs";
import { judge, heuristicVerdict } from "./judge.mjs";
import { normalize, smsText, pingText, renderCardImage, htmlCard, buildReminderCard, buildProgressCard, buildHaltedCard, mailtoReply, LABELS, subjectTitle, stageImages, mascotAsset, buildSuggestedReply, buildReplyDraft, normalizeOptions } from "./card.mjs";
import { sendSms, sendEmail, sendReplyAck, dedupeKey, alreadyNotified, markNotified } from "./notify.mjs";
import { newQuestion, questionLink, optionLink, threadLink, closeLink, baseUrl as getBaseUrl, pendingQuestions, unreplied, unrepliedFor, unrepliedUnowned, claimReplies, getQuestion, setQuestionMailId, findOpenQuestion, updateQuestion, isPaused, openThreads, repliesFor, closeQuestion } from "./inbox.mjs";
import { loadState, saveState, patchState } from "./config.mjs";
import { startServer, probeExisting } from "./webserver.mjs";
import { resolveRoute, watchedMailboxes, toList, routeSummary, setProjectRoute, resolveReminder, resolveProgress, resolveHalted, resolveImages } from "./routes.mjs";
import { pollEmailReplies } from "./imap.mjs";
import { newSecretRequest, getSecretRequest, takeDeliveredSecret, cancelSecret, purgeSecrets, redactSecrets } from "./vault.mjs";
import { buildSecretCard, buildBlockedCard, subjectTitle as _subjectTitle } from "./card.mjs";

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

  const llmOverride = input.llm_provider || input.llm_model ? { provider: input.llm_provider, model: input.llm_model } : null;
  // The agent already declared the status most of the time. When it did, ASKING NOBODY: the card
  // goes out immediately, so a loaded serving box can never delay a notification. The judge is
  // reserved for "auto" reports and for questions, where the human's answer is actually needed.
  const explicit = input.status === "done" || input.status === "failed";
  const verdict =
    explicit && cfg.llm.skipWhenExplicitStatus !== false
      ? heuristicVerdict(input, "status declared by the agent - the model was not asked")
      : await judge(input, cfg, { llmOverride });
  const card = normalize(verdict, input);
  const route = preRoute.scope ? preRoute : resolveRoute(cfg, card.project, input.session_id || null);

  // reply question: ALWAYS (both a decision and a finished task must be able to receive
  // a follow-up / new requirements by email)
  let reply = null;
  const defaultReplyText =
    card.kind === "decision" ? cfg.email.autoReplyText : cfg.email.continueReplyText || cfg.email.autoReplyText;
  // the one-click reply is PREFILLED with a concrete plan (numbered options when there are any),
  // so the human can answer "2" instead of typing a sentence
  const suggestedReply = input.auto_reply || card.autoReply || buildSuggestedReply(card, defaultReplyText);
  if (!input.no_reply) {
    if (cfg.web.enabled) await ensureServer(cfg);
    // one open question per project/session: update it instead of stacking nagging mails.
    // EXCLUSIVE slot rule: only decision/failure cards may reuse (and be blocked by) an open
    // question. A "done" card never reuses and never blocks: it gets its own question + email.
    const exclusive = card.kind !== "done";
    // Only an UNANSWERED open decision/failure card should suppress duplicate emails.
    // Once the human has already answered it, its thread stays open for appends, but the
    // agent's next completed turn must send a fresh notification instead of being silently swallowed.
    let q = cfg.notify.reuseOpenQuestion && exclusive ? findOpenQuestion(card.project, input.session_id || null, { exclusiveOnly: true, liveThread: false }) : null;
    if (q) {
      // IMPORTANT: a question's routing is FROZEN at creation time (q.route).
      // It is what authorizes the sender and the reply mailbox; replacing it with the
      // current routing would let a broader level (project/global) answer a question
      // created for a private session. So we refresh the text, never the route.
      q = updateQuestion(q.id, {
        question: card.question || card.action || (card.kind === "decision" ? "Your decision is needed." : "Task done - reply to continue or add new requirements."),
        note: card.result,
        options: cfg.email.optionsAsButtons ? card.options || [] : [],
        autoReply: suggestedReply,
        // the thread stays open while the session keeps working: each card refreshes the TTL
        expires: Date.now() + (cfg.web.ttlMinutes || 2880) * 60_000,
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
        autoReply: suggestedReply,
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

  // subject + mailto button (labels in the configured language, no hard-coded language);
  // the family prefix (ACTION NEEDED / REMINDER / done) comes from the tone in ONE place
  const L = LABELS[cfg.language] || LABELS.en;
  // `no_reply` means "do not open a decision thread for this", NOT "leave the human with no way to
  // answer": a status thread (kind done, never reminds) is used instead, so the mail keeps its button
  const statusDoor = reply ? null : statusThread(card.project, input.session_id || null, cfg, subjectTitle(card.kind, L));
  const tag = reply ? ` ${card.replyTag}` : statusDoor ? ` #pn:${statusDoor.id}` : "";
  const subject = `[pi-notify-smart] ${subjectTitle(card.kind, L)} · ${card.project}${tag}`;
  if (reply) {
    // the button must reply into a mailbox whose content we actually READ (otherwise the reply is lost)
    const watched = new Set(watchedMailboxes(cfg).map((b) => String(b.imap.user || "").toLowerCase()));
    const candidates = [...toList(route.to), ...toList(cfg.email?.to)];
    const replyTarget = candidates.find((a) => watched.has(String(a).toLowerCase())) || route.toPrimary || candidates[0];
    card.mailto = mailtoReply({ to: replyTarget, subject, body: buildReplyDraft({ question: card.question || card.action, options: card.options, plan: reply.auto_reply_text || cfg.email.autoReplyText }) });
    card.replyToWatched = replyTarget;
    // the human may attach files to the reply (email attachment or web card): the agent reads them
    card.attachNote = cfg.notify?.attach?.enabled === false ? null : L.attachHint;
  } else if (statusDoor) {
    card.replyTag = `#pn:${statusDoor.id}`;
    card.mailto = replyMailtoFor(statusDoor, route, cfg, `Re: [pi-notify-smart] ${subjectTitle(card.kind, L)} · ${card.project} #pn:${statusDoor.id}`);
    card.attachNote = cfg.notify?.attach?.enabled === false ? null : L.attachHint;
  }

  // 1) render the card WITHOUT the inline image (otherwise self-reference)
  const rendered =
    cfg.card.renderImage && !opts.skipImage ? renderCardImage({ ...card, pngCid: null }, cfg) : { html: null, png: null, error: null };
  // 2) email body = card with the inline image
  const mailCard = { ...card, pngCid: rendered.png ? "piCard" : null };
  // verification images: explicit input.images (+ artifacts auto-detect only if enabled). They
  // are COPIED into the store under the question id, then embedded by CID and served on the page.
  // the policy is per level (session > project > global), like every other switch
  const IMG = resolveImages(cfg, card.project, input.session_id || null);
  let wantImages = Array.isArray(input.images) ? input.images.map(String).filter(Boolean) : [];
  if (IMG.autoDetect && !wantImages.length) wantImages = (card.artifacts || []).map(String).filter((a) => /\.(png|jpe?g|webp)$/i.test(a));
  if (wantImages.length) {
    const staged = stageImages(wantImages, { qid: reply?.question_id || null, cfg: { ...cfg, notify: { ...cfg.notify, images: IMG } } });
    mailCard.images = staged.staged;
    mailCard.imagesDropped = staged.dropped;
    if (reply?.question_id && staged.staged.length) {
      updateQuestion(reply.question_id, { images: staged.staged.map((s) => ({ name: s.name, orig: s.orig, bytes: s.bytes })) });
    }
  }
  const choices = normalizeOptions(mailCard.options || []);
  const htmlBody = htmlCard(mailCard, cfg);
  const textBodyMail = [
    `${subjectTitle(card.kind, L)} · ${card.project} (${card.time})`,
    "",
    card.output,
    "",
    card.needs_human ? `${L.action}: ${card.question || card.action || ""}` : `${L.action}: ${card.action || L.noAction}`,
    // a text-only reader deserves the same numbered choices the card shows, one per line
    choices.length
      ? `\n${L.options}:\n${choices.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}\n${L.numberHint}`
      : "",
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
    const emailSender = opts.sendEmail || sendEmail;
    const smsSender = opts.sendSms || sendSms;
    deliveries.push(
      smsWant
        ? await smsSender(sms, cfg)
        : { channel: "sms", ok: false, skipped: `sms.policy=${cfg.sms.policy} (no human decision required)` },
    );
    const mailDelivery = mailWant
      ? await emailSender({ subject, html: htmlBody, pngPath: rendered.png, text: textBodyMail, images: mailCard.images || [] }, cfg, route)
      : { channel: "email", ok: false, skipped: `email.policy=${cfg.email.policy}${card.cooldownLeftSec ? ` (refresh in ${card.cooldownLeftSec}s)` : ""}` };
    deliveries.push(mailDelivery);
    // Only mark cooldown and dedupe when a delivery ACTUALLY succeeded — a transient SMTP/SMS
    // failure must never lock out retries for 90s / 15min.
    if (mailDelivery?.ok) {
      patchState((s) => {
        s.mailBySession = s.mailBySession || {};
        s.mailBySession[skey] = Date.now();
      });
    }
    if (deliveries.some((d) => d.ok)) {
      markNotified(key);
    }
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
    judged_by: verdict._degraded ? "heuristic" : "LLM",
    // what the judge actually did: debug it with `notify ... --llm-out /tmp/j.json`
    judge: {
      model: verdict._model || null,
      ms: verdict._ms ?? null,
      degraded: verdict._degraded ?? false,
      reason: verdict._degraded_reason || null,
      errors: (verdict._errors || []).slice(0, 3),
      tried: verdict._tried || [],
    },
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
export async function runReminders({ sessionId = null, project = null, send = sendEmail } = {}) {
  const cfg = loadConfig();
  if (!cfg.email.enabled) return { sent: [], skipped: "email disabled" };
  const seenPolicies = [];
  const L = LABELS[cfg.language] || LABELS.en;
  const base = getBaseUrl(cfg);
  const watched = new Set(watchedMailboxes(cfg).map((b) => String(b.imap.user || "").toLowerCase()));
  const out = [];
  for (const q0 of pendingQuestions()) {
    if (q0.replyCount) continue; // the thread already has a reply: no more nagging, appends stay possible
    if (q0.kind === "done") continue; // informational "Task done" cards never nag with reminders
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
    const subject = `[pi-notify-smart] ${subjectTitle("reminder", L)} ${n}/${maxTotal} · ${q0.project} #pn:${q0.id}`;
    const candidates = [...toList(route.to), ...toList(cfg.email?.to)];
    const replyTarget = candidates.find((a) => watched.has(String(a).toLowerCase())) || route.toPrimary;
    const mailto = replyTarget ? mailtoReply({ to: replyTarget, subject, body: q0.autoReply || cfg.email.autoReplyText }) : null;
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
    const card = buildReminderCard(q0, {
      n,
      maxTotal,
      mailto,
      pageLink: cfg.web.enabled && cfg.email.showWebButtons ? link : null,
      closeUrl: closeLink(q0, base),
      closeKeywords: closeKeywords(cfg),
    });
    const html = htmlCard(card, cfg);
    const mail = await send({ subject, html, text }, cfg, route);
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

/**
 * Record or close a session turn heartbeat in state.json under `beats[sessionId]`.
 * Shape: { turnId, startedAt, at, step, project, running, steps, triggerReply, progressSent, lastProgressAt, haltedSentTurnId, error }
 */
export function updateBeat({
  sessionId,
  project = null,
  turnId = null,
  step = null,
  start = false,
  end = false,
  reply = null,
  error = null,
  now = Date.now(),
} = {}) {
  if (!sessionId) return { ok: false, error: "session required" };
  // one lock + one fresh read for the whole operation: two Pi sessions beating at the same
  // moment must not lose each other's heartbeat, and a marker written by a scan must survive them
  return patchState((st) => {
  st.beats = st.beats || {};
  // old closed beats are pruned by saveState itself (a store-wide rule), not here: one writer
  // deleting keys from its own snapshot cannot delete them for the others
  const cur = st.beats[sessionId] || null;
  const cleanStep = step !== null && step !== undefined ? String(step).trim().slice(0, 160) : null;
  const cleanReply = reply !== null && reply !== undefined ? String(reply).trim().slice(0, 400) : null;
  const cleanError = error !== null && error !== undefined ? String(error).trim().slice(0, 400) : null;

  if (start) {
    const tid = turnId || `t${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const initStep = cleanStep || "started";
    st.beats[sessionId] = {
      turnId: tid,
      startedAt: now,
      at: now,
      step: initStep,
      project: project || cur?.project || "project",
      running: true,
      closedNormally: false,
      steps: cleanStep ? [{ at: now, step: initStep }] : [],
      triggerReply: cleanReply || null,
      progressSent: 0,
      lastProgressAt: null,
      haltedSentTurnId: cur?.turnId === tid ? cur.haltedSentTurnId || null : null,
      error: null,
    };
  } else if (end) {
    if (cur) {
      // Ignore a late --end from an earlier turn if a newer turn has already started
      if (!turnId || !cur.turnId || cur.turnId === turnId) {
        cur.running = false;
        cur.at = now;
        cur.closedNormally = !cleanError;
        if (cleanStep) cur.step = cleanStep;
        if (cleanError) cur.error = cleanError;
      }
    } else {
      st.beats[sessionId] = {
        turnId: turnId || `t${now.toString(36)}`,
        startedAt: now,
        at: now,
        step: cleanStep || "ended",
        project: project || "project",
        running: false,
        closedNormally: !cleanError,
        steps: [],
        triggerReply: null,
        progressSent: 0,
        lastProgressAt: null,
        haltedSentTurnId: null,
        error: cleanError || null,
      };
    }
  } else {
    // Step / error refresh: never resurrect a closed beat if a late fire-and-forget --step arrives after --end
    if (cur && !cur.running && (!turnId || cur.turnId === turnId)) {
      // A turn that closed normally must never produce a halted alert from a late event
      if (cleanError && !cur.closedNormally) {
        cur.error = cleanError;
        cur.at = now;
      }
      return { ok: true, sessionId, ignored: "beat closed", beat: cur };
    }
    if (!cur || (turnId && cur.turnId && cur.turnId !== turnId && !cur.running)) {
      const tid = turnId || `t${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const initStep = cleanStep || "running";
      st.beats[sessionId] = {
        turnId: tid,
        startedAt: now,
        at: now,
        step: initStep,
        project: project || cur?.project || "project",
        running: true,
        closedNormally: false,
        steps: cleanStep ? [{ at: now, step: initStep }] : [],
        triggerReply: cleanReply || null,
        progressSent: 0,
        lastProgressAt: null,
        haltedSentTurnId: null,
        error: cleanError || null,
      };
    } else if (!turnId || cur.turnId === turnId) {
      cur.at = now;
      if (project) cur.project = project;
      if (cleanStep) {
        cur.step = cleanStep;
        cur.steps = Array.isArray(cur.steps) ? cur.steps : [];
        const prev = cur.steps[cur.steps.length - 1];
        if (prev && prev.step === cleanStep) prev.at = now;
        else cur.steps.push({ at: now, step: cleanStep });
        if (cur.steps.length > 5) cur.steps = cur.steps.slice(-5);
      }
      if (cleanReply) cur.triggerReply = cleanReply;
      if (cleanError) cur.error = cleanError;
    }
  }
  return { ok: true, sessionId, beat: st.beats[sessionId] };
  });
}
/**
 * Turns THIS process has seen heartbeating. A card about a turn we never watched run is a guess,
 * not an observation: after a pi-web restart the store still holds running beats of sessions that
 * are long gone (or run an older extension), and the very first scan used to declare them
 * "Interrupted" and immediately "Ongoing". Silence is only meaningful once we heard the pulse.
 */
const witnessedTurns = new Set();
const turnKey = (sessionId, beat) => `${sessionId}|${beat?.turnId || "-"}`;

function cardElapsed(beat, now) {
  const min = Math.max(0, Math.round((now - (beat.startedAt || beat.at || now)) / 60_000));
  return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`;
}

/**
 * The mailto button of a status mail ("Still Working", "Interrupted", the receipt): every mail we
 * send must stay answerable, because a human reading it on a phone has no other way in.
 * The button replies into the card it belongs to - the subject carries `#pn:<id>`, which is how the
 * IMAP poll resolves a message back to a card.
 */
function replyMailtoFor(q, route, cfg, subjectLabel) {
  const watched = new Set(watchedMailboxes(cfg).map((b) => String(b.imap.user || "").toLowerCase()));
  const candidates = [...toList(route.to || []), ...toList(cfg.email?.to || [])];
  // prefer a mailbox whose content we actually READ; but never drop the button: any receiver of this
  // level is better than a mail with no way to answer
  const target = candidates.find((a) => watched.has(String(a).toLowerCase())) || route.toPrimary || candidates[0] || "";
  if (!target) return null;
  return mailtoReply({
    to: target,
    subject: subjectLabel,
    body: buildReplyDraft({ question: q?.question || "", options: q?.options || [], plan: q?.autoReply || cfg.email?.autoReplyText || "", lang: cfg.language }),
  });
}

/**
 * The card a status mail should answer into: the session's open card if it has one, otherwise a
 * quiet STATUS thread created for it ("done" kind - it never nags, it is only a door to reply).
 */
function statusThread(project, sessionId, cfg, title) {
  const open = findOpenQuestion(project || null, sessionId || null, { exclusiveOnly: false, liveThread: false });
  if (open) return open;
  const threads = openThreads().filter((q) => sessionId && q.sessionId === sessionId).sort((a, b) => (b.expires || 0) - (a.expires || 0));
  if (threads.length) return threads[0];
  const route = resolveRoute(cfg, project || null, sessionId || null);
  if (!route.notify) return null;
  return newQuestion({
    project: project || "pi",
    question: title,
    options: [],
    note: title,
    ttlMinutes: cfg.web?.ttlMinutes || 2880,
    sessionId: sessionId || null,
    autoReply: cfg.email?.continueReplyText || cfg.email?.autoReplyText || "",
    route: { scope: route.scope, to: route.to, from: route.from, account: route.account, imap: route.imap },
    kind: "done", // never reminds: a status door must not become spam
  });
}

/**
 * Periodic scan for running sessions: sends "Ongoing" progress cards according to
 * notify.progress (firstMin, everyMin, maxCards), resolved per level (session > project > global).
 * Stops immediately once the beat is closed (running === false).
 */
export async function runProgressScan({ now = Date.now(), send = sendEmail, cfg = null } = {}) {
  const C = cfg || loadConfig();
  if (isPaused()) return { sent: [], skipped: "paused" };
  if (!C.email?.enabled) return { sent: [], skipped: "email disabled" };
  const st = loadState();
  const beats = st.beats || {};
  const L = LABELS[C.language] || LABELS.en;
  const out = [];

  for (const [sessionId, beat] of Object.entries(beats)) {
    if (!beat || !beat.running) continue;
    const P = resolveProgress(C, beat.project || null, sessionId);
    if (!P.enabled || P.maxCards <= 0) continue;

    // A turn can be quiet for many minutes inside ONE long tool call, so the beat's age says
    // nothing on its own when the Pi SESSION is still pinging us every 10s. When we have a
    // session liveness stamp, trust it; otherwise fall back to beat freshness so orphan beats
    // from before a restart are never misreported as Ongoing.
    const H0 = resolveHalted(C, beat.project || null, sessionId);
    const lastSeen = Number(st.sessions?.[sessionId]?.ts) || 0;
    if (lastSeen) {
      if (now - lastSeen >= H0.liveGraceSec * 1000) continue;
      witnessedTurns.add(turnKey(sessionId, beat));
    } else {
      const silentForMs = now - (beat.at || beat.startedAt || now);
      if (silentForMs < H0.afterMin * 60_000) witnessedTurns.add(turnKey(sessionId, beat));
      else continue;
    }

    const sentCount = Number(beat.progressSent || 0);
    if (sentCount >= P.maxCards) continue;

    if (sentCount === 0) {
      if (now - (beat.startedAt || now) < P.firstMin * 60_000) continue;
    } else {
      if (now - (beat.lastProgressAt || 0) < P.everyMin * 60_000) continue;
    }

    const route = resolveRoute(C, beat.project || null, sessionId);
    if (!route.notify) continue;

    const mascot = mascotAsset();
    // every mail stays answerable: aim it at this session's card (or open a quiet status one)
    const thread = statusThread(beat.project || null, sessionId, C, `${L.subjProgress}`);
    const threadTag = thread ? ` #pn:${thread.id}` : "";
    const card = buildProgressCard(beat, {
      now,
      mascotCid: mascot?.cid || null,
      replyTag: thread ? `#pn:${thread.id}` : null,
      mailto: thread ? replyMailtoFor(thread, route, C, `Re: [pi-notify-smart] ${subjectTitle("progress", L)} (${cardElapsed(beat, now)}) · ${beat.project}${threadTag}`) : null,
    });
    if (thread) card.question = L.statusAppend;
    const html = htmlCard(card, C);
    const subject = `[pi-notify-smart] ${subjectTitle("progress", L)} (${card.elapsed}) · ${card.project}${threadTag}`;
    const text = [
      `${L.subjProgress} (${card.elapsed}) · ${card.project}`,
      "",
      card.triggerReply ? `${L.progressTrigger}: ${card.triggerReply}` : "",
      `${L.progressCurrent}: ${card.step}`,
      card.steps.length ? `${L.progressRecent}:\n${card.steps.map((s) => `- ${typeof s === "string" ? s : s.step}`).join("\n")}` : "",
      "",
      L.progressRunning,
    ]
      .filter((x) => x !== "")
      .join("\n");

    const mail = await send({ subject, html, text, images: mascot ? [mascot] : [], references: thread?.mailMsgId ? [thread.mailMsgId] : [] }, C, route);
    if (mail?.ok) {
      // patch this beat from a FRESH read: the snapshot loaded at scan start is already stale
      // after a multi-second SMTP send, and saving it used to erase everyone else's writes
      patchState((s) => {
        const b = (s.beats || (s.beats = {}))[sessionId];
        if (!b) return;
        b.progressSent = Number(b.progressSent || 0) + 1;
        b.lastProgressAt = now;
      });
    }
    out.push({
      sessionId,
      turnId: beat.turnId,
      project: card.project,
      progress: sentCount + 1,
      ok: !!mail?.ok,
      error: mail?.error || mail?.skipped || null,
    });
  }

  return { sent: out };
}

async function sendHaltedAlert(sessionId, beat, { now, send, cfg, reason }) {
  const L = LABELS[cfg.language] || LABELS.en;
  const route = resolveRoute(cfg, beat.project || null, sessionId);
  if (!route.notify) return { sent: false, skipped: "no receiver" };

  const base = getBaseUrl(cfg);
  // "Interrupted" is the most actionable mail there is - it must carry the button too
  const thread = statusThread(beat.project || null, sessionId, cfg, `${L.subjHalted}`);
  const threadTag = thread ? ` #pn:${thread.id}` : "";
  const card = buildHaltedCard(beat, {
    now,
    baseUrl: base,
    replyTag: thread ? `#pn:${thread.id}` : null,
    mailto: thread ? replyMailtoFor(thread, route, cfg, `Re: [pi-notify-smart] ${subjectTitle("halted", L)} · ${beat.project}${threadTag}`) : null,
  });
  if (thread) card.question = L.statusAppend;
  const html = htmlCard(card, cfg);
  const subject = `[pi-notify-smart] ${subjectTitle("halted", L)} · ${card.project}${threadTag}`;
  const text = [
    `${L.subjHalted} (${card.elapsed}) · ${card.project}`,
    "",
    card.error ? `${L.haltedError}: ${card.error}` : "",
    `${L.haltedLastStep}: ${card.step}`,
    `${L.haltedElapsed}: ${card.elapsed}`,
    "",
    L.haltedAction,
    card.baseUrl ? `${L.haltedOpen}: ${card.baseUrl}` : "",
  ]
    .filter((x) => x !== "")
    .join("\n");

  const mail = await send({ subject, html, text, references: thread?.mailMsgId ? [thread.mailMsgId] : [] }, cfg, route);
  return {
    sent: true,
    ok: !!mail?.ok,
    sessionId,
    turnId: beat.turnId,
    project: card.project,
    reason,
    error: mail?.error || mail?.skipped || null,
  };
}

/**
 * Periodic scan for stalled or explicitly errored turns: sends at most ONE loud red
 * "Interrupted - go back to Pi" card per turnId. A turn that closed normally never produces one.
 */
export async function runHaltedScan({ now = Date.now(), send = sendEmail, cfg = null } = {}) {
  const C = cfg || loadConfig();
  if (isPaused()) return { sent: [], skipped: "paused" };
  if (!C.email?.enabled) return { sent: [], skipped: "email disabled" };
  const st = loadState();
  const beats = st.beats || {};
  const out = [];

  for (const [sessionId, beat] of Object.entries(beats)) {
    if (!beat) continue;
    // Exactly ONE halted card per turnId
    if (beat.turnId && beat.haltedSentTurnId === beat.turnId) continue;
    // A turn that closed normally must never produce a halted card
    if (beat.closedNormally) continue;

    const hasError = Boolean(beat.error);
    if (!beat.running && !hasError) continue;

    const H = resolveHalted(C, beat.project || null, sessionId);
    if (!H.enabled) continue;

    const staleMs = now - (beat.at || beat.startedAt || now);
    const isStale = beat.running && staleMs >= H.afterMin * 60_000;
    if (!hasError && !isStale) {
      witnessedTurns.add(turnKey(sessionId, beat)); // the pulse exists right now: remember it
      continue;
    }
    // Is the PI SESSION itself still talking to us? While a Pi session lives, its extension asks
    // for replies every 10s, so a fresh stamp PROVES the agent is alive - even when one tool call
    // (a 10-minute build, a `sleep 240`, a subagent workflow) has made the TURN quiet for minutes.
    // A quiet turn is the Ongoing card's business; "Interrupted" is reserved for a dead session.
    const liveMs = now - (Number(st.sessions?.[sessionId]?.ts) || 0);
    if (!hasError && liveMs < H.liveGraceSec * 1000) {
      witnessedTurns.add(turnKey(sessionId, beat));
      continue;
    }
    // silence we never preceded by a pulse = an orphan from before this process started, or a
    // session whose extension is too old to beat: not something the human can act on
    if (!hasError && !witnessedTurns.has(turnKey(sessionId, beat))) continue;

    const res = await sendHaltedAlert(sessionId, beat, {
      now,
      send,
      cfg: C,
      reason: hasError ? "error" : "stale",
    });
    if (!res.sent) continue;
    if (res.ok) {
      patchState((s) => {
        const b = (s.beats || (s.beats = {}))[res.sessionId];
        if (!b) return;
        b.haltedSentTurnId = res.turnId || b.turnId || "sent";
        b.haltedSentAt = now;
      });
    }
    out.push({
      sessionId: res.sessionId,
      turnId: res.turnId,
      project: res.project,
      reason: res.reason,
      ok: res.ok,
      error: res.error,
    });
  }

  return { sent: out };
}

/**
 * Explicitly report a turn error and immediately emit ONE halted card for that turnId
 * (deduped against runHaltedScan via haltedSentTurnId).
 */
export async function reportHalted({
  sessionId,
  project = null,
  turnId = null,
  step = null,
  error = "Interrupted",
  now = Date.now(),
  send = sendEmail,
  cfg = null,
} = {}) {
  if (!sessionId) return { ok: false, error: "session required" };
  const errMsg = String(error || "Interrupted").trim().slice(0, 400);
  updateBeat({ sessionId, project, turnId, step, error: errMsg, now });

  const C = cfg || loadConfig();
  if (isPaused()) return { ok: false, skipped: "paused" };
  if (!C.email?.enabled) return { ok: false, skipped: "email disabled" };

  const st = loadState();
  const beat = st.beats?.[sessionId];
  if (!beat) return { ok: false, skipped: "no beat" };
  if (beat.closedNormally) return { ok: false, skipped: "closed normally" };
  if (beat.turnId && beat.haltedSentTurnId === beat.turnId) return { ok: false, skipped: "already sent" };

  const H = resolveHalted(C, beat.project || null, sessionId);
  if (!H.enabled) return { ok: false, skipped: "halted disabled" };

  const res = await sendHaltedAlert(sessionId, beat, { now, send, cfg: C, reason: "error" });
  if (!res.sent) return { ok: false, skipped: res.skipped || "no receiver" };
  if (res.ok) {
    patchState((s) => {
      const b = (s.beats || (s.beats || {}))[sessionId];
      if (!b) return;
      b.haltedSentTurnId = res.turnId || b.turnId || "sent";
      b.haltedSentAt = now;
    });
  }
  return res;
}

export { pendingQuestions, unreplied, unrepliedFor, unrepliedUnowned, claimReplies, getQuestion, pollEmailReplies, sendReplyAck };

// ---------------------------------------------------------------------------
// 🔐 SECRET INPUT and ⏸ BLOCKED cards (a blocked Pi needs a human, now)
//
// A credential must never travel by e-mail and must never enter the model's context: it is
// encrypted in the human's browser, stored as ciphertext, decrypted by this machine only, and
// handed straight to the waiting command (stdin / env / SSH_ASKPASS). The model only ever learns
// that the credential arrived.
// ---------------------------------------------------------------------------

export function secretPageUrl(req, cfg) {
  return `${getBaseUrl(cfg)}/s/${encodeURIComponent(req.id)}?t=${encodeURIComponent(req.token)}`;
}

function inputPageOfQuestion(q, cfg) {
  if (!q?.secretId) return null;
  const req = getSecretRequest(q.secretId);
  return req ? secretPageUrl(req, cfg) : null;
}

/**
 * Ask the human for a credential (an SSH password, a sudo passphrase, a 2FA code...).
 * Creates a vault request (keypair stays local), an inbox card (so it is listed, reminded,
 * closable) and sends it. Returns the ids; never returns a secret.
 */
export async function requestSecret({ project, session_id = null, prompt, target = "", ttlMin = 10, note = "", send = sendEmail } = {}) {
  const cfg = loadConfig();
  if (isPaused()) return { ok: false, skipped: "paused" };
  if (!prompt) return { ok: false, error: "prompt is required" };
  const route = resolveRoute(cfg, project, session_id);
  if (!route.notify) return { ok: false, skipped: "no receiver", project };
  const L = LABELS[cfg.language] || LABELS.en;

  const req = newSecretRequest({ project, prompt, target, ttlMin, note });
  const page = secretPageUrl(req, cfg);
  const q = newQuestion({
    project,
    question: String(prompt).slice(0, 200),
    options: [],
    note: note || `secure input${target ? ` for ${target}` : ""}`,
    ttlMinutes: Math.max(1, Number(ttlMin) || 10),
    sessionId: session_id || null,
    autoReply: null,
    route: { scope: route.scope, to: route.to, from: route.from, account: route.account, imap: route.imap },
    kind: "secret",
  });
  const card = buildSecretCard(req, cfg, { pageUrl: page });
  const subject = `[pi-notify-smart] ${subjectTitle("secret", L)} · ${project} #pn:${q.id}`;
  const left = Math.max(0, Math.round((req.expires - Date.now()) / 60_000));
  const text = [
    `${L.subjSecret} · ${project} (${card.time})`,
    "",
    `${L.secretPrompt}: ${prompt}`,
    target ? `${L.secretTarget}: ${target}` : "",
    `${L.secretExpires}: ${left} min`,
    "",
    L.secretBtn,
    page,
    "",
    L.secretWarn,
    "",
    `${L.hint}: #pn:${q.id}`,
  ]
    .filter((x) => x !== "")
    .join("\n");
  const mail = await send({ subject, html: htmlCard(card, cfg), text }, cfg, route);
  updateQuestion(q.id, { emailsSent: mail?.ok ? 1 : 0, lastMailAt: Date.now(), mailMsgId: mail?.messageId || null, secretId: req.id });
  if (cfg.web?.enabled) await ensureServer(cfg).catch(() => {});
  return {
    ok: !!mail?.ok,
    question_id: q.id,
    secret: { id: req.id, keyPrint: req.keyPrint, expires: new Date(req.expires).toISOString(), input_page: page },
    delivered: mail?.ok ? ["email"] : [],
    deliveries: [mail],
    route: { scope: route.scope, to: route.to },
    error: mail?.ok ? null : mail?.error || mail?.skipped || null,
  };
}

/**
 * Wait for the human's encrypted input, then hand it to the caller exactly once.
 * A prose answer (e.g. "use the key in ~/.ssh") also stops the wait, so a session is never left
 * hanging on a question the human answered differently.
 */
export async function waitForSecretAnswer({ secretId, questionId = null, timeoutMs = 600_000, pollMs = 1000, onTick = null } = {}) {
  const req0 = getSecretRequest(secretId);
  if (!req0) return { ok: false, error: "unknown secret request" };
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 600_000);
  for (;;) {
    const req = getSecretRequest(secretId);
    if (!req) return { ok: false, error: "the request was burned (already served?)" };
    if (req.status === "delivered") return takeDeliveredSecret(secretId);
    if (req.status === "cancelled") return { ok: false, skipped: "cancelled" };
    if (req.status === "expired" || Date.now() > req.expires) return { ok: false, error: "expired: the human did not answer in time" };
    if (questionId) {
      const prose = repliesFor(questionId).filter((r) => !/^(?:\s*)$/.test(r.answer || ""));
      if (prose.length) {
        const last = prose[prose.length - 1];
        return { ok: false, answeredInProse: true, answer: redactSecrets(last.answer), source: last.source, at: last.at };
      }
    }
    if (Date.now() >= deadline) return { ok: false, error: "timeout: no input received" };
    onTick?.(req);
    await new Promise((r) => setTimeout(r, Math.max(250, pollMs)));
  }
}

/**
 * Report the arrival of the human's encrypted input WITHOUT consuming it: the waiting command is
 * the only thing allowed to open it (`secret run` / `askpass` / `take`). A prose answer also stops
 * the watch, so nobody waits on a question the human answered differently.
 */
export async function watchSecretAnswer({ secretId, questionId = null, timeoutMs = 900_000, pollMs = 1000, onTick = null } = {}) {
  if (!getSecretRequest(secretId)) return { ok: false, error: "unknown secret request" };
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 900_000);
  for (;;) {
    const r = getSecretRequest(secretId);
    if (!r) return { ok: false, error: "the request was already served and burned" };
    if (r.status === "delivered") return { ok: true, arrived: true, secretId, bytes: r.bytes ?? null, print: r.print ?? null };
    if (r.status === "cancelled") return { ok: false, skipped: "cancelled" };
    if (r.status === "expired" || Date.now() > r.expires) return { ok: false, error: "expired: the human did not answer in time" };
    if (questionId) {
      const prose = repliesFor(questionId).filter((x) => String(x.answer || "").trim());
      if (prose.length) {
        const last = prose[prose.length - 1];
        return { ok: false, answeredInProse: true, answer: redactSecrets(String(last.answer)).slice(0, 500), source: last.source, at: last.at };
      }
    }
    if (Date.now() >= deadline) return { ok: false, error: "timeout: no input received" };
    onTick?.(r);
    await new Promise((res) => setTimeout(res, Math.max(250, pollMs)));
  }
}

/**
 * ⏸ Pi is waiting on a native prompt (ctx.ui.confirm / input / select / editor) or on any
 * decision that blocks the run. This card answers by e-mail like a decision card, and is closed
 * automatically by the extension as soon as the local prompt is answered.
 */
export async function requestBlocked({ project, session_id = null, promptKind = "input", title, body = "", waitingSec = 0, options = [], send = sendEmail, mailto = null } = {}) {
  const cfg = loadConfig();
  if (isPaused()) return { ok: false, skipped: "paused" };
  const route = resolveRoute(cfg, project, session_id);
  if (!route.notify) return { ok: false, skipped: "no receiver", project };
  const L = LABELS[cfg.language] || LABELS.en;
  const questionText = String(title || L.subjBlocked).slice(0, 200);
  const q = findOpenQuestion(project, session_id, { exclusiveOnly: true, liveThread: false });
  const autoReply = options.length ? options.map((o, i) => `${i + 1}. ${o}`).join(" | ") : L.blockedBtn;
  let question;
  if (q) {
    question = updateQuestion(q.id, { question: questionText, note: body || questionText, options, autoReply, expires: Date.now() + (cfg.web?.ttlMinutes || 2880) * 60_000, blockedAt: Date.now() });
    question.reused = true;
  } else {
    question = newQuestion({
      project,
      question: questionText,
      options,
      note: body || questionText,
      ttlMinutes: cfg.web?.ttlMinutes || 2880,
      sessionId: session_id || null,
      autoReply,
      route: { scope: route.scope, to: route.to, from: route.from, account: route.account, imap: route.imap },
      kind: "blocked",
    });
  }
  const card = buildBlockedCard({ project, promptKind, title: questionText, waitingLabel: waitingSec ? `${Math.round(waitingSec / 60)} min` : "", body }, cfg);
  card.options = options;
  card.replyTag = `#pn:${question.id}`;
  card.autoReply = question.autoReply;
  const subject = `[pi-notify-smart] ${subjectTitle("blocked", L)} · ${project} #pn:${question.id}`;
  card.mailto =
    mailto ||
    mailtoReply({
      to: route.toPrimary || (toList(route.to)[0 ?? 0] ?? route.to?.[0]) || cfg.email.to?.[0] || "",
      subject,
      body: buildReplyDraft({ question: questionText, options, plan: question.autoReply, lang: cfg.language }),
    });
  const text = [
    `${L.subjBlocked} · ${project} (${card.time})`,
    "",
    questionText,
    body ? redactSecrets(String(body).slice(0, 1200)) : "",
    options.length ? `\n${L.options}:\n${options.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}` : "",
    "",
    `${L.hint}: #pn:${question.id}`,
  ]
    .filter((x) => x !== "")
    .join("\n");
  const mail = await send({ subject, html: htmlCard(card, cfg), text }, cfg, route);
  updateQuestion(question.id, { emailsSent: (question.emailsSent || 0) + (mail?.ok ? 1 : 0), lastMailAt: Date.now(), mailMsgId: mail?.messageId || question.mailMsgId || null });
  return {
    ok: !!mail?.ok,
    question_id: question.id,
    reused: !!question.reused,
    delivered: mail?.ok ? ["email"] : [],
    deliveries: [mail],
    route: { scope: route.scope, to: route.to },
    error: mail?.ok ? null : mail?.error || mail?.skipped || null,
  };
}

/** Close a ⏸ card once the local prompt has been answered (the extension does this). */
export function resolveBlocked(questionId, reason = "answered in the Pi interface") {
  return closeQuestion(questionId, reason);
}

/** Housekeeping for the secret folders, called by the heartbeat. */
export function runSecretHousekeeping() {
  return purgeSecrets({});
}
