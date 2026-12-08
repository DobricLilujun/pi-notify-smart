import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readSecret, storeSecret, dropSecret, describeSecret, addrOf, sameAddr, secretRef } from "./secrets.mjs";

/**
 * pi-notify routing on THREE LEVELS, from most specific to most general:
 *
 *   session  ->  config.email.sessions[<id de session Pi>]   (=/notify <email>)
 *   project  ->  config.email.projects[<project name>]      (= /notify project <email>)
 *   global   ->  config.email.global                         (=/notify global <email>)
 *
 * Each level carries: { enabled, to:[...], from, account, smtp:{}, imap:{} }.
 * Regles :
 *  - the first level FOUND wins (session overrides project, project overrides global);
 *  - a level with enabled:false = explicit "muted": it does NOT fall through to the level below;
 *  - NO active level => nobody is notified (strict opt-in required by the human);
 *  - the sender (`from`) may change per level, but ONLY to a mailbox we hold rights for:
 *    the address must be exactly the authenticated SMTP user of the account in use,
 *    and that account must have its password. Any other address is REFUSED (anti-spoofing).
 */

export function toList(x) {
  if (x == null) return [];
  const arr = Array.isArray(x) ? x : String(x).split(/[,;]/);
  return [...new Set(arr.map((v) => String(v).trim()).filter(Boolean))];
}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,}$/;
export function validEmails(x) {
  const list = toList(x);
  return { ok: list.length > 0 && list.every((a) => EMAIL_RE.test(a)), list, bad: list.filter((a) => !EMAIL_RE.test(a)) };
}

function writeConfig(cfgFile, raw) {
  fs.writeFileSync(cfgFile, JSON.stringify(raw, null, 2));
  try {
    fs.chmodSync(cfgFile, 0o600);
  } catch {}
  return raw;
}
function readRaw(cfgFile) {
  return fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
}

/** Migration: create email.global (disabled) from the legacy `email.to`. */
export function ensureLevelsShape(cfgFile) {
  if (!fs.existsSync(cfgFile)) return null;
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  let changed = false;
  if (!raw.email.global) {
    raw.email.global = { enabled: false, to: toList(raw.email.to), migrated_from_legacy: true };
    changed = true;
  }
  raw.email.projects = raw.email.projects || {};
  raw.email.sessions = raw.email.sessions || {};
  raw.email.accounts = raw.email.accounts || {};
  if (changed) writeConfig(cfgFile, raw);
  return changed;
}

function levelEntry(cfg, level, key) {
  const e = cfg.email || {};
  if (level === "session") return key ? e.sessions?.[key] || null : null;
  if (level === "project") return key ? e.projects?.[key] || null : null;
  if (level === "global") return e.global || null;
  return null;
}

/** Credentials of a named account (smtp/imap), with secret references resolved. */
export function accountCreds(cfg, name) {
  const a = name ? (cfg.email?.accounts || {})[name] : null;
  if (!a) return null;
  const map = (o, defPort, defSecure) =>
    o
      ? {
          host: o.host || null,
          port: o.port || defPort,
          secure: o.secure ?? defSecure,
          insecureTls: o.insecureTls === true || undefined,
          user: o.user || null,
          mailbox: o.mailbox || "INBOX",
          pass: readSecret(o.passRef ?? o.pass),
          passRef: o.passRef ?? (o.pass ? "inline" : null),
        }
      : null;
  return { name, label: a.label || name, smtp: map(a.smtp, 587, false), imap: map(a.imap, 993, true) };
}

function mergeCreds(cfg, level, acc) {
  const e = cfg.email || {};
  const smtpOwn = level?.smtp || {};
  const g = {
    host: e.host || null,
    port: e.port || 587,
    secure: e.secure ?? false,
    user: e.user || null,
    pass: readSecret(e.passRef) ?? e.pass ?? null,
    passRef: e.passRef || (e.pass ? "inline" : null),
  };
  const smtpUser = smtpOwn.user || acc?.smtp?.user || g.user;
  // The password must belong to the account in use: never borrow the global password
  // for another mailbox (anti-spoofing), unless it is exactly the same address.
  let smtpPass = smtpOwn.passRef ? readSecret(smtpOwn.passRef) : smtpOwn.pass;
  if (!smtpPass && acc?.smtp?.user && sameAddr(acc.smtp.user, smtpUser)) smtpPass = acc.smtp.pass;
  if (!smtpPass && sameAddr(g.user, smtpUser)) smtpPass = g.pass;
  const smtp = {
    host: smtpOwn.host || acc?.smtp?.host || g.host,
    port: smtpOwn.port || acc?.smtp?.port || g.port,
    secure: smtpOwn.secure ?? acc?.smtp?.secure ?? g.secure,
    user: smtpUser,
    pass: smtpPass || null,
    needs_password: !smtpPass && !!smtpUser && !sameAddr(g.user, smtpUser),
    // a test/LAN server with a self-signed certificate: opt-in, never the default
    insecureTls: smtpOwn.insecureTls ?? acc?.smtp?.insecureTls ?? (e.smtp?.insecureTls ?? false),
  };
  const gi = e.imap || {};
  const im = level?.imap || {};
  const declares = (o) => !!(o && o.host && o.user);
  const imap = {
    // an explicitly declared IMAP block (level or account) IS the opt-in to listen for replies
    enabled: im.enabled ?? acc?.imap?.enabled ?? (declares(acc?.imap) || declares(im) ? true : gi.enabled ?? false),
    host: im.host || acc?.imap?.host || gi.host,
    port: im.port || acc?.imap?.port || gi.port || 993,
    secure: im.secure ?? acc?.imap?.secure ?? gi.secure ?? true,
    user: im.user || acc?.imap?.user || gi.user,
    pass: im.passRef ? readSecret(im.passRef) : im.pass || acc?.imap?.pass || readSecret(gi.passRef) || gi.pass,
    mailbox: im.mailbox || acc?.imap?.mailbox || gi.mailbox || "INBOX",
    insecureTls: im.insecureTls ?? acc?.imap?.insecureTls ?? (gi.insecureTls ?? false),
  };
  return { smtp, imap };
}

/* ------------------- intensity of the automatic notification -------------------
   light  : only long turns (>= 180 s)
   medium : default behaviour (>= 90 s AND >= 3 tool calls), tunable via env
   heavy  : on every completed turn
   off    : no automatic notification (manual /notify test still works)
   The setting lives on EACH level (session/project/global) and resolves in the same order. */

export const AUTO_MODE_NAMES = ["light", "medium", "heavy", "off"];

const autoBase = () => ({
  minSec: Number(process.env.PI_NOTIFY_AUTO_MIN_SEC ?? 90),
  minTools: Number(process.env.PI_NOTIFY_AUTO_MIN_TOOLS ?? 3),
});

export function autoTable() {
  const b = autoBase();
  return { light: { minSec: 180, minTools: 0 }, medium: b, heavy: { minSec: 0, minTools: 0 }, off: null };
}

