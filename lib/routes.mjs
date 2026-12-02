import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readSecret, storeSecret, dropSecret, describeSecret, addrOf, sameAddr, secretRef } from "./secrets.mjs";

/**
 * Routage pi-notify sur TROIS NIVEAUX, du plus specifique au plus general :
 *
 *   session  ->  config.email.sessions[<id de session Pi>]   (=/notify <email>)
 *   project  ->  config.email.projects[<nom du projet>]      (=/notify project <email>)
 *   global   ->  config.email.global                         (=/notify global <email>)
 *
 * Chaque niveau porte : { enabled, to:[...], from, account, smtp:{}, imap:{} }.
 * Regles :
 *  - le premier niveau TROUVE gagne (la session ecrase le projet, qui ecrase le global) ;
 *  - un niveau avec enabled:false = "muet" explicite : il ne tombe PAS sur le niveau inferieur ;
 *  - AUCUN niveau actif => personne n'est notifie (opt-in exige par l'humain) ;
 *  - l'emetteur (`from`) peut changer par niveau, mais SEULEMENT vers une boite dont on possede
 *    les droits : l'adresse doit etre exactement l'utilisateur SMTP authentifie du compte utilise,
 *    et ce compte doit avoir son mot de passe. Toute autre adresse est REFUSEE (anti-usurpation).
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

/** Migration : cree email.global (désactivé) a partir de l'ancien `email.to`. */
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

/** Credentiels d'un compte nomme (smtp/imap), refs de secret resolues. */
export function accountCreds(cfg, name) {
  const a = name ? (cfg.email?.accounts || {})[name] : null;
  if (!a) return null;
  const map = (o, defPort, defSecure) =>
    o
      ? {
          host: o.host || null,
          port: o.port || defPort,
          secure: o.secure ?? defSecure,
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
  // Le mot de passe doit appartenir AU compte utilise : jamais de pret du mot de passe global
  // pour une autre boite (anti-usurpation), sauf si c'est exactement la meme adresse.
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
  };
  const gi = e.imap || {};
  const im = level?.imap || {};
  const imap = {
    enabled: im.enabled ?? acc?.imap?.enabled ?? gi.enabled ?? false,
    host: im.host || acc?.imap?.host || gi.host,
    port: im.port || acc?.imap?.port || gi.port || 993,
    secure: im.secure ?? acc?.imap?.secure ?? gi.secure ?? true,
    user: im.user || acc?.imap?.user || gi.user,
    pass: im.passRef ? readSecret(im.passRef) : im.pass || acc?.imap?.pass || readSecret(gi.passRef) || gi.pass,
    mailbox: im.mailbox || acc?.imap?.mailbox || gi.mailbox || "INBOX",
  };
  return { smtp, imap };
}

/* ------------------- intensite de la notification automatique -------------------
   light  : seulement les tours longs (>= 180 s)
   medium : comportement par defaut (>= 90 s ET >= 3 appels d'outils), reglable par env
   heavy  : a chaque tour termine
   off    : aucune notification automatique (le /notify test manuel fonctionne toujours)
   Le reglage vit sur CHAQUE niveau (session/project/global) et se resout dans le meme ordre. */

export const AUTO_MODE_NAMES = ["light", "medium", "heavy", "off"];

const autoBase = () => ({
  minSec: Number(process.env.PI_NOTIFY_AUTO_MIN_SEC ?? 90),
  minTools: Number(process.env.PI_NOTIFY_AUTO_MIN_TOOLS ?? 3),
});

export function autoTable() {
  const b = autoBase();
  return { light: { minSec: 180, minTools: 0 }, medium: b, heavy: { minSec: 0, minTools: 0 }, off: null };
}

/** Mode auto effectif pour (projet, session) : session > project > global > defaut. */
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

