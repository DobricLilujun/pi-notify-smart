import { routeSummary, setProjectRoute, detectProjects, resolveRoute, toList, setReceivers, muteLevel, setSender, ensureAccount, setAuto, AUTO_MODE_NAMES } from "./routes.mjs";
import { CONFIG_PATH, loadConfig, loadState } from "./config.mjs";
import fs from "node:fs";
import http from "node:http";
import { getQuestion, recordReply, pendingQuestions, unreplied, tunnelInfo } from "./inbox.mjs";
import { runNotify } from "./core.mjs";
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
</style></head><body><div class="c">${body}</div></body></html>`;
}

function questionPage(q, lang, base) {
  const L = LABELS[lang] || LABELS.zh;
  const done = q.answered
    ? `<div class="ok">✅ ${lang === "zh" ? "已回复" : "Replied"} : <b>${esc(q.answered)}</b><br><span class="meta">${new Date(q.answeredAt).toLocaleString("en-GB")}</span></div>`
    : "";
  const closed = !q.answered && q.closedAt
    ? `<div class="ok">\ud83d\udd12 ${lang === "zh" ? "卡片已关闭（你已在会话中直接回复，或被手动关闭），无需再回复" : "Card closed (superseded by a direct reply in the session) - no need to answer"}<br><span class="meta">${new Date(q.closedAt).toLocaleString("en-GB")}${q.closedReason ? " · " + esc(q.closedReason) : ""}</span></div>`
    : "";
  const reminded = (q.emailsSent || 0) > 1 ? ` \u00b7 \ud83d\udd01 ${(L.subjReminder || "Reminder")} \u00d7${q.emailsSent}` : "";
  const auto = q.autoReply || (lang === "zh" ? "确认，按你最后一轮的方案继续。" : "Confirm: continue as planned.");
  const out = q.note ? `<div class="out">${esc(q.note).slice(0, 6000).replace(/\n/g, "<br>")}</div>` : "";
  const form = q.answered || q.closedAt
    ? ""
    : `<a class="btn" href="/a/${q.id}?t=${q.token}&k=${encodeURIComponent(auto)}">${lang === "zh" ? "一键回复（快捷键）：" : "Repondre d'un clic : "}${esc(auto)}</a>
     <form method="post" action="/a/${q.id}">
       <input type="hidden" name="t" value="${q.token}">
       <textarea name="msg" placeholder="${lang === "zh" ? "…或在这里写你的想法，提交后自动回复给 Pi" : "…or type your reply here"}"></textarea>
       <button class="btn alt" type="submit">${lang === "zh" ? "发送这条回复给 Pi" : "Send this reply to Pi"}</button>
     </form>`;
  return page(
    `${L.project}: ${q.project}`,
    `<h1>${KIND_ICON.decision} ${esc(L.decision)}</h1>
     <div class="meta">${L.project}: <b>${esc(q.project)}</b> · ${new Date(q.created).toLocaleString("en-GB")}${reminded}</div>
     ${out}
     <div class="q">${esc(q.question)}</div>
     ${done}${closed}
     ${form}
     <div class="foot">pi-notify · ${esc(base)}</div>`,
    lang,
  );
}

function thanksPage(q, answer, lang) {
  const L = LABELS[lang] || LABELS.zh;
  return page(
    "OK",
    `<h1>✅ ${lang === "zh" ? "回复已收到" : "Reply received"}</h1>
     <div class="q">${esc(q.question)}<br><br><b>${lang === "zh" ? "你的回复" : "Your reply"}:</b> ${esc(answer)}</div>
     <div class="foot">${lang === "zh" ? "Pi 会在下一次调用 pi_pending / pi_get_reply 时读到这条回复。" : "Pi will read this reply on its next pi_pending / pi_get_reply call."}</div>`,
    lang,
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
        ? `<h1>pi-notify</h1><div class="meta">${pend.length} pending question(s)</div>` +
          pend.map((q) => `<a class="btn" href="/q/${q.id}?t=${q.token}">${esc(q.project)} — ${esc(q.question.slice(0, 70))}</a>`).join("")
        : `<h1>pi-notify</h1><div class="meta">No pending questions</div>`;

      return send(200, page("pi-notify", body, lang));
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
            const r2 = await runNotify({ project: f.get("project") || "pi-notify", session_id: level === "session" ? key : null, status: "done", task_goal: "pi-notify settings test", result: "If you can read this mail, this level routes correctly.", output: "pi-notify settings test from the settings page.", force: true });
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
        </form>`;
      const body = `<h1>⚙️ pi-notify routing</h1>
        <div class="meta">Three levels, most specific wins: <b>session</b> &gt; <b>project</b> &gt; <b>global</b>. No rule at any level = nobody is notified (that is the default). Every notification is replyable: the reply button works from any level.</div>
        ${msg}${err}
        <h2>Global (whole Pi)</h2>
        <table class="tbl"><tr><th>level</th><th>state</th><th>to</th><th>sender</th><th>account</th><th>reply mailbox</th><th>auto</th><th></th></tr>
          ${levelRow("global", null, cfgAll.email?.global)}
        </table>
        ${levelForm("global", "")}
        <h2>Projects</h2>
        <table class="tbl"><tr><th>project</th><th>state</th><th>to</th><th>sender</th><th>account</th><th>reply mailbox</th><th>auto</th><th></th></tr>
          ${sum.projects.map((p) => levelRow("project", p.project, { enabled: p.enabled })).join("") || `<tr><td colspan="7" class="meta">no project rule</td></tr>`}
        </table>
        ${levelForm("project", "Project name (Pi session folder)")}
        <h2>Sessions (per-Pi-session opt-in, set with <code>/notify &lt;email&gt;</code>)</h2>
        <table class="tbl"><tr><th>level</th><th>state</th><th>to</th><th>sender</th><th>account</th><th>reply mailbox</th><th>auto</th><th></th></tr>
          ${sessions.map((s) => levelRow("session", s.id, s)).join("") || `<tr><td colspan="7" class="meta">no session rule — a session stays silent until /notify &lt;email&gt;</td></tr>`}
        </table>
        ${levelForm("session", "Session id (pick one from the live list below)")}
        <h2>Detected Pi projects (~/.pi/agent/sessions)</h2>
        <table class="tbl"><tr><th>project</th><th>folder</th><th>rule applied</th><th>effective receivers</th></tr>
          ${detected.map((p) => `<tr><td><b>${esc(p.project)}</b></td><td style="font-size:12px;color:#6b7280">${esc(p.cwd)}</td><td>${p.explicit ? '<span class="tag">own rule</span>' : `${esc(p.scope)}${p.notify ? "" : " (silent)"}`}</td><td>${tags(p.to)}</td></tr>`).join("")}
        </table>
        <h2>Live Pi sessions (extension heartbeat, 10s)</h2>
        <div class="meta">If a session is missing here, its pi-notify extension is not loaded in that pi-web process (restart it).</div>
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
          <label>Project label for the card <input name="project" value="pi-notify" size="20"></label>
          <button class="btn" type="submit">Send a test notification now</button>
        </form>
        <h2>Configure from the pi-web UI (MCP env)</h2>
        <div class="meta">pi-web Settings → MCP → <b>GLOBAL</b> (or <b>PROJECT</b> for that project only) → <code>pi-notify</code> → Environment:<br>
          <code>PI_NOTIFY_DEFAULT_TO=a@x.com,b@x.com</code> · <code>PI_NOTIFY_PROJECT=&lt;name&gt;</code> · <code>PI_NOTIFY_LEVEL=session|project|global</code> · <code>PI_NOTIFY_ACCOUNT=&lt;name&gt;</code> · <code>PI_NOTIFY_SMTP_HOST/PORT/USER/PASS</code> · <code>PI_NOTIFY_IMAP_HOST/USER/PASS</code><br>
          A pi-notify MCP child is started per session with that session's folder as cwd, so pi-notify infers the project automatically. Restart the session after changing env.</div>
        <div class="meta">config: ${esc(CONFIG_PATH)} · watched mailboxes: ${esc((sum.mailboxes_watched || []).join(" | ") || "aucune")}</div>
        <div class="foot">pi-notify · <a href="/" style="color:#2563eb">pending questions</a></div>`;
      return send(200, page("pi-notify settings", body, lang));
    }

    const m = /^\/(q|a)\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
    if (!m) return send(404, page("404", `<h1>404</h1>`, lang));
    const q = getQuestion(m[2]);
    if (!q) return send(404, page("not found", `<h1>Question not found</h1><div class="meta">Link expired (7 days) or wrong id.</div>`, lang));

    if (m[1] === "q") {
      if (u.searchParams.get("t") !== q.token) return send(403, page("acces", `<h1>Link not authorized</h1><div class="meta">Missing token.</div>`, lang));
      return send(200, questionPage(q, lang, cfg.web.baseUrl));
    }

    // /a/<id> : reply
    const collect = async () => {
      const t = u.searchParams.get("t");
      let k = u.searchParams.get("k");
      if (req.method === "POST") {
        const raw = await new Promise((r) => {
          let d = "";
          req.on("data", (c) => (d += c.length > 20000 ? "" : d + c));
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
