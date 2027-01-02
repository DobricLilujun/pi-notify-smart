import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CARDS_DIR } from "./config.mjs";
import { renderMarkdown } from "./markdown.mjs";

const MASCOT_FILE = path.resolve(import.meta.dirname, "assets", "mascot-working.gif");

/** Return the bundled cute animated cartoon mascot GIF descriptor for CID email embedding. */
export function mascotAsset() {
  if (!fs.existsSync(MASCOT_FILE)) return null;
  return { cid: "pnmascot", file: MASCOT_FILE, name: "mascot-working.gif" };
}

export const LABELS = {
  zh: {
    done: "任务完成",
    decision: "需要你决定",
    failure: "任务失败",
    ack: "已收到",
    progress: "任务进行中",
    halted: "任务中断 - 请回到 Pi 界面",
    project: "项目",
    goal: "目标",
    result: "结果",
    artifacts: "产物",
    action: "需要你做的",
    options: "可选方案",
    why: "判断理由",
    urgency: "优先级",
    source: "Pi 自动通知",
    noAction: "无需处理",
    high: "高",
    normal: "中",
    low: "低",
    subjDone: "任务完成",
    subjDecision: "需要你决定",
    subjFailure: "任务失败",
    subjReminder: "提醒",
    subjAck: "已收到",
    subjProgress: "任务进行中",
    subjHalted: "任务中断 - 请回到 Pi 界面!",
    subjSecret: "需要你的输入（加密）",
    subjBlocked: "Pi 在等你回答",
    secretPrompt: "Pi 在等这个输入",
    secretTarget: "用在哪里",
    secretExpires: "入口有效期",
    secretBtn: "安全输入（在你浏览器里加密）",
    secretWarn: "请不要把密码写进这封邮件：它会留在 Gmail、我们的收件箱和 Pi 的上下文里。点下面的按钮，在你浏览器里加密，只有这台机器能解开。",
    secretFoot: "Pi 正卡在这个输入上 — 你一填它就立刻继续",
    blockedKind: "Pi 弹出的询问",
    blockedFoot: "Pi 正在等你 — 回复后它会继续",
    secretSend: "加密并发送",
    secretDoneTitle: "已收到 — Pi 正在继续",
    secretDoneSub: "已加密写入 ${bytes} 字节；密钥和密文随即销毁，输入只能用一次。",
    secretClientHint: "在这里输入：发送前会在这个页面里完成加密。",
    secretCryptoNote: "ECDH P-256 + AES-256-GCM：只有运行 Pi 的这台机器能解开，且每个输入只能用一次。",
    secretExpired: "这个输入入口已过期，请让 Pi 重新请求。",
    actionNeeded: "需要你处理",
    ackReply: "你的回复",
    ackCard: "卡片",
    ackNoReply: "无需回复，已转交给 Pi",
    progressElapsed: "已运行",
    progressCurrent: "当前步骤",
    progressRecent: "最近步骤",
    progressTrigger: "触发本次工作的回复",
    progressRunning: "仍在运行，无需回复",
    haltedLastStep: "最后步骤",
    haltedElapsed: "已运行",
    haltedError: "报错信息",
    haltedAction: "请回到 Pi 界面检查或恢复该会话",
    haltedOpen: "打开 Pi 界面",
    haltedFoot: "已中断 — 请回到 Pi 界面",
    imagesTitle: "需要你查看的图片",
    imagesDropped: "部分图片未能包含：",
    btn: "一键回复（自动填好，点发送即可）",
    hint: "或直接在邮件里回复我",
    footAction: "等你回复",
    footInfo: "仅告知，无需回复",
    outputTitle: "模型最后一轮输出",
    replyTitle: "回复以继续",
    btnContinue: "一键回复（草稿已写好计划，改个数字即可）",
    attachHint: "也可以在回复里直接附上文件作为附录",
    statusAppend: "要加新需求、或者叫停，直接回这封邮件就行。",
    ackAppend: "不用特意回复；要补充要求或改方向，在这里直接回。",
    numberHint: "（回一个编号就行，也可以直接写你的要求）",
    degradedNote: "模型判定超时：这里直接放 Pi 的原报告，你的回复依然会送达",
    closeCard: "关闭这张卡片（停止提醒）",
    orReply: "或回复",
  },
  en: {
    done: "Task done",
    decision: "Your decision needed",
    failure: "Task failed",
    ack: "Got it — working on it!",
    progress: "Ongoing",
    halted: "Interrupted - go back to Pi",
    project: "Project",
    goal: "Goal",
    result: "Result",
    artifacts: "Artifacts",
    action: "Action needed",
    options: "Options",
    why: "Why",
    urgency: "Priority",
    source: "Pi notification",
    noAction: "No action needed",
    high: "high",
    normal: "normal",
    low: "low",
    subjDone: "Task done",
    subjDecision: "Your decision needed",
    subjFailure: "Task failed",
    subjReminder: "REMINDER",
    subjAck: "Got it — working on it",
    subjProgress: "STILL WORKING",
    subjHalted: "Interrupted - go back to Pi!",
    subjSecret: "Input needed (encrypted)",
    subjBlocked: "Pi is waiting for you",
    secretPrompt: "Pi is waiting for this",
    secretTarget: "Where it will be used",
    secretExpires: "This input window closes",
    secretBtn: "Enter it securely (encrypted in your browser)",
    secretWarn: "Please do not type the password into this e-mail: it would stay in Gmail, in our inbox and in Pi's context. Use the button below - your browser encrypts it and only this machine can open it.",
    secretFoot: "Pi is blocked on this input - it resumes the second you answer",
    blockedKind: "Pi is asking",
    blockedFoot: "Pi is waiting for you - reply and it continues",
    secretSend: "Encrypt and send",
    secretDoneTitle: "Input received - Pi is resuming",
    secretDoneSub: "Sealed ${bytes} bytes; the key and the ciphertext are destroyed right after - an input works once.",
    secretClientHint: "Type it here: it is encrypted in this page before anything is sent.",
    secretCryptoNote: "ECDH P-256 + AES-256-GCM: only the machine running Pi can open this, and an input works once.",
    secretExpired: "This input window closed - ask Pi to request it again.",
    actionNeeded: "ACTION NEEDED",
    ackReply: "Your reply",
    ackCard: "Card",
    ackNoReply: "Received! Pi is working on your request now — no reply needed.",
    ackBannerTitle: "Got it! I'm on it right now",
    ackBannerSub: "Your reply is safely in Pi's hands. Sit back and relax — I'll ping you with progress or when it's done!",
    progressElapsed: "Elapsed",
    progressCurrent: "Current step",
    progressRecent: "Recent steps",
    progressTrigger: "Started by your reply",
    progressRunning: "Still working smoothly — no reply needed.",
    progressBannerTitle: "Still working on this!",
    progressBannerSub: "Everything is alive and moving forward — no need to worry.",
    haltedLastStep: "Last step",
    haltedElapsed: "Elapsed",
    haltedError: "Reported error",
    haltedAction: "Go back to the Pi interface to check or resume this session",
    haltedOpen: "Open Pi interface",
    haltedFoot: "interrupted — go back to the Pi interface",
    imagesTitle: "Images you need to check",
    imagesDropped: "Some images could not be included:",
    btn: "Reply in one click (draft is ready, just hit send)",
    hint: "or just reply to this email",
    footAction: "waiting for your reply",
    footInfo: "information only",
    outputTitle: "Model last output",
    replyTitle: "Reply to continue",
    btnContinue: "Reply in one click (the draft is pre-filled with the plan — change a digit if needed)",
    attachHint: "you can also attach files (appendices) to your reply",
    statusAppend: "New requirement, or stop it - just reply to this mail.",
    ackAppend: "Nothing needed. To add a requirement or change course, reply right here.",
    numberHint: "(reply with the number you want, or write your own)",
    degradedNote: "the model was too slow to judge this - Pi sends its own report instead, and your reply still gets through",
    hintZh: "或直接在邮件里回复我",
    closeCard: "Close this card (stop reminders)",
    orReply: "or reply",
  },
};

