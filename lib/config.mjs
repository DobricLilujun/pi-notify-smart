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

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");
export const CONFIG_PATH = process.env.PI_NOTIFY_CONFIG || path.join(ROOT, "config.json");
// isolation pour les tests (deuxieme instance pi-web, suite de tests) : rien ne touche l'etat reel
export const RUN_ROOT = process.env.PI_NOTIFY_RUN_ROOT || ROOT;
export const CARDS_DIR = process.env.PI_NOTIFY_CARDS_DIR || path.join(RUN_ROOT, "cards");
export const STATE_PATH = process.env.PI_NOTIFY_STATE || path.join(RUN_ROOT, "state.json");

const DEFAULTS = {
  language: "zh",
  llm: { provider: "auto", model: "auto", temperature: 0.2, timeoutMs: 90000 },
  sms: {
    enabled: true,
    endpoint: "https://smsapi.free-mobile.fr/sendmsg",
    user: "",
    pass: "",
    maxLength: 480,
    maxLengthZh: 240, // les CJK comptent en UCS-2 (70 car/SMS)
    pingMaxLength: 90,
    // "ping" = SMS court (la carte complete part par email) ; "card" = SMS long
    mode: "ping",
    includeLink: false, // lien web dans le SMS (utile seulement si le telephone est sur le meme LAN)
    // always = notifier aussi quand aucune decision n'est requise (le SMS est court)
    policy: "always",
  },
  email: {
    enabled: false,
    // all | decision_only | none
    policy: "all",
    from: "",
    to: "",
    host: "",
    port: 587,
    secure: false,
    user: "",
    pass: "",
    attachCardImage: false,
    inlineCard: false, // pas d'apercu image : le corps du mail EST la carte
    // routage sur 3 niveaux : session > project > global (comptes = droits de la boite emettrice)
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
    theme: "light", // light = texte sombre sur fond clair (lisible meme si le client mail vire les fonds)
    font: '"Avenir Next","Segoe UI",Roboto,"Helvetica Neue","Noto Sans CJK SC","PingFang SC",Arial,sans-serif',
  },
  notify: {
    oneEmailPerSession: true,
    perSessionCooldownSec: 90,
    reuseOpenQuestion: true, // une seule question ouverte par projet/session -> pas de relances en serie
  },
  web: {
    enabled: true,
    port: 8790,
    // base publiquement atteignable depuis le telephone (tunnel ou IP LAN); vide = auto LAN
    baseUrl: `http://${lanIp()}:8790`,
    adminToken: "",
    ttlMinutes: 240,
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
  if (e.PI_NOTIFY_LANGUAGE) cfg.language = e.PI_NOTIFY_LANGUAGE;
  if (e.PI_NOTIFY_WEB_PORT) cfg.web.port = Number(e.PI_NOTIFY_WEB_PORT);
  if (e.PI_NOTIFY_BASE_URL) cfg.web.baseUrl = e.PI_NOTIFY_BASE_URL;
  if (e.PI_NOTIFY_ADMIN_TOKEN) cfg.web.adminToken = e.PI_NOTIFY_ADMIN_TOKEN;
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
