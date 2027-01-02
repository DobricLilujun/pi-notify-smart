// pi-notify-auto: notification + email-reply listening for Pi.
//
// /pi-notify-smart COMMAND (settings per LEVEL, written into the package config.json):
//   /pi-notify-smart                      -> state of THIS session (who is notified, which sender, which mailbox is watched)
//   /pi-notify-smart status               -> idem
//   /pi-notify-smart a@x.com[,b@x.com]    -> notify these addresses for THIS session (+ reply listening)
//   /pi-notify-smart add|remove <emails>  -> add / remove an address of this session
//   /pi-notify-smart stop [a@x.com]       -> STOP this session's notifications (muted) / remove an address
//   /pi-notify-smart unset                -> delete this session's rule (falls back to project/global)
//   /pi-notify-smart project <emails>     -> set the whole PROJECT   (/pi-notify-smart project stop|unset)
//   /pi-notify-smart global  <emails>     -> set ALL of Pi            (/pi-notify-smart global stop|unset)
//   /pi-notify-smart set-sender <email> [--session|--project|--global] [--account nom]
//                                [--pass-file ~/secret.txt] [--imap-pass-file f] [--no-prompt]
//                                [--smtp-host h --smtp-port p --smtp-user u] [--imap-host h --imap-user u]
//                                -> sender + rights over the sending mailbox (interactive prompt when needed)
//   /pi-notify-smart accounts             -> registered sending accounts (passwords never displayed)
//   /pi-notify-smart test                 -> send a test notification right now
//   /pi-notify-smart help                 -> help
//
// Default rule required by the human: NO /pi-notify-smart => this session notifies nobody.
//
// ARCHITECTURE :
//  - Pi instantiates this extension PER SESSION: all state is local to the factory.
//  - The IMAP poll is global (pi-notify-smart systemd service), injection is per session.
//  - Every read/write goes through `node <package>/cli.mjs` in a subprocess:
//    always fresh code, secrets passed over stdin (never in argv).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStatusBarController } from "../lib/statusbar.mjs";
import { detectCredentialPrompt, isInteractiveCredentialCommand, guessTarget } from "../lib/prompts.mjs";

// Portable paths: the extension may live inside the pi-notify package (installed with `pi install`)
// or in ~/.pi/agent/extensions/pi-notify-auto. `pi-notify` resolves from the package, otherwise ~/pi-notify.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME_PKG = path.join(HERE, "..");
const CLI =
  process.env.PI_NOTIFY_CLI ||
  (fs.existsSync(path.join(HOME_PKG, "cli.mjs")) ? path.join(HOME_PKG, "cli.mjs") : path.join(os.homedir(), "pi-notify", "cli.mjs"));
const NODE = process.env.PI_NOTIFY_NODE || process.execPath;
const DEBUG = process.env.PI_NOTIFY_DEBUG_LOG || path.join(os.homedir(), ".pi", "agent", "extensions", "pi-notify-auto", "debug.log");
const VERSION = "pkg-1.7.2";

const dbg = (m) => {
  try {
    fs.mkdirSync(path.dirname(DEBUG), { recursive: true });
    fs.appendFileSync(DEBUG, `${new Date().toISOString()} ${m}\n`);
  } catch {}
};

function cli(args, { stdin = null, timeoutMs = 240_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(NODE, [CLI, ...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(new Error(`sortie CLI invalide: ${(stdout || stderr || e.message).slice(0, 200)}`));
      }
    });
    if (stdin != null) {
      p.stdin.write(stdin);
      p.stdin.end();
    }
  });
}

/** A small shell escape hatch for the service sub-command (nothing else needs it). */
function sh(cmd, args, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code === "ENOENT" ? "ENOENT" : 1) : 0, out: String(stdout || "").trim(), err: String(stderr || err?.message || "").trim() }),
    );
  });
}