/** Effective auto mode for (project, session): session > project > global > default. */
export function resolveAuto(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const chain = [
    ["session", sessionId ? e.sessions?.[sessionId]?.auto : undefined],
    ["project", project ? e.projects?.[project]?.auto : undefined],
    ["global", e.global?.auto],
  ];
  let raw = null;
  let source = "default";
  for (const [lvl, v] of chain) {
    if (v !== undefined && v !== null && v !== "") {
      raw = v;
      source = lvl;
      break;
    }
  }
  if (raw === null) raw = process.env.PI_NOTIFY_AUTO_MODE || "medium";
  if (process.env.PI_NOTIFY_AUTO === "0") return { mode: "off", minSec: 0, minTools: 0, auto: false, source: "env PI_NOTIFY_AUTO=0" };
  if (raw === false || raw === "off" || raw === "none" || raw === "mute") return { mode: "off", minSec: 0, minTools: 0, auto: false, source };
  if (typeof raw === "object") {
    const b = autoBase();
    return { mode: "custom", minSec: Number(raw.minSec ?? b.minSec), minTools: Number(raw.minTools ?? b.minTools), auto: true, source };
  }
  const t = autoTable()[String(raw).toLowerCase()];
  if (!t) {
    const b = autoBase();
    return { mode: "medium", minSec: b.minSec, minTools: b.minTools, auto: true, source: `inconnu (${raw}) -> medium` };
  }
  return { mode: String(raw).toLowerCase(), minSec: t.minSec, minTools: t.minTools, auto: true, source };
}

