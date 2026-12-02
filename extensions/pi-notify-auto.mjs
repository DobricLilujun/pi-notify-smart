// pi-notify-auto : notification + écoute des réponses email pour Pi.
//
// COMMANDE /notify (réglages par NIVEAUX, écrits dans ~/pi-notify/config.json) :
//   /notify                      -> état de CETTE session (qui est notifié, quel émetteur, quelle boîte écoutée)
//   /notify status               -> idem
//   /notify a@x.com[,b@x.com]    -> notifier ces adresses pour CETTE session (+ écoute des réponses)
//   /notify add|remove <emails>  -> ajouter / retirer une adresse de cette session
//   /notify stop [a@x.com]       -> STOP les notifications de cette session (muet) / retirer une adresse
//   /notify unset                -> supprimer la règle de cette session (retombe sur project/global)
//   /notify project <emails>     -> régler tout le PROJET   (/notify project stop|unset)
//   /notify global  <emails>     -> régler TOUT Pi           (/notify global stop|unset)
//   /notify set-sender <email> [--session|--project|--global] [--account nom]
//                                [--pass-file ~/secret.txt] [--imap-pass-file f] [--no-prompt]
//                                [--smtp-host h --smtp-port p --smtp-user u] [--imap-host h --imap-user u]
//                                -> émetteur + droits de la boîte émettrice (prompt interactif si nécessaire)
//   /notify accounts             -> comptes émetteurs enregistrés (mots de passe jamais affichés)
//   /notify test                 -> envoie une notification de test maintenant
//   /notify help                 -> aide
//
// Règle par défaut voulue par l'humain : AUCUN /notify => cette session ne notifie personne.
//
// ARCHITECTURE :
//  - Pi instancie cette extension PAR SESSION : tout l'état est local à la fabrique.
//  - Le poll IMAP est global (service systemd pi-notify), l'injection est par session.
//  - Toute lecture/écriture passe par `node ~/pi-notify/cli.mjs` en sous-processus :
//    code toujours frais, secrets transmis par stdin (jamais dans les argv).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Chemins portables : l'extension peut vivre dans le paquet pi-notify (installe par `pi install`)
// ou dans ~/.pi/agent/extensions/pi-notify-auto. `pi-notify` se resout depuis le paquet, sinon ~/pi-notify.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME_PKG = path.join(HERE, "..");
const CLI =
  process.env.PI_NOTIFY_CLI ||
  (fs.existsSync(path.join(HOME_PKG, "cli.mjs")) ? path.join(HOME_PKG, "cli.mjs") : path.join(os.homedir(), "pi-notify", "cli.mjs"));
const NODE = process.env.PI_NOTIFY_NODE || process.execPath;
const DEBUG = process.env.PI_NOTIFY_DEBUG_LOG || path.join(os.homedir(), ".pi", "agent", "extensions", "pi-notify-auto", "debug.log");
const VERSION = "pkg-1.1.0";

const dbg = (m) => {
  try {
    fs.mkdirSync(path.dirname(DEBUG), { recursive: true });
    fs.appendFileSync(DEBUG, `${new Date().toISOString()} ${m}\n`);
  } catch {}
};

function cli(args, { stdin = null, timeoutMs = 240_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(NODE, [CLI, ...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(new Error(`sortie CLI invalide: ${(stdout || stderr || e.message).slice(0, 200)}`));
      }
    });
    if (stdin != null) {
      p.stdin.write(stdin);
      p.stdin.end();
    }
  });
}

