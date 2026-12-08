// /pi-notify-smart setup: the guided configuration entered FROM the slash command.
// Sandbox only, and email.enabled=false so nothing is ever sent.
isolateStore(); // start from nothing: no production path may leak in
process.env.PI_NOTIFY_CONFIG = "/tmp/pn-setup/config.json";
process.env.PI_NOTIFY_RUN_ROOT = "/tmp/pn-setup";
process.env.PI_NOTIFY_SECRETS_DIR = "/tmp/pn-setup/secrets";
process.env.PI_NOTIFY_INBOX = "/tmp/pn-setup/inbox.json";
process.env.PI_NOTIFY_STATE = "/tmp/pn-setup/state.json";
// never inherit a production CARDS_DIR from the developer shell (this machine exports it!)
process.env.PI_NOTIFY_CARDS_DIR = "/tmp/pn-setup/cards";
delete process.env.PI_NOTIFY_PAUSE;
// this suite answers the wizard itself: an exported PI_NOTIFY_SETUP_QUIET would skip its questions
delete process.env.PI_NOTIFY_SETUP_QUIET;

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isolateStore } from "./fixture.mjs";

const SB = process.env.PI_NOTIFY_RUN_ROOT;
fs.rmSync(SB, { recursive: true, force: true });
fs.mkdirSync(path.join(SB, "secrets"), { recursive: true });
fs.mkdirSync(path.join(SB, "proj-x"), { recursive: true });
fs.writeFileSync(process.env.PI_NOTIFY_INBOX, JSON.stringify({ questions: [], replies: [] }));
fs.writeFileSync(process.env.PI_NOTIFY_STATE, "{}");
const CFG = {
  language: "en",
  email: {
    enabled: false, // NOTHING IS SENT in this suite
    host: "smtp.example.org",
    port: 587,
    secure: false,
    user: "agent@example.org",
    imap: { enabled: false, host: "imap.example.org", port: 993, secure: true, user: "agent@example.org", mailbox: "INBOX" },
    accounts: {},
    projects: {},
    sessions: {},
    global: { enabled: false, to: [] },
  },
  web: { port: 8899, baseUrl: "http://127.0.0.1:8899" },
};
fs.writeFileSync(process.env.PI_NOTIFY_CONFIG, JSON.stringify(CFG, null, 2));

const { loadConfig } = await import("../lib/config.mjs");
const { listAccounts, resolveRoute } = await import("../lib/routes.mjs");

let n = 0;
const fails = [];
const ok = (c, label, extra = "") => {
  n++;
  if (c) console.log(`  ok   ${label}`);
  else {
    fails.push(label);
    console.log(`  FAIL ${label} ${String(extra).slice(0, 240)}`);
  }
};

// the extension of THIS checkout: hardcoding ~/pi-notify-smart breaks an npm-installed copy
// or a clone placed anywhere else
const ROOT = path.resolve(import.meta.dirname, "..");
const EXT = path.join(ROOT, "extensions", "pi-notify-auto.mjs");
const mod = await import(EXT);
const CMD = "pi-notify-smart";
let cmds = {};
let uiLog = [];
const answers = [];
const pi = { on: () => {}, registerCommand: (name, o) => (cmds[name] = o), sendMessage: async () => {}, sendUserMessage: async () => {} };
mod.default(pi);
const ctx = {
  cwd: path.join(SB, "proj-x"),
  mode: "tui",
  hasUI: true,
  sessionManager: { getSessionId: () => "sid-setup", getSessionName: () => "setupproj" },
  ui: {
    notify: (m, k) => uiLog.push({ k, m }),
    input: async (title, def) => (answers.length ? answers.shift() : def),
    confirm: async (title, def) => (answers.length ? String(answers.shift()) !== "false" : def !== "no"),
  },
};
const run = async (arg) => {
  uiLog = [];
  await cmds[CMD].handler(arg.replace(/^\/pi-notify-smart\s*/, ""), ctx);
  return uiLog.map((x) => x.m);
};

console.log("\n== /pi-notify-smart setup: guided configuration from the slash command ==");
ok(typeof cmds[CMD] === "object" && typeof cmds[CMD].handler === "function", "the command /pi-notify-smart is registered");

