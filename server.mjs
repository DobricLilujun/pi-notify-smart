import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import { loadConfig } from "./lib/config.mjs";
import { runNotify, askHuman, ensureServer, pendingQuestions, unreplied, unrepliedUnowned, claimReplies, getQuestion } from "./lib/core.mjs";
import { sendSms, sendEmail } from "./lib/notify.mjs";
import { pollEmailReplies } from "./lib/imap.mjs";
import { replyFor } from "./lib/inbox.mjs";

import { CONFIG_PATH } from "./lib/config.mjs";
import { syncEnvDefaultsToConfig } from "./lib/routes.mjs";

const taskSchema = {
  project: z.string().describe("Nom du projet / repo concerne"),
  task_goal: z.string().describe("Objectif de la tache telle qu'elle etait demandee"),
  result: z
    .string()
    .describe("Resume fidele de ce qui a ete fait + preuves (tests, commandes, sorties). Ne pas enjoliver."),
  output: z
    .string()
    .optional()
    .describe("TA DERNIERE sortie (texte brut, tel que vu par l'utilisateur). C'est ce qui est affiche dans l'email: ne resumer pas ici."),
  status: z
    .enum(["auto", "done", "needs_decision", "failed"])
    .optional()
    .describe("auto = laisse le LLM decider; needs_decision/failed forcent une alerte humaine"),
  question: z.string().optional().describe("La question precise posee a l'humain, si oui ou non il faut trancher"),
  options: z.array(z.string()).optional().describe("Options proposees a l'humain"),
  artifacts: z.array(z.string()).optional().describe("Fichiers, URLs, commits produits"),
  notes: z.string().optional().describe("Contexte additionnel"),
  hard_requirement: z
    .string()
    .optional()
    .describe("Si l'agent sait deja qu'il attend l'humain (ex: SMTP manquant), l'indiquer ici"),
  force: z.boolean().optional().describe("Reenvoie meme si une notification identique part il y a <15 min"),
};

const server = new McpServer(
  { name: "pi-notify", version: "0.1.0" },
  { instructions: "Notifie l'humain (SMS Free Mobile + email) quand une tache Pi se termine ou attend une decision." },
);

function out(obj, pngPath) {
  const content = [{ type: "text", text: JSON.stringify(obj, null, 2) }];
  if (pngPath) {
    try {
      content.push({ type: "image", data: fs.readFileSync(pngPath).toString("base64"), mimeType: "image/png" });
    } catch {}
  }
  return { content, structuredContent: obj };
}

server.registerTool(
  "pi_notify",
  {
    title: "Notifier la fin de tache (jugement LLM + SMS + email)",
    description:
      "A APPELER a la fin de chaque tache deleguee/longue. Le serveur demande au LLM de Pi de juger si un HUMAIN doit intervenir. " +
      "Si oui: SMS + email avec la carte 'DECISION REQUISE' (prioritaire). Sinon: simple notification de fin. " +
      "Renvoie needs_human pour que l'agent sache s'il doit rester bloque en attente de reponse.",
    inputSchema: taskSchema,
  },
  async (input) => {
    const r = await runNotify(input, {});
    return out(r, r.card_png);
  },
);

server.registerTool(
  "pi_judge_only",
  {
    title: "Juger sans rien envoyer",
    description: "Meme jugement LLM + carte generee, mais AUCUN SMS/email. Utile pour tester le seuil de decision.",
    inputSchema: { ...taskSchema, dry_run: z.boolean().optional() },
  },
  async (input) => {
    const r = await runNotify(input, { dryRun: true });
    return out(r, r.card_png);
  },
);

server.registerTool(
  "pi_channel_test",
  {
    title: "Tester les canaux SMS/email",
    description: "Envoie un message de test sur un canal (sms|email|both) et rapporte le code HTTP Free / la reponse SMTP.",
    inputSchema: {
      channel: z.enum(["sms", "email", "both"]).default("both"),
      message: z.string().optional(),
    },
  },
  async ({ channel, message }) => {
    const cfg = loadConfig();
    const txt = message || `Test pi-notify ${new Date().toLocaleTimeString("en-GB")}`;
    const res = { sms: null, email: null, config: { sms_enabled: cfg.sms.enabled, email_enabled: cfg.email.enabled, email_to: cfg.email.to || null } };
    if (channel !== "email") res.sms = await sendSms(txt, cfg);
    if (channel !== "sms")
      res.email = await sendEmail(
        { subject: "[pi-notify] test canal email", html: `<pre>${txt}</pre>`, text: txt },
        cfg,
      );
    return out(res);
  },
);

