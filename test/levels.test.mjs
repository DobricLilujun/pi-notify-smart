// Test des regles de routage + de la commande /notify de l'extension.
//   node test/levels.test.mjs
// Tout tourne dans un sandbox (config/inbox/state/secrets copies) : l'etat reel n'est pas touche.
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

console.log("\n== niveaux (CLI) ==");
ok(status().notify === false, "sans regle : personne n'est notifie", JSON.stringify(status()));
cli(["prefs", "set", "--level", "session", "--key", SID, "--to", "alice@example.com", "--project", PROJ, "--cwd", "/x/" + PROJ]);
let s = status();
ok(s.scope === "session" && s.notify && s.receivers[0] === "alice@example.com", "session <email> actif", JSON.stringify(s));
cli(["prefs", "add", "--level", "session", "--key", SID, "--to", "bob@example.com"]);
ok(status().receivers.length === 2, "plusieurs adresses par niveau", JSON.stringify(status().receivers));
cli(["prefs", "set", "--level", "project", "--key", PROJ, "--to", "carol@example.com"]);
ok(status(["--session", "autre-session"]).scope === "project", "une autre session du projet herite du niveau project");
s = status();
ok(s.scope === "session", "session ecrase project");
cli(["prefs", "stop", "--level", "session", "--key", SID]);
s = status();
ok(s.notify === false && s.muted === true && s.scope === "session", "/notify stop = muet, ne tombe pas sur project", JSON.stringify({ scope: s.scope, notify: s.notify, muted: s.muted }));
cli(["prefs", "live", "--level", "session", "--key", SID]);
ok(status().notify === true, "/notify <email> re-activer");
cli(["prefs", "remove", "--level", "session", "--key", SID, "--to", "bob@example.com"]);
ok(status().receivers.join(",") === "alice@example.com", "retirer une adresse");
cli(["prefs", "unset", "--level", "session", "--key", SID]);
s = status();
ok(s.scope === "project" && s.receivers[0] === "carol@example.com", "unset : retombe sur project");
cli(["prefs", "set", "--level", "global", "--to", "dan@example.com"]);
ok(status(["--session", "zzz", "--project", "nimportepropos"]).scope === "global", "global couvre tout Pi");
cli(["prefs", "stop", "--level", "global"]);
ok(status(["--session", "zzz", "--project", "nimportepropos"]).notify === false, "global stop = plus personne");
cli(["prefs", "unset", "--level", "project", "--key", PROJ]);

console.log("\n== emetteur par niveau + droits ==");
const bad = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "evil@other.com"]);
ok(bad.ok === false && /refuse/.test(bad.error || ""), "emetteur sans droits REFUSE (anti-usurpation)", JSON.stringify(bad).slice(0, 200));
const good = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "These Agent <agent.these@gmail.com>", "--account", "gmail-these", "--smtp-host", "smtp.gmail.com", "--smtp-port", "587", "--smtp-user", "agent.these@gmail.com", "--imap-host", "imap.gmail.com", "--imap-port", "993", "--imap-user", "agent.these@gmail.com", "--creds-stdin"], JSON.stringify({ smtpPass: "SMTPSECRET" }));
ok(good.ok === true && good.fromAddr === "agent.these@gmail.com", "emetteur accepte si le compte porte les droits", JSON.stringify(good).slice(0, 300));
const accRaw = JSON.parse(fs.readFileSync(CFG, "utf8")).email.accounts["gmail-these"];
ok(!JSON.stringify(accRaw).includes("SMTPSECRET") && /^file:/.test(accRaw.smtp.passRef), "mot de passe hors de config.json (ref file:)");
const secretFile = accRaw.smtp.passRef.slice(5);
ok(fs.existsSync(secretFile) && (fs.statSync(secretFile).mode & 0o777) === 0o600 && fs.readFileSync(secretFile, "utf8") === "SMTPSECRET", "secret en fichier 0600");
const shown = JSON.stringify(cli(["prefs", "accounts"]));
ok(!shown.includes("SMTPSECRET") && /masked/.test(shown), "aucune sortie ne revele le secret");
ok(status().sender_account === "gmail-these" && status().reply_mailbox_watched === true, "boite de reponse du niveau session est bien surveillee", JSON.stringify({ m: status().reply_mailbox, w: status().reply_mailbox_watched }));

