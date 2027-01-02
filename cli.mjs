#!/usr/bin/env node
// test / standalone CLI for pi-notify
//   node cli.mjs judge   '<json>'      judgement only (nothing is sent)
//   node cli.mjs notify  '<json>'      judgement + delivery (email, and SMS when a decision is needed)
//   node cli.mjs ask     '<json>'      ask the human a question (email/SMS)
//   node cli.mjs channel '<json>'      channel test: {"channel":"sms|email|both","message":"..."}
//   node cli.mjs serve                 standalone reply server (links used by emails/SMS)
//   node cli.mjs pending                pending questions + unread replies
//   node cli.mjs close <qid>|--session --project [--reason]   close card(s) without recording a reply
//   node cli.mjs remind [--session SID] [--project P]         send due reminder emails (notify.reminder)
//   node cli.mjs beat --session SID [--project P] [--turn ID] [--step TXT] [--start|--end] [--reply TXT] [--error MSG]
//   node cli.mjs prefs reminder [--max N] [--every M] [--on|--off|--unset] [--level …]   reminders per level
//   node cli.mjs thread list|show <qid>|close [--session SID] [--project P]   cards are threads: reply #2+ = append
//   node cli.mjs timeline status|index [--summarize] [--limit N]|show <sessionId>|turn <json>   session timeline
//   node cli.mjs reply <qid> <text>     answer from the machine (same as the button)
//   node cli.mjs answers                replies received
//   node cli.mjs tunnel                 cloudflared tunnel (public URL for the reply link)
import { runNotify, askHuman, ensureServer, pendingQuestions, unreplied, claimReplies, runReminders, updateBeat, runProgressScan, runHaltedScan, requestSecret, watchSecretAnswer, waitForSecretAnswer, requestBlocked, resolveBlocked, runSecretHousekeeping } from "./lib/core.mjs";
import { pendingSecretRequests, takeDeliveredSecret, cancelSecret, redactSecrets, getSecretRequest } from "./lib/vault.mjs";
import { unrepliedFor, unrepliedUnowned } from "./lib/inbox.mjs";
import { sendSms, sendEmail, sendReplyAck } from "./lib/notify.mjs";
import { loadConfig } from "./lib/config.mjs";
import { getQuestion, recordReply, questionLink, baseUrl, TUNNEL_PATH, PAUSE_PATH, isPaused, closeQuestion, closeOpenQuestions, openThreads, repliesFor, threadOpen, pendingQuestions as inboxPending, dedupeReplies as inboxDedupe, recoverableState, adoptProjectCards } from "./lib/inbox.mjs";
import { wakeSession, runWakeScan, scheduleWake, resolveWakeConfig } from "./lib/wake.mjs";
import { registerAgent, agentRegistry, AGENTS_PATH } from "./lib/agents.mjs";
import { runWatchScan, watchStatus, inspectSession, resolveWatch } from "./lib/agentwatch.mjs";
import { pollEmailReplies } from "./lib/imap.mjs";
import { resolveRoute, routeSummary, setProjectRoute, detectProjects, statusFor, setReceivers, muteLevel, removeReceiver, setSender, ensureAccount, listAccounts, parseFlags, ensureLevelsShape, describeSecret, setAuto, resolveAuto, autoTable, AUTO_MODE_NAMES, watchedMailboxes, setReminder, resolveReminder, REMINDER_LIMITS, setNotifyPref, resolveAck, resolveProgress, resolveHalted, resolveImages, NOTIFY_PREF_LIMITS, setTtl, forgetAccount } from "./lib/routes.mjs";
import { CONFIG_PATH, loadState, saveState } from "./lib/config.mjs";
import { describeStore, writeStorePointer, PACKAGE_ROOT, POINTER_PATH, STORE_SOURCE, RUN_ROOT, SECRETS_DIR } from "./lib/store.mjs";
import fs from "node:fs";
import path from "node:path";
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