server.registerTool(
  "pi_ask",
  {
    title: "Demander une decision a l'humain (boutons SMS + email)",
    description:
      "Envoie une question a l'humain : SMS Free avec un lien + email avec des BOUTONS cliquables et une zone de texte libre. " +
      "La reponse est enregistree localement ; relis-la avec pi_get_reply (ou elle sera injectee dans la session Pi par l'extension). " +
      "Utilise ca quand tu es bloque et que tu as besoin d'un choix / d'une info.",
    inputSchema: {
      project: z.string(),
      question: z.string().describe("La question exacte, courte"),
      options: z.array(z.string()).max(6).optional().describe("Boutons proposes (max 6)"),
      reason: z.string().optional().describe("Pourquoi tu bloques"),
      note: z.string().optional().describe("Contexte utile au choix"),
      waitSeconds: z.number().min(0).max(120).optional().describe("Bloquer l'appel jusqua la reponse (0-120s)"),
    },
  },
  async (input) => {
    const r = await askHuman(input, {});
    let got = null;
    if (input.waitSeconds && r.reply) got = await waitForReply(r.reply.question_id, input.waitSeconds);
    return out({ ...r, reply_received: got }, r.card_png);
  },
);

server.registerTool(
  "pi_pending",
  {
    title: "Questions en attente + reponses pas encore lues",
    description: "Liste les questions envoyees a l'humain qui attendent encore, et les reponses recues non injectees.",
    inputSchema: {},
  },
  async () => out({
    pending: pendingQuestions().map((q) => ({ id: q.id, project: q.project, question: q.question, options: q.options, session_scoped: !!q.sessionId, expires: new Date(q.expires).toISOString() })),
    answers_waiting: unreplied().map((r) => ({ id: r.id, questionId: r.questionId, answer: r.answer, source: r.source, at: new Date(r.at).toISOString(), consumed: r.consumed })),
    base: loadConfig().web.baseUrl,
  }),
);

server.registerTool(
  "pi_check_email",
  {
    title: "Relire la boite mail (reponses par email)",
    description:
      "Relance le poll IMAP : recupere les reponses envoyees par email aux notifications (sujet contenant #pn:<id>), " +
      "les enregistre comme reponses. Utile si l'humain a repondu au mail au lieu de cliquer un bouton.",
    inputSchema: {},
  },
  async () => out(await pollEmailReplies(loadConfig())),
);

server.registerTool(
  "pi_get_reply",
  {
    title: "Recuperer la reponse de l'humain",
    description:
      "Renvoie la reponse a une question (par id, ou la plus récente). Peut bloquer jusqua 'waitSeconds' en attendant le clic sur le bouton / l'envoi par le lien. " +
      "Marque la reponse comme lue pour ne pas la reinjecter.",
    inputSchema: {
      question_id: z.string().optional(),
      waitSeconds: z.number().min(0).max(120).default(0),
      claim: z.boolean().default(true),
    },
  },
  async ({ question_id, waitSeconds, claim }) => {
    const res = await waitForReply(question_id, waitSeconds);
    if (res?.found && claim) claimReplies([res.reply.id]);
    return out(res || { found: false, reason: "aucune reponse" });
  },
);

async function waitForReply(questionId, waitSeconds = 0) {
  const deadline = Date.now() + Math.min(120, waitSeconds || 0) * 1000;
  for (;;) {
    if (questionId) {
      const q = getQuestion(questionId);
      if (q?.answered) {
        const rep = unreplied().find((r) => r.questionId === questionId) || replyFor(questionId);
        return {
          found: true,
          question_id: questionId,
          answer: q.answered,
          source: rep?.source,
          already_injected_in_session: rep ? !!rep.consumed : false,
          reply: rep || null,
        };
      }
    } else {
      const list = unreplied();
      if (list.length) return { found: true, answer: list[list.length - 1].answer, reply: list[list.length - 1] };
      const pend = pendingQuestions();
      if (!pend.length) return { found: false, reason: "aucune question en attente" };
    }
    if (Date.now() >= deadline) return { found: false, reason: "timeout", pending: pendingQuestions().map((q) => ({ id: q.id, question: q.question })) };
    await new Promise((r) => setTimeout(r, 2000));
  }
}

await ensureServer(loadConfig());
// reglages par defaut fournis par l'env du serveur MCP (editables dans les settings de pi-web, champ env de mcp.json)
try {
  const sync = syncEnvDefaultsToConfig(CONFIG_PATH);
  if (sync?.synced) {
    const proj = sync.project || "(default)";
    console.error(`pi-notify: email routing synced from MCP env [${proj}] -> to=${JSON.stringify(sync.to)}`);
  }
} catch (e) {
  console.error("pi-notify: sync env echouee:", e.message);
}

await server.connect(new StdioServerTransport());