export const KIND_ICON = { done: "✅", decision: "🧭", failure: "❗", ack: "✓", progress: "⏳", halted: "❗", reminder: "🔔", secret: "🔐", blocked: "⏸" };

/**
 * THREE card families (the human's rule): every kind maps to exactly ONE tone, and the tone - not
 * the kind - decides colour, icon and subject prefix. Kinds stay for BEHAVIOUR (reply links only
 * for action cards, bands only for reminders).
 *   action   - you must do something: decision, failure, halted (halted is its loudest variant)
 *   reminder - information, no reply expected: reminder resends, ack receipts, progress/Ongoing
 *   done     - task finished
 */
export const KIND_TONE = { decision: "action", failure: "action", halted: "action", secret: "action", blocked: "action", ack: "reminder", progress: "reminder", reminder: "reminder", done: "done" };
export const toneOf = (kind) => KIND_TONE[kind] || "done";

/**
 * One place that builds the mail subject title, so the three families read the same in an inbox:
 *   action   -> "⚠️ ACTION NEEDED · <icon> <label>"   (decision / failure / halted)
 *   reminder -> "🔔 REMINDER", "✓ GOT IT", "⏳ STILL WORKING"
 *   done     -> "✅ Task done"
 */
export function subjectTitle(kind, L) {
  const tone = toneOf(kind);
  const label =
    kind === "decision" ? L.subjDecision
      : kind === "failure" ? L.subjFailure
        : kind === "halted" ? L.subjHalted
          : kind === "secret" ? L.subjSecret
            : kind === "blocked" ? L.subjBlocked
              : kind === "ack" ? L.subjAck
            : kind === "progress" ? L.subjProgress
              : kind === "reminder" ? L.subjReminder
                : L.subjDone;
  const icon = KIND_ICON[kind] || KIND_ICON.done;
  if (tone === "action") return `⚠️ ${L.actionNeeded} · ${icon} ${label}`;
  if (kind === "reminder") return `🔔 ${label}`;
  if (kind === "ack") return `✓ ${label}`;
  if (kind === "progress") return `⏳ ${label}`;
  return `✅ ${label}`;
}

