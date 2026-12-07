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
  llm: { provider: "auto", model: "auto", temperature: 0.2, timeoutMs: 90000 },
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
    reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
    // ack: short "Got it" receipt sent once per recorded reply (throttled per card)
    ack: { enabled: true, throttleSec: 45 },
    // progress: periodic "Ongoing" card while a turn keeps running
    progress: { enabled: true, firstMin: 8, everyMin: 20, maxCards: 4 },
    // halted: loud red alert when a running turn stops heartbeating or errors out
    halted: { enabled: true, afterMin: 4 },
    // inline verification images: the human often reads cards on a phone, so images they must
    // SEE go INTO the email (CID) and the card page. Explicit input.images only by default;
    // autoDetect would pull image files out of the turn's artifacts (off: most tasks need none).
    images: { enabled: true, maxImages: 3, maxMbPerImage: 1.5, maxTotalMb: 3, autoDetect: false },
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
    ttlMinutes: 120, // a card (and its thread) stays open 2h, refreshed by each reply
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

export function saveState(state) {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch {
    /* non fatal */
  }
}
