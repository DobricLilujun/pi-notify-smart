// Pure formatting & local timer controller for the Pi Web native compact status bar.
// Kept pure and side-effect-free (except the injected setStatus callback) so unit tests
// can verify every state transition without spawning CLI subprocesses.

export const STATUS_KEY = "pi-notify-smart";
export const STATUS_ICON = "🔔";
export const STATUS_PREFIX = `${STATUS_ICON} ${STATUS_KEY}`;
export const BAR_WIDTH = 10;
export const REPLY_FLASH_MS = 4_000;
export const STATUS_REFRESH_MS = 30_000;

/** Render a fixed-width Unicode progress bar (default 10 blocks: █ filled, ░ empty). */
export function renderProgressBar(elapsedMs, intervalMs, width = BAR_WIDTH) {
  const w = Math.max(1, Math.floor(width));
  const ratio = intervalMs > 0 ? Math.max(0, Math.min(1, elapsedMs / intervalMs)) : 0;
  const filled = Math.max(0, Math.min(w, Math.round(ratio * w)));
  return "█".repeat(filled) + "░".repeat(w - filled);
}

/**
 * Pure formatter for ctx.ui.setStatus("pi-notify-smart", text).
 * Returns undefined when the status bar should be cleared.
 */
export function formatStatusBar(state, now = Date.now()) {
  if (!state || !state.phase || state.phase === "idle" || state.phase === "closed" || state.phase === "cleared") {
    return undefined;
  }

  if (state.phase === "sending") {
    return `${STATUS_PREFIX} · 📤 summarizing & sending…`;
  }

  if (state.phase === "replied") {
    const flashMs = Number.isFinite(state.flashMs) ? state.flashMs : REPLY_FLASH_MS;
    if (Number.isFinite(state.repliedAt) && now - state.repliedAt >= flashMs) {
      return undefined;
    }
    return `${STATUS_PREFIX} · ✅ reply received`;
  }

  if (state.phase === "waiting") {
    // Expired card clears the status bar immediately.
    if (Number.isFinite(state.expires) && now >= state.expires) {
      return undefined;
    }

    const createdAt = Number.isFinite(state.createdAt) ? state.createdAt : Number.isFinite(state.lastMailAt) ? state.lastMailAt : now;
    const lastMailAt = Number.isFinite(state.lastMailAt) ? state.lastMailAt : createdAt;
    const rem = state.reminder || {};
    const emailsSent = Math.max(1, Math.floor(Number(state.emailsSent || 1)));
    const maxTotal =
      rem.maxTotal != null
        ? Math.max(0, Math.floor(Number(rem.maxTotal)))
        : rem.reminders != null
          ? Math.max(0, Math.floor(Number(rem.reminders)) + 1)
          : 0;
    const intervalMin = Math.max(1, Math.floor(Number(rem.intervalMin || 30)));
    const remindersActive = rem.enabled !== false && maxTotal > 1 && emailsSent < maxTotal;

    if (remindersActive) {
      const intervalMs = intervalMin * 60_000;
      const elapsedMs = Math.max(0, now - lastMailAt);
      const bar = renderProgressBar(elapsedMs, intervalMs, BAR_WIDTH);
      const elapsedMin = Math.min(intervalMin, Math.floor(elapsedMs / 60_000));
      const remainingMin = Math.max(0, intervalMin - elapsedMin);
      return `${STATUS_PREFIX} · ⏳ waiting reply [${bar}] ${elapsedMin}m/${intervalMin}m · next reminder ${remainingMin}m (${emailsSent}/${maxTotal})`;
    }

    const totalElapsedMin = Math.max(0, Math.floor(Math.max(0, now - createdAt) / 60_000));
    return `${STATUS_PREFIX} · ⏳ waiting reply (${totalElapsedMin}m elapsed)`;
  }

  return undefined;
}