/** Tone palettes: band (header bar), accent (CTAs), soft/line (tinted boxes). */
export const TONE_PALETTE = {
  action: { band: "#B4232A", accent: "#B4232A", hi: "#F5A524", soft: "#FDF2F2", line: "#F6C6C9" },
  reminder: { band: "#3F5C8C", accent: "#3F5C8C", hi: "#6E8CB8", soft: "#F2F6FB", line: "#CBD9EA" },
  done: { band: "#2E7D52", accent: "#2E7D52", hi: "#4CAF7E", soft: "#F1F7F3", line: "#BFE3CD" },
};

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const now = () =>
  new Date().toLocaleString("en-GB", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function normalize(verdict, input) {
  const kind =
    input.status === "failed"
      ? "failure"
      : verdict?.needs_human || input.status === "needs_decision"
        ? "decision"
        : "done";
  return {
    kind,
    needs_human: kind === "decision",
    urgency: verdict?.urgency || (kind === "decision" ? "high" : "low"),
    project: String(verdict?.project || input.project || "project").slice(0, 80),
    goal: String(verdict?.goal || input.task_goal || "").slice(0, 400),
    result: String(verdict?.result || input.result || "").slice(0, 900),
    artifacts: (verdict?.artifacts?.length ? verdict.artifacts : input.artifacts) || [],
    action: String(verdict?.action_required ?? (kind === "decision" ? "" : "")).slice(0, 400),
    options: normalizeOptions(verdict?.options?.length ? verdict.options : input.options || []),
    why: String(verdict?.why || "").slice(0, 400),
    // the question the AGENT asked (the judge quotes it, the heuristic extracts it from the output)
    question: input.question || String(verdict?.question || verdict?.action_required || "").slice(0, 400),
    links: null,
    replyTag: null,
    // a long report is cut, and the cut is declared: the human must not mistake the tail of a
    // card for the end of the story
    output: (() => {
      const raw = String(input.output || input.result || "");
      return raw.length > 12000 ? `${raw.slice(0, 12000)}

… — cut at 12 000 characters, the rest stays in the Pi session` : raw;
    })(),
    autoReply: input.auto_reply || String(verdict?.suggested_reply || "").slice(0, 400) || null,
    degraded: Boolean(verdict?._degraded),
    degradedReason: String(verdict?._degraded_reason || "").slice(0, 160),
    judgeMs: Number(verdict?._ms) || null,
    judgeModel: String(verdict?._model || "").slice(0, 80),
    time: now(),
  };
}

/**
 * Options often arrive already numbered ("1. Ignore it") and we number them too - "1. 1. Ignore
 * it" is unreadable. One normaliser for every place options are shown or numbered.
 */
export function normalizeOptions(options, { max = 6, cap = 170 } = {}) {
  const out = [];
  for (const raw of Array.isArray(options) ? options : []) {
    let o = String(raw == null ? "" : raw);
    // markers can stack ("- 2. Send an apology"), so strip until it stops changing
    for (let pass = 0; pass < 3; pass++) {
      const before = o;
      o = o
        .replace(/^\s*(?:\(?(?:option|choice|opt|choix)\s*)?\d+\s*[).:\]]\s*/i, "")
        .replace(/^\s*\d+\s*[).]\s+/, "")
        .replace(/^\s*[-*\u2022\u00b7]\s+/, "")
        .replace(/^\s*\((?:[a-e]|[ivx]+)\)\s+/i, "");
      if (o === before) break;
    }
    o = o.replace(/\s+/g, " ").trim();
    if (!o || /^(?:none|n[./]?a|other)$/i.test(o)) continue;
    o = o.slice(0, cap);
    if (!out.some((x) => x.toLowerCase() === o.toLowerCase())) out.push(o);
  }
  return out.slice(0, max);
}

/** Hard-wrap plain text so a mail draft stays readable in any client, variable-width or not. */
export function wrapText(text, width = 72) {
  return String(text || "")
    .split(/\n{2,}/)
    .map((para) =>
      para
        .split("\n")
        .flatMap((line) => {
          const words = line.split(/\s+/).filter(Boolean);
          if (!words.length) return [];
          const rows = [];
          let cur = "";
          for (const w of words) {
            if (!cur.length) cur = w;
            else if (cur.length + 1 + w.length <= width) cur += ` ${w}`;
            else {
              rows.push(cur);
              cur = w;
            }
          }
          rows.push(cur);
          return rows;
        })
        .join("\n"),
    )
    .join("\n\n");
}

/**
 * The body pre-filled into the reply draft. A mail draft cannot be bold, so the LAYOUT carries
 * the structure: the question wrapped on its own lines, the options as an indented numbered list
 * (one per line), and a blank line where the human starts typing. Never one paragraph.
 */
export function buildReplyDraft({ question = "", options = [], plan = "", lang = "en" } = {}) {
  const opts = normalizeOptions(options);
  const q = String(question || "").replace(/[ \t]+/g, " ").trim();
  if (!q && !opts.length) return plan || "Yes — continue as planned.";
  const zh = lang === "zh";
  const rows = [];
  if (q) {
    rows.push(zh ? "Pi 在等你决定：" : "Pi is asking:");
    rows.push(...wrapText(q, 70).split("\n").map((l) => `  ${l}`));
  } else {
    rows.push(zh ? "Pi 在等你的选择：" : "Pi is waiting for your choice:");
  }
  if (opts.length) {
    rows.push("");
    rows.push(zh ? "可选方案：" : "Options:");
    opts.forEach((o, i) => {
      const lines = wrapText(o, 66).split("\n");
      rows.push(`  ${i + 1}. ${lines[0]}`);
      rows.push(...lines.slice(1).map((l) => `     ${l}`));
    });
    rows.push("");
    rows.push(zh ? "回一个编号就行，也可以直接写你的要求：" : "Answer with a number, or write your own below:");
  } else {
    rows.push("");
    rows.push(zh ? "你的回答：" : "Your answer:");
  }
  rows.push("");
  return rows.join("\n").slice(0, 1800);
}

/**
 * Ready-to-send reply text: the human can just hit send, or change one digit.
 * When the card offers options, they are numbered so answering "2" is enough.
 */
export function buildSuggestedReply(card, fallback = "") {
  const opts = normalizeOptions(card?.options, { max: 8 });
  if (opts.length) return `${opts.map((o, i) => `${i + 1}. ${o.slice(0, 90)}`).join(" | ")} (reply with the number you want)`;
  const q = String(card?.question || card?.action || "").replace(/\s+/g, " ").trim();
  if (q) return `Yes — go ahead: ${q.replace(/\?+$/, "").slice(0, 160)}`;
  return fallback || "Yes — continue as planned.";
}

/** Short SMS: just a hook, the full card goes by email. */
export function pingText(c, cfg) {
  const L = LABELS[cfg.language] || LABELS.en;
  const icon = KIND_ICON[c.kind] || KIND_ICON.done;
  const tone = toneOf(c.kind);
  const title = c.kind === "decision" ? L.decision : c.kind === "failure" ? L.failure : c.kind === "secret" ? L.subjSecret : c.kind === "blocked" ? L.subjBlocked : tone === "reminder" ? L.subjReminder : L.done;
  const stamp = new Date().toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const max = cfg.sms.pingMaxLength || 90;
  const budget = (s, n) => (s && s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s);
  const mailWord = cfg.language === "zh" ? "邮件" : "the email";

  const head = `${icon}【${title}】${stamp}`;
  const prj = budget(c.project, 28);
  if (c.kind === "decision") {
    const q = budget(c.question || c.action || "", 34);
    const one = `${head} ${prj} : ${q}`;
    const tail = cfg.language === "zh" ? " → 请看邮件并回复" : ` -> see and reply to ${mailWord}`;
    const room = max - head.length - tail.length - 3;
    if (one.length + tail.length <= max) return one + tail;
    return `${head} ${budget(prj, 16)}${tail}`;
  }
  return `${head} ${prj}${cfg.language === "zh" ? " → 详情见邮件" : ` -> details in ${mailWord}`}`.slice(0, max);
}