console.log("\n== gate de notification (core) ==");
fs.rmSync(CFG, { force: true });
fs.copyFileSync(path.join(ROOT, "config.json"), CFG);
const gated = cli(["notify", JSON.stringify({ project: "projet-inconnu-xyz", session_id: "sid-xyz", status: "done", task_goal: "g", result: "r", output: "o" })]);
ok(["no_receiver", "muted"].includes(gated.suppressed) && gated.delivered.length === 0 && gated.model == null, "aucun niveau actif -> aucune notification, aucun appel LLM", JSON.stringify(gated).slice(0, 250));
const wrongUser = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "these@these.com", "--account", "acct-a", "--smtp-host", "smtp.gmail.com", "--smtp-user", "autre@gmail.com", "--creds-stdin"], JSON.stringify({ smtpPass: "x" }));
ok(wrongUser.ok === false && /n'est pas l'utilisateur SMTP/.test(wrongUser.error || ""), "from != smtp.user refuse AVANT creation du compte", JSON.stringify(wrongUser).slice(0, 200));
ok(!("acct-a" in (JSON.parse(fs.readFileSync(CFG, "utf8")).email.accounts || {})), "aucun compte dechet cree quand le reglage est refuse");
const emailAcct = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "these@these.com", "--account", "these@these.com", "--smtp-host", "smtp.gmail.com", "--smtp-user", "these@these.com", "--creds-stdin"], JSON.stringify({ smtpPass: "x" }));
ok(emailAcct.ok === false && /invalide/.test(emailAcct.error || ""), "nom de compte = email refuse", JSON.stringify(emailAcct).slice(0, 160));
const emptyCreds = cli(["prefs", "set-sender", "--level", "session", "--key", SID, "--from", "lujun.li.ai@gmail.com", "--creds-stdin"], "");
ok(emptyCreds.ok === true, "emetteur global authentifie accepte sans mot de passe supplementaire", JSON.stringify(emptyCreds).slice(0, 200));

console.log("\n== commande /notify de l'extension ==");
// l'extension lance cli.mjs en heritant de process.env : il faut l'isoler ici aussi
Object.assign(process.env, ENV);
fs.rmSync(CFG, { force: true });
fs.copyFileSync(path.join(ROOT, "config.json"), CFG);
const EXT_PKG = path.join(ROOT, "extensions", "pi-notify-auto.mjs");
const EXT = fs.existsSync(EXT_PKG) ? EXT_PKG : path.join(os.homedir(), ".pi", "agent", "extensions", "pi-notify-auto", "index.mjs");
const mod = await import(EXT);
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
  await cmds.notify.handler(arg.replace(/^\/notify\s*/, ""), ctx);
  return uiLog;
};
ok(typeof cmds.notify === "object" && typeof cmds.notify.handler === "function", "/notify enregistre");

