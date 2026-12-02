import fs from "node:fs";
import { loadConfig } from "./config.mjs";
import { judge } from "./judge.mjs";
import { normalize, smsText, pingText, renderCardImage, htmlCard, mailtoReply, LABELS } from "./card.mjs";
import { sendSms, sendEmail, dedupeKey, alreadyNotified, markNotified } from "./notify.mjs";
import { newQuestion, questionLink, optionLink, baseUrl as getBaseUrl, pendingQuestions, unreplied, unrepliedFor, unrepliedUnowned, claimReplies, getQuestion, setQuestionMailId, findOpenQuestion, updateQuestion, isPaused } from "./inbox.mjs";
import { loadState, saveState } from "./config.mjs";
import { startServer, probeExisting } from "./webserver.mjs";
import { resolveRoute, watchedMailboxes, toList, routeSummary, setProjectRoute } from "./routes.mjs";
import { pollEmailReplies } from "./imap.mjs";

let serverPromise = null;

/** Le lien de reponse doit etre atteignable: demarre le serveur HTTP si besoin. */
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
 * Pipeline complete : jugement LLM -> carte -> SMS + email.
 * `status`: auto | done | needs_decision | failed
 */
export async function runNotify(input, opts = {}) {
  const cfg = loadConfig();
  const force = input.force === true;

  // pause (= fichier ~/pi-notify/paused) : aucune notification, d'ou que ce soit (CLI, MCP, extension)
  if (isPaused() && !opts.ignorePause) {
    return {
      needs_human: false,
      kind: "done",
      urgency: "low",
      model: null,
      why: "pause active",
      suppressed: "pause",
      deliveries: [{ channel: "pause", ok: false, skipped: "pause active (cli.mjs pause off)" }],
      delivered: [],
      warning: null,
      card: null,
    };
  }

  // GATE DES NIVEAUX : sans destinataire a aucun niveau (session/project/global),
  // cette notification part nulle part -> on n'appelle meme pas le LLM.
  const preRoute = resolveRoute(cfg, input.project || null, input.session_id || null);
  if (!opts.dryRun && !preRoute.notify) {
    return {
      needs_human: false,
      kind: "done",
      urgency: "low",
      model: null,
      why: preRoute.muted ? "niveau muet (/notify stop)" : "aucun destinataire configure",
      suppressed: preRoute.muted ? "muted" : "no_receiver",
      deliveries: [{ channel: "route", ok: false, skipped: preRoute.muted ? "muet" : "aucun destinataire" }],
      delivered: [],
      warning: null,
      card: null,
      route: { scope: preRoute.scope, notify: false, to: preRoute.to, from: preRoute.from, sender_error: preRoute.senderError || null, levels: preRoute.levels },
      note: preRoute.hint || "active avec /notify <email> | /notify project <email> | /notify global <email>",
    };
  }

  const verdict = await judge(input, cfg);
  const card = normalize(verdict, input);
  const route = preRoute.scope ? preRoute : resolveRoute(cfg, card.project, input.session_id || null);

  // question de reponse : TOUJOURS (decision comme tache terminee doivent pouvoir recevoir
  // une relance / de nouvelles exigences depuis le mail)
  let reply = null;
  const reponseParDefaut =
    card.kind === "decision" ? cfg.email.autoReplyText : cfg.email.continueReplyText || cfg.email.autoReplyText;
  if (!input.no_reply) {
    if (cfg.web.enabled) await ensureServer(cfg);
    // une seule question ouverte par projet/session : on la met a jour au lieu d'empiler des relances
    let q = cfg.notify.reuseOpenQuestion ? findOpenQuestion(card.project, input.session_id || null) : null;
    if (q) {
      // IMPORTANT: le routage d'une question est GELE a sa creation (q.route).
      // C'est lui qui autorise l'expediteur et la boite de reponse ; le remplacer par le
      // routage courant permettrait a un niveau plus large (project/global) de repondre a une
      // question creee pour une session privee. On rafraichit donc le texte, jamais le route.
      q = updateQuestion(q.id, {
        question: card.question || card.action || (card.kind === "decision" ? "Your decision is needed." : "Task done - reply to continue or add new requirements."),
        note: card.result,
        options: cfg.email.optionsAsButtons ? card.options || [] : [],
        autoReply: input.auto_reply || reponseParDefaut,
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
        autoReply: input.auto_reply || reponseParDefaut,
        route: { scope: route.scope, to: route.to, from: route.from, account: route.account, imap: route.imap },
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

  // sujet + bouton mailto (libelles dans la langue configtee, plus de francais impose)
  const L = LABELS[cfg.language] || LABELS.zh;
  const kindLabel = card.kind === "decision" ? L.subjDecision : card.kind === "failure" ? L.subjFailure : L.subjDone;
  const icon = card.kind === "decision" ? "⚠️" : card.kind === "failure" ? "❌" : "✅";
  const tag = reply ? ` ${card.replyTag}` : "";
  const subject = `[pi-notify] ${icon} ${kindLabel} · ${card.project}${tag}`;
  if (reply) {
    // le bouton doit repondre vers une boite dont on LIT vraiment le contenu (sinon la reponse est perdue)
    const surveillees = new Set(watchedMailboxes(cfg).map((b) => String(b.imap.user || "").toLowerCase()));
    const candidates = [...toList(route.to), ...toList(cfg.email?.to)];
    const cibleReponse = candidates.find((a) => surveillees.has(String(a).toLowerCase())) || route.toPrimary;
    card.mailto = mailtoReply({ to: cibleReponse, subject, body: reply.auto_reply_text || cfg.email.autoReplyText });
    card.replyToWatched = cibleReponse;
  }

  // 1) capture de la carte SANS l'image inline (sinon autoréférence)
  const rendered =
    cfg.card.renderImage && !opts.skipImage ? renderCardImage({ ...card, pngCid: null }, cfg) : { html: null, png: null, error: null };
  // 2) corps du mail = carte avec l'image inline (+ eventuellement le lien de la page locale)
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

  // une seule notification mail par session et par tour de refroidissement
  const st = loadState();
  st.mailBySession = st.mailBySession || {};
  const skey = input.session_id || `proj:${card.project}`;
  const last = st.mailBySession[skey] || 0;
  if (mailWant && cfg.notify.oneEmailPerSession && Date.now() - last < cfg.notify.perSessionCooldownSec * 1000 && !input.force) {
    mailWant = false;
    card.cooldownLeftSec = Math.ceil((cfg.notify.perSessionCooldownSec * 1000 - (Date.now() - last)) / 1000);
  }

  // une seule notification "vivante" par projet/session :
  // si la question ouverte existe deja, on rafraichit la question sans re-emettre de mail
  if (mailWant && reply?.reused_existing_question && !input.force) {
    mailWant = false;
    card.openQuestionId = reply.question_id;
  }

  if (!opts.dryRun && !dup) {
    deliveries.push(
      smsWant
        ? await sendSms(sms, cfg)
        : { channel: "sms", ok: false, skipped: `politique sms.policy=${cfg.sms.policy} (aucune decision humaine requise)` },
    );
    deliveries.push(
      mailWant
        ? await sendEmail({ subject, html: htmlBody, pngPath: rendered.png, text: textBodyMail }, cfg, route)
        : { channel: "email", ok: false, skipped: `politique email.policy=${cfg.email.policy}${card.cooldownLeftSec ? ` (rafraichissement dans ${card.cooldownLeftSec}s)` : ""}` },
    );
    if (mailWant) {
      st.mailBySession[skey] = Date.now();
      saveState(st);
    }
    markNotified(key);
  }

  const livre = deliveries.filter((d) => d.ok).map((d) => d.channel);
  if (reply) {
    const mail = deliveries.find((d) => d.channel === "email");
    if (mail?.ok) {
      setQuestionMailId(reply.question_id, mail.messageId || null);
      reply.mail_message_id = mail.messageId || null;
    }
  }
  const enErreur = deliveries.filter((d) => !d.ok && d.error);
  const suppressionVolontaire = deliveries.some((d) => !d.ok && d.skipped && /cooldown|rafraichissement|question|desactive/i.test(d.skipped));
  const warn =
    !opts.dryRun && !dup && !livre.length && (smsWant || mailWant) && enErreur.length > 0 && !suppressionVolontaire
      ? "ALERTE : aucun canal livre -> l'humain n'a rien recu (email non configure / sms desactive)"
      : null;

  return {
    needs_human: card.needs_human,
    kind: card.kind,
    urgency: card.urgency,
    model: verdict._model,
    judged_by: verdict._degraded ? "heuristique (JSON invalide)" : "LLM",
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
          ? `question_deja_ouverte:${card.openQuestionId}`
          : `cooldown:${card.cooldownLeftSec}s`
        : null,
    deduped: dup,
    dry_run: !!opts.dryRun,
    delivered: livre,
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
      ? "Notification deja envoyee il y a moins de 15 min (reprise identique) -> ignoree. Utilise force:true pour renvoyer."
      : opts.dryRun
        ? "dry_run: rien n'a ete envoye"
        : undefined,
  };
}

/** Question directe a l'humain (pas un rapport de tache) : SMS + email avec boutons. */
export async function askHuman(input, opts = {}) {
  return runNotify(
    {
      project: input.project,
      task_goal: input.reason || "Une decision humaine est attendue",
      result: input.note || "",
      status: "needs_decision",
      question: input.question,
      options: input.options || [],
      artifacts: input.artifacts || [],
      hard_requirement: "L'agent est bloque en attente de la reponse de l'humain",
      force: input.force,
    },
    opts,
  );
}

export { pendingQuestions, unreplied, unrepliedFor, unrepliedUnowned, claimReplies, getQuestion, pollEmailReplies };
