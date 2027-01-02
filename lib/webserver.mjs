import { routeSummary, setProjectRoute, detectProjects, resolveRoute, toList, setReceivers, muteLevel, setSender, ensureAccount, setAuto, AUTO_MODE_NAMES, setReminder, resolveReminder, setNotifyPref, resolveAck, resolveProgress, resolveHalted, resolveImages } from "./routes.mjs";
import { CONFIG_PATH, loadConfig, loadState, CARDS_DIR } from "./config.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { getQuestion, recordReply, pendingQuestions, unreplied, tunnelInfo, repliesFor, openThreads, threadOpen, closeQuestion, threadLink, closeLink } from "./inbox.mjs";
import { sendReplyAck } from "./notify.mjs";
import { scheduleWake } from "./wake.mjs";
import { runNotify } from "./core.mjs";
import { overview, sessionTimeline, liveSessions, cardTurnIndex, indexAll, syncCards } from "./timeline.mjs";
import { LABELS, KIND_ICON, TONE_PALETTE, toneOf } from "./card.mjs";
import { renderMarkdown } from "./markdown.mjs";
import { getSecretRequest, receiveEnvelope } from "./vault.mjs";
import { secretInputPage, secretClientSource } from "./secret-page.mjs";
import { parseMultipart, stageAttachments } from "./attach.mjs";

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
 textarea{width:100%;box-sizing:border-box;background:#fff;color:#111827;border:1px solid #cbd5e1;border-radius:12px;padding:13px;font-size:16px;min-height:90px;font-family:inherit}
 label.file{display:block;font-size:12.5px;color:#475569;margin:10px 0 4px}
 label.file input{width:100%;font-size:13px;color:#475569}
 .apx{background:#f1f5f9;border:1px solid #e2e8f0;border-radius:8px;padding:2px 8px;font-size:12px;color:#334155;display:inline-block;margin:2px 4px 2px 0}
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
 .pcard{background:#fff;border:1px solid #e2e8f0;border-radius:20px;overflow:hidden;box-shadow:0 12px 32px rgba(15,23,42,.08)}
 .phead{padding:20px 22px;color:#fff;display:flex;align-items:center;gap:14px}
 .phead h1{font-size:20px;margin:0;line-height:1.25;letter-spacing:-.01em}
 .phead .sub{font-size:12.5px;opacity:.9;margin-top:4px}
 .pbar{padding:12px 22px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px}
 .pbar code{background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:2px 7px;font-size:12px;color:#334155}
 .pbody{padding:18px 22px 22px}
 .psec{font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#8a94a6;margin:0 0 8px;font-weight:700}
 .pfoot{padding:13px 22px;background:#f8fafc;border-top:1px solid #eef1f5;font-size:12px;color:#64748b}
 .cute-box{display:flex;align-items:center;gap:14px;background:#f4f8ff;border:1px solid #d5e2f7;border-radius:16px;padding:14px 16px;margin:0 0 16px}
 .cute-box .ct{font-size:15.5px;font-weight:700;color:#2c4368}
 .cute-box .cs{font-size:13px;color:#52627a;margin-top:3px;line-height:1.45}
 .mascot-wrap{flex:0 0 auto;width:72px;height:72px}
 .mascot-bob{animation:mbob 2.2s ease-in-out infinite;transform-origin:center}
 .mascot-eye{animation:mblink 3.6s ease-in-out infinite;transform-origin:center}
 .mascot-paw-l{animation:mpaw .6s ease-in-out infinite alternate}
 .mascot-paw-r{animation:mpaw .6s ease-in-out .3s infinite alternate}
 .mascot-star{animation:mstar 1.8s ease-in-out infinite;transform-origin:center}
 .wdots span{display:inline-block;width:6px;height:6px;border-radius:50%;background:#3f5c8c;margin:0 2px;animation:mdot 1.2s ease-in-out infinite}
 .wdots span:nth-child(2){animation-delay:.2s}.wdots span:nth-child(3){animation-delay:.4s}
 @keyframes mbob{0%,100%{transform:translateY(0)}50%{transform:translateY(-3.5px)}}
 @keyframes mblink{0%,44%,48%,100%{transform:scaleY(1)}46%{transform:scaleY(.12)}}
 @keyframes mpaw{0%{transform:translateY(0)}100%{transform:translateY(-2.5px)}}
 @keyframes mstar{0%,100%{opacity:.55;transform:scale(.88)}50%{opacity:1;transform:scale(1.15)}}
 @keyframes mdot{0%,80%,100%{transform:translateY(0);opacity:.45}40%{transform:translateY(-4px);opacity:1}}
</style></head><body><div class="c">${body}</div></body></html>`;
}

function mascotSvg(mode = "working") {
  const working = mode === "working";
  return `<svg class="mascot-wrap" viewBox="0 0 96 96" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <rect x="4" y="4" width="88" height="88" rx="22" fill="${working ? "#eef4ff" : "#fff7ed"}" stroke="${working ? "#d1def5" : "#fed7aa"}" stroke-width="2"/>
    <ellipse cx="48" cy="81" rx="22" ry="4" fill="${working ? "#d6e1f5" : "#fde6d2"}"/>
    <g class="mascot-star"><path d="M18 20l1.6 3.4 3.4 1.6-3.4 1.6-1.6 3.4-1.6-3.4-3.4-1.6 3.4-1.6z" fill="#fbbf24"/></g>
    <g class="mascot-star" style="animation-delay:.6s"><path d="M78 17l1.3 2.7 2.7 1.3-2.7 1.3-1.3 2.7-1.3-2.7-2.7-1.3 2.7-1.3z" fill="#60a5fa"/></g>
    <g class="mascot-star" style="animation-delay:1.1s"><circle cx="80" cy="44" r="2.5" fill="#f472b6"/></g>
    <g class="mascot-bob">
      <line x1="48" y1="24" x2="48" y2="15" stroke="#3f5c8c" stroke-width="3" stroke-linecap="round"/>
      <circle cx="48" cy="13" r="4.5" fill="#fbbf24" stroke="#d97706" stroke-width="1.2"/>
      <rect x="19" y="38" width="9" height="14" rx="4.5" fill="#5b7ec2"/>
      <rect x="68" y="38" width="9" height="14" rx="4.5" fill="#5b7ec2"/>
      <rect x="24" y="23" width="48" height="42" rx="18" fill="#4b70b3"/>
      <rect x="29" y="28" width="38" height="30" rx="13" fill="#f8fbff"/>
      <g class="mascot-eye"><circle cx="40" cy="41" r="3.6" fill="#1e293b"/><circle cx="38.8" cy="39.6" r="1.2" fill="#fff"/></g>
      <g class="mascot-eye"><circle cx="56" cy="41" r="3.6" fill="#1e293b"/><circle cx="54.8" cy="39.6" r="1.2" fill="#fff"/></g>
      <ellipse cx="34.5" cy="46.5" rx="3.4" ry="2" fill="#fcb9d3"/>
      <ellipse cx="61.5" cy="46.5" rx="3.4" ry="2" fill="#fcb9d3"/>
      <path d="M43.5 46.5 Q48 51.5 52.5 46.5" fill="none" stroke="#1e293b" stroke-width="2.2" stroke-linecap="round"/>
    </g>
    ${working
      ? `<rect x="29" y="70" width="38" height="5" rx="2.5" fill="#94a3b8"/>
         <rect x="33" y="57" width="30" height="14" rx="3.5" fill="#334155"/>
         <circle cx="48" cy="64" r="3.2" fill="#34d399"/>
         <ellipse class="mascot-paw-l" cx="33" cy="68" rx="4.5" ry="3.8" fill="#5b7ec2" stroke="#3f5c8c" stroke-width="1"/>
         <ellipse class="mascot-paw-r" cx="63" cy="68" rx="4.5" ry="3.8" fill="#5b7ec2" stroke="#3f5c8c" stroke-width="1"/>`
      : `<ellipse class="mascot-paw-l" cx="27" cy="61" rx="5" ry="4" fill="#5b7ec2" stroke="#3f5c8c" stroke-width="1"/>
         <ellipse class="mascot-paw-r" cx="69" cy="54" rx="5" ry="4" fill="#5b7ec2" stroke="#3f5c8c" stroke-width="1"/>`
    }
  </svg>`;
}

/** A human's reply is Markdown too: their bold, lists and line breaks must survive. */
const md = (t) => renderMarkdown(String(t ?? ""));

function questionPage(q, lang, base) {
  const L = LABELS.en;
  const replies = repliesFor(q.id);
  const done = q.answered
    ? `<div class="ok">✅ Answered <b>#1</b>: ${md(q.answered)}<br><span class="meta">${new Date(q.answeredAt).toLocaleString("en-GB")}</span></div>`
    : "";
  const apx = (list) => (Array.isArray(list) && list.length ? `<div>${list.map((a) => `<span class="apx">📎 ${esc(a.orig || a.name)} · ${Math.round((a.bytes || 0) / 1024)} KB</span>`).join("")}</div>` : "");
  const thread = replies.length > 1
    ? `<div class="psec" style="margin-top:14px">Thread · ${replies.length} replies</div>` +
      replies.map((r) => `<div class="q" style="font-size:14.5px;padding:12px 14px;margin-bottom:10px"><b>#${r.seq}</b> ${r.duplicate ? "↻ duplicate (ignored)" : r.mode === "append" ? "➕ append" : "✅ reply"} <span class="meta">${esc(r.source)} · ${new Date(r.at).toLocaleString("en-GB")}</span><div style="margin-top:6px">${md(r.answer)}</div>${apx(r.attachments)}</div>`).join("")
    : "";
  const closed = q.closedAt
    ? `<div class="ok">🔒 ${q.answered
        ? "Thread closed — no more appends"
        : "Card closed (already answered in Pi or closed) — no reply needed"}<br><span class="meta">${new Date(q.closedAt).toLocaleString("en-GB")}${q.closedReason ? " · " + esc(q.closedReason) : ""}</span></div>`
    : "";
  const expired = !q.closedAt && Date.now() > q.expires
    ? `<div class="ok" style="background:#f8fafc;border-color:#cbd5e1;color:#475569">⏰ This card expired after 2 days without a reply and stopped listening.</div>`
    : "";
  const reminded = (q.emailsSent || 0) > 1 ? ` · 🔁 Reminder ×${q.emailsSent}` : "";
  let canned = "";
  try { canned = loadConfig().email.autoReplyText || ""; } catch { /* defaults below */ }
  const auto = q.autoReply || canned || "Yes — continue as planned.";
  const out = q.note
    ? `<div class="psec">Model last output</div><div class="out">${renderMarkdown(String(q.note).slice(0, 6000))}</div>`
    : "";
  const closedOrExpired = q.closedAt || Date.now() > q.expires;
  const nextSeq = replies.length + 1;
  const qKind = q.kind === "failure" ? "failure" : q.kind === "done" ? "done" : "decision";
  const palette = TONE_PALETTE[toneOf(qKind)] || TONE_PALETTE.action;
  const qTitle = qKind === "failure" ? L.failure : qKind === "done" ? L.done : L.decision;
  const form = closedOrExpired
    ? ""
    : `<div style="background:${palette.soft};border:1px solid ${palette.line};border-radius:14px;padding:15px 16px;margin-top:12px">
       <div class="psec">${nextSeq === 1 ? "Quick reply" : `Append requirement #${nextSeq}`}</div>
       <a class="btn" style="background:${palette.accent};margin:4px 0 12px" href="/a/${q.id}?t=${q.token}&k=${encodeURIComponent(auto)}">✨ ${nextSeq === 1 ? "One-click reply:" : `Append #${nextSeq}:`} ${esc(auto)}</a>
       <form method="post" action="/a/${q.id}" enctype="multipart/form-data">
         <input type="hidden" name="t" value="${q.token}">
         <textarea name="msg" placeholder="${nextSeq === 1 ? "Or type your own reply here — Pi will get right on it!" : "Add another requirement to this card (append)…"}"></textarea>
         <label class="file"><span>📎 Appendix (optional)</span><input type="file" name="appendix" multiple></label>
         <button class="btn alt" type="submit">${nextSeq === 1 ? "Send this reply to Pi" : `Append requirement #${nextSeq} to Pi`}</button>
       </form>
       ${q.answered ? `<form method="post" action="/x/${q.id}"><input type="hidden" name="t" value="${q.token}"><button class="btn alt" type="submit">Close this card (stop reminders)</button></form>` : ""}
     </div>`;
  return page(
    `${q.project} · Reply Card`,
    `<div class="pcard" data-card="reply-card" data-kind="${qKind}">
       <div class="phead" style="background:${palette.band}">
         ${mascotSvg("wave")}
         <div>
           <h1>${KIND_ICON[qKind]} ${esc(qTitle)}</h1>
           <div class="sub">${new Date(q.created).toLocaleString("en-GB")}${reminded}</div>
         </div>
       </div>
       <div class="pbar" style="background:${palette.soft};border-bottom-color:${palette.line}">
         <span>Project: <b style="color:#111827">${esc(q.project)}</b></span>
         <code>#pn:${esc(q.id)}</code>
       </div>
       <div class="pbody">
         ${out}
         ${
           q.images?.length
             ? `<div class="psec">Images you need to check</div><div class="out">${q.images
                 .map(
                   (im) =>
                     `<div style="margin:8px 0"><img src="/i/${q.id}/${esc(im.name)}?t=${q.token}" style="max-width:100%;border:1px solid #e3e8ef;border-radius:10px"/><div class="meta">${esc(im.orig || im.name)} · ${Math.round((im.bytes || 0) / 1024)} KB</div></div>`,
                 )
                 .join("")}</div>`
             : ""
         }
         <div class="psec">${qKind === "done" ? "Follow-up" : "Question for you"}</div>
         <div class="q" style="border-left:3px solid ${palette.accent};background:#fbfdff">${esc(q.question)}</div>
         ${done}${thread}${closed}${expired}
         ${form}
       </div>
       <div class="pfoot">pi-notify-smart · ${esc(base)}${!closedOrExpired ? ` · listens until ${new Date(q.expires).toLocaleString("en-GB")}` : ""}</div>
     </div>`,
    "en",
  );
}

function thanksPage(q, answer, lang, attachments = []) {
  const palette = TONE_PALETTE.reminder;
  const isAppend = q.replyCount > 1;
  const apx = Array.isArray(attachments) && attachments.length
    ? `<div class="psec">Appendices received (Pi will read them)</div><div>${attachments.map((a) => `<span class="apx">📎 ${esc(a.orig || a.name)} · ${Math.round((a.bytes || 0) / 1024)} KB</span>`).join("")}</div>`
    : "";
  return page(
    "Got it — working on it!",
    `<div class="pcard" data-card="ack-card">
       <div class="phead" style="background:${palette.band}">
         ${mascotSvg("working")}
         <div>
           <h1>✓ ${isAppend ? `Append #${q.replyCount} received!` : "Got it — working on it!"}</h1>
           <div class="sub">Project: ${esc(q.project)} · #pn:${esc(q.id)}</div>
         </div>
       </div>
       <div class="pbody">
         <div class="cute-box">
           <div>
             <div class="ct">Pi is on it right now! <span class="wdots" aria-hidden="true"><span></span><span></span><span></span></span></div>
             <div class="cs">Your reply is safely delivered. No need to worry — we'll also email you a receipt and keep you posted while Pi works.</div>
           </div>
         </div>
         <div class="psec">Your reply</div>
         <div class="q" style="border-left:3px solid ${palette.accent};background:#f8fafc;font-size:15.5px">${md(answer)}</div>
         ${apx}
         <div class="psec">Original card</div>
         <div class="q" style="font-size:14.5px;color:#475569">${md(q.question)}</div>
         ${q.closedAt || Date.now() > q.expires ? "" : `<a class="btn" style="background:${palette.accent}" href="/q/${q.id}?t=${q.token}">➕ Add another requirement to this card</a>`}
       </div>
       <div class="pfoot">pi-notify-smart · delivered straight to your Pi session${isAppend ? ` (thread: ${q.replyCount} replies)` : ""}.</div>
     </div>`,
    "en",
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

    // ---- 🔐 secure input page: the only door for a credential ----------------------------
    // The page encrypts in the browser (secret-client.js); this server only ever receives,
    // stores and forwards ciphertext. No plaintext is logged, stored, or echoed anywhere.
    if (u.pathname === "/secret-client.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      return res.end(secretClientSource());
    }
    const secretMatch = /^\/s\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
    if (secretMatch) {
      const reqSec = getSecretRequest(secretMatch[1]);
      const L = LABELS[lang] || LABELS.en;
      if (!reqSec) return send(404, page("not found", `<h1>404</h1><div class="meta">${esc(L.subjSecret)}: ${esc(L.secretExpired)}</div>`, lang));
      // the token in the link is what proves the reader is the one we notified
      if (u.searchParams.get("t") !== reqSec.token) return send(403, page("access", `<h1>Link not authorized</h1><div class="meta">Missing token.</div>`, lang));

      if (req.method === "POST") {
        const raw = await new Promise((r) => {
          const chunks = [];
          let size = 0;
          req.on("data", (c) => {
            size += c.length;
            if (size > 65536) {
              req.destroy();
              return r(null);
            }
            chunks.push(c);
          });
          req.on("end", () => r(Buffer.concat(chunks)));
          req.on("error", () => r(null));
        });
        if (raw === null) return json(413, { ok: false, error: "too large" });
        let envelope = null;
        try {
          envelope = JSON.parse(raw.toString("utf8"));
        } catch {
          return json(400, { ok: false, error: "an encrypted envelope is required (this page encrypts in your browser)" });
        }
        // the id in the URL wins: a captured envelope cannot be retargeted onto another request
        const opened = receiveEnvelope({ ...envelope, id: reqSec.id });
        if (!opened.ok) return json(400, { ok: false, error: opened.error });
        // the session that asked may have gone to sleep while we waited: wake it so it resumes
        const owner = pendingQuestions().find((q) => q.secretId === reqSec.id);
        if (owner?.sessionId && !owner.closedAt) scheduleWake(owner.sessionId, { cfg });
        return json(200, { ok: true, bytes: opened.bytes, print: opened.print });
      }

      const status = reqSec.expires <= Date.now() && reqSec.status === "open" ? "expired" : reqSec.status;
      return send(200, secretInputPage({ req: reqSec, cfg, L, status, delivered: { bytes: reqSec.bytes } }));
    }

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
        // read as BYTES: a reply may carry appendices (multipart/form-data), capped at 24 MB
        const raw = await new Promise((r) => {
          const chunks = [];
          let size = 0;
          let overflow = false;
          req.on("data", (c) => {
            size += c.length;
            if (size > 24 * 1024 * 1024) {
              overflow = true;
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          req.on("end", () => r(overflow ? null : Buffer.concat(chunks)));
          req.on("error", () => r(null));
        });
        if (raw === null) return { t, answer: "", error: "reply too large (24 MB max)" };
        const ctype = String(req.headers["content-type"] || "");
        if (/multipart\/form-data/i.test(ctype)) {
          const { fields, files } = parseMultipart(raw, ctype);
          return { t: fields.t || t, answer: (fields.msg || "").trim() || fields.k || "", files };
        }
        const f = new URLSearchParams(raw.toString("utf8"));
        return { t: f.get("t") || t, answer: (f.get("msg") || "").trim() || f.get("k") || "" };
      }
      return { t, answer: k || "" };
    };
    const { t, answer, files: appendixFiles, error: collectError } = await collect();
    if (collectError) return send(400, page("too large", `<h1>${esc(collectError)}</h1>`, lang));
    if (!answer) return send(400, page("vide", `<h1>Empty reply</h1><a class="btn" href="/q/${q.id}?t=${q.token}">Back</a>`, lang));
    // appendices are copied into the store so the agent can read them by path
    const staged = stageAttachments(appendixFiles, { qid: q.id, cfg });
    const r = recordReply(q.id, t, answer, "web", staged.staged);
    if (!r.ok) return send(403, page("refus", `<h1>${esc(r.error)}</h1>`, lang));
    // fire-and-forget receipt so the browser gets the confirmation page immediately
    sendReplyAck(q.id, r.reply, { cfg }).catch(() => {});
    // if the target Pi session went to sleep (pi-web 10m idle timeout), wake it on demand
    if (q.sessionId && !r.reply?.duplicate) scheduleWake(q.sessionId, { cfg });
    return send(200, thanksPage(q, answer, lang, r.reply?.attachments || []));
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
