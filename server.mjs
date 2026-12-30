import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import { loadConfig } from "./lib/config.mjs";
import { resolveHostAgent } from "./lib/agents.mjs";
import { runNotify, askHuman, ensureServer, pendingQuestions, unreplied, unrepliedUnowned, claimReplies, getQuestion } from "./lib/core.mjs";
import { sendSms, sendEmail } from "./lib/notify.mjs";
import { pollEmailReplies } from "./lib/imap.mjs";
import { replyFor } from "./lib/inbox.mjs";

import { CONFIG_PATH } from "./lib/config.mjs";
import { syncEnvDefaultsToConfig } from "./lib/routes.mjs";

const taskSchema = {
  project: z.string().describe("project / repository concerned"),
  session_id: z
    .string()
    .optional()
    .describe("Pi session id this task belongs to (usually not needed: the server resolves it from the process tree, so replies can be routed back and a sleeping session can be woken)"),
  task_goal: z.string().describe("goal of the task as it was requested"),
  result: z
    .string()
    .describe("faithful summary of what was done + evidence (tests, commands, output). Do not embellish."),
  output: z
    .string()
    .optional()
    .describe("YOUR LAST output (raw text, exactly as seen by the user). This is what the email shows: do not summarize here."),
  status: z
    .enum(["auto", "done", "needs_decision", "failed"])
    .optional()
    .describe("auto = let the LLM decide; needs_decision/failed force a human alert"),
  question: z.string().optional().describe("the exact question asked to the human, whether a decision is needed"),
  options: z.array(z.string()).optional().describe("options offered to the human"),
  artifacts: z.array(z.string()).optional().describe("files, URLs, commits produced"),
  images: z
    .array(z.string())
    .optional()
    .describe("absolute paths of images the human must SEE (screenshots, plots): they are embedded IN the email and shown on the card page (caps: notify.images)"),
  notes: z.string().optional().describe("additional context"),
  hard_requirement: z
    .string()
    .optional()
    .describe("if the agent already knows it is waiting on the human (e.g. missing SMTP), say so here"),
  force: z.boolean().optional().describe("resend even if an identical notification went out less than 15 min ago"),
};

/**
 * A card must know the session it belongs to: that is what lets a reply go back into that session
 * and lets a sleeping pi-web session be woken. Agents do not pass session_id, so we resolve it
 * from the process tree (the MCP server is a child of the pi process that owns the session).
 */
function withSession(input) {
  if (input?.session_id) return input;
  const hit = resolveHostAgent();
  if (!hit) return input;
  return { ...input, session_id: hit.sessionId, project: input.project || hit.project || input.project };
}

const server = new McpServer(
  { name: "pi-notify", version: "0.1.0" },
  { instructions: "Notify the human (email, and Free Mobile SMS if enabled) when a Pi task finishes or awaits a decision." },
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
  "psmart_notify",
  {
    title: "Notify task completion (LLM judgement + email/SMS)",
    description:
      "CALL AT THE END of every delegated/long task. The server asks Pi's own LLM to judge whether a HUMAN must intervene. " +
      "If yes: an email (and SMS) carrying a 'DECISION REQUIRED' card (priority). Otherwise: a plain completion notice. " +
      "Returns needs_human so the agent knows whether it must stay blocked waiting for an answer.",
    inputSchema: taskSchema,
  },
  async (raw) => {
    const input = withSession(raw);
    const r = await runNotify(input, {});
    return out(r, r.card_png);
  },
);

server.registerTool(
  "psmart_judge_only",
  {
    title: "Judge without sending anything",
    description: "Same LLM judgement + generated card, but NO email/SMS. Useful to test the decision threshold.",
    inputSchema: { ...taskSchema, dry_run: z.boolean().optional() },
  },
  async (raw) => {
    const input = withSession(raw);
    const r = await runNotify(input, { dryRun: true });
    return out(r, r.card_png);
  },
);

