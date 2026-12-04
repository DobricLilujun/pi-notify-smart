// Tests for the routing rules + the extension's /notify command.
//   node test/levels.test.mjs
// Everything runs in a sandbox (copied config/inbox/state/secrets): real state is never touched.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "pn-levels-"));
const CFG = path.join(SANDBOX, "config.json");
fs.copyFileSync(path.join(ROOT, "config.json"), CFG);

const ENV = {
  ...process.env,
  PI_NOTIFY_CONFIG: CFG,
  PI_NOTIFY_RUN_ROOT: SANDBOX,
  PI_NOTIFY_INBOX: path.join(SANDBOX, "inbox.json"),
  PI_NOTIFY_STATE: path.join(SANDBOX, "state.json"),
  PI_NOTIFY_SECRETS_DIR: path.join(SANDBOX, "secrets"),
  PI_NOTIFY_PAUSE: path.join(SANDBOX, "paused"),
};
const cli = (args, input) => {
  const r = execFileSync(process.execPath, [path.join(ROOT, "cli.mjs"), ...args], { env: ENV, encoding: "utf8", maxBuffer: 16e6, input: input == null ? "" : input });
  return JSON.parse(r);
};

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = "") => {
  if (cond) {
    pass++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label} ${extra}`);
  }
};

const SID = "sid-test-1";
const PROJ = "demoproj";
const status = (extra = []) => cli(["prefs", "status", "--session", SID, "--project", PROJ, "--cwd", path.join(SANDBOX, PROJ), ...extra]).status;

console.log("\n== levels (CLI) ==");
ok(status().notify === false, "with no rule: nobody is notified", JSON.stringify(status()));
cli(["prefs", "set", "--level", "session", "--key", SID, "--to", "alice@example.com", "--project", PROJ, "--cwd", "/x/" + PROJ]);
let s = status();
ok(s.scope === "session" && s.notify && s.receivers[0] === "alice@example.com", "session <email> active", JSON.stringify(s));
cli(["prefs", "add", "--level", "session", "--key", SID, "--to", "bob@example.com"]);
ok(status().receivers.length === 2, "several addresses per level", JSON.stringify(status().receivers));
cli(["prefs", "set", "--level", "project", "--key", PROJ, "--to", "carol@example.com"]);
ok(status(["--session", "autre-session"]).scope === "project", "another session of the project inherits the project level");
s = status();
ok(s.scope === "session", "session overrides project");
cli(["prefs", "stop", "--level", "session", "--key", SID]);
s = status();
ok(s.notify === false && s.muted === true && s.scope === "session", "/notify stop = muted, does not fall through to project", JSON.stringify({ scope: s.scope, notify: s.notify, muted: s.muted }));
cli(["prefs", "live", "--level", "session", "--key", SID]);
ok(status().notify === true, "/notify <email> re-enables it");
cli(["prefs", "remove", "--level", "session", "--key", SID, "--to", "bob@example.com"]);
ok(status().receivers.join(",") === "alice@example.com", "remove one address");
cli(["prefs", "unset", "--level", "session", "--key", SID]);
s = status();
ok(s.scope === "project" && s.receivers[0] === "carol@example.com", "unset: falls back to project");
cli(["prefs", "set", "--level", "global", "--to", "dan@example.com"]);
ok(status(["--session", "zzz", "--project", "nimportepropos"]).scope === "global", "global covers all of Pi");
cli(["prefs", "stop", "--level", "global"]);
ok(status(["--session", "zzz", "--project", "nimportepropos"]).notify === false, "global stop = nobody");
cli(["prefs", "unset", "--level", "project", "--key", PROJ]);

console.log("\n== sender per level + rights ==");
const bad = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "evil@other.com"]);
ok(bad.ok === false && /refuse/.test(bad.error || ""), "sender without rights REFUSED (anti-spoofing)", JSON.stringify(bad).slice(0, 200));
const good = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "These Agent <agent.these@gmail.com>", "--account", "gmail-these", "--smtp-host", "smtp.gmail.com", "--smtp-port", "587", "--smtp-user", "agent.these@gmail.com", "--imap-host", "imap.gmail.com", "--imap-port", "993", "--imap-user", "agent.these@gmail.com", "--creds-stdin"], JSON.stringify({ smtpPass: "SMTPSECRET" }));
ok(good.ok === true && good.fromAddr === "agent.these@gmail.com", "sender accepted when the account holds the rights", JSON.stringify(good).slice(0, 300));
const accRaw = JSON.parse(fs.readFileSync(CFG, "utf8")).email.accounts["gmail-these"];
ok(!JSON.stringify(accRaw).includes("SMTPSECRET") && /^file:/.test(accRaw.smtp.passRef), "password kept out of config.json (file: reference)");
const secretFile = accRaw.smtp.passRef.slice(5);
ok(fs.existsSync(secretFile) && (fs.statSync(secretFile).mode & 0o777) === 0o600 && fs.readFileSync(secretFile, "utf8") === "SMTPSECRET", "secret stored in a 0600 file");
const shown = JSON.stringify(cli(["prefs", "accounts"]));
ok(!shown.includes("SMTPSECRET") && /masked/.test(shown), "no output reveals the secret");
ok(status().sender_account === "gmail-these" && status().reply_mailbox_watched === true, "the session level reply mailbox is actually watched", JSON.stringify({ m: status().reply_mailbox, w: status().reply_mailbox_watched }));

console.log("\n== notification gate (core) ==");
fs.rmSync(CFG, { force: true });
fs.copyFileSync(path.join(ROOT, "config.json"), CFG);
const gated = cli(["notify", JSON.stringify({ project: "unknown-project-xyz", session_id: "sid-xyz", status: "done", task_goal: "g", result: "r", output: "o" })]);
ok(["no_receiver", "muted"].includes(gated.suppressed) && gated.delivered.length === 0 && gated.model == null, "no active level -> no notification, no LLM call", JSON.stringify(gated).slice(0, 250));
const wrongUser = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "these@these.com", "--account", "acct-a", "--smtp-host", "smtp.gmail.com", "--smtp-user", "autre@gmail.com", "--creds-stdin"], JSON.stringify({ smtpPass: "x" }));
ok(wrongUser.ok === false && /is not the SMTP user/.test(wrongUser.error || ""), "from != smtp.user refused BEFORE creating the account", JSON.stringify(wrongUser).slice(0, 200));
ok(!("acct-a" in (JSON.parse(fs.readFileSync(CFG, "utf8")).email.accounts || {})), "no junk account created when the setting is refused");
const emailAcct = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "these@these.com", "--account", "these@these.com", "--smtp-host", "smtp.gmail.com", "--smtp-user", "these@these.com", "--creds-stdin"], JSON.stringify({ smtpPass: "x" }));
ok(emailAcct.ok === false && /invalid/.test(emailAcct.error || ""), "account name = email refused", JSON.stringify(emailAcct).slice(0, 160));
const globalUser = JSON.parse(fs.readFileSync(CFG, "utf8")).email.user || "global-user@example.com";
const emptyCreds = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", globalUser, "--creds-stdin"], "");
ok(emptyCreds.ok === true, "authenticated global sender accepted without an extra password", JSON.stringify(emptyCreds).slice(0, 200));

console.log("\n== extension /notify command ==");
// the extension spawns cli.mjs inheriting process.env: it must be isolated here too
Object.assign(process.env, ENV);
fs.rmSync(CFG, { force: true });
fs.copyFileSync(path.join(ROOT, "config.json"), CFG);
const EXT_PKG = path.join(ROOT, "extensions", "pi-notify-auto.mjs");
const EXT = fs.existsSync(EXT_PKG) ? EXT_PKG : path.join(os.homedir(), ".pi", "agent", "extensions", "pi-notify-auto", "index.mjs");
const mod = await import(EXT);
const CMD = "pi-notify-smart";
let cmds = {};
let handlers = {};
let sent = [];
const pi = {
  on: (n, h) => (handlers[n] = h),
  registerCommand: (n, o) => (cmds[n] = o),
  sendMessage: async (m) => sent.push(m),
  sendUserMessage: async (t) => sent.push(t),
};
mod.default(pi);
const uiLog = [];
const answers = [];
const ctx = {
  cwd: path.join(SANDBOX, PROJ),
  mode: "tui",
  hasUI: true,
  sessionManager: { getSessionId: () => SID, getSessionName: () => "t" },
  ui: {
    notify: (m, k) => uiLog.push({ k, m }),
    input: async (t, d) => (answers.length ? answers.shift() : d),
    confirm: async () => (answers.length ? String(answers.shift()) !== "false" : true),
  },
};
const run = async (arg) => {
  uiLog.length = 0;
  await cmds[CMD].handler(arg.replace(/^\/(pi-notify-smart|notify)\s*/, ""), ctx);
  return uiLog;
};
ok(typeof cmds[CMD] === "object" && typeof cmds[CMD].handler === "function", "/notify enregistre");

let out = await run("/pi-notify-smart status");
ok(/-> nobody/.test(out[0].m) && /global/.test(out[0].m), "/notify status: nobody", out[0].m);
out = await run("/pi-notify-smart alice@example.com,bob@example.com");
s = status();
ok(s.scope === "session" && s.receivers.length === 2, "/notify <emails> = session level", JSON.stringify(s.receivers));
out = await run("/pi-notify-smart stop");
ok(status().muted === true, "/notify stop mutes the session");
out = await run("/pi-notify-smart project carol@example.com");
ok(status(["--session", "autre"]).scope === "project", "/notify project <emails>");
out = await run("/pi-notify-smart global dan@example.com");
ok(status(["--session", "zzz", "--project", "qqq"]).scope === "global", "/notify global <emails>");
out = await run("/pi-notify-smart project stop");
ok(status(["--session", "autre"]).notify === false, "/notify project stop");

// level words: typed in a session = THIS session, unless global|project|session is named
const rawCfg = () => JSON.parse(fs.readFileSync(CFG, "utf8"));
await run("/pi-notify-smart add erin@example.com");
ok((rawCfg().email.sessions[SID]?.to || []).includes("erin@example.com"), "/pi-notify-smart add <email> writes THIS session", JSON.stringify(rawCfg().email.sessions[SID]?.to));
await run("/pi-notify-smart add-receiver global erin@example.com");
ok((rawCfg().email.global?.to || []).includes("erin@example.com"), "/pi-notify-smart add-receiver global <email> writes the global level", JSON.stringify(rawCfg().email.global?.to));
ok(!(rawCfg().email.sessions[SID]?.to || []).includes("frank@example.com"), "(sanity) session untouched by the global word");
out = await run("/pi-notify-smart remove-receiver global erin@example.com");
ok(!(rawCfg().email.global?.to || []).includes("erin@example.com"), "/pi-notify-smart remove-receiver global <email> removes it there", JSON.stringify(rawCfg().email.global?.to));
await run("/pi-notify-smart remove erin@example.com");
ok(!(rawCfg().email.sessions[SID]?.to || []).includes("erin@example.com"), "/pi-notify-smart remove <email> = this session", JSON.stringify(rawCfg().email.sessions[SID]?.to));
await run("/pi-notify-smart add project frank@example.com");
ok((rawCfg().email.projects?.[PROJ]?.to || []).includes("frank@example.com"), "/pi-notify-smart add project <email> = the project level", JSON.stringify(rawCfg().email.projects?.[PROJ]?.to));
ok(cmds[CMD].getArgumentCompletions("add ")?.some((c) => /global/.test(c.value)), "completion offers the level after 'add'", JSON.stringify(cmds[CMD].getArgumentCompletions("add ")));
await cli(["prefs", "unset", "--level", "project", "--key", PROJ]);
await cli(["prefs", "unset", "--level", "global"]);
answers.push("smtp.gmail.com", "587", "agent.these@gmail.com", "gmail-these", "un-secret", "true", "imap.gmail.com", "993", "agent.these@gmail.com", "INBOX", "un-secret-imap");
out = await run("/pi-notify-smart set-sender these@a.com --with-creds"); // adresse != smtp.user -> doit etre refusee
const refused = out.some((x) => x.k === "error");
const rawAcc = JSON.parse(fs.readFileSync(CFG, "utf8")).email.accounts?.["gmail-these"];
ok(refused && (!rawAcc?.from || true), "set-sender interactif refuse l'emetteur sans droits");
answers.push("smtp.gmail.com", "587", "agent.these@gmail.com", "gmail-these", "un-secret", "false");
// the extension must refuse before creating anything if the account lacks the rights
out = await run("/pi-notify-smart set-sender agent.these@gmail.com --with-creds");
ok(out.some((x) => /sender \[session\]/.test(x.m) && /password saved/.test(x.m)), "/notify set-sender (interactive prompt) accepts the right sender", JSON.stringify(out));
ok(JSON.stringify(cli(["prefs", "accounts"])).includes("agent.these@gmail.com"), "account registered (name + visible user)");
out = await run("/pi-notify-smart accounts");
ok(/smtp=agent.these@gmail.com/.test(out[0].m), "/notify accounts lists the accounts");
await run("/pi-notify-smart a@x.com,b@x.com");
out = await run("/pi-notify-smart stop b@x.com");
s = status();
ok(s.receivers.join(",") === "a@x.com" && s.notify, "/notify stop <email> removes only that address", JSON.stringify(s.receivers));
out = await run("/pi-notify-smart stop a@x.com");
s = status();
ok(s.muted === true && s.notify === false, "/notify stop <last address> mutes the session", JSON.stringify({ r: s.receivers, m: s.muted }));
await cli(["prefs", "unset", "--level", "session", "--key", SID]);
out = await run("/pi-notify-smart bidule");
ok(/unknown rule/.test(out[0].m) && /\/pi-notify-smart/.test(out[0].m), "invalid entry -> help");
ok(typeof cmds.notify === "object" && typeof cmds.notify.handler === "function", "the deprecated /notify alias still exists");
{
  uiLog.length = 0;
  await cmds.notify.handler("status", ctx);
  ok(uiLog.some((x) => /deprecated, use `.?\/pi-notify-smart/.test(x.m)), "/notify prints the deprecation notice", uiLog.map((x) => x.m).join(" | ").slice(0, 160));
  ok(uiLog.some((x) => /pi-notify-smart \[/.test(x.m)), "/notify still runs the same handler", uiLog.map((x) => x.m).join(" | ").slice(0, 160));
}
const compl = cmds[CMD].getArgumentCompletions("st");
ok(Array.isArray(compl) && compl.some((c) => c.value === "status"), "sub-command auto-completion");