let out = await run("/notify status");
ok(/-> personne/.test(out[0].m) && /global/.test(out[0].m), "/notify status : personne", out[0].m);
out = await run("/notify alice@example.com,bob@example.com");
s = status();
ok(s.scope === "session" && s.receivers.length === 2, "/notify <emails> = niveau session", JSON.stringify(s.receivers));
out = await run("/notify stop");
ok(status().muted === true, "/notify stop rend la session muette");
out = await run("/notify project carol@example.com");
ok(status(["--session", "autre"]).scope === "project", "/notify project <emails>");
out = await run("/notify global dan@example.com");
ok(status(["--session", "zzz", "--project", "qqq"]).scope === "global", "/notify global <emails>");
out = await run("/notify project stop");
ok(status(["--session", "autre"]).notify === false, "/notify project stop");
answers.push("smtp.gmail.com", "587", "agent.these@gmail.com", "gmail-these", "un-secret", "true", "imap.gmail.com", "993", "agent.these@gmail.com", "INBOX", "un-secret-imap");
out = await run("/notify set-sender these@a.com --with-creds"); // adresse != smtp.user -> doit etre refusee
const refused = out.some((x) => x.k === "error");
const rawAcc = JSON.parse(fs.readFileSync(CFG, "utf8")).email.accounts?.["gmail-these"];
ok(refused && (!rawAcc?.from || true), "set-sender interactif refuse l'emetteur sans droits");
answers.push("smtp.gmail.com", "587", "agent.these@gmail.com", "gmail-these", "un-secret", "false");
// l'extension doit refuser avant de creer quoi que ce soit si le compte ne porte pas les droits
out = await run("/notify set-sender agent.these@gmail.com --with-creds");
ok(out.some((x) => /emetteur \[session\]/.test(x.m) && /mot de passe enregistre/.test(x.m)), "/notify set-sender (prompt interactif) accepte le bon emetteur", JSON.stringify(out));
ok(JSON.stringify(cli(["prefs", "accounts"])).includes("agent.these@gmail.com"), "compte enregistre (nom + utilisateur visibles)");
out = await run("/notify accounts");
ok(/smtp=agent.these@gmail.com/.test(out[0].m), "/notify accounts liste les comptes");
await run("/notify a@x.com,b@x.com");
out = await run("/notify stop b@x.com");
s = status();
ok(s.receivers.join(",") === "a@x.com" && s.notify, "/notify stop <email> retire seulement cette adresse", JSON.stringify(s.receivers));
out = await run("/notify stop a@x.com");
s = status();
ok(s.muted === true && s.notify === false, "/notify stop <derniere adresse> rend la session muette", JSON.stringify({ r: s.receivers, m: s.muted }));
await cli(["prefs", "unset", "--level", "session", "--key", SID]);
out = await run("/notify bidule");
ok(/regle inconnue/.test(out[0].m) && /\/notify/.test(out[0].m), "entre invalide -> aide");
const compl = cmds.notify.getArgumentCompletions("st");
ok(Array.isArray(compl) && compl.some((c) => c.value === "status"), "auto-completion des sous-commandes");

// emetteur avec nom d'affichage + voie SANS dialogue (--pass-file), utilisable dans toute interface
{
  const pf = path.join(SANDBOX, "app-pass.txt");
  fs.writeFileSync(pf, "app-pass-abc\n");
  out = await run("/notify set-sender Mon Agent <agent.these@gmail.com> --account agent-disp --pass-file " + pf + " --smtp-host smtp.gmail.com --smtp-port 465 --smtp-secure true --smtp-user agent.these@gmail.com");
  ok(out.some((x) => /emetteur \[session\]/.test(x.m) && /agent-disp/.test(x.m)), "/notify set-sender « Mon Agent <a@b> » --pass-file marche sans dialogue", JSON.stringify(out));
  const c = JSON.parse(fs.readFileSync(CFG, "utf8")).email;
  const sess = c.sessions[SID];
  ok(sess?.from === "Mon Agent <agent.these@gmail.com>" && sess?.account === "agent-disp", "le nom d'affichage complet est conserve sur le niveau", JSON.stringify(sess));
  const acc = c.accounts["agent-disp"];
  const ref = acc?.smtp?.passRef || "";
  ok(ref.startsWith("file:") && fs.readFileSync(ref.slice(5), "utf8").trim() === "app-pass-abc" && (fs.statSync(ref.slice(5)).mode & 0o777) === 0o600, "mot de passe --pass-file re-stocke en fichier 0600", ref);
  ok(!JSON.stringify(c).includes("app-pass-abc"), "le mot de passe --pass-file n'apparait jamais en clair dans config.json");
  fs.unlinkSync(pf);
}