/** Regler seulement l'intensite d'un niveau (sans toucher aux destinataires ni au muet). */
export function setAuto(cfgFile, level, key, value) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `niveau inconnu: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `cle requise pour le niveau ${level}` };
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
    if (!numeric(value.minSec) && !numeric(value.minTools)) return { ok: false, error: "reglage fin : il faut --min-sec et/ou --min-tools (nombres >= 0)" };
    const b = autoBase();
    target.auto = { minSec: numeric(value.minSec) ? Number(value.minSec) : b.minSec, minTools: numeric(value.minTools) ? Number(value.minTools) : b.minTools };
  } else if (/^\d+$/.test(String(value))) target.auto = { minSec: Number(value), minTools: 0 };
  else return { ok: false, error: `mode inconnu: ${value} (light | medium | heavy | off | une duree en secondes | --min-sec/--min-tools)` };
  writeConfig(cfgFile, raw);
  const cfg = JSON.parse(JSON.stringify(raw));
  return { ok: true, level, key: key || null, auto: resolveAuto(cfg, level === "project" ? key : null, level === "session" ? key : null) };
}

/** Route effective pour (projet, session), avec la chaine des niveaux pour `/notify status`. */
export function resolveRoute(cfg, project = null, sessionId = null) {
  const e = cfg.email || {};
  const chain = [
    { level: "session", key: sessionId || null, rule: levelEntry(cfg, "session", sessionId) },
    { level: "project", key: project || null, rule: levelEntry(cfg, "project", project) },
    { level: "global", key: null, rule: levelEntry(cfg, "global", null) },
  ].filter((s) => s.rule || s.level === "global");

  // Une regle ne "participe" au routage que si elle porte des destinataires ou un muet explicite.
  // Une regle qui ne porte que `auto` ou que l'emetteur ne doit pas faire taire le niveau inferieur.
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
      hint: "aucun destinataire : /notify <email> (cette session) | /notify project <email> | /notify global <email>",
    };
  }

  const rule = winner?.rule || e.global || { enabled: true, to: legacyTo };
  const scope = winner?.level || "global";
  // emetteur/compte : le niveau le plus specifique qui les declare (la regle peut etre plus haut)
  const fromLevel = chain.find((x) => x.rule?.from) || null;
  const attr = fromLevel?.rule || rule;
  const account = attr.account ?? rule.account ?? (scope === "global" ? e.global?.account || null : null) ?? null;
  const acc = accountCreds(cfg, account);
  const { smtp, imap } = mergeCreds(cfg, attr, acc);

  const to = toList(rule.to ?? (scope === "global" ? legacyTo : []));
  const enabled = rule.enabled !== false;

  // emetteur : niveau -> compte -> global, avec garde-fou anti-usurpation
  const fromCandidate = attr.from || acc?.smtp?.user || e.from || smtp.user || null;
  let from = e.from || fromCandidate;
  let senderError = null;
  if (attr.from) {
    const want = addrOf(attr.from);
    const auth = addrOf(smtp.user);
    if (smtp.needs_password) {
      senderError = `compte "${account || "sans nom"}" sans mot de passe pour ${auth} : /notify set-sender ${attr.from} --account ${account || "<compte>"} --with-creds (ou regle le compte dans la page reglages)`;
      from = e.from || smtp.user;
    } else if (!auth || want !== auth) {
      senderError = `emetteur refuse: ${want} != compte SMTP authentifie (${auth || "aucun"}). Utilise /notify set-sender <email> --account <compte> avec les droits de cette boite.`;
      from = e.from || smtp.user;
    } else {
      from = attr.from; // nom d'affichage + adresse autorises
    }
  }

  const hint =
    enabled && to.length > 0
      ? null
      : enabled
        ? `niveau ${scope} sans destinataire : /notify <email> | /notify ${scope} <email>`
        : `niveau ${scope} MUET (/notify stop) : reactive avec /notify <email> ou /notify ${scope === "global" ? "global" : scope} <email>`;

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
    levels: chain.map((s) => ({
      level: s.level,
      key: s.key,
      present: !!s.rule,
      auto: s.rule?.auto ?? null,
      enabled: s.rule ? s.rule.enabled !== false : scope === "global" && !s.rule ? globalOn : false,
      to: toList(s.rule?.to ?? (s.level === "global" && !s.rule ? legacyTo : [])),
      from: s.rule?.from || null,
      account: s.rule?.account || null,
      wins: s.level === scope,
    })),
  };
}

export function routeKey(imap) {
  return `${imap.host}:${imap.port || 993}:${imap.user}:${imap.mailbox || "INBOX"}`;
}

/** Toutes les boites a surveiller (tous niveaux + comptes), avec les expediteurs acceptes. */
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

/* ------------------- ecriture des regles (CLI / /notify / page web) ------------------- */

function normRule(patch, cur = {}) {
  const out = { ...cur, ...patch };
  if ("to" in patch) out.to = toList(patch.to);
  if (patch.append === true && "to" in patch) out.to = [...toList(cur.to), ...toList(patch.to)];
  if (patch.remove === true && "to" in patch) out.to = toList(cur.to).filter((a) => !toList(patch.to).includes(a));
  delete out.append;
  delete out.remove;
  delete out.meta; // meta n'a de sens qu'au niveau session
  if (patch.account === "") delete out.account;
  return out;
}

export function setReceivers(cfgFile, level, key, patch) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `niveau inconnu: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `cle requise pour le niveau ${level}` };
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

