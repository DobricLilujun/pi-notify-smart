import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function lanIp() {
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (name.startsWith("docker") || name.startsWith("br-") || name === "lo") continue;
    for (const a of addrs || []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return "127.0.0.1";
}

// every path is resolved in ONE place (lib/store.mjs): PI_NOTIFY_* > store pointer > package folder
import { PACKAGE_ROOT, CONFIG_PATH, RUN_ROOT, CARDS_DIR, STATE_PATH } from "./store.mjs";
export const ROOT = PACKAGE_ROOT;
export { CONFIG_PATH, RUN_ROOT, CARDS_DIR, STATE_PATH };
export { POINTER_PATH, STORE_SOURCE, describeStore, writeStorePointer, pointerSnapshot, readPointer } from "./store.mjs";

const DEFAULTS = {
  language: "en",
  // the judge decision runs with a HARD budget: a loaded or dead serving box must cost a
  // heuristic card, never a missing notification. Endpoints are raced in parallel, and the
  // assistant pre-fill keeps the answer short (see lib/llm.mjs).
  llm: { provider: "auto", model: "auto", temperature: 0, timeoutMs: 9000, totalBudgetMs: 12000, maxTokens: 400 },
  sms: {
    enabled: true,
    endpoint: "https://smsapi.free-mobile.fr/sendmsg",
    user: "",
    pass: "",
    maxLength: 480,
    maxLengthZh: 240, // CJK count as UCS-2 (70 chars/SMS)
    pingMaxLength: 90,
    // "ping" = short SMS (the full card goes by email); "card" = long SMS
    mode: "ping",
    includeLink: false, // web link inside the SMS (only useful if the phone is on the same LAN)
    // always = notify even when no decision is needed (the SMS stays short)
    policy: "always",
  },
  email: {
    enabled: false,
    // all | decision_only | none
    policy: "all",
    // The one-click "auto" button and the prefilled mail body. Keep these NEUTRAL: a canned
    // approval must not read like new instructions, because tapping the button once per mail
    // client, per device, would otherwise inject a fake requirement into the session each time.
    autoReplyText: "Yes — continue as planned.",
    continueReplyText: "Additional requirement: ",
    from: "",
    to: "",
    host: "",
    port: 587,
    secure: false,
    user: "",
    pass: "",
    // how long one SMTP/IMAP connect may take before it counts as failed (a dead mailbox must
    // cost seconds, not the 2-minute OS TCP timeout)
    connectTimeoutMs: 20000,
    attachCardImage: false,
    inlineCard: false, // no image preview: the email body IS the card
    // routing on 3 levels: session > project > global (accounts = rights over the sending mailbox)
    accounts: {},
    projects: {},
    sessions: {},
    global: { enabled: false, to: [] },
    passRef: null,
  },
  card: {
    renderImage: true,
    width: 780,
    chrome: "google-chrome",
    theme: "light", // light = dark text on light background (readable even if the mail client strips backgrounds)
    font: '"Avenir Next","Segoe UI",Roboto,"Helvetica Neue","Noto Sans CJK SC","PingFang SC",Arial,sans-serif',
  },
  notify: {
    oneEmailPerSession: true,
    perSessionCooldownSec: 90,
    reuseOpenQuestion: true, // one open question per project/session -> no serial re-nagging
    // reminders: if an open card gets no reply, resend the email every intervalMin,
    // maxTotal emails in total (the first one counts). The card shows "Reminder n/maxTotal".
    // reminders: 3 hours apart, 5 emails total per unanswered card (5 x 3h = 15h of nagging,
    // then the card keeps listening silently until it expires or is answered)
    reminder: { enabled: true, intervalMin: 180, maxTotal: 5 },
    // ack: short "Got it" receipt sent once per recorded reply (throttled per card)
    ack: { enabled: true, throttleSec: 45 },
    // progress: periodic "Ongoing" card while a turn keeps running
    progress: { enabled: true, firstMin: 15, everyMin: 15, maxCards: 4 },
    // halted: loud red alert ONLY when the Pi session itself stopped talking to us (see
    // liveGraceSec) - not merely because a long tool made the TURN quiet for a few minutes
    halted: { enabled: true, afterMin: 4, liveGraceSec: 120 },
    // wake-on-reply: keep 0 idle Pi sessions in memory and wake ONLY the target session via
    // pi-web's local API when a human reply stays unclaimed for delaySec
    wake: { enabled: true, delaySec: 18, cooldownSec: 60, liveGraceSec: 30, piWebUrl: "http://127.0.0.1:30141" },
    // inline verification images: the human often reads cards on a phone, so images they must
    // SEE go INTO the email (CID) and the card page. Explicit input.images only by default;
    // autoDetect would pull image files out of the turn's artifacts (off: most tasks need none).
    images: { enabled: true, maxImages: 3, maxMbPerImage: 1.5, maxTotalMb: 3, autoDetect: false },
    // appendices the HUMAN attaches to a reply (email attachment or web card file input):
    // copied into <store>/attachments/<card id>/ and their paths injected so the agent can read them
    attach: { enabled: true, maxFiles: 5, maxMbPerFile: 2, maxTotalMb: 6, keepDays: 7 },
    // a card is a THREAD: reply #1 answers it, replies #2+ append new requirements.
    // closeKeywords: an email reply whose body is one of these closes the thread (and stops reminders).
    thread: {
      enabled: true,
      maxAppends: 20,
      closeKeywords: ["#close", "#stop", "#end", "close", "terminer"],
      // the same text again on the same thread adds nothing: it is recorded (the human still sees
      // it on the page) but never fed to the agent, so a mail client that resends a reply, or a
      // button tapped five times, cannot wake the agent five times.
      dropRepeats: true,
      resendOnAppend: false, // an append does NOT send a new email (the thread is already open)
    },
  },
  // session timeline: one card per turn (what the human asked / what the agent did), grouped
  // per project, with branch lanes. Same HTTP service, route /timeline.
  timeline: {
    enabled: true,
    summarize: true, // one call to Pi's own model per turn (cached forever by content hash)
    maxSessionFileMb: 24, // skip absurdly large session files on the first pass
    retentionDays: 0, // 0 = keep forever
    liveTurns: true, // the extension records new turns as they settle
  },
  web: {
    enabled: true,
    port: 8790,
    // base reachable from the phone (tunnel or LAN IP); empty = auto LAN
    baseUrl: `http://${lanIp()}:8790`,
    adminToken: "",
    ttlMinutes: 2880, // a card (and its thread) stays replyable for 2 days, refreshed by each reply
  },
  rateLimit: { maxPerWindow: 8, windowMinutes: 20 },
};

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") {
      out[k] = deepMerge(base[k], v);
    } else out[k] = v;
  }
  return out;
}

