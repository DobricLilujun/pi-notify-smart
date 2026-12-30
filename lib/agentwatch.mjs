import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { RUN_ROOT } from "./store.mjs";
import { loadConfig, loadState } from "./config.mjs";
import { isPaused, newQuestion, getQuestion, closeQuestion, repliesFor, updateQuestion, questionLink, baseUrl } from "./inbox.mjs";
import { resolveRoute } from "./routes.mjs";
import { sendEmail } from "./notify.mjs";
import { htmlCard, buildSuggestedReply, mailtoReply } from "./card.mjs";

/**
 * Watch an EXTERNAL coding agent (Codex CLI, or any CLI that appends to a session log) and tell
 * the human what happened, in the same pipeline as Pi's own notifications:
 *
 *   - it stopped because its credit / usage window is exhausted   -> ⚠️ Action Needed card
 *   - the session then moved again (it came back, or a human touched it)
 *                                                                  -> "it updated - start it?" card
 *   - the human answers that card                                    -> optionally restart the
 *                                                                       agent, through an explicit
 *                                                                       allow-listed command
 *
 * Nothing here is invented: `resume.command` must be configured by the human, it is executed as an
 * argv array with no shell, and every decision stays with them (the card is answered by email).
 */

export const WATCH_STATE_PATH = process.env.PI_NOTIFY_WATCH_STATE || path.join(RUN_ROOT, "watch.json");

/** Cards speak the notification language (English by default, Chinese when cfg.language = "zh"). */
const WATCH_LABELS = {
  en: {
    haltedQ: (l) => `⚠️ ${l} stopped: its credit / usage window is exhausted - restart it now?`,
    updateQ: (l) => `🔄 ${l} moved again - start it now?`,
    optsHalted: ["1. Restart it now", "2. Wait for the window to reset (it resumes on its own)", "3. Leave it alone"],
    optsUpdate: ["1. Yes, start it (I will restart it)", "2. No, not yet"],
    stopped: (l) => `${l} stopped: credit exhausted`,
    moved: (l) => `${l} moved again`,
    last: (t) => `last activity: ${t}`,
    silent: (m) => `(silent for ${m} min)`,
    window: (p, w) => `usage window: ${p}${w ? ` / ${w} min window` : ""}`,
    resets: (t) => `, resets around ${t}`,
    itself: (t) => `what it reported: ${t}`,
    dir: (c) => `working directory: ${c}`,
    movedLine: (l) => `${l} moved again.`,
    willRun: (c) => `answering "yes" runs this command: ${c}`,
    configuredNotOn: (c) => `a restart command is configured but resume.enabled is off - nothing runs automatically; to do it yourself: ${c}`,
    noneConfigured: (c) => `no restart command configured, so nothing is restarted automatically. To restart yourself: ${c}`,
    whyHalted: "an external agent is waiting on your decision",
    whyUpdate: "the session changed since it stopped",
  },
  zh: {
    haltedQ: (l) => `⚠️ ${l} 因为 credit 用尽停下了，要现在重启它吗？`,
    updateQ: (l) => `🔄 ${l} 已经更新了，要现在开始吗？`,
    optsHalted: ["1. 现在重启它", "2. 等额度窗口重置（到点自己恢复）", "3. 先不管它"],
    optsUpdate: ["1. 是，开始（我来重启它）", "2. 不，先不用"],
    stopped: (l) => `${l} 停在额度上：credit 用尽`,
    moved: (l) => `${l} 又动了`,
    last: (t) => `最近活动：${t}`,
    silent: (m) => `（已安静 ${m} 分钟）`,
    window: (p, w) => `额度窗口：${p}${w ? ` / ${w} 分钟窗口` : ""}`,
    resets: (t) => `，约 ${t} 重置`,
    itself: (t) => `它自己说：${t}`,
    dir: (c) => `工作目录：${c}`,
    movedLine: (l) => `${l} 又动了。`,
    willRun: (c) => `你回答“是”之后会执行：${c}`,
    configuredNotOn: (c) => `重启命令已配置但没有开启 resume.enabled —— 不会自动执行；自己跑的话：${c}`,
    noneConfigured: (c) => `没有配置重启命令，我不会自动重启任何东西。自己重启请运行：${c}`,
    whyHalted: "外部 agent 在等你决定",
    whyUpdate: "它停下来之后又有新动作",
  },
};
const wl = (cfg) => (String(cfg?.language || "en").toLowerCase().startsWith("zh") ? WATCH_LABELS.zh : WATCH_LABELS.en);