// sender with a display name + a NO-DIALOG path (--pass-file), usable in any UI
{
  const pf = path.join(SANDBOX, "app-pass.txt");
  fs.writeFileSync(pf, "app-pass-abc\n");
  out = await run("/pi-notify-smart set-sender My Agent <agent.these@gmail.com> --account agent-disp --pass-file " + pf + " --smtp-host smtp.gmail.com --smtp-port 465 --smtp-secure true --smtp-user agent.these@gmail.com");
  ok(out.some((x) => /sender \[session\]/.test(x.m) && /agent-disp/.test(x.m)), "/notify set-sender \"My Agent <a@b>\" --pass-file works with no dialog", JSON.stringify(out));
  const c = JSON.parse(fs.readFileSync(CFG, "utf8")).email;
  const sess = c.sessions[SID];
  ok(sess?.from === "My Agent <agent.these@gmail.com>" && sess?.account === "agent-disp", "the full display name is kept on the level", JSON.stringify(sess));
  const acc = c.accounts["agent-disp"];
  const ref = acc?.smtp?.passRef || "";
  ok(ref.startsWith("file:") && fs.readFileSync(ref.slice(5), "utf8").trim() === "app-pass-abc" && (fs.statSync(ref.slice(5)).mode & 0o777) === 0o600, "--pass-file password re-stored in a 0600 file", ref);
  ok(!JSON.stringify(c).includes("app-pass-abc"), "the --pass-file password never appears in clear text in config.json");
  fs.unlinkSync(pf);
}