/** Mutiser un niveau (enabled:false) = /notify stop */
export function muteLevel(cfgFile, level, key, mute = true) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `niveau inconnu: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `cle requise pour le niveau ${level}` };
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
 * Creer/mettre a jour un COMPTE d'emission = les permissions de la boite emettrice.
 * patch = { label, smtp:{host,port,secure,user}, imap:{host,port,secure,user,mailbox},
 *           pass|passRef, imapPass|imapPassRef, clearPass }
 * Un mot de passe en clair est aussitot ecrit dans un fichier 0600 ; jamais dans config.json.
 */
export function ensureAccount(cfgFile, name, patch) {
  const raw0 = String(name || "").trim();
  if (raw0.includes("@")) return { ok: false, error: `nom de compte invalide: "${raw0}" (ce nom ressemble a une adresse email ; un nom de compte est un identifiant court, ex gmail-these)` };
  const clean = raw0.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,39}$/.test(clean)) return { ok: false, error: "nom de compte invalide (lettres/chiffres/.-_ , 2 a 40 caracteres)" };
  const badHost = (o) => o && o.host != null && o.host !== "" && !/^[A-Za-z0-9._:-]+$/.test(String(o.host));
  if (badHost(patch.smtp) || badHost(patch.imap)) return { ok: false, error: "nom d'hote SMTP/IMAP invalide" };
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
    for (const k of ["host", "port", "secure", "user", "mailbox"]) if (p[k] !== undefined && p[k] !== "") out[k] = p[k];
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
    label: "compte global",
    smtp: { host: e.host || null, port: e.port ?? null, secure: e.secure ?? null, user: e.user || null, secret: describeSecret(e.passRef || e.pass) },
    imap: { host: e.imap?.host || null, port: e.imap?.port ?? null, secure: e.imap?.secure ?? null, user: e.imap?.user || null, mailbox: e.imap?.mailbox || "INBOX", secret: describeSecret(e.imap?.passRef || e.imap?.pass) },
  });
  return out;
}

/**
 * Changer l'emetteur d'un niveau et brancher le compte qui detient les droits.
 * Anti-usurpation : l'adresse emettrice doit etre l'utilisateur SMTP authentifie de ce compte.
 */
export function setSender(cfgFile, level, key, patch) {
  if (!["session", "project", "global"].includes(level)) return { ok: false, error: `niveau inconnu: ${level}` };
  if (level !== "global" && !key) return { ok: false, error: `cle requise pour le niveau ${level}` };
  ensureLevelsShape(cfgFile);

  // 0) coherence immediate demandee par l'appelant
  if (patch.from && patch.smtp?.user && !sameAddr(patch.from, patch.smtp.user)) {
    return { ok: false, error: `emetteur refuse: l'adresse demandee (${addrOf(patch.from)}) n'est pas l'utilisateur SMTP de ce compte (${addrOf(patch.smtp.user)}). L'emetteur doit etre une boite dont on possede les droits.`, tried_from: patch.from };
  }
  if (patch.from && !patch.account && !patch.smtp) {
    const chk = readRaw(cfgFile);
    const guser = chk.email?.user || chk.email?.from || "";
    if (!sameAddr(patch.from, guser)) {
      return {
        ok: false,
        error: `emetteur refuse: ${addrOf(patch.from)} != compte SMTP authentifie (${addrOf(guser) || "aucun"}). Cree d'abord un compte pour cette boite : /notify set-sender ${patch.from} --account <nom> --with-creds`,
        tried_from: patch.from,
      };
    }
  }

  // 1) creer/mettre a jour le compte porteur des droits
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

  // 2) poser from/account sur le niveau (relecture : ensureAccount a ecrit le fichier)
  const raw = readRaw(cfgFile);
  raw.email = raw.email || {};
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

  // 3) garde-fou final sur la config telle qu'ecrite
  const r = resolveRoute(JSON.parse(JSON.stringify(raw)), level === "project" ? key : patch?.project || null, level === "session" ? key : null);
  if (r.senderError) {
    return {
      ok: false,
      error: r.senderError,
      tried_from: patch.from || null,
      needs: "un compte dont smtp.user == l'adresse demandee (avec mot de passe SMTP), ou enlever --from",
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
    note: "ordre: session > project > global. Un niveau enabled:false = muet. Sans regle active, personne n'est notifie. L'emetteur doit etre une boite dont on possede les droits (compte + mot de passe).",
  };
}

/** Compat : ancien nom utilise par d'anciens appels. */
export function setProjectRoute(cfgFile, project, patch) {
  const r = setReceivers(cfgFile, "project", project, patch);
  return r.ok ? r.rule || null : r;
}

/* ------------------- decouverte des projets + reglages MCP (settings pi-web) ------------------- */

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

/** Reglages fournis par l'environnement du child MCP (reglable dans Settings>MCP de pi-web). */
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

  // compte d'emission defini par l'env : le mot de passe reste dans l'env (ref env:), jamais en clair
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
 * Repercuter l'env du child MCP dans le fichier de config (source unique CLI/service/MCP).
 *
 * Opt-in STRICT (sans reglage explicite, personne n'est notifie) :
 *  - PI_NOTIFY_DEFAULT_TO seul        -> SUGGESTION seulement (global.to), reste desactive ;
 *  - PI_NOTIFY_PROJECT=... ou PI_NOTIFY_LEVEL=project -> regle PROJET activee (choix explicite) ;
 *  - PI_NOTIFY_LEVEL=global                             -> niveau GLOBAL active (choix explicite).
 * Les comptes (droits SMTP/IMAP) sont enregistres dans tous les cas : credentials, pas opt-in.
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
  // relecture OBLIGATOIRE : ensureAccount a ecrit le fichier, ne pas ecraser ce compte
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
      console.error(`pi-notify: emetteur ignoré (${d.from}) : ${t.senderError}`);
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
    raw.email.projects[projKey] = next; // ecrit AVANT le controle emetteur (le compte doit etre visible)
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
    // suggestion seule : rien n'est notifie tant que l'humain n'a pas active (UI, /notify ou LEVEL)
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