const QUOTA_PATTERNS = [
  /usage limit/i,
  /rate limit/i,
  /credit/i,
  /quota/i,
  /too many requests/i,
  /try again (?:later|in)/i,
  /slow down/i,
  /capacity/i,
  /(达到|用完|耗尽).{0,8}(额度|限额|credit)/,
  /(额度|限额).{0,8}(用尽|不足|已满)/,
];
const YES_PATTERNS = [/^\s*(1|y|yes|oui|是|好的|要|开始|启动|go|resume|restart|run)\b/i, /(开始|重启|启动|恢复|跑起来)/];
const NO_PATTERNS = [/^\s*(2|3|n|no|non|不用|不要|不|等|later|wait|keep|stop)\b/i, /(先不|不用|别)/];

function expandHome(p) {
  if (!p) return p;
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

function readWatchState() {
  try {
    return JSON.parse(fs.readFileSync(WATCH_STATE_PATH, "utf8"));
  } catch {
    return { sessions: {}, cards: {} };
  }
}

function writeWatchState(st) {
  fs.mkdirSync(path.dirname(WATCH_STATE_PATH), { recursive: true });
  const tmp = `${WATCH_STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 1));
  fs.renameSync(tmp, WATCH_STATE_PATH);
  try {
    fs.chmodSync(WATCH_STATE_PATH, 0o600);
  } catch {}
}

const DEFAULTS = {
  enabled: false, // an agent watcher must be switched on deliberately
  quietSec: 150, // silence for this long, with quota evidence, means "it stopped"
  usedPercent: 95, // a window at/above this percent is "credit exhausted"
  tailBytes: 262_144, // only the tail of a session log is read
  maxAgeHours: 30, // older sessions are not watched (a finished thread is not stopped)
  notifyProject: null, // which routing level receives the cards (default: the agent id)
};

export function resolveWatch(cfg) {
  const w = { ...(cfg?.watch || {}) };
  const agents = Array.isArray(w.agents) ? w.agents : [];
  return {
    ...DEFAULTS,
    ...w,
    enabled: w.enabled === true,
    agents: agents.map((a) => ({
      ...a,
      id: a.id || path.basename(String(a.home || a.dir || "agent")).replace(/^\.+/, "") || "agent",
      kind: a.kind || (((a.home || a.dir || "").includes("codex") ? "codex" : "generic")),
      home: expandHome(a.home || a.dir || null),
      quietSec: Number(a.quietSec ?? w.quietSec ?? DEFAULTS.quietSec),
      usedPercent: Number(a.usedPercent ?? w.usedPercent ?? DEFAULTS.usedPercent),
      maxAgeHours: Number(a.maxAgeHours ?? w.maxAgeHours ?? DEFAULTS.maxAgeHours),
      quotaPatterns: [...QUOTA_PATTERNS, ...(a.quotaPatterns || []).map((p) => new RegExp(p, "i"))],
    })),
  };
}

/** rollout-*.jsonl under sessions/YYYY/MM/DD/ (Codex), or every *.jsonl under dir (generic). */
function sessionFiles(agent) {
  const root = agent.home ? path.join(agent.home, agent.kind === "codex" ? "sessions" : "") : null;
  if (!root || !fs.existsSync(root)) return [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 4 || out.length > 400) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && /\.jsonl$/i.test(e.name) && (agent.kind !== "codex" ? true : /^rollout-.*\.jsonl$/i.test(e.name))) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

function tail(file, bytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return { text: buf.toString("utf8"), size, headCut: size > len };
  } finally {
    fs.closeSync(fd);
  }
}

/** Any object in the tree that carries `used_percent` - tolerant across Codex versions. */
function findWindows(node, depth = 0, hits = []) {
  if (!node || typeof node !== "object" || depth > 6) return hits;
  if (!Array.isArray(node)) {
    const pct = node.used_percent ?? node.usedPercentage ?? node.usedPercent;
    if (typeof pct === "number" && Number.isFinite(pct)) {
      const resetAt = typeof node.resets_at === "number" ? node.resets_at * 1000 : typeof node.reset_at === "number" ? node.reset_at * 1000 : null;
      const resetsIn = typeof node.resets_in_seconds === "number" ? node.resets_in_seconds : typeof node.resetsIn === "number" ? node.resetsIn : null;
      hits.push({ percent: pct, windowMin: Number(node.window_minutes ?? node.limit_window_minutes ?? node.windowMin) || null, resetAt: resetAt || (resetsIn ? Date.now() + resetsIn * 1000 : null), resetsIn });
    }
  }
  for (const v of Object.values(node)) findWindows(v, depth + 1, hits);
  return hits;
}

function textsOf(obj, acc = []) {
  if (!obj || typeof obj !== "object") return acc;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && (k === "message" || k === "text" || k === "error" || k === "reason" || k === "type") && v.length < 600) acc.push(v);
    else if (v && typeof v === "object") textsOf(v, acc);
  }
  return acc;
}

/** What one session log says right now. */
export function inspectSession(file, agent, cfg = resolveWatch(loadConfig()), now = Date.now()) {
  const st = fs.statSync(file);
  let parsed = [];
  let threadId = null;
  let cwd = null;
  let windows = [];
  let quotaText = null;
  let lastEventType = null;
  try {
    const { text } = tail(file, agent.tailBytes || cfg.tailBytes || 262_144);
    const lines = text.split("\n").filter((l) => l.trim());
    if (agent.tailBytes && lines.length > 1) lines.shift(); // a cut first line is not valid JSON
    for (const l of lines) {
      let j;
      try {
        j = JSON.parse(l);
      } catch {
        continue;
      }
      const payload = j.payload || j;
      lastEventType = String(payload.type || j.type || lastEventType);
      if (j.timestamp) parsed.push(Date.parse(j.timestamp));
      threadId = threadId || payload.id || payload.thread_id || payload.conversation_id || null;
      cwd = cwd || payload.cwd || payload.workdir || null;
      windows = findWindows(payload.rate_limits || payload, 0, []).concat(windows);
      if (!quotaText) {
        const t = textsOf(payload).join(" ");
        if (agent.quotaPatterns.some((re) => re.test(t))) quotaText = t.slice(0, 240);
      }
    }
  } catch {
    /* a log being written right now can be half-read; next scan will see it whole */
  }
  const newest = windows[0] || null;
  const staleSec = (now - st.mtimeMs) / 1000;
  const overQuota = Boolean(newest && newest.percent >= (agent.usedPercent ?? 95));
  const halted = staleSec > agent.quietSec && (overQuota || Boolean(quotaText));
  return {
    file,
    agentId: agent.id,
    label: agent.label || agent.id,
    threadId,
    cwd,
    mtimeMs: st.mtimeMs,
    size: st.size,
    silenceSec: Math.round(staleSec),
    lastEventType,
    percent: newest?.percent ?? null,
    windowMin: newest?.windowMin ?? null,
    resetsAt: newest?.resetAt ?? null,
    quotaText,
    overQuota,
    halted,
    fresh: staleSec < agent.quietSec,
    tooOld: (now - st.mtimeMs) / 3600_000 > agent.maxAgeHours,
  };
}

const fmtReset = (ms) => (ms ? new Date(ms).toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short" }) : "unknown");

/** Ask the human what to do. Returns the created question id. */
async function askHumanAbout({ agent, info, cfg, kind, questionText, options, bodyExtra = "", send = sendEmail }) {
  const project = agent.notifyProject || cfg.watch?.notifyProject || `agent:${agent.id}`;
  const route = resolveRoute(cfg, project, null);
  if (!route.notify) return { ok: false, skipped: "no receiver for this level", project };
  const q = newQuestion({
    project,
    question: questionText,
    options,
    kind: "decision",
    sessionId: null,
    autoReply: options?.[0] || null,
    note: bodyExtra || null,
  });
  const link = questionLink(q, baseUrl(cfg));
  const plan = options?.length ? `1. ${options.join(" | 2. ")}` : "";
  const card = {
    kind: "decision",
    needs_human: true,
    urgency: kind === "halted" ? "high" : "normal",
    project,
    goal: kind === "halted" ? wl(cfg).stopped(agent.label || agent.id) : wl(cfg).moved(agent.label || agent.id),
    result: bodyExtra,
    action: questionText,
    question: questionText,
    options,
    why: kind === "halted" ? wl(cfg).whyHalted : wl(cfg).whyUpdate,
    output: bodyExtra,
    autoReply: buildSuggestedReply({ options, question: questionText }),
    time: new Date().toISOString(),
    cardId: q.id,
    replyTag: `#pn:${q.id}`,
    mailto: mailtoReply({ to: (route.to && (Array.isArray(route.to) ? route.to[0] : route.to)) || "", subject: `[pi-notify-smart] ${questionText}`, body: buildSuggestedReply({ options, question: questionText }) }),
    links: link ? [ { label: "Reply on the web card", url: link } ] : [],
  };
  const sent = await send({ subject: `[pi-notify-smart] ${questionText}`, html: htmlCard(card, cfg), text: `${questionText}\n\n${bodyExtra}\n\n${plan}`, files: [] }, cfg, route);
  updateQuestion(q.id, { lastMailAt: Date.now(), mailMsgId: sent?.messageId || null });
  return { ok: !!sent?.ok, questionId: q.id, sent, route: { scope: route.scope, to: route.to } };
}