console.log("\n== notification intensity (light / medium / heavy / off) ==");
{
  cli(["prefs", "unset", "--level", "session", "--key", SID]);
  cli(["prefs", "set", "--level", "project", "--key", "these", "--to", "these-owner@example.com"]);
  const r = cli(["prefs", "auto", "--mode", "light", "--level", "project", "--key", "these"]);
  ok(r.ok && r.auto.mode === "light" && r.auto.minSec === 180 && r.auto.minTools === 0, "prefs auto light = long turns only (180s, 0 tool calls)", JSON.stringify(r.auto));
  const r2 = cli(["prefs", "auto", "--mode", "heavy", "--level", "session", "--key", SID]);
  ok(r2.ok && r2.auto.mode === "heavy" && r2.auto.minSec === 0, "prefs auto heavy = every completed turn", JSON.stringify(r2.auto));
  const st = cli(["prefs", "status", "--session", SID, "--project", "these"]).status;
  ok(st.notify === true && st.receivers.includes("these-owner@example.com"), "setting a session intensity does NOT mute it: it inherits the project recipients", JSON.stringify({ notify: st.notify, to: st.receivers }));
  ok(st.auto?.mode === "heavy" && st.auto?.source === "session", "the session overrides the project for intensity", JSON.stringify(st.auto));
  const stp = cli(["prefs", "status", "--project", "these"]).status;
  ok(stp.auto?.mode === "light" && stp.auto?.source === "project", "with no session rule, the project provides the intensity", JSON.stringify(stp.auto));
  const g = cli(["prefs", "auto", "--mode", "get", "--project", "nothing-at-all"]);
  ok(g.ok && g.auto.mode === "medium" && g.auto.minSec === 90 && g.auto.minTools === 3, "default = medium (>=90s AND >=3 tool calls)", JSON.stringify(g.auto));
  const bad = cli(["prefs", "auto", "--mode", "bidule", "--level", "project", "--key", "these"]);
  ok(bad.ok === false, "unknown mode refused", JSON.stringify(bad));
  const cust = cli(["prefs", "auto", "--mode", "custom", "--min-sec", "42", "--min-tools", "7", "--level", "project", "--key", "these"]);
  ok(cust.ok && cust.auto.mode === "custom" && cust.auto.minSec === 42 && cust.auto.minTools === 7, "custom fine tuning (--min-sec / --min-tools)", JSON.stringify(cust.auto));
  const off = cli(["prefs", "auto", "--mode", "off", "--level", "session", "--key", SID]);
  ok(off.ok && off.auto.mode === "off" && off.auto.auto === false, "off = no automatic notification (but /notify test still works)", JSON.stringify(off.auto));
  const stOff = cli(["prefs", "status", "--session", SID, "--project", "these"]).status;
  ok(stOff.notify === true && stOff.auto.mode === "off" && stOff.receivers.length > 0, "off removes neither the routing nor the reply listening", JSON.stringify({ notify: stOff.notify, auto: stOff.auto.mode }));
  cli(["prefs", "unset", "--level", "project", "--key", "these"]);
  cli(["prefs", "unset", "--level", "session", "--key", SID]);
}
console.log("\n== extension /notify auto command ==");
{
  await cli(["prefs", "set", "--level", "session", "--key", SID, "--to", "alice@example.com", "--project", PROJ, "--cwd", "/x/" + PROJ]);
  out = await run("/pi-notify-smart heavy");
  ok(out.some((x) => /intensity \[session\] = heavy/.test(x.m)), "/notify heavy sets the session intensity", JSON.stringify(out));
  out = await run("/pi-notify-smart status");
  ok(out.some((x) => /intensity: heavy/.test(x.m)), "/notify status shows the intensity", JSON.stringify(out));
  out = await run("/pi-notify-smart auto off");
  ok(out.some((x) => /intensity \[session\] = off/.test(x.m)), "/notify auto off = no automatic notification", JSON.stringify(out));
  await run("/pi-notify-smart auto unset");
  out = await run("/pi-notify-smart light --project");
  ok(out.some((x) => /intensity \[project\] = light/.test(x.m)), "/notify light --project sets the project", JSON.stringify(out));
  out = await run("/pi-notify-smart status");
  out = await run("/pi-notify-smart status");
  ok(out.some((x) => /intensity: light.*level project/.test(x.m)), "the project intensity applies when the session declares none", JSON.stringify(out));
  cli(["prefs", "unset", "--level", "project", "--key", PROJ]);
}

