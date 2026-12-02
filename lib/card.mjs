import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CARDS_DIR } from "./config.mjs";

export const LABELS = {
  zh: {
    done: "任务完成",
    decision: "需要你决定",
    failure: "任务失败",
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
    btn: "一键回复（自动填好，点发送即可）",
    hint: "或直接在邮件里回复我",
    footAction: "等你回复",
    footInfo: "仅告知，无需回复",
    outputTitle: "模型最后一轮输出",
    replyTitle: "回复以继续",
    btnContinue: "回复 / 追加新要求（打开已写好主题的草稿）",
  },
  fr: {
    done: "Tâche terminée",
    decision: "Décision requise",
    failure: "Échec de la tâche",
    project: "Projet",
    goal: "Objectif",
    result: "Résultat",
    artifacts: "Artefacts",
    action: "Ce qu'il te reste à faire",
    options: "Options",
    why: "Pourquoi",
    urgency: "Priorité",
    source: "Notification Pi",
    noAction: "Aucune action requise",
    high: "haute",
    normal: "normale",
    low: "basse",
    subjDone: "Tache terminee",
    subjDecision: "Decision requise",
    subjFailure: "Echec",
    btn: "Repondre en un clic (texte deja redige, il ne reste qu'a envoyer)",
    hint: "ou reponds directement a cet email",
    footAction: "en attente de ta reponse",
    footInfo: "information seulement",
    outputTitle: "Derniere sortie du modele",
  },
  en: {
    done: "Task done",
    decision: "Your decision needed",
    failure: "Task failed",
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
    btn: "Reply in one click (draft is ready, just hit send)",
    hint: "or just reply to this email",
    footAction: "waiting for your reply",
    footInfo: "information only",
    outputTitle: "Model last output",
    replyTitle: "Reply to continue",
    btnContinue: "Reply / add new requirements (opens a pre-filled draft)",
    btn: "One-click reply (draft ready, just hit send)",
  },
};

export const KIND_ICON = { done: "✅", decision: "⚠️", failure: "❌" };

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
    project: String(verdict?.project || input.project || "projet").slice(0, 80),
    goal: String(verdict?.goal || input.task_goal || "").slice(0, 400),
    result: String(verdict?.result || input.result || "").slice(0, 900),
    artifacts: (verdict?.artifacts?.length ? verdict.artifacts : input.artifacts) || [],
    action: String(verdict?.action_required ?? (kind === "decision" ? "" : "")).slice(0, 400),
    options: verdict?.options || input.options || [],
    why: String(verdict?.why || "").slice(0, 400),
    question: input.question || "",
    links: null,
    replyTag: null,
    output: String(input.output || input.result || "").slice(0, 8000),
    autoReply: null,
    output: String(input.output || input.result || "").slice(0, 6000),
    autoReply: input.auto_reply || null,
    time: now(),
  };
}

/** SMS-court : juste une pince d'appel, la carte complete part par email. */
export function pingText(c, cfg) {
  const L = LABELS[cfg.language] || LABELS.zh;
  const icon = KIND_ICON[c.kind];
  const title = c.kind === "decision" ? L.decision : c.kind === "failure" ? L.failure : L.done;
  const stamp = new Date().toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const max = cfg.sms.pingMaxLength || 90;
  const budget = (s, n) => (s && s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s);
  const mailWord = cfg.language === "zh" ? "邮件" : "l'email";

  const head = `${icon}【${title}】${stamp}`;
  const prj = budget(c.project, 28);
  if (c.kind === "decision") {
    const q = budget(c.question || c.action || "", 34);
    const one = `${head} ${prj} : ${q}`;
    const tail = cfg.language === "zh" ? " → 请看邮件并回复" : " -> voir et repondre a ${mailWord}";
    const room = max - head.length - tail.length - 3;
    if (one.length + tail.length <= max) return one + tail;
    return `${head} ${budget(prj, 16)}${tail}`;
  }
  return `${head} ${prj}${cfg.language === "zh" ? " → 详情见邮件" : ` -> detail dans ${mailWord}`}`.slice(0, max);
}

/** Carte texte compacte pour le SMS (les CJK comptent en UCS-2 : 70 car/SMS). */
export function smsText(c, cfg) {
  const L = LABELS[cfg.language] || LABELS.zh;
  const ul = { high: L.high, normal: L.normal, low: L.low }[c.urgency];
  const icon = KIND_ICON[c.kind];
  const title = c.kind === "decision" ? L.decision : c.kind === "failure" ? L.failure : L.done;
  const stamp = new Date().toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const head = `${icon}【${title}】${stamp} ${L.urgency}:${ul}`;

  const linkLine = c.links?.answer && cfg.sms.includeLink ? `👉 ${cfg.language === "zh" ? "点这里回复" : "Repondre"}: ${c.links.answer}` : "";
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
  // dernier recours : l'essentiel + le lien
  return [head, `${L.project}: ${budget(c.project, 40)}`, actionBlock, linkLine].filter(Boolean).join("\n");
}

