import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, RUN_ROOT, loadConfig } from "./config.mjs";

/** repeat policy (a bad config must not make replies invisible: default = drop repeats) */
function dropRepeats() {
  try {
    const c = loadConfig();
    return c.notify?.thread?.dropRepeats !== false;
  } catch {
    return true;
  }
}
const normText = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

// PI_NOTIFY_INBOX / PI_NOTIFY_RUN_ROOT isolate a test run from real state
// paths come from lib/store.mjs (PI_NOTIFY_* > store pointer > package folder)
import { INBOX_PATH as _INBOX, TUNNEL_PATH as _TUNNEL, PAUSE_PATH as _PAUSE } from "./store.mjs";
import { looksSecret, credentialTokens } from "./vault.mjs";
export const INBOX_PATH = _INBOX;
export const TUNNEL_PATH = _TUNNEL;
export const PAUSE_PATH = _PAUSE;

/** local switch: while the paused file exists, no auto-notification and no injection */
export function isPaused() {
  return fs.existsSync(PAUSE_PATH);
}

const BACKUP_PATH = `${INBOX_PATH}.bak`;

const parseInboxFile = (filePath) => {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.questions) || !Array.isArray(parsed.replies)) {
    throw new Error("invalid inbox shape");
  }
  return parsed;
};

/**
 * Crash-safe read: if inbox.json was truncated or corrupted during a sudden crash,
 * automatically recover from inbox.json.bak and restore inbox.json.
 */
