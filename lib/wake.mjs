/**
 * Wake-on-Reply: keeps 0 idle Pi sessions in memory while still delivering replies
 * within seconds, even if pi-web evicted the session after its 10-minute idle timeout.
 *
 * Flow:
 *   1. Human replies (email or web card) -> recorded in inbox.json.
 *   2. Wait `delaySec` (default 18s): if the session is already awake, its 10s tick()
 *      claims and injects the reply naturally.
 *   3. If the reply is still unclaimed AND the session is not live (no recent ping in
 *      state.json sessions[]), send `POST /api/agent/<sessionId> {"type":"get_state"}`
 *      to pi-web, which loads ONLY that session on demand. Its session_start + tick()
 *      immediately claims and injects the reply, and pi-web puts it back to sleep after
 *      the turn finishes.
 */

import { loadConfig, loadState } from "./config.mjs";
import { unreplied, getQuestion, isPaused, adoptQuestion, markReplyUndeliverable } from "./inbox.mjs";

const lastWakeAttempt = new Map(); // sessionId -> timestamp ms

export function resolveWakeConfig(cfg) {
  const w = cfg?.notify?.wake || {};
  const url = String(process.env.PI_NOTIFY_WAKE_URL || process.env.PI_WEB_URL || w.piWebUrl || "http://127.0.0.1:30141").replace(/\/+$/, "");
  return {
    enabled: w.enabled !== false && process.env.PI_NOTIFY_WAKE !== "0",
    delaySec: Math.max(0, Number.isFinite(Number(w.delaySec)) ? Number(w.delaySec) : 18),
    cooldownSec: Math.max(5, Number.isFinite(Number(w.cooldownSec)) ? Number(w.cooldownSec) : 60),
    liveGraceSec: Math.max(10, Number.isFinite(Number(w.liveGraceSec)) ? Number(w.liveGraceSec) : 30),
    piWebUrl: url,
    timeoutMs: Math.max(2000, Number.isFinite(Number(w.timeoutMs)) ? Number(w.timeoutMs) : 15_000),
  };
}

/** Clear in-memory cooldown map (for tests). */
export function resetWakeCooldowns() {
  lastWakeAttempt.clear();
}

/**
 * Wake one specific sleeping Pi session via pi-web's /api/agent/<sessionId> endpoint.
 */
export async function wakeSession(sessionId, { cfg = null, fetchImpl = fetch, now = Date.now(), force = false } = {}) {
  if (!sessionId) return { ok: false, skipped: "no sessionId" };
  const C = cfg || loadConfig();
  const W = resolveWakeConfig(C);
  if (!force && !W.enabled) return { ok: false, skipped: "wake disabled" };
  if (!force && isPaused()) return { ok: false, skipped: "paused" };
  if (!W.piWebUrl) return { ok: false, skipped: "no piWebUrl" };

  if (!force) {
    const prev = lastWakeAttempt.get(sessionId) || 0;
    if (now - prev < W.cooldownSec * 1000) {
      return { ok: false, skipped: "cooldown", retryAfterSec: Math.ceil((W.cooldownSec * 1000 - (now - prev)) / 1000) };
    }
  }
  lastWakeAttempt.set(sessionId, now);

  const endpoint = `${W.piWebUrl}/api/agent/${encodeURIComponent(sessionId)}`;
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "get_state" }),
      signal: AbortSignal.timeout(W.timeoutMs),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return { ok: false, status: res.status, error: txt.slice(0, 200) || `HTTP ${res.status}`, sessionId, endpoint };
    }
    return { ok: true, method: "pi-web", sessionId, endpoint };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 200), sessionId, endpoint };
  }
}

/**
 * Scan all unclaimed replies in inbox.json; for each sleeping session with a reply older
 * than `delaySec`, wake that session on demand.
 */
/** The session of a project that was seen most recently (used when the card has no session). */
function newestSessionOfProject(sessions, project, now, maxAgeMs = 24 * 3600_000) {
  return (
    Object.entries(sessions || {})
      .filter(([, v]) => v?.project === project && v?.ts && now - v.ts < maxAgeMs)
      .sort((a, b) => b[1].ts - a[1].ts)[0]?.[0] || null
  );
}