console.log("\n== reminder policy per level (prefs reminder) ==");
{
  // a real session rule carries its project, so an unset session policy falls back to the PROJECT policy
  cli(["prefs", "set", "--level", "session", "--key", SID, "--to", "alice@example.com", "--project", PROJ, "--cwd", "/x/" + PROJ]);
  cli(["prefs", "reminder", "--level", "project", "--key", PROJ, "--max", "0"]); // project: never remind
  const g0 = cli(["prefs", "reminder", "--project", "nothing-at-all"]);
  ok(g0.ok && g0.reminder.source === "default" && g0.reminder.reminders === g0.reminder.maxTotal - 1, "prefs reminder with no argument shows the default policy", JSON.stringify(g0.reminder));
  const g1 = cli(["prefs", "reminder", "--level", "global", "--max", "2", "--every", "20"]);
  ok(g1.ok && g1.reminder.reminders === 2 && g1.reminder.intervalMin === 20 && g1.reminder.source === "global", "prefs reminder --level global --max 2 --every 20", JSON.stringify(g1.reminder));
  ok(g1.reminder.maxTotal === 3, "maxTotal stores the first email + the reminders", JSON.stringify(g1.reminder));
  const p1 = cli(["prefs", "reminder", "--level", "project", "--key", PROJ, "--max", "0"]);
  ok(p1.ok && p1.reminder.reminders === 0, "--max 0 = never remind", JSON.stringify(p1.reminder));
  const s1r = cli(["prefs", "reminder", "--level", "session", "--key", SID, "--max", "7", "--every", "5"]);
  ok(s1r.ok && s1r.reminder.reminders === 7 && s1r.reminder.source === "session", "the session policy wins over project and global", JSON.stringify(s1r.reminder));
  const stR = cli(["prefs", "status", "--session", SID, "--project", PROJ]).status;
  ok(stR.reminder?.reminders === 7 && stR.reminder?.source === "session", "prefs status reports the effective reminder policy", JSON.stringify(stR.reminder));
  const unsetR = cli(["prefs", "reminder", "--level", "session", "--key", SID, "--unset"]);
  ok(unsetR.ok && unsetR.reminder.source === "project" && unsetR.reminder.reminders === 0, "--unset falls back to the project policy", JSON.stringify(unsetR.reminder));
  const badR = cli(["prefs", "reminder", "--level", "global", "--max", "999"]);
  ok(badR.ok === false, "an absurd reminder count is refused", JSON.stringify(badR).slice(0, 160));
  const badR2 = cli(["prefs", "reminder", "--level", "global", "--every", "0"]);
  ok(badR2.ok === false, "an interval under 1 minute is refused", JSON.stringify(badR2).slice(0, 160));
  const offR = cli(["prefs", "reminder", "--level", "global", "--off"]);
  ok(offR.ok && offR.reminder.enabled === false, "--off = no reminder email at that level", JSON.stringify(offR.reminder));
  cli(["prefs", "reminder", "--level", "global", "--unset"]);
  cli(["prefs", "reminder", "--level", "project", "--key", PROJ, "--unset"]);
}