// answers, in dialog order: scope, sender, smtp host, smtp port, account, smtp password, IMAP?,
// imap host, port, user, mailbox, imap password, receivers, reminders, intensity
answers.push(
  "global",
  "me@example.org",
  "smtp.example.org",
  "587",
  "org-mail",
  "hunter2-app-password",
  "yes",
  "imap.example.org",
  "993",
  "me@example.org",
  "INBOX",
  "imap-same-password",
  "me@example.org,boss@example.org",
  "3 20",
  "heavy",
);
const out = await run("/pi-notify-smart setup");
const joined = out.join("\n");
ok(/setup done/.test(joined), "the wizard completes", joined.slice(0, 240));
ok(/sender: me@example.org via account org-mail/.test(joined), "sender + account reported", joined.slice(0, 200));
ok(/receivers \[global\]: me@example.org, boss@example.org/.test(joined), "setup writes the GLOBAL default (not a session rule)", joined.slice(0, 300));
ok(/test notification: not delivered/.test(joined), "the built-in test respects email.enabled=false (nothing sent)", joined.slice(-260));
ok(/reminders \[global\]: 3 reminder\(s\) every 20 min/.test(joined), "the wizard sets the reminders of the same level", joined.slice(-400));
ok(/intensity \[global\]: heavy \(just set\)/.test(joined), "the wizard sets the intensity of the same level", joined.slice(-400));

const cfg = loadConfig();
const accs = listAccounts(cfg);
const acc = accs.find((a) => a.name === "org-mail");
ok(!!acc, "the account was created", JSON.stringify(accs.map((a) => a.name)));
ok(acc?.smtp?.user === "me@example.org" && acc?.smtp?.host === "smtp.example.org" && acc?.smtp?.port === 587, "SMTP rights stored on the account", JSON.stringify(acc?.smtp));
ok(acc?.imap?.host === "imap.example.org" && acc?.imap?.user === "me@example.org" && acc?.imap?.mailbox === "INBOX", "IMAP rights stored on the account", JSON.stringify(acc?.imap));

const raw = fs.readFileSync(process.env.PI_NOTIFY_CONFIG, "utf8");
ok(!raw.includes("hunter2-app-password") && !raw.includes("imap-same-password"), "no clear password in config.json");
const sec = path.join(SB, "secrets");
const files = fs.readdirSync(sec);
ok(files.some((f) => /org-mail\.smtp\.txt$/.test(f)) && files.some((f) => /org-mail\.imap\.txt$/.test(f)), "passwords stored as secret files", JSON.stringify(files));
ok(files.every((f) => (fs.statSync(path.join(sec, f)).mode & 0o777) === 0o600), "secret files are 0600", JSON.stringify(files.map((f) => (fs.statSync(path.join(sec, f)).mode & 0o777).toString(8))));

const r = resolveRoute(cfg, "setupproj", "sid-setup");
ok(r.notify && r.scope === "global" && r.to.length === 2, "one GLOBAL default covers every session, no per-session setup needed", JSON.stringify({ scope: r.scope, to: r.to }));
ok(!cfg.email.sessions?.["sid-setup"], "setup did NOT create a session rule", JSON.stringify(cfg.email.sessions));
ok(!cfg.email.projects?.setupproj, "setup did NOT create a project rule", JSON.stringify(cfg.email.projects));
ok(r.fromAddr === "me@example.org" && r.account === "org-mail", "the default sender/account comes from the global level", JSON.stringify({ from: r.from, account: r.account }));
ok(r.imap?.enabled && r.imap.user === "me@example.org", "replies will be read from that mailbox", JSON.stringify(r.imap && { host: r.imap.host, user: r.imap.user }));

const gl = cfg.email.global || {};
ok(gl.reminder?.maxTotal === 4 && gl.reminder.intervalMin === 20, "reminders stored on the global level (3 reminders = 4 emails max)", JSON.stringify(gl.reminder));
ok(gl.auto === "heavy", "intensity stored on the global level", JSON.stringify(gl.auto));