/** Run the human's own command, when they allowed it (no shell, argv array, fixed cwd). */
export function execResume(agent, info, { now = Date.now() } = {}) {
  const r = agent.resume || {};
  if (r.enabled !== true || !Array.isArray(r.command) || !r.command.length) {
    return { ran: false, skipped: "no resume.command configured (the card tells the human what to run instead)" };
  }
  const wantCwd = r.cwd || info.cwd || process.env.HOME;
  // a restart command must never be run in a directory we are unsure about
  if (!fs.existsSync(wantCwd)) return Promise.resolve({ ran: false, skipped: `working directory does not exist any more (${wantCwd}) - run the command yourself` });
  const cwd = wantCwd;
  return new Promise((resolve) => {
    const args = (r.args || []).map((a) => String(a).replace(/\{session\}/g, info.file || "").replace(/\{thread\}/g, info.threadId || ""));
    execFile(r.command[0], [...r.command.slice(1), ...args], { cwd, timeout: Math.min(600_000, Number(r.timeoutMs) || 180_000), env: process.env, maxBuffer: 4e6, shell: false }, (err, stdout, stderr) => {
      const out = `${stdout || ""}${stderr || ""}`.replace(/\s+/g, " ").trim().slice(-400);
      resolve({ ran: !err, ok: !err, command: [...r.command, ...args], cwd, at: now, output: out || (err ? String(err.message).slice(0, 300) : "(no output)") });
    });
  });
}

