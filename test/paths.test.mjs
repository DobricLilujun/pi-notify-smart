// Tests for the TWO non-CLI configuration paths:
//   1) the pi-notify settings page (POST /settings) -> levels + sender + accounts
//   2) the MCP child environment (what pi-web Settings>MCP writes) -> level + account
// Full sandbox: copied config/inbox/state/secrets, a different port, real state untouched.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { seedConfig, isolateStore } from "./fixture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-paths-"));
const CFG = seedConfig(SB);
const PORT = Number(process.env.PN_TEST_PORT || 8888);

isolateStore(); // start from nothing: no production path may leak in

const ENV = {
  ...process.env,
  PI_NOTIFY_CONFIG: CFG,
  PI_NOTIFY_RUN_ROOT: SB,
  PI_NOTIFY_INBOX: path.join(SB, "inbox.json"),
  PI_NOTIFY_STATE: path.join(SB, "state.json"),
  PI_NOTIFY_SECRETS_DIR: path.join(SB, "secrets"),
  PI_NOTIFY_PAUSE: path.join(SB, "paused"),
  PI_NOTIFY_WEB_PORT: String(PORT),
};

let ok = 0,
  fail = 0;
const t = (c, label, extra = "") => (c ? (ok++, console.log("  ok   " + label)) : (fail++, console.log(`  FAIL ${label} ${extra}`)));

console.log("\n== settings page (POST /settings) ==");
const srv = spawn(process.execPath, [path.join(ROOT, "cli.mjs"), "serve"], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {});
srv.stderr.on("data", () => {});
const wait = async () => {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};
t(await wait(), "settings server started on a test port");
t(srv.exitCode === null, "the test server is really alive (not a zombie from a previous run on this port)");