/** Compact text card for SMS (CJK count as UCS-2: 70 chars/SMS). */
export function smsText(c, cfg) {
  const L = LABELS[cfg.language] || LABELS.en;
  const ul = { high: L.high, normal: L.normal, low: L.low }[c.urgency];
  const icon = KIND_ICON[c.kind] || KIND_ICON.done;
  const tone = toneOf(c.kind);
  const title = c.kind === "decision" ? L.decision : c.kind === "failure" ? L.failure : c.kind === "secret" ? L.subjSecret : c.kind === "blocked" ? L.subjBlocked : tone === "reminder" ? L.subjReminder : L.done;
  const stamp = new Date().toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const head = `${icon}【${title}】${stamp} ${L.urgency}:${ul}`;

  const linkLine = c.links?.answer && cfg.sms.includeLink ? `👉 ${cfg.language === "zh" ? "点这里回复" : "Reply"}: ${c.links.answer}` : "";
  const baseMax = cfg.language === "zh" ? Math.min(cfg.sms.maxLength || 480, cfg.sms.maxLengthZh || 190) : cfg.sms.maxLength || 480;
  const budget = (s, n) => (s && s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s);

  const actionBlock =
    c.kind === "decision"
      ? `${L.action}: ${budget(c.question || c.action || "?", 160)}${c.options?.length ? ` (${budget(c.options.join(" / "), 120)})` : ""}`
      : c.action
        ? `${L.action}: ${budget(c.action, 120)}`
        : `${L.action}: ${L.noAction}`;

  const artLine = c.artifacts?.length ? `${L.artifacts}: ${budget(c.artifacts.join(", "), 100)}` : "";

  const assemble = (gl, rl, art) =>
    [
      head,
      `${L.project}: ${budget(c.project, 50)}`,
      c.kind === "decision" ? actionBlock : "",
      gl ? `${L.goal}: ${budget(c.goal, gl)}` : "",
      rl ? `${L.result}: ${budget(c.result, rl)}` : "",
      art ? artLine : "",
      c.kind !== "decision" ? actionBlock : "",
      linkLine,
    ]
      .filter(Boolean)
      .join("\n");

  for (const [gl, rl, art] of [
    [200, 300, true],
    [120, 200, true],
    [60, 120, false],
    [30, 70, false],
    [0, 60, false],
    [0, 30, false],
  ]) {
    const t = assemble(gl, rl, art);
    if (t.length <= baseMax) return t;
  }
  // last resort: the essentials + the link
  return [head, `${L.project}: ${budget(c.project, 40)}`, actionBlock, linkLine].filter(Boolean).join("\n");
}

/** Pre-filled mailto: the click fills subject+body, the human only hits send. */
export function mailtoReply({ to, subject, body }) {
  const addr = /<([^>]+)>/.exec(to || "") ? /<([^>]+)>/.exec(to)[1] : to || "";
  const reSubject = /^Re:/i.test(subject) ? subject : `Re: ${subject}`;
  return `mailto:${addr}?subject=${encodeURIComponent(reSubject)}&body=${encodeURIComponent(body || "")}`;
}

/**
 * HTML card using INLINE styles only (Gmail/mobile strip <style>).
 * One single button: the pre-filled mailto (reply shortcut).
 */
