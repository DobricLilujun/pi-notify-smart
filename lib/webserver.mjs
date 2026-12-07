import { routeSummary, setProjectRoute, detectProjects, resolveRoute, toList, setReceivers, muteLevel, setSender, ensureAccount, setAuto, AUTO_MODE_NAMES, setReminder, resolveReminder, setNotifyPref, resolveAck, resolveProgress, resolveHalted, resolveImages } from "./routes.mjs";
import { CONFIG_PATH, loadConfig, loadState, CARDS_DIR } from "./config.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { getQuestion, recordReply, pendingQuestions, unreplied, tunnelInfo, repliesFor, openThreads, threadOpen, closeQuestion, threadLink, closeLink } from "./inbox.mjs";
import { sendReplyAck } from "./notify.mjs";
import { runNotify } from "./core.mjs";
import { overview, sessionTimeline, liveSessions, cardTurnIndex, indexAll, syncCards } from "./timeline.mjs";
import { LABELS, KIND_ICON } from "./card.mjs";

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(title, body, lang) {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0b0f14"><title>${esc(title)}</title>
<style>
 body{margin:0;background:#eef1f5;color:#1f2937;font:16px/1.5 "Avenir Next","Segoe UI",Roboto,"Helvetica Neue","Noto Sans CJK SC","PingFang SC",sans-serif;padding:18px}
 .c{max-width:560px;margin:0 auto}
 h1{font-size:20px;margin:0 0 6px}
 .meta{color:#6b7280;font-size:13px;margin-bottom:14px}
 .q{background:#fff;border:1px solid #e3e8ef;border-radius:14px;padding:16px;margin-bottom:14px;font-size:17px;color:#111827}
 .out{background:#fff;border:1px solid #e3e8ef;border-left:3px solid #d97706;border-radius:8px;padding:13px 15px;margin:0 0 14px;font-size:14px;line-height:1.6;color:#111827;max-height:44vh;overflow:auto}
 a.btn,button.btn{display:block;width:100%;box-sizing:border-box;text-align:center;background:linear-gradient(120deg,#d97706,#b45309);color:#fff;text-decoration:none;
   border:0;border-radius:12px;padding:15px;margin:10px 0;font-size:16px;font-weight:650}
 button.alt{background:#fff;color:#1f2937;border:1px solid #cbd5e1;font-weight:500}
 textarea{width:100%;box-sizing:border-box;background:#fff;color:#111827;border:1px solid #cbd5e1;border-radius:12px;padding:13px;font-size:16px;min-height:90px}
 .ok{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;border-radius:12px;padding:14px;margin:14px 0}
 .foot{color:#8a94a6;font-size:12px;margin-top:22px}
 table.tbl{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e8ef;border-radius:12px;overflow:hidden;font-size:14px}
 .tbl th,.tbl td{padding:10px 12px;border-bottom:1px solid #eef1f5;text-align:left;vertical-align:top}
 .tbl th{background:#f8fafc;color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:.6px}
 .tag{display:inline-block;background:#eef2ff;color:#3730a3;border-radius:6px;padding:2px 8px;margin:1px 0;font-size:13px}
 form.form label{display:block;margin:10px 0 4px;font-size:13px;color:#6b7280}
 form.form input{width:100%;box-sizing:border-box;background:#fff;color:#111827;border:1px solid #cbd5e1;border-radius:10px;padding:11px;font-size:15px}
 h2{margin:22px 0 6px;font-size:16px}
 .tl{border:1px solid #e3e8ef;background:#fff;border-radius:14px;padding:14px;margin:0 0 12px}
 .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
 .dots{display:flex;gap:5px;align-items:center;flex-wrap:wrap;margin-top:8px}
 .dot{width:13px;height:13px;border-radius:50%;background:#cbd5e1;display:inline-block;border:0;padding:0}
 .dot.s{background:#2563eb}.dot.m{background:#d97706}.dot.l{background:#b91c1c}.dot.err{background:#111827}
 .card{width:13px;height:13px;border-radius:3px;background:#059669;display:inline-block}
 .card.append{background:#7c3aed}.card.closed{background:#9ca3af}
 .live{display:inline-block;width:9px;height:9px;border-radius:50%;background:#16a34a;animation:p 1.2s infinite}
 @keyframes p{0%{opacity:1}50%{opacity:.25}100%{opacity:1}}
 .chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
 .chip{background:#f1f5f9;color:#334155;border-radius:999px;padding:3px 10px;font-size:12.5px}
 .turn{border-left:4px solid #2563eb;padding-left:12px}
 .turn.l1{border-left-color:#d97706}.turn.l2{border-left-color:#7c3aed}.turn.l3{border-left-color:#059669}.turn.l4{border-left-color:#b91c1c}
 .turn h3{margin:0 0 4px;font-size:16px}
 .asked{color:#475569;font-size:14px;margin:2px 0 6px}
 .did{margin:6px 0 0;padding-left:18px;font-size:14px}
 .fork{color:#7c3aed;font-size:13px}
 .nav{position:fixed;right:14px;bottom:14px;background:#0b0f14;color:#fff;border-radius:10px;padding:8px 12px;font-size:12.5px;opacity:.85}
 a.dot,a.card{text-decoration:none}
</style></head><body><div class="c">${body}</div></body></html>`;
}

function questionPage(q, lang, base) {
  const L = LABELS[lang] || LABELS.zh;
  const replies = repliesFor(q.id);
  const T = (en, zh) => (lang === "zh" ? zh : en);
  const done = q.answered
    ? `<div class="ok">✅ ${T("Answered", "已回复")} <b>#1</b> : ${esc(q.answered)}<br><span class="meta">${new Date(q.answeredAt).toLocaleString("en-GB")}</span></div>`
    : "";
  const thread = replies.length > 1
    ? `<h2>${T("Thread", "追加线程")} · ${replies.length}</h2>` +
      replies.map((r) => `<div class="q" style="font-size:15px"><b>#${r.seq}</b> ${r.duplicate ? "↻ " + T("duplicate", "重复，已忽略") : r.mode === "append" ? "➕ " + T("append", "追加") : "✅"} <span class="meta">${esc(r.source)} · ${new Date(r.at).toLocaleString("en-GB")}</span><br>${esc(r.answer)}</div>`).join("")
    : "";
  const closed = q.closedAt
    ? `<div class="ok">\ud83d\udd12 ${q.answered
        ? T("Thread closed - no more appends", "线程已关闭 - 不能再追加")
        : T("Card closed (you answered directly in the session, or it was closed) - no need to answer", "卡片已关闭（你已在会话中直接回复，或被手动关闭），无需再回复")}<br><span class="meta">${new Date(q.closedAt).toLocaleString("en-GB")}${q.closedReason ? " · " + esc(q.closedReason) : ""}</span></div>`
    : "";
  const reminded = (q.emailsSent || 0) > 1 ? ` \u00b7 \ud83d\udd01 ${(L.subjReminder || "Reminder")} \u00d7${q.emailsSent}` : "";
  let canned = "";
  try { canned = loadConfig().email.autoReplyText || ""; } catch { /* defaults below */ }
  const auto = q.autoReply || canned || "Yes — continue as planned.";
  const out = q.note ? `<div class="out">${esc(q.note).slice(0, 6000).replace(/\n/g, "<br>")}</div>` : "";
  const closedOrExpired = q.closedAt || Date.now() > q.expires;
  const nextSeq = replies.length + 1;
  const form = closedOrExpired
    ? ""
    : `<a class="btn" href="/a/${q.id}?t=${q.token}&k=${encodeURIComponent(auto)}">${nextSeq === 1 ? T("One-click reply:", "一键回复（快捷键）：") : T(`Append #${nextSeq}:`, `追加 #${nextSeq}：`)} ${esc(auto)}</a>
     <form method="post" action="/a/${q.id}">
       <input type="hidden" name="t" value="${q.token}">
       <textarea name="msg" placeholder="${nextSeq === 1 ? T("…or type your reply here", "…或在这里写你的想法，提交后自动回复给 Pi") : T("…add another requirement to THIS card (append)", "…对同一张卡片继续追加要求")}"></textarea>
       <button class="btn alt" type="submit">${nextSeq === 1 ? T("Send this reply to Pi", "发送这条回复给 Pi") : T(`Append requirement #${nextSeq} to Pi`, `把要求 #${nextSeq} 追加给 Pi`)}</button>
     </form>
     ${q.answered ? `<form method="post" action="/x/${q.id}"><input type="hidden" name="t" value="${q.token}"><button class="btn alt" type="submit">${T("Close this card (stop reminders)", "关闭这张卡片（停止提醒）")}</button></form>` : ""}`;
  // the page mirrors the email family: an action card says ACTION-style, a done card says done
  const qKind = q.kind === "failure" ? "failure" : q.kind === "done" ? "done" : "decision";
  const qTitle = qKind === "failure" ? L.failure : qKind === "done" ? L.done : L.decision;
  return page(
    `${L.project}: ${q.project}`,
    `<h1>${KIND_ICON[qKind]} ${esc(qTitle)}</h1>
     <div class="meta">${L.project}: <b>${esc(q.project)}</b> · ${new Date(q.created).toLocaleString("en-GB")}${reminded}</div>
     ${out}
     ${
       q.images?.length
         ? `<div class="out">${esc(T("Images you need to check", "需要你查看的图片"))}${q.images
             .map(
               (im) =>
                 `<div style="margin:8px 0"><img src="/i/${q.id}/${esc(im.name)}?t=${q.token}" style="max-width:100%;border:1px solid #e3e8ef;border-radius:8px"/><div class="meta">${esc(im.orig || im.name)} · ${Math.round((im.bytes || 0) / 1024)} KB</div></div>`,
             )
             .join("")}</div>`
         : ""
     }
     <div class="q">${esc(q.question)}</div>
     ${done}${thread}${closed}
     ${form}
     <div class="foot">pi-notify-smart · ${esc(base)}${q.answered && !closedOrExpired ? ` · ${T("this card stays open for further replies until", "这张卡片在以下时间前仍可继续追加回复：")} ${new Date(q.expires).toLocaleString("en-GB")}` : ""}</div>`,
    lang,
  );
}

function thanksPage(q, answer, lang) {
  const L = LABELS[lang] || LABELS.zh;
  return page(
    "OK",
    `<h1>✅ ${q.replyCount > 1 ? `Append #${q.replyCount} received` : "Reply received"}</h1>
     <div class="q">${esc(q.question)}<br><br><b>${lang === "zh" ? "你的回复" : "Your reply"}:</b> ${esc(answer)}</div>
     ${q.closedAt || Date.now() > q.expires ? "" : `<a class="btn" href="/q/${q.id}?t=${q.token}">${lang === "zh" ? "继续追加要求" : "Add another requirement to this card"}</a>`}
     <div class="foot">Pi reads it on its next psmart_pending / psmart_get_reply call${q.replyCount > 1 ? ` (thread: ${q.replyCount} replies)` : ""}.</div>`,
    lang,
  );
}

function timelinePage(ov, cfg) {
  const T = (en) => en;
  const totals = ov.totals;
  const rows = ov.projects
    .map((p) => {
      const sess = p.sessions
        .map((s) => {
          const dots = Array.from({ length: Math.min(s.turns || 0, 120) }, (_, i) => {
            const t = (s.preview || [])[i] || {};
            const cls = t.err ? "err" : t.d > 600 ? "l" : t.d > 120 ? "m" : t.d ? "s" : "";
            return `<a class="dot ${cls}" href="/timeline/${s.id}#${i}" title="turn ${i + 1}${t.d ? ` - ${t.d}s` : ""}"></a>`;
          }).join("");
          const cards = Array.from({ length: Math.min(s.cards || 0, 12) }, () => `<span class="card" title="notification card"></span>`).join("");
          const ap = Array.from({ length: Math.min(s.appends || 0, 12) }, () => `<span class="card append" title="appended requirement"></span>`).join("");
          return `<div class="tl"><div class="row"><b>${esc(s.project || "?")}</b> <span class="meta">${String(s.id).slice(0, 8)} - ${s.turns || 0} turns - ${s.toolCalls || 0} tool calls${s.lanes > 1 ? ` - <span class="fork">\u2315 ${s.lanes} branches</span>` : ""}${s.alive ? ' <span class="live" title="live session"></span>' : ""}</span></div>
            <div class="meta">${s.lastAt ? new Date(s.lastAt).toLocaleString("en-GB") : ""} - ${s.cards || 0} card(s), ${s.appends || 0} append(s)</div>
            <div class="dots">${dots}${cards}${ap}</div>
            <div class="row" style="margin-top:8px"><a class="btn alt" style="width:auto;padding:9px 14px" href="/timeline/${s.id}">open timeline</a></div></div>`;
        })
        .join("");
      return `<h2>${esc(p.project)} <span class="meta">${p.sessions.length} session(s) - ${p.turns} turns</span></h2>${sess}`;
    })
    .join("");
  const live = (ov.live || []).filter((l) => l.alive).map((l) => `${String(l.id).slice(0, 8)} (${l.project || "?"})`).join(" · ") || "none";
  return page(
    "pi-notify-smart timeline",
    `<h1>\u231b Session timeline</h1>
     <div class="meta">${totals.sessions} session(s) - ${totals.turns} turn card(s) - ${totals.cards} notification card(s) - ${totals.summaries} model summaries</div>
     <div class="meta">live right now: ${esc(live)}</div>
     <div class="row" style="margin:10px 0 14px"><span class="chip">dot = one turn (size by tool calls, colour by duration)</span><span class="chip">\u25a0 green = a card sent</span><span class="chip">\u25a0 purple = an append</span><span class="chip">\u2315 branch</span></div>
     ${rows || `<div class="q">Nothing indexed yet. Type <code>/pi-notify-smart timeline index</code> in any Pi session, then reload this page.</div>`}`,
    cfg.language,
  );
}

function turnCard(t, cardsByTurn, lang) {
  const s = t.summary || {};
  const at = t.at ? new Date(t.at).toLocaleString("en-GB") : "";
  const cd = (cardsByTurn?.get(t.i) || []);
  const chips = [
    t.durationSec != null ? `${t.durationSec}s` : null,
    `${t.toolCalls || 0} tool call(s)`,
    t.files && t.files.length ? `${t.files.length} file(s)` : null,
    t.tokens && t.tokens.output ? `${t.tokens.input}→${t.tokens.output} tok` : null,
    s.outcome ? `outcome: ${s.outcome}` : null,
    t.lane ? `branch ${t.lane}` : null,
    t.errors ? `${t.errors} tool error(s)` : null,
  ].filter(Boolean);
  return `<div class="turn tl ${t.lane ? "l" + (t.lane % 5) : ""}" id="turn-${t.i}">
    <h3>${esc(s.title || (t.asked || "").slice(0, 70) || `turn ${t.i + 1}`)}</h3>
    <div class="meta">#${t.i + 1} - ${at}${t.forkAt != null ? ` - <span class="fork">\u2315 branched from turn ${t.forkAt + 1}</span>` : ""}</div>
    ${t.asked ? `<div class="asked">\ud83d\udcac you: ${esc(t.asked).slice(0, 400).replace(/\n/g, "<br>")}</div>` : ""}
    ${s.agentDid && s.agentDid.length ? `<ul class="did">${s.agentDid.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : ""}
    ${t.lastText ? `<details style="margin-top:6px"><summary class="meta">agent's last answer</summary><div class="out">${esc(t.lastText).slice(0, 3000).replace(/\n/g, "<br>")}</div></details>` : ""}
    ${cd.length ? cd.map((c) => `<div class="ok" style="margin:8px 0 0">\u2691 <a href="/q/${c.id}?t=${c.token || ""}">${esc(String(c.question || "").slice(0, 90))}</a>${c.replyCount ? ` - ${c.replyCount} reply(ies)` : " - unanswered"}${c.appends && c.appends.length ? ` (+${c.appends.length} append)` : ""}${c.closedAt ? " - closed" : ""}</div>`).join("") : ""}
    <div class="chips">${chips.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
  </div>`;
}

function sessionPageView(data, cfg) {
  const { session, turns, cards, live } = data;
  const lanes = new Map();
  for (const t of turns) lanes.set(t.lane || 0, (lanes.get(t.lane || 0) || 0) + 1);
  // a card belongs to the turn that was running when it was sent
  const cardsByTurn = new Map();
  for (const c of cards) {
    const i = cardTurnIndex(session?.id, c.created);
    if (i < 0) continue;
    if (!cardsByTurn.has(i)) cardsByTurn.set(i, []);
    cardsByTurn.get(i).push(c);
  }
  const body = turns
    .map((t) => turnCard(t, cardsByTurn, cfg.language))
    .join("");
  return page(
    `timeline ${session?.project || ""}`,
    `<h1>\u231b ${esc(session?.project || "session")} <span class="meta">${String(session?.id || "").slice(0, 12)}${live?.alive ? ' <span class="live"></span> live' : ""}</span></div>
     <div class="meta">${esc(session?.cwd || "")} - ${turns.length} turns - ${session?.lanes || 1} branch(es) - ${session?.toolCalls || 0} tool calls</div>
     <div class="row" style="margin-bottom:12px"><a class="btn alt" style="width:auto;padding:9px 14px" href="/timeline">\u2190 map</a></div>
     ${body}
     <div class="nav">j / k = next / previous turn - m = map</div>
     <script>
      const ids=[...document.querySelectorAll('.turn')].map(e=>e.id);let cur=-1;
      const go=(d)=>{cur=Math.max(0,Math.min(ids.length-1,cur+d));location.hash='#'+ids[cur];};
      addEventListener('keydown',(e)=>{if(e.key==='j')go(1);else if(e.key==='k')go(-1);else if(e.key==='m')location.href='/timeline';});
     </script>`,
    cfg.language,
  );
}

export function startServer(cfg, keepAlive = false) {
  const lang = cfg.language;
  const server = http.createServer(async (req, res) => {
    try {
    const u = new URL(req.url, "http://x");
    const send = (code, html) => {
      res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    };
    const json = (code, o) => {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(o, null, 2));
    };

    if (u.pathname === "/health") return json(200, { ok: true, pending: pendingQuestions().length, tunnel: tunnelInfo()?.url || null });
    if (u.pathname === "/inbox.json") {
      const admin = cfg.web.adminToken;
      if (admin && u.searchParams.get("key") !== admin) return json(403, { error: "invalid key" });
      return json(200, { pending: pendingQuestions(), replies: unreplied() });
    }
    if (u.pathname === "/") {
      const pend = pendingQuestions();
      const body = pend.length
        ? `<h1>pi-notify-smart</h1><div class="meta">${pend.length} pending question(s)</div>` +
          pend.map((q) => `<a class="btn" href="/q/${q.id}?t=${q.token}">${esc(q.project)} — ${esc(q.question.slice(0, 70))}</a>`).join("")
        : `<h1>pi-notify-smart</h1><div class="meta">No pending questions</div>`;

      return send(200, page("pi-notify-smart", body, lang));
    }

    if (u.pathname === "/settings") {
      const msg = u.searchParams.get("ok") ? `<div class="ok">✅ ${esc(decodeURIComponent(u.searchParams.get("ok")))}</div>` : "";
      const err = u.searchParams.get("err") ? `<div class="q" style="border-left:3px solid #dc2626">${esc(decodeURIComponent(u.searchParams.get("err")))}</div>` : "";
      const back = (m2) => res.writeHead(303, { location: `/settings?${m2}` }).end();
      if (req.method === "POST") {
        const raw = await new Promise((r) => {
          let d = "";
          req.on("data", (c) => {
            if (d.length < 50000) d += c;
          });
          req.on("end", () => r(d));
        });
        const f = new URLSearchParams(raw);
        const level = f.get("level") || "project";
        const key = (f.get("key") || "").trim() || null;
        const action = f.get("action") || "level_set";
        try {
          if (action === "level_set" || action === "level_add") {
            const to = (f.get("to") || "").trim();
            if (!to) return back("err=" + encodeURIComponent("Receiver address required"));
            const r2 = setReceivers(CONFIG_PATH, level, level === "global" ? null : key, { to: to.split(/[,;]/).map((x) => x.trim()).filter(Boolean), append: action === "level_add", enabled: true, ...(level === "session" ? { meta: { project: f.get("project") || null, cwd: f.get("cwd") || null, at: Date.now() } } : {}) });
            if (!r2.ok) return back("err=" + encodeURIComponent(r2.error || "failed"));
            return back("ok=" + encodeURIComponent(`${level}${key ? " " + key : ""} -> ${toList(r2.rule?.to).join(", ")}`));
          }
          if (action === "level_stop" || action === "level_live") {
            const r2 = muteLevel(CONFIG_PATH, level, key, action === "level_stop");
            return back(r2.ok ? "ok=" + encodeURIComponent(`${level}${key ? " " + key : ""} ${action === "level_stop" ? "muted (no notification)" : "active"}`) : "err=" + encodeURIComponent(r2.error));
          }
          if (action === "auto_set") {
            const r2 = setAuto(CONFIG_PATH, level, key, (f.get("auto") || "").trim());
            return back(r2.ok ? "ok=" + encodeURIComponent(`intensity for ${level}${key ? " " + key : ""} = ${r2.auto.mode} (min ${r2.auto.minSec}s / ${r2.auto.minTools} tool calls)`) : "err=" + encodeURIComponent(r2.error));
          }
          if (action === "cards_set" || action === "cards_on" || action === "cards_off" || action === "cards_unset") {
            // status-card switches mirrored from the slash door: same setter, same level rules
            const which = String(f.get("pref") || "").trim();
            if (["ack", "progress", "halted", "images"].includes(which)) {
              const patch = action === "cards_unset" ? null : action === "cards_off" ? { enabled: false } : action === "cards_on" ? { enabled: true } : {};
              if (action === "cards_set") {
                const fields =
                  which === "ack" ? { throttleSec: "sc_throttle" }
                    : which === "progress" ? { firstMin: "sc_first", everyMin: "sc_every", maxCards: "sc_max" }
                      : which === "halted" ? { afterMin: "sc_after" }
                        : { maxImages: "sc_max", maxMbPerImage: "sc_mb", maxTotalMb: "sc_mbtotal" };
                let any = false;
                for (const [field, name] of Object.entries(fields)) {
                  const v = String(f.get(name) || "").trim();
                  if (v) {
                    patch[field] = Number(v);
                    any = true;
                  }
                }
                if (!any) return back("err=" + encodeURIComponent("Enter at least one number, or pick On/Off/Default"));
              }
              const r3 = setNotifyPref(CONFIG_PATH, level, level === "global" ? null : key, which, patch);
              return back(
                r3.ok
                  ? `ok=${encodeURIComponent(`${which} of ${level}${key ? ` ${key}` : ""}: ${r3.unset ? "back to default" : which === "ack" ? `receipt ${r3.ack.enabled ? `on (throttle ${r3.ack.throttleSec}s)` : "off"}` : which === "progress" ? `ongoing ${r3.progress.enabled ? `on (first ${r3.progress.firstMin}m every ${r3.progress.everyMin}m max ${r3.progress.maxCards})` : "off"}` : which === "halted" ? `interrupted ${r3.halted.enabled ? `on (after ${r3.halted.afterMin}m)` : "off"}` : `images ${r3.images.enabled ? `on (max ${r3.images.maxImages})` : "off"}`}`)}`
                  : "err=" + encodeURIComponent(r3.error || "failed"),
              );
            }
            return back("err=" + encodeURIComponent("unknown policy"));
          }
          if (action === "reminder_set" || action === "reminder_off" || action === "reminder_unset") {
            const patch = action === "reminder_unset" ? null : {};
            if (action === "reminder_off") patch.enabled = false;
            if (action === "reminder_set") {
              const m = (f.get("rem_max") || "").trim();
              const ev = (f.get("rem_every") || "").trim();
              if (!m && !ev) return back("err=" + encodeURIComponent("Enter a number of reminders and/or an interval in minutes"));
              if (m) patch.reminders = Number(m);
              if (ev) patch.intervalMin = Number(ev);
            }
            const r2 = setReminder(CONFIG_PATH, level, level === "global" ? null : key, patch);
            return back(
              r2.ok
                ? "ok=" + encodeURIComponent(
                    r2.unset
                      ? `reminders of ${level}${key ? " " + key : ""}: back to the default`
                      : `reminders of ${level}${key ? " " + key : ""}: ${r2.reminder.enabled ? `${r2.reminder.reminders} every ${r2.reminder.intervalMin} min` : "off"}`,
                  )
                : "err=" + encodeURIComponent(r2.error),
            );
          }
          if (action === "level_unset") {
            const r2 = setReceivers(CONFIG_PATH, level, level === "global" ? null : key, null);
            return back(r2.ok ? "ok=" + encodeURIComponent(`rule removed for ${level}${key ? " " + key : ""}`) : "err=" + encodeURIComponent(r2.error));
          }
          if (action === "sender_set") {
            const from = (f.get("from") || "").trim();
            const r2 = setSender(CONFIG_PATH, level, level === "global" ? null : key, { from, account: (f.get("account") || "").trim() || null });
            return back(r2.ok ? "ok=" + encodeURIComponent(`sender for ${level}${key ? " " + key : ""} = ${r2.from} (account ${r2.account || "default"}, smtp ${r2.smtp.user}, password ${r2.smtp.has_password ? "stored" : "MISSING"})`) : "err=" + encodeURIComponent(r2.error));
          }
          if (action === "account_save") {
            const name = (f.get("name") || "").trim();
            const r2 = ensureAccount(CONFIG_PATH, name, {
              label: (f.get("label") || "").trim() || undefined,
              smtp: { host: (f.get("smtp_host") || "").trim() || undefined, port: (f.get("smtp_port") || "").trim() || undefined, secure: f.get("smtp_secure") === "on", user: (f.get("smtp_user") || "").trim() || undefined },
              imap: { host: (f.get("imap_host") || "").trim() || undefined, port: (f.get("imap_port") || "").trim() || undefined, secure: f.get("imap_secure") !== "off", user: (f.get("imap_user") || "").trim() || undefined, mailbox: (f.get("mailbox") || "").trim() || undefined },
              pass: (f.get("smtp_pass") || "").trim() || undefined,
              imapPass: (f.get("imap_pass") || "").trim() || undefined,
            });
            if (!r2.ok) return back("err=" + encodeURIComponent(r2.error));
            return back("ok=" + encodeURIComponent(`account ${r2.account.name} saved (password stored in a 0600 file, never in config.json)`));
          }
          if (action === "test_send") {
            const r2 = await runNotify({ project: f.get("project") || "pi-notify-smart", session_id: level === "session" ? key : null, status: "done", task_goal: "pi-notify settings test", result: "If you can read this mail, this level routes correctly.", output: "pi-notify settings test from the settings page.", force: true });
            return back(r2.delivered.length ? "ok=" + encodeURIComponent(`delivered via ${r2.delivered.join("+")} [${r2.route?.scope} -> ${(r2.route?.to || []).join(", ")}]`) : "err=" + encodeURIComponent(`nothing delivered (${r2.suppressed || r2.deliveries.map((d) => d.skipped || d.error).join(", ")})`));
          }
          return back("err=" + encodeURIComponent("unknown action"));
        } catch (e2) {
          return back("err=" + encodeURIComponent(String(e2.message || e2)));
        }
      }

      const cfgAll = loadConfig();
      const sum = routeSummary(cfgAll);
      const st = loadState();
      const now = Date.now();
      const known = new Set(Object.keys(cfgAll.email?.projects || {}));
      const detected = detectProjects().map((p) => {
        const r = resolveRoute(cfgAll, p.project, null);
        return { project: p.project, cwd: p.cwd, explicit: known.has(p.project), to: r.to, scope: r.scope, notify: r.notify };
      });
      const tags = (a) => (Array.isArray(a) ? a : [a]).filter(Boolean).map((x) => `<span class="tag">${esc(x)}</span>`).join(" ") || '<span class="meta">nobody</span>';
      const levelRow = (label, key2, rule, extra = "") => {
        const r = resolveRoute(cfgAll, label === "project" ? key2 : null, label === "session" ? key2 : null);
        return `<tr><td><b>${esc(label)}</b>${key2 ? `<br><span style="font-size:12px;color:#6b7280">${esc(key2)}</span>` : ""}</td>
          <td>${rule && rule.enabled === false ? "🔇 muted" : rule ? "🔔 on" : '<span class="meta">not set</span>'}</td>
          <td>${tags(r.to)}</td><td>${esc(r.from || "-")}</td><td>${esc(r.account || "default")}</td>
          <td>${r.imap.enabled ? `✅ ${esc(r.imap.user || "")}` : "—"}</td>
          <td>${rule?.auto ? `🎚 ${esc(typeof rule.auto === "string" ? rule.auto : "custom")}` : `<span class="meta">inherit</span>`}</td>
          <td>${!rule?.reminder ? `<span class="meta">inherit</span>` : rule.reminder.enabled === false || (rule.reminder.maxTotal ?? 1) <= 1 ? "🚫 none" : `🔁 ${Math.max(0, (rule.reminder.maxTotal ?? 2) - 1)} × ${rule.reminder.intervalMin ?? 30} min`}</td>
          <td>${extra}</td></tr>`;
      };
      const sessions = Object.entries(cfgAll.email?.sessions || {}).map(([id, v]) => ({ id, ...v, live: now - (st.sessions?.[id]?.ts || 0) < 120_000 }));
      const heartbeats = Object.entries(st.sessions || {})
         .map(([id, v]) => ({ id, ...v, alive: now - v.ts < 120_000 }))
        .sort((a, b) => (a.alive === b.alive ? String(a.project).localeCompare(String(b.project)) : a.alive ? -1 : 1));
      const accountOpts = (sum.accounts || []).map((a) => `<option value="${esc(a.name === "(global)" ? "" : a.name)}">${esc(a.name)}${a.smtp?.user ? ` — ${esc(a.smtp.user)}` : ""}${a.smtp?.secret?.set ? " 🔑" : " sans mot de passe"}</option>`).join("");
      const levelForm = (level, keyPlaceholder, keyValue = "") => `<form method="post" action="/settings" class="form">
          <input type="hidden" name="action" value="level_set"><input type="hidden" name="level" value="${level}">
          ${keyValue ? `<input type="hidden" name="key" value="${esc(keyValue)}">` : ""}
          ${keyPlaceholder ? `<label>${keyPlaceholder} <input name="key" required size="34"></label>` : ""}
          <label>Receivers (comma-separated) <input name="to" placeholder="a@gmail.com,b@gmail.com" size="40" required></label>
          <button class="btn" type="submit">Set ${level}</button>
          <button class="btn alt" name="action" value="level_add" type="submit">Add</button>
          <button class="btn alt" name="action" value="level_stop" type="submit">Stop ${level}</button>
          <button class="btn alt" name="action" value="level_live" type="submit">Re-activate</button>
          <button class="btn alt" name="action" value="level_unset" type="submit">Delete rule</button>
          <label>Auto intensity <select name="auto">${["light", "medium", "heavy", "off"].map((m) => `<option value="${m}">${m}</option>`).join("")}</select></label>
          <button class="btn alt" name="action" value="auto_set" type="submit">Set intensity</button>
          <label>Reminders of an unanswered card: at most <input name="rem_max" type="number" min="0" max="50" placeholder="inherit" size="4"> every <input name="rem_every" type="number" min="1" max="1440" placeholder="inherit" size="5"> min (0 = never remind)</label>
          <button class="btn alt" name="action" value="reminder_set" type="submit">Set reminders</button>
          <button class="btn alt" name="action" value="reminder_off" type="submit">No reminders</button>
          <button class="btn alt" name="action" value="reminder_unset" type="submit">Back to default</button>
          <hr style="margin:14px 0;border:none;border-top:1px solid #e3e8ef">
          <label>Status cards: <select name="pref"><option value="ack">✓ receipt (Got it)</option><option value="progress">⏳ ongoing</option><option value="halted">❗ interrupted</option><option value="images">🖼 inline images</option></select>
            <input name="sc_throttle" type="number" min="0" max="86400" placeholder="throttle s" size="6">
            <input name="sc_first" type="number" min="1" max="240" placeholder="first min" size="5">
            <input name="sc_every" type="number" min="1" max="240" placeholder="every min" size="5">
            <input name="sc_max" type="number" min="0" max="20" placeholder="max" size="4">
            <input name="sc_after" type="number" min="1" max="240" placeholder="after min" size="5">
            <input name="sc_mb" type="number" step="0.05" min="0.05" max="10" placeholder="MB/img" size="5">
            <input name="sc_mbtotal" type="number" step="0.1" min="0.1" max="25" placeholder="MB total" size="5"></label>
          <button class="btn alt" name="action" value="cards_set" type="submit">Set policy</button>
          <button class="btn alt" name="action" value="cards_on" type="submit">Turn on</button>
          <button class="btn alt" name="action" value="cards_off" type="submit">Turn off</button>
          <button class="btn alt" name="action" value="cards_unset" type="submit">Back to default</button>
        </form>`;
      const effLine = (() => {
        const f = (p, d) => (p.enabled ? `on${d ? ` (${d})` : ""}` : "off");
        const ea = resolveAck(cfgAll, null, null), ep = resolveProgress(cfgAll, null, null), eh = resolveHalted(cfgAll, null, null), ei = resolveImages(cfgAll, null, null);
        return `Effective at GLOBAL level: receipt ${f(ea, `${ea.throttleSec}s throttle`)} · ongoing ${f(ep, `first ${ep.firstMin}m every ${ep.everyMin}m max ${ep.maxCards}`)} · interrupted ${f(eh, `after ${eh.afterMin}m`)} · images ${f(ei, `max ${ei.maxImages} × ${ei.maxMbPerImage}MB`)} (a session/project rule overrides it)`;
      })();
      const body = `<h1>⚙️ pi-notify-smart routing</h1>
        <div class="meta">Three levels, most specific wins: <b>session</b> &gt; <b>project</b> &gt; <b>global</b>. No rule at any level = nobody is notified (that is the default). Every notification is replyable: the reply button works from any level.</div>
        <div class="meta">${effLine}</div>
        ${msg}${err}
        <h2>Global (whole Pi)</h2>
        <table class="tbl"><tr><th>level</th><th>state</th><th>to</th><th>sender</th><th>account</th><th>reply mailbox</th><th>auto</th><th>reminders</th><th></th></tr>
          ${levelRow("global", null, cfgAll.email?.global)}
        </table>
        ${levelForm("global", "")}
        <h2>Projects</h2>
        <table class="tbl"><tr><th>project</th><th>state</th><th>to</th><th>sender</th><th>account</th><th>reply mailbox</th><th>auto</th><th>reminders</th><th></th></tr>
          ${sum.projects.map((p) => levelRow("project", p.project, { enabled: p.enabled })).join("") || `<tr><td colspan="8" class="meta">no project rule</td></tr>`}
        </table>
        ${levelForm("project", "Project name (Pi session folder)")}
        <h2>Sessions (per-Pi-session opt-in, set with <code>/notify &lt;email&gt;</code>)</h2>
        <table class="tbl"><tr><th>level</th><th>state</th><th>to</th><th>sender</th><th>account</th><th>reply mailbox</th><th>auto</th><th>reminders</th><th></th></tr>
          ${sessions.map((s) => levelRow("session", s.id, s)).join("") || `<tr><td colspan="8" class="meta">no session rule — a session stays silent until /notify &lt;email&gt;</td></tr>`}
        </table>
        ${levelForm("session", "Session id (pick one from the live list below)")}
        <h2>Detected Pi projects (~/.pi/agent/sessions)</h2>
        <table class="tbl"><tr><th>project</th><th>folder</th><th>rule applied</th><th>effective receivers</th></tr>
          ${detected.map((p) => `<tr><td><b>${esc(p.project)}</b></td><td style="font-size:12px;color:#6b7280">${esc(p.cwd)}</td><td>${p.explicit ? '<span class="tag">own rule</span>' : `${esc(p.scope)}${p.notify ? "" : " (silent)"}`}</td><td>${tags(p.to)}</td></tr>`).join("")}
        </table>
        <h2>Live Pi sessions (extension heartbeat, 10s)</h2>
        <div class="meta">If a session is missing here, its pi-notify-smart extension is not loaded in that pi-web process (restart it).</div>
        ${heartbeats.length ? `<table class="tbl"><tr><th>session</th><th>project</th><th>folder</th><th>heard</th><th>state</th></tr>${heartbeats
          .map((r) => `<tr><td style="font-size:12px">${esc(r.id)}</td><td><b>${esc(r.project || "?")}</b></td><td style="font-size:12px;color:#6b7280">${esc(r.cwd || "?")}</td><td>${Math.round((now - r.ts) / 1000)}s</td><td>${r.alive ? "🟢 alive" : "⚪ idle"}</td></tr>`)
          .join("")}</table>` : `<div class="meta">No watched session yet.</div>`}
        <h2>Sender per level + mailbox permissions</h2>
        <div class="meta">A level may send from a different address, but only from a mailbox whose credentials are registered: the address must equal the account's SMTP user (anti-spoofing). Passwords go to a 0600 file, never into config.json, and are never displayed.</div>
        <form method="post" action="/settings" class="form">
          <input type="hidden" name="action" value="sender_set">
          <label>Level <select name="level"><option value="global">global</option><option value="project">project</option><option value="session">session</option></select></label>
          <label>Project / session id <input name="key" size="34"></label>
          <label>Sender address <input name="from" placeholder="Pi Agent <these@agency.com>" size="40" required></label>
          <label>Account holding the rights <select name="account">${accountOpts}</select></label>
          <button class="btn" type="submit">Set sender for this level</button>
        </form>
        <h2>Accounts (SMTP/IMAP credentials of a sender mailbox)</h2>
        <table class="tbl"><tr><th>account</th><th>SMTP</th><th>password</th><th>IMAP (reply reading)</th></tr>
          ${(sum.accounts || []).map((a) => `<tr><td><b>${esc(a.name)}</b></td><td>${esc(a.smtp?.user || "-")} @ ${esc(a.smtp?.host || "-")}:${esc(a.smtp?.port ?? "")}</td><td>${a.smtp?.secret?.set ? `🔑 ${esc(a.smtp.secret.kind)}${a.smtp.secret.present_in_env === false ? " (env MISSING)" : ""}` : "— absent"}</td><td>${a.imap?.host ? `${esc(a.imap.user)} @ ${esc(a.imap.host)}:${esc(a.imap.port)}/${esc(a.imap.mailbox)}` : "—"}</td></tr>`).join("")}
        </table>
        <form method="post" action="/settings" class="form">
          <input type="hidden" name="action" value="account_save">
          <label>Account name (short id, not an email) <input name="name" placeholder="gmail-these" required></label>
          <label>SMTP host <input name="smtp_host" placeholder="smtp.gmail.com" required> port <input name="smtp_port" value="587" size="6"> <label style="display:inline"><input type="checkbox" name="smtp_secure"> implicit TLS (465)</label></label>
          <label>SMTP user = the sending address <input name="smtp_user" placeholder="these@agency.com" required></label>
          <label>SMTP password / app password <input name="smtp_pass" type="password" placeholder="leave empty to keep the stored one" autocomplete="new-password"></label>
          <label>IMAP host <input name="imap_host" placeholder="imap.gmail.com"> port <input name="imap_port" value="993" size="6"> mailbox <input name="imap_mailbox" value="INBOX" size="10"></label>
          <label>IMAP user <input name="imap_user" placeholder="these@agency.com"> password <input name="imap_pass" type="password" autocomplete="new-password"></label>
          <button class="btn" type="submit">Save account</button>
        </form>
        <h2>Test this routing</h2>
        <form method="post" action="/settings" class="form">
          <input type="hidden" name="action" value="test_send">
          <label>Level <select name="level"><option value="global">global</option><option value="project">project</option><option value="session">session</option></select></label>
          <label>Project / session id <input name="key" size="34"></label>
          <label>Project label for the card <input name="project" value="pi-notify-smart" size="20"></label>
          <button class="btn" type="submit">Send a test notification now</button>
        </form>
        <h2>Configure from the pi-web UI (MCP env)</h2>
        <div class="meta">pi-web Settings → MCP → <b>GLOBAL</b> (or <b>PROJECT</b> for that project only) → <code>pi-notify-smart</code> → Environment:<br>
          <code>PI_NOTIFY_DEFAULT_TO=a@x.com,b@x.com</code> · <code>PI_NOTIFY_PROJECT=&lt;name&gt;</code> · <code>PI_NOTIFY_LEVEL=session|project|global</code> · <code>PI_NOTIFY_ACCOUNT=&lt;name&gt;</code> · <code>PI_NOTIFY_SMTP_HOST/PORT/USER/PASS</code> · <code>PI_NOTIFY_IMAP_HOST/USER/PASS</code><br>
          A pi-notify-smart MCP child is started per session with that session's folder as cwd, so pi-notify infers the project automatically. Restart the session after changing env.</div>
        <div class="meta">config: ${esc(CONFIG_PATH)} · watched mailboxes: ${esc((sum.mailboxes_watched || []).join(" | ") || "none")}</div>
        <div class="foot">pi-notify-smart · <a href="/" style="color:#2563eb">pending questions</a></div>`;
      return send(200, page("pi-notify-smart settings", body, lang));
    }

    // ---- timeline (same service, same port) ----
    if (u.pathname === "/timeline" || u.pathname === "/timeline/") {
      syncCards(cfg);
      let ov = overview();
      if (!ov.projects.length && u.searchParams.get("index") === "1") {
        await indexAll({ cfg, summarize: cfg.timeline?.summarize !== false, limit: Number(u.searchParams.get("limit") || 25) });
        syncCards(cfg);
        ov = overview();
      }
      ov.live = liveSessions();
      for (const p of ov.projects) for (const ss of p.sessions) ss.preview = (sessionTimeline(ss.id, cfg).turns || []).slice(0, 120).map((t) => ({ d: t.durationSec, err: !!t.errors }));
      return send(200, timelinePage(ov, cfg));
    }
    const tlMatch = /^\/timeline\/([A-Za-z0-9-]+)$/.exec(u.pathname);
    if (tlMatch) {
      syncCards(cfg);
      return send(200, sessionPageView(sessionTimeline(tlMatch[1], cfg), cfg));
    }
    if (u.pathname === "/api/timeline/overview") {
      syncCards(cfg);
      const ov = overview();
      ov.live = liveSessions();
      return send(200, JSON.stringify(ov), "application/json");
    }
    const apiTl = /^\/api\/timeline\/([A-Za-z0-9-]+)$/.exec(u.pathname);
    if (apiTl) return send(200, JSON.stringify(sessionTimeline(apiTl[1], cfg)), "application/json");

    // token-checked image serving for verification images: names are generated (img-N.ext),
    // so a traversal or a foreign path can never match this route
    const imgMatch = /^\/i\/([A-Za-z0-9_-]+)\/(img-\d+\.(?:png|jpe?g|webp))$/i.exec(u.pathname);
    if (imgMatch) {
      const q = getQuestion(imgMatch[1]);
      if (!q || u.searchParams.get("t") !== q.token) return send(404, page("not found", "<h1>404</h1>", lang));
      const fp = path.join(CARDS_DIR, q.id, imgMatch[2].toLowerCase());
      if (!fs.existsSync(fp)) return send(404, page("not found", "<h1>404</h1>", lang));
      const type = /\.png$/i.test(fp) ? "image/png" : /\.webp$/i.test(fp) ? "image/webp" : "image/jpeg";
      res.writeHead(200, { "content-type": type, "cache-control": "private, max-age=300", "content-length": fs.statSync(fp).size });
      return fs.createReadStream(fp).pipe(res);
    }

    const m = /^\/(q|a|t|x)\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
    if (!m) return send(404, page("404", `<h1>404</h1>`, lang));
    const q = getQuestion(m[2]);
    if (!q) return send(404, page("not found", `<h1>Question not found</h1><div class="meta">Link expired (7 days) or wrong id.</div>`, lang));

    // link routes carry the token in the query string; the POST form carries it in the body
    if (m[1] !== "a" && u.searchParams.get("t") !== q.token) {
      return send(403, page("access", `<h1>Link not authorized</h1><div class="meta">Missing token.</div>`, lang));
    }
    if (m[1] === "q" || m[1] === "t") return send(200, questionPage(q, lang, cfg.web.baseUrl));

    if (m[1] === "x") {
      const closed = closeQuestion(q.id, "closed by the human (Close button)");
      return send(200, page("closed", `<h1>🔒 ${closed ? "Card closed" : "Already closed"}</h1>
        <div class="meta">${esc(q.project)} · #pn:${esc(q.id)}</div>
        <div class="q">${esc(q.question)}</div>
        <div class="foot">No more reminder emails for this card. ${closed ? "" : `closed ${new Date(q.closedAt).toLocaleString("en-GB")}${q.closedReason ? " · " + esc(q.closedReason) : ""}`}</div>`, lang));
    }

    // /a/<id> : reply
    const collect = async () => {
      const t = u.searchParams.get("t");
      let k = u.searchParams.get("k");
      if (req.method === "POST") {
        const raw = await new Promise((r) => {
          let d = "";
          req.on("data", (c) => {
            if (d.length < 20000) d += c;
          });
          req.on("end", () => r(d));
        });
        const f = new URLSearchParams(raw);
        return { t: f.get("t") || t, answer: (f.get("msg") || "").trim() || f.get("k") || "" };
      }
      return { t, answer: k || "" };
    };
    const { t, answer } = await collect();
    if (!answer) return send(400, page("vide", `<h1>Empty reply</h1><a class="btn" href="/q/${q.id}?t=${q.token}">Back</a>`, lang));
    const r = recordReply(q.id, t, answer, "web");
    if (!r.ok) return send(403, page("refus", `<h1>${esc(r.error)}</h1>`, lang));
    // fire-and-forget receipt so the browser gets the confirmation page immediately
    sendReplyAck(q.id, r.reply, { cfg }).catch(() => {});
    return send(200, thanksPage(q, answer, lang));
    } catch (e) {
      json(500, { error: String(e.message).slice(0, 200) });
    }
  });

  return new Promise((resolve) => {
    if (!keepAlive) server.unref();
    server.listen(cfg.web.port, "0.0.0.0", () => resolve({ server, port: cfg.web.port }));
    server.on("error", (e) => resolve({ server: null, error: e.code === "EADDRINUSE" ? "already listening" : e.message }));
  });
}

export async function probeExisting(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}
