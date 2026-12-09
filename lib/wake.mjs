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
import { unreplied, getQuestion, isPaused } from "./inbox.mjs";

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
export async function runWakeScan({ cfg = null, fetchImpl = fetch, now = Date.now() } = {}) {
  const C = cfg || loadConfig();
  const W = resolveWakeConfig(C);
  if (!W.enabled) return { woken: [], skipped: "wake disabled" };
  if (isPaused()) return { woken: [], skipped: "paused" };

  const pending = unreplied();
  if (!pending.length) return { woken: [] };

  const st = loadState();
  const sessions = st.sessions || {};

  // Group oldest unclaimed reply timestamp per sessionId (sessionId lives on the question)
  const bySid = new Map();
  for (const r of pending) {
    const sid = r.sessionId || getQuestion(r.questionId)?.sessionId || null;
    if (!sid) continue;
    const prev = bySid.get(sid);
    if (!prev || (r.at || 0) < prev) bySid.set(sid, r.at || 0);
  }

  const woken = [];
  for (const [sid, oldestAt] of bySid.entries()) {
    // Give a live session's own 10s tick() time to claim naturally first
    if (now - oldestAt < W.delaySec * 1000) continue;
    // If the session pinged us within liveGraceSec, it's already awake
    const liveTs = Number(sessions[sid]?.ts) || 0;
    if (liveTs && now - liveTs < W.liveGraceSec * 1000) continue;

    const res = await wakeSession(sid, { cfg: C, fetchImpl, now });
    if (res.skipped === "cooldown") continue;
    woken.push(res);
  }
  return { woken };
}

/**
 * Fire-and-forget delayed wake after a reply is recorded (e.g. from web card /a/<id>),
 * so a sleeping session wakes in ~delaySec instead of waiting for the next 60s scan.
 */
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