function applyEnv(cfg) {
  const e = process.env;
  if (e.PI_NOTIFY_SMS_USER) cfg.sms.user = e.PI_NOTIFY_SMS_USER;
  if (e.PI_NOTIFY_SMS_PASS) cfg.sms.pass = e.PI_NOTIFY_SMS_PASS;
  if (e.PI_NOTIFY_SMS_ENABLED) cfg.sms.enabled = e.PI_NOTIFY_SMS_ENABLED !== "0";
  if (e.PI_NOTIFY_EMAIL_TO) cfg.email.to = e.PI_NOTIFY_EMAIL_TO;
  if (e.PI_NOTIFY_EMAIL_GLOBAL_ON) cfg.email.global = { ...(cfg.email.global || {}), enabled: e.PI_NOTIFY_EMAIL_GLOBAL_ON !== "0" };
  if (e.PI_NOTIFY_EMAIL_FROM) cfg.email.from = e.PI_NOTIFY_EMAIL_FROM;
  if (e.PI_NOTIFY_SMTP_HOST) {
    cfg.email.host = e.PI_NOTIFY_SMTP_HOST;
    cfg.email.enabled = true;
  }
  if (e.PI_NOTIFY_SMTP_PORT) cfg.email.port = Number(e.PI_NOTIFY_SMTP_PORT);
  if (e.PI_NOTIFY_SMTP_USER) cfg.email.user = e.PI_NOTIFY_SMTP_USER;
  if (e.PI_NOTIFY_SMTP_PASS) cfg.email.pass = e.PI_NOTIFY_SMTP_PASS;
  if (e.PI_NOTIFY_SMTP_PASS_REF) cfg.email.passRef = e.PI_NOTIFY_SMTP_PASS_REF;
  if (e.PI_NOTIFY_IMAP_PASS) cfg.email.imap = { ...(cfg.email.imap || {}), pass: e.PI_NOTIFY_IMAP_PASS };
  if (e.PI_NOTIFY_IMAP_PASS_REF) cfg.email.imap = { ...(cfg.email.imap || {}), passRef: e.PI_NOTIFY_IMAP_PASS_REF };
  if (e.PI_NOTIFY_LANGUAGE) cfg.language = e.PI_NOTIFY_LANGUAGE; // "en" | "zh"
  if (e.PI_NOTIFY_WEB_PORT) cfg.web.port = Number(e.PI_NOTIFY_WEB_PORT);
  if (e.PI_NOTIFY_BASE_URL) cfg.web.baseUrl = e.PI_NOTIFY_BASE_URL;
  if (e.PI_NOTIFY_ADMIN_TOKEN) cfg.web.adminToken = e.PI_NOTIFY_ADMIN_TOKEN;
  if (e.PI_NOTIFY_TTL_MIN) cfg.web.ttlMinutes = Number(e.PI_NOTIFY_TTL_MIN);
  if (e.PI_NOTIFY_THREAD_MAX) cfg.notify.thread.maxAppends = Number(e.PI_NOTIFY_THREAD_MAX);
  if (e.PI_NOTIFY_TIMELINE) cfg.timeline.enabled = e.PI_NOTIFY_TIMELINE !== "0";
  if (e.PI_NOTIFY_TIMELINE_SUMMARIZE) cfg.timeline.summarize = e.PI_NOTIFY_TIMELINE_SUMMARIZE !== "0";
  return cfg;
}

