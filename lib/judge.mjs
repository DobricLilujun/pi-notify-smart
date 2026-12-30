import { llmJson, resolveJudgeCandidates } from "./llm.mjs";
import { normalizeOptions } from "./card.mjs";

/** A model may send options as an array, as one string, or not at all: normalise before deciding. */
function optionList(x) {
  if (Array.isArray(x)) return x.filter(Boolean);
  const t = String(x || "").trim();
  if (!t) return [];
  return t.split(/\s*[|;；\n]\s*|\s+\|\s+/).map((v) => v.trim()).filter(Boolean);
}

// A TINY contract on purpose: self-hosted serving is slow at generating, and every token of
// output costs latency before a human gets the card. The judge only decides; the card text
// (goal / result / artifacts) comes straight from what the agent reported.
const SYSTEM = `You are the notification gatekeeper for an autonomous coding agent (Pi): a finished or blocked task is reported, and you decide whether a HUMAN must act.

Answer with ONE JSON object, nothing else, under 140 tokens:
{"needs_human":true|false,"urgency":"high|normal|low","question":"the question the agent asks the human, quoted or tightly condensed ('' if none)","options":["up to 4 short choices, verbatim, WITHOUT numbering (we number them)"],"reply":"the exact short text the human can send back to unblock Pi now. If options exist: '1. <a> | 2. <b> | 3. <c> (reply with the number you want)'. Otherwise one concrete instruction like 'Yes - do X then Y'. ('' if nothing is needed)","why":"max 100 chars"}

needs_human = true when ANY of these is true:
- the agent asks a question, proposes options, or awaits an approval / choice / priority
- it is blocked on something only the human can provide: credentials, an account, a device, a paid service, permissions, missing access
- an irreversible or outward-facing action needs confirmation (deleting data, pushing to production, messaging people)
- tests or acceptance criteria failed and how to proceed is a product decision
- the reported result contradicts the goal, or claims success without evidence

needs_human = false when the task is genuinely complete and verified. Then question, options and reply are "".
Never invent facts. Quote the agent's own words where you can.`;

// A pre-fill is not decoration: the model CONTINUES the JSON instead of spending the first
// tokens deciding how to open it - measurably faster on a slow local endpoint.
const PREFILL = '{"needs_human":';

/**
 * Pull the human's actual decision out of the agent's own last message. This is what makes a
 * timed-out or broken judge still produce a useful card: the question the agent asked, and any
 * options it listed, go straight into the card and into the pre-filled one-click reply.
 */