/**
 * One pass over every watched agent. Safe to call every minute: it remembers what it already
 * reported (watch.json) and never repeats a card for the same state of the same session.
 */
export async function runWatchScan({ cfg = null, now = Date.now(), sendResume = execResume, notify = true, send = sendEmail } = {}) {
  const C = cfg || loadConfig();
  const W = resolveWatch(C);
  const none = { ok: true, enabled: W.enabled, seen: 0, cards: [], resumes: [], skipped: [] };
  if (!W.enabled) return { ...none, skipped: [{ reason: "watch disabled" }] };
  if (isPaused()) return { ...none, skipped: [{ reason: "pause active" }] };

  const st = readWatchState();
  st.sessions ||= {};
  st.cards ||= {};
  const cards = [];
  const resumes = [];
  const skipped = [];
  let seen = 0;

  for (const agent of W.agents) {
    if (agent.enabled === false) continue;
    if (!agent.home || !fs.existsSync(agent.home)) {
      skipped.push({ agent: agent.id, reason: `home not found: ${agent.home}` });
      continue;
    }
    // 3) a decision came back on one of our cards -> act on it ONCE, then close the card.
    // This runs before the "nothing moved" fast path: an idle session log still has to honour
    // the answer the human gave on the card.
    for (const [qid, meta] of Object.entries(st.cards)) {
      if (meta.doneAt || meta.agentId !== agent.id) continue;
      const q = getQuestion(qid);
      if (!q) continue;
      const reply = repliesFor(qid).slice(-1)[0] || (q.answered ? { answer: q.answered } : null);
      if (!reply) continue;
      const ans = String(reply.answer || "").trim();
      const no = NO_PATTERNS.some((re) => re.test(ans));
      const yes = !no && YES_PATTERNS.some((re) => re.test(ans));
      const metaAgent = W.agents.find((a) => a.id === meta.agentId) || agent;
      const info = meta.info || {};
      let decided = null;
      if (yes) {
        const r = await sendResume(metaAgent, info, { now });
        resumes.push({ card: qid, agent: agent.id, ...r });
        decided = r.ran ? "human said start - restart executed" : `human said start - restart NOT executed (${r.skipped || r.output})`;
      } else if (/^\s*2\b/.test(ans) && meta.kind === "halted") {
        decided = "human chose to wait for the credit window to reset";
      } else if (no) {
        decided = "human chose not to restart";
      } else {
        // the answer is the human's own words: record them and let the ack receipt do the rest
        updateQuestion(qid, { note: `${q.note || ""}\nhuman answered: ${ans.slice(0, 300)}`.trim(), repliedAt: now });
        continue;
      }
      closeQuestion(qid, decided);
      st.cards[qid] = { ...meta, doneAt: now, decided };
    }

    for (const file of sessionFiles(agent)) {
      // a log nobody touched is re-read at most every 5 minutes (tails are 256 KB each)
      const before = st.sessions[file] || null;
      let fast = null;
      try {
        const stat = fs.statSync(file);
        if (before && before.lastMtime === stat.mtimeMs && before.lastSize === stat.size && now - (before.checkedAt || 0) < 300_000) fast = { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: before.checkedAt };
      } catch {
        continue;
      }
      if (fast) {
        // nothing new: only worth re-checking whether a silent session crossed the "stopped" line
        const quietSec = (now - fast.mtimeMs) / 1000;
        const haltedNow = quietSec > agent.quietSec && ((before.percent ?? 0) >= (agent.usedPercent ?? 95) || Boolean(before.quotaText));
        if (!(haltedNow && !before.haltedNotifiedAt)) continue;
      }
      const info = inspectSession(file, agent, C, now);
      info.checkedAt = now;
      if (info.tooOld && !st.sessions[file]) continue;
      seen++;
      const prev = st.sessions[file] || {};
      const key = `${agent.id}:${info.threadId || path.basename(file)}`;

      // 1) it stopped on its credit / usage window
      if (info.halted && !prev.haltedNotifiedAt) {
        const pct = info.percent != null ? `${Math.round(info.percent)}%` : "unknown";
        const L = wl(C);
        const opts = L.optsHalted;
        const body = [
          `${agent.label || agent.id} (${key})`,
          `${L.last(new Date(info.mtimeMs).toLocaleString("en-GB"))}${L.silent(Math.round(info.silenceSec / 60))}`,
          `${L.window(pct, info.windowMin)}${info.resetsAt ? L.resets(fmtReset(info.resetsAt)) : ""}`,
          info.quotaText ? L.itself(info.quotaText) : "",
          info.cwd ? L.dir(info.cwd) : "",
          agent.resume?.enabled === true
            ? L.willRun([...(agent.resume.command || []), ...(agent.resume.args || [])].join(" "))
            : Array.isArray(agent.resume?.command) && agent.resume.command.length
              ? L.configuredNotOn([...agent.resume.command, ...(agent.resume.args || [])].join(" "))
              : L.noneConfigured(agent.restartHint || "codex resume"),
        ]
          .filter(Boolean)
          .join("\n");
        const asked = notify
          ? await askHumanAbout({
              agent,
              info,
              cfg: C,
              send,
              questionText: L.haltedQ(agent.label || agent.id),
              options: opts,
              bodyExtra: body,
            })
          : { ok: true, questionId: "dry" };
        st.sessions[file] = { ...prev, haltedNotifiedAt: now, lastSize: info.size, lastMtime: info.mtimeMs, key, percent: info.percent, quotaText: info.quotaText ? info.quotaText.slice(0, 120) : null, checkedAt: now };
        if (asked.questionId) st.cards[asked.questionId] = { file, agentId: agent.id, kind: "halted", info: { file: info.file, cwd: info.cwd, threadId: info.threadId } };
        cards.push({ agent: agent.id, session: key, state: "halted", ...asked });
      }

      // 2) after a stop, the session moved again -> ask before anything is restarted
      const movedAfterHalt = prev.haltedNotifiedAt && !prev.updateNotifiedAt && info.mtimeMs > (prev.lastMtime || 0) + 1 && info.size > (prev.lastSize || 0);
      if (movedAfterHalt) {
        const L = wl(C);
        const opts = L.optsUpdate;
        const body = [
          L.movedLine(`${agent.label || agent.id} (${key})`),
          `${L.last(new Date(info.mtimeMs).toLocaleString("en-GB"))} (${info.silenceSec}s ago)`,
          info.percent != null ? `${L.window(`${Math.round(info.percent)}%`, info.windowMin)}${info.resetsAt ? L.resets(fmtReset(info.resetsAt)) : ""}` : "",
          info.cwd ? L.dir(info.cwd) : "",
          agent.resume?.enabled === true
            ? L.willRun([...(agent.resume.command || []), ...(agent.resume.args || [])].join(" "))
            : Array.isArray(agent.resume?.command) && agent.resume.command.length
              ? L.configuredNotOn([...agent.resume.command, ...(agent.resume.args || [])].join(" "))
              : L.noneConfigured(agent.restartHint || "codex resume"),
        ]
          .filter(Boolean)
          .join("\n");
        const asked = notify
          ? await askHumanAbout({
              agent,
              info,
              cfg: C,
              send,
              kind: "update",
              questionText: L.updateQ(agent.label || agent.id),
              options: opts,
              bodyExtra: body,
            })
          : { ok: true, questionId: "dry" };
        st.sessions[file] = { ...prev, updateNotifiedAt: now, lastMtime: info.mtimeMs, lastSize: info.size, key, percent: info.percent, quotaText: info.quotaText ? info.quotaText.slice(0, 120) : null, checkedAt: now };
        if (asked.questionId) st.cards[asked.questionId] = { file, agentId: agent.id, kind: "update", info: { file: info.file, cwd: info.cwd, threadId: info.threadId } };
        cards.push({ agent: agent.id, session: key, state: "updated", ...asked });
      }

      // merge into whatever this pass already recorded (never clobber a notification we just sent)
      st.sessions[file] = {
        ...(st.sessions[file] || prev),
        lastMtime: info.mtimeMs,
        lastSize: info.size,
        key,
        percent: info.percent,
        quotaText: info.quotaText ? info.quotaText.slice(0, 120) : null,
        lastSeenAt: now,
        checkedAt: now,
      };
    }
  }

  // forget state for logs that disappeared (cleaned up by the agent itself)
  const alive = new Set();
  for (const agent of W.agents) for (const f of sessionFiles(agent)) alive.add(f);
  for (const f of Object.keys(st.sessions)) if (!alive.has(f)) delete st.sessions[f];
  for (const [qid, meta] of Object.entries(st.cards)) {
    if (!alive.has(meta.file)) delete st.cards[qid];
    else if (getQuestion(qid)?.closedAt) {
      st.cards[qid] = { ...meta, doneAt: st.cards[qid].doneAt || now };
    }
  }
  writeWatchState(st);
  return { ok: true, enabled: W.enabled, seen, cards, resumes, skipped, stateFile: WATCH_STATE_PATH };
}