/**
 * Stateful local controller driving ctx.ui.setStatus("pi-notify-smart", text).
 * Refreshes every 30s from cached timestamps with zero CLI spawns, flashes briefly on
 * reply then clears, and clears immediately on close or expiry.
 */
export function createStatusBarController({
  setStatus,
  now = () => Date.now(),
  refreshMs = STATUS_REFRESH_MS,
  flashMs = REPLY_FLASH_MS,
} = {}) {
  let state = { phase: "idle" };
  let lastRendered = undefined;
  let hasRendered = false;
  let refreshTimer = null;
  let flashTimer = null;

  const stopRefresh = () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  };

  const stopFlash = () => {
    if (flashTimer) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
  };

  const emit = (text, force = false) => {
    if (!force && hasRendered && text === lastRendered) return text;
    if (!force && !hasRendered && text === undefined) return undefined;
    lastRendered = text;
    hasRendered = true;
    try {
      setStatus?.(STATUS_KEY, text);
    } catch {}
    return text;
  };

  const render = () => {
    const text = formatStatusBar(state, now());
    if (text === undefined && state.phase !== "idle") {
      // Card expired or reply flash elapsed -> transition cleanly to idle and stop timers.
      state = { phase: "idle" };
      stopRefresh();
      stopFlash();
    }
    return emit(text);
  };

  const startRefresh = () => {
    stopRefresh();
    if (refreshMs > 0) {
      refreshTimer = setInterval(() => {
        render();
      }, refreshMs);
      refreshTimer.unref?.();
    }
  };

  const setSending = () => {
    stopRefresh();
    stopFlash();
    state = { phase: "sending" };
    return render();
  };

  const setWaiting = ({ questionId = null, createdAt, lastMailAt, expires = null, emailsSent = 1, reminder = null } = {}) => {
    stopFlash();
    const t = now();
    state = {
      phase: "waiting",
      questionId,
      createdAt: Number.isFinite(createdAt) ? createdAt : t,
      lastMailAt: Number.isFinite(lastMailAt) ? lastMailAt : Number.isFinite(createdAt) ? createdAt : t,
      expires: Number.isFinite(expires) ? expires : null,
      emailsSent: Math.max(1, Math.floor(Number(emailsSent || 1))),
      reminder: reminder ? { ...reminder } : null,
    };
    const text = render();
    if (state.phase === "waiting") startRefresh();
    return text;
  };

  const syncReminderSent = ({ questionId = null, emailsSent, lastMailAt } = {}) => {
    if (state.phase !== "waiting") return undefined;
    if (questionId && state.questionId && state.questionId !== questionId) return undefined;
    state = {
      ...state,
      emailsSent: Number.isFinite(emailsSent) ? Math.max(1, Math.floor(emailsSent)) : state.emailsSent + 1,
      lastMailAt: Number.isFinite(lastMailAt) ? lastMailAt : now(),
    };
    return render();
  };

  const syncReminderPolicy = (reminder) => {
    if (state.phase !== "waiting") return undefined;
    state = {
      ...state,
      reminder: reminder ? { ...reminder } : null,
    };
    return render();
  };

  const setReplied = () => {
    stopRefresh();
    stopFlash();
    state = { phase: "replied", repliedAt: now(), flashMs };
    const text = render();
    if (flashMs > 0) {
      flashTimer = setTimeout(() => {
        flashTimer = null;
        if (state.phase === "replied") clear();
      }, flashMs);
      flashTimer.unref?.();
    }
    return text;
  };

  const clear = () => {
    stopRefresh();
    stopFlash();
    state = { phase: "idle" };
    return emit(undefined, hasRendered && lastRendered !== undefined);
  };

  const dispose = () => {
    clear();
  };

  return {
    getState: () => ({ ...state }),
    render,
    setSending,
    setWaiting,
    syncReminderSent,
    syncReminderPolicy,
    setReplied,
    clear,
    dispose,
  };
}