/** mailto deja redige : le clic remplit sujet+corps, l'humain n'a plus qu'a envoyer */
export function mailtoReply({ to, subject, body }) {
  const addr = /<([^>]+)>/.exec(to || "") ? /<([^>]+)>/.exec(to)[1] : to || "";
  const reSubject = /^Re:/i.test(subject) ? subject : `Re: ${subject}`;
  return `mailto:${addr}?subject=${encodeURIComponent(reSubject)}&body=${encodeURIComponent(body || "")}`;
}

/**
 * Carte HTML en styles INLINE uniquement ( Gmail/mobile ne gardent pas les <style>).
 * Un seul bouton : mailto pre-rempli (raccourci de reponse).
 */
export function htmlCard(c, cfg) {
  const L = LABELS[cfg.language] || LABELS.zh;
  const kind = c.kind === "decision" ? "decision" : c.kind === "failure" ? "failure" : "done";
  const accent = kind === "decision" ? "#d97706" : kind === "failure" ? "#dc2626" : "#059669";
  const soft = kind === "decision" ? "#fff7ed" : kind === "failure" ? "#fef2f2" : "#ecfdf5";
  const line = kind === "decision" ? "#fed7aa" : kind === "failure" ? "#fecaca" : "#a7f3d0";
  const e = (v) => esc(v);
  const font = cfg.card.font;
  const title = kind === "decision" ? L.decision : kind === "failure" ? L.failure : L.done;
  const ul = { high: L.high, normal: L.normal, low: L.low }[c.urgency];
  const w = cfg.card.width - 80;

  const secTitle = (t) => `<div style="font-size:11px;letter-spacing:1.3px;color:#8a94a6;margin:0 0 8px;text-transform:uppercase">${e(t)}</div>`;

  const outBlock = cfg.email.showRawOutput
    ? `<div style="padding:18px 0 14px">
        ${secTitle(L.outputTitle)}
        <div style="background:#f8fafc;border:1px solid #e8edf3;border-left:3px solid ${accent};border-radius:8px;padding:14px 16px;font-size:14.5px;line-height:1.75;color:#111827;word-break:break-word">${e(c.output).replace(/\n/g, "<br>")}</div>
       </div>`
    : `<div style="padding:18px 0 14px">${secTitle(L.result)}<div style="font-size:15px;line-height:1.65;color:#1f2937">${e(c.result).replace(/\n/g, "<br>")}</div></div>`;

  const shot = cfg.email.inlineCard && c.pngCid ? `<div style="padding:16px 0 4px">${secTitle(cfg.language === "zh" ? "卡片预览" : "Apercu")}<img src="cid:${c.pngCid}" width="${w - 48}" alt="carte" style="max-width:100%;border:1px solid #e8edf3;border-radius:10px"/></div>` : "";

  return `<!doctype html><html lang="${cfg.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#eef1f5;font-family:${font};color:#1f2937;-webkit-font-smoothing:antialiased">
  <div style="max-width:${w}px;margin:0 auto;background:#ffffff;border:1px solid #e3e8ef;border-radius:16px;overflow:hidden">
    <div style="background:${accent};color:#ffffff;padding:20px 24px">
      <div style="font-size:19px;font-weight:700">${KIND_ICON[kind]} ${e(title)}</div>
      <div style="font-size:12.5px;color:#ffffff;opacity:.9;margin-top:5px">${e(c.time)} · ${L.urgency}: ${e(ul)}</div>
    </div>
    <div style="background:${soft};padding:13px 24px;border-bottom:1px solid ${line};font-size:13px;color:#5b6472">
      ${L.project}: <b style="color:#111827;font-family:ui-monospace,Menlo,monospace">${e(c.project)}</b>
    </div>
    <div style="padding:6px 24px 22px">
      ${outBlock}
      ${c.replyTag ? `<div style="background:${soft};border:1px solid ${line};border-radius:12px;padding:16px 18px;margin:8px 0 4px">
          ${secTitle(c.needs_human ? L.action : L.replyTitle)}
          <div style="font-size:15.5px;font-weight:650;color:#111827;line-height:1.6">${e(c.question || c.action || "")}</div>
          ${c.mailto ? `<a href="${e(c.mailto)}" style="display:block;text-align:center;background:${accent};color:#ffffff;text-decoration:none;border-radius:11px;padding:15px 16px;margin:16px 0 10px;font-size:15px;font-weight:700">${e(c.needs_human ? L.btn : L.btnContinue)}</a>` : ""}
          <div style="font-size:12.5px;color:#6b7280">${e(L.hint)}${c.replyTag ? ` · <code style="background:#f1f5f9;padding:2px 6px;border-radius:5px;font-size:12.5px;color:#334155">${e(c.replyTag)}</code>` : ""}</div>
        </div>` : ""}
      ${shot}
      ${c.pageLink ? `<div style="padding:10px 0 0;font-size:12.5px;color:#6b7280">▸ <a href="${e(c.pageLink)}" style="color:#2563eb">page de reponse (identique, uniquement depuis le meme WiFi)</a></div>` : ""}
    </div>
    <div style="padding:13px 24px;background:#f8fafc;border-top:1px solid #eef1f5;font-size:11.5px;color:#7b8494">
      pi-notify · ${e(c.needs_human ? L.footAction : L.footInfo)}
    </div>
  </div>
</body></html>`;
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