/** What the watcher knows, for /pi-notify-smart watch. */
export function watchStatus(cfg = null) {
  const C = cfg || loadConfig();
  const W = resolveWatch(C);
  const st = readWatchState();
  return {
    enabled: W.enabled,
    stateFile: WATCH_STATE_PATH,
    agents: W.agents.map((a) => ({
      id: a.id,
      label: a.label || a.id,
      kind: a.kind,
      home: a.home,
      exists: Boolean(a.home && fs.existsSync(a.home)),
      quietSec: a.quietSec,
      usedPercent: a.usedPercent,
      resumeConfigured: Array.isArray(a.resume?.command) && a.resume.command.length > 0,
      resumeEnabled: a.resume?.enabled === true,
      command: a.resume?.enabled === true ? [...(a.resume.command || []), ...(a.resume.args || [])].join(" ") : null,
    })),
    tracked: Object.entries(st.sessions || {}).map(([file, v]) => ({ agent: v.key?.split(":")[0], file: path.basename(file), haltedNotifiedAt: v.haltedNotifiedAt || null, updateNotifiedAt: v.updateNotifiedAt || null, percent: v.percent ?? null })),
    openCards: Object.entries(st.cards || {})
      .filter(([, m]) => !m.doneAt)
      .map(([qid, m]) => {
        const q = getQuestion(qid);
        return { card: qid, agent: m.agentId, kind: m.kind, answered: q?.answered ?? null, closed: q?.closedAt ? q.closedReason : null, options: q?.options ?? [] };
      }),
  };
}
