import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, RUN_ROOT } from "./config.mjs";

// PI_NOTIFY_INBOX / PI_NOTIFY_RUN_ROOT isolent un run de test de l'etat reel
export const INBOX_PATH = process.env.PI_NOTIFY_INBOX || path.join(RUN_ROOT, "inbox.json");
export const TUNNEL_PATH = process.env.PI_NOTIFY_TUNNEL || path.join(RUN_ROOT, "tunnel.json");
export const PAUSE_PATH = process.env.PI_NOTIFY_PAUSE || path.join(RUN_ROOT, "paused");

/** interrupteur local : tant que le fichier paused existe, ni auto-notification ni injection */
export function isPaused() {
  return fs.existsSync(PAUSE_PATH);
}

const read = () => {
  try {
    return JSON.parse(fs.readFileSync(INBOX_PATH, "utf8"));
  } catch {
    return { questions: [], replies: [] };
  }
};
const write = (d) => fs.writeFileSync(INBOX_PATH, JSON.stringify(d, null, 2));

const tok = (n = 8) => crypto.randomBytes(n).toString("base64url");

export function findOpenQuestion(project, sessionId = null) {
  const d = read();
  return (
    d.questions.find(
      (q) =>
        !q.answered &&
        q.expires > Date.now() &&
        q.project === project &&
        // une question sans session attachee compte comme ouverte pour n'importe qui du meme projet
        (sessionId ? q.sessionId === sessionId || !q.sessionId : true),
    ) || null
  );
}

export function updateQuestion(id, patch) {
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q) return null;
  // garde-fou de securite : le routage qui a cree la question ne change plus jamais
  // (il determine la boite surveillee et les expediteurs acceptes)
  if (patch.route) delete patch.route;
  Object.assign(q, patch);
  write(d);
  return q;
}

export function newQuestion({ project, question, options = [], note, ttlMinutes = 240, notifyId = null, sessionId = null, autoReply = null, route = null }) {
  const d = read();
  const id = `q${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
  const q = {
    id,
    token: tok(9),
    project,
    question,
    options: options.slice(0, 6),
    note: note || "",
    created: Date.now(),
    expires: Date.now() + ttlMinutes * 60_000,
    answered: null,
    notifyId,
    sessionId: sessionId || null,
    autoReply: autoReply || null,
    // trace du routage qui a produit cette question (qui peut repondre, dans quelle boite)
    route: route ? { scope: route.scope, to: route.to, from: route.from, account: route.account, imapKey: route.imap?.enabled ? `${route.imap.host}:${route.imap.port || 993}:${route.imap.user}:${route.imap.mailbox || "INBOX"}` : null } : null,
  };
  d.questions.push(q);
  d.questions = d.questions.filter((x) => x.expires > Date.now() - 7 * 86400_000);
  write(d);
  return q;
}

/** note du Message-ID de l'email envoye, pour reconnaitre les reponses de nos propres notifications */
export function setQuestionMailId(id, messageId) {
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q) return false;
  q.mailMsgId = messageId;
  write(d);
  return true;
}

export function getQuestion(id) {
  return read().questions.find((q) => q.id === id) || null;
}

export function recordReply(id, token, answer, source = "web") {
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q) return { ok: false, error: "question inconnue" };
  if (q.token !== token) return { ok: false, error: "jeton invalide" };
  if (Date.now() > q.expires) return { ok: false, error: "question expiree" };
  const reply = {
    id: `r${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
    questionId: id,
    project: q.project,
    question: q.question,
    answer: String(answer || "").slice(0, 2000),
    source,
    at: Date.now(),
    consumed: false,
  };
  q.answered = reply.answer;
  q.answeredAt = reply.at;
  d.replies.push(reply);
  d.replies = d.replies.filter((x) => x.at > Date.now() - 7 * 86400_000);
  write(d);
  return { ok: true, reply };
}

/** Replies not yet fed back to the agent. */
export function unreplied() {
  return read().replies.filter((r) => !r.consumed);
}

/** Reponses dont la question appartient a une session donnee (ou n'est attribuee a aucune). */
export function unrepliedFor(sessionId) {
  const d = read();
  const owner = new Map(d.questions.map((q) => [q.id, q.sessionId || null]));
  return d.replies.filter((r) => {
    if (r.consumed) return false;
    const o = owner.get(r.questionId);
    if (o === undefined || o === null) return false; // createur inconnu / MCP -> pas d'injection auto
    return o === sessionId;
  });
}

/** Reponses orphelines (question non attribuee a une session) : a lire via pi_get_reply. */
export function unrepliedUnowned() {
  const d = read();
  const owner = new Map(d.questions.map((q) => [q.id, q.sessionId || null]));
  return d.replies.filter((r) => !r.consumed && !owner.get(r.questionId));
}

/** Derniere reponse d'une question, meme deja injectee/consommee. */
export function replyFor(questionId) {
  const l = read().replies.filter((r) => r.questionId === questionId);
  return l.length ? l[l.length - 1] : null;
}

export function claimReplies(ids) {
  const d = read();
  const set = new Set(ids);
  for (const r of d.replies) if (set.has(r.id)) {
    r.consumed = true;
    r.consumedAt = Date.now();
  }
  write(d);
  return [...set];
}

export function pendingQuestions() {
  const d = read();
  return d.questions.filter((q) => !q.answered && q.expires > Date.now());
}

export function questionLink(q, base) {
  return `${base.replace(/\/+$/, "")}/q/${q.id}?t=${q.token}`;
}

export function optionLink(q, base, label) {
  return `${base.replace(/\/+$/, "")}/a/${q.id}?t=${q.token}&k=${encodeURIComponent(label)}`;
}

export function tunnelInfo() {
  try {
    return JSON.parse(fs.readFileSync(TUNNEL_PATH, "utf8"));
  } catch {
    return null;
  }
}

export function baseUrl(cfg) {
  const t = tunnelInfo();
  if (t?.url && Date.now() - (t.startedAt || 0) < 12 * 3600_000) return t.url;
  return cfg.web.baseUrl;
}
