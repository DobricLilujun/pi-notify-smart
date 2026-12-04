// Generates the README screenshots from SYNTHETIC data only (a@example.com, agent@example.org).
// Usage: node scripts/make-doc-images.mjs [outDir]
// Needs a headless chrome (google-chrome) or python playwright; both are tried.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, execFile } from "node:child_process";

const OUT = path.resolve(process.argv[2] || "docs/img");
fs.mkdirSync(OUT, { recursive: true });

// a fully synthetic config: NOTHING personal, nothing secret
const CFG = {
  language: "en",
  email: {
    enabled: true,
    policy: "all",
    from: "Pi Agent <agent@example.org>",
    to: "a@example.com",
    host: "smtp.example.org",
    port: 587,
    secure: false,
    user: "agent@example.org",
    imap: { enabled: true, host: "imap.example.org", port: 993, secure: true, user: "agent@example.org", mailbox: "INBOX" },
    autoReplyText: "Confirm: continue with the plan from your last turn.",
    continueReplyText: "Additional requirement: ",
    showWebButtons: true,
    inlineCard: false,
    attachCardImage: false,
    accounts: {},
    projects: {},
    sessions: {},
    global: { enabled: true, to: ["a@example.com"] },
  },
  card: { width: 780, theme: "light", chrome: "google-chrome", renderImage: false },
  web: { enabled: true, port: Number(process.env.PN_DOC_PORT || 8898), baseUrl: "", adminToken: "", ttlMinutes: 120 },
  notify: { oneEmailPerSession: true, perSessionCooldownSec: 0, reuseOpenQuestion: true, reminder: { enabled: true, intervalMin: 30, maxTotal: 5 } },
};
CFG.web.baseUrl = `http://127.0.0.1:${CFG.web.port}`;

// IMPORTANT: asynchronous on purpose. The reply/timeline pages are served by THIS process,
// so a synchronous spawn would block the event loop and the page would never answer.
const shot = (src, out, w = 820, h = 1200) =>
  new Promise((resolve, reject) => {
    execFile(
      CFG.card.chrome,
      ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--force-device-scale-factor=1", `--window-size=${w},${h}`, `--virtual-time-budget=4000`, `--screenshot=${out}`, src],
      { timeout: 90000 },
      (err) => {
        if (!fs.existsSync(out)) return reject(new Error(`no screenshot for ${src}: ${err?.message || "chrome failed"}`));
        resolve(out);
      },
    );
  });

const written = [];
const { htmlCard } = await import("../lib/card.mjs");

// ---------- 1. the notification card (email body) ----------
const card = {
  needs_human: true,
  kind: "decision",
  urgency: "high",
  why: "The agent must choose between two migration plans and one of them rewrites history.",
  project: "my-project",
  task_goal: "Ship the migration of the payments table",
  result:
    "Tests are green on plan A, but plan A rewrites 3 pushed commits.\nPlan B keeps history and adds a compatibility view.\nI need your go before touching the remote.",
  artifacts: ["db/migrations/0042_payments.sql", "src/payments/repo.mjs", "test/payments.test.mjs"],
  replyTag: "#pn:qexample01",
  autoReply: "Confirm: continue with the plan from your last turn.",
  links: { answer: `${CFG.web.baseUrl}/q/qexample01?t=example`, auto: `${CFG.web.baseUrl}/a/qexample01?t=example&k=go` },
  mailto: `mailto:agent@example.org?subject=${encodeURIComponent("Re: [pi-notify-smart] my-project #pn:qexample01")}&body=${encodeURIComponent("Additional requirement: ")}`,
  pageLink: `${CFG.web.baseUrl}/q/qexample01?t=example`,
};
const cardHtml = path.join(OUT, "_card-decision.html");
fs.writeFileSync(cardHtml, htmlCard(card, CFG), "utf8");
written.push(await shot(`file://${cardHtml}`, path.join(OUT, "card-decision.png"), 820, 1000));

// ---------- 2. the reply page with a thread (reply #1 + append #2) + Close button ----------
const SB = "/tmp/pn-docimg";
fs.rmSync(SB, { recursive: true, force: true });
fs.mkdirSync(SB, { recursive: true });
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_RUN_ROOT = SB;
process.env.PI_NOTIFY_TL = path.join(SB, "timeline.json");
process.env.PI_NOTIFY_TL_INDEX = path.join(SB, "timeline-index.json");
process.env.PI_NOTIFY_CONFIG = path.join(SB, "config.json");
fs.writeFileSync(process.env.PI_NOTIFY_INBOX, JSON.stringify({ questions: [], replies: [] }));
fs.writeFileSync(process.env.PI_NOTIFY_STATE, "{}");
fs.writeFileSync(process.env.PI_NOTIFY_CONFIG, JSON.stringify(CFG, null, 2));