const read = () => {
  try {
    return parseInboxFile(INBOX_PATH);
  } catch {
    try {
      const recovered = parseInboxFile(BACKUP_PATH);
      try {
        const tmp = `${INBOX_PATH}.recover.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
        fs.writeFileSync(tmp, JSON.stringify(recovered, null, 2));
        fs.renameSync(tmp, INBOX_PATH);
      } catch {}
      return recovered;
    } catch {
      return { questions: [], replies: [] };
    }
  }
};

/**
 * Crash-safe atomic write: keeps the previous good copy in inbox.json.bak,
 * writes to a sibling temp file, then atomically renames into place.
 */
const write = (d) => {
  const dir = path.dirname(INBOX_PATH);
  if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(d, null, 2);
  try {
    if (fs.existsSync(INBOX_PATH)) {
      const cur = fs.readFileSync(INBOX_PATH, "utf8");
      JSON.parse(cur); // only back up a valid JSON file
      const bakTmp = `${BACKUP_PATH}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
      fs.writeFileSync(bakTmp, cur);
      fs.renameSync(bakTmp, BACKUP_PATH);
    }
  } catch {}
  const tmp = `${INBOX_PATH}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, INBOX_PATH);
};

const tok = (n = 8) => crypto.randomBytes(n).toString("base64url");

/**
 * The open question (card) of a project/session.
 * `liveThread: true` also counts an ALREADY ANSWERED question as open while its thread is
 * open (replyCount >= 1, not closed, not expired): a card is a THREAD, the human may answer
 * several times (append mode), and while the thread lives we refresh it instead of stacking
 * a second card on the same session.
 */
export function findOpenQuestion(project, sessionId = null, { exclusiveOnly = false, liveThread = false } = {}) {
  const d = read();
  const live = (q) => !q.closedAt && q.expires > Date.now() && (liveThread ? threadOpen(q) : !q.answered);
  return (
    d.questions.find(
      (q) =>
        live(q) &&
        // exclusive slot: only decision/failure cards block; "done" cards never do
        (!exclusiveOnly || q.kind === "decision" || q.kind === "failure") &&
        q.project === project &&
        // session isolation: a session-scoped notify is only bound by its OWN open card,
        // never blocked by an unowned (sessionId=null, e.g. MCP) card from another session
        (sessionId ? q.sessionId === sessionId : !q.sessionId),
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

export function newQuestion({ project, question, options = [], note, ttlMinutes = 2880, notifyId = null, sessionId = null, autoReply = null, route = null, kind = null }) {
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
    ttlMinutes: ttlMinutes || 2880, // kept so a reply can refresh the thread TTL (default 2 days)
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

export function recordReply(id, token, answer, source = "web", attachments = null) {
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q) return { ok: false, error: "question inconnue" };
  if (q.token !== token) return { ok: false, error: "invalid token" };
  if (Date.now() > q.expires) return { ok: false, error: "question expired" };
  // 🔐 a secret card is answered on its encrypted input page ONLY. Accepting a reply here would
  // put the password in the inbox, the timeline, the receipts and the model's context.
  if (q.kind === "secret" && (looksSecret(answer) || credentialTokens(answer).length)) {
    return { ok: false, error: "a password must be typed on the card\'s input page (never sent by e-mail or in a reply box - it would not be end-to-end encrypted)" };
  }
  if (q.closedAt) return { ok: false, error: "question closed (superseded by a direct reply in the session, or closed explicitly)" };
  if ((q.replyCount || 0) >= threadMaxAppends(q)) return { ok: false, error: `thread full (${q.replyCount} replies): close it or send a new card` };
  // a card is a THREAD: reply #1 answers it, replies #2+ APPEND new requirements to the same card.
  const seq = (q.replyCount || 0) + 1;
  const mode = seq === 1 ? "answer" : "append";
  // an exact repeat on the same thread is recorded but never handed to the agent
  const drop = dropRepeats() && seq > 1 && d.replies.some((r) => r.questionId === id && normText(r.answer) === normText(answer));
  const reply = {
    id: `r${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
    questionId: id,
    project: q.project,
    question: q.question,
    answer: String(answer || "").slice(0, 2000),
    source,
    at: Date.now(),
    consumed: false,
    seq,
    mode,
    // appendices the human attached: absolute paths inside the store, readable by the agent
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
    ...(drop ? { duplicate: true } : {}),
  };
  if (seq === 1) {
    q.answered = reply.answer;
    q.answeredAt = reply.at;
  }
  q.replyCount = seq;
  q.lastReplyAt = reply.at;
  q.threadOpen = true;
  // every reply keeps the thread alive: TTL restarts from now
  q.expires = Math.max(q.expires, Date.now() + (q.ttlMinutes || 2880) * 60_000);
  // Answering a card for a session supersedes any OLDER unanswered cards of that same session
  // so old cards stop sending reminders once the human has moved on to a newer card.
  if (q.sessionId && !drop) {
    for (const other of d.questions) {
      if (other.id === q.id || other.sessionId !== q.sessionId) continue;
      if (other.closedAt || other.answered) continue;
      if ((other.created || 0) <= (q.created || 0)) {
        other.closedAt = reply.at;
        other.closedReason = `superseded (human replied to newer card #${q.id})`;
      }
    }
  }
  d.replies.push(reply);
  d.replies = d.replies.filter((x) => x.at > Date.now() - 7 * 86400_000);
  write(d);
  return { ok: true, reply, seq: reply.seq, mode: reply.mode };
}

/** Replies not yet fed back to the agent. */
export function unreplied() {
  return read().replies.filter((r) => !r.consumed && !r.duplicate);
}

/** Replies whose question belongs to a given session (or to none). */
export function unrepliedFor(sessionId) {
  const d = read();
  const owner = new Map(d.questions.map((q) => [q.id, q.sessionId || null]));
  return d.replies.filter((r) => {
    if (r.consumed || r.duplicate) return false;
    const o = owner.get(r.questionId);
    if (o === undefined || o === null) return false; // unknown creator / MCP -> no automatic injection
    return o === sessionId;
  });
}

/** Orphan replies (question not attached to a session): read them via psmart_get_reply. */
export function unrepliedUnowned() {
  const d = read();
  const owner = new Map(d.questions.map((q) => [q.id, q.sessionId || null]));
  return d.replies.filter((r) => !r.consumed && !r.duplicate && !owner.get(r.questionId));
}

/** Bind a session-less card (created through MCP by an agent that did not know its session). */
export function adoptQuestion(id, sessionId, reason = "bound to the session of its project (resolved automatically)") {
  if (!id || !sessionId) return { ok: false, error: "id and sessionId required" };
  const d = read();
  const q = d.questions.find((x) => x.id === id);
  if (!q) return { ok: false, error: "question inconnue" };
  if (q.sessionId === sessionId) return { ok: true, unchanged: true };
  q.sessionId = sessionId;
  q.adoptedAt = Date.now();
  q.adoptedReason = reason;
  write(d);
  return { ok: true, id, sessionId };
}

/** Remember that the human was warned once, so we never nag twice about the same reply. */
export function markReplyUndeliverable(id, at = Date.now()) {
  const d = read();
  const r = d.replies.find((x) => x.id === id);
  if (!r) return { ok: false, error: "reply inconnue" };
  r.undeliverableNotifiedAt = at;
  write(d);
  return { ok: true };
}

/** Latest reply of a question, even if already injected/consumed. */
export function replyFor(questionId) {
  const l = read().replies.filter((r) => r.questionId === questionId);
  return l.length ? l[l.length - 1] : null;
}

/**
 * One-time tidy-up for data written before the repeat guard existed: an exact repeat of an earlier
 * reply on the same card is marked `duplicate`, so it stops being fed to the agent. Reply #1 of a
 * card is never a repeat. Nothing is deleted: the human still sees every line on the page.
 */
export function dedupeReplies({ dryRun = false } = {}) {
  const d = read();
  const seen = new Map();
  const marked = [];
  const list = [...d.replies].sort((a, b) => (a.questionId === b.questionId ? (a.seq || 0) - (b.seq || 0) : a.questionId < b.questionId ? -1 : 1));
  for (const r of list) {
    const key = r.questionId;
    const txt = normText(r.answer);
    if (r.duplicate) continue;
    if ((r.seq || 1) > 1 && seen.get(key) === txt) {
      if (!dryRun) r.duplicate = true;
      marked.push({ id: r.id, questionId: r.questionId, seq: r.seq || null });
    } else if (!seen.has(key)) seen.set(key, txt);
  }
  if (!dryRun && marked.length) write(d);
  return { scanned: d.replies.length, marked: marked.length, dryRun: !!dryRun, replies: marked };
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

/**
 * Thread helpers. A question is a thread while it is not closed, not expired and
 * `threadOpen` was not explicitly disabled (reply `#close`, the Close button, or threadMaxAppends).
 */
export function threadOpen(q, { maxAppends = 20 } = {}) {
  if (!q || q.closedAt || q.expires <= Date.now()) return false;
  if (q.threadOpen === false) return false;
  if (!q.answered) return true;
  return (q.replyCount || 0) >= 1 && (q.replyCount || 0) < maxAppends;
}
function threadMaxAppends(q) {
  return Math.max(1, Number(q.maxAppends || 20));
}
export function openThreads() {
  return read().questions.filter((q) => threadOpen(q) && q.answered);
}
export function repliesFor(questionId) {
  return read().replies.filter((r) => r.questionId === questionId).sort((a, b) => a.at - b.at);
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
    // an answered card whose THREAD is still open is superseded as well
    if ((q.answered && !threadOpen(q)) || q.closedAt || q.expires <= Date.now()) continue;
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

export function threadLink(q, base) {
  return `${base.replace(/\/+$/, "")}/t/${q.id}?t=${q.token}`;
}

export function closeLink(q, base) {
  return `${base.replace(/\/+$/, "")}/x/${q.id}?t=${q.token}`;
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

/**
 * Inspect still-alive cards and unclaimed replies for crash recovery:
 * - ownCards / ownReplies: belonging to THIS session (can be restored immediately)
 * - projectCards / projectReplies: belonging to other (e.g. crashed) sessions of the same project
 */
export function recoverableState({ sessionId = null, project = null, now = Date.now() } = {}) {
  const d = read();
  const isLive = (q) => !q.closedAt && q.expires > now;
  const openCards = d.questions.filter(isLive);
  const qById = new Map(d.questions.map((q) => [q.id, q]));
  const replySid = (r) => r.sessionId || qById.get(r.questionId)?.sessionId || null;
  const pendingReplies = d.replies.filter((r) => !r.consumed && !r.duplicate);

  const ownCards = sessionId ? openCards.filter((q) => q.sessionId === sessionId) : [];
  const projectCards = project
    ? openCards.filter((q) => q.project === project && (!sessionId || q.sessionId !== sessionId))
    : [];
  const ownReplies = sessionId ? pendingReplies.filter((r) => replySid(r) === sessionId) : [];
  const projectReplies = project
    ? pendingReplies.filter((r) => r.project === project && (!sessionId || replySid(r) !== sessionId))
    : [];

  return { ownCards, ownReplies, projectCards, projectReplies };
}

/**
 * Adopt still-open cards and unclaimed replies from crashed/other sessions of `project`
 * into `targetSessionId`, so a newly started session can seamlessly continue them.
 */
export function adoptProjectCards(project, targetSessionId, { now = Date.now() } = {}) {
  if (!project || !targetSessionId) return { ok: false, error: "project and session required", cards: 0, replies: 0 };
  const d = read();
  let cards = 0;
  let replies = 0;
  const adoptedIds = new Set();
  for (const q of d.questions) {
    if (q.closedAt || q.expires <= now) continue;
    if (q.project !== project) continue;
    if (q.sessionId === targetSessionId) continue;
    q.previousSessionId = q.sessionId || null;
    q.sessionId = targetSessionId;
    q.adoptedAt = now;
    adoptedIds.add(q.id);
    cards++;
  }
  for (const r of d.replies) {
    if (r.consumed) continue;
    if (r.project !== project && !adoptedIds.has(r.questionId)) continue;
    if (r.sessionId === targetSessionId) continue;
    r.sessionId = targetSessionId;
    replies++;
  }
  if (cards || replies) write(d);
  return { ok: true, cards, replies, cardIds: [...adoptedIds] };
}