export function htmlCard(c, cfg) {
  const L = LABELS[cfg.language] || LABELS.en;
  const kind = KIND_TONE[c.kind] ? c.kind : "done";
  // colour/icon/title come from the TONE (three families), never from the kind itself
  const tone = toneOf(kind);
  const palette = TONE_PALETTE[tone];
  const title =
    kind === "decision" ? L.decision
      : kind === "failure" ? L.failure
        : kind === "halted" ? L.halted
          : kind === "secret" ? L.subjSecret
            : kind === "blocked" ? L.subjBlocked
              : kind === "ack" ? L.ack
            : kind === "progress" ? L.progress
              : kind === "reminder" ? L.subjReminder
                : L.done;
  const { band, accent, soft, line } = palette;
  const e = (v) => esc(v);
  const font = String(cfg.card.font || "system-ui,-apple-system,'Segoe UI',Roboto,sans-serif").replace(/"/g, "'");
  const ul = { high: L.high, normal: L.normal, low: L.low }[c.urgency];
  const w = cfg.card.width - 80;

  const secTitle = (t) => `<div style="font-size:11px;letter-spacing:1.3px;color:#8a94a6;margin:0 0 8px;text-transform:uppercase">${e(t)}</div>`;

  const mascotBanner = (heading, sub) =>
    c.mascotCid
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f8ff;border:1px solid ${line};border-radius:12px;margin:0 0 14px">
          <tr>
            <td style="width:84px;padding:12px 0 12px 14px;vertical-align:middle">
              <img src="cid:${e(c.mascotCid)}" width="72" height="72" alt="Pi working" style="display:block;border-radius:14px;border:1px solid #d5e2f7"/>
            </td>
            <td style="padding:12px 16px 12px 12px;vertical-align:middle">
              <div style="font-size:15px;font-weight:700;color:${band};line-height:1.35">${e(heading)}</div>
              <div style="font-size:13px;color:#52627a;line-height:1.5;margin-top:4px">${e(sub)}</div>
            </td>
          </tr>
        </table>`
      : "";

  const progressBlock = () => {
    const trig = c.triggerReply
      ? `<div style="margin:0 0 14px">
          ${secTitle(L.progressTrigger)}
          <div style="background:#f8fafc;border:1px solid #e8edf3;border-left:3px solid ${accent};border-radius:8px;padding:12px 14px;font-size:14px;line-height:1.65;color:#111827;word-break:break-word">${e(c.triggerReply).replace(/\n/g, "<br>")}</div>
        </div>`
      : "";
    const curStep = `<div style="margin:0 0 14px">
        ${secTitle(L.progressCurrent)}
        <div style="background:${soft};border:1px solid ${line};border-radius:8px;padding:12px 14px;font-size:14.5px;font-weight:600;color:#111827;word-break:break-word">${e(c.step || "running")}</div>
      </div>`;
    const recentList = Array.isArray(c.steps) && c.steps.length
      ? `<div style="margin:0 0 8px">
          ${secTitle(L.progressRecent)}
          <ul style="margin:0;padding:0 0 0 18px;font-size:13.5px;line-height:1.65;color:#374151">${c.steps
            .map((s) => `<li style="margin:2px 0;word-break:break-word">${e(typeof s === "string" ? s : s.step || "")}</li>`)
            .join("")}</ul>
        </div>`
      : "";
    return `<div style="padding:18px 0 14px">${mascotBanner(L.progressBannerTitle || "Still working on this!", L.progressBannerSub || L.progressRunning)}${trig}${curStep}${recentList}<div style="margin-top:10px;font-size:12.5px;color:#6b7280">${e(L.progressRunning)}</div></div>`;
  };

  const haltedBlock = () => {
    const errBox = c.error
      ? `<div style="margin:0 0 14px">
          ${secTitle(L.haltedError)}
          <div style="background:#fef2f2;border:1px solid #fecaca;border-left:3px solid ${accent};border-radius:8px;padding:12px 14px;font-size:14px;line-height:1.6;color:#991b1b;word-break:break-word">${e(c.error).replace(/\n/g, "<br>")}</div>
        </div>`
      : "";
    const lastStepBox = `<div style="margin:0 0 14px">
        ${secTitle(L.haltedLastStep)}
        <div style="background:${soft};border:1px solid ${line};border-radius:8px;padding:12px 14px;font-size:14.5px;font-weight:600;color:#111827;word-break:break-word">${e(c.step || "running")}</div>
      </div>`;
    const urlCta = c.baseUrl
      ? `<a href="${e(c.baseUrl)}" style="display:block;text-align:center;background:${accent};color:#ffffff;text-decoration:none;border-radius:11px;padding:14px 16px;margin:14px 0 8px;font-size:15px;font-weight:700">${e(L.haltedOpen)}</a>
         <div style="font-size:12.5px;color:#6b7280;word-break:break-all"><a href="${e(c.baseUrl)}" style="color:#b91c1c">${e(c.baseUrl)}</a></div>`
      : "";
    return `<div style="padding:18px 0 14px">
      ${errBox}
      ${lastStepBox}
      <div style="background:${soft};border:1px solid ${line};border-radius:12px;padding:16px 18px;margin:8px 0 4px">
        <div style="font-size:15px;font-weight:700;color:#991b1b;line-height:1.5">${e(L.haltedAction)}</div>
        ${urlCta}
      </div>
    </div>`;
  };

  // 🔐 secret input: the only way in is the page, where the browser encrypts. Deliberately no
  // mailto button: a password typed into a reply would sit in Gmail, in our inbox, in the timeline
  // and in the model's context. The human gets a link; the answer never becomes an e-mail.
  const secretBlock = () => `
    <div style="padding:18px 0 6px">
      ${secTitle(L.secretPrompt)}
      <div style="font-size:19px;font-weight:700;color:#111827;line-height:1.45;margin:0 0 10px">${e(c.secretPrompt || c.question || "")}</div>
      ${c.secretTarget ? `<div style="font-size:13.5px;color:#475569;margin:0 0 12px">${e(L.secretTarget)}: <code style="background:#f1f5f9;padding:2px 6px;border-radius:5px">${e(c.secretTarget)}</code></div>` : ""}
      ${c.inputPage ? `<a href="${e(c.inputPage)}" style="display:block;text-align:center;background:${accent};color:#ffffff;text-decoration:none;border-radius:11px;padding:15px 16px;margin:14px 0 10px;font-size:15.5px;font-weight:700">${e(L.secretBtn)}</a>` : ""}
      <div style="background:#fff7ed;border:1px solid #fed7aa;border-left:3px solid #d97706;border-radius:8px;padding:12px 14px;font-size:13px;line-height:1.65;color:#7c2d12">${e(L.secretWarn)}</div>
      ${c.expiresLabel ? `<div style="font-size:12.5px;color:#6b7280;margin-top:10px">${e(L.secretExpires)}: <b>${e(c.expiresLabel)}</b></div>` : ""}
    </div>`;

  // ⏸ Pi is blocked on a native prompt (ctx.ui.confirm / input / select): one reply and it moves
  const blockedBlock = () => `
    <div style="padding:18px 0 10px">
      ${secTitle(L.blockedKind)}
      <div style="font-size:19px;font-weight:700;color:#111827;line-height:1.45;margin:0 0 8px">${e(c.blockedTitle || c.question || "")}</div>
      <div style="font-size:13.5px;color:#475569;margin:0 0 12px"><code style="background:#f1f5f9;padding:2px 6px;border-radius:5px">${e(c.blockedKind || "input")}</code>${c.waitingLabel ? ` · ${e(c.waitingLabel)}` : ""}</div>
      <div style="background:#f8fafc;border:1px solid #e8edf3;border-left:3px solid ${accent};border-radius:8px;padding:13px 15px;font-size:14px;line-height:1.7;color:#111827">${renderMarkdown(c.result || "")}</div>
    </div>`;

  const outBlock =
    kind === "ack"
      ? `<div style="padding:18px 0 14px">
          ${mascotBanner(L.ackBannerTitle || "Got it! I'm on it right now", L.ackBannerSub || L.ackNoReply)}
          ${secTitle(L.ackReply)}
          <div style="background:#f8fafc;border:1px solid #e8edf3;border-left:3px solid ${accent};border-radius:8px;padding:14px 16px;font-size:14.5px;line-height:1.7;color:#111827;word-break:break-word">${e(c.quote ?? c.result ?? "").replace(/\n/g, "<br>")}</div>
          <div style="margin-top:12px;font-size:12.5px;color:#6b7280">${e(c.mailto ? L.ackAppend : L.ackNoReply)}</div>
        </div>`
      : kind === "progress"
        ? progressBlock()
        : kind === "secret"
          ? secretBlock()
          : kind === "blocked"
            ? blockedBlock()
            : kind === "halted"
              ? haltedBlock()
          : cfg.email.showRawOutput
          ? `<div style="padding:18px 0 14px">
              ${secTitle(L.outputTitle)}
              <div style="background:#f8fafc;border:1px solid #e8edf3;border-left:3px solid ${accent};border-radius:8px;padding:14px 16px;font-size:14px;line-height:1.7;color:#111827;word-break:break-word">${renderMarkdown(c.output)}</div>
             </div>`
          : `<div style="padding:18px 0 14px">${secTitle(L.result)}<div style="font-size:14.5px;line-height:1.65;color:#1f2937">${renderMarkdown(c.result)}</div></div>`;

  const shot = cfg.email.inlineCard && c.pngCid ? `<div style="padding:16px 0 4px">${secTitle(cfg.language === "zh" ? "卡片预览" : "Preview")}<img src="cid:${c.pngCid}" width="${w - 48}" alt="card" style="max-width:100%;border:1px solid #e8edf3;border-radius:10px"/></div>` : "";

  // Reminder resends reuse the exact same card wrapper, adding a top band so the human
  // immediately sees this is reminder n of maxTotal rather than a brand-new event.
  const reminderBand =
    c.reminder && c.reminder.n && c.reminder.maxTotal
      ? `<div data-band="reminder" style="background:${soft};color:${band};border-bottom:1px solid ${line};padding:10px 24px;font-size:12.5px;font-weight:700;letter-spacing:0.3px">🔁 ${e(L.subjReminder)} ${e(c.reminder.n)}/${e(c.reminder.maxTotal)}</div>`
      : "";

  const closeBlock = c.reminder?.closeUrl
    ? `<div style="padding:10px 0 0;font-size:12px;color:#6b7280">▸ <a href="${e(c.reminder.closeUrl)}" style="color:#6b7280">${e(L.closeCard)}</a>${c.reminder.closeKeywords ? ` · ${e(L.orReply)} <code style="background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:11.5px;color:#334155">${e(c.reminder.closeKeywords)}</code>` : ""}</div>`
    : "";

  const headerSub =
    kind === "ack"
      ? e(c.time)
      : kind === "progress"
        ? `${e(c.time)}${c.elapsed ? ` · ${e(L.progressElapsed)}: ${e(c.elapsed)}` : ""}`
        : kind === "secret"
          ? (c.expiresLabel ? `${e(L.secretExpires)}: ${e(c.expiresLabel)}` : e(c.time))
          : kind === "blocked"
            ? e(c.time)
            : kind === "halted"
          ? `${e(c.time)}${c.elapsed ? ` · ${e(L.haltedElapsed)}: ${e(c.elapsed)}` : ""}`
          : `${e(c.time)} · ${L.urgency}: ${e(ul)}`;
  const cardIdMeta = c.cardId ? ` · ${e(L.ackCard)}: <code style="background:#ffffff;padding:1px 6px;border-radius:4px;font-size:12px;color:#334155">#pn:${e(c.cardId)}</code>` : "";
  const footNote =
    kind === "ack"
      ? L.ackNoReply
      : kind === "progress"
        ? L.footInfo
        : kind === "halted"
          ? L.haltedFoot
          : kind === "secret"
            ? L.secretFoot
            : kind === "blocked"
              ? L.blockedFoot
              : c.needs_human
            ? L.footAction
            : L.footInfo;

  // verification images: rendered inline via CID; dropped ones are reported, never hidden
  const imagesBlock =
    c.images?.length || c.imagesDropped?.length
      ? `<div style="padding:16px 0 4px">${
          c.images?.length
            ? secTitle(L.imagesTitle) +
              c.images
                .map(
                  (im) =>
                    `<div style="margin:0 0 12px"><img src="cid:${e(im.cid)}" width="${w - 48}" alt="${e(im.name)}" style="max-width:100%;border:1px solid #e8edf3;border-radius:10px"/><div style="font-size:12px;color:#6b7280;margin-top:4px">${e(im.orig || im.name)} · ${Math.round((im.bytes || 0) / 1024)} KB</div></div>`,
                )
                .join("")
            : ""
        }${
          c.imagesDropped?.length
            ? `<div style="font-size:12.5px;color:#92400e">${e(L.imagesDropped)} ${c.imagesDropped.map((d) => `${e(d.name)} (${e(d.reason)})`).join(", ")}</div>`
            : ""
        }</div>`
      : "";

  return `<!doctype html><html lang="${cfg.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#eef1f5;font-family:${font};color:#1f2937;-webkit-font-smoothing:antialiased">
  <div data-card="pi-notify-smart" data-kind="${kind}" data-tone="${tone}" style="max-width:${w}px;margin:0 auto;background:#ffffff;border:1px solid #e3e8ef;border-radius:16px;overflow:hidden">
    ${reminderBand}
    <div style="background:${band};color:#ffffff;padding:20px 24px">
      <div style="font-size:19px;font-weight:700">${KIND_ICON[kind]} ${e(title)}</div>
      <div style="font-size:12.5px;color:#ffffff;opacity:.9;margin-top:5px">${headerSub}</div>
    </div>
    <div style="background:${soft};padding:13px 24px;border-bottom:1px solid ${line};font-size:13px;color:#5b6472">
      ${L.project}: <b style="color:#111827;font-family:ui-monospace,Menlo,monospace">${e(c.project)}</b>${cardIdMeta}
    </div>
    <div style="padding:6px 24px 22px">
      ${outBlock}
      ${c.replyTag ? `<div style="background:${soft};border:1px solid ${line};border-radius:12px;padding:16px 18px;margin:8px 0 4px">
          ${c.degraded ? `<div style="font-size:12px;color:#92400e;margin:0 0 8px">⚠️ ${e(L.degradedNote)}${c.degradedReason ? ` (${e(c.degradedReason)})` : ""}</div>` : ""}
          ${secTitle(c.needs_human ? L.action : L.replyTitle)}
          <div style="font-size:15.5px;font-weight:650;color:#111827;line-height:1.6">${e(c.question || c.action || "")}</div>
          ${c.mailto ? `<a href="${e(c.mailto)}" style="display:block;text-align:center;background:${accent};color:#ffffff;text-decoration:none;border-radius:11px;padding:15px 16px;margin:16px 0 10px;font-size:15px;font-weight:700">${e(c.needs_human ? L.btn : L.btnContinue)}</a>` : ""}
          ${c.options?.length ? `<div style="margin:0 0 12px">${normalizeOptions(c.options, { max: 8 }).map((o, i) => `<div style="font-size:13.5px;color:#334155;line-height:1.65;margin:7px 0;padding-left:28px;text-indent:-28px"><b style="color:${accent};display:inline-block;min-width:28px">${i + 1}.</b> ${e(o)}</div>`).join("")}</div>` : ""}
          <div style="font-size:12.5px;color:#6b7280">${e(L.hint)}${c.replyTag ? ` · <code style="background:#f1f5f9;padding:2px 6px;border-radius:5px;font-size:12.5px;color:#334155">${e(c.replyTag)}</code>` : ""}${c.attachNote ? ` · ${e(c.attachNote)}` : ""}</div>
        </div>` : ""}
      ${shot}
      ${imagesBlock}
      ${closeBlock}
    </div>
    <div style="padding:13px 24px;background:#f8fafc;border-top:1px solid #eef1f5;font-size:11.5px;color:#7b8494">
      pi-notify-smart · ${e(footNote)}
    </div>
  </div>
</body></html>`;
}

/** Build a normalized ack receipt card quoting the human reply verbatim (truncated around 400 chars). */
export function buildAckCard(q, reply, { maxQuote = 900, mascotCid = null, mailto = null, replyTag = null } = {}) {
  const raw = String(reply?.answer || "");
  const quote = raw.length > maxQuote ? raw.slice(0, Math.max(0, maxQuote - 1)) + "…" : raw;
  const stamp = reply?.at
    ? new Date(reply.at).toLocaleString("en-GB", {
        weekday: "short",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : now();
  return {
    kind: "ack",
    needs_human: false,
    urgency: "low",
    cardId: q.id,
    project: String(q.project || "project").slice(0, 80),
    quote,
    result: quote,
    output: quote,
    replySource: reply?.source || "email",
    replySeq: reply?.seq || 1,
    replyTag: replyTag || `#pn:${q.id}`,
    mailto,
    mascotCid,
    time: stamp,
  };
}

/** Build a normalized card object for a reminder resend so it renders through htmlCard(). */
export function buildReminderCard(q, { n, maxTotal, mailto = null, pageLink = null, closeUrl = null, closeKeywords = null } = {}) {
  // a reminder resend is always the REMINDER family (slate-blue, 🔔) - the ORIGINAL kind stays on
  // the question itself, but the resend must look like a nudge, not like a fresh alarm
  const kind = "reminder";
  const body = String(q.note || q.question || "").slice(0, 1500);
  return {
    kind,
    originKind: q.kind || "decision",
    needs_human: q.kind !== "done",
    urgency: kind === "decision" ? "high" : "normal",
    project: String(q.project || "project").slice(0, 80),
    goal: "",
    result: body,
    output: body,
    artifacts: [],
    action: q.question || "",
    question: q.question || "",
    options: q.options || [],
    why: "",
    replyTag: `#pn:${q.id}`,
    mailto,
    pageLink,
    autoReply: q.autoReply || null,
    time: now(),
    reminder: { n, maxTotal, closeUrl, closeKeywords },
  };
}

/** Copy an accepted file into the store under the card id; name is generated (img-N.ext). */
export function stageImages(inputImages, { qid = null, cfg } = {}) {
  const P = cfg?.notify?.images || {};
  const list = (Array.isArray(inputImages) ? inputImages : []).map(String).filter(Boolean);
  const staged = [];
  const dropped = [];
  const base = (p) => String(p).split(/[\\/]/).pop();
  if (!list.length) return { staged, dropped };
  if (P.enabled === false) {
    for (const p of list) dropped.push({ name: base(p), reason: "images disabled (notify.images.enabled=false)" });
    return { staged, dropped };
  }
  // a tmp bucket for image-only cards (done/failure without a question): still copied into the
  // store so the email can attach them and the path is never guessed from input
  const dir = path.join(CARDS_DIR, qid || `tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  const maxImg = Math.max(1, Number(P.maxMbPerImage) || 1.5) * 1024 * 1024;
  const maxTotal = Math.max(1, Number(P.maxTotalMb) || 3) * 1024 * 1024;
  const maxN = Math.max(0, Number(P.maxImages ?? 3));
  let total = 0;
  for (const p of list) {
    const name = base(p);
    if (staged.length >= maxN) {
      dropped.push({ name, reason: `over the ${maxN}-image limit` });
      continue;
    }
    const m = /\.(png|jpe?g|webp)$/i.exec(name);
    if (!m) {
      dropped.push({ name, reason: "not an image (png/jpg/webp only)" });
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(p);
    } catch {
      dropped.push({ name, reason: "file not readable" });
      continue;
    }
    if (buf.length > maxImg) {
      dropped.push({ name, reason: `too large (${(buf.length / 1e6).toFixed(1)} MB > ${P.maxMbPerImage || 1.5} MB)` });
      continue;
    }
    if (total + buf.length > maxTotal) {
      dropped.push({ name, reason: `total size cap (${P.maxTotalMb || 3} MB) reached` });
      continue;
    }
    fs.mkdirSync(dir, { recursive: true });
    const n = staged.length + 1;
    const ext = "." + m[1].toLowerCase().replace("jpeg", "jpg");
    const fname = `img-${n}${ext}`;
    fs.writeFileSync(path.join(dir, fname), buf);
    total += buf.length;
    staged.push({ cid: `pnimg${n}`, file: path.join(dir, fname), name: fname, orig: name, bytes: buf.length });
  }
  return { staged, dropped };
}

/** Format a duration in milliseconds as a concise human string ("8m", "1h 12m"). */
export function formatElapsed(ms) {
  const mins = Math.max(0, Math.floor(Math.max(0, Number(ms) || 0) / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** Build a normalized "Ongoing" progress card from a running heartbeat entry. */
export function buildProgressCard(beat, { now: nowMs = Date.now(), maxQuote = 400, mascotCid = null, mailto = null, replyTag = null } = {}) {
  const startedAt = Number(beat?.startedAt) || nowMs;
  const elapsedMs = Math.max(0, nowMs - startedAt);
  const rawTrigger = String(beat?.triggerReply || "").trim();
  const triggerReply = rawTrigger
    ? rawTrigger.length > maxQuote
      ? rawTrigger.slice(0, Math.max(0, maxQuote - 1)) + "…"
      : rawTrigger
    : null;
  const recentSteps = Array.isArray(beat?.steps) ? beat.steps.slice(-5) : [];
  const step = String(beat?.step || "running").slice(0, 160);
  const stamp = new Date(nowMs).toLocaleString("en-GB", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return {
    kind: "progress",
    needs_human: false,
    urgency: "low",
    project: String(beat?.project || "project").slice(0, 80),
    elapsed: formatElapsed(elapsedMs),
    elapsedMin: Math.floor(elapsedMs / 60_000),
    step,
    steps: recentSteps,
    triggerReply,
    result: step,
    output: step,
    replyTag,
    mailto,
    mascotCid,
    time: stamp,
  };
}

/** Build a normalized loud-red "Interrupted - go back to Pi" card from a stalled or errored beat. */
export function buildHaltedCard(beat, { now: nowMs = Date.now(), baseUrl = "", error = null, mailto = null, replyTag = null } = {}) {
  const startedAt = Number(beat?.startedAt) || nowMs;
  const elapsedMs = Math.max(0, nowMs - startedAt);
  const step = String(beat?.step || "running").slice(0, 160);
  const errText = String(error ?? beat?.error ?? "").trim().slice(0, 400) || null;
  const recentSteps = Array.isArray(beat?.steps) ? beat.steps.slice(-5) : [];
  const stamp = new Date(nowMs).toLocaleString("en-GB", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return {
    kind: "halted",
    needs_human: true,
    urgency: "high",
    project: String(beat?.project || "project").slice(0, 80),
    turnId: beat?.turnId || null,
    elapsed: formatElapsed(elapsedMs),
    elapsedMin: Math.floor(elapsedMs / 60_000),
    step,
    steps: recentSteps,
    error: errText,
    baseUrl: String(baseUrl || "").trim(),
    result: errText || step,
    output: errText || step,
    replyTag,
    mailto,
    time: stamp,
  };
}

export function renderCardImage(c, cfg) {
  fs.mkdirSync(CARDS_DIR, { recursive: true });
  const id = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const html = path.join(CARDS_DIR, `card-${id}.html`);
  const png = path.join(CARDS_DIR, `card-${id}.png`);
  fs.writeFileSync(html, htmlCard(c, cfg), "utf8");
  try {
    execFileSync(
      "python3",
      [
        "-c",
        `import sys;from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b=p.chromium.launch(args=["--no-sandbox"])
    pg=b.new_page(viewport={"width":${cfg.card.width},"height":400})
    pg.goto("file://${html}")
    pg.screenshot(path="${png}", full_page=True)
    b.close()`,
      ],
      { stdio: "pipe", timeout: 60000 },
    );
  } catch {
    try {
      const h = Math.min(1600, 320 + 90 * ((c.result?.length || 0) / 120 + (c.artifacts?.length || 0) + 6));
      execFileSync(
        cfg.card.chrome,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          "--hide-scrollbars",
          `--window-size=${cfg.card.width},${Math.round(h)}`,
          `--screenshot=${png}`,
          `file://${html}`,
        ],
        { stdio: "pipe", timeout: 60000 },
      );
    } catch (e) {
      return { html, png: null, error: String(e.message).slice(0, 200) };
    }
  }
  return { html, png: fs.existsSync(png) ? png : null };
}

