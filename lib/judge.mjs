import { llmJson } from "./llm.mjs";

const SYSTEM = `You are the notification gatekeeper for an autonomous coding agent (Pi).
A finished (or blocked) agent task is reported to you. Your job: decide whether a HUMAN must act,
and write a short notification card.

Answer with ONE JSON object, nothing else:
{
 "needs_human": true|false,
 "urgency": "high"|"normal"|"low",
 "project": "short project name",
 "goal": "what the task was meant to achieve (max ~200 chars)",
 "result": "what was actually achieved, with concrete evidence (max ~500 chars)",
 "artifacts": ["files/URLs/commands produced"],
 "action_required": "exactly what the human must do or answer ('' if nothing)",
 "options": ["the choices the human can pick from, if any"],
 "suggested_reply": "the exact SHORT text the human can send back to unblock you immediately: if options exist, write them numbered on ONE line like '1. Rename Ch4 | 2. Rename Ch5 | 3. Remove one (reply with the number you want)'; otherwise a one-line concrete instruction such as 'Yes - do X then Y'. Max 240 chars, never a question.",
 "why": "one sentence justifying needs_human (max ~200 chars)"
}

needs_human = true when ANY of these is true:
- the agent asks a question, proposes options, or awaits an approval / choice / priority
- it is blocked on something only the human can provide: credentials, secrets, an account, a device,
  a paid service, a physical action, permissions, or missing access (e.g. SMTP server details)
- an irreversible / destructive / outward-facing action needs confirmation (deleting data, sending money,
  pushing to production, messaging third parties)
- tests or acceptance criteria failed and how to proceed is a product decision
- the reported result contradicts the goal, or claims success without evidence
- the task is still running long and the user asked to be told about checkpoints

needs_human = false when the task is genuinely complete and verified: implementation done,
checks/tests pass, nothing is pending from the human. Then action_required is "".

Never invent facts. Quote only what was reported. Keep the summary faithful and concrete.`;

export async function judge(input, cfg) {
  const lang = { zh: "Chinese (Simplified)", en: "English" }[cfg.language] || "English";
  const user = `Write the card text fields in ${lang}. Keep JSON keys in English.

REPORTED TASK
- project: ${input.project || "(unspecified)"}
- reported status: ${input.status || "auto"}
- task goal: ${input.task_goal || "(not given)"}
- agent's result / last messages: ${input.result || "(not given)"}
- explicit question asked to the human: ${input.question || "(none)"}
- options offered: ${(input.options || []).join(" | ") || "(none)"}
- artifacts: ${(input.artifacts || []).join(", ") || "(none)"}
- extra notes: ${input.notes || "(none)"}
${input.hard_requirement ? `\nHUMAN REQUIREMENT ALREADY KNOWN (must be needs_human=true): ${input.hard_requirement}` : ""}`;

  let parsed = null, raw = "", target = { provider: cfg.llm?.provider || "?", model: cfg.llm?.model || "?" }, errors = [];
  try {
    ({ parsed, raw, target, errors } = await llmJson({ system: SYSTEM, user, cfg }));
  } catch (e) {
    // an unresolvable model or transport failure must NOT break the notification: fall back to the heuristic
    errors = [String(e?.message || e)];
  }
  if (!parsed) {
    // safety net: heuristic decision
    const t = `${input.status} ${input.question || ""} ${input.result || ""}`.toLowerCase();
    // multilingual trigger words: the reported text may be written in any language
    const hard = /needs_decision|smtp|password|credential|api key|token|confirm|approve|decision|your call|\u9700\u8981\u4f60|\u9009\u62e9/i.test(t);
    return {
      needs_human: input.status === "needs_decision" || input.status === "failed" || hard,
      urgency: input.status === "failed" ? "high" : hard ? "high" : "low",
      project: input.project,
      goal: input.task_goal,
      result: input.result,
      artifacts: input.artifacts || [],
      action_required: input.question || "",
      options: input.options || [],
      why: "LLM returned invalid JSON -> heuristic decision",
      _degraded: true,
      _raw: String(raw || "").slice(0, 400),
      _errors: errors,
      _model: `${target.provider}/${target.model}`,
    };
  }
  return { ...parsed, _model: `${target.provider}/${target.model}`, _errors: errors };
}
