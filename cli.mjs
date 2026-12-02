#!/usr/bin/env node
// CLI de test / fonctionnement autonome de pi-notify
//   node cli.mjs judge   '<json>'      jugement seul (rien n'est envoye)
//   node cli.mjs notify  '<json>'      jugement + envoi (SMS si decision, email)
//   node cli.mjs ask     '<json>'      question a l'humain avec boutons (SMS + email)
//   node cli.mjs channel '<json>'      test canal : {"channel":"sms|email|both","message":"..."}
//   node cli.mjs serve                 serveur de reponses standalone (liens des SMS/emails)
//   node cli.mjs pending                questions en attente + reponses non lues
//   node cli.mjs reply <qid> <texte>    repondre depuis la machine (equivalent du bouton)
//   node cli.mjs answers                reponses recues
//   node cli.mjs tunnel                 tunnel cloudflared (URL publique pour le lien SMS)
import { runNotify, askHuman, ensureServer, pendingQuestions, unreplied, claimReplies } from "./lib/core.mjs";
import { unrepliedFor, unrepliedUnowned } from "./lib/inbox.mjs";
import { sendSms, sendEmail } from "./lib/notify.mjs";
import { loadConfig } from "./lib/config.mjs";
import { getQuestion, recordReply, questionLink, baseUrl, TUNNEL_PATH, PAUSE_PATH, isPaused } from "./lib/inbox.mjs";
import { pollEmailReplies } from "./lib/imap.mjs";
import { resolveRoute, routeSummary, setProjectRoute, detectProjects, statusFor, setReceivers, muteLevel, removeReceiver, setSender, ensureAccount, listAccounts, parseFlags, ensureLevelsShape, describeSecret, setAuto, resolveAuto, autoTable, AUTO_MODE_NAMES } from "./lib/routes.mjs";
import { CONFIG_PATH, loadState, saveState } from "./lib/config.mjs";
import fs from "node:fs";
import * as require_routes from "./lib/routes.mjs";
import { spawn } from "node:child_process";

const mode = process.argv[2] || "judge";
const rest = process.argv.slice(3);

async function jsonArg() {
  const raw = rest[0];
  if (raw) return JSON.parse(raw);
  if (!process.stdin.isTTY) {
    const s = await new Promise((r) => {
      let d = "";
      process.stdin.on("data", (c) => (d += c));
      process.stdin.on("end", () => r(d));
    });
    if (s.trim()) return JSON.parse(s);
  }
  return {};
}

const show = (o) => console.log(JSON.stringify(o, null, 2));

async function readStdin() {
  if (process.stdin.isTTY) return "";
  let d = "";
  for await (const c of process.stdin) d += c;
  return d;
}
const require_basename = (p) => String(p).split("/").filter(Boolean).pop() || null;
async function readCreds(f) {
  if (!f["creds-stdin"]) return {};
  const raw = (await readStdin()).trim();
  if (!raw) return {};
  try {
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? o : {};
  } catch {
    console.error(JSON.stringify({ ok: false, error: "creds-stdin doit etre du JSON {}" }));
    process.exit(2);
  }
}
function validEmailsOrExit(x) {
  const { validEmails } = require_routes;
  const v = validEmails(x);
  if (!v.ok) {
    console.error(JSON.stringify({ ok: false, error: "adresses invalides", bad: v.bad, got: x }));
    process.exit(2);
  }
  return v.list;
}