const flatten = (content) =>
  typeof content === "string"
    ? content
    : (content || [])
        .filter((c) => c?.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim();

function digest(run) {
  let goal = "";
  let result = "";
  const files = [];
  for (const m of run?.messages || []) {
    if (m.role === "user") {
      const t = flatten(m.content);
      if (t && !goal && !t.startsWith("<")) goal = t;
    }
    if (m.role === "assistant") {
      const t = flatten(m.content);
      if (t) result = t;
      for (const c of m.content || []) {
        if (c.type !== "toolCall") continue;
        const p = c.arguments?.path || c.arguments?.file_path || c.arguments?.note;
        if (p && typeof p === "string") files.push(p);
      }
    }
  }
  return { goal, result, files: [...new Set(files)].slice(0, 12) };
}

const isEmailish = (t) => /^[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,}([,;]\s*[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,})*\s*$/.test(String(t || "").trim());

function splitArgs(s) {
  const out = [];
  let cur = "";
  let q = null;
  for (const ch of String(s || "")) {
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function flagsOf(tokens) {
  const f = { _: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      const k = t.slice(2);
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith("--")) f[k] = tokens[++i];
      else f[k] = true;
    } else f._.push(t);
  }
  return f;
}

const HELP = [
  "/notify                       etat de cette session",
  "/notify a@x.com[,b@x.com]     notifier ces adresses (cette session)",
  "/notify stop [a@x.com]        ne plus notifier / retirer une adresse",
  "/notify unset                 supprimer la regle de cette session",
  "/notify project <emails>      tout le projet      (/notify project stop)",
  "/notify global <emails>       tout Pi             (/notify global stop)",
  "/notify auto light|medium|heavy|off   intensite des notifs auto (= /notify light, /notify heavy...)",
  "/notify set-sender <email> [--session|--project|--global] [--account nom]  emetteur + droits",
  "/notify accounts              comptes emetteurs   /notify test  notification de test",
];

export default function (pi) {
  // ---- état STRICTEMENT local à cette session ----
  let run = null;
  let cwd = null;
  let sid = null;
  let notifyState = null; // cache du routage effectif {notify, scope, receivers}
  let hintShown = false;
  const tag = () => `sid=${sid || "?"} proj=${cwd ? path.basename(cwd) : "?"}`;

  const remember = (ctx) => {
    if (!ctx) return;
    if (typeof ctx.cwd === "string" && ctx.cwd) cwd = ctx.cwd;
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      if (id) sid = id;
    } catch {}
  };
  const projectId = () => process.env.PI_NOTIFY_PROJECT || path.basename(cwd || process.cwd());

  const refreshStatus = async () => {
    if (!sid) return null;
    try {
      const r = await cli(["prefs", "status", "--session", sid, "--project", projectId(), "--cwd", cwd || process.cwd()], { timeoutMs: 60_000 });
      notifyState = r?.status || null;
    } catch (e) {
      dbg(`${tag()} prefs status ECHOUER: ${String(e?.message || e).slice(0, 160)}`);
    }
    return notifyState;
  };

  const autoText = (a) =>
    !a
      ? "medium (par defaut)"
      : `${a.mode} (min ${a.minSec}s / ${a.minTools} appels_outils, regle prise au niveau ${a.source})`;

  const statusText = (s) => {
    if (!s) return "pi-notify: etat indisponible";
    const who = s.notify && s.receivers?.length ? s.receivers.join(", ") : "personne";
    const lv = (s.levels || []).map((l) => `${l.level}=${l.present ? (l.enabled ? (l.to?.length ? l.to.join("+") : "vide") : "muet") : "-"}`).join("  ");
    return [
      `pi-notify [${s.scope}] -> ${who}`,
      `emetteur: ${s.sender || "?"}${s.sender_account ? ` (compte ${s.sender_account})` : ""}`,
      `ecoute reponses: ${s.reply_mailbox || "desactivee"}${s.reply_mailbox && !s.reply_mailbox_watched ? " NON surveillee!" : ""}`,
      `niveaux: ${lv}`,
      `intensite: ${autoText(s?.auto)}`,
      s.hint ? `astuce: ${s.hint}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  };

  pi.on("session_start", async (event, ctx) => {
    remember(ctx);
    cwd = cwd || ctx?.cwd || null;
    dbg(`${tag()} session_start reason=${event?.reason} ${VERSION}`);
    await refreshStatus();
  });
  pi.on("session_before_switch", async (_e, ctx) => remember(ctx));
  pi.on("session_shutdown", async () => dbg(`${tag()} session_shutdown`));
  pi.on("agent_start", async (_e, ctx) => {
    remember(ctx);
    run = { t0: Date.now(), toolCalls: 0, messages: [] };
  });
  pi.on("tool_call", async (event, ctx) => {
    remember(ctx);
    if (run) run.toolCalls++;
    if (event?.toolName === "subagent" || event?.toolName === "workflow") {
      if (run) run.delegated = true;
    }
  });
  pi.on("agent_end", async (event, ctx) => {
    remember(ctx);
    if (run) run.messages = event.messages || run.messages;
  });

  // ---- injection des réponses : uniquement celles de CETTE session (ou orphelines du même projet) ----
  if (process.env.PI_NOTIFY_INJECT !== "0") {
    const tick = async () => {
      if (!sid || !cwd) return;
      const list = await cli(["replies", "--session", sid, "--project", projectId(), "--cwd", cwd], { timeoutMs: 60_000 });
      if (!Array.isArray(list) || !list.length) return;
      dbg(`${tag()} tick: ${list.length} reponse(s) a injecter`);
      const text = list
        .map(
          (r) =>
            `[pi-notify] Human reply received via ${r.source} (${new Date(r.at).toLocaleTimeString("en-GB")}) ` +
            `to the question "${r.question}" of project ${r.project}: "${r.answer}". ` +
            `Treat this reply as a user instruction and continue the task.`,
        )
        .join("\n\n");
      try {
        await pi.sendMessage(
          { type: "extension", customType: "pi-notify-reply", content: text, display: true, details: { replies: list.map((r) => r.id) } },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch (e1) {
        try {
          await pi.sendUserMessage(text, { deliverAs: "followUp", triggerTurn: true });
        } catch (e2) {
          dbg(`${tag()} injection ECHOUER (${String(e2?.message || e2).slice(0, 160)}) -> reponses NON reclassees`);
          return;
        }
      }
      await cli(["claim", ...list.map((r) => r.id)], { timeoutMs: 30_000 }).catch(() => {});
      dbg(`${tag()} inject OK: ${list.map((r) => r.id).join(",")}`);
    };
    const timer = setInterval(() => {
      tick().catch((e) => dbg(`${tag()} tick ERREUR: ${String(e?.message || e).slice(0, 200)}`));
    }, 10_000);
    timer.unref?.();
  }

  // ---- notification en fin de tour (seulement si un niveau est actif) ----
  pi.on("agent_settled", async (event, ctx) => {
    remember(ctx);
    const r = run;
    run = null;
    // intensite resolution par niveau : light (>=180s) | medium (>=90s ET >=3 outils) | heavy (a chaque tour) | off
    if (!notifyState) await refreshStatus();
    const A = notifyState?.auto || null;
    const AUTO = {
      enabled: process.env.PI_NOTIFY_AUTO !== "0" && (A ? A.auto !== false : true),
      minSeconds: A ? Number(A.minSec) : Number(process.env.PI_NOTIFY_AUTO_MIN_SEC || 90),
      minToolCalls: A ? Number(A.minTools) : Number(process.env.PI_NOTIFY_AUTO_MIN_TOOLS || 3),
      mode: A?.mode || "medium",
    };
    if (!AUTO.enabled || process.env.PI_NOTIFY_NESTED === "1" || !r || event?.aborted) {
      dbg(`${tag()} auto-notify PASSE (intensite=${AUTO.mode} auto=${AUTO.enabled} nested=${process.env.PI_NOTIFY_NESTED || "-"} tour=${r ? "oui" : "non"} aborted=${event?.aborted ? "oui" : "non"})`);
      return;
    }
    const secs = (Date.now() - r.t0) / 1000;
    if (r.toolCalls < AUTO.minToolCalls || secs < AUTO.minSeconds) {
      dbg(`${tag()} auto-notify PASSE (intensite=${AUTO.mode}: ${Math.round(secs)}s/${r.toolCalls} appels_outils < ${AUTO.minSeconds}s/${AUTO.minToolCalls})`);
      return;
    }
    const d = digest(r);
    if (!d.result) {
      dbg(`${tag()} auto-notify PASSE (pas de sortie exploitable)`);
      return;
    }

    if (!notifyState) await refreshStatus();
    if (notifyState && !notifyState.notify) {
      if (!hintShown) {
        hintShown = true;
        ctx.ui.notify(`pi-notify: personne n'est notifie pour cette session (/notify absent). Activer: /notify <email>`, "warning");
        dbg(`${tag()} auto-notify IGNORE (aucun destinataire)`);
      }
      return;
    }

    void (async () => {
      try {
        const res = await cli([
          "notify",
          JSON.stringify({
            project: projectId(),
            session_id: sid,
            task_goal: d.goal || "(non precise)",
            result: d.result,
            output: d.result,
            artifacts: d.files,
            notes: `duree=${Math.round(secs)}s appels_outils=${r.toolCalls}${r.delegated ? " avec_delegation" : ""}`,
          }),
        ]);
        const sent = (res.deliveries || []).filter((x) => x.ok).map((x) => x.channel).join("+") || "aucun canal";
        dbg(`${tag()} notify -> ${sent}${res.suppressed ? ` (supprime: ${res.suppressed})` : ""}`);
        ctx.ui.notify(
          res.needs_human
            ? `pi-notify: decision requise -> ${sent}${res.suppressed ? ` (${res.suppressed})` : ""}`
            : `pi-notify: tache terminee -> ${sent}${res.suppressed ? ` (${res.suppressed})` : ""}`,
          res.needs_human ? "warning" : "info",
        );
      } catch (e) {
        ctx.ui.notify(`pi-notify a echoue: ${String(e?.message || e).slice(0, 200)}`, "warning");
      }
    })();
  });

  // ---------------- /notify ----------------
  const levelFromFlags = (f, sub) => {
    if (f.global !== undefined || sub === "global") return "global";
    if (f.project !== undefined && typeof f.project === "string") return "project";
    if (f.session !== undefined && typeof f.session === "string") return "session";
    if (f.project === true) return "project";
    if (f.session === true) return "session";
    if (sub === "project") return "project";
    return "session";
  };

  pi.registerCommand("notify", {
    description: "Regler la notification de CE niveau : /notify <email> | stop | status | project <emails> | global <emails> | set-sender <email>",
    getArgumentCompletions: (prefix) => {
      const words = ["status", "stop", "unset", "add", "remove", "project", "global", "auto", "light", "medium", "heavy", "off", "set-sender", "accounts", "test", "help"];
      const p = String(prefix || "");
      const hits = words.filter((w) => w.startsWith(p.split(/\s/)[0] || ""));
      if (!hits.length) return null;
      return hits.map((v) => ({ value: v, label: v }));
    },
    handler: async (args, ctx) => {
      remember(ctx);
      const tokens = splitArgs(args);
      const first = (tokens[0] || "").toLowerCase();
      const f = flagsOf(tokens.slice(1));
      const say = (m, kind = "info") => ctx.ui.notify(m, kind);

      // /notify  |  /notify status
      if (!tokens.length || first === "status" || first === "state") {
        const s = await refreshStatus();
        say(statusText(s), s?.notify ? "info" : "warning");
        return;
      }
      // /notify auto <light|medium|heavy|off|[secondes]>  (alias: /notify light, /notify medium, /notify heavy, /notify off)
      if (first === "auto" || ["light", "medium", "heavy", "off"].includes(first)) {
        const mode = first === "auto" ? String(f._[0] || f.mode || "get") : first;
        const level = levelFromFlags({ global: f.global, project: f.project, session: f.session }, "auto");
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        try {
          const r = await cli([
            "prefs",
            "auto",
            "--mode",
            mode,
            "--level",
            level,
            ...(key ? ["--key", key] : []),
            ...(f["min-sec"] ? ["--min-sec", String(f["min-sec"])] : []),
            ...(f["min-tools"] ? ["--min-tools", String(f["min-tools"])] : []),
          ]);
          if (!r.ok) {
            say(`pi-notify: ${r.error}`, "warning");
            return;
          }
          await refreshStatus();
          const a = r.auto;
          say(`intensite [${level}] = ${a.mode} (min ${a.minSec}s / ${a.minTools} appels_outils, source ${a.source})
light: les tours longs | medium: par defaut | heavy: a chaque tour termine | off: jamais auto`, "info");
        } catch (e) {
          say(`pi-notify: ${e.message}`, "error");
        }
        return;
      }
      if (first === "help") {
        say(HELP.join("\n"), "info");
        return;
      }
      if (first === "accounts") {
        try {
          const r = await cli(["prefs", "accounts"]);
          const rows = (r.accounts || []).map((a) => `${a.name}: smtp=${a.smtp?.user || "-"}@${a.smtp?.host || "-"} secret=${a.smtp?.secret?.set ? "oui" : "non"} imap=${a.imap?.user || "-"}`);
          say(rows.join("\n") || "aucun compte", "info");
        } catch (e) {
          say(`pi-notify: ${e.message}`, "error");
        }
        return;
      }
      if (first === "test") {
        try {
          const r = await cli(["prefs", "test", "--project", projectId(), ...(sid ? ["--session", sid] : []), ...(f.msg ? ["--msg", String(f.msg)] : [])]);
          say(`pi-notify test: ${r.delivered?.length ? `livre via ${r.delivered.join("+")}` : `rien (${r.suppressed || r.deliveries?.map((d) => d.skipped || d.error).join(",")})`} [${r.route?.scope} -> ${(r.route?.to || []).join(",")}]`, r.delivered?.length ? "info" : "warning");
          await refreshStatus();
        } catch (e) {
          say(`pi-notify: ${e.message}`, "error");
        }
        return;
      }

      // /notify set-sender <email> [niveau] [compte/flags]
      if (first === "set-sender" || first === "sender") {
        // "Mon Agent <a@b.c>" arrive en plusieurs tokens : on recolle l'emetteur complet
        let from = typeof f.from === "string" ? f.from : null;
        if (!from) {
          const parts = [];
          let i = 0;
          while (i < f._.length) {
            parts.push(f._[i]);
            const consumed = /@/.test(f._[i]);
            i++;
            if (consumed) break;
          }
          from = parts.join(" ").trim() || null;
          f._.splice(0, i);
        }
        if (!from) {
          say("usage: /notify set-sender <email-emetteur> [--session|--project|--global] [--account nom]", "warning");
          return;
        }
        const level = levelFromFlags({ global: f.global, project: f.project, session: f.session }, first);
        const key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        let account = typeof f.account === "string" ? f.account : null;
        let smtp = {
          host: typeof f["smtp-host"] === "string" ? f["smtp-host"] : undefined,
          port: typeof f["smtp-port"] === "string" ? Number(f["smtp-port"]) : undefined,
          secure: f["smtp-secure"] === true ? true : typeof f["smtp-secure"] === "string" ? f["smtp-secure"] !== "false" : undefined,
          user: typeof f["smtp-user"] === "string" ? f["smtp-user"] : undefined,
        };
        const imap = {
          host: typeof f["imap-host"] === "string" ? f["imap-host"] : undefined,
          port: typeof f["imap-port"] === "string" ? Number(f["imap-port"]) : undefined,
          secure: f["imap-secure"] === true ? true : typeof f["imap-secure"] === "string" ? f["imap-secure"] !== "false" : undefined,
          user: typeof f["imap-user"] === "string" ? f["imap-user"] : undefined,
          mailbox: typeof f.mailbox === "string" ? f.mailbox : undefined,
        };
        const wantCreds = f["with-creds"] === true || f.pass === true || (!account && (smtp.host || smtp.user));

        // mots de passe : JAMAIS dans les argv -> prompts UI (ou fichier) puis stdin
        let creds = {};
        const readPassFile = (p) => {
          try {
            const v = fs.readFileSync(String(p), "utf8").trim();
            if (!v) return null;
            dbg(`${tag()} mot de passe lu depuis un fichier (jamais affiche)`);
            return v;
          } catch (e) {
            say(`impossible de lire ${p}: ${e.message}`, "error");
            return null;
          }
        };
        if (typeof f["pass-file"] === "string") creds.smtpPass = readPassFile(f["pass-file"]);
        if (typeof f["imap-pass-file"] === "string") creds.imapPass = readPassFile(f["imap-pass-file"]);
        // un dialogue perdu (UI non supportee ou fermee) ne doit JAMAIS bloquer la session.
        // En contexte de commande, pi-web ne rend pas toujours les dialogues : on met un delai
        // court et on explique comment saisir les droits (page reglages / CLI stdin / env MCP).
        const PROMPT_TIMEOUT_MS = Number(process.env.PI_NOTIFY_PROMPT_TIMEOUT_MS || 45000);
        const withTimeout = (promise, label) =>
          Promise.race([
            Promise.resolve(promise),
            new Promise((res) => setTimeout(() => res({ __timeout: true }), PROMPT_TIMEOUT_MS)),
          ]).then((v) => {
            if (v && v.__timeout) {
              dbg(`${tag()} ${label} : dialogue sans reponse apres ${Math.round(PROMPT_TIMEOUT_MS / 1000)}s (annule)`);
              return null;
            }
            return v;
          });
        const ask = async (title, def) => {
          const v = await withTimeout(ctx.ui.input(title, def), `input(${title.slice(0, 24)})`);
          return v == null ? null : String(v).trim();
        };
        const wantCredsForced = f["no-prompt"] === true ? false : wantCreds || f["prompt"] === true;
        if (wantCredsForced) {
          dbg(`${tag()} set-sender: ui=[${Object.keys(ctx.ui || {}).join(",")}] delai_dialogue=${PROMPT_TIMEOUT_MS}ms`);
          if (!smtp.host) smtp.host = await ask("SMTP host de la boite emettrice (ex smtp.gmail.com):", "smtp.gmail.com");
          if (!smtp.port) smtp.port = Number(await ask("SMTP port:", "587")) || 587;
          smtp.secure = smtp.port === 465;
          if (!smtp.user) smtp.user = await ask("Utilisateur SMTP (= l'adresse emettrice, identique a l'emetteur):", from);
          if (!account) account = await ask("Nom du compte a creer (ex gmail-these):", `pi-${(smtp.user || from || "").split("@")[0]}`);
          if (!creds.smtpPass && typeof ctx.ui.input === "function") creds.smtpPass = await ask(`Mot de passe / app-password SMTP de ${smtp.user || from} (stocke en fichier 0600):`, "");
          const withImap = creds.imapPass || imap.host ? true : await withTimeout(ctx.ui.confirm("Ecouter aussi les reponses de cette boite (IMAP)?", "Sinon les reponses email ne seront pas recuperees."), "confirm(IMAP)");
          if (withImap) {
            if (!imap.host) imap.host = await ask("IMAP host:", "imap.gmail.com");
            if (!imap.port) imap.port = Number(await ask("IMAP port:", "993")) || 993;
            if (!imap.user) imap.user = await ask("IMAP user:", smtp.user);
            if (!imap.mailbox) imap.mailbox = await ask("Boite a surveiller:", "INBOX");
            if (!creds.imapPass) creds.imapPass = await ask("Mot de passe IMAP:", "");
          }
          const manquant = [!smtp.host && "SMTP host", !smtp.user && "SMTP user", !account && "nom de compte", !creds.smtpPass && "mot de passe SMTP"].filter(Boolean);
          if (manquant.length) {
            say(`regler l'emetteur interrompu : ${manquant.join(", ")} non fournis (dialoge annule ou non supporte ici).\nAlternative : page reglages pi-notify (champ mot de passe, ecrit dans un fichier 0600) ou Settings>MCP de pi-web (env PI_NOTIFY_SMTP_*).`, "warning");
            return;
          }
        }

        try {
          const r = await cli(
            [
              "prefs",
              "set-sender",
              "--level",
              level,
              ...(key ? ["--key", key] : []),
              "--from",
              from,
              ...(account ? ["--account", account] : []),
              ...(smtp.host ? ["--smtp-host", smtp.host] : []),
              ...(smtp.port ? ["--smtp-port", String(smtp.port)] : []),
              ...(smtp.secure !== undefined ? ["--smtp-secure", String(smtp.secure)] : []),
              ...(smtp.user ? ["--smtp-user", smtp.user] : []),
              ...(imap.host ? ["--imap-host", imap.host] : []),
              ...(imap.port ? ["--imap-port", String(imap.port)] : []),
              ...(imap.user ? ["--imap-user", imap.user] : []),
              ...(imap.mailbox ? ["--mailbox", imap.mailbox] : []),
              "--creds-stdin",
            ],
            { stdin: JSON.stringify(creds), timeoutMs: 120_000 },
          );
          if (!r.ok) {
            const known = (r.accounts || []).map((a) => `${a.name}(${a.smtp_user || "sans utilisateur"})`).join(", ");
            say(`emetteur REFUSE: ${r.error}\ncomptes connus: ${known || "aucun"}\n${r.needs || ""}`, "error");
            return;
          }
          say(`emetteur [${r.level}] = ${r.from} via compte ${r.account} (${r.smtp.user}@${r.smtp.host}:${r.smtp.port}, mot de passe ${r.smtp.has_password ? "enregistre" : "ABSENT"})`, "info");
          await refreshStatus();
        } catch (e) {
          say(`pi-notify: ${e.message}`, "error");
        }
        return;
      }

      // /notify project|global <emails...> | stop | unset
      let level = "session";
      let key = sid;
      let sub = "set";
      if (first === "project" || first === "global") {
        level = first;
        key = level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        const a = (tokens[1] || "").toLowerCase();
        if (a === "stop") sub = "stop";
        else if (a === "unset") sub = "unset";
        else if (a === "live" || a === "on") sub = "live";
        else f._ = tokens.slice(1);
      } else if (["stop", "unset", "add", "remove", "live", "on", "off", "mute"].includes(first)) {
        sub = first === "off" || first === "mute" ? "stop" : first === "on" ? "live" : first;
        level = levelFromFlags(f, first);
        key = level === "session" ? sid : level === "project" ? (typeof f.project === "string" ? f.project : projectId()) : null;
        f._ = tokens.slice(1);
      } else if (isEmailish(tokens.join(" "))) {
        sub = "set";
        f._ = tokens;
      } else {
        say(`regle inconnue: "${tokens.join(" ")}"\n${HELP.join("\n")}`, "warning");
        return;
      }

      try {
        let r;
        const adresses = (f._ || []).filter((x) => isEmailish(x));
        if (sub === "stop" && adresses.length) {
          // /notify stop <email> : retire cette adresse ; si c'etait la derniere, la session devient muette
          r = await cli(["prefs", "remove", "--level", level, ...(key ? ["--key", key] : []), "--to", adresses.join(",")]);
          const apres = (r?.rule?.to || []).length;
          if (!apres && key) await cli(["prefs", "stop", "--level", level, "--key", key]);
        } else if (sub === "stop" || sub === "live") r = await cli(["prefs", sub, "--level", level, ...(key ? ["--key", key] : [])]);
        else if (sub === "unset") r = await cli(["prefs", "unset", "--level", level, ...(key ? ["--key", key] : [])]);
        else if (sub === "remove") r = await cli(["prefs", "remove", "--level", level, ...(key ? ["--key", key] : []), "--to", (f._ || []).join(",")]);
        else r = await cli(["prefs", sub, "--level", level, ...(key ? ["--key", key] : []), "--to", (f._ || []).join(","), "--project", projectId(), "--cwd", cwd || process.cwd(), "--label", String(ctx.sessionManager?.getSessionName?.() || "")]);
        if (!r.ok) {
          say(`pi-notify: ${r.error || "echec"}${r.bad ? ` (invalides: ${r.bad.join(",")})` : ""}`, "error");
          return;
        }
        const s = await refreshStatus();
        const label = sub === "stop" ? "notifier" : sub === "unset" ? "retire" : sub === "remove" ? "adresse retiree" : sub === "live" ? "reactive" : "notifie";
        const txt = s ? statusText(s).replace(/^pi-notify \[[^\]]+\] -> /, "").replace(/^pi-notify /, "") : "?";
        say(`${label} [${level}] -> ${txt}`, s?.notify ? "info" : "warning");
      } catch (e) {
        say(`pi-notify: ${e.message}`, "error");
      }
    },
  });
}