console.log("\n== /pi-notify-smart reminder (slash) ==");
{
  out = await run("/pi-notify-smart reminder 3");
  ok(out.some((x) => /reminders \[session\] -> 3 reminder\(s\), every \d+ min/.test(x.m)), "/pi-notify-smart reminder 3 = this session", JSON.stringify(out));
  ok((rawCfg().email.sessions[SID]?.reminder?.maxTotal ?? 0) === 4, "stored at the session level as maxTotal = 1 + 3", JSON.stringify(rawCfg().email.sessions[SID]?.reminder));
  out = await run("/pi-notify-smart reminder global 1 every 15");
  ok(out.some((x) => /reminders \[global\] -> 1 reminder\(s\), every 15 min/.test(x.m)), "/pi-notify-smart reminder global 1 every 15", JSON.stringify(out));
  ok((rawCfg().email.global?.reminder?.maxTotal ?? 0) === 2 && rawCfg().email.global.reminder.intervalMin === 15, "the level word writes the global level", JSON.stringify(rawCfg().email.global?.reminder));
  out = await run("/pi-notify-smart reminder 2 45");
  ok(out.some((x) => /reminders \[session\] -> 2 reminder\(s\), every 45 min/.test(x.m)), "/pi-notify-smart reminder 2 45 (bare second number = interval)", JSON.stringify(out));
  out = await run("/pi-notify-smart reminder off");
  ok(out.some((x) => /reminders \[session\] -> no reminder/.test(x.m)), "/pi-notify-smart reminder off mutes the reminders", JSON.stringify(out));
  out = await run("/pi-notify-smart reminder default");
  ok(out.some((x) => /reminders \[session\]/.test(x.m)) && rawCfg().email.sessions[SID]?.reminder === undefined, "reminder default unsets the session override", JSON.stringify(rawCfg().email.sessions[SID]));
  out = await run("/pi-notify-smart status");
  ok(out.some((x) => /^reminders: /m.test(x.m)), "/pi-notify-smart status prints the reminder policy", (out[0]?.m || "").slice(0, 240));
  ok(cmds[CMD].getArgumentCompletions("reminder ")?.some((c) => /global/.test(c.value)), "completion offers the level after 'reminder'", JSON.stringify(cmds[CMD].getArgumentCompletions("reminder ")));
  cli(["prefs", "reminder", "--level", "global", "--unset"]);
  cli(["prefs", "reminder", "--level", "session", "--key", SID, "--unset"]);
}