/**
 * Scan every unclaimed reply and wake the session that must receive it.
 *
 * A reply on a card with NO session (created through MCP by an agent that did not know its own
 * session) used to be skipped in total silence - the human waited hours. Now: the session of that
 * project that was seen last is bound to the card and woken; if there is nothing to wake at all,
 * the human is told once, and every skip is reported for the log.
 */
export async function runWakeScan({ cfg = null, fetchImpl = fetch, now = Date.now(), warn = true } = {}) {
  const C = cfg || loadConfig();
  const W = resolveWakeConfig(C);
  if (!W.enabled) return { woken: [], skipped: [{ reason: "wake disabled" }] };
  if (isPaused()) return { woken: [], skipped: [{ reason: "pause active" }] };

  const pending = unreplied();
  if (!pending.length) return { woken: [], skipped: [] };

  const st = loadState();
  const sessions = st.sessions || {};
  const woken = [];
  const skipped = [];

  for (const r of pending) {
    const q = getQuestion(r.questionId) || null;
    let sid = r.sessionId || q?.sessionId || null;
    let how = sid ? "card" : null;

    if (!sid && q?.project) {
      sid = newestSessionOfProject(sessions, q.project, now);
      how = "project-fallback";
      if (sid && q.id) adoptQuestion(q.id, sid, "bound automatically: this card was created without a session");
    }
    if (!sid) {
      skipped.push({ reply: r.id, card: r.questionId, project: q?.project || null, reason: "no session to wake (card has none, and no session of that project was seen)" });
      await warnHuman({ r, q, C, now, warn, why: "Aucune session de ce projet n'est en mémoire : impossible de livrer votre réponse automatiquement." });
      continue;
    }
    if (now - (r.at || 0) < W.delaySec * 1000) {
      skipped.push({ reply: r.id, sessionId: sid, reason: "give the live session a chance to claim it first" });
      continue;
    }
    const liveTs = Number(sessions[sid]?.ts) || 0;
    if (liveTs && now - liveTs < W.liveGraceSec * 1000) {
      skipped.push({ reply: r.id, sessionId: sid, reason: "session already awake" });
      continue;
    }
    const res = await wakeSession(sid, { cfg: C, fetchImpl, now });
    if (res.skipped === "cooldown") {
      skipped.push({ reply: r.id, sessionId: sid, reason: "cooldown" });
      continue;
    }
    woken.push({ ...res, how, card: r.questionId, project: q?.project || null });
  }
  return { woken, skipped };
}

/** Tell the human ONCE that a reply is stuck, instead of leaving them wondering. */
async function warnHuman({ r, q, C, now, warn, why }) {
  if (!warn || !q || r.undeliverableNotifiedAt) return;
  if (now - (r.at || 0) < (Number(C?.notify?.wake?.unroutableAfterMin ?? 20) || 20) * 60_000) return;
  try {
    const { sendEmail } = await import("./notify.mjs");
    const { resolveRoute } = await import("./routes.mjs");
    const route = q.route?.to?.length ? q.route : resolveRoute(C, q.project, null);
    const { baseUrl, questionLink } = await import("./inbox.mjs");
    const base = baseUrl(C);
    const link = q.token && base ? questionLink(q, base) : null;
    const text = `Your reply to Pi was recorded but cannot be delivered:

  "${String(r.answer || "").slice(0, 400)}"

${why} Open the session of "${q.project}" (Pi Web) and it will be read there, or reply again later - nothing is lost, it stays queued.

Card: ${q.id}${link ? `\nPage: ${link}` : ""}`;
    const sent = await sendEmail({ subject: `[pi-notify-smart] your reply could not be delivered (${q.project})`, text, html: `<pre style="font-family:inherit;white-space:pre-wrap">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>` }, C, route);
    if (sent?.ok) markReplyUndeliverable(r.id, now);
  } catch {
    /* never let the notification about a missing notification break the scan */
  }
}

export function scheduleWake(sessionId, { cfg = null, fetchImpl = fetch } = {}) {
  if (!sessionId) return;
  const C = cfg || loadConfig();
  const W = resolveWakeConfig(C);
  if (!W.enabled || isPaused()) return;
  const ms = Math.max(1000, W.delaySec * 1000);
  const t = setTimeout(() => {
    void runWakeScan({ cfg: C, fetchImpl }).catch(() => {});
  }, ms);
  t.unref?.();
}