export function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    /* config missing -> defaults */
  }
  return applyEnv(deepMerge(DEFAULTS, raw));
}

export function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return { sent: [] };
  }
}

/*
 * state.json is written by SEVERAL PROCESSES at once: the reply server (reminder / progress /
 * halted scans, IMAP cursor) and one short-lived `cli.mjs` per Pi session (beat, notify quota).
 * A plain read-modify-write of the whole snapshot therefore LOSES updates: the scan saved the
 * snapshot it had loaded minutes earlier and erased a session's --end, or erased its own
 * dedup flag - which made the same "Interrupted" card fire every scan, forever.
 * So a save MERGES with what is on disk, and writes atomically (temp + rename).
 */
// fields that record "a card was already sent": they must never go backwards
const BEAT_BOOKKEEPING = ["progressSent", "lastProgressAt", "haltedSentTurnId", "haltedSentAt"];

function mergeBeat(disk, incoming) {
  if (!disk) return incoming;
  if (!incoming) return disk;
  // the freshest heartbeat decides the LIVE fields (step / running / at): an --end that
  // arrived after the scan read the file must win, a late step from a closed turn must not
  const fresher = Number(incoming.at) >= Number(disk.at) ? incoming : disk;
  const other = fresher === incoming ? disk : incoming;
  const out = { ...other, ...fresher };
  for (const k of BEAT_BOOKKEEPING) {
    if (k === "haltedSentTurnId") {
      // a marker only ever belongs to the turn it was written for; a marker of an older turn
      // is dropped by the caller that starts that turn, so never carry it forward
      const tid = out.turnId;
      const relevant = [disk.haltedSentTurnId, incoming.haltedSentTurnId].filter((v) => v && (!tid || v === tid || v === "sent"));
      out.haltedSentTurnId = relevant[0] ?? out.haltedSentTurnId ?? null;
    } else {
      const a = disk[k] == null ? null : Number(disk[k]);
      const b = incoming[k] == null ? null : Number(incoming[k]);
      out[k] = a == null && b == null ? null : Math.max(a || 0, b || 0);
    }
  }
  return out;
}