/** Set only the intensity of a level (leaving receivers and mute untouched). */
export function setAuto(cfgFile, level, key, value) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `unknown level: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `key required for level ${level}` };
  const bag = level === "session" ? "sessions" : level === "project" ? "projects" : null;
  ensureLevelsShape(cfgFile);
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  let target;
  if (bag) {
    raw.email[bag] = raw.email[bag] || {};
    raw.email[bag][key] = raw.email[bag][key] || {};
    target = raw.email[bag][key];
  } else {
    raw.email.global = raw.email.global || {};
    target = raw.email.global;
  }
  const numeric = (v) => Number.isFinite(Number(v)) && Number(v) >= 0;
  if (value === null || value === "unset" || value === "default") delete target.auto;
  else if (AUTO_MODE_NAMES.includes(String(value).toLowerCase())) target.auto = String(value).toLowerCase();
  else if (typeof value === "object") {
    if (!numeric(value.minSec) && !numeric(value.minTools)) return { ok: false, error: "fine tuning: --min-sec and/or --min-tools required (numbers >= 0)" };
    const b = autoBase();
    target.auto = { minSec: numeric(value.minSec) ? Number(value.minSec) : b.minSec, minTools: numeric(value.minTools) ? Number(value.minTools) : b.minTools };
  } else if (/^\d+$/.test(String(value))) target.auto = { minSec: Number(value), minTools: 0 };
  else return { ok: false, error: `unknown mode: ${value} (light | medium | heavy | off | a duration in seconds | --min-sec/--min-tools)` };
  writeConfig(cfgFile, raw);
  const cfg = JSON.parse(JSON.stringify(raw));
  return { ok: true, level, key: key || null, auto: resolveAuto(cfg, level === "project" ? key : null, level === "session" ? key : null) };
}

/** Effective route for (project, session), with the chain of levels for `/notify status`. */
/**
 * Reminder policy of a card: session > project > global > the `notify.reminder` defaults.
 * Stored per level as { enabled, intervalMin, maxTotal }, where maxTotal counts the FIRST email
 * plus the reminders. The knob shown to the human is the number of REMINDER emails (maxTotal - 1);
 * 0 means "never remind".
 */
export const REMINDER_LIMITS = { minIntervalMin: 1, maxIntervalMin: 1440, maxReminders: 50 };

export function resolveReminder(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const d = cfg.notify?.reminder || {};
  const def = {
    enabled: d.enabled !== false,
    intervalMin: Math.max(1, Number(d.intervalMin) || 180),
    maxTotal: Math.max(1, Number(d.maxTotal) || 5),
  };
  const clamp = (o, source) => ({
    enabled: !!o.enabled,
    intervalMin: Math.min(REMINDER_LIMITS.maxIntervalMin, Math.max(REMINDER_LIMITS.minIntervalMin, Number(o.intervalMin) || 180)),
    maxTotal: Math.min(REMINDER_LIMITS.maxReminders + 1, Math.max(0, Number(o.maxTotal ?? 1))),
    get reminders() {
      return Math.max(0, this.maxTotal - 1);
    },
    source,
  });
  const chain = [
    ["session", sessionId ? e.sessions?.[sessionId]?.reminder : undefined],
    ["project", project ? e.projects?.[project]?.reminder : undefined],
    ["global", e.global?.reminder],
  ];
  for (const [lvl, v] of chain) {
    if (v === undefined || v === null) continue;
    if (v === false || v === "off" || v === "none" || v === "never") return clamp({ ...def, enabled: false }, lvl);
    if (typeof v === "number") return clamp({ ...def, maxTotal: Math.max(1, Number(v)) }, lvl);
    return clamp({
      enabled: v.enabled !== false,
      intervalMin: v.intervalMin ?? def.intervalMin,
      maxTotal: v.maxTotal ?? def.maxTotal,
    }, lvl);
  }
  return clamp(def, "default");
}

/**
 * Ack receipt policy: session > project > global > `notify.ack` defaults.
 * Lets one session mute ack receipts without touching global.
 */
export function resolveAck(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const d = cfg.notify?.ack || {};
  const defThrottle = Number.isFinite(Number(d.throttleSec)) ? Math.max(0, Number(d.throttleSec)) : 45;
  const def = { enabled: d.enabled !== false, throttleSec: defThrottle };
  const clamp = (o, source) => ({
    enabled: !!o.enabled,
    throttleSec: Number.isFinite(Number(o.throttleSec)) ? Math.min(86400, Math.max(0, Math.round(Number(o.throttleSec)))) : defThrottle,
    source,
  });
  const chain = [
    ["session", sessionId ? e.sessions?.[sessionId]?.ack : undefined],
    ["project", project ? e.projects?.[project]?.ack : undefined],
    ["global", e.global?.ack],
  ];
  for (const [lvl, v] of chain) {
    if (v === undefined || v === null) continue;
    if (v === false || v === "off" || v === "none" || v === "never") return clamp({ ...def, enabled: false }, lvl);
    if (v === true || v === "on") return clamp({ ...def, enabled: true }, lvl);
    return clamp({
      enabled: v.enabled !== false,
      throttleSec: v.throttleSec !== undefined && v.throttleSec !== null ? v.throttleSec : def.throttleSec,
    }, lvl);
  }
  return clamp(def, "default");
}

/**
 * Progress ("Ongoing") card policy: session > project > global > `notify.progress` defaults.
 * Lets one session mute or retune ongoing progress cards without touching global.
 */
export function resolveProgress(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const d = cfg.notify?.progress || {};
  const defFirst = Number.isFinite(Number(d.firstMin)) ? Math.max(1, Number(d.firstMin)) : 15;
  const defEvery = Number.isFinite(Number(d.everyMin)) ? Math.max(1, Number(d.everyMin)) : 15;
  const defMax = Number.isFinite(Number(d.maxCards)) ? Math.max(0, Number(d.maxCards)) : 4;
  const def = { enabled: d.enabled !== false, firstMin: defFirst, everyMin: defEvery, maxCards: defMax };
  const clampNum = (val, fallback, min, max) =>
    val !== undefined && val !== null && Number.isFinite(Number(val)) ? Math.min(max, Math.max(min, Math.round(Number(val)))) : fallback;
  const clamp = (o, source) => ({
    enabled: !!o.enabled,
    firstMin: clampNum(o.firstMin, defFirst, 1, 240),
    everyMin: clampNum(o.everyMin, defEvery, 1, 240),
    maxCards: clampNum(o.maxCards, defMax, 0, 20),
    source,
  });
  const chain = [
    ["session", sessionId ? e.sessions?.[sessionId]?.progress : undefined],
    ["project", project ? e.projects?.[project]?.progress : undefined],
    ["global", e.global?.progress],
  ];
  for (const [lvl, v] of chain) {
    if (v === undefined || v === null) continue;
    if (v === false || v === "off" || v === "none" || v === "never") return clamp({ ...def, enabled: false }, lvl);
    if (v === true || v === "on") return clamp({ ...def, enabled: true }, lvl);
    return clamp(
      {
        enabled: v.enabled !== false,
        firstMin: v.firstMin ?? def.firstMin,
        everyMin: v.everyMin ?? def.everyMin,
        maxCards: v.maxCards ?? def.maxCards,
      },
      lvl,
    );
  }
  return clamp(def, "default");
}

/**
 * Halted ("Interrupted") alert policy: session > project > global > `notify.halted` defaults.
 * Lets one session mute or retune stalled-turn alerts without touching global.
 */
export function resolveHalted(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const d = cfg.notify?.halted || {};
  const defAfter = Number.isFinite(Number(d.afterMin)) ? Math.max(1, Number(d.afterMin)) : 4;
  // the extension asks us for replies every 10s while its Pi session is alive: two minutes with
  // no such ping means the SESSION is gone (window closed, process killed, crash). Only that is
  // honest evidence for "interrupted" - a quiet TURN only means a long tool call.
  const defGrace = Number.isFinite(Number(d.liveGraceSec)) ? Math.min(3600, Math.max(15, Number(d.liveGraceSec))) : 120;
  const def = { enabled: d.enabled !== false, afterMin: defAfter, liveGraceSec: defGrace };
  const clampNum = (val, fallback, min, max) =>
    val !== undefined && val !== null && Number.isFinite(Number(val)) ? Math.min(max, Math.max(min, Math.round(Number(val)))) : fallback;
  const clamp = (o, source) => ({
    enabled: !!o.enabled,
    afterMin: clampNum(o.afterMin, defAfter, 1, 240),
    liveGraceSec: clampNum(o.liveGraceSec, defGrace, 15, 3600),
    source,
  });
  const chain = [
    ["session", sessionId ? e.sessions?.[sessionId]?.halted : undefined],
    ["project", project ? e.projects?.[project]?.halted : undefined],
    ["global", e.global?.halted],
  ];
  for (const [lvl, v] of chain) {
    if (v === undefined || v === null) continue;
    if (v === false || v === "off" || v === "none" || v === "never") return clamp({ ...def, enabled: false }, lvl);
    if (v === true || v === "on") return clamp({ ...def, enabled: true }, lvl);
    return clamp(
      {
        enabled: v.enabled !== false,
        afterMin: v.afterMin ?? def.afterMin,
        liveGraceSec: v.liveGraceSec ?? def.liveGraceSec,
      },
      lvl,
    );
  }
  return clamp(def, "default");
}

/** Set the reminder policy of ONE level. patch: { reminders, intervalMin, enabled } or null to unset. */
export function setReminder(cfgFile, level, key, patch) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `unknown level: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `key required for level ${level}` };
  const bag = level === "session" ? "sessions" : level === "project" ? "projects" : null;
  ensureLevelsShape(cfgFile);
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  let target;
  if (bag) {
    raw.email[bag] = raw.email[bag] || {};
    raw.email[bag][key] = raw.email[bag][key] || {};
    target = raw.email[bag][key];
  } else {
    raw.email.global = raw.email.global || {};
    target = raw.email.global;
  }
  if (patch === null || patch === "unset" || patch === "default") {
    delete target.reminder;
  } else {
    const cur = typeof target.reminder === "object" && target.reminder ? target.reminder : {};
    const base = (JSON.parse(JSON.stringify(raw)).notify?.reminder) || {};
    // declaring a numeric policy at a level turns the reminders ON for that level, even if the
    // config default (notify.reminder.enabled) is false; "off" remains an explicit --off / 0.
    const out = {
      enabled: cur.enabled ?? true,
      intervalMin: cur.intervalMin ?? (Math.max(1, Number(base.intervalMin) || 180)),
      maxTotal: cur.maxTotal ?? (Math.max(1, Number(base.maxTotal) || 5)),
    };
    if (patch.enabled !== undefined) out.enabled = !!patch.enabled;
    if (patch.reminders !== undefined && patch.reminders !== null && patch.reminders !== "") {
      const n = Number(patch.reminders);
      if (!Number.isFinite(n) || n < 0 || n > REMINDER_LIMITS.maxReminders) return { ok: false, error: `reminders must be 0..${REMINDER_LIMITS.maxReminders} (0 = never remind)` };
      out.maxTotal = Math.round(n) + 1; // the first email counts, reminders come after it
    }
    if (patch.intervalMin !== undefined && patch.intervalMin !== null && patch.intervalMin !== "") {
      const m = Number(patch.intervalMin);
      if (!Number.isFinite(m) || m < REMINDER_LIMITS.minIntervalMin || m > REMINDER_LIMITS.maxIntervalMin) return { ok: false, error: `interval must be ${REMINDER_LIMITS.minIntervalMin}..${REMINDER_LIMITS.maxIntervalMin} minutes` };
      out.intervalMin = Math.round(m);
    }
    target.reminder = out;
  }
  writeConfig(cfgFile, raw);
  const cfg = JSON.parse(JSON.stringify(raw));
  // resolve with the FULL context: a session rule knows its project, so unsetting a session
  // policy correctly falls back to the project policy, not to global.
  const projCtx = level === "project" ? key : level === "session" ? raw.email.sessions?.[key]?.project || null : null;
  const sessCtx = level === "session" ? key : null;
  return {
    ok: true,
    level,
    key: key || null,
    reminder: resolveReminder(cfg, projCtx, sessCtx),
    unset: !target.reminder,
  };
}

/** How long a card (and its thread) stays open: `web.ttlMinutes`, in minutes. */
export function setTtl(cfgFile, minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n < 5 || n > 20160) return { ok: false, error: "ttl must be 5..20160 minutes (a card stays replyable that long, refreshed by each reply)" };
  const raw = readRaw(cfgFile);
  raw.web = raw.web || {};
  raw.web.ttlMinutes = Math.round(n);
  writeConfig(cfgFile, raw);
  return { ok: true, ttlMinutes: raw.web.ttlMinutes };
}

/**
 * Forget a sender account (and its secret files). Accepts the account name or its address.
 * Levels that used it are DETACHED (their account/from cleared) instead of left pointing at
 * credentials that no longer exist.
 */