/**
 * 🔐 The card for "Pi is blocked on a credential". Built from a vault request: it carries the
 * input page link and deliberately NO mailto - the only acceptable way in is the page, where the
 * browser encrypts before anything leaves the phone.
 */
export function buildSecretCard(req, cfg, { pageUrl } = {}) {
  const L = LABELS[cfg.language] || LABELS.en;
  const left = Math.max(0, Math.round((req.expires - Date.now()) / 60_000));
  return {
    kind: "secret",
    needs_human: true,
    urgency: "high",
    project: req.project,
    goal: L.subjSecret,
    secretPrompt: req.prompt,
    secretTarget: req.target || "",
    inputPage: pageUrl || null,
    expiresLabel: `${left} min`,
    question: req.prompt,
    action: L.subjSecret,
    why: req.note || "",
    result: "",
    output: "",
    options: [],
    autoReply: null,
    mailto: null,
    replyTag: null,
    secretId: req.id,
    time: now(),
  };
}

/** ⏸ The card for "Pi is waiting on a native prompt" (confirm / input / select / editor). */
export function buildBlockedCard({ project, promptKind = "input", title, waitingLabel = "", body = "", urgency = "high" }, cfg) {
  const L = LABELS[cfg.language] || LABELS.en;
  return {
    kind: "blocked",
    needs_human: true,
    urgency,
    project,
    goal: L.subjBlocked,
    blockedKind: promptKind,
    blockedTitle: title || L.subjBlocked,
    waitingLabel,
    question: title || L.subjBlocked,
    action: title || L.subjBlocked,
    result: body,
    output: body,
    why: "",
    options: [],
    time: now(),
  };
}