function mergeStates(disk, incoming, replace = []) {
  if (!disk || typeof disk !== "object") return incoming;
  const hard = new Set(replace);
  const out = { ...disk, ...incoming }; // last writer wins for everything not merged below
  for (const k of hard) if (k in incoming) out[k] = incoming[k]; // "replace" is authoritative, even when empty

  if (!hard.has("beats")) {
    const beats = { ...(disk.beats || {}) };
    for (const [k, z] of Object.entries(incoming.beats || {})) beats[k] = mergeBeat(beats[k], z);
    out.beats = beats;
  }

  // quota records: a lost record = one extra message past the limit, a duplicate = one lost slot
  if (!hard.has("sent")) {
    const seen = new Set();
    out.sent = [...(disk.sent || []), ...(incoming.sent || [])]
      .filter((s) => {
        const id = `${s?.ts ?? 0}|${s?.channel ?? ""}|${s?.code ?? ""}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((a, b) => (a?.ts || 0) - (b?.ts || 0));
  }

  // per-mailbox IMAP watermark: the highest uid seen wins (a lower one would re-read old mail)
  if (!hard.has("imapCursor")) {
    const cur = { ...(disk.imapCursor || {}) };
    for (const [k, v] of Object.entries(incoming.imapCursor || {})) cur[k] = Math.max(Number(cur[k]) || 0, Number(v) || 0);
    out.imapCursor = cur;
  }

  // live-session heartbeats: the newest report wins per session
  if (!hard.has("sessions")) {
    const ses = { ...(disk.sessions || {}) };
    for (const [k, v] of Object.entries(incoming.sessions || {})) {
      if (!ses[k] || Number(v?.ts) >= Number(ses[k]?.ts)) ses[k] = v;
    }
    out.sessions = ses;
  }

  // store-wide housekeeping instead of one writer's cleanup: EVERY save drops what is stale, so a
  // writer that loaded the state before a cleanup cannot bring the old entries back.
  // Staleness is measured against the store's OWN clock (the newest timestamp in it), not the wall
  // clock: a process that wakes up late, a test seeded with synthetic times, or a machine coming
  // back from suspend must not make yesterday's closed beat look ancient - and a closed beat that
  // IS ancient must not be resurrected as a live turn by a late event.
  const wall = Date.now();
  const newest = storeClock(out) || wall;
  const stale = (ts) => wall - ts > 24 * 3600_000 && newest - ts > 24 * 3600_000;
  for (const [k, b] of Object.entries(out.beats || {})) {
    if (b && !b.running && stale(Number(b.at) || 0)) delete out.beats[k];
  }
  // live-session heartbeats are a 2-minute window on the settings page: a day is plenty
  for (const [k, s] of Object.entries(out.sessions || {})) {
    if (stale(Number(s?.ts) || 0)) delete out.sessions[k];
  }
  // quota records: the quota itself filters by window at read time, this only bounds the file
  if (Array.isArray(out.sent)) {
    out.sent = out.sent.filter((s) => !stale(Number(s?.ts) || 0));
    if (out.sent.length > 500) out.sent = out.sent.slice(-500);
  }

  return out;
}

// the newest timestamp the store has ever seen (0 when it is empty)
function storeClock(state) {
  let max = 0;
  for (const b of Object.values(state.beats || {})) max = Math.max(max, Number(b?.at) || 0);
  for (const s of Object.values(state.sessions || {})) max = Math.max(max, Number(s?.ts) || 0);
  for (const s of state.sent || []) max = Math.max(max, Number(s?.ts) || 0);
  return max;
}

export function saveState(state, opts = {}) {
  withStateLock(() => writeMerged(state, opts.replace || []));
}

/**
 * Read-modify-write in ONE place, under the lock, so a caller never holds a snapshot across slow
 * work (an email send takes seconds; the whole scan used to save its stale copy afterwards).
 */
export function patchState(mutate, opts = {}) {
  return withStateLock(() => {
    const st = loadState();
    const r = mutate(st);
    writeMerged(st, opts.replace || []);
    return r;
  });
}

/**
 * An advisory cross-process lock around read-modify-write: without it, two processes that both
 * read the state before either wrote lose one of the two updates (merge cannot see a write that
 * has not happened yet). Bounded wait + stale-lock takeover: a crashed writer never blocks the store.
 */
function withStateLock(fn) {
  const lock = `${STATE_PATH}.lock`;
  const deadline = Date.now() + 3000;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(lock, `${process.pid}`, { flag: "wx" });
      acquired = true;
      break;
    } catch (e) {
      if (e.code !== "EEXIST") break; // no /tmp, no permissions: continue WITHOUT the lock
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true });
      } catch {
        /* raced with another takeover */
      }
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); // sleep 3ms, synchronously
      } catch {
        const spin = Date.now() + 3;
        while (Date.now() < spin) { /* fallback spin */ }
      }
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lock, { force: true });
      } catch {
        /* already gone */
      }
    }
  }
}

function writeMerged(state, replace) {
  try {
    const merged = mergeStates(loadState(), state, replace);
    const tmp = `${STATE_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, STATE_PATH); // atomic: a reader never sees a half-written file
  } catch {
    /* non fatal */
  }
}