export function forgetAccount(cfgFile, nameOrAddr) {
  const raw = readRaw(cfgFile);
  const accs = raw.email?.accounts || {};
  const want = String(nameOrAddr || "").trim();
  if (!want) return { ok: false, error: "which account? /pi-notify-smart forget <name|address>" };
  let name = accs[want] ? want : null;
  if (!name) name = Object.keys(accs).find((k) => sameAddr(accs[k]?.smtp?.user, want) || sameAddr(accs[k]?.imap?.user, want)) || null;
  if (!name) {
    const known = Object.keys(accs);
    return { ok: false, error: `no account "${want}" (${known.length ? "known: " + known.join(", ") : "none stored"})` };
  }
  const a = accs[name];
  const dropped = [];
  for (const k of ["smtp", "imap"]) if (dropSecret(a?.[k]?.passRef)) dropped.push(k);
  delete accs[name];
  // detach every level that pointed at it
  const detached = [];
  const each = (bag, label) => {
    for (const [k, rule] of Object.entries(bag || {})) {
      if (!rule || typeof rule !== "object") continue;
      if (rule.account === name) {
        delete rule.account;
        if (sameAddr(addrOf(rule.from), a?.smtp?.user)) delete rule.from;
        detached.push(`${label} ${k}`);
      }
    }
  };
  each(raw.email.sessions, "session");
  each(raw.email.projects, "project");
  if (raw.email.global && raw.email.global.account === name) {
    delete raw.email.global.account;
    if (sameAddr(addrOf(raw.email.global.from), a?.smtp?.user)) delete raw.email.global.from;
    detached.push("global");
  }
  raw.email.accounts = accs;
  writeConfig(cfgFile, raw);
  return { ok: true, forgotten: name, user: a?.smtp?.user || null, secrets_dropped: dropped, detached, note: detached.length ? `${detached.length} level(s) no longer use it: ${detached.join(", ")}` : "no level was using it" };
}

export function resolveRoute(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};  const chain = [
    { level: "session", key: sessionId || null, rule: levelEntry(cfg, "session", sessionId) },
    { level: "project", key: project || null, rule: levelEntry(cfg, "project", project) },
    { level: "global", key: null, rule: levelEntry(cfg, "global", null) },
  ].filter((s) => s.rule || s.level === "global");

  // A rule only "participates" in routing when it carries receivers or an explicit mute.
  // A rule carrying only `auto` (or only the sender) must not silence the level below.
  const participates = (rule) => !!rule && (rule.enabled === false || toList(rule.to).length > 0);
  let winner = chain.find((s) => participates(s.rule)) || null;
  const legacyTo = toList(e.to);
  const globalOn = e.global ? e.global.enabled === true : legacyTo.length > 0;

  if (!winner && !globalOn) {
    const { smtp, imap } = mergeCreds(cfg, null, null);
    return {
      scope: "none",
      project: project || null,
      sessionId: sessionId || null,
      notify: false,
      to: [],
      toPrimary: null,
      from: e.from || smtp.user || null,
      account: null,
      smtp,
      imap,
      levels: chain.map((s) => ({ level: s.level, key: s.key, present: false, enabled: false, to: [] })),
      hint: "no receiver: /notify <email> (this session) | /notify project <email> | /notify global <email>",
    };
  }

  const rule = winner?.rule || e.global || { enabled: true, to: legacyTo };
  const scope = winner?.level || "global";
  // sender/account: the most specific level that declares them (the routing rule may sit higher)
  const fromLevel = chain.find((x) => x.rule?.from) || null;
  const attr = fromLevel?.rule || rule;
  const account = attr.account ?? rule.account ?? (scope === "global" ? e.global?.account || null : null) ?? null;
  const acc = accountCreds(cfg, account);
  const { smtp, imap } = mergeCreds(cfg, attr, acc);

  const to = toList(rule.to ?? (scope === "global" ? legacyTo : []));
  const enabled = rule.enabled !== false;

  // sender: level -> account -> global, with an anti-spoofing guard
  const fromCandidate = attr.from || acc?.smtp?.user || e.from || smtp.user || null;
  let from = e.from || fromCandidate;
  let senderError = null;
  if (attr.from) {
    const want = addrOf(attr.from);
    const auth = addrOf(smtp.user);
    if (smtp.needs_password) {
      senderError = `account "${account || "unnamed"}" has no password for ${auth}: /pi-notify-smart set-sender ${attr.from} --account ${account || "<account>"} --with-creds (or set the account on the settings page)`;
      from = e.from || smtp.user;
    } else if (!auth || want !== auth) {
      senderError = `sender refused: ${want} != authenticated SMTP account (${auth || "none"}). Use /pi-notify-smart set-sender <email> --account <account> with the rights over that mailbox.`;
      from = e.from || smtp.user;
    } else {
      from = attr.from; // nom d'affichage + adresse autorises
    }
  }

  const hint =
    enabled && to.length > 0
      ? null
      : enabled
        ? `level ${scope} has no receiver: /notify <email> | /notify ${scope} <email>`
        : `level ${scope} is MUTED (/notify stop): re-enable with /notify <email> or /notify ${scope === "global" ? "global" : scope} <email>`;

  return {
    scope,
    project: project || null,
    sessionId: sessionId || null,
    notify: enabled && to.length > 0,
    muted: !enabled,
    to,
    toPrimary: to[0] || null,
    from,
    fromAddr: addrOf(from),
    senderError,
    account,
    smtp,
    imap,
    hint,
    auto: resolveAuto(cfg, project, sessionId),
    reminder: resolveReminder(cfg, project, sessionId),
    levels: chain.map((s) => ({
      level: s.level,
      key: s.key,
      present: !!s.rule,
      auto: s.rule?.auto ?? null,
      reminder: s.rule?.reminder ?? null,
      enabled: s.rule ? s.rule.enabled !== false : scope === "global" && !s.rule ? globalOn : false,
      to: toList(s.rule?.to ?? (s.level === "global" && !s.rule ? legacyTo : [])),
      from: s.rule?.from || null,
      account: s.rule?.account || null,
      wins: s.level === scope,
    })),
  };
}

/**
 * Rebuild a sendable route from a question's frozen `q.route` so follow-up cards
 * (such as ack receipts) always go to the exact same route and receivers as the
 * original card, even if live routing changed later.
 */
export function resolveQuestionRoute(cfg, q) {
  const live = resolveRoute(cfg, q?.project || null, q?.sessionId || null);
  const qr = q?.route;
  if (!qr) return live;
  const to = toList(qr.to);
  const account = qr.account ?? live.account ?? null;
  const acc = accountCreds(cfg, account);
  const scope = qr.scope || live.scope || "global";
  const lvlKey = scope === "session" ? q.sessionId || null : scope === "project" ? q.project || null : null;
  const lvlRule = levelEntry(cfg, scope, lvlKey);
  const { smtp, imap } = mergeCreds(cfg, lvlRule, acc);
  const from = qr.from || acc?.smtp?.user || cfg.email?.from || smtp.user || null;
  return {
    scope,
    project: q.project || null,
    sessionId: q.sessionId || null,
    notify: to.length > 0,
    muted: false,
    to,
    toPrimary: to[0] || null,
    from,
    fromAddr: addrOf(from),
    account,
    smtp,
    imap,
  };
}

