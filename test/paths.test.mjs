// Test des DEUX chemins de reglage non-CLI :
//   1) la page reglages pi-notify (POST /settings) -> niveaux + emetteur + comptes
//   2) l'environnement du child MCP (ce que la page Settings>MCP de pi-web ecrit) -> niveau + compte
// Sandbox complet : config/inbox/state/secrets copies, port different, l'etat reel n'est pas touche.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-paths-"));
const CFG = path.join(SB, "config.json");
fs.copyFileSync(path.join(ROOT, "config.json"), CFG);
const PORT = Number(process.env.PN_TEST_PORT || 8888);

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

console.log("\n== page reglages (POST /settings) ==");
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
t(await wait(), "serveur de reglages demarre sur une port de test");
t(srv.exitCode === null, "le serveur de test est bien vivant (pas un zombie d'une session precedente sur ce port)");

const post = async (body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/settings`, { method: "POST", body: new URLSearchParams(body), redirect: "manual", signal: AbortSignal.timeout(20000) });
  const loc = r.headers.get("location") || "";
  return { status: r.status, msg: decodeURIComponent(decodeURIComponent((/[?&](?:ok|err)=([^&]*)/.exec(loc) || [])[1] || "")) };
};

const pg = await fetch(`http://127.0.0.1:${PORT}/settings`);
const html = await pg.text();
t(/Global \(whole Pi\)/.test(html) && /Sessions \(per-Pi-session opt-in/.test(html) && /type="password"/.test(html), "la page montre les 3 niveaux + les champs mot de passe");

let r2 = await post({ action: "level_set", level: "global", to: "w-global@example.com" });
t(/global -> w-global@example.com/.test(r2.msg), "regler le niveau global", r2.msg);
r2 = await post({ action: "level_set", level: "project", key: "webproj", to: "w-proj@example.com,w2@example.com" });
t(/project webproj -> .*w2@example.com/.test(r2.msg), "regler un projet (multi-adresses)", r2.msg);
r2 = await post({ action: "level_set", level: "session", key: "sid-web", to: "w-sess@example.com", project: "webproj" });
t(/session sid-web -> w-sess@example.com/.test(r2.msg), "regler une session", r2.msg);
r2 = await post({ action: "level_stop", level: "session", key: "sid-web" });
t(/muted/.test(r2.msg), "couper une session depuis la page", r2.msg);
r2 = await post({ action: "account_save", name: "web-acct", smtp_host: "smtp.example.org", smtp_port: "587", smtp_user: "agentweb@example.org", smtp_pass: "clear-web-secret", imap_host: "imap.example.org", imap_port: "993", imap_user: "agentweb@example.org", imap_pass: "clear-web-secret" });
t(/saved \(password stored in a 0600 file/.test(r2.msg), "creer un compte emetteur avec ses droits", r2.msg);
const rawCfg = fs.readFileSync(CFG, "utf8");
t(!rawCfg.includes("clear-web-secret") && /"passRef": "file:/.test(rawCfg), "mot de passe jamais ecrit dans config.json");
const sf = path.join(SB, "secrets", "web-acct.smtp.txt");
t(fs.existsSync(sf) && (fs.statSync(sf).mode & 0o777) === 0o600, "secret dans un fichier 0600");
r2 = await post({ action: "sender_set", level: "project", key: "webproj", from: "Web Agent <agentweb@example.org>", account: "web-acct" });
t(/sender for project webproj = Web Agent/.test(r2.msg), "emetteur par niveau accepte pour un compte qui a les droits", r2.msg);
r2 = await post({ action: "sender_set", level: "project", key: "webproj", from: "spoof@example.net", account: "web-acct" });
t(/refuse/.test(r2.msg), "emetteur d'une boite sans droits -> refuse depuis la page", r2.msg);
const html2 = await (await fetch(`http://127.0.0.1:${PORT}/settings`)).text();
t(!html2.includes("clear-web-secret") && /🔑 file/.test(html2), "la page ne revele jamais le mot de passe (juste 🔑 file)");

console.log("\n== environnement du child MCP (Settings>MCP de pi-web) ==");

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

// 1) DEFAULT_TO seul = SUGGESTION : personne n'est notifie (exigence « sans /notify, personne »)
const CFG2 = path.join(SB, "config2.json");
fs.copyFileSync(path.join(ROOT, "config.json"), CFG2);
const a = runSync(CFG2, { PI_NOTIFY_DEFAULT_TO: "solo@example.com" });
t(a.sync && a.sync.level === "suggestion" && a.route.notify === false, "env DEFAULT_TO seul ne notifie personne (suggestion seule)");
const c2a = JSON.parse(fs.readFileSync(CFG2, "utf8"));
t(!c2a.email.projects?.["proj-mcp"], "env seul ne cree PAS de regle projet derriere le dos de l'humain");

// 2) LEVEL=project = choix explicite dans l'UI MCP -> regle projet activee + compte + emetteur
const CFG3 = path.join(SB, "config3.json");
fs.copyFileSync(path.join(ROOT, "config.json"), CFG3);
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
t(b.sync && b.sync.level === "project" && b.sync.project === "proj-mcp" && b.route.notify === true && b.route.scope === "project", "LEVEL=project (choix UI) active le projet devine depuis le cwd du child MCP", JSON.stringify(b.sync));
t(b.route.from === "Thesis Agent <agentmcp@example.org>" && !b.route.senderError, "l'emetteur MCP est accepte car le compte a les droits de cette boite", JSON.stringify({from:b.route.from,err:b.route.senderError}));
const c3 = JSON.parse(fs.readFileSync(CFG3, "utf8"));
const rule = c3.email.projects["proj-mcp"];
t(rule && rule.to.length === 2 && rule.account === "mcp-acct" && rule.from.includes("agentmcp@example.org"), "le niveau projet recoit to + from + compte", JSON.stringify(rule));
const acc = c3.email.accounts["mcp-acct"];
t(acc && acc.smtp.user === "agentmcp@example.org" && acc.smtp.passRef === "env:PI_NOTIFY_SMTP_PASS" && acc.imap.host === "imap.example.org", "compte cree avec ref env: (secret reste dans l'env MCP)", JSON.stringify(acc));
t(!JSON.stringify(c3).includes("env-secret"), "aucun secret en clair dans config.json");

// 3) LEVEL=global = choix explicite -> niveau global active
const CFG4 = path.join(SB, "config4.json");
fs.copyFileSync(path.join(ROOT, "config.json"), CFG4);
const c = runSync(CFG4, { PI_NOTIFY_LEVEL: "global", PI_NOTIFY_DEFAULT_TO: "all@example.com" });
t(c.route.notify === true && c.route.scope === "global" && c.route.to[0] === "all@example.com", "LEVEL=global active le niveau global (tout Pi)");

srv.kill("SIGTERM");
console.log(`\n== ${ok} ok / ${fail} FAIL (sandbox ${SB}) ==`);
process.exit(fail ? 1 : 0);