const flatten = (content) =>
  typeof content === "string"
    ? content
    : (content || [])
        .filter((c) => c?.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim();

function digest(run) {
  let goal = "";
  let result = "";
  const files = [];
  for (const m of run?.messages || []) {
    if (m.role === "user") {
      const t = flatten(m.content);
      if (t && !goal && !t.startsWith("<")) goal = t;
    }
    if (m.role === "assistant") {
      const t = flatten(m.content);
      if (t) result = t;
      for (const c of m.content || []) {
        if (c.type !== "toolCall") continue;
        const p = c.arguments?.path || c.arguments?.file_path || c.arguments?.note;
        if (p && typeof p === "string") files.push(p);
      }
    }
  }
  return { goal, result, files: [...new Set(files)].slice(0, 12) };
}

const isEmailish = (t) => /^[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,}([,;]\s*[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,})*\s*$/.test(String(t || "").trim());

function splitArgs(s) {
  const out = [];
  let cur = "";
  let q = null;
  for (const ch of String(s || "")) {
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function flagsOf(tokens) {
  const f = { _: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      const k = t.slice(2);
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith("--")) f[k] = tokens[++i];
      else f[k] = true;
    } else f._.push(t);
  }
  return f;
}

const HELP = [
  "everything lives in this one command: no terminal, no config file, no restart",
  "/pi-notify-smart setup [global|project|session]      guided setup of ONE level: sender, rights, receivers, reminders, intensity",
  "/pi-notify-smart status                       state of this session (who is notified, sender, mailbox, intensity, reminders)",
  "/pi-notify-smart                       state of this session (who is notified, sender, mailbox, intensity)",
  "/pi-notify-smart a@x.com[,b@x.com]     notify these addresses (this session)",
  "/pi-notify-smart add <emails>          add receivers to THIS session (add-receiver global|project|session <emails> to choose the level)",
  "/pi-notify-smart remove <email>        remove one receiver (remove-receiver global|project|session <email>)",
  "/pi-notify-smart stop [a@x.com]        stop notifying / remove an address (stop global = mute the global level)",
  "/pi-notify-smart unset                 delete this session rule (falls back to project/global)",
  "/pi-notify-smart project <emails>      the whole project   (/pi-notify-smart project stop)",
  "/pi-notify-smart global <emails>       all of Pi           (/pi-notify-smart global stop)",
  "/pi-notify-smart auto light|medium|heavy|off   intensity of automatic notifications (aliases: light, medium, heavy, off)",
  "/pi-notify-smart reminder <n> [every <min>] [off|on|default]   reminders of an unanswered card (0 = never; add global|project|session for that level)",
  "/pi-notify-smart ack [on|off|throttle <sec>|default] [global|project|session]   'Got it' receipt card for each of your replies",
  "/pi-notify-smart progress [on|off|first <min>|every <min>|max <n>|default] [global|project|session]   'Ongoing' card while a long turn runs",
  "/pi-notify-smart halted [on|off|after <min>|default] [global|project|session]   red 'Interrupted' alert when a running turn stalls",
  "/pi-notify-smart images [on|off|max <n>|mb <mb>|mbtotal <mb>|detect|nodetect|default] [global|project|session]   inline screenshots inside cards",
  "/pi-notify-smart thread                open card(s) of this session + their replies (a card is a THREAD)",
  "/pi-notify-smart close [<qid>]         close the card(s): stops the reminder emails",
  "/pi-notify-smart set-sender <email> [--session|--project|--global] [--account name]  sender + mailbox rights",
  "/pi-notify-smart accounts | forget <name|address>   sender accounts / delete one and its secrets",
  "/pi-notify-smart test [email|sms|both] [message]    send a test notification now",
  "/pi-notify-smart pending                 the open cards (answer by email or on their page)",
  "/pi-notify-smart watch [status|once|detect|on|off|add <id> --home <dir>]  watch an external agent (Codex CLI): credit-exhausted + 'updated, start it?' cards",
  "/pi-notify-smart secret [status|ask --prompt \"root@db-1's password:\" --target root@db-1|cancel <id>|release <id>|purge]  🔐 a command needs a password (the answer is encrypted in your browser)",
  "/pi-notify-smart blocked [request <text>|resolve <cardId>]   ⏸ tell the human Pi is stopped on a prompt or a consent",
  "/pi-notify-smart recover [adopt]         inspect/recover open cards & replies after a crash (adopt claims crashed project cards)",
  "/pi-notify-smart ttl [minutes]           how long a card stays replyable",
  "/pi-notify-smart pause | resume          stop / restart automatic notifications",
  "/pi-notify-smart timeline [status|show <sid>|index --summarize]   the story of your Pi sessions",
  "/pi-notify-smart web                     links: settings page, timeline, open cards",
  "/pi-notify-smart service [status|logs|start|stop|restart]   the notification service itself",
  "level rule: everything typed in a session concerns THIS session, except setup (global default) and an explicit global|project|session word",
  "replying again to the same card = APPEND a requirement (thread open 2h, refreshed by each reply; '#close' ends it)",
];


export default function (pi) {
  // ---- state STRICTLY local to this session ----
  let run = null;
  // pulse for a turn that runs ONE long tool (a 10-minute build emits no tool_call in between):
  // without it the store reads the silence as "the agent died" and sends a red Interrupted card.
  // 60s stays far below the 4-minute stale threshold; fire-and-forget like every other beat.
  let beatPulse = null;
  const stopBeatPulse = () => {
    if (beatPulse) clearInterval(beatPulse);
    beatPulse = null;
  };
  let cwd = null;
  let sid = null;
  let notifyState = null; // cache of the effective routing {notify, scope, receivers}
  let hintShown = false;
  let lastInjectedReply = null; // human reply that triggered the upcoming turn (quoted on progress cards)
  let lastUi = null; // latest ctx.ui for Pi Web native status bar updates
  let sessionModel = null; // { provider, model } of this session, read from ctx.model
  const tag = () => `sid=${sid || "?"} proj=${cwd ? path.basename(cwd) : "?"}`;

  const statusBar = createStatusBarController({
    setStatus: (key, text) => {
      try {
        lastUi?.setStatus?.(key, text);
      } catch {}
    },
  });

  // Sync the waiting countdown bar from a notify/test CLI response without extra spawns.
  const syncWaitingFromNotify = (res) => {
    const qid = res?.reply?.question_id || null;
    const delivered = Array.isArray(res?.delivered) && res.delivered.length > 0;
    const reused = !!res?.reply?.reused_existing_question;
    if (!qid || (!delivered && !reused)) {
      statusBar.clear();
      return;
    }
    const nowMs = Date.now();
    const expMs = res.reply.expires ? Date.parse(res.reply.expires) : null;
    const cur = statusBar.getState();
    const sameCard = reused && cur.phase === "waiting" && cur.questionId === qid;
    statusBar.setWaiting({
      questionId: qid,
      createdAt: sameCard ? cur.createdAt : nowMs,
      lastMailAt: sameCard ? cur.lastMailAt : nowMs,
      expires: Number.isFinite(expMs) ? expMs : sameCard ? cur.expires : null,
      emailsSent: sameCard ? cur.emailsSent : Number(res.reply.emails_sent || 1),
      reminder: notifyState?.reminder || null,
    });
  };

  // Fire-and-forget heartbeat update: never awaited so hooks and Stop are never blocked.
  const fireBeat = (args) => {
    if (!sid) return;
    void cli(["beat", "--session", sid, "--project", projectId(), ...args], { timeoutMs: 15_000 }).catch(() => {});
  };

  const formatToolStep = (event) => {
    const name = String(event?.toolName || "tool").slice(0, 40);
    const inp = event?.input || event?.args || {};
    const detail =
      typeof inp?.command === "string"
        ? inp.command
        : typeof inp?.path === "string"
          ? inp.path
          : typeof inp?.file_path === "string"
            ? inp.file_path
            : typeof inp?.pattern === "string"
              ? inp.pattern
              : typeof inp?.task === "string"
                ? inp.task
                : typeof inp?.name === "string"
                  ? inp.name
                  : "";
    const clean = String(detail).replace(/\s+/g, " ").trim();
    return (clean ? `${name}: ${clean}` : name).slice(0, 120);
  };

  const remember = (ctx) => {
    if (!ctx) return;
    if (ctx.ui) lastUi = ctx.ui;
    if (typeof ctx.cwd === "string" && ctx.cwd) cwd = ctx.cwd;
    // the model of THIS session: the decision (needs_human, the question, the pre-filled reply)
    // is made by the same model the human is talking to, not by some configured default
    if (ctx.model?.id) sessionModel = { provider: ctx.model.provider || null, model: ctx.model.id };
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      if (id) sid = id;
    } catch {}
  };
  const llmFields = () => (sessionModel?.model ? { llm_provider: sessionModel.provider, llm_model: sessionModel.model } : {});
  const projectId = () => process.env.PI_NOTIFY_PROJECT || path.basename(cwd || process.cwd());

  const refreshStatus = async () => {
    if (!sid) return null;
    try {
      const r = await cli(["prefs", "status", "--session", sid, "--project", projectId(), "--cwd", cwd || process.cwd()], { timeoutMs: 60_000 });
      notifyState = r?.status || null;
      if (notifyState?.reminder) statusBar.syncReminderPolicy(notifyState.reminder);
    } catch (e) {
      dbg(`${tag()} prefs status ECHOUER: ${String(e?.message || e).slice(0, 160)}`);
    }
    return notifyState;
  };

  const autoText = (a) =>
    !a
      ? "medium (default)"
      : `${a.mode} (min ${a.minSec}s / ${a.minTools} tool_calls, rule taken at level ${a.source})`;

  const reminderText = (p) =>
    !p ? "?" : !p.enabled || p.reminders <= 0 ? `off (source ${p.source})` : `${p.reminders} reminder(s) every ${p.intervalMin} min (rule from ${p.source})`;

  // effective status-card switches in one line (receipt / ongoing / interrupted / inline images)
  const cardPolicyText = (s) => {
    const f = (p, detail) => (!p ? "?" : p.enabled ? `on${detail ? ` (${detail})` : ""}` : `off (rule ${p.source || "?"})`);
    return `status cards: receipt ${f(s?.ack, s?.ack?.enabled ? `throttle ${s.ack.throttleSec}s` : "")} · ongoing ${f(s?.progress, s?.progress?.enabled ? `first ${s.progress.firstMin}m, every ${s.progress.everyMin}m, max ${s.progress.maxCards}` : "")} · interrupted ${f(s?.halted, s?.halted?.enabled ? `after ${s.halted.afterMin}m` : "")} · images ${f(s?.images, s?.images?.enabled ? `${s.images.maxImages} max ${s.images.maxMbPerImage}MB (auto ${s.images.autoDetect ? "on" : "off"})` : "")}`;
  };

  const statusText = (s) => {
    if (!s) return "pi-notify-smart: state unavailable";
    const who = s.notify && s.receivers?.length ? s.receivers.join(", ") : "nobody";
    const lv = (s.levels || []).map((l) => `${l.level}=${l.present ? (l.enabled ? (l.to?.length ? l.to.join("+") : "empty") : "muted") : "-"}`).join("  ");
    return [
      `pi-notify-smart [${s.scope}] -> ${who}`,
      `sender: ${s.sender || "?"}${s.sender_account ? ` (account ${s.sender_account})` : ""}`,
      `reply listening: ${s.reply_mailbox || "disabled"}${s.reply_mailbox && !s.reply_mailbox_watched ? " NOT WATCHED!" : ""}`,
      `levels: ${lv}`,
      `intensity: ${autoText(s?.auto)}`,
      `reminders: ${reminderText(s?.reminder)}`,
      cardPolicyText(s),
      s.paused ? "⏸ PAUSED: no automatic notification will be sent (/pi-notify-smart resume)" : "",
      s.hint ? `hint: ${s.hint}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  };

  // NEVER hook a nested helper pi spawned by llm.mjs (PI_NOTIFY_NESTED=1): its session_start would
  // create stray questions in the parent's inbox. PI_NOTIFY_AUTO=0 only disables auto-notification,
  // it must NOT disable /notify or reply injection. Headless runs (--print/-p) keep /notify and the
  // intensity gate below decides whether an automatic notification is sent.
  const NESTED = process.env.PI_NOTIFY_NESTED === "1";
  if (NESTED) {
    dbg(`[nested helper pi] extension loaded but all hooks disabled argv=${process.argv.slice(1).join(" ").slice(0, 120)}`);
    return;
  }

  const recoverOnStart = async (ctx, { adopt = false } = {}) => {
    if (!sid) return null;
    try {
      const r = await cli(["recover", "--session", sid, "--project", projectId(), ...(adopt ? ["--adopt"] : [])], { timeoutMs: 30_000 });
      if (!r?.ok) return r;
      // Restore the Pi Web status bar for the newest open unanswered card of this session
      const waitingCard = (r.ownCards || []).find((q) => !q.answered);
      if (waitingCard) {
        statusBar.setWaiting({
          questionId: waitingCard.id,
          createdAt: waitingCard.created,
          lastMailAt: waitingCard.lastMailAt || waitingCard.created,
          emailsSent: waitingCard.emailsSent || 1,
          expiresAt: waitingCard.expires,
          reminder: notifyState?.reminder || null,
        });
      }
      const notes = [];
      if (r.adopted?.cards || r.adopted?.replies) {
        notes.push(`adopted ${r.adopted.cards} card(s) and ${r.adopted.replies} reply(ies) into this session`);
      }
      if (r.ownCards?.length) notes.push(`${r.ownCards.length} open card(s) restored`);
      if (r.ownReplies?.length) notes.push(`${r.ownReplies.length} pending reply(ies) queued for injection`);
      if (!adopt && (r.projectCards?.length || r.projectReplies?.length)) {
        notes.push(`${r.projectCards?.length || 0} open card(s) / ${r.projectReplies?.length || 0} reply(ies) from another session in this project (run /pi-notify-smart recover adopt to claim)`);
      }
      if (notes.length) {
        ctx?.ui?.notify?.(`pi-notify-smart recovery: ${notes.join(" · ")}`, "info");
      }
      return r;
    } catch (e) {
      dbg(`${tag()} recover error: ${String(e?.message || e).slice(0, 160)}`);
      return null;
    }
  };

  let triggerReplyCheck = null;

  pi.on("session_start", async (event, ctx) => {
    remember(ctx);
    cwd = cwd || ctx?.cwd || null;
    dbg(`${tag()} session_start reason=${event?.reason} ${VERSION}`);
    await refreshStatus();
    void recoverOnStart(ctx);
    // If this session was woken on demand by Wake-on-Reply, pull any pending reply immediately
    setTimeout(() => void triggerReplyCheck?.().catch(() => {}), 500).unref?.();
  });
  pi.on("session_before_switch", async (_e, ctx) => remember(ctx));
  pi.on("model_select", async (event, ctx) => {
    remember(ctx);
    if (event?.model?.id) sessionModel = { provider: event.model.provider || null, model: event.model.id };
    dbg(`${tag()} model_select -> ${sessionModel?.provider}/${sessionModel?.model}`);
  });
  let pollTimer = null;
  pi.on("session_shutdown", async () => {
    statusBar.dispose();
    stopBeatPulse();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (run?.turnId) {
      fireBeat(["--turn", run.turnId, "--end"]);
      run = null;
    }
    dbg(`${tag()} session_shutdown`);
  });
  pi.on("agent_start", async (_e, ctx) => {
    remember(ctx);
    const turnId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    run = { t0: Date.now(), toolCalls: 0, messages: [], turnId, lastBeatAt: 0, lastBeatTool: null };
    const beatArgs = ["--turn", turnId, "--start"];
    if (lastInjectedReply) {
      beatArgs.push("--reply", lastInjectedReply);
      lastInjectedReply = null;
    }
    fireBeat(beatArgs);
    stopBeatPulse();
    beatPulse = setInterval(() => {
      if (!run?.turnId) return;
      fireBeat(["--turn", run.turnId, "--step", run.lastStepText || "working"]);
    }, 60_000);
    beatPulse.unref?.();
  });
  // A direct human reply IN the session makes the pending card(s) stale: close them
  // (they stop blocking notifications AND can no longer be answered by email).
  // No fake reply is recorded. Extension-driven injections (source="extension") do NOT count.
  pi.on("input", async (event, ctx) => {
    remember(ctx);
    if (!sid || event?.source === "extension") return;
    if (statusBar.getState().phase === "waiting") statusBar.clear();
    void cli(["close", "--session", sid], { timeoutMs: 30_000 })
      .then((r) => {
        if (r?.closed) dbg(`${tag()} closed ${r.closed} open question(s) (direct human input, source=${event?.source || "?"})`);
      })
      .catch(() => {});
  });
  pi.on("tool_call", async (event, ctx) => {
    remember(ctx);
    if (run) {
      run.toolCalls++;
      if (event?.toolName === "subagent" || event?.toolName === "workflow") run.delegated = true;
      // Throttle heartbeat refreshes to at most once every 5s unless the tool changes,
      // avoiding subprocess bursts during rapid tool loops.
      const nowMs = Date.now();
      const toolName = event?.toolName || null;
      if (run.turnId && (nowMs - (run.lastBeatAt || 0) >= 5_000 || toolName !== run.lastBeatTool)) {
        run.lastBeatAt = nowMs;
        run.lastBeatTool = toolName;
        run.lastStepText = formatToolStep(event);
        fireBeat(["--turn", run.turnId, "--step", run.lastStepText]);
      }
    }
  });
  // ---- 🔐 a command is blocked on a human, or ⏸ Pi is waiting on a native prompt ----------
  // The frequent one: `ssh user@host` asking for a password inside a tool call. The extension
  // notices the prompt in the tool's partial output and opens a 🔐 card whose page encrypts the
  // answer in the browser; when it arrives, the agent is told (never the value) how to consume it.
  const SECRET_ON = process.env.PI_NOTIFY_SECRET_DETECT !== "0" && !NESTED;
  const BLOCKED_AFTER_MS = Math.max(5_000, (Number(process.env.PI_NOTIFY_BLOCKED_SEC) || 20) * 1000);
  const secretCards = new Map(); // toolCallId -> { questionId, secretId, command, asked }
  let uiPrompt = { timer: null, questionId: null, kind: null, title: null, since: 0 };

  const injectNotice = (text, details) => {
    try {
      pi.sendMessage({ type: "extension", customType: "pi-notify-smart-notice", content: text, display: true, details: details || {} }, { triggerTurn: true, deliverAs: "followUp" });
      dbg(`${tag()} notice injected: ${String(details?.kind || "notice")} ${String(text).slice(0, 60).replace(/\n/g, " ")}`);
    } catch (e) {
      dbg(`${tag()} notice inject FAILED: ${String(e?.message || e).slice(0, 140)}`);
    }
  };

  const raiseSecretCard = async (toolCallId, { command, prompt, label }) => {
    if (!SECRET_ON || !sid || !cwd) return;
    if (secretCards.get(toolCallId)?.asked) return;
    const target = guessTarget(command);
    secretCards.set(toolCallId, { ...(secretCards.get(toolCallId) || {}), command, asked: true });
    try {
      const r = await cli(
        [
          "secret",
          "request",
          "--project",
          projectId(),
          "--session",
          sid,
          "--prompt",
          prompt || label || "Pi needs a credential",
          "--target",
          target || "",
          "--ttl",
          String(Math.max(5, Number(process.env.PI_NOTIFY_SECRET_TTL_MIN) || 15)),
          "--note",
          `the command is still running: ${String(command).replace(/\s+/g, " ").slice(0, 180)}`,
        ],
        { timeoutMs: 120_000 },
      );
      if (!r?.ok && !r?.question_id) {
        dbg(`${tag()} secret card NOT sent: ${r?.error || r?.skipped || JSON.stringify(r).slice(0, 100)}`);
        secretCards.delete(toolCallId);
        return;
      }
      secretCards.set(toolCallId, { questionId: r.question_id, secretId: r.secret.id, command, asked: true });
      statusBar.setWaiting({ questionId: r.question_id, createdAt: Date.now(), lastMailAt: Date.now(), emailsSent: 1, expiresAt: Date.parse(r.secret.expires), reminder: null });
      dbg(`${tag()} 🔐 card sent for tool ${toolCallId}: #${r.question_id} ${r.secret.id} target=${target || "?"}`);

      // wait (without opening the input) so we can tell the agent the moment it lands
      void cli(["secret", "watch", r.secret.id, "--question", r.question_id, "--timeout", "1500"], { timeoutMs: 1_560_000 })
        .then((w) => {
          if (w?.ok) {
            injectNotice(
              `[pi-notify-smart] 🔐 The credential that command was waiting for has been entered on the secure page (${w.bytes} bytes).` +
                ` It is deliberately NOT in this message and never will be - it can only be opened once, by the command that needs it.\n` +
                `Consume it inside a single command, without printing it:\n` +
                `  node ${CLI} secret run ${r.secret.id} --stdin -- <the command>\n` +
                `  (ssh/scp/rsync: SSH_ASKPASS_REQUIRE=force SSH_ASKPASS='node ${CLI} secret askpass ${r.secret.id}' ssh user@host)\n` +
                `Never echo it, never write it to a file, and do not ask the human again.`,
              { kind: "secret-arrived", questionId: r.question_id, secretId: r.secret.id },
            );
          } else if (w?.answeredInProse) {
            injectNotice(
              `[pi-notify-smart] 🔐 The human answered your credential request in prose instead of typing one: "${String(w.answer || "").slice(0, 300)}". ` +
                `Act on that; the ${w.source} reply is already in your context.`,
              { kind: "secret-prose", questionId: r.question_id },
            );
          } else {
            dbg(`${tag()} secret watch ended: ${w?.error || w?.skipped || "?"}`);
          }
        })
        .catch((e) => dbg(`${tag()} secret watch failed: ${String(e?.message || e).slice(0, 120)}`));
    } catch (e) {
      dbg(`${tag()} secret request failed: ${String(e?.message || e).slice(0, 140)}`);
      secretCards.delete(toolCallId);
    }
  };

  if (SECRET_ON) {
    pi.on("tool_execution_start", async (event) => {
      const cmd = String(event?.args?.command || event?.args?.cmd || "");
      if (cmd && isInteractiveCredentialCommand(cmd)) secretCards.set(event.toolCallId, { command: cmd, asked: false });
    });
    pi.on("tool_execution_update", async (event) => {
      const state = secretCards.get(event?.toolCallId);
      if (!state || state.asked) return;
      const partial = event?.partialResult;
      const text = typeof partial === "string" ? partial : String(partial?.content ?? partial?.text ?? partial?.stdout ?? JSON.stringify(partial ?? "").slice(0, 1200));
      const hit = detectCredentialPrompt(text);
      if (hit.matched) await raiseSecretCard(event.toolCallId, { command: state.command, prompt: hit.prompt, label: hit.label });
    });
    pi.on("tool_execution_end", async (event) => {
      const state = secretCards.get(event?.toolCallId);
      secretCards.delete(event?.toolCallId);
      // the command is over: an unanswered 🔐 card is noise, an answered one must survive
      if (state?.secretId) cli(["secret", "release", state.secretId, ...(state.questionId ? ["--question", state.questionId] : [])], { timeoutMs: 30_000 }).catch(() => {});
    });
  }

  // ⏸ a native prompt (ctx.ui.confirm / input / select / editor) is blocking the run: after a
  // short grace (quick confirmations should not spam), tell the human Pi is STOPPED. Answered
  // locally? the card closes itself.
  pi.on("ui_prompt_start", async (event, ctx) => {
    remember(ctx);
    if (!sid || !cwd) return;
    uiPrompt = { ...uiPrompt, kind: event?.kind || "input", title: event?.title || "", since: Date.now() };
    if (uiPrompt.timer) clearTimeout(uiPrompt.timer);
    uiPrompt.timer = setTimeout(async () => {
      try {
        const r = await cli(
          ["blocked", "request", "--project", projectId(), "--session", sid, "--kind", uiPrompt.kind, "--title", uiPrompt.title || `Pi is waiting for ${uiPrompt.kind}`, "--body", `The run is stopped since ${Math.round((Date.now() - uiPrompt.since) / 1000)}s waiting for a ${uiPrompt.kind} answer in the Pi interface.`, "--waiting", String(Math.round((Date.now() - uiPrompt.since) / 1000)), "--options", "yes|no"],
          { timeoutMs: 90_000 },
        );
        if (r?.question_id) {
          uiPrompt.questionId = r.question_id;
          statusBar.setWaiting({ questionId: r.question_id, createdAt: Date.now(), lastMailAt: Date.now(), emailsSent: 1, expiresAt: Date.now() + 24 * 3600_000, reminder: null });
          dbg(`${tag()} ⏸ card sent for native prompt kind=${uiPrompt.kind} #${r.question_id}`);
        } else dbg(`${tag()} ⏸ card not sent: ${r?.error || r?.skipped || "?"}`);
      } catch (e) {
        dbg(`${tag()} ⏸ request failed: ${String(e?.message || e).slice(0, 140)}`);
      }
    }, BLOCKED_AFTER_MS);
    uiPrompt.timer.unref?.();
  });
  pi.on("ui_prompt_end", async (_e, ctx) => {
    remember(ctx);
    if (uiPrompt.timer) clearTimeout(uiPrompt.timer);
    const qid = uiPrompt.questionId;
    uiPrompt = { timer: null, questionId: null, kind: null, title: null, since: 0 };
    if (qid) {
      cli(["blocked", "resolve", qid, "--reason", "answered in the Pi interface"], { timeoutMs: 30_000 })
        .then(() => dbg(`${tag()} ⏸ card #${qid} closed (prompt answered locally)`))
        .catch(() => {});
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    remember(ctx);
    if (run) run.messages = event.messages || run.messages;
  });

  // ---- reply injection: only THIS session's replies (or orphans of the same project) ----
  if (process.env.PI_NOTIFY_INJECT !== "0") {
    const tick = async () => {
      if (!sid || !cwd) return;
      const list = await cli(["replies", "--session", sid, "--project", projectId(), "--cwd", cwd], { timeoutMs: 60_000 });
      if (!Array.isArray(list) || !list.length) return;
      dbg(`${tag()} tick: ${list.length} reply(ies) to inject`);
      const text = list
        .map((r) => {
          const when = new Date(r.at).toLocaleTimeString("en-GB");
          const seq = r.seq || 1;
          // the human's own line structure, indented: one flat quoted sentence was unreadable
          const body = String(r.answer || "")
            .split("\n")
            .map((l) => `  ${l.trimEnd()}`)
            .join("\n")
            .trimEnd();
          // appendices the human attached (email attachment or web card): readable by path
          const apx = Array.isArray(r.attachments) && r.attachments.length
            ? `\nAPPENDICES attached to this reply — read them with your file tools BEFORE acting:\n${r.attachments.map((a) => `  - ${a.file} (${Math.round((a.bytes || 0) / 1024)} KB)`).join("\n")}`
            : "";
          const head =
            seq > 1
              ? `[pi-notify-smart APPEND #${seq} on card ${r.questionId}] the human ADDED a requirement to the SAME card (via ${r.source} at ${when}). Keep doing what you were doing and extend it - do not restart the task.`
              : `[pi-notify-smart] Human reply #${seq} via ${r.source} at ${when} - treat it as a user instruction and continue the task.`;
          return (
            `${head}\n` +
            `Card: ${r.questionId} (project ${r.project})\n` +
            `The question it answers: ${String(r.question || "").replace(/\s+/g, " ").slice(0, 300)}\n` +
            `The human's words, verbatim:\n${body}\n` +
            (seq > 1
              ? `The card stays open: they can append again${r.threadExpires ? ` until ${new Date(r.threadExpires).toLocaleString("en-GB")}` : ""}.`
              : `If they reply to the same card again, that reply APPENDS a new requirement - extend, never restart.`) +
            apx
          );
        })
        .join("\n\n");
      lastInjectedReply = list
        .map((r) => String(r.answer || "").trim())
        .filter(Boolean)
        .join("\n")
        .slice(0, 400) || null;
      try {
        await pi.sendMessage(
          { type: "extension", customType: "pi-notify-smart-reply", content: text, display: true, details: { replies: list.map((r) => r.id) } },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch (e1) {
        try {
          await pi.sendUserMessage(text, { deliverAs: "followUp", triggerTurn: true });
        } catch (e2) {
          lastInjectedReply = null;
          dbg(`${tag()} injection FAILED (${String(e2?.message || e2).slice(0, 160)}) -> replies NOT claimed`);
          return;
        }
      }
      await cli(["claim", ...list.map((r) => r.id)], { timeoutMs: 30_000 }).catch(() => {});
      statusBar.setReplied();
      dbg(`${tag()} inject OK: ${list.map((r) => r.id).join(",")}`);
    };
    triggerReplyCheck = tick;
    let tickN = 0;
    pollTimer = setInterval(() => {
      tick().catch((e) => dbg(`${tag()} tick ERROR: ${String(e?.message || e).slice(0, 200)}`));
      // reminder scan for THIS session's open cards (every 60s; per-card 180min gate is in the CLI)
      if (++tickN % 6 === 0 && sid && cwd) {
        cli(["remind", "--session", sid], { timeoutMs: 60_000 })
          .then((r) => {
            if (r?.sent?.length) {
              dbg(`${tag()} reminder -> ${r.sent.map((s) => `#${s.question_id} ${s.reminder}${s.ok ? "ok" : "FAILED: " + s.error}`).join(" ")}`);
              const okSent = r.sent.find((s) => s.ok);
              if (okSent) {
                statusBar.syncReminderSent({
                  questionId: okSent.question_id,
                  emailsSent: okSent.reminder,
                  lastMailAt: Date.now(),
                });
              }
            }
          })
          .catch((e) => dbg(`${tag()} remind ERROR: ${String(e?.message || e).slice(0, 200)}`));
      }
    }, 10_000);
    pollTimer.unref?.();
  }

  // ---- notification at the end of a turn (only when a level is active) ----
  pi.on("agent_settled", async (event, ctx) => {
    remember(ctx);
    const r = run;
    run = null;
    stopBeatPulse();
    // Always close the turn heartbeat on normal settlement; report explicit error if present (fire-and-forget)
    if (r?.turnId) {
      if (event?.error) fireBeat(["--turn", r.turnId, "--end", "--error", String(event.error).slice(0, 300)]);
      else fireBeat(["--turn", r.turnId, "--end"]);
    }
    // intensity resolved per level: light (>=180s) | medium (>=90s AND >=3 tools) | heavy (every turn) | off
    if (!notifyState) await refreshStatus();
    const A = notifyState?.auto || null;
    const AUTO = {
      enabled: process.env.PI_NOTIFY_AUTO !== "0" && (A ? A.auto !== false : true),
      minSeconds: A ? Number(A.minSec) : Number(process.env.PI_NOTIFY_AUTO_MIN_SEC || 90),
      minToolCalls: A ? Number(A.minTools) : Number(process.env.PI_NOTIFY_AUTO_MIN_TOOLS || 3),
      mode: A?.mode || "medium",
    };
    if (!AUTO.enabled || process.env.PI_NOTIFY_NESTED === "1" || !r || event?.aborted) {
      dbg(`${tag()} auto-notify SKIPPED (intensity=${AUTO.mode} auto=${AUTO.enabled} nested=${process.env.PI_NOTIFY_NESTED || "-"} turn=${r ? "yes" : "no"} aborted=${event?.aborted ? "yes" : "no"})`);
      return;
    }
    const secs = (Date.now() - r.t0) / 1000;
    if (r.toolCalls < AUTO.minToolCalls || secs < AUTO.minSeconds) {
      dbg(`${tag()} auto-notify SKIPPED (intensity=${AUTO.mode}: ${Math.round(secs)}s/${r.toolCalls} tool_calls < ${AUTO.minSeconds}s/${AUTO.minToolCalls})`);
      return;
    }
    const d = digest(r);
    if (!d.result) {
      dbg(`${tag()} auto-notify SKIPPED (no usable model output)`);
      return;
    }

    if (!notifyState) await refreshStatus();
    if (notifyState && !notifyState.notify) {
      if (!hintShown) {
        hintShown = true;
        ctx.ui.notify(`pi-notify-smart: nobody is notified for this session (no /notify). Enable it: /notify <email>`, "warning");
        dbg(`${tag()} auto-notify IGNORED (no receiver)`);
      }
      return;
    }

    void (async () => {
      statusBar.setSending();
      try {
        const res = await cli(
          [
            "notify",
            JSON.stringify({
              project: projectId(),
              session_id: sid,
              task_goal: d.goal || "(not specified)",
              result: d.result,
              output: d.result,
              artifacts: d.files,
              notes: `duration=${Math.round(secs)}s tool_calls=${r.toolCalls}${r.delegated ? " with_delegation" : ""}`,
              ...llmFields(),
            }),
          ],
          { timeoutMs: 360_000 },
        );
        syncWaitingFromNotify(res);
        const sent = (res.deliveries || []).filter((x) => x.ok).map((x) => x.channel).join("+") || "no channel";
        dbg(`${tag()} notify -> ${sent}${res.suppressed ? ` (suppressed: ${res.suppressed})` : ""}`);
        ctx.ui.notify(
          res.needs_human
            ? `pi-notify-smart: decision required -> ${sent}${res.suppressed ? ` (${res.suppressed})` : ""}`
            : `pi-notify-smart: task done -> ${sent}${res.suppressed ? ` (${res.suppressed})` : ""}`,
          res.needs_human ? "warning" : "info",
        );
      } catch (e) {
        statusBar.clear();
        dbg(`${tag()} notify FAILED: ${String(e?.message || e).slice(0, 240)}`);
        ctx.ui.notify(`pi-notify-smart failed: ${String(e?.message || e).slice(0, 200)}`, "warning");
      }
    })();
  });

  // ---------------- /notify ----------------
  const levelFromFlags = (f, sub) => {
    if (f.global !== undefined || sub === "global") return "global";
    if (f.project !== undefined && typeof f.project === "string") return "project";
    if (f.session !== undefined && typeof f.session === "string") return "session";
    if (f.project === true) return "project";
    if (f.session === true) return "session";
    if (sub === "project") return "project";
    return "session";
  };

  const smtpUser = (r) => `${r.smtp?.user || "?"}@${r.smtp?.host || "?"}:${r.smtp?.port || "?"}`;

  const CMD = "pi-notify-smart";
  const CMD_DEF = {
    description: "All notification settings, from inside the session: setup | status | add | remove | auto | reminder | set-sender | accounts | test | pending | thread | close | ttl | pause | timeline | web | service (session level unless global|project|session is named)",
    getArgumentCompletions: (prefix) => {
      const words = ["setup", "status", "thread", "close", "stop", "unset", "add", "remove", "add-receiver", "remove-receiver", "project", "global", "session", "auto", "light", "medium", "heavy", "off", "reminder", "set-sender", "accounts", "forget", "test", "pending", "ttl", "pause", "resume", "timeline", "web", "store", "service", "dedupe", "dry", "help"];
      const p = String(prefix || "");
      const parts = p.split(/\s+/);
      // second word of a receiver command: the level
      const firstWord = parts[0].toLowerCase();
      // second-level completions: sub-commands for the viewers, the level for the settings commands
      if (parts.length === 2 && ["service", "timeline"].includes(firstWord)) {
        const subs = firstWord === "service" ? ["status", "logs", "start", "stop", "restart", "enabled"] : ["status", "index", "show"];
        const hits = subs.filter((w) => w.startsWith(parts[1] || ""));
        return hits.length ? hits.map((v) => ({ value: `${parts[0]} ${v}`, label: `${parts[0]} ${v}` })) : null;
      }
      if (parts.length === 2 && ["add", "remove", "add-receiver", "remove-receiver", "stop", "unset", "auto", "reminder", "setup"].includes(firstWord)) {
        const lvl = ["global", "project", "session"].filter((w) => w.startsWith(parts[1] || ""));
        return lvl.length ? lvl.map((v) => ({ value: `${parts[0]} ${v}`, label: `${parts[0]} ${v}` })) : null;
      }
      const hits = words.filter((w) => w.startsWith(parts[0] || ""));
      if (!hits.length) return null;
      return hits.map((v) => ({ value: v, label: v }));
    },
    handler: async (args, ctx) => {
      remember(ctx);
      const tokens = splitArgs(args);
      const first = (tokens[0] || "").toLowerCase();
      const f = flagsOf(tokens.slice(1));
      const say = (m, kind = "info") => ctx.ui.notify(m, kind);

      // A lost dialog (pi-web does not always render input dialogs) must NEVER block the session.
      const PROMPT_TIMEOUT_MS = Number(process.env.PI_NOTIFY_PROMPT_TIMEOUT_MS || 45000);
      const withTimeout = (promise, label) =>
        Promise.race([
          Promise.resolve(promise),
          new Promise((res) => setTimeout(() => res({ __timeout: true }), PROMPT_TIMEOUT_MS)),
        ]).then((v) => {
          if (v && v.__timeout) {
            dbg(`${tag()} ${label}: no answer from dialog after ${Math.round(PROMPT_TIMEOUT_MS / 1000)}s (cancelled)`);
            return null;
          }
          return v;
        });
      const ask = async (title, def) => {
        if (typeof ctx.ui?.input !== "function") return null;
        const v = await withTimeout(ctx.ui.input(title, def), `input(${title.slice(0, 24)})`);
        return v == null ? null : String(v).trim();
      };
      const confirm = async (title, def) => {
        if (typeof ctx.ui?.confirm !== "function") return null;
        const v = await withTimeout(ctx.ui.confirm(title, def), "confirm");
        return v == null ? null : v !== false && String(v) !== "false";
      };

      // /notify  |  /notify status
      if (!tokens.length || first === "status" || first === "state") {
        const s = await refreshStatus();
        say(statusText(s), s?.notify ? "info" : "warning");
        return;
      }
      // /pi-notify-smart setup [global|project|session]  -> guided configuration of ONE level:
      // scope, sender + SMTP/IMAP rights, receivers, reminders, intensity. Default scope: GLOBAL.
      if (first === "setup" || first === "wizard") {
        const level0 = levelFromFlags({ global: f.global, project: typeof f.project === "string" ? f.project : undefined, session: f.session }, "setup");
        let level = level0 === "session" && !f.session ? "global" : level0;
        // the scope may be typed as a word: /pi-notify-smart setup project   ·   setup session
        let word = String(tokens[1] || "").toLowerCase();
        if (["global", "project", "session"].includes(word)) {
          level = word;
          // the scope word must not be mistaken for the sender address typed after setup
          if (f._ && f._[0] && String(f._[0]).toLowerCase() === word) f._ = f._.slice(1);
        }
        else if (level === "global" && f.global === undefined && f.project === undefined && f.session === undefined && !process.env.PI_NOTIFY_SETUP_QUIET) {
          const ans = String((await ask("Scope of this setup: global (all of Pi) / project / session   [Enter = global]", "global")) || "global").toLowerCase();
          if (/^(p|proj|project)$/.test(ans)) level = "project";
          else if (/^(s|sess|session)$/.test(ans)) level = "session";
          else level = "global";
        }
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        const st = await refreshStatus();
        const cur = st?.sender || "";
        const scopeTxt = level === "global" ? "all of Pi (global)" : `the ${level} level${key ? ` (${key})` : ""}`;
        say(`pi-notify-smart setup — 4 questions, everything written on ${scopeTxt}:
  1) which mailbox SENDS   2) its SMTP/IMAP rights   3) who RECEIVES   4) how often it may REMIND.
Scope: ${scopeTxt}${level === "global" ? "  (change it with: /pi-notify-smart setup project  ·  setup session)" : ""}
Current: ${cur || "no sender"} | receivers: ${st?.notify ? (st.receivers || []).join(", ") : "nobody"} | reminders: ${reminderText(st?.reminder)} | intensity: ${st?.auto?.mode || "medium"}
Passwords are typed into a dialog then stored in a 0600 file (never in argv, never shown back).
If your UI shows no dialog, use: /pi-notify-smart set-sender <you@gmail.com> --pass-file ~/pass.txt`, "info");
        const from = (f._ && f._[0]) || (await ask("Sending mailbox (the address notifications come FROM):", (cur.match(/<([^>]+)>/) || [])[1] || "")) || "";
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) {
          say(`setup stopped: "${from}" is not a valid address`, "warning");
          return;
        }
        const smtpHost = (await ask("SMTP host (how Pi sends):", "smtp.gmail.com")) || "smtp.gmail.com";
        const smtpPort = Number(await ask("SMTP port (587 = STARTTLS, 465 = TLS):", "587")) || 587;
        const account = (await ask("Account name to store these rights under:", `pi-${from.split("@")[0]}`)) || `pi-${from.split("@")[0]}`;
        let smtpPass = typeof f["pass-file"] === "string" ? null : await ask(`App password of ${from} (provider webmail settings > app passwords):`, "");
        if (!smtpPass && typeof f["pass-file"] === "string") smtpPass = readPassFile(f["pass-file"]);
        if (!smtpPass) {
          say(`setup stopped: no password for ${from}.
Alternative without a dialog: /pi-notify-smart set-sender ${from} --pass-file ~/pass.txt --account ${account}`, "warning");
          return;
        }
        const wantImap = await confirm("Listen for your replies in this mailbox (IMAP)? (recommended: answering an email then feeds the session back)", "yes");
        const imap = {};
        const creds = { smtpPass };
        if (wantImap) {
          imap.host = (await ask("IMAP host:", "imap.gmail.com")) || "imap.gmail.com";
          imap.port = Number(await ask("IMAP port:", "993")) || 993;
          imap.user = (await ask("IMAP user (= same mailbox):", from)) || from;
          imap.mailbox = (await ask("Mailbox to watch:", "INBOX")) || "INBOX";
          const ip = typeof f["imap-pass-file"] === "string" ? readPassFile(f["imap-pass-file"]) : await ask("IMAP password (often the same app password):", "");
          if (ip) creds.imapPass = ip;
        }
        const recvDefault = (st?.receivers && st.receivers.length) ? st.receivers.join(",") : from;
        const to = (await ask("Who RECEIVES the notifications of this level (comma-separated):", recvDefault)) || recvDefault;
        // 4) how hard may it nag an unanswered card (reminders), at THIS level
        const remCur = st?.reminder || {};
        const remDefault = remCur.enabled === false || remCur.reminders === 0 ? "0" : `${remCur.reminders ?? 4} ${remCur.intervalMin ?? 30}`;
        const remAns = String((await ask("REMINDERS while a card is unanswered: how many, every how many minutes? (0 = never remind):", remDefault)) ?? "").trim().toLowerCase();
        const remOff = /(^|\s)(0|off|never|no)(\s|$)/.test(remAns) || /^0/.test(remAns);
        const remNums = (remAns.match(/\d+/g) || []).map(Number);
        // 5) intensity of the automatic notifications at THIS level (Enter = keep)
        const autoAns = String((await ask(`Intensity of automatic notifications [${st?.auto?.mode || "medium"}]: light / medium / heavy / off (Enter = keep)`, "")) ?? "").trim().toLowerCase();
        const autoMode = ["light", "medium", "heavy", "off"].includes(autoAns) ? autoAns : null;
        try {
          const r = await cli([
            "prefs", "set-sender", "--level", level, ...(key ? ["--key", key] : []), "--from", from,
            "--account", account, "--smtp-host", smtpHost, "--smtp-port", String(smtpPort),
            "--smtp-secure", String(smtpPort === 465), "--smtp-user", from,
            ...(imap.host ? ["--imap-host", imap.host, "--imap-port", String(imap.port), "--imap-user", imap.user, "--mailbox", imap.mailbox] : []),
            "--creds-stdin",
          ], { stdin: JSON.stringify(creds), timeoutMs: 120_000 });
          if (!r.ok) {
            say(`setup: sender REFUSED: ${r.error}`, "error");
            return;
          }
          const r2 = await cli(["prefs", "set", "--level", level, ...(key ? ["--key", key] : []), "--to", to, "--project", projectId(), "--cwd", cwd || process.cwd()]);
          if (!r2.ok) {
            say(`setup: receivers refused: ${r2.error}`, "error");
            return;
          }
          // the reminder policy is written on the SAME level the setup is scoped to
          const remCmd = ["prefs", "reminder", "--level", level, ...(key ? ["--key", key] : [])];
          if (!remAns) remCmd.push("--unset"); // Enter = inherit the level above, nothing invented
          else if (remOff) remCmd.push("--off", "--max", "0");
          else {
            if (remNums.length) remCmd.push("--max", String(remNums[0]));
            if (remNums.length > 1) remCmd.push("--every", String(remNums[1]));
          }
          const r4 = await cli(remCmd);
          const r5 = autoMode ? await cli(["prefs", "auto", "--mode", autoMode, "--level", level, ...(key ? ["--key", key] : [])]) : null;
          if (r4 && r4.ok === false) say(`setup: reminders refused: ${r4.error}`, "warning");
          // the built-in test is a bonus, never a reason to lose the summary: an unreachable
          // mailbox must not abort the wizard
          let r3 = null;
          let testErr = null;
          try {
            r3 = await cli(["prefs", "test", "--project", projectId(), ...(sid ? ["--session", sid] : [])], { timeoutMs: 45_000 });
          } catch (e) {
            const m = String((e && e.message) || e);
            testErr = /SIGTERM|killed|timed out|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(m)
              ? "the mailbox did not answer in 45s (check host / port / network)"
              : m.slice(0, 140);
          }
          const s2 = await refreshStatus();
          say(`setup done — everything below was written on ${scopeTxt}.
sender: ${r.from} via account ${r.account} (${smtpUser(r)})
receivers [${level}]: ${(s2?.receivers || []).join(", ")}
reply mailbox watched: ${s2?.reply_mailbox || "imap off"}
reminders [${level}]: ${reminderText(r4?.reminder || s2?.reminder)}
intensity [${level}]: ${r5?.ok ? `${autoMode} (just set)` : s2?.auto?.mode || "medium"}
test notification: ${r3?.delivered?.length ? "DELIVERED -> check your inbox and REPLY to it (a 2nd reply = append)" : `not delivered (${testErr || r3?.suppressed || (r3?.deliveries || []).map((d) => d.skipped || d.error).join(",") || "no channel configured yet"})`}
  (the configuration itself IS written: /pi-notify-smart test retries it later)
Next: /pi-notify-smart status · add receivers: /pi-notify-smart add <email> · reminders: /pi-notify-smart reminder 3 · timeline: http://<LAN>:8790/timeline`, "info");
        } catch (e) {
          say(`pi-notify-smart setup: ${e.message}`, "error");
        }
        return;
      }
      // /pi-notify-smart thread  -> the open card(s) of this session and their replies
      // /pi-notify-smart thread dedupe [dry] -> mark old exact repeats so they stop waking the agent
      if (first === "thread" && (tokens[1] || "").toLowerCase() === "dedupe") {
        const r = await cli(["thread", "dedupe", ...(String(tokens[2]).toLowerCase() === "dry" ? ["--dry"] : [])]);
        say(`thread dedupe: ${r.marked ?? 0} repeat(s) marked as already-seen out of ${r.scanned ?? "?"} replies${r.dryRun ? " (dry run, nothing changed)" : ""}. They stay on the card page but are no longer fed to the agent.`, "info");
        return;
      }
      if (first === "thread" || first === "threads") {
        try {
          const r = await cli(["thread", "list", "--session", sid || "-", "--project", projectId()]);
          const rows = (r.threads || []).map((t) => {
            const reps = (t.replies || []).map((x) => `  #${x.seq} ${x.mode === "append" ? "APPEND" : "answer"} (${x.source}): ${x.answer}`.slice(0, 160));
            return [`#${t.id} [${t.kind || "?"}] ${t.replyCount || 0} reply(ies), open until ${new Date(t.expires).toLocaleString("en-GB")}`, ...reps].join("\n");
          });
          say(rows.join("\n") || `no open card for this session${r.answered ? ` (${r.answered} answered card(s) still open for appends)` : ""}\nReply to an email card, or use its web page: answering again APPENDS a requirement.`, "info");
        } catch (e) {
          say(`pi-notify-smart: ${e.message}`, "error");
        }
        return;
      }
      // /pi-notify-smart close [<qid>]  -> close the card(s) of this session (stops reminders)
      if (first === "close") {
        try {
          const qid = typeof f._ === "object" ? f._[0] : null;
          const r = await cli(["thread", "close", ...(qid ? [qid] : []), "--session", sid || "-", "--project", projectId()]);
          if (r.closed?.length) statusBar.clear();
          say(`closed ${r.closed?.length || 0} card(s)${r.closed?.length ? `: ${r.closed.join(",")}` : ""} (no more reminder emails)`, "info");
        } catch (e) {
          say(`pi-notify-smart: ${e.message}`, "error");
        }
        return;
      }
      // /pi-notify-smart auto <light|medium|heavy|off|[seconds]>  (alias: /notify light, /notify medium, /notify heavy, /notify off)
      if (first === "auto" || ["light", "medium", "heavy", "off"].includes(first)) {
        const mode = first === "auto" ? String(f._[0] || f.mode || "get") : first;
        const level = levelFromFlags({ global: f.global, project: f.project, session: f.session }, "auto");
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        try {
          const r = await cli([
            "prefs",
            "auto",
            "--mode",
            mode,
            "--level",
            level,
            ...(key ? ["--key", key] : []),
            ...(f["min-sec"] ? ["--min-sec", String(f["min-sec"])] : []),
            ...(f["min-tools"] ? ["--min-tools", String(f["min-tools"])] : []),
          ]);
          if (!r.ok) {
            say(`pi-notify-smart: ${r.error}`, "warning");
            return;
          }
          await refreshStatus();
          const a = r.auto;
          say(`intensity [${level}] = ${a.mode} (min ${a.minSec}s / ${a.minTools} tool_calls, source ${a.source})
light: long turns only | medium: default | heavy: every completed turn | off: never automatic`, "info");
        } catch (e) {
          say(`pi-notify-smart: ${e.message}`, "error");
        }
        return;
      }
      if (first === "reminder" || first === "reminders" || first === "remind") {
        // how many reminder emails an unanswered card may send: session > project > global > default
        const rest = tokens.slice(1);
        const word = String(rest[0] || "").toLowerCase();
        let named = null;
        if (["global", "project", "session"].includes(word)) {
          named = word;
          rest.shift();
        }
        const level = named || levelFromFlags(f, first);
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        const low = rest.map((x) => String(x).toLowerCase());
        const nums = rest.filter((x) => /^\d+$/.test(x)).map(Number);
        const args = ["prefs", "reminder", "--level", level, ...(key ? ["--key", key] : [])];
        if (low.includes("off") || low.includes("never")) args.push("--off");
        if (low.includes("on")) args.push("--on");
        if (low.includes("unset") || low.includes("default")) args.push("--unset");
        if (nums.length) args.push("--max", String(nums[0]));
        const ev = low.indexOf("every");
        if (ev >= 0 && /^\d+$/.test(rest[ev + 1] || "")) args.push("--every", String(rest[ev + 1]));
        else if (nums.length > 1) args.push("--every", String(nums[1])); // `reminder 3 20` = 3 reminders every 20 min
        if (f.every !== undefined) args.push("--every", String(f.every));
        const r = await cli(args);
        if (!r.ok) {
          say(`pi-notify-smart: ${r.error}`, "error");
          return;
        }
        const P = r.reminder || {};
        await refreshStatus();
        const how = P.enabled && P.reminders > 0 ? `${P.reminders} reminder(s), every ${P.intervalMin} min` : "no reminder (0 or off)";
        say(
          `reminders [${level}] -> ${how}${P.source ? ` (rule: ${P.source})` : ""}${nums.length || low.length ? "" : "\nset it with: /pi-notify-smart reminder 3   ·   reminder 5 every 20   ·   reminder off   ·   reminder default   ·   reminder global 2"}`,
          "info",
        );
        return;
      }

      if (first === "ack" || first === "progress" || first === "halted" || first === "images") {
        // the three status-card switches + inline images: same one door, same per-level logic
        const rest = tokens.slice(1);
        const word = String(rest[0] || "").toLowerCase();
        let named = null;
        if (["global", "project", "session"].includes(word)) {
          named = word;
          rest.shift();
        }
        const level = named || levelFromFlags(f, first);
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        const low = rest.map((x) => String(x).toLowerCase());
        const numAfter = (w) => {
          const i = low.indexOf(w);
          return i >= 0 && /^\d+(\.\d+)?$/.test(rest[i + 1] || "") ? rest[i + 1] : null;
        };
        const bare = rest.filter((x) => /^\d+(\.\d+)?$/.test(x)).map(String);
        const args = ["prefs", first, "--level", level, ...(key ? ["--key", key] : [])];
        if (low.includes("off") || low.includes("never")) args.push("--off");
        if (low.includes("on")) args.push("--on");
        if (low.includes("unset") || low.includes("default")) args.push("--unset");
        let bi = 0;
        const take = (flag, word) => {
          const v = numAfter(word) ?? (bare[bi] !== undefined && low.indexOf(word) < 0 ? bare[bi++] : undefined);
          if (v !== undefined && v !== null) args.push(flag, String(v));
        };
        if (first === "ack") take("--throttle", "throttle");
        if (first === "progress") {
          take("--first", "first");
          take("--every", "every");
          take("--max", "max");
        }
        if (first === "halted") take("--after", "after");
        if (first === "images") {
          take("--max", "max");
          take("--mb", "mb");
          take("--mbtotal", "mbtotal");
          if (low.includes("detect")) args.push("--detect", "1");
          if (low.includes("nodetect")) args.push("--detect", "0");
        }
        const r = await cli(args);
        if (!r.ok) {
          say(`pi-notify-smart: ${r.error}`, "error");
          return;
        }
        await refreshStatus();
        const P = r[first] || {};
        const how =
          first === "ack"
            ? `${P.enabled ? `on (receipt quoted, throttle ${P.throttleSec}s)` : "off"}`
            : first === "progress"
              ? `${P.enabled ? `on (first ${P.firstMin}m, then every ${P.everyMin}m, max ${P.maxCards} cards/turn)` : "off"}`
              : first === "halted"
                ? `${P.enabled ? `on (alert after ${P.afterMin}m without heartbeat)` : "off"}`
                : `${P.enabled ? `on (max ${P.maxImages} images, ${P.maxMbPerImage}MB each / ${P.maxTotalMb}MB total, auto-detect ${P.autoDetect ? "on" : "off"})` : "off"}`;
        say(`${first} [${level}] -> ${how} (rule: ${P.source})`, "info");
        return;
      }

      if (first === "help") {
        say(HELP.join("\n"), "info");
        return;
      }
      if (first === "accounts") {
        try {
          const r = await cli(["prefs", "accounts"]);
          const rows = (r.accounts || []).map((a) => `${a.name}: smtp=${a.smtp?.user || "-"}@${a.smtp?.host || "-"} secret=${a.smtp?.secret?.set ? "yes" : "no"} imap=${a.imap?.user || "-"}`);
          say(rows.join("\n") || "no account", "info");
        } catch (e) {
          say(`pi-notify-smart: ${e.message}`, "error");
        }
        return;
      }
      if (first === "test") {
        try {
          const chan = ["email", "sms", "both"].includes(String(tokens[1] || "").toLowerCase()) ? String(tokens[1]).toLowerCase() : null;
          if (chan && chan !== "email") {
            const msg = tokens.slice(2).join(" ") || "pi-notify-smart channel test";
            const r = await cli(["channel", JSON.stringify({ channel: chan, message: msg })]);
            say(`channel test (${chan}): ${JSON.stringify(r).slice(0, 200)}`, r?.email?.ok || r?.sms?.ok ? "info" : "warning");
            return;
          }
          let r = null;
          let terr = null;
          statusBar.setSending();
          try {
            r = await cli(["prefs", "test", "--project", projectId(), ...(sid ? ["--session", sid] : []), ...(f.msg ? ["--msg", String(f.msg)] : [])], { timeoutMs: 90_000 });
          } catch (e) {
            const m = String((e && e.message) || e);
            terr = /SIGTERM|killed|timed out|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(m)
              ? "the mailbox did not answer in 90s (host / port / network, or the mailbox is down)"
              : m.slice(0, 140);
          }
          if (!r) {
            statusBar.clear();
            say(`pi-notify-smart test: the send did not finish — ${terr}.
Check the rights with /pi-notify-smart status, the mailbox rights with /pi-notify-smart accounts.`, "error");
            return;
          }
          await refreshStatus();
          syncWaitingFromNotify(r);
          say(`pi-notify-smart test: ${r.delivered?.length ? `delivered via ${r.delivered.join("+")}` : `nothing (${r.suppressed || r.deliveries?.map((d) => d.skipped || d.error).join(",")})`} [${r.route?.scope} -> ${(r.route?.to || []).join(",")}]`, r.delivered?.length ? "info" : "warning");
        } catch (e) {
          say(`pi-notify-smart: ${e.message}`, "error");
        }
        return;
      }

      // /notify set-sender <email> [level] [account/flags]
      if (first === "set-sender" || first === "sender") {
        // "My Agent <a@b.c>" arrives as several tokens: re-join the full sender
        let from = typeof f.from === "string" ? f.from : null;
        if (!from) {
          const parts = [];
          let i = 0;
          while (i < f._.length) {
            parts.push(f._[i]);
            const consumed = /@/.test(f._[i]);
            i++;
            if (consumed) break;
          }
          from = parts.join(" ").trim() || null;
          f._.splice(0, i);
        }
        if (!from) {
          say("usage: /notify set-sender <sender-email> [--session|--project|--global] [--account name]", "warning");
          return;
        }
        const level = levelFromFlags({ global: f.global, project: f.project, session: f.session }, first);
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        let account = typeof f.account === "string" ? f.account : null;
        let smtp = {
          host: typeof f["smtp-host"] === "string" ? f["smtp-host"] : undefined,
          port: typeof f["smtp-port"] === "string" ? Number(f["smtp-port"]) : undefined,
          secure: f["smtp-secure"] === true ? true : typeof f["smtp-secure"] === "string" ? f["smtp-secure"] !== "false" : undefined,
          user: typeof f["smtp-user"] === "string" ? f["smtp-user"] : undefined,
        };
        const imap = {
          host: typeof f["imap-host"] === "string" ? f["imap-host"] : undefined,
          port: typeof f["imap-port"] === "string" ? Number(f["imap-port"]) : undefined,
          secure: f["imap-secure"] === true ? true : typeof f["imap-secure"] === "string" ? f["imap-secure"] !== "false" : undefined,
          user: typeof f["imap-user"] === "string" ? f["imap-user"] : undefined,
          mailbox: typeof f.mailbox === "string" ? f.mailbox : undefined,
        };
        const wantCreds = f["with-creds"] === true || f.pass === true || (!account && (smtp.host || smtp.user));

        // passwords: NEVER in argv -> UI prompts (or a file) then stdin
        let creds = {};
        const readPassFile = (p) => {
          try {
            const v = fs.readFileSync(String(p), "utf8").trim();
            if (!v) return null;
            dbg(`${tag()} password read from a file (never displayed)`);
            return v;
          } catch (e) {
            say(`cannot read ${p}: ${e.message}`, "error");
            return null;
          }
        };
        if (typeof f["pass-file"] === "string") creds.smtpPass = readPassFile(f["pass-file"]);
        if (typeof f["imap-pass-file"] === "string") creds.imapPass = readPassFile(f["imap-pass-file"]);
        // a lost dialog (UI unsupported or closed) must NEVER block the session.
        // In a command context pi-web does not always render dialogs: we use a short
        // timeout and explain how to enter the rights (settings page / CLI stdin / MCP env).
        const wantCredsForced = f["no-prompt"] === true ? false : wantCreds || f["prompt"] === true;
        if (wantCredsForced) {
          dbg(`${tag()} set-sender: ui=[${Object.keys(ctx.ui || {}).join(",")}] dialog_timeout=${PROMPT_TIMEOUT_MS}ms`);
          if (!smtp.host) smtp.host = await ask("SMTP host of the sending mailbox (e.g. smtp.gmail.com):", "smtp.gmail.com");
          if (!smtp.port) smtp.port = Number(await ask("SMTP port:", "587")) || 587;
          smtp.secure = smtp.port === 465;
          if (!smtp.user) smtp.user = await ask("SMTP user (= the sending address, same as the sender):", from);
          if (!account) account = await ask("Name of the account to create (e.g. gmail-these):", `pi-${(smtp.user || from || "").split("@")[0]}`);
          if (!creds.smtpPass && typeof ctx.ui.input === "function") creds.smtpPass = await ask(`SMTP password / app-password of ${smtp.user || from} (stored in a 0600 file):`, "");
          const withImap = creds.imapPass || imap.host ? true : await withTimeout(ctx.ui.confirm("Also listen to replies in this mailbox (IMAP)?", "Otherwise email replies will not be collected."), "confirm(IMAP)");
          if (withImap) {
            if (!imap.host) imap.host = await ask("IMAP host:", "imap.gmail.com");
            if (!imap.port) imap.port = Number(await ask("IMAP port:", "993")) || 993;
            if (!imap.user) imap.user = await ask("IMAP user:", smtp.user);
            if (!imap.mailbox) imap.mailbox = await ask("Mailbox to watch:", "INBOX");
            if (!creds.imapPass) creds.imapPass = await ask("IMAP password:", "");
          }
          const missing = [!smtp.host && "SMTP host", !smtp.user && "SMTP user", !account && "account name", !creds.smtpPass && "SMTP password"].filter(Boolean);
          if (missing.length) {
            say(`setting the sender was interrupted: ${missing.join(", ")} not provided (dialog cancelled or unsupported here).\nAlternative: the pi-notify settings page (password field, written to a 0600 file) or pi-web Settings > MCP (env PI_NOTIFY_SMTP_*).`, "warning");
            return;
          }
        }

        try {
          const r = await cli(
            [
              "prefs",
              "set-sender",
              "--level",
              level,
              ...(key ? ["--key", key] : []),
              "--from",
              from,
              ...(account ? ["--account", account] : []),
              ...(smtp.host ? ["--smtp-host", smtp.host] : []),
              ...(smtp.port ? ["--smtp-port", String(smtp.port)] : []),
              ...(smtp.secure !== undefined ? ["--smtp-secure", String(smtp.secure)] : []),
              ...(smtp.user ? ["--smtp-user", smtp.user] : []),
              ...(imap.host ? ["--imap-host", imap.host] : []),
              ...(imap.port ? ["--imap-port", String(imap.port)] : []),
              ...(imap.user ? ["--imap-user", imap.user] : []),
              ...(imap.mailbox ? ["--mailbox", imap.mailbox] : []),
              "--creds-stdin",
            ],
            { stdin: JSON.stringify(creds), timeoutMs: 120_000 },
          );
          if (!r.ok) {
            const known = (r.accounts || []).map((a) => `${a.name}(${a.smtp_user || "no user"})`).join(", ");
            say(`sender REFUSED: ${r.error}\nknown accounts: ${known || "none"}\n${r.needs || ""}`, "error");
            return;
          }
          say(`sender [${r.level}] = ${r.from} via account ${r.account} (${r.smtp.user}@${r.smtp.host}:${r.smtp.port}, password ${r.smtp.has_password ? "saved" : "MISSING"})`, "info");
          await refreshStatus();
        } catch (e) {
          say(`pi-notify-smart: ${e.message}`, "error");
        }
        return;
      }

      // ---- everything else the human may want, without leaving the session ----
      if (first === "pause" || first === "resume") {
        const r = await cli(["pause", first === "pause" ? "on" : "off"]);
        await refreshStatus();
        say(
          first === "pause"
            ? `notifications PAUSED${r.paused ? "" : " (the pause flag was NOT set!)"}: nothing is sent automatically; /pi-notify-smart resume puts it back. Reply links of cards already sent still work.`
            : "notifications resumed: the routing decides again who is notified.",
          first === "pause" ? "warning" : "info",
        );
        return;
      }
      if (first === "secret" || first === "input" || first === "pass") {
        // 🔐 an input window for a credential (SSH password, sudo, passphrase, 2FA)
        const sub = tokens[1] || "status";
        const allowed = new Set(["status", "cancel", "release", "ask", "purge"]);
        if (!allowed.has(sub)) {
          say('usage: /pi-notify-smart secret [status | ask --prompt "root@db-1\'s password:" --target root@db-1 | cancel <id> | release <id> | purge]', "warning");
          return;
        }
        const tail = tokens.slice(2).filter(Boolean);
        if (sub === "ask") {
          const r = await cli(["secret", "request", "--project", projectId(), "--session", sid, ...tail], { timeoutMs: 120_000 });
          say(
            r?.question_id
              ? `🔐 ${r.ok ? "card sent" : "window open, but the mail failed"} · card #${r.question_id} · id ${r.secret?.id}\ninput page: ${r.secret?.input_page || "?"}\nthe command opens it with: node ${CLI} secret run ${r.secret?.id} --stdin -- <command>`
              : `could not open an input window: ${r?.error || r?.skipped || "?"}`,
            r?.question_id ? "info" : "warning",
          );
          return;
        }
        const r = await cli(["secret", sub, ...tail], { timeoutMs: sub === "purge" ? 60_000 : 90_000 });
        if (sub === "status") {
          const rows = (r.requests || []).map((x) => `#${x.id} [${x.project}] ${x.status} · ${x.prompt}${x.target ? ` → ${x.target}` : ""} · closes ${new Date(x.expires).toLocaleString("en-GB")}`);
          say(rows.length ? `${r.open} input window(s) open:\n${rows.join("\n")}` : "no input window open right now", "info");
        } else say(JSON.stringify(r).slice(0, 500), "info");
        return;
      }
      if (first === "blocked") {
        const sub = tokens[1] || "request";
        const tail = tokens.slice(2).filter(Boolean);
        if (sub === "request") {
          const r = await cli(["blocked", "request", "--project", projectId(), "--session", sid, "--title", tail.join(" ") || "Pi needs your go-ahead"], { timeoutMs: 120_000 });
          say(r?.question_id ? `⏸ card sent · #${r.question_id}` : `could not send: ${r?.error || r?.skipped || "?"}`, r?.question_id ? "info" : "warning");
          return;
        }
        const r = await cli(["blocked", "resolve", ...tail], { timeoutMs: 30_000 });
        say(JSON.stringify(r).slice(0, 300), "info");
        return;
      }
      if (first === "watch") {
        const sub = tokens[1] || "status";
        const tail = tokens.slice(2).filter(Boolean);
        const allowed = new Set(["status", "once", "dry", "detect", "on", "off", "add"]);
        if (!allowed.has(sub)) {
          say("usage: /pi-notify-smart watch [status | once | detect [agent] | on | off | add <id> --home <dir> [--kind codex] [--project <level>] [--resume-command '[\"codex\",\"resume\"]'])", "warning");
          return;
        }
        const r = await cli(["watch", sub, ...tail], { timeoutMs: 120_000 });
        if (sub === "status") {
          const ag = (r.agents || []).map((a) => `${a.id} [${a.kind}] ${a.exists ? "found" : "MISSING"} ${a.home || ""}${a.resumeEnabled ? ` · auto-restart: ${a.command}` : a.resumeConfigured ? " · restart command set (not enabled)" : " · no restart command"}`).join("\n") || "no agent configured: /pi-notify-smart watch add codex --home ~/.codex";
          say(`watching external agents: ${r.enabled ? "ON" : "OFF (switch with: watch on)"}\n${ag}\nopen cards awaiting your answer: ${(r.openCards || []).length}`, r.enabled ? "info" : "warning");
        } else if (sub === "once" || sub === "dry") {
          say(`watch scan: ${r.seen ?? 0} session(s) seen · ${r.cards?.length || 0} card(s) ${sub === "dry" ? "(dry: nothing sent)" : "sent"} · ${r.resumes?.length || 0} restart(s)${r.skipped?.length ? ` · skipped: ${r.skipped.map((x) => `${x.agent}: ${x.reason}`).join("; ")}` : ""}`, r.cards?.length ? "warning" : "info");
        } else {
          say(JSON.stringify(r).slice(0, 900), "info");
        }
        return;
      }
      if (first === "pending" || first === "cards") {
        const r = await cli(["pending"]);
        const rows = (r.pending || []).map((q) => `#${q.id} [${q.project}] ${q.url || q.link}`);
        say(rows.join("\n") || "no open card right now", "info");
        return;
      }
      if (first === "ttl") {
        const arg = String(tokens[1] || "").trim();
        const r = await cli(["prefs", "ttl", ...(arg ? [arg] : [])]);
        say(
          r.ok
            ? `a card stays replyable for ${r.ttlMinutes} min (each reply refreshes the thread); /pi-notify-smart ttl <minutes> to change`
            : `pi-notify-smart: ${r.error}`,
          r.ok ? "info" : "error",
        );
        return;
      }
      if (first === "forget") {
        const r = await cli(["prefs", "forget", String(tokens[1] || "").trim()]);
        say(
          r.ok
            ? `account ${r.forgotten}${r.user ? ` (${r.user})` : ""} forgotten: ${r.secrets_dropped.length} secret file(s) deleted · ${r.note}`
            : `pi-notify-smart: ${r.error}`,
          r.ok ? "info" : "error",
        );
        return;
      }
      if (first === "store" || first === "paths") {
        // where the data actually is (and how to move a store that was created in the wrong place)
        const what = String(tokens[1] || "where").toLowerCase();
        try {
          if (what === "migrate" || what === "move" || what === "pointer") {
            const from = tokens[2] && !tokens[2].startsWith("--") ? tokens[2] : null;
            const r = await cli(["store", what === "move" ? "migrate" : what, ...(from ? ["--from", from] : []), ...(tokens.includes("--force") ? ["--force"] : [])]);
            if (what === "pointer") say(r.ok ? `store pointer written: ${r.pointer}` : `store pointer: ${r.reason}`, r.ok ? "info" : "warning");
            else
              say(
                r.nothing
                  ? r.nothing
                  : `store moved: ${r.from}\n  -> ${r.to}   (config: ${r.config?.copied || JSON.stringify(r.config)})\n  pointer: ${r.pointer}\n  ${r.next}`,
                "info",
              );
          } else {
            const r = await cli(["store", "where"]);
            const st = r.store || {};
            say(`pi-notify-smart data (resolved from: ${st.source}):
  config:   ${st.config}${st.configExists ? "" : "   (does not exist yet)"}
  run root: ${st.runRoot}
  secrets:  ${st.secretsDir}
  inbox:    ${st.inbox}
  state:    ${st.state}
  timeline: ${st.timeline}
  pointer:  ${st.pointer}${st.pointerExists ? "  (present)" : "  (none)"}`, "info");
          }
        } catch (e) {
          say(`pi-notify-smart store: ${e.message}`, "error");
        }
        return;
      }
      if (first === "web" || first === "pages" || first === "links") {
        const r = await cli(["pages"]);
        const open = (r.pending || []).length;
        say(`pi-notify-smart pages (LAN only, same service):\nsettings: ${r.settings}\ntimeline:   ${r.timeline}\ncards open: ${open}${open ? "\n" + (r.pending || []).map((q) => `  #${q.id} ${q.url}`).join("\n") : ""}`, "info");
        return;
      }
      if (first === "timeline" || first === "tl") {
        const sub = String(tokens[1] || "status").toLowerCase();
        const r = await cli(["timeline", ...tokens.slice(1)]);
        const T = r.totals || {};
        if (sub === "status") {
          const by = (r.projects || []).map((x) => `${x.project}(${x.sessions?.length ?? 0} session(s), ${x.turns ?? x.turnsCount ?? 0} turn(s))`).join("\n  ");
          say(`timeline: ${T.projects ?? 0} project(s), ${T.sessions ?? 0} session(s), ${T.turns ?? 0} turn card(s), ${T.cards ?? 0} notification card(s), ${T.summaries ?? 0} summary(ies)${by ? `\n  ${by}` : ""}\nlive now: ${(r.live || []).map((x) => x.sid || x.sessionId).join(", ") || "none"}\nnext: /pi-notify-smart timeline index --summarize  ·  /pi-notify-smart timeline show <sessionId>  ·  /pi-notify-smart web`, "info");
        } else if (sub === "index") {
          const t2 = r.totals || r;
          say(`timeline indexed: ${t2.sessions ?? r.sessions ?? "?"} session(s), ${t2.turns ?? r.turns ?? "?"} turn card(s)${r.summarized ? `, ${r.summarized} summary(ies) written by Pi's model` : ""}`, "info");
        } else {
          const sess = (r.sessions || []).map((x) => `  ${x.id || x.sessionId} — ${x.project || "?"} ${x.turns ?? "?"} turn(s)`).join("\n");
          say(sess || JSON.stringify(r).slice(0, 900), "info");
        }
        return;
      }
      if (first === "recover") {
        const adopt = tokens.slice(1).some((x) => /^(--)?adopt$/i.test(x));
        const r = await recoverOnStart(ctx, { adopt });
        if (!r?.ok) {
          say(`recover failed: ${r?.error || "unavailable"}`, "warning");
          return;
        }
        const lines = [];
        if (r.adopted) lines.push(`adopted into this session: ${r.adopted.cards} card(s), ${r.adopted.replies} reply(ies)`);
        lines.push(`this session: ${(r.ownCards || []).length} open card(s), ${(r.ownReplies || []).length} pending reply(ies)`);
        if ((r.projectCards || []).length || (r.projectReplies || []).length) {
          lines.push(`other sessions in ${projectId()}: ${(r.projectCards || []).length} open card(s), ${(r.projectReplies || []).length} pending reply(ies) -> run /pi-notify-smart recover adopt to claim them`);
        }
        if ((r.interruptedBeats || []).length) {
          lines.push(`interrupted turn(s): ${r.interruptedBeats.map((b) => `${b.project}/${String(b.sessionId).slice(0, 8)} (${b.step || "running"})`).join(", ")}`);
        }
        say(lines.join("\n"), "info");
        return;
      }
      if (first === "service") {
        const sub = String(tokens[1] || "status").toLowerCase();
        const UNIT = process.env.PI_NOTIFY_UNIT || "pi-notify-smart.service";
        const map = { status: ["--user", "status", UNIT, "--no-pager", "-l"], logs: ["--user", "status", UNIT, "-n", "25", "--no-pager"], start: ["--user", "start", UNIT], stop: ["--user", "stop", UNIT], restart: ["--user", "restart", UNIT], enabled: ["--user", "is-enabled", UNIT] };
        const argv = map[sub];
        if (!argv) {
          say(`usage: /pi-notify-smart service status|logs|start|stop|restart|enabled`, "warning");
          return;
        }
        const r = await sh("systemctl", argv);
        if (r.code === "ENOENT") {
          say(`no systemctl here: the service is not managed by systemd. Start the reply server with: node ${CLI} serve`, "warning");
          return;
        }
        const txt = (r.out || r.err || "").split("\n").slice(0, 18).join("\n");
        say(`systemctl --user ${sub} (${UNIT}):\n${txt}`, r.code ? "warning" : "info");
        return;
      }

      // /notify project|global <emails...> | stop | unset
      let level = "session";
      let key = sid;
      let sub = "set";
      if (first === "project" || first === "global") {
        level = first;
        key = level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        const a = (tokens[1] || "").toLowerCase();
        if (a === "stop") sub = "stop";
        else if (a === "unset") sub = "unset";
        else if (a === "live" || a === "on") sub = "live";
        else f._ = tokens.slice(1);
      } else if (["stop", "unset", "add", "add-receiver", "remove", "remove-receiver", "live", "on", "off", "mute"].includes(first)) {
        sub = first === "off" || first === "mute" ? "stop" : first === "on" ? "live" : first === "add-receiver" ? "add" : first === "remove-receiver" ? "remove" : first;
        // in a session, everything concerns THIS session unless the human names a level:
        //   /pi-notify-smart add global a@x.com   ·   /pi-notify-smart remove project a@x.com   ·   --global/--project/--session
        const rest = tokens.slice(1);
        const word = String(rest[0] || "").toLowerCase();
        let named = null;
        if (["global", "project", "session"].includes(word)) {
          named = word;
          rest.shift();
        }
        level = named || levelFromFlags(f, first);
        key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        f._ = rest;
      } else if (isEmailish(tokens.join(" "))) {
        sub = "set";
        f._ = tokens;
      } else {
        say(`unknown rule: "${tokens.join(" ")}"\n${HELP.join("\n")}`, "warning");
        return;
      }

      try {
        let r;
        const adresses = (f._ || []).filter((x) => isEmailish(x));
        if (sub === "stop" && adresses.length) {
          // /notify stop <email>: remove that address; if it was the last one, the session becomes muted
          r = await cli(["prefs", "remove", "--level", level, ...(key ? ["--key", key] : []), "--to", adresses.join(",")]);
          const remaining = (r?.rule?.to || []).length;
          if (!remaining && key) await cli(["prefs", "stop", "--level", level, "--key", key]);
        } else if (sub === "stop" || sub === "live") r = await cli(["prefs", sub, "--level", level, ...(key ? ["--key", key] : [])]);
        else if (sub === "unset") r = await cli(["prefs", "unset", "--level", level, ...(key ? ["--key", key] : [])]);
        else if (sub === "remove") r = await cli(["prefs", "remove", "--level", level, ...(key ? ["--key", key] : []), "--to", (f._ || []).join(",")]);
        else r = await cli(["prefs", sub, "--level", level, ...(key ? ["--key", key] : []), "--to", (f._ || []).join(","), "--project", projectId(), "--cwd", cwd || process.cwd(), "--label", String(ctx.sessionManager?.getSessionName?.() || "")]);
        if (!r.ok) {
          say(`pi-notify-smart: ${r.error || "failure"}${r.bad ? ` (invalides: ${r.bad.join(",")})` : ""}`, "error");
          return;
        }
        const s = await refreshStatus();
        const label = sub === "stop" ? "muted" : sub === "unset" ? "removed" : sub === "remove" ? "address removed" : sub === "live" ? "re-enabled" : "notifies";
        const txt = s ? statusText(s).replace(/^pi-notify \[[^\]]+\] -> /, "").replace(/^pi-notify /, "") : "?";
        say(`${label} [${level}] -> ${txt}`, s?.notify ? "info" : "warning");
      } catch (e) {
        say(`pi-notify-smart: ${e.message}`, "error");
      }
    },
  };

  pi.registerCommand(CMD, CMD_DEF);
  // one-release compatibility alias: /notify -> /pi-notify-smart
  if (process.env.PI_NOTIFY_ALIAS !== "0") {
    pi.registerCommand("notify", {
      description: "deprecated alias: use /pi-notify-smart",
      getArgumentCompletions: CMD_DEF.getArgumentCompletions,
      handler: async (args, ctx) => {
        ctx.ui.notify("pi-notify-smart: `/notify` is deprecated, use `/pi-notify-smart`", "warning");
        return CMD_DEF.handler(args, ctx);
      },
    });
  }
}