export function routeKey(imap) {
  return `${imap.host}:${imap.port || 993}:${imap.user}:${imap.mailbox || "INBOX"}`;
}

/** All mailboxes to watch (every level + accounts), with the accepted senders. */
export function watchedMailboxes(cfg) {
  const e = cfg.email || {};
  const seen = new Set();
  const out = [];
  const M = (o = {}) => ({ projects: o.project ? [o.project] : [], sessions: o.session ? [o.session] : [] });
  const add = (imap, meta, fromAllow) => {
    if (!imap?.enabled || !imap.host || !imap.user || !imap.pass) return;
    const k = routeKey(imap);
    if (seen.has(k)) {
      const prev = out.find((x) => x.key === k);
      prev.projects.push(...meta.projects);
      prev.sessions.push(...meta.sessions);
      prev.allowedFrom.push(...fromAllow);
      return;
    }
    seen.add(k);
    out.push({ key: k, imap, projects: [...meta.projects], sessions: [...meta.sessions], allowedFrom: [...fromAllow] });
  };

  add(resolveRoute(cfg, null, null).imap, M(), toList(resolveRoute(cfg, null, null).to).map((x) => x.toLowerCase()));
  for (const name of Object.keys(e.accounts || {})) add(accountCreds(cfg, name).imap, M(), []);
  for (const proj of Object.keys(e.projects || {})) {
    const r = resolveRoute(cfg, proj, null);
    add(r.imap, M({ project: proj }), toList(r.to).map((x) => x.toLowerCase()));
  }
  for (const [sid, s] of Object.entries(e.sessions || {})) {
    const r = resolveRoute(cfg, s?.project || null, sid);
    add(r.imap, M({ project: s?.project || null, session: sid }), toList(r.to).map((x) => x.toLowerCase()));
  }
  return out;
}

/* ------------------- writing the rules (CLI / /notify / web page) ------------------- */

function normRule(patch, cur = {}) {
  const out = { ...cur, ...patch };
  if ("to" in patch) out.to = toList(patch.to);
  if (patch.append === true && "to" in patch) out.to = [...toList(cur.to), ...toList(patch.to)];
  if (patch.remove === true && "to" in patch) out.to = toList(cur.to).filter((a) => !toList(patch.to).includes(a));
  delete out.append;
  delete out.remove;
  delete out.meta; // meta only makes sense at the session level
  if (patch.account === "") delete out.account;
  return out;
}

export function setReceivers(cfgFile, level, key, patch) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `unknown level: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `key required for level ${level}` };
  ensureLevelsShape(cfgFile);
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  const bag = level === "session" ? "sessions" : level === "project" ? "projects" : null;
  if (bag) {
    raw.email[bag] = raw.email[bag] || {};
    if (patch === null) {
      delete raw.email[bag][key];
      writeConfig(cfgFile, raw);
      return { ok: true, unset: { level, key } };
    }
    const cur = raw.email[bag][key] || {};
    const next = normRule({ enabled: true, ...patch }, cur);
    if (patch.meta && level === "session") Object.assign(next, patch.meta);
    else delete next.meta;
    raw.email[bag][key] = next;
  } else {
    if (patch === null) {
      delete raw.email.global;
      writeConfig(cfgFile, raw);
      return { ok: true, unset: { level } };
    }
    raw.email.global = normRule({ enabled: true, ...patch }, raw.email.global || {});
  }
  writeConfig(cfgFile, raw);
  const cfg = JSON.parse(JSON.stringify(raw));
  return {
    ok: true,
    rule: levelEntry(cfg, level, key),
    route: resolveRoute(cfg, level === "project" ? key : patch?.project || null, level === "session" ? key : null),
  };
}

/** Mute a level (enabled:false) = /notify stop */
export function muteLevel(cfgFile, level, key, mute = true) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `unknown level: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `key required for level ${level}` };
  ensureLevelsShape(cfgFile);
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  const bag = level === "session" ? "sessions" : level === "project" ? "projects" : null;
  if (bag) {
    raw.email[bag] = raw.email[bag] || {};
    raw.email[bag][key] = { ...raw.email[bag][key], enabled: !mute };
  } else {
    raw.email.global = { ...(raw.email.global || {}), enabled: !mute };
  }
  writeConfig(cfgFile, raw);
  return { ok: true, level, key: key || null, muted: mute };
}

export function removeReceiver(cfgFile, level, key, addr) {
  return setReceivers(cfgFile, level, key, { to: toList(addr), remove: true });
}

/**
 * Create/update a SENDING account = the permissions over the sending mailbox.
 * patch = { label, smtp:{host,port,secure,user}, imap:{host,port,secure,user,mailbox},
 *           pass|passRef, imapPass|imapPassRef, clearPass }
 * A clear-text password is written straight away into a 0600 file; never into config.json.
 */
export function ensureAccount(cfgFile, name, patch) {
  const raw0 = String(name || "").trim();
  if (raw0.includes("@")) return { ok: false, error: `invalid account name: "${raw0}" (this looks like an email address; an account name is a short id, e.g. gmail-these)` };
  const clean = raw0.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,39}$/.test(clean)) return { ok: false, error: "invalid account name (letters/digits/.-_, 2 to 40 characters)" };
  const badHost = (o) => o && o.host != null && o.host !== "" && !/^[A-Za-z0-9._:-]+$/.test(String(o.host));
  if (badHost(patch.smtp) || badHost(patch.imap)) return { ok: false, error: "invalid SMTP/IMAP host name" };
  if (patch.smtp?.port != null && patch.smtp.port !== "" && !/^\d{2,5}$/.test(String(patch.smtp.port))) return { ok: false, error: "port SMTP invalide" };

  ensureLevelsShape(cfgFile);
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  raw.email.accounts = raw.email.accounts || {};
  const cur = raw.email.accounts[clean] || {};
  const next = { ...cur, label: patch.label ?? cur.label ?? clean };

  const smtpPatch = { ...(patch.smtp || {}) };
  if (patch.pass !== undefined && smtpPatch.pass === undefined) smtpPatch.pass = patch.pass;
  if (patch.passRef !== undefined && smtpPatch.passRef === undefined) smtpPatch.passRef = patch.passRef;
  const imapPatch = { ...(patch.imap || {}) };
  if (patch.imapPass !== undefined && imapPatch.pass === undefined) imapPatch.pass = patch.imapPass;
  if (patch.imapPassRef !== undefined && imapPatch.passRef === undefined) imapPatch.passRef = patch.imapPassRef;

  const side = (curSide, p, defPort, defSecure, secretName) => {
    const out = { ...curSide };
    for (const k of ["host", "port", "secure", "user", "mailbox", "insecureTls"]) if (p[k] !== undefined && p[k] !== "") out[k] = p[k];
    if (p.port !== undefined && p.port !== "") out.port = Number(p.port);
    let ref = p.passRef ?? out.passRef;
    if (p.pass) ref = secretRef(p.pass) ? p.pass : storeSecret(`${clean}.${secretName}`, p.pass);
    if (p.clearPass === true) {
      dropSecret(out.passRef);
      delete out.passRef;
      ref = null;
    }
    if (ref) out.passRef = ref;
    if (out.port == null) out.port = defPort;
    if (out.secure == null) out.secure = defSecure;
    return out;
  };
  next.smtp = side(cur.smtp || {}, smtpPatch, 587, false, "smtp");
  if (patch.imap || patch.imapPass || patch.imapPassRef || imapPatch.passRef || cur.imap) next.imap = side(cur.imap || {}, imapPatch, 993, true, "imap");
  raw.email.accounts[clean] = next;
  writeConfig(cfgFile, raw);
  return { ok: true, account: describeAccount(clean, next) };
}