const { newQuestion, recordReply } = await import("../lib/inbox.mjs");
const { startServer } = await import("../lib/webserver.mjs");
const { recordLiveTurn, syncCards, writeTL } = await import("../lib/timeline.mjs");

const q = newQuestion({
  project: "my-project",
  question: "Plan A rewrites pushed history. Plan B keeps it. Which one?",
  note: card.result,
  ttlMinutes: 120,
  sessionId: "01a2example-session",
  route: { scope: "session", to: ["a@example.com"], from: "Pi Agent <agent@example.org>", account: null, imap: CFG.email.imap },
  kind: "decision",
  autoReply: CFG.email.autoReplyText,
});
recordReply(q.id, q.token, "Go with plan B, no history rewrite.", "email");
recordReply(q.id, q.token, "APPEND: also keep the compatibility view for 2 releases.", "email");

const srv = await startServer(CFG, true);
if (!srv.server) throw new Error("could not start the reply server: " + srv.error);
written.push(await shot(`${CFG.web.baseUrl}/q/${q.id}?t=${q.token}`, path.join(OUT, "card-thread.png"), 820, 1100));
written.push(await shot(`${CFG.web.baseUrl}/settings`, path.join(OUT, "settings-levels.png"), 900, 1400));

// ---------- 3. the timeline: map + one session (synthetic history) ----------
writeTL({ v: 1, sessions: {}, turns: {}, summaries: {}, live: {}, cards: {} });
const sid = "01a2example-session";
const mk = (i, at, asked, title, did, toolCalls, files, durationSec, outcome, lane = 0) =>
  recordLiveTurn({ sessionId: sid, project: "my-project", cwd: "/home/dev/my-project", asked, lastText: did[0], toolCalls, tools: { bash: Math.ceil(toolCalls / 2), read: Math.floor(toolCalls / 3), edit: toolCalls - Math.ceil(toolCalls / 2) - Math.floor(toolCalls / 3) }, files, durationSec, at });
const T = [
  ["add the payments migration", "wrote migration 0042 + repo changes", 12, ["db/migrations/0042_payments.sql", "src/payments/repo.mjs"], 420],
  ["run the test suite and fix failures", "payments tests green, 2 flaky fixed", 9, ["test/payments.test.mjs"], 300],
  ["compare plan A and plan B", "plan A rewrites history; plan B adds a view", 4, ["docs/migration-plan.md"], 180],
];
const turns = [];
for (const [asked, first, tc, files, dur] of T) turns.push(mk(0, new Date(Date.parse("2026-01-05T09:00:00Z") + turns.length * 3600_000).toISOString(), asked, "", [first], tc, files, dur, "completed", 0));
// mark the branch (plan B lane)
{
  const tl0 = JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_TL, "utf8"));
  tl0.turns[sid][1].lane = 0;
  tl0.turns[sid][2].lane = 1;
  tl0.turns[sid][2].forkAt = 1;
  tl0.sessions[sid].lanes = 2;
  tl0.sessions[sid].forkPoints = [{ atTurn: 1, at: "2026-01-05T11:00:00Z", note: "branched in Pi" }];
  for (const [i, t] of tl0.turns[sid].entries()) {
    t.summary = {
      title: T[i] ? T[i][1] : "additional requirement received",
      humanAsked: t.asked,
      agentDid: [T[i] ? T[i][1] : "appended to the same card", `${t.toolCalls} tool calls`, t.files.length ? `files: ${t.files.join(", ")}` : "no file touched"],
      outcome: "completed",
      model: "example-model",
    };
  }
  tl0.sessions[sid].turns = tl0.turns[sid].length;
  tl0.sessions[sid].lastAt = "2026-01-05T11:30:00Z";
  fs.writeFileSync(process.env.PI_NOTIFY_TL, JSON.stringify(tl0));
}
syncCards(CFG);
written.push(await shot(`${CFG.web.baseUrl}/timeline`, path.join(OUT, "timeline-map.png"), 900, 900));
written.push(await shot(`${CFG.web.baseUrl}/timeline/${sid}`, path.join(OUT, "timeline-session.png"), 900, 1300));
srv.server.close();

for (const f of fs.readdirSync(OUT)) if (f.startsWith("_") || f.endsWith(".html")) fs.unlinkSync(path.join(OUT, f));
console.log("written:");
for (const w of written) console.log(" -", path.relative(process.cwd(), w), fs.statSync(w).size, "bytes");