// the same wizard, scoped to the project by a word: /pi-notify-smart setup project
answers.push(
  "me@example.org", "smtp.example.org", "587", "org-mail", "hunter2-app-password", "false",
  "proj@x.org,qa@x.org",
  "1 15",
  "light",
);
const out2 = (await run("/pi-notify-smart setup project")).join("\n");
ok(/setup done . everything below was written on the project level \(proj-x\)/.test(out2), "setup project: the scope word is respected", out2.slice(-400));
const cfg2 = loadConfig();
const pr = cfg2.email.projects?.["proj-x"] || {};
ok(pr.enabled !== false && (pr.to || []).join(",") === "proj@x.org,qa@x.org", "receivers written on the PROJECT level", JSON.stringify(pr.to));
ok(pr.reminder?.maxTotal === 2 && pr.reminder.intervalMin === 15, "reminders written on the PROJECT level", JSON.stringify(pr.reminder));
ok(pr.auto === "light", "intensity written on the PROJECT level", JSON.stringify(pr.auto));
ok((cfg2.email.global?.to || []).join(",") === "me@example.org,boss@example.org", "the global default kept its receivers", JSON.stringify(cfg2.email.global?.to));
const rr = resolveRoute(cfg2, "proj-x", "sid-setup");
ok(rr.scope === "project" && rr.to.length === 2, "this session now follows the project rule", JSON.stringify({ scope: rr.scope, to: rr.to }));

console.log("\n== anti-spoofing: a level cannot send with a mailbox it does not own ==");
const { execFileSync } = await import("node:child_process");
const cli = (args, stdin) => {
  const r = execFileSync(process.execPath, ["cli.mjs", ...args], { env: process.env, maxBuffer: 8e6, input: stdin || "" });
  return JSON.parse(r.toString());
};
let refused = null;
try {
  refused = cli(["prefs", "set-sender", "--level", "session", "--key", "sid-setup", "--from", "someone-else@other.org", "--account", "org-mail", "--creds-stdin"], "{}");
} catch (e) {
  refused = JSON.parse((e.stdout || "{}").toString());
}
ok(refused && refused.ok === false, "the rule is refused", JSON.stringify(refused).slice(0, 240));
ok(/sender refused|!=/.test(refused.error || ""), "the error explains the mailbox mismatch", JSON.stringify(refused).slice(0, 240));
ok(!listAccounts(loadConfig()).some((a) => a.name === "other-acc"), "no junk account created by a refused rule");
const stAfter = cli(["prefs", "status", "--project", "setupproj", "--session", "sid-setup"]).status;
ok(stAfter.sender.includes("me@example.org"), "the session keeps its legitimate sender", stAfter.sender);

console.log("\n== the same settings are readable through the other two doors ==");
const st = cli(["prefs", "status", "--project", "setupproj", "--session", "sid-setup"]).status;
ok(st.notify && st.sender.includes("me@example.org") && st.reply_mailbox.includes("imap.example.org"), "CLI sees the same settings (door 2)", JSON.stringify({ sender: st.sender, box: st.reply_mailbox }));
const accs2 = cli(["prefs", "accounts"]).accounts;
ok(accs2.some((a) => a.name === "org-mail" && a.smtp.secret?.set && !JSON.stringify(a.smtp.secret).includes("hunter2")), "accounts listed with a MASKED secret", JSON.stringify(accs2.find((a) => a.name === "org-mail")?.smtp));

console.log("\n== forget an account: secrets gone, levels detached (no CLI needed) ==");
{
  const { forgetAccount, listAccounts } = await import("../lib/routes.mjs");
  const before = listAccounts(loadConfig()).map((a) => a.name);
  ok(before.includes("org-mail"), "the account is there before", JSON.stringify(before));
  const secDir = path.join(SB, "secrets");
  const filesBefore = fs.readdirSync(secDir);
  const r = forgetAccount(process.env.PI_NOTIFY_CONFIG, "me@example.org"); // by ADDRESS, not by name
  ok(r.ok && r.forgotten === "org-mail", "forget accepts the address and finds the account", JSON.stringify(r).slice(0, 240));
  ok((r.secrets_dropped || []).length >= 1, "its secret files are deleted", JSON.stringify(r.secrets_dropped));
  ok(filesBefore.length > fs.readdirSync(secDir).length, "the files really disappeared", JSON.stringify({ before: filesBefore, after: fs.readdirSync(secDir) }));
  ok((r.detached || []).some((x) => x.startsWith("global")), "the global level is detached instead of left broken", JSON.stringify(r.detached));
  const cfg3 = loadConfig();
  ok(!cfg3.email.accounts?.["org-mail"], "the account is gone from the store");
  ok(!cfg3.email.global?.account, "the global rule no longer points at a deleted account", JSON.stringify(cfg3.email.global));
  const again = forgetAccount(process.env.PI_NOTIFY_CONFIG, "org-mail");
  ok(!again.ok && /no account/.test(again.error), "forgetting it twice says so", JSON.stringify(again));
}

console.log(`\n== ${n - fails.length} ok / ${fails.length} FAIL ==`);
process.exit(fails.length ? 1 : 0);