export function describeAccount(name, a) {
  return {
    name,
    label: a.label || name,
    smtp: a.smtp ? { host: a.smtp.host || null, port: a.smtp.port ?? null, secure: a.smtp.secure ?? null, user: a.smtp.user || null, secret: describeSecret(a.smtp.passRef) } : null,
    imap: a.imap ? { host: a.imap.host || null, port: a.imap.port ?? null, secure: a.imap.secure ?? null, user: a.imap.user || null, mailbox: a.imap.mailbox || "INBOX", secret: describeSecret(a.imap.passRef) } : null,
  };
}

export function listAccounts(cfg) {
  const out = Object.entries(cfg.email?.accounts || {}).map(([n, a]) => describeAccount(n, a));
  const e = cfg.email || {};
  out.unshift({
    name: "(global)",
    label: "global account",
    smtp: { host: e.host || null, port: e.port ?? null, secure: e.secure ?? null, user: e.user || null, secret: describeSecret(e.passRef || e.pass) },
    imap: { host: e.imap?.host || null, port: e.imap?.port ?? null, secure: e.imap?.secure ?? null, user: e.imap?.user || null, mailbox: e.imap?.mailbox || "INBOX", secret: describeSecret(e.imap?.passRef || e.imap?.pass) },
  });
  return out;
}

/**
 * Change the sender of a level and attach the account that holds the rights.
 * Anti-spoofing: the sending address must be the authenticated SMTP user of that account.
 */