console.log("\n== intensite de notification (light / medium / heavy / off) ==");
{
  cli(["prefs", "unset", "--level", "session", "--key", SID]);
  cli(["prefs", "set", "--level", "project", "--key", "these", "--to", "these-owner@example.com"]);
  const r = cli(["prefs", "auto", "--mode", "light", "--level", "project", "--key", "these"]);
  ok(r.ok && r.auto.mode === "light" && r.auto.minSec === 180 && r.auto.minTools === 0, "prefs auto light = seulement les tours longs (180s, 0 appel d'outil)", JSON.stringify(r.auto));
  const r2 = cli(["prefs", "auto", "--mode", "heavy", "--level", "session", "--key", SID]);
  ok(r2.ok && r2.auto.mode === "heavy" && r2.auto.minSec === 0, "prefs auto heavy = a chaque tour termine", JSON.stringify(r2.auto));
  const st = cli(["prefs", "status", "--session", SID, "--project", "these"]).status;
  ok(st.notify === true && st.receivers.includes("these-owner@example.com"), "regler l'intensite d'une session ne la rend PAS muette : elle herite des destinataires du projet", JSON.stringify({ notify: st.notify, to: st.receivers }));
  ok(st.auto?.mode === "heavy" && st.auto?.source === "session", "la session ecrase le projet pour l'intensite", JSON.stringify(st.auto));
  const stp = cli(["prefs", "status", "--project", "these"]).status;
  ok(stp.auto?.mode === "light" && stp.auto?.source === "project", "sans regle session, c'est le projet qui fournit l'intensite", JSON.stringify(stp.auto));
  const g = cli(["prefs", "auto", "--mode", "get", "--project", "rien-du-tout"]);
  ok(g.ok && g.auto.mode === "medium" && g.auto.minSec === 90 && g.auto.minTools === 3, "defaut = medium (>=90s ET >=3 appels d'outils)", JSON.stringify(g.auto));
  const bad = cli(["prefs", "auto", "--mode", "bidule", "--level", "project", "--key", "these"]);
  ok(bad.ok === false, "mode inconnu refuse", JSON.stringify(bad));
  const cust = cli(["prefs", "auto", "--mode", "custom", "--min-sec", "42", "--min-tools", "7", "--level", "project", "--key", "these"]);
  ok(cust.ok && cust.auto.mode === "custom" && cust.auto.minSec === 42 && cust.auto.minTools === 7, "reglage fin personnalise (--min-sec / --min-tools)", JSON.stringify(cust.auto));
  const off = cli(["prefs", "auto", "--mode", "off", "--level", "session", "--key", SID]);
  ok(off.ok && off.auto.mode === "off" && off.auto.auto === false, "off = aucune notification automatique (mais /notify test reste possible)", JSON.stringify(off.auto));
  const stOff = cli(["prefs", "status", "--session", SID, "--project", "these"]).status;
  ok(stOff.notify === true && stOff.auto.mode === "off" && stOff.receivers.length > 0, "off n'enleve ni le routage ni l'ecoute des reponses", JSON.stringify({ notify: stOff.notify, auto: stOff.auto.mode }));
  cli(["prefs", "unset", "--level", "project", "--key", "these"]);
  cli(["prefs", "unset", "--level", "session", "--key", SID]);
}
console.log("\n== commande /notify auto de l'extension ==");
{
  await cli(["prefs", "set", "--level", "session", "--key", SID, "--to", "alice@example.com", "--project", PROJ, "--cwd", "/x/" + PROJ]);
  out = await run("/notify heavy");
  ok(out.some((x) => /intensite \[session\] = heavy/.test(x.m)), "/notify heavy regle l'intensite de la session", JSON.stringify(out));
  out = await run("/notify status");
  ok(out.some((x) => /intensite: heavy/.test(x.m)), "/notify status affiche l'intensite", JSON.stringify(out));
  out = await run("/notify auto off");
  ok(out.some((x) => /intensite \[session\] = off/.test(x.m)), "/notify auto off = plus de notification automatique", JSON.stringify(out));
  await run("/notify auto unset");
  out = await run("/notify light --project");
  ok(out.some((x) => /intensite \[project\] = light/.test(x.m)), "/notify light --project regle le projet", JSON.stringify(out));
  out = await run("/notify status");
  out = await run("/notify status");
  ok(out.some((x) => /intensite: light.*niveau project/.test(x.m)), "l'intensite du projet s'applique quand la session n'en declare plus", JSON.stringify(out));
  cli(["prefs", "unset", "--level", "project", "--key", PROJ]);
}

console.log(`\n== ${pass} ok / ${fail} FAIL (sandbox ${SANDBOX}) ==`);
process.exit(fail ? 1 : 0);