export function extractAgentAsk(text) {
  const raw = String(text || "").replace(/\r/g, "");
  if (!raw.trim()) return { question: "", options: [] };
  const flat = raw.replace(/[*_`>#]/g, "");

  // the LAST question the agent asks is the decision it waits for (any language)
  const sentences = flat
    .split(/(?<=[.!?。！？:;])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const asks = sentences.filter((s) => /[?？]\s*$/.test(s) || /^(should|do you|want me|need|是否|要不要|需要|可以吗|行吗)/i.test(s));
  const question = (asks.length ? asks[asks.length - 1] : "").slice(0, 300);

  // numbered / lettered / bulleted choices, taken from the tail where the agent lists them
  const tail = flat.split("\n").slice(-14);
  const opts = [];
  for (const line of tail) {
    const m = /^\s*(?:[-*•]|\d+[.)]|letter\s*[A-Za-z][):]?)\s*(.{3,120})$/.exec(line.trim());
    if (!m) continue;
    const value = m[1].replace(/\s+/g, " ").replace(/^["'“]+|["'”]+$/g, "").trim();
    if (!value || /^(and|or|otherwise|note|summary)\b/i.test(value)) continue;
    if (!opts.includes(value)) opts.push(value);
  }
  // "1. A 2. B" written on a single line
  if (!opts.length) {
    const inline = [...flat.matchAll(/(?:^|\s)(?:\d[.)]\s+|[-•]\s+)([A-Za-z0-9][^|;\n]{2,80})/g)].map((m) => m[1].trim());
    opts.push(...inline.slice(0, 4));
  }
  return { question, options: opts.slice(0, 4) };
}

/**
 * The verdict used when the model is not asked (explicit status) or could not answer (timeout,
 * HTTP error, garbage). It never throws and always carries the agent's own question, so the
 * notification is complete even with no model at all.
 */
export function heuristicVerdict(input, reason = "", extra = {}) {
  const ask = extractAgentAsk(`${input.question || ""}\n${input.result || ""}\n${input.output || ""}`);
  const options = normalizeOptions(optionList(extra.options).length ? optionList(extra.options) : optionList(input.options).length ? optionList(input.options) : ask.options, { max: 4 });
  const question = String(extra.question || input.question || ask.question || "").slice(0, 400);
  const t = `${input.status} ${input.question || ""} ${input.result || ""}`.toLowerCase();
  // multilingual trigger words: the reported text may be written in any language
  const hard = /needs_decision|smtp|password|credential|api key|token|confirm|approve|decision|your call|是否需要你|需要你|选择|授权|确认|怎么办/i.test(t);
  const needs = input.status === "needs_decision" || input.status === "failed" || hard || Boolean(question);
  return {
    needs_human: needs,
    urgency: input.status === "failed" ? "high" : hard ? "high" : "normal",
    project: input.project,
    goal: input.task_goal,
    result: input.result,
    artifacts: input.artifacts || [],
    action_required: question,
    question,
    options,
    suggested_reply: buildReply(input, question, options, null),
    why: "decided without the model",
    _degraded: true,
    _degraded_reason: String(reason).slice(0, 160),
    _ms: extra.ms ?? 0,
    _errors: extra.errors || [],
    _model: extra.asked || "heuristic",
    _tried: extra.tried || [],
  };
}

function formatUser(input, lang) {
  const clip = (v, n) => String(v ?? "").replace(/^(?:file|base64):/i, "").slice(0, n);
  return `Write the text fields in ${lang} (JSON keys stay in English).

TASK
project: ${clip(input.project, 80)}
status: ${clip(input.status, 30)}
goal: ${clip(input.task_goal, 400)}
what the agent reports: ${clip(input.result, 2600)}
question already asked: ${clip(input.question, 400)}
options offered: ${clip((input.options || []).join(" | "), 400)}
notes: ${clip(input.notes, 200)}
${input.hard_requirement ? `\nHUMAN REQUIREMENT KNOWN (must be needs_human=true): ${clip(input.hard_requirement, 200)}` : ""}`;
}

/** The decision: never throws, never slower than the LLM budget, always returns a verdict. */
export async function judge(input, cfg, { llmOverride = null, fetchImpl = null } = {}) {
  const lang = { zh: "Chinese (Simplified)", en: "English" }[cfg.language] || "English";
  // the SAME model the session is using makes the decision (Pi passes it through)
  const override = { ...(cfg.llm || {}), ...(llmOverride || {}) };
  const startedAt = Date.now();
  let res = { parsed: null, raw: "", target: { provider: "?", model: "?" }, errors: [], tried: [] };
  try {
    const candidates = resolveJudgeCandidates(override);
    res = await llmJson({ system: SYSTEM, user: formatUser(input, lang), cfg: { ...cfg, llm: override }, prefill: PREFILL, candidates, ...(fetchImpl ? { fetchImpl } : {}) });
  } catch (e) {
    res = { ...res, errors: [String(e?.message || e)] };
  }
  const asked = `${res.target.provider}/${res.target.model}`;
  const ms = Date.now() - startedAt;
  if (!res.parsed) {
    // safety net: the card STILL goes out, carrying the agent's own question
    return heuristicVerdict(input, res.errors[0] || "no usable answer", { asked, ms, errors: res.errors, tried: res.tried });
  }

  const v = res.parsed;
  const ask = extractAgentAsk(`${input.question || ""}\n${input.result || ""}`);
  // a model that answers with options as ONE string ("A | B | C") must not erase them
  const options = normalizeOptions(optionList(v.options).length ? optionList(v.options) : optionList(input.options).length ? optionList(input.options) : ask.options, { max: 4 });
  const question = String(v.question || input.question || ask.question || "").slice(0, 400);
  return {
    ...v,
    question: question || v.action_required || "",
    action_required: v.action_required || question || "",
    options,
    suggested_reply: buildReply(input, question, options, v.reply || v.suggested_reply),
    _degraded: false,
    _ms: ms,
    _model: asked,
    _tried: res.tried,
    _errors: res.errors,
  };
}

/** The pre-filled one-click answer, built even when no model answered at all. */
function buildReply(input, question, options, fromModel) {
  const explicit = String(fromModel || "").trim();
  if (explicit) return explicit.slice(0, 400);
  if (options.length) return `${options.map((o, i) => `${i + 1}. ${o.slice(0, 90)}`).join(" | ")} (reply with the number you want)`.slice(0, 400);
  const q = String(question || "").replace(/\s+/g, " ").trim();
  if (q) return `Yes — go ahead: ${q.replace(/[?？]+$/, "")}`.slice(0, 300);
  return String(input.auto_reply || "").trim() || "";
}