switch (mode) {
  case "notify":
  case "judge": {
    const r = await runNotify(await jsonArg(), { dryRun: mode !== "notify" });
    const { card, ...t } = r;
    show({
      needs_human: t.needs_human,
      kind: t.kind,
      urgency: t.urgency,
      model: t.model,
      why: t.why,
      sms_text: t.sms_text,
      reply: t.reply,
      card_png: t.card_png,
      route: t.route,
      delivered: t.delivered,
      email_inline_image: t.email_inline_image,
      warning: t.warning,
      suppressed: t.suppressed,
      deliveries: t.deliveries,
    });
    break;
  }
  case "ask": {
    const r = await askHuman(await jsonArg(), {});
    show({ question_id: r.reply?.question_id, reply_url: r.reply?.reply_url, sms_text: r.sms_text, deliveries: r.deliveries });
    break;
  }
  case "channel": {
    const cfg = loadConfig();
    const input = await jsonArg();
    const ch = input.channel || "sms";
    const txt = input.message || `Test pi-notify ${new Date().toLocaleTimeString("en-GB")}`;
    if (ch !== "email") show(await sendSms(txt, cfg));
    if (ch !== "sms") show(await sendEmail({ subject: "[pi-notify] test", html: `<pre>${txt}</pre>`, text: txt }, cfg));
    break;
  }
  case "serve": {
    const cfg = loadConfig();
    const s = await ensureServer(cfg, true);
    if (!s || s.error) {
      console.error("serveur:", s?.error || "echec");
      break;
    }
    console.log(`pi-notify: http://0.0.0.0:${cfg.web.port}  (base: ${baseUrl(cfg)})`);
    console.log("pending questions:", pendingQuestions().length, "| reponses non lues:", unreplied().length);
    const pollSec = Math.max(15, cfg.email?.imap?.pollSec || 60);
    if (cfg.email?.imap?.enabled) {
      const tour = async () => {
        try {
          const r = await pollEmailReplies(loadConfig());
          const n = (r.found || []).length;
          if (n) console.log(`[poll] ${n} human reply(ies):`, r.found.map((f) => `#${f.questionId} "${String(f.answer).slice(0, 40)}"`).join(" | "));
        } catch (e) {
          console.log("[poll] error:", e.message);
        }
      };
      void tour();
      setInterval(tour, pollSec * 1000);
      console.log(`IMAP poll every ${pollSec}s (mailbox: ${cfg.email.imap.user || cfg.email.imap.host})`);
    }
    console.log("Ctrl+C pour quitter");
    await new Promise(() => {});
    break;
  }
  case "pause": {
    const a = rest[0] || "status";
    if (a === "on") fs.writeFileSync(PAUSE_PATH, new Date().toISOString());
    if (a === "off") fs.rmSync(PAUSE_PATH, { force: true });
    show({ paused: isPaused(), fichier: PAUSE_PATH });
    break;
  }
  case "route": {
    const sub = rest[0] || "list";
    if (sub === "list") {
      show(routeSummary(loadConfig()));
      break;
    }
    if (sub === "detect") {
      const cfg = loadConfig();
      const known = new Set(Object.keys(cfg.email?.projects || {}));
      const rows = detectProjects().map((p) => {
        const r = resolveRoute(cfg, p.project);
        return { project: p.project, cwd: p.cwd, explicite: known.has(p.project), from: r.from, to: r.to, compte: r.account };
      });
      show({ defaut: routeSummary(cfg).default, projets: rows });
      break;
    }
    const proj = rest[1];
    if (!proj) {
      console.error("usage: cli.mjs route list | set <projet> <from> <to[,to2,...]> [compte] | add <projet> <to[,to2]> | unset <projet>");
      process.exit(1);
    }
    if (sub === "unset") {
      setProjectRoute(CONFIG_PATH, proj, null);
      show({ ok: true, unset: proj });
      break;
    }
    const patch = {};
    if (sub === "add") patch.append = true;
    if (rest[2] && sub !== "add") patch.from = rest[2];
    if (sub === "add" && rest[2]) patch.to = rest[2].split(",").map((x) => x.trim()).filter(Boolean);
    if (sub === "set" && rest[3]) patch.to = rest[3].split(",").map((x) => x.trim()).filter(Boolean);
    if (sub === "set" && rest[4]) patch.account = rest[4];
    if (proj === "default") {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      const { toList } = await import("./lib/routes.mjs");
      if (patch.append) {
        raw.email.to = [...toList(raw.email.to), ...toList(patch.to)];
      } else {
        raw.email = { ...raw.email, ...patch };
      }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2));
      fs.chmodSync(CONFIG_PATH, 0o600);
    } else {
      setProjectRoute(CONFIG_PATH, proj, patch);
    }
    show({ ok: true, route: resolveRoute(loadConfig(), proj === "default" ? null : proj) });
    break;
  }
  case "prefs": {
    // pilote de /notify (extension) : tout passe par la, pour que CLI/Web/MCP partagent la meme ecriture
    const sub = rest[0] || "status";
    const f = parseFlags(rest.slice(1));
    const level = f.level || "session";
    const key = f.key || (level === "session" ? f.session : level === "project" ? f.project : null);
    const showRoute = () => show({ ok: true, status: statusFor(loadConfig(), { project: f.project || null, sessionId: f.session || key || null, cwd: f.cwd || null }) });

    if (sub === "status") {
      if (f.session || f.project || f.cwd) {
        show({ ok: true, status: statusFor(loadConfig(), { project: f.project || (f.cwd ? require_basename(f.cwd) : null), sessionId: f.session || null, cwd: f.cwd || null }) });
        break;
      }
      show({ ok: true, routes: routeSummary(loadConfig()) });
      break;
    }
    if (sub === "migrate") {
      show({ ok: true, migrated: ensureLevelsShape(CONFIG_PATH) });
      break;
    }
    if (sub === "accounts") {
      show({ ok: true, accounts: listAccounts(loadConfig()) });
      break;
    }
    if (sub === "account") {
      const name = f._[0] || f.name;
      const creds = f["creds-stdin"] ? JSON.parse(await readStdin()) : {};
      const r = ensureAccount(CONFIG_PATH, name, {
        label: f.label,
        smtp: { host: f["smtp-host"], port: f["smtp-port"], secure: f["smtp-secure"] === "true" ? true : f["smtp-secure"] === "false" ? false : undefined, user: f["smtp-user"] },
        imap: f["imap-host"] || creds.imapPass ? { host: f["imap-host"], port: f["imap-port"], secure: f["imap-secure"] === "false" ? false : true, user: f["imap-user"], mailbox: f.mailbox } : undefined,
        pass: creds.smtpPass || f["pass-file"] || f["pass-env"] ? creds.smtpPass || (f["pass-file"] ? fs.readFileSync(f["pass-file"], "utf8").trim() : undefined) || `env:${f["pass-env"]}` : undefined,
        imapPass: creds.imapPass,
      });
      show(r);
      break;
    }
    if (sub === "set-sender") {
      const creds = await readCreds(f);
      const r = setSender(CONFIG_PATH, level, key, {
        from: f.from || f._[0] || null,
        account: f.account || null,
        label: f.label,
        smtp: f["smtp-host"] || creds.smtpPass ? { host: f["smtp-host"], port: f["smtp-port"], secure: f["smtp-secure"] === "true" ? true : f["smtp-secure"] === "false" ? false : undefined, user: f["smtp-user"] } : undefined,
        imap: f["imap-host"] || creds.imapPass ? { host: f["imap-host"], port: f["imap-port"], secure: f["imap-secure"] === "false" ? false : true, user: f["imap-user"], mailbox: f.mailbox } : undefined,
        pass: creds.smtpPass,
        imapPass: creds.imapPass,
      });
      show(r);
      break;
    }
    if (sub === "stop" || sub === "live") {
      show({ ok: true, ...muteLevel(CONFIG_PATH, level, key, sub === "stop") });
      break;
    }
    if (sub === "unset") {
      show(setReceivers(CONFIG_PATH, level, key, null));
      break;
    }
    if (sub === "remove") {
      show(removeReceiver(CONFIG_PATH, level, key, f.to || f._[0]));
      break;
    }
    if (sub === "set" || sub === "add") {
      const v = validEmailsOrExit(f.to || f._[0]);
      show(setReceivers(CONFIG_PATH, level, key, { to: v, append: sub === "add", ...(f.project || f.cwd ? { meta: { project: f.project || null, cwd: f.cwd || null, label: f.label || null, at: Date.now() } } : {}) }));
      break;
    }
    if (sub === "auto") {
      const mode = f.mode || f._[0] || null;
      if (!mode || mode === "get" || mode === "status") {
        show({ ok: true, auto: resolveAuto(loadConfig(), level === "project" ? key : f.project || null, level === "session" ? key : f.session || null), table: autoTable(), modes: AUTO_MODE_NAMES });
        break;
      }
      const value = f["min-sec"] ? { minSec: Number(f["min-sec"]), minTools: Number(f["min-tools"] || 0) } : mode;
      show(setAuto(CONFIG_PATH, level, key, value));
      break;
    }
    if (sub === "test") {
      const r = await runNotify({ project: f.project || "pi-notify", session_id: f.session || null, status: "done", task_goal: "Test des reglages de notification", result: f.msg || "Si tu lis ce mail, le routage fonctionne pour ce niveau.", output: f.msg || "Test du routage pi-notify (session/project/global).", force: true }, {});
      show({ delivered: r.delivered, route: r.route, suppressed: r.suppressed, deliveries: r.deliveries, reply: r.reply });
      break;
    }
    console.error("usage: cli.mjs prefs status|set|add|remove|stop|live|unset|set-sender|account|accounts|auto|test|migrate [--level session|project|global] [--key ID] [--to a@x,b@x] [--from 'Pi <a@x>'] [--account N] [--smtp-host H --smtp-port P --smtp-user U] [--imap-host H --imap-user U] [--creds-stdin]\n  auto: prefs auto [light|medium|heavy|off|<secondes>] [--min-sec N --min-tools M]");
    process.exit(1);
  }
  case "pending":
    show({ base: baseUrl(loadConfig()), pending: pendingQuestions().map((q) => ({ id: q.id, project: q.project, question: q.question, options: q.options, link: questionLink(q, baseUrl(loadConfig())), expires: new Date(q.expires).toISOString() })) });
    break;
  case "check-email":
    show(await pollEmailReplies(loadConfig()));
    break;
  case "answers": {
    const l = unreplied();
    show(l);
    // ne consomme QUE sur demande explicite (--claim) : sinon la reponse n'est jamais injectee
    if (rest[0] === "--claim" && l.length) claimReplies(l.map((r) => r.id));
    break;
  }
  case "sessions": {
    const st = loadState();
    const now = Date.now();
    const rows = Object.entries(st.sessions || {})
      .map(([id, v]) => ({ session: id, project: v.project, cwd: v.cwd, vu_il_y_a: Math.round((now - v.ts) / 1000) + "s", vivant: now - v.ts < 120_000 }))
      .sort((a, b) => (a.vivant === b.vivant ? a.project.localeCompare(b.project) : a.vivant ? -1 : 1));
    show({ surveillees: rows.filter((r) => r.vivant).length, total: rows.length, sessions: rows });
    break;
  }
  case "replies": {
    // reponses a injecter : celles de la session + les orphelines du meme projet
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") flags.session = rest[++i];
      else if (rest[i] === "--project") flags.project = rest[++i];
      else if (rest[i] === "--cwd") flags.cwd = rest[++i];
      else if (rest[i] === "--claim") flags.claim = true;
    }
    if (flags.session) {
      // battement de coeur : prouve que cette session est bien surveillee (visible dans `route`/page reglages)
      const st = loadState();
      st.sessions = st.sessions || {};
      st.sessions[flags.session] = { project: flags.project || null, cwd: flags.cwd || null, ts: Date.now() };
      saveState(st);
    }
    const mine = flags.session ? unrepliedFor(flags.session) : [];
    const unowned = unrepliedUnowned().filter((r) => (r.project || "") === (flags.project || ""));
    const seen = new Set();
    const list = [...mine, ...unowned].filter((r) => !seen.has(r.id) && seen.add(r.id));
    if (flags.claim && list.length) claimReplies(list.map((r) => r.id));
    show(list);
    break;
  }
  case "claim": {
    const ids = rest.filter((x) => /^r[a-z0-9]+$/i.test(x));
    show({ claimed: claimReplies(ids) });
    break;
  }
  case "reply": {
    const q = getQuestion(rest[0]);
    if (!q) {
      console.error("unknown question:", rest[0]);
      process.exit(1);
    }
    show(recordReply(q.id, q.token, rest.slice(1).join(" ") || "?", "cli"));
    break;
  }
  case "tunnel": {
    const cfg = loadConfig();
    await ensureServer(cfg);
    const bin = process.env.CLOUDFLARED_BIN || (fs.existsSync(`${process.env.HOME}/.local/bin/cloudflared`) ? `${process.env.HOME}/.local/bin/cloudflared` : "cloudflared");
    const p = spawn(bin, ["tunnel", "--url", `http://localhost:${cfg.web.port}`, "--no-autoupdate"], { stdio: ["ignore", "pipe", "pipe"] });
    let url = null;
    const onData = (b) => {
      const s = b.toString();
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(s);
      if (m && !url) {
        url = m[0];
        fs.writeFileSync(TUNNEL_PATH, JSON.stringify({ url, startedAt: Date.now(), port: cfg.web.port }, null, 2));
        console.log("URL publique:", url);
        console.log("ecrite dans tunnel.json -> les liens SMS/emails utiliseront cette base");
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("exit", (c) => {
      console.error("tunnel arrete (code", c, ")");
      fs.unlinkSync(TUNNEL_PATH);
      process.exit(0);
    });
    await new Promise(() => {});
    break;
  }
  default:
    console.error("mode inconnu:", mode);
    process.exit(1);
}