// copy one store into another (used by `store migrate`): never overwrites unless --force
function copyStoreTree(fromDir, toDir, { force = false } = {}) {
  const out = { copied: [], skipped: [], missing: [] };
  if (!fs.existsSync(fromDir)) {
    out.missing.push(fromDir);
    return out;
  }
  fs.mkdirSync(toDir, { recursive: true });
  for (const name of fs.readdirSync(fromDir)) {
    const src = path.join(fromDir, name);
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      const nested = copyStoreTree(src, path.join(toDir, name), { force });
      out.copied.push(...nested.copied.map((x) => path.join(name, x)));
      out.skipped.push(...nested.skipped.map((x) => path.join(name, x)));
      continue;
    }
    if (!st.isFile()) continue;
    const dst = path.join(toDir, name);
    if (fs.existsSync(dst) && !force) {
      out.skipped.push(name);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    try {
      fs.chmodSync(dst, st.mode & 0o777);
    } catch {}
    out.copied.push(name);
  }
  return out;
}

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
    console.error(JSON.stringify({ ok: false, error: "creds-stdin must be a JSON {}" }));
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
    // debug: `notify '<json>' --llm-out /tmp/judge.json` records what the judge actually did
    const llmOut = process.argv.includes("--llm-out") ? process.argv[process.argv.indexOf("--llm-out") + 1] : null;
    if (llmOut) {
      fs.mkdirSync(path.dirname(path.resolve(llmOut)), { recursive: true });
      fs.writeFileSync(
        llmOut,
        JSON.stringify(
          { at: new Date().toISOString(), judge: r.judge, suggested_reply: r.reply?.suggested_reply ?? r.card?.autoReply ?? null, question: r.reply?.question ?? r.card?.question ?? null, degraded_note: r.card?.degradedReason ?? null },
          null,
          2,
        ),
      );
    }
    const { card, ...t } = r;
    show({
      judge: t.judge,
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
    // route it like a real notification: the SMTP password is a secret reference and is only
    // resolved by the router, so a raw loadConfig() would send without credentials
    const { resolveRoute } = await import("./lib/routes.mjs");
    const route = resolveRoute(cfg, input.project || null, input.session_id || null);
    if (ch !== "email") show(await sendSms(txt, cfg));
    if (ch !== "sms")
      show(
        await sendEmail(
          {
            subject: input.subject || "[pi-notify-smart] channel check",
            html: (await import("./lib/markdown.mjs")).renderMarkdown(txt),
            text: txt,
            files: (input.files || []).map((f) => path.resolve(f)),
          },
          cfg,
          route,
        ),
      );
    break;
  }
  case "mcp": {
    // `pi-notify-smart mcp` is what ~/.pi/agent/mcp.json runs after an npm install
    await import("./server.mjs");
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
    // the mailboxes to watch come from the ROUTING (any level may declare an IMAP mailbox),
    // not from the legacy global email.imap block alone
    const boxes = watchedMailboxes(cfg);
    if (boxes.length) {
      const tick = async () => {
        try {
          const r = await pollEmailReplies(loadConfig());
          const real = (r.found || []).filter((f) => f.ok || f.mode === "close");
          if (r.ignoredAutomated) console.log(`[poll] ignored ${r.ignoredAutomated} automated notification(s)`);
          if (real.length) {
            console.log(`[poll] ${real.length} human reply(ies):`, real.map((f) => `#${f.questionId}`).join(" | "));
            for (const f of real) {
              if (!f.ok) continue;
              const q = getQuestion(f.questionId);
              if (q?.sessionId) scheduleWake(q.sessionId);
            }
          }
        } catch (e) {
          console.log("[poll] error:", e.message);
        }
      };
      void tick();
      setInterval(tick, pollSec * 1000);
      console.log(`IMAP poll every ${pollSec}s (${boxes.length} mailbox(es): ${boxes.map((b) => b.imap.user || b.imap.host).join(", ")})`);
    } else {
      console.log("IMAP poll disabled: no reply mailbox configured (set one with /pi-notify-smart setup or set-sender --imap-host ...)");
    }
    // reminder scan for ALL open cards (covers sessions that closed in the meantime)
    const REM = cfg.notify?.reminder || {};
    if (REM.enabled !== false) {
      const scan = async () => {
        try {
          const r = await runReminders({});
          if (r.sent?.length) console.log(`[remind] ${r.sent.length} reminder(s):`, r.sent.map((s) => `#${s.question_id} ${s.reminder}${s.ok ? "" : " FAILED: " + s.error}`).join(" | "));
        } catch (e) {
          console.log("[remind] error:", e.message);
        }
      };
      void scan();
      setInterval(scan, 300_000);
      console.log(`reminder scan every 5min (default every ${REM.intervalMin ?? 30}min, ${Math.max(0, (REM.maxTotal ?? 5) - 1)} reminders/card; per level: prefs reminder --level … --max N)`);
    }
    // heartbeat scan every 60s for running turns (Ongoing progress cards + Interrupted alerts)
    const PROG = cfg.notify?.progress || {};
    const HALT = cfg.notify?.halted || {};
    const watchSkipped = new Set(); // one log line per distinct reason, not one per minute
    const wakeWarned = new Set(); // one line per stuck reply, not one per minute
    const beatScan = async () => {
      try {
        const r = await runProgressScan({});
        if (r.sent?.length) {
          console.log(
            `[progress] ${r.sent.length} card(s):`,
            r.sent.map((s) => `${s.project}/${s.sessionId} #${s.progress}${s.ok ? "" : " FAILED: " + s.error}`).join(" | "),
          );
        }
      } catch (e) {
        console.log("[progress] error:", e.message);
      }
      try {
        const h = await runHaltedScan({});
        if (h.sent?.length) {
          console.log(
            `[halted] ${h.sent.length} alert(s):`,
            h.sent.map((s) => `${s.project}/${s.sessionId} (${s.reason})${s.ok ? "" : " FAILED: " + s.error}`).join(" | "),
          );
        }
      } catch (e) {
        console.log("[halted] error:", e.message);
      }
      try {
        const aw = await runWatchScan({});
        if (aw.cards?.length || aw.resumes?.length) {
          console.log(
            `[watch] ${aw.cards?.length || 0} card(s)${aw.resumes?.length ? `, ${aw.resumes.length} restart(s)` : ""}:`,
            [...(aw.cards || []).map((c) => `${c.agent}/${c.session} ${c.state}${c.ok ? "" : " FAILED: " + (c.skipped || c.error)}`), ...(aw.resumes || []).map((r) => `${r.agent} restart ${r.ran ? "ok" : "skipped: " + (r.skipped || r.output)}`)].join(" | "),
          );
        }
        // one line per distinct reason, not one per scan (and "watch disabled" is normal)
        for (const sk of aw.skipped || []) {
          if (!sk.agent || /watch disabled/.test(sk.reason || "")) continue;
          const line = `[watch] skip: ${sk.agent} - ${sk.reason}`;
          if (watchSkipped.has(line)) continue;
          watchSkipped.add(line);
          console.log(line);
        }
      } catch (e) {
        console.log("[watch] error:", e.message);
      }
      try {
        runSecretHousekeeping(); // expired 🔐 windows and their ciphertext must not pile up
        const w = await runWakeScan({});
        if (w.woken?.length) {
          console.log(
            `[wake] ${w.woken.length} session(s):`,
            w.woken.map((x) => `${x.sessionId}${x.how && x.how !== "card" ? ` (${x.how})` : ""} ${x.ok ? "ok" : "FAILED: " + (x.error || x.skipped)}`).join(" | "),
          );
        }
        // a reply nobody can be delivered to is the one skip worth shouting about (logged once each)
        for (const sk of w.skipped || []) {
          if (!/no session to wake/.test(sk.reason || "")) continue;
          if (wakeWarned.has(sk.reply)) continue;
          wakeWarned.add(sk.reply);
          console.log(`[wake] skip: reply ${sk.reply} (card ${sk.card}, project ${sk.project}) - ${sk.reason}`);
        }
      } catch (e) {
        console.log("[wake] error:", e.message);
      }
    };
    void beatScan();
    setInterval(beatScan, 60_000);
    const WAKE = resolveWakeConfig(cfg);
    console.log(
      `heartbeat scan every 60s (progress: first ${PROG.firstMin ?? 15}m, every ${PROG.everyMin ?? 15}m, max ${PROG.maxCards ?? 4}; halted: after ${HALT.afterMin ?? 4}m; wake: ${WAKE.enabled ? `after ${WAKE.delaySec}s -> ${WAKE.piWebUrl}` : "off"})`,
    );
    // Remember where this store lives: a terminal that forgot PI_NOTIFY_* then still finds the
    // same data instead of quietly creating a second store inside the npm package folder.
    const ptr = writeStorePointer();
    console.log(ptr.ok ? `store pointer: ${ptr.pointer} -> ${ptr.wrote.config}` : `store pointer: ${ptr.reason}`);
    console.log("Ctrl+C to quit");
    await new Promise(() => {});
    break;
  }
  case "pages": {
    // where to look at everything in a browser (the slash command /pi-notify-smart web prints these)
    const base = baseUrl(loadConfig());
    show({ base, settings: `${base}/settings`, timeline: `${base}/timeline`, pending: pendingQuestions().map((q) => ({ id: q.id, project: q.project, url: questionLink(q, base) })) });
    break;
  }
  case "pause": {
    const a = rest[0] || "status";
    if (a === "on") fs.writeFileSync(PAUSE_PATH, new Date().toISOString());
    if (a === "off") fs.rmSync(PAUSE_PATH, { force: true });
    show({ paused: isPaused(), file: PAUSE_PATH });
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
        return { project: p.project, cwd: p.cwd, explicit: known.has(p.project), from: r.from, to: r.to, account: r.account };
      });
      show({ default: routeSummary(cfg).default, projects: rows });
      break;
    }
    const proj = rest[1];
    if (!proj) {
      console.error("usage: cli.mjs route list | set <project> <from> <to[,to2,...]> [account] | add <project> <to[,to2]> | unset <project>");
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
    // driver for /notify (extension): everything goes through here so CLI/Web/MCP share the same writes
    const sub = rest[0] || "status";
    const f = parseFlags(rest.slice(1));
    const level = f.level || "session";
    const key = f.key || (level === "session" ? f.session : level === "project" ? f.project : null);
    const showRoute = () => show({ ok: true, status: { ...statusFor(loadConfig(), { project: f.project || null, sessionId: f.session || key || null, cwd: f.cwd || null }), paused: isPaused() } });

    if (sub === "status") {
      if (f.session || f.project || f.cwd) {
        show({ ok: true, status: { ...statusFor(loadConfig(), { project: f.project || (f.cwd ? require_basename(f.cwd) : null), sessionId: f.session || null, cwd: f.cwd || null }), paused: isPaused() } });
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
        smtp: { host: f["smtp-host"], port: f["smtp-port"], secure: f["smtp-secure"] === "true" ? true : f["smtp-secure"] === "false" ? false : undefined, insecureTls: f["insecure-tls"] === "true" || undefined, user: f["smtp-user"] },
        imap: f["imap-host"] || creds.imapPass ? { host: f["imap-host"], port: f["imap-port"], secure: f["imap-secure"] === "false" ? false : true, insecureTls: f["insecure-tls"] === "true" || undefined, user: f["imap-user"], mailbox: f.mailbox } : undefined,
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
        smtp: f["smtp-host"] || creds.smtpPass ? { host: f["smtp-host"], port: f["smtp-port"], secure: f["smtp-secure"] === "true" ? true : f["smtp-secure"] === "false" ? false : undefined, insecureTls: f["insecure-tls"] === "true" || undefined, user: f["smtp-user"] } : undefined,
        imap: f["imap-host"] || creds.imapPass ? { host: f["imap-host"], port: f["imap-port"], secure: f["imap-secure"] === "false" ? false : true, insecureTls: f["insecure-tls"] === "true" || undefined, user: f["imap-user"], mailbox: f.mailbox } : undefined,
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
    if (sub === "reminder" || sub === "reminders") {
      // how many reminder emails an unanswered card may generate, per level (session > project > global)
      const cfgR = loadConfig();
      const pos = (f._ || []).map((x) => String(x).toLowerCase());
      const num = pos.filter((x) => /^\d+$/.test(x)).map(Number);
      const wantsGet = !pos.length && f.max === undefined && f.every === undefined && !f.on && !f.off && !f.unset;
      if (wantsGet || pos[0] === "get" || pos[0] === "status") {
        show({
          ok: true,
          reminder: resolveReminder(cfgR, level === "project" ? key : f.project || null, level === "session" ? key : f.session || null),
          limits: REMINDER_LIMITS,
          note: "prefs reminder [--level session|project|global] [--key K] [--max N] [--every M] [--on|--off|--unset]   max = number of REMINDER emails after the first one (0 = never remind)",
        });
        break;
      }
      if (f.unset || pos.includes("unset") || pos.includes("default")) {
        show(setReminder(CONFIG_PATH, level, key, null));
        break;
      }
      const patch = {};
      if (f.off || pos.includes("off") || pos.includes("never")) patch.enabled = false;
      if (f.on || pos.includes("on")) patch.enabled = true;
      const maxRaw = f.max !== undefined ? f.max : (num.length ? num[0] : undefined);
      const everyRaw = f.every !== undefined ? f.every : (num.length > 1 ? num[1] : undefined);
      if (maxRaw !== undefined) patch.reminders = Number(maxRaw);
      if (everyRaw !== undefined) patch.intervalMin = Number(everyRaw);
      show(setReminder(CONFIG_PATH, level, key, patch));
      break;
    }
    if (["ack", "progress", "halted", "images"].includes(sub)) {
      // status-card switches, reachable ONLY through this door (slash -> cli): one door, per level
      const cfgP = loadConfig();
      const posP = (f._ || []).map((x) => String(x).toLowerCase());
      const numsP = (f._ || []).filter((x) => /^\d+(\.\d+)?$/.test(x)).map(Number);
      const wantsGetP = !posP.length && ![f.on, f.off, f.unset, f.throttle, f.first, f.every, f.max, f.after, f.mb, f.mbtotal, f.detect].some((v) => v !== undefined);
      if (wantsGetP || posP[0] === "get" || posP[0] === "status") {
        const ctxProject = level === "project" ? key : f.project || null;
        const ctxSession = level === "session" ? key : f.session || null;
        const eff =
          sub === "ack" ? resolveAck(cfgP, ctxProject, ctxSession)
            : sub === "progress" ? resolveProgress(cfgP, ctxProject, ctxSession)
              : sub === "halted" ? resolveHalted(cfgP, ctxProject, ctxSession)
                : resolveImages(cfgP, ctxProject, ctxSession);
        show({ ok: true, [sub]: eff, limits: NOTIFY_PREF_LIMITS[sub], note: "prefs <policy> [--level session|project|global] [--key K] [--on|--off|--unset] + numbers" });
        break;
      }
      if (f.unset || posP.includes("unset") || posP.includes("default")) {
        show(setNotifyPref(CONFIG_PATH, level, key, sub, null));
        break;
      }
      const patchP = {};
      if (f.off || posP.includes("off") || posP.includes("never")) patchP.enabled = false;
      if (f.on || posP.includes("on")) patchP.enabled = true;
      if (sub === "ack") patchP.throttleSec = f.throttle ?? (numsP.length ? numsP[0] : undefined);
      if (sub === "progress") {
        patchP.firstMin = f.first ?? (numsP.length ? numsP[0] : undefined);
        patchP.everyMin = f.every ?? (numsP.length > 1 ? numsP[1] : undefined);
        patchP.maxCards = f.max ?? (numsP.length > 2 ? numsP[2] : undefined);
      }
      if (sub === "halted") patchP.afterMin = f.after ?? (numsP.length ? numsP[0] : undefined);
      if (sub === "images") {
        patchP.maxImages = f.max ?? (numsP.length ? numsP[0] : undefined);
        patchP.maxMbPerImage = f.mb ?? (numsP.length > 1 ? numsP[1] : undefined);
        patchP.maxTotalMb = f.mbtotal ?? (numsP.length > 2 ? numsP[2] : undefined);
        if (f.detect !== undefined) patchP.autoDetect = !!f.detect;
      }
      show(setNotifyPref(CONFIG_PATH, level, key, sub, patchP));
      break;
    }
    if (sub === "ttl") {
      const m = f.minutes !== undefined ? f.minutes : (f._ || [])[0];
      if (m === undefined) show({ ok: true, ttlMinutes: loadConfig().web?.ttlMinutes ?? 120, note: "prefs ttl <minutes>  (how long a card stays replyable; refreshed by each reply)" });
      else show(setTtl(CONFIG_PATH, m));
      break;
    }
    if (sub === "forget" || sub === "remove-account") {
      show(forgetAccount(CONFIG_PATH, (f._ || [])[0] || f.account || ""));
      break;
    }
    if (sub === "test") {
      const r = await runNotify({ project: f.project || "pi-notify", session_id: f.session || null, status: "done", task_goal: "Notification settings test", result: f.msg || "If you can read this email, routing works for this level.", output: f.msg || "pi-notify routing test (session/project/global).", force: true }, {});
      show({ delivered: r.delivered, route: r.route, suppressed: r.suppressed, deliveries: r.deliveries, reply: r.reply });
      break;
    }
    console.error("usage: cli.mjs prefs status|set|add|remove|stop|live|unset|set-sender|account|accounts|auto|test|migrate [--level session|project|global] [--key ID] [--to a@x,b@x] [--from 'Pi <a@x>'] [--account N] [--smtp-host H --smtp-port P --smtp-user U] [--imap-host H --imap-user U] [--creds-stdin]\n  auto: prefs auto [light|medium|heavy|off|<seconds>] [--min-sec N --min-tools M]");
    process.exit(1);
  }
  case "store": {
    // where does the data live, and how to move a store that was created in the wrong place
    const sub = rest[0] || "where";
    const f = parseFlags(rest.slice(1));
    if (sub === "where" || sub === "which") {
      show({ ok: true, store: describeStore(), source: STORE_SOURCE, pointer: POINTER_PATH });
      break;
    }
    if (sub === "pointer") {
      const r = writeStorePointer({ force: f.force === true });
      show(r.ok ? { ok: true, ...r } : { ok: false, ...r, hint: "set PI_NOTIFY_CONFIG / PI_NOTIFY_RUN_ROOT (or run this next to the store) first" });
      break;
    }
    if (sub === "migrate") {
      const from = f.from ? path.resolve(f.from) : PACKAGE_ROOT;
      const to = RUN_ROOT;
      if (path.resolve(from) === path.resolve(to)) {
        show({ ok: true, nothing: `this store IS ${to}`, store: describeStore() });
        break;
      }
      const moved = { config: null, run: null, secrets: null };
      // config.json lives next to the old store root, the rest under the run root
      const srcConfig = path.join(from, "config.json");
      if (fs.existsSync(srcConfig)) {
        if (fs.existsSync(CONFIG_PATH) && f.force !== true) moved.config = { skipped: "a config.json already exists here (use --force to overwrite)" };
        else {
          fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
          fs.copyFileSync(srcConfig, CONFIG_PATH);
          moved.config = { copied: CONFIG_PATH };
        }
      } else moved.config = { missing: srcConfig };
      for (const name of ["inbox.json", "state.json", "timeline.json", "timeline-index.json", "cards", "secrets"]) {
        const src = path.join(from, name);
        if (!fs.existsSync(src)) continue;
        const dst = name === "secrets" ? SECRETS_DIR : path.join(to, name);
        if (fs.statSync(src).isDirectory()) {
          const r = copyStoreTree(src, dst, { force: f.force === true });
          moved[name] = r;
        } else {
          if (fs.existsSync(dst) && f.force !== true) moved[name] = { skipped: [name] };
          else {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
            moved[name] = { copied: [dst] };
          }
        }
      }
      const ptr = writeStorePointer({ force: f.force === true });
      show({ ok: true, from, to, config: CONFIG_PATH, moved, pointer: ptr.ok ? ptr.pointer : `not written: ${ptr.reason}`, next: "point PI_NOTIFY_* at this store (systemd unit, mcp.json, ~/.bashrc) so every process agrees" });
      break;
    }
    console.error('usage: cli.mjs store [where | pointer [--force] | migrate [--from <dir>] [--force]]');
    process.exit(1);
  }
  case "pending":
    show({ base: baseUrl(loadConfig()), pending: pendingQuestions().map((q) => ({ id: q.id, project: q.project, question: q.question, options: q.options, link: questionLink(q, baseUrl(loadConfig())), expires: new Date(q.expires).toISOString() })) });
    break;
  case "close": {
    // close cards WITHOUT recording a reply (used when the human answered directly in the session)
    const flags = {};
    const ids = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") flags.session = rest[++i];
      else if (rest[i] === "--project") flags.project = rest[++i];
      else if (rest[i] === "--reason") flags.reason = rest[++i];
      else if (/^q[a-z0-9]+$/i.test(rest[i])) ids.push(rest[i]);
    }
    if (ids.length) {
      let n = 0;
      for (const id of ids) if (closeQuestion(id, flags.reason || "closed")) n++;
      show({ closed: n, ids });
      break;
    }
    if (!flags.session && !flags.project) {
      console.error("usage: cli.mjs close <qid...> | close --session SID [--project P] [--reason R]");
      process.exit(1);
    }
    show({ closed: closeOpenQuestions({ sessionId: flags.session || null, project: flags.project || null, reason: flags.reason || "superseded (human replied directly in the session)" }) });
    break;
  }
  case "timeline": {
    // session timeline: every turn = one card (what you asked / what the agent did)
    const flags = {};
    const args = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--limit") flags.limit = Number(rest[++i]);
      else if (a === "--project") flags.project = rest[++i];
      else if (a === "--session") flags.session = rest[++i];
      else if (a === "--summarize") flags.summarize = true;
      else if (a === "--force") flags.force = true;
      else if (a === "--json") flags.json = true;
      else if (["index", "status", "show", "sync", "turn", "summarize", "fork"].includes(a) && !flags.sub) flags.sub = a;
      else args.push(a);
    }
    const sub = flags.sub || "status";
    const cfgTL = loadConfig();
    if (sub === "index") {
      const { indexAll } = await import("./lib/timeline.mjs");
      const r = await indexAll({
        cfg: cfgTL,
        summarize: flags.summarize !== false && cfgTL.timeline?.summarize !== false,
        limit: flags.limit || 0,
        force: !!flags.force,
        onProgress: (d, t, info) => console.error(`  [${d}/${t}] ${info.project}/${String(info.sessionId).slice(0, 8)} ${info.turns} turns`),
      });
      const { syncCards } = await import("./lib/timeline.mjs");
      syncCards(cfgTL);
      show(r);
      break;
    }
    if (sub === "sync") {
      const { syncCards } = await import("./lib/timeline.mjs");
      show({ cards: syncCards(cfgTL) });
      break;
    }
    if (sub === "turn") {
      // record one live turn (used by the timeline extension; also handy for tests)
      // the payload (turn content) arrives on stdin, never in argv
      const fromStdin = !args[0] || args[0] === "-";
      const payload = fromStdin ? JSON.parse(fs.readFileSync(0, "utf8")) : JSON.parse(args[0]);
      const { recordLiveTurn } = await import("./lib/timeline.mjs");
      show(recordLiveTurn(payload));
      break;
    }
    if (sub === "fork") {
      const { markFork } = await import("./lib/timeline.mjs");
      show(markFork(args[0] || flags.session, { at: new Date().toISOString(), note: flags.note || "branched in Pi" }));
      break;
    }
    if (sub === "summarize") {
      // summarize ONE recorded turn with Pi's own model (cached by content hash)
      const { readTL, summarizeTurn, writeTL } = await import("./lib/timeline.mjs");
      const sidArg = args[0] || flags.session;
      const ti = Number(args[1] ?? 0);
      if (!sidArg) {
        console.error("usage: cli.mjs timeline summarize <sessionId> [turnIndex]");
        process.exit(1);
      }
      const tl = readTL();
      const turn = (tl.turns[sidArg] || [])[ti];
      if (!turn) {
        show({ ok: false, error: `no turn ${ti} in session ${sidArg}` });
        break;
      }
      const sum = await summarizeTurn(turn, cfgTL);
      const tl2 = readTL();
      if (tl2.turns[sidArg]?.[ti]) tl2.turns[sidArg][ti].summary = sum;
      writeTL(tl2);
      show({ ok: true, sessionId: sidArg, turn: ti, summary: sum });
      break;
    }
    if (sub === "show") {
      const { sessionTimeline } = await import("./lib/timeline.mjs");
      const sid = args[0] || flags.session;
      if (!sid) {
        console.error("usage: cli.mjs timeline show <sessionId>");
        process.exit(1);
      }
      show(sessionTimeline(sid, cfgTL));
      break;
    }
    const { overview, liveSessions } = await import("./lib/timeline.mjs");
    const ov = overview();
    ov.live = liveSessions().filter((l) => l.alive);
    if (flags.project) ov.projects = ov.projects.filter((p) => p.project === flags.project);
    show(ov);
    break;
  }
  case "thread": {
    // cards are THREADS: reply #1 answers, replies #2+ append. list / show / close.
    const flags = {};
    const ids = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--session") flags.session = rest[++i];
      else if (a === "--project") flags.project = rest[++i];
      else if (a === "--reason") flags.reason = rest[++i];
      else if (a === "--dry") flags.dry = true;
      else if (/^q[a-z0-9]+$/i.test(a)) ids.push(a);
      else if (!flags.sub && ["list", "show", "close", "dedupe"].includes(a)) flags.sub = a;
    }
    const sub = flags.sub || "list";
    const base = baseUrl(loadConfig());
    if (sub === "close") {
      const closed = [];
      // 1) explicit card id(s): `thread close qxxxx`  (bare qid used to be swallowed by `show`)
      for (const id of ids) if (closeQuestion(id, flags.reason || "closed by the human (pi-notify-smart close)")) closed.push(id);
      // 2) open threads AND still-unanswered cards of a session / project
      if (flags.session || flags.project) {
        for (const q of [...openThreads(), ...inboxPending()]) {
          if (flags.session && q.sessionId !== flags.session) continue;
          if (flags.project && q.project !== flags.project) continue;
          if (closeQuestion(q.id, flags.reason || "closed by the human (pi-notify-smart close)")) closed.push(q.id);
        }
      }
      if (!closed.length && !ids.length && !flags.session && !flags.project) {
        show({ ok: false, error: "thread close <qid> | --session <sid> | --project <name>  (no scope: nothing was closed)" });
        break;
      }
      show({ ok: true, closed, stillOpen: openThreads().length + inboxPending().length });
      break;
    }
    if (sub === "dedupe") {
      // mark legacy exact repeats (recorded before 1.3.3) so they stop waking the agent
      const r = inboxDedupe({ dryRun: flags.dry });
      show({ ok: true, ...r, note: r.dryRun ? "dry run: nothing changed" : "repeats marked as duplicate: they stay visible on the card page but are no longer fed to the agent" });
      break;
    }
    if (sub === "show" || ids.length) {
      const out = ids.length ? ids : [flags.qid].filter(Boolean);
      show({ threads: out.map((id) => { const q = getQuestion(id); return q ? { ...q, link: questionLink(q, base), replies: repliesFor(id) } : { id, missing: true }; }) });
      break;
    }
    // list: answered threads (open for appends) + unanswered cards awaiting a first reply
    const threads = openThreads()
      .filter((q) => (!flags.session || q.sessionId === flags.session) && (!flags.project || q.project === flags.project))
      .map((q) => ({ id: q.id, kind: q.kind, project: q.project, sessionId: q.sessionId, replyCount: q.replyCount || 0, expires: q.expires, link: questionLink(q, base), replies: repliesFor(q.id).map((r) => ({ seq: r.seq, mode: r.mode, source: r.source, at: r.at, answer: r.answer })) }));
    const awaiting = inboxPending()
      .filter((q) => (!flags.session || q.sessionId === flags.session) && (!flags.project || q.project === flags.project))
      .map((q) => ({ id: q.id, kind: q.kind, project: q.project, sessionId: q.sessionId, unanswered: true, expires: q.expires }));
    show({ threads, awaiting, answered: threads.length, note: "answering the same card again APPENDS a requirement; '#close' or `thread close` ends the thread" });
    break;
  }
  case "remind": {
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") flags.session = rest[++i];
      else if (rest[i] === "--project") flags.project = rest[++i];
    }
    show(await runReminders({ sessionId: flags.session || null, project: flags.project || null }));
    break;
  }
  case "check-email":
    show(await pollEmailReplies(loadConfig()));
    break;
  case "answers": {
    const l = unreplied();
    show(l);
    // consumes ONLY on explicit request (--claim): otherwise the reply is never injected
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
    // replies to inject: this session's + orphans from the same project
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") flags.session = rest[++i];
      else if (rest[i] === "--project") flags.project = rest[++i];
      else if (rest[i] === "--cwd") flags.cwd = rest[++i];
      else if (rest[i] === "--claim") flags.claim = true;
    }
    if (flags.session) {
      // heartbeat: proves this session is actually watched (visible in `route` / the settings page)
      registerAgent({ sessionId: flags.session, project: flags.project || null, cwd: flags.cwd || null });
      const st = loadState();
      st.sessions = st.sessions || {};
      st.sessions[flags.session] = { project: flags.project || null, cwd: flags.cwd || null, ts: Date.now() };
      saveState(st);
    }
    const mine = flags.session ? unrepliedFor(flags.session) : [];
    const unowned = unrepliedUnowned().filter((r) => (r.project || "") === (flags.project || ""));
    const seen = new Set();
    const list = [...mine, ...unowned]
      .filter((r) => !seen.has(r.id) && seen.add(r.id))
      .map((r) => {
        const q = getQuestion(r.questionId);
        return { ...r, seq: r.seq || 1, mode: r.mode || (r.seq ? "" : "answer"), threadExpires: q?.expires || null };
      });
    if (flags.claim && list.length) claimReplies(list.map((r) => r.id));
    show(list);
    break;
  }
  case "recover": {
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") flags.session = rest[++i];
      else if (rest[i] === "--project") flags.project = rest[++i];
      else if (rest[i] === "--adopt") flags.adopt = true;
    }
    let adopted = null;
    if (flags.adopt && flags.project && flags.session) {
      adopted = adoptProjectCards(flags.project, flags.session);
    }
    const rec = recoverableState({ sessionId: flags.session || null, project: flags.project || null });
    const st = loadState();
    const now = Date.now();
    const interruptedBeats = Object.entries(st.beats || {})
      .filter(([sid, b]) => {
        if (!b || !b.running) return false;
        if (flags.project && b.project !== flags.project && sid !== flags.session) return false;
        const liveTs = Number(st.sessions?.[sid]?.ts) || 0;
        return !liveTs || now - liveTs >= 120_000;
      })
      .map(([sid, b]) => ({ sessionId: sid, project: b.project, step: b.step, startedAt: b.startedAt, turnId: b.turnId }));
    const slim = (q) => ({
      id: q.id,
      project: q.project,
      sessionId: q.sessionId,
      question: q.question,
      kind: q.kind,
      answered: !!q.answered,
      emailsSent: q.emailsSent || 1,
      lastMailAt: q.lastMailAt || q.created,
      created: q.created,
      expires: q.expires,
    });
    show({
      ok: true,
      adopted,
      ownCards: rec.ownCards.map(slim),
      ownReplies: rec.ownReplies.map((r) => ({ id: r.id, questionId: r.questionId, answer: r.answer, at: r.at, source: r.source })),
      projectCards: rec.projectCards.map(slim),
      projectReplies: rec.projectReplies.map((r) => ({ id: r.id, questionId: r.questionId, answer: r.answer, at: r.at, source: r.source })),
      interruptedBeats,
    });
    break;
  }
  case "wake": {
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") flags.session = rest[++i];
      else if (rest[i] === "--force") flags.force = true;
    }
    if (flags.session) {
      show(await wakeSession(flags.session, { force: !!flags.force }));
    } else {
      show(await runWakeScan({}));
    }
    break;
  }
  case "watch": {
    const sub = rest[0] || "status";
    const cfgW = loadConfig();
    const f = parseFlags(rest.slice(1));
    if (sub === "status") {
      show({ ok: true, ...watchStatus(cfgW), note: "watch once | watch dry | watch detect [agent] | watch on|off | watch add <id> --home <dir> [--resume-command '<json array>']" });
      break;
    }
    if (sub === "once" || sub === "dry") {
      show(await runWatchScan({ cfg: cfgW, notify: sub === "once" }));
      break;
    }
    if (sub === "detect") {
      const W = resolveWatch(cfgW);
      const rows = [];
      for (const a of W.agents) {
        if (f._.length && !f._.includes(a.id)) continue;
        const root = a.home && fs.existsSync(a.home) ? path.join(a.home, a.kind === "codex" ? "sessions" : "") : null;
        if (!root || !fs.existsSync(root)) {
          rows.push({ agent: a.id, home: a.home, sessions: [] });
          continue;
        }
        const walk = (dir, depth, acc) => {
          if (depth > 4 || acc.length > 30) return acc;
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p, depth + 1, acc);
            else if (e.isFile() && /\.jsonl$/i.test(e.name)) acc.push(p);
          }
          return acc;
        };
        rows.push({
          agent: a.id,
          home: a.home,
          sessions: walk(root, 0, [])
            .map((file) => {
              const i = inspectSession(file, a, cfgW);
              return { file: path.relative(a.home, file), mtime: new Date(i.mtimeMs).toLocaleString("en-GB"), silenceSec: i.silenceSec, percent: i.percent, windowMin: i.windowMin, resetsAt: i.resetsAt ? new Date(i.resetsAt).toLocaleString("en-GB") : null, quotaText: i.quotaText, halted: i.halted, tooOld: i.tooOld, cwd: i.cwd };
            })
            .sort((x, y) => (y.mtime > x.mtime ? 1 : -1))
            .slice(0, 12),
        });
      }
      show({ ok: true, agents: rows });
      break;
    }
    if (sub === "on" || sub === "off" || sub === "add") {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      raw.watch = raw.watch || {};
      if (sub === "on" || sub === "off") {
        raw.watch.enabled = sub === "on";
      } else {
        const id = f._[0] || f.id;
        if (!id || !f.home) {
          console.error("usage: cli.mjs watch add <id> --home <dir> [--kind codex|generic] [--resume-command '[\"codex\",\"resume\"]'] [--project <routing level>]");
          process.exit(1);
        }
        const agent = {
          id,
          label: f.label || id,
          kind: f.kind || "codex",
          home: f.home,
          ...(f.project ? { notifyProject: f.project } : {}),
          ...(f["quiet-sec"] ? { quietSec: Number(f["quiet-sec"]) } : {}),
          ...(f.quota ? { quotaPatterns: String(f.quota).split(",").map((x) => x.trim()).filter(Boolean) } : {}),
        };
        if (f["resume-command"]) {
          let cmd = null;
          try {
            cmd = JSON.parse(f["resume-command"]);
          } catch {
            console.error("--resume-command must be a JSON array of strings, e.g [\"codex\",\"resume\"]");
            process.exit(1);
          }
          if (!Array.isArray(cmd) || !cmd.length || cmd.some((x) => typeof x !== "string")) {
            console.error("--resume-command must be a non-empty JSON array of strings");
            process.exit(1);
          }
          agent.resume = { enabled: f.enableResume === true, command: cmd, args: f["resume-args"] ? JSON.parse(f["resume-args"]) : [] };
        }
        raw.watch.agents = (raw.watch.agents || []).filter((a) => a.id !== id).concat([agent]);
        raw.watch.enabled = true;
      }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2));
      fs.chmodSync(CONFIG_PATH, 0o600);
      show({ ok: true, watch: resolveWatch(loadConfig()).agents.map((a) => ({ id: a.id, kind: a.kind, home: a.home, resumeEnabled: a.resume?.enabled === true })), enabled: raw.watch.enabled === true });
      break;
    }
    console.error("usage: cli.mjs watch [status|once|dry|detect [agent]|on|off|add <id> --home <dir>]");
    process.exit(1);
  }
  case "agents":
    show({ file: AGENTS_PATH, agents: agentRegistry(), note: "which pi process owns which session - how a notification made through MCP still knows the session to reply into" });
    break;
  case "claim": {
    const ids = rest.filter((x) => /^r[a-z0-9]+$/i.test(x));
    show({ claimed: claimReplies(ids) });
    break;
  }
  case "beat": {
    const flags = { start: false, end: false };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--session") flags.session = rest[++i];
      else if (a === "--project") flags.project = rest[++i];
      else if (a === "--turn") flags.turn = rest[++i];
      else if (a === "--step") flags.step = rest[++i];
      else if (a === "--reply") flags.reply = rest[++i];
      else if (a === "--error") flags.error = rest[++i];
      else if (a === "--start") flags.start = true;
      else if (a === "--end") flags.end = true;
    }
    if (flags.session) registerAgent({ sessionId: flags.session, project: flags.project || null });
    const r = updateBeat({
      sessionId: flags.session,
      project: flags.project || null,
      turnId: flags.turn || null,
      step: flags.step ?? null,
      start: flags.start,
      end: flags.end,
      reply: flags.reply ?? null,
      error: flags.error ?? null,
    });
    if (!r.ok) process.exitCode = 1;
    show(r);
    break;
  }
  case "reply": {
    const q = getQuestion(rest[0]);
    if (!q) {
      console.error("unknown question:", rest[0]);
      process.exit(1);
    }
    const r = recordReply(q.id, q.token, rest.slice(1).join(" ") || "?", "cli");
    if (r.ok) await sendReplyAck(q.id, r.reply).catch(() => {});
    show(r);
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
        console.log("written to tunnel.json -> email/SMS links will use this base");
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

  // ---------------------------------------------------------------------------
  // 🔐 secret: a blocked Pi needs a credential (SSH password, sudo, 2FA).
  //    The human answers on the encrypted page; only this machine decrypts, once.
  // ---------------------------------------------------------------------------
  case "secret": {
    const sub = rest[0] || "status";
    const tailFrom = rest.indexOf("--");
    const tail = tailFrom >= 0 ? rest.slice(tailFrom + 1) : [];
    const head = tailFrom >= 0 ? rest.slice(1, tailFrom) : rest.slice(1);
    const f = parseFlags(head); // head excludes "--", so flag values cannot be read as ids
    const id = (f._ || [])[0];
    const cfgS = loadConfig();

    if (sub === "request") {
      const r = await requestSecret({
        project: f.project || require_basename(f.cwd || process.cwd()),
        session_id: f.session || null,
        prompt: f.prompt || f._[1] || "Pi needs a passphrase:",
        target: f.target || "",
        ttlMin: Number(f.ttl) || 10,
        note: f.note || "",
      });
      if (cfgS.web?.enabled) await ensureServer(cfgS).catch(() => {});
      show(r);
      break;
    }

    if (sub === "wait" || sub === "watch") {
      if (!id) {
        console.error("usage: cli.mjs secret wait <secretId> [--question QID] [--timeout 600]");
        process.exit(1);
      }
      // reports the arrival only: the waiting command is what opens the input (`secret run`)
      const r = await watchSecretAnswer({ secretId: id, questionId: f.question || null, timeoutMs: (Number(f.timeout) || 600) * 1000, pollMs: Number(f.poll) || 1000 });
      show(r.ok ? { ok: true, arrived: true, bytes: r.bytes ?? null, print: r.print ?? null, consume: `node ${process.argv[1]} secret run ${id} --stdin -- <command>` } : r);
      if (!r.ok && !r.answeredInProse) process.exit(2);
      break;
    }

    if (sub === "take") {
      const r = takeDeliveredSecret(id);
      if (!r.ok) {
        console.error(JSON.stringify(r));
        process.exit(2);
      }
      process.stdout.write(r.value); // raw, single use, for piping
      break;
    }

    // SSH_ASKPASS / SSHPASS helper: blocks until the human typed it, then prints it once.
    if (sub === "askpass") {
      const wait = await waitForSecretAnswer({ secretId: id, questionId: f.question || null, timeoutMs: (Number(f.timeout) || 900) * 1000, pollMs: 700 });
      if (!wait.ok) {
        process.stderr.write(`pi-notify-smart: ${wait.answeredInProse ? `the human answered in prose: ${redactSecrets(String(wait.answer)).slice(0, 120)}` : wait.error}\n`);
        process.exit(2);
      }
      // waitForSecretAnswer() already opened it once - use that value, do not open it again
      process.stdout.write(wait.value.endsWith("\n") ? wait.value : `${wait.value}\n`);
      break;
    }

    // Run a command with the secret handed over stdin (default) or an env var - never argv.
    if (sub === "run") {
      const cmd = tail;
      if (!id || !cmd.length) {
        console.error('usage: cli.mjs secret run <secretId> [--stdin | --env NAME] [--question QID] [--timeout 900] -- <command> [args...]');
        process.exit(1);
      }
      const wait = await waitForSecretAnswer({ secretId: id, questionId: f.question || null, timeoutMs: (Number(f.timeout) || 900) * 1000, pollMs: 700 });
      if (!wait.ok) {
        show({ ok: false, error: wait.answeredInProse ? "the human answered in prose (see the injected reply)" : wait.error, answer: wait.answer ? redactSecrets(String(wait.answer)).slice(0, 200) : undefined });
        process.exit(2);
      }
      const got = { ok: true, value: wait.value, request: wait.request };
      const mode = f.env ? "env" : f.arg ? "arg" : "stdin";
      const env = { ...process.env, ...(mode === "env" ? { [String(f.env)]: got.value } : {}) };
      const args = mode === "arg" ? cmd.slice(1).map((a) => String(a).replaceAll(String(f.arg), got.value)) : cmd.slice(1);
      const child = spawn(cmd[0], args, { stdio: ["pipe", "inherit", "inherit"], env, shell: false });
      if (mode === "stdin") {
        child.stdin.write(got.value.endsWith("\n") ? got.value : `${got.value}\n`);
        child.stdin.end();
      }
      const code = await new Promise((res) => child.on("exit", (c, sig) => res(sig ? 128 : c ?? 1)));
      show({ ok: code === 0, exitCode: code, delivered_via: mode, secret: { bytes: got.request?.bytes ?? null, print: got.request?.print ?? null, burned: true } });
      process.exitCode = code === 0 ? 0 : 3;
      break;
    }

    if (sub === "status") {
      const open = pendingSecretRequests().map((r) => ({ id: r.id, project: r.project, prompt: r.prompt, target: r.target, status: r.status, expires: new Date(r.expires).toISOString(), keyPrint: r.keyPrint, deliveredBytes: r.bytes ?? null, print: r.print ?? null }));
      show({ ok: true, open: open.length, requests: open });
      break;
    }
    if (sub === "cancel") {
      show(cancelSecret(id, "cancelled"));
      break;
    }
    // cancel a card whose command has finished - but NEVER destroy an input the human already gave
    if (sub === "release") {
      const r = getSecretRequest(id);
      if (!r) {
        show({ ok: true, alreadyGone: true, id });
        break;
      }
      if (r.status !== "open") {
        show({ ok: true, kept: r.status, id, bytes: r.bytes ?? null });
        break;
      }
      show({ ...cancelSecret(id, "cancelled"), reason: "the waiting command finished", closedQuestion: f.question ? closeQuestion(f.question, "the waiting command finished") : null });
      break;
    }
    if (sub === "purge") {
      show({ ok: true, ...runSecretHousekeeping() });
      break;
    }
    console.error('usage: cli.mjs secret request|wait|take|askpass|run|status|cancel|purge …  (see docs/SECRET-INPUT.md)');
    process.exit(1);
  }

  // ⏸ blocked: Pi is waiting on a native prompt / a decision it cannot make alone.
  case "blocked": {
    const sub = rest[0] || "request";
    const f = parseFlags(rest.slice(1));
    const bhead = f._ || [];
    if (sub === "request") {
      const r = await requestBlocked({
        project: f.project || require_basename(f.cwd || process.cwd()),
        session_id: f.session || null,
        promptKind: f.kind || "input",
        title: f.title || bhead[0] || "",
        body: f.body || "",
        waitingSec: Number(f.waiting) || 0,
        options: f.options ? String(f.options).split("|").map((x) => x.trim()).filter(Boolean) : [],
      });
      show(r);
      break;
    }
    if (sub === "resolve") {
      const qid = bhead[0];
      show({ ok: true, closed: resolveBlocked(qid, f.reason || "answered in the Pi interface") });
      break;
    }
    console.error("usage: cli.mjs blocked request --title '…' [--kind confirm|input|select] [--body '…'] [--options 'a|b'] [--session S] | blocked resolve <questionId>");
    process.exit(1);
  }
  default:
    console.error("mode inconnu:", mode);
    process.exit(1);
}

// A one-shot command is over. A lingering handle (a failed IMAP connect, an idle SMTP transport,
// a timer) must not keep this process alive for a minute and a half: whoever called us (the
// extension inside a session) is waiting. The long-running modes stay; everything else leaves as
// soon as its output is flushed.
const LONG_RUNNING = new Set(["mcp", "serve", "tunnel", "poll"]);
if (!LONG_RUNNING.has(mode)) process.stdout.write("", () => process.exit(process.exitCode || 0));