export function setSender(cfgFile, level, key, patch) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `unknown level: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `key required for level ${level}` };
  ensureLevelsShape(cfgFile);

  // 0) consistency requested immediately by the caller
  if (patch.from && patch.smtp?.user && !sameAddr(patch.from, patch.smtp.user)) {
    return { ok: false, error: `sender refused: the requested address (${addrOf(patch.from)}) is not the SMTP user of this account (${addrOf(patch.smtp.user)}). The sender must be a mailbox we hold rights for.`, tried_from: patch.from };
  }
  if (patch.from && !patch.account && !patch.smtp) {
    const chk = readRaw(cfgFile);
    const guser = chk.email?.user || chk.email?.from || "";
    if (!sameAddr(patch.from, guser)) {
      return {
        ok: false,
        error: `sender refused: ${addrOf(patch.from)} != authenticated SMTP account (${addrOf(guser) || "none"}). First create an account for this mailbox: /pi-notify-smart set-sender ${patch.from} --account <name> --with-creds`,
        tried_from: patch.from,
      };
    }
  }

  // 1) create/update the account carrying the rights
  if (patch.account && (patch.smtp || patch.imap || patch.pass || patch.passRef || patch.imapPass || patch.imapPassRef)) {
    const r = ensureAccount(cfgFile, patch.account, {
      label: patch.label,
      smtp: patch.smtp,
      imap: patch.imap,
      pass: patch.pass,
      passRef: patch.passRef,
      imapPass: patch.imapPass,
      imapPassRef: patch.imapPassRef,
    });
    if (!r.ok) return r;
  }

  // 2) set from/account on the level (re-read: ensureAccount wrote the file)
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  // an account with a real SMTP mailbox + password means: email delivery is configured
  {
    const acc = (raw.email.accounts || {})[patch.account];
    if (acc && acc.smtp && acc.smtp.host && acc.smtp.user && (acc.smtp.passRef || acc.smtp.pass)) raw.email.enabled = true;
  }
  const bag = level === "session" ? "sessions" : level === "project" ? "projects" : null;
  if (bag) {
    raw.email[bag] = raw.email[bag] || {};
    raw.email[bag][key] = raw.email[bag][key] || (level === "session" ? { project: patch.project || null, cwd: patch.cwd || null, at: Date.now() } : {});
  } else {
    raw.email.global = raw.email.global || {};
  }
  const target = bag ? raw.email[bag][key] : raw.email.global;
  if (patch.account) target.account = patch.account;
  if (patch.from) target.from = patch.from;
  if (patch.smtp && !patch.account) target.smtp = { ...(target.smtp || {}), ...Object.fromEntries(Object.entries(patch.smtp).filter(([, v]) => v !== undefined)) };
  if (patch.imap) target.imap = { ...(target.imap || {}), ...Object.fromEntries(Object.entries(patch.imap).filter(([, v]) => v !== undefined)) };

  // 3) final guard on the config as written
  const r = resolveRoute(JSON.parse(JSON.stringify(raw)), level === "project" ? key : patch?.project || null, level === "session" ? key : null);
  if (r.senderError) {
    return {
      ok: false,
      error: r.senderError,
      tried_from: patch.from || null,
      needs: "an account whose smtp.user == the requested address (with an SMTP password), or drop --from",
      accounts: listAccounts(JSON.parse(JSON.stringify(raw))).map((a) => ({ name: a.name, smtp_user: a.smtp?.user || null, has_password: !!a.smtp?.secret?.set })),
    };
  }
  writeConfig(cfgFile, raw);
  return {
    ok: true,
    level,
    key: key || null,
    from: r.from,
    fromAddr: r.fromAddr,
    account: r.account,
    smtp: { host: r.smtp.host, port: r.smtp.port, secure: r.smtp.secure, user: r.smtp.user, has_password: !!r.smtp.pass },
    reply_mailbox: r.imap.enabled ? `${r.imap.user}@${r.imap.host}:${r.imap.port}/${r.imap.mailbox}` : null,
  };
}

/* ------------------- lecture / etat ------------------- */

export function statusFor(cfg, { project = null, sessionId = null, cwd = null } = {}) {
  const r = resolveRoute(cfg, project, sessionId);
  const boxes = watchedMailboxes(cfg);
  const watched = r.imap.enabled ? boxes.some((b) => b.key === routeKey(r.imap)) : false;
  return {
    scope: r.scope,
    notify: r.notify,
    muted: !!r.muted,
    project: project || (cwd ? path.basename(cwd) : null),
    session: sessionId || null,
    session_seen: !!sessionId && !!cfg.email?.sessions?.[sessionId],
    receivers: r.to,
    sender: r.from,
    sender_account: r.account,
    sender_error: r.senderError,
    reply_mailbox: r.imap.enabled ? `${r.imap.user}@${r.imap.host}:${r.imap.port}/${r.imap.mailbox}` : null,
    reply_mailbox_watched: watched,
    levels: r.levels,
    auto: r.auto || resolveAuto(cfg, project, sessionId),
    reminder: r.reminder || resolveReminder(cfg, project, sessionId),
    // effective status-card switches (receipt / ongoing / interrupted / inline images) shown by
    // `prefs status` and printed by /pi-notify-smart status, always the EFFECTIVE per-level value
    ack: resolveAck(cfg, project, sessionId),
    progress: resolveProgress(cfg, project, sessionId),
    halted: resolveHalted(cfg, project, sessionId),
    images: resolveImages(cfg, project, sessionId),
    hint: r.hint || null,
  };
}

export function routeSummary(cfg) {
  const e = cfg.email || {};
  const g = resolveRoute(cfg, null, null);
  return {
    global: { enabled: g.levels.find((x) => x.level === "global")?.enabled ?? false, to: toList(e.global?.to ?? e.to), from: e.from, account: e.global?.account || null },
    projects: Object.entries(e.projects || {}).map(([p, rule]) => {
      const r = resolveRoute(cfg, p, null);
      return { project: p, enabled: rule.enabled !== false, to: r.to, from: r.from, account: r.account, imap: !!r.imap.enabled };
    }),
    sessions: Object.entries(e.sessions || {}).map(([s, rule]) => {
      const r = resolveRoute(cfg, rule?.project || null, s);
      return { session: s, project: rule?.project || null, cwd: rule?.cwd || null, enabled: rule.enabled !== false, to: r.to, from: r.from, account: r.account, label: rule?.label || null, at: rule?.at || null };
    }),
    accounts: listAccounts(cfg),
    mailboxes_watched: watchedMailboxes(cfg).map((b) => `${b.imap.user}@${b.imap.host}:${b.imap.port}/${b.imap.mailbox}`),
    note: "order: session > project > global. A level with enabled:false = muted. With no active rule, nobody is notified. The sender must be a mailbox we hold rights for (account + password).",
  };
}

/** Compat: legacy name used by older callers. */
export function setProjectRoute(cfgFile, project, patch) {
  const r = setReceivers(cfgFile, "project", project, patch);
  return r.ok ? r.rule || null : r;
}

/* ------------------- project discovery + MCP settings (pi-web settings) ------------------- */

export function detectProjects() {
  const dirs = [];
  const sessRoot = path.join(os.homedir(), ".pi", "agent", "sessions");
  try {
    for (const name of fs.readdirSync(sessRoot)) {
      if (!name.startsWith("--")) continue;
      let cwd = null;
      try {
        for (const f of fs.readdirSync(path.join(sessRoot, name))) {
          if (!f.endsWith(".jsonl")) continue;
          const first = fs.readFileSync(path.join(sessRoot, name, f), "utf8").slice(0, 400);
          const m2 = /"cwd"\s*:\s*"([^"]+)"/.exec(first);
          if (m2) {
            cwd = m2[1];
            break;
          }
        }
      } catch {}
      if (!cwd) {
        const m = /^--(.+)--$/.exec(name);
        if (m) cwd = m[1].replace(/--/g, "/");
      }
      const proj = cwd ? path.basename(cwd) : null;
      if (proj) dirs.push({ project: proj, cwd });
    }
  } catch {}
  const byName = new Map();
  for (const d of dirs) if (!byName.has(d.project)) byName.set(d.project, d);
  return [...byName.values()].sort((a, b) => a.project.localeCompare(b.project));
}

/** Settings provided by the MCP child environment (configurable in pi-web Settings > MCP). */
export function envDefaults() {
  const out = {};
  if (process.env.PI_NOTIFY_DEFAULT_TO) out.to = toList(process.env.PI_NOTIFY_DEFAULT_TO);
  if (process.env.PI_NOTIFY_DEFAULT_FROM) out.from = String(process.env.PI_NOTIFY_DEFAULT_FROM).trim();
  if (process.env.PI_NOTIFY_ACCOUNT) out.account = String(process.env.PI_NOTIFY_ACCOUNT).trim();

  const lvl = process.env.PI_NOTIFY_LEVEL ? String(process.env.PI_NOTIFY_LEVEL).trim().toLowerCase() : null;
  const projEnv = process.env.PI_NOTIFY_PROJECT ? String(process.env.PI_NOTIFY_PROJECT).trim() : null;
  if (projEnv) out.project = projEnv;
  else if (lvl === "project" && (process.env.PI_NOTIFY_AUTO_PROJECT || "1") !== "0") {
    out.project = path.basename(process.cwd());
    out.project_from_cwd = true;
  }
  if (lvl) out.level = lvl;

  // sender account defined by env: the password stays in the env (env: reference), never in clear
  const envCreds = {};
  if (process.env.PI_NOTIFY_SMTP_HOST) envCreds.smtp = { host: process.env.PI_NOTIFY_SMTP_HOST, port: process.env.PI_NOTIFY_SMTP_PORT, secure: /^(1|true)$/i.test(process.env.PI_NOTIFY_SMTP_SECURE || ""), user: process.env.PI_NOTIFY_SMTP_USER };
  if (process.env.PI_NOTIFY_IMAP_HOST) envCreds.imap = { host: process.env.PI_NOTIFY_IMAP_HOST, port: process.env.PI_NOTIFY_IMAP_PORT, secure: !/^(0|false)$/i.test(process.env.PI_NOTIFY_IMAP_SECURE || "true"), user: process.env.PI_NOTIFY_IMAP_USER, mailbox: process.env.PI_NOTIFY_IMAP_MAILBOX };
  if (process.env.PI_NOTIFY_SMTP_PASS_REF) envCreds.passRef = process.env.PI_NOTIFY_SMTP_PASS_REF;
  if (process.env.PI_NOTIFY_SMTP_PASS && !envCreds.passRef) envCreds.passRef = "env:PI_NOTIFY_SMTP_PASS";
  if (process.env.PI_NOTIFY_IMAP_PASS_REF) envCreds.imapPassRef = process.env.PI_NOTIFY_IMAP_PASS_REF;
  else if (process.env.PI_NOTIFY_IMAP_PASS) envCreds.imapPassRef = "env:PI_NOTIFY_IMAP_PASS";
  if (Object.keys(envCreds).length) out.accountCreds = envCreds;
  return out;
}

/**
 * Mirror the MCP child environment into the config file (single source for CLI/service/MCP).
 *
 * STRICT opt-in (without an explicit setting, nobody is notified):
 *  - PI_NOTIFY_DEFAULT_TO seul        -> SUGGESTION seulement (global.to), reste desactive ;
 *  - PI_NOTIFY_PROJECT=... or PI_NOTIFY_LEVEL=project -> the PROJECT rule is enabled (explicit choice);
 *  - PI_NOTIFY_LEVEL=global                            -> the GLOBAL level is enabled (explicit choice).
 * Accounts (SMTP/IMAP rights) are always registered: credentials are not opt-in.
 */
export function syncEnvDefaultsToConfig(cfgFile) {
  const d = envDefaults();
  if (!d.to && !d.from && !d.account && !d.accountCreds) return null;
  ensureLevelsShape(cfgFile);

  if (d.account && d.accountCreds) {
    const r = ensureAccount(cfgFile, d.account, {
      label: `MCP env (${d.account})`,
      smtp: d.accountCreds.smtp,
      imap: d.accountCreds.imap,
      pass: d.accountCreds.pass,
      passRef: d.accountCreds.passRef,
      imapPass: d.accountCreds.imapPass,
      imapPassRef: d.accountCreds.imapPassRef,
    });
    if (!r.ok) return { synced: false, error: r.error };
  }
  // mandatory re-read: ensureAccount wrote the file, do not overwrite that account
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  let changed = false;
  const level = d.level || (d.project ? "project" : "suggestion");

  const applyFrom = (obj, projKey) => {
    if (!d.from) return false;
    const probe = JSON.parse(JSON.stringify(raw));
    if (projKey) probe.email.projects[projKey] = { ...(probe.email.projects[projKey] || {}), from: d.from };
    else probe.email.global = { ...(probe.email.global || {}), from: d.from };
    const t = resolveRoute(probe, projKey || null, null);
    if (t.senderError) {
      console.error(`pi-notify: sender ignored (${d.from}): ${t.senderError}`);
      return false;
    }
    if (obj.from !== d.from) {
      obj.from = d.from;
      return true;
    }
    return false;
  };

  const projKey = level === "project" ? d.project || path.basename(process.cwd()) : null;
  if (level === "project") {
    raw.email.projects = raw.email.projects || {};
    const next = { ...(raw.email.projects[projKey] || {}), enabled: true };
    if (d.to && JSON.stringify(next.to) !== JSON.stringify(d.to)) {
      next.to = d.to;
      changed = true;
    }
    if (d.account && next.account !== d.account) {
      next.account = d.account;
      changed = true;
    }
    raw.email.projects[projKey] = next; // written BEFORE the sender check (the account must be visible)
    if (applyFrom(raw.email.projects[projKey], projKey)) changed = true;
  } else if (level === "global") {
    const next = { ...(raw.email.global || {}), enabled: true };
    if (d.to && JSON.stringify(next.to) !== JSON.stringify(d.to)) {
      next.to = d.to;
      changed = true;
    }
    if (d.account && next.account !== d.account) {
      next.account = d.account;
      changed = true;
    }
    raw.email.global = next;
    if (applyFrom(raw.email.global, null)) changed = true;
  } else if (d.to && JSON.stringify(raw.email.global?.to) !== JSON.stringify(d.to)) {
    // suggestion only: nothing is notified until the human enables it (UI, /notify or LEVEL)
    raw.email.global = { ...(raw.email.global || {}), to: d.to };
    changed = true;
  }

  if (changed) writeConfig(cfgFile, raw);
  const r = resolveRoute(JSON.parse(JSON.stringify(raw)), projKey, null);
  return { synced: changed, level, project: projKey, scope: r.scope, enabled: r.notify, to: r.to, from: r.from, from_requested: d.from || null, sender_error: r.senderError, account: r.account };
}

export function parseFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[k] = argv[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

export { dropSecret, storeSecret, readSecret, describeSecret, addrOf, sameAddr, secretRef };

/**
 * Per-level switch for the status-card family (ack receipt / progress Ongoing / halted alert)
 * and for inline verification images. One setter for all four so the door stays uniform:
 * values live in the SAME level objects as routing (email.sessions[K].ack etc.), resolved
 * session > project > global > `notify.<which>` defaults.
 */
export const NOTIFY_PREF_LIMITS = {
  ack: { throttleSec: [0, 86400] },
  progress: { firstMin: [1, 240], everyMin: [1, 240], maxCards: [0, 20] },
  halted: { afterMin: [1, 240], liveGraceSec: [15, 3600] },
  images: { maxImages: [0, 10], maxMbPerImage: [0.05, 10], maxTotalMb: [0.1, 25] },
};

/** Effective inline-images policy for a context: session > project > global > notify.images. */
export function resolveImages(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const d = cfg.notify?.images || {};
  const def = {
    enabled: d.enabled !== false,
    maxImages: Number.isFinite(Number(d.maxImages)) ? Math.max(0, Number(d.maxImages)) : 3,
    maxMbPerImage: Number.isFinite(Number(d.maxMbPerImage)) ? Number(d.maxMbPerImage) : 1.5,
    maxTotalMb: Number.isFinite(Number(d.maxTotalMb)) ? Number(d.maxTotalMb) : 3,
    autoDetect: !!d.autoDetect,
  };
  const num = (v, f, min, max) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : f);
  const clamp = (o, source) => ({
    enabled: !!o.enabled,
    maxImages: num(o.maxImages, def.maxImages, 0, 10),
    maxMbPerImage: num(o.maxMbPerImage, def.maxMbPerImage, 0.05, 10),
    maxTotalMb: num(o.maxTotalMb, def.maxTotalMb, 0.1, 25),
    autoDetect: !!o.autoDetect,
    source,
  });
  const chain = [
    ["session", sessionId ? e.sessions?.[sessionId]?.images : undefined],
    ["project", project ? e.projects?.[project]?.images : undefined],
    ["global", e.global?.images],
  ];
  for (const [lvl, v] of chain) {
    if (v === undefined || v === null) continue;
    if (v === false || v === "off" || v === "none" || v === "never") return clamp({ ...def, enabled: false }, lvl);
    if (v === true || v === "on") return clamp({ ...def, enabled: true }, lvl);
    return clamp({ ...def, ...v }, lvl);
  }
  return clamp(def, "default");
}

/** Set one status-card policy on ONE level. which: ack|progress|halted|images; patch or null=unset. */
export function setNotifyPref(cfgFile, level, key, which, patch) {
  if (!["ack", "progress", "halted", "images"].includes(which)) return { ok: false, error: `unknown policy: ${which}` };
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `unknown level: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `key required for level ${level}` };
  const bag = level === "session" ? "sessions" : level === "project" ? "projects" : null;
  ensureLevelsShape(cfgFile);
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
  let target;
  if (bag) {
    raw.email[bag] = raw.email[bag] || {};
    raw.email[bag][key] = raw.email[bag][key] || {};
    target = raw.email[bag][key];
  } else {
    raw.email.global = raw.email.global || {};
    target = raw.email.global;
  }
  if (patch === null || patch === "unset" || patch === "default") {
    delete target[which];
  } else {
    const lim = NOTIFY_PREF_LIMITS[which];
    const cur = typeof target[which] === "object" && target[which] ? target[which] : {};
    const out = { ...cur };
    if (patch.enabled !== undefined) out.enabled = !!patch.enabled;
    else if (cur.enabled === undefined) out.enabled = true; // declaring numbers turns it ON
    for (const [field, [min, max]] of Object.entries(lim)) {
      const rawv = patch[field];
      if (rawv === undefined || rawv === null || rawv === "") continue;
      const n = Number(rawv);
      if (!Number.isFinite(n) || n < min || n > max) return { ok: false, error: `${field} must be ${min}..${max}` };
      out[field] = n;
    }
    target[which] = out;
  }
  writeConfig(cfgFile, raw);
  const cfg = JSON.parse(JSON.stringify(raw));
  const projCtx = level === "project" ? key : level === "session" ? raw.email.sessions?.[key]?.project || null : null;
  const sessCtx = level === "session" ? key : null;
  const resolve = which === "ack" ? resolveAck : which === "progress" ? resolveProgress : which === "halted" ? resolveHalted : resolveImages;
  return { ok: true, level, key: key || null, [which]: resolve(cfg, projCtx, sessCtx), unset: !target[which] };
}