server.registerTool(
  "psmart_channel_test",
  {
    title: "Test the email/SMS channels",
    description: "Sends a test message on a channel (sms|email|both) and reports the Free HTTP code / the SMTP response.",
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
        { subject: "[pi-notify-smart] email channel test", html: `<pre>${txt}</pre>`, text: txt },
        cfg,
      );
    return out(res);
  },
);

server.registerTool(
  "psmart_ask",
  {
    title: "Ask the human for a decision (email/SMS buttons)",
    description:
      "Sends a question to the human: an email with a one-click reply button and a free-text area (plus a Free SMS with a link when enabled). " +
      "The answer is stored locally; read it with psmart_get_reply (or the extension injects it back into the Pi session). " +
      "Use this when you are blocked and need a choice / a piece of information.",
    inputSchema: {
      project: z.string(),
      session_id: z.string().optional().describe("Pi session id (optional: resolved from the process tree)"),
      question: z.string().describe("the exact question, short"),
      options: z.array(z.string()).max(6).optional().describe("suggested buttons (max 6)"),
      reason: z.string().optional().describe("why you are blocked"),
      note: z.string().optional().describe("context useful for the choice"),
      waitSeconds: z.number().min(0).max(120).optional().describe("block the call until the answer arrives (0-120s)"),
    },
  },
  async (raw) => {
    const r = await askHuman(withSession(raw), {});
    let got = null;
    if (input.waitSeconds && r.reply) got = await waitForReply(r.reply.question_id, input.waitSeconds);
    return out({ ...r, reply_received: got }, r.card_png);
  },
);

server.registerTool(
  "psmart_pending",
  {
    title: "Pending questions + replies not read yet",
    description: "Lists the questions sent to the human that are still open, and the replies received but not injected.",
    inputSchema: {},
  },
  async () => out({
    pending: pendingQuestions().map((q) => ({ id: q.id, project: q.project, question: q.question, options: q.options, session_scoped: !!q.sessionId, expires: new Date(q.expires).toISOString() })),
    answers_waiting: unreplied().map((r) => ({ id: r.id, questionId: r.questionId, answer: r.answer, source: r.source, at: new Date(r.at).toISOString(), consumed: r.consumed })),
    base: loadConfig().web.baseUrl,
  }),
);

server.registerTool(
  "psmart_check_email",
  {
    title: "Re-read the mailbox (email replies)",
    description:
      "Runs the IMAP poll again: collects replies sent by email to notifications (subject containing #pn:<id>) " +
      "and records them as answers. Useful if the human answered the mail instead of clicking a button.",
    inputSchema: {},
  },
  async () => out(await pollEmailReplies(loadConfig())),
);

server.registerTool(
  "psmart_get_reply",
  {
    title: "Fetch the human's reply",
    description:
      "Returns the answer to a question (by id, or the most recent one). Can block up to 'waitSeconds' waiting for the button click / link submission. " +
      "Marks the answer as read so it is not injected twice.",
    inputSchema: {
      question_id: z.string().optional(),
      waitSeconds: z.number().min(0).max(120).default(0),
      claim: z.boolean().default(true),
    },
  },
  async ({ question_id, waitSeconds, claim }) => {
    const res = await waitForReply(question_id, waitSeconds);
    if (res?.found && claim) claimReplies([res.reply.id]);
    return out(res || { found: false, reason: "no answer" });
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
      if (!pend.length) return { found: false, reason: "no pending question" };
    }
    if (Date.now() >= deadline) return { found: false, reason: "timeout", pending: pendingQuestions().map((q) => ({ id: q.id, question: q.question })) };
    await new Promise((r) => setTimeout(r, 2000));
  }
}

await ensureServer(loadConfig());
// default settings provided by the MCP server environment (editable in pi-web settings, the env field of mcp.json)
try {
  const sync = syncEnvDefaultsToConfig(CONFIG_PATH);
  if (sync?.synced) {
    const proj = sync.project || "(default)";
    console.error(`pi-notify: email routing synced from MCP env [${proj}] -> to=${JSON.stringify(sync.to)}`);
  }
} catch (e) {
  console.error("pi-notify: env sync failed:", e.message);
}

await server.connect(new StdioServerTransport());