const post = async (body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/settings`, { method: "POST", body: new URLSearchParams(body), redirect: "manual", signal: AbortSignal.timeout(20000) });
  const loc = r.headers.get("location") || "";
  return { status: r.status, msg: decodeURIComponent(decodeURIComponent((/[?&](?:ok|err)=([^&]*)/.exec(loc) || [])[1] || "")) };
};

const pg = await fetch(`http://127.0.0.1:${PORT}/settings`);
const html = await pg.text();
t(/Global \(whole Pi\)/.test(html) && /Sessions \(per-Pi-session opt-in/.test(html) && /type="password"/.test(html), "the page shows the 3 levels + the password fields");

let r2 = await post({ action: "level_set", level: "global", to: "w-global@example.com" });
t(/global -> w-global@example.com/.test(r2.msg), "set the global level", r2.msg);
r2 = await post({ action: "level_set", level: "project", key: "webproj", to: "w-proj@example.com,w2@example.com" });
t(/project webproj -> .*w2@example.com/.test(r2.msg), "set a project (multiple addresses)", r2.msg);
r2 = await post({ action: "level_set", level: "session", key: "sid-web", to: "w-sess@example.com", project: "webproj" });
t(/session sid-web -> w-sess@example.com/.test(r2.msg), "set a session", r2.msg);
r2 = await post({ action: "level_stop", level: "session", key: "sid-web" });
t(/muted/.test(r2.msg), "mute a session from the page", r2.msg);
r2 = await post({ action: "account_save", name: "web-acct", smtp_host: "smtp.example.org", smtp_port: "587", smtp_user: "agentweb@example.org", smtp_pass: "clear-web-secret", imap_host: "imap.example.org", imap_port: "993", imap_user: "agentweb@example.org", imap_pass: "clear-web-secret" });
t(/saved \(password stored in a 0600 file/.test(r2.msg), "create a sending account with its rights", r2.msg);
const rawCfg = fs.readFileSync(CFG, "utf8");
t(!rawCfg.includes("clear-web-secret") && /"passRef": "file:/.test(rawCfg), "password never written into config.json");
const sf = path.join(SB, "secrets", "web-acct.smtp.txt");
t(fs.existsSync(sf) && (fs.statSync(sf).mode & 0o777) === 0o600, "secret in a 0600 file");
r2 = await post({ action: "sender_set", level: "project", key: "webproj", from: "Web Agent <agentweb@example.org>", account: "web-acct" });
t(/sender for project webproj = Web Agent/.test(r2.msg), "per-level sender accepted for an account that holds the rights", r2.msg);
r2 = await post({ action: "sender_set", level: "project", key: "webproj", from: "spoof@example.net", account: "web-acct" });
t(/refuse/.test(r2.msg), "sender of a mailbox we lack rights for -> refused from the page", r2.msg);
const html2 = await (await fetch(`http://127.0.0.1:${PORT}/settings`)).text();
t(!html2.includes("clear-web-secret") && /🔑 file/.test(html2), "the page never reveals the password (only 🔑 file)");

console.log("\n== MCP child environment (pi-web Settings>MCP) ==");

const projDir = path.join(SB, "proj-mcp");
fs.mkdirSync(projDir, { recursive: true });

const runSync = (cfgFile, extra, routeProject = null) => {
  const out = execFileSync(
    process.execPath,
    [
      "-e",
      `const RP=JSON.parse(process.env.PN_TEST_RP);import(${JSON.stringify(path.join(ROOT, "lib/routes.mjs"))}).then(async m=>{const {CONFIG_PATH}=await import(${JSON.stringify(path.join(ROOT, "lib/config.mjs"))});const r=m.syncEnvDefaultsToConfig(CONFIG_PATH);const {resolveRoute}=m;const cfg=JSON.parse(require("fs").readFileSync(CONFIG_PATH,"utf8"));console.log(JSON.stringify({sync:r,route:resolveRoute(cfg,RP,null)}));})`,
    ],
    { cwd: projDir, env: { ...ENV, PI_NOTIFY_CONFIG: cfgFile, PN_TEST_RP: JSON.stringify(routeProject), ...extra }, encoding: "utf8" }
  );
  return JSON.parse(out.trim());
};

// 1) DEFAULT_TO alone = SUGGESTION: nobody is notified (requirement: 'without /notify, nobody')
const CFG2 = path.join(SB, "config2.json");
seedConfig(SB, { secretsDir: path.join(SB, "secrets") });
fs.copyFileSync(path.join(SB, "config.json"), CFG2);
const a = runSync(CFG2, { PI_NOTIFY_DEFAULT_TO: "solo@example.com" });
t(a.sync && a.sync.level === "suggestion" && a.route.notify === false, "env DEFAULT_TO alone notifies nobody (suggestion only)");
const c2a = JSON.parse(fs.readFileSync(CFG2, "utf8"));
t(!c2a.email.projects?.["proj-mcp"], "env alone does NOT create a project rule behind the human's back");

// 2) LEVEL=project = explicit choice in the MCP UI -> project rule enabled + account + sender
const CFG3 = path.join(SB, "config3.json");
fs.copyFileSync(path.join(SB, "config.json"), CFG3);
const b = runSync(CFG3, {
  PI_NOTIFY_LEVEL: "project",
  PI_NOTIFY_DEFAULT_TO: "m1@example.com,m2@example.com",
  PI_NOTIFY_DEFAULT_FROM: "Thesis Agent <agentmcp@example.org>",
  PI_NOTIFY_ACCOUNT: "mcp-acct",
  PI_NOTIFY_SMTP_HOST: "smtp.example.org",
  PI_NOTIFY_SMTP_PORT: "465",
  PI_NOTIFY_SMTP_SECURE: "1",
  PI_NOTIFY_SMTP_USER: "agentmcp@example.org",
  PI_NOTIFY_SMTP_PASS: "env-secret",
  PI_NOTIFY_IMAP_HOST: "imap.example.org",
  PI_NOTIFY_IMAP_USER: "agentmcp@example.org",
  PI_NOTIFY_IMAP_PASS: "env-secret",
}, "proj-mcp");
t(b.sync && b.sync.level === "project" && b.sync.project === "proj-mcp" && b.route.notify === true && b.route.scope === "project", "LEVEL=project (UI choice) enables the project inferred from the MCP child cwd", JSON.stringify(b.sync));
t(b.route.from === "Thesis Agent <agentmcp@example.org>" && !b.route.senderError, "the MCP sender is accepted because the account holds the rights over that mailbox", JSON.stringify({from:b.route.from,err:b.route.senderError}));
const c3 = JSON.parse(fs.readFileSync(CFG3, "utf8"));
const rule = c3.email.projects["proj-mcp"];
t(rule && rule.to.length === 2 && rule.account === "mcp-acct" && rule.from.includes("agentmcp@example.org"), "the project level receives to + from + account", JSON.stringify(rule));
const acc = c3.email.accounts["mcp-acct"];
t(acc && acc.smtp.user === "agentmcp@example.org" && acc.smtp.passRef === "env:PI_NOTIFY_SMTP_PASS" && acc.imap.host === "imap.example.org", "account created with an env: reference (secret stays in the MCP env)", JSON.stringify(acc));
t(!JSON.stringify(c3).includes("env-secret"), "no clear-text secret in config.json");

// 3) LEVEL=global = explicit choice -> global level enabled
const CFG4 = path.join(SB, "config4.json");
fs.copyFileSync(path.join(SB, "config.json"), CFG4);
const c = runSync(CFG4, { PI_NOTIFY_LEVEL: "global", PI_NOTIFY_DEFAULT_TO: "all@example.com" });
t(c.route.notify === true && c.route.scope === "global" && c.route.to[0] === "all@example.com", "LEVEL=global enables the global level (all of Pi)");

// the MCP server must also be reachable through the package bin (`pi-notify-smart mcp`),
// which is what an npm-installed mcp.json will run
{
  const p = spawn(process.execPath, [path.join(ROOT, "cli.mjs"), "mcp"], { env: ENV });
  let out = "";
  p.stdout.on("data", (c) => (out += c));
  p.stderr.on("data", (c) => (out += c));
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  const t0 = Date.now();
  while (!out.includes("psmart_notify") && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 200));
  t(out.includes("psmart_notify"), "`pi-notify-smart mcp` serves the MCP tools over stdio (bin path)", out.slice(0, 160));
  t(/psmart_(ask|pending|get_reply)/.test(out), "every tool carries the pi-notify-smart name", (out.match(/psmart_[a-z_]+/g) || []).join(","));
  p.kill("SIGKILL");
}

// the suites must run from a FRESH CLONE: no suite may read the developer's gitignored
// config.json (it exists only on this laptop and holds real accounts)
{
  const dir = path.join(ROOT, "test");
  const suites = fs.readdirSync(dir).filter((f) => /\.test\.mjs$/.test(f));
  const offenders = suites.filter((f) => {
    const s = fs.readFileSync(path.join(dir, f), "utf8");
    return /ROOT,\s*["']config\.json["']/.test(s) || /homedir\(\)\s*\+\s*["']\/pi-notify-smart\/config\.json/.test(s);
  });
  t(offenders.length === 0, "no suite depends on the developer's config.json", offenders.join(","));
  t(fs.existsSync(path.join(ROOT, "test", "fixtures", "config.base.json")), "the committed fixture exists (CI can run the suite)");
  for (const f of ["global.smtp.txt", "global.imap.txt"]) {
    t(fs.existsSync(path.join(ROOT, "test", "fixtures", "store", f)), `fixture secret ${f} is committed`);
    // git stores the executable bit only, so the committed file cannot be 0600: what must be
    // 0600 is the copy INSIDE the sandbox (and that is what the code reads through file:)
    const sbox = fs.mkdtempSync(path.join(os.tmpdir(), "pn-fixture-"));
    seedConfig(sbox);
    const p = path.join(sbox, "secrets", f);
    t(fs.existsSync(p) && (fs.statSync(p).mode & 0o777) === 0o600, `the seeded copy of ${f} has mode 0600`);
    fs.rmSync(sbox, { recursive: true, force: true });
  }
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", "config.base.json"), "utf8"));
  t(/^file:.*test\/fixtures\/store\//.test(fx.email.passRef) && !fx.email.to.join().includes("gmail"), "the fixture carries fake recipients + fake file: secrets only", fx.email.passRef);
}

srv.kill("SIGTERM");
console.log(`\n== ${ok} ok / ${fail} FAIL (sandbox ${SB}) ==`);
process.exit(fail ? 1 : 0);