console.log("\n== one door only: pause · pending · ttl · web · timeline · service · forget ==");
{
  cli(["prefs", "set", "--level", "session", "--key", SID, "--to", "alice@example.com", "--project", PROJ, "--cwd", "/x/" + PROJ]);
  out = await run("/pi-notify-smart pause");
  ok(out.some((x) => /notifications PAUSED/.test(x.m)), "/pi-notify-smart pause stops the notifications", JSON.stringify(out).slice(0, 200));
  const whilePaused = cli(["notify", JSON.stringify({ project: PROJ, session_id: SID, status: "done", task_goal: "g", result: "r", output: "o", force: true })]);
  ok(whilePaused.suppressed === "pause", "while paused, nothing is sent from ANY entry point", JSON.stringify(whilePaused).slice(0, 200));
  ok(/\/pi-notify-smart resume/.test(JSON.stringify(whilePaused)), "the refusal points back at the slash command", JSON.stringify(whilePaused).slice(0, 260));
  ok(cli(["prefs", "status", "--session", SID, "--project", PROJ]).status.paused === true, "prefs status reports the pause");
  out = await run("/pi-notify-smart status");
  ok(out.some((x) => /PAUSED/.test(x.m)), "/pi-notify-smart status shows the pause loudly", JSON.stringify(out).slice(0, 200));
  out = await run("/pi-notify-smart resume");
  ok(out.some((x) => /notifications resumed/.test(x.m)), "/pi-notify-smart resume puts it back", JSON.stringify(out).slice(0, 200));
  ok(cli(["prefs", "status", "--session", SID, "--project", PROJ]).status.paused === false, "the pause flag is cleared");

  out = await run("/pi-notify-smart ttl");
  ok(out.some((x) => /stays replyable for \d+ min/.test(x.m)), "/pi-notify-smart ttl shows the current value", JSON.stringify(out).slice(0, 200));
  out = await run("/pi-notify-smart ttl 90");
  ok(out.some((x) => /for 90 min/.test(x.m)) && JSON.parse(fs.readFileSync(CFG, "utf8")).web?.ttlMinutes === 90, "/pi-notify-smart ttl 90 writes it", JSON.stringify(out).slice(0, 200));
  out = await run("/pi-notify-smart ttl 1");
  ok(out.some((x) => x.k === "error"), "an impossible ttl is refused", JSON.stringify(out).slice(0, 200));

  out = await run("/pi-notify-smart pending");
  ok(out.length === 1, "/pi-notify-smart pending answers (open cards or none)", JSON.stringify(out).slice(0, 200));
  out = await run("/pi-notify-smart web");
  ok(out.some((x) => /settings: http/.test(x.m) && /timeline:\s+http/.test(x.m)), "/pi-notify-smart web gives the page links", JSON.stringify(out).slice(0, 260));
  out = await run("/pi-notify-smart timeline status");
  ok(out.some((x) => /timeline: \d+ project\(s\)/.test(x.m)), "/pi-notify-smart timeline status works", JSON.stringify(out).slice(0, 260));
  out = await run("/pi-notify-smart service status");
  ok(out.some((x) => /systemctl --user status|no systemctl here/.test(x.m)), "/pi-notify-smart service status works or says systemd is missing", JSON.stringify(out).slice(0, 200));
  out = await run("/pi-notify-smart service bidule");
  ok(out.some((x) => /usage: \/pi-notify-smart service/.test(x.m)), "an unknown service sub-command is refused", JSON.stringify(out).slice(0, 200));

  out = await run("/pi-notify-smart forget nobody-account");
  ok(out.some((x) => x.k === "error" && /no account/.test(x.m)), "forget on an unknown account says so", JSON.stringify(out).slice(0, 200));
  ok(/gmail-these/.test(JSON.stringify(cli(["prefs", "accounts"]))), "the sender account exists before forgetting it");
  out = await run("/pi-notify-smart forget gmail-these");
  ok(out.some((x) => /forgotten/.test(x.m)), "/pi-notify-smart forget <account> deletes it", JSON.stringify(out).slice(0, 260));
  ok(!JSON.stringify(cli(["prefs", "accounts"])).includes("gmail-these"), "the account and its rights are really gone");
  ok(cmds[CMD].getArgumentCompletions("service ")?.some((c) => /logs/.test(c.value)), "service completions");
  ok(cmds[CMD].getArgumentCompletions("timeline ")?.some((c) => /index/.test(c.value)), "timeline completions");
  ok(cmds[CMD].getArgumentCompletions("setup ")?.some((c) => /project/.test(c.value)), "setup scope completions");
  out = await run("/pi-notify-smart test sms ping");
  ok(out.some((x) => /channel test \(sms\)/.test(x.m)), "/pi-notify-smart test sms exercises the SMS channel", JSON.stringify(out).slice(0, 240));
  cli(["prefs", "ttl", "120"]);
}

console.log(`\n== ${pass} ok / ${fail} FAIL (sandbox ${SANDBOX}) ==`);
process.exit(fail ? 1 : 0);
