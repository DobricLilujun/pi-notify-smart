import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, RUN_ROOT } from "./config.mjs";

// PI_NOTIFY_INBOX / PI_NOTIFY_RUN_ROOT isolate a test run from real state
export const INBOX_PATH = process.env.PI_NOTIFY_INBOX || path.join(RUN_ROOT, "inbox.json");
export const TUNNEL_PATH = process.env.PI_NOTIFY_TUNNEL || path.join(RUN_ROOT, "tunnel.json");
export const PAUSE_PATH = process.env.PI_NOTIFY_PAUSE || path.join(RUN_ROOT, "paused");

/** local switch: while the paused file exists, no auto-notification and no injection */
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

export function findOpenQuestion(project, sessionId = null, { exclusiveOnly = false } = {}) {
  const d = read();
  return (
    d.questions.find(
      (q) =>
        !q.answered &&
        !q.closedAt &&
        q.expires > Date.now() &&
        // exclusive slot: only decision/failure cards block; "done" cards never do
        (!exclusiveOnly || q.kind === "decision" || q.kind === "failure") &&
        q.project === project &&
        // a question with no attached session counts as open for anyone in the same project
        (sessionId ? q.sessionId === sessionId || !q.sessionId : true),
    ) || null
  );
}

export function updateQuestion(id, patch) {
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q) return null;
  // security guard: the routing that created the question never changes again
  // (it decides which mailbox is watched and which senders are accepted)
  if (patch.route) delete patch.route;
  Object.assign(q, patch);
  write(d);
  return q;
}

export function newQuestion({ project, question, options = [], note, ttlMinutes = 240, notifyId = null, sessionId = null, autoReply = null, route = null, kind = null }) {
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
    kind, // decision | failure | done (exclusive slot only for decision/failure)
    emailsSent: 0, // notification emails delivered for this question (first one + reminders)
    lastMailAt: null,
    closedAt: null,
    closedReason: null,
    notifyId,
    sessionId: sessionId || null,
    autoReply: autoReply || null,
    // trace of the routing that produced this question (who may reply, in which mailbox)
    route: route ? { scope: route.scope, to: route.to, from: route.from, account: route.account, imapKey: route.imap?.enabled ? `${route.imap.host}:${route.imap.port || 993}:${route.imap.user}:${route.imap.mailbox || "INBOX"}` : null } : null,
  };
  d.questions.push(q);
  d.questions = d.questions.filter((x) => x.expires > Date.now() - 7 * 86400_000);
  write(d);
  return q;
}

/** record the Message-ID of the sent email, to recognise replies to our own notifications */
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
  if (q.closedAt) return { ok: false, error: "question fermee (closed: superseded by a direct reply in the session)" };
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

/** Replies whose question belongs to a given session (or to none). */
export function unrepliedFor(sessionId) {
  const d = read();
  const owner = new Map(d.questions.map((q) => [q.id, q.sessionId || null]));
  return d.replies.filter((r) => {
    if (r.consumed) return false;
    const o = owner.get(r.questionId);
    if (o === undefined || o === null) return false; // unknown creator / MCP -> no automatic injection
    return o === sessionId;
  });
}

/** Orphan replies (question not attached to a session): read them via pi_get_reply. */
export function unrepliedUnowned() {
  const d = read();
  const owner = new Map(d.questions.map((q) => [q.id, q.sessionId || null]));
  return d.replies.filter((r) => !r.consumed && !owner.get(r.questionId));
}

/** Latest reply of a question, even if already injected/consumed. */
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
  return d.questions.filter((q) => !q.answered && !q.closedAt && q.expires > Date.now());
}

/** Close one question (no reply recorded: the human answered elsewhere or it was superseded). */
export function closeQuestion(id, reason = "closed") {
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q || q.closedAt) return false;
  q.closedAt = Date.now();
  q.closedReason = String(reason).slice(0, 300);
  write(d);
  return true;
}

/**
 * Close every open question owned by a session (and optionally one project).
 * Used when the human replies directly in the session: the pending card is stale,
 * it must stop blocking notifications AND must not stay answerable by email.
 */
export function closeOpenQuestions({ sessionId = null, project = null, reason = "superseded (human replied directly in the session)" } = {}) {
  if (!sessionId && !project) return 0;
  const d = read();
  let n = 0;
  for (const q of d.questions) {
    if (q.answered || q.closedAt || q.expires <= Date.now()) continue;
    if (project && q.project !== project) continue;
    if (sessionId && q.sessionId !== sessionId) continue;
    q.closedAt = Date.now();
    q.closedReason = String(reason).slice(0, 300);
    n++;
  }
  if (n) write(d);
  return n;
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
