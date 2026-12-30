// The judge: it must be FAST, it must use the SESSION's model, and it must NEVER be the reason
// a notification is lost - a hanging serving box has to end in a heuristic card, not in silence.
// Fully offline: the "serving endpoints" are fake fetches, no network, no real store.
isolateStore();
process.env.PI_CONFIG_DIR = "/tmp/pn-judge/pi";

import fs from "node:fs";
import path from "node:path";
import { isolateStore } from "./fixture.mjs";

const PI_DIR = process.env.PI_CONFIG_DIR;

fs.rmSync("/tmp/pn-judge", { recursive: true, force: true });
fs.mkdirSync(PI_DIR, { recursive: true });
fs.writeFileSync(
  path.join(PI_DIR, "models.json"),
  JSON.stringify({
    providers: {
      SlowServing: { api: "openai-completions", baseUrl: "http://slow.invalid/v1", apiKey: "k", models: [{ id: "slow-model" }] },
      FastServing: { api: "openai-completions", baseUrl: "http://fast.invalid/v1", apiKey: "k", models: [{ id: "fast-model" }] },
      ThirdServing: { api: "openai-completions", baseUrl: "http://third.invalid/v1", apiKey: "k", models: [{ id: "third-model" }] },
    },
  }),
);
fs.writeFileSync(path.join(PI_DIR, "settings.json"), JSON.stringify({ defaultProvider: "SlowServing", defaultModel: "slow-model" }));

const { resolveJudgeCandidates, llmJson, extractJsonlessPlaceholder } = await import("../lib/llm.mjs").then((m) => ({ ...m, extractJsonlessPlaceholder: null }));
const { judge, extractAgentAsk } = await import("../lib/judge.mjs");
const { normalize, buildReplyDraft } = await import("../lib/card.mjs");

let ok = 0;
const fails = [];
const t = (cond, name, extra = "") => {
  if (cond) ok++;
  else fails.push(name);
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${extra}`}`);
};

const AGENT_REPORT = [
  "Experiments x8/x10 are ready to relaunch. Two things I cannot decide for you:",
  "",
  "1. restart on host-a (warm cache, fast)",
  "2. restart on host-b (the machine the paper used)",
  "3. keep the run folder as it is",
  "",
  "Also ~/lbdrift_run holds 40 GB of stale outputs from the aborted attempt.",
  "Should I restart on host-a or host-b, and may I delete ~/lbdrift_run?",
].join("\n");

// --- 1. the session model leads the list, the other endpoints are still raced behind it ---
{
  const c = resolveJudgeCandidates({ provider: "FastServing", model: "fast-model" });
  t(c[0].provider === "FastServing" && c[0].model === "fast-model", "the model of the session is tried first", JSON.stringify(c[0]));
  t(c.length >= 2 && c.every((x, i) => c.findIndex((y) => y.provider === x.provider && y.model === x.model) === i), "the other endpoints follow, without duplicates", JSON.stringify(c.map((x) => x.provider)));
}

// --- 2. a hanging endpoint must not decide anything: the healthy one answers, we take it ---
{
  const calls = [];
  const hangForever = () => new Promise(() => {});
  const fastJson = {
    needs_human: true,
    urgency: "high",
    question: "Restart on host-a or host-b, and may I delete ~/lbdrift_run?",
    options: ["host-a", "host-b", "keep the folder"],
    reply: "1. host-a | 2. host-b | 3. keep the folder (reply with the number you want)",
    why: "destructive delete + machine choice",
  };
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("slow.invalid")) return hangForever();
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(fastJson) } }] }) };
  };
  const t0 = Date.now();
  const v = await judge(
    { project: "lb-drift", status: "needs_decision", task_goal: "restart x8/x10", result: AGENT_REPORT, llm_provider: "SlowServing", llm_model: "slow-model" },
    { language: "en", llm: { timeoutMs: 8000, totalBudgetMs: 8000 } },
    { fetchImpl },
  );
  const ms = Date.now() - t0;
  t(v.needs_human === true && v._degraded === false, "a dead endpoint does not stop the decision (parallel race)", v._model);
  t(ms < 4000, "the answer arrives as soon as the healthy endpoint replies", `${ms}ms`);
  t(v.suggested_reply.includes("1. host-a") && v.suggested_reply.includes("number"), "the pre-filled reply carries the numbered options", v.suggested_reply);
  t(String(v.question).includes("host-a or host-b"), "the card asks the agent's own question", v.question);
}

// --- 3. EVERY endpoint hangs: a heuristic verdict, in well under the MCP timeout, still useful ---
{
  const fetchImpl = async () => new Promise(() => {}); // never settles
  const t0 = Date.now();
  const v = await judge(
    { project: "lb-drift", status: "auto", task_goal: "restart x8/x10", result: AGENT_REPORT },
    { language: "en", llm: { timeoutMs: 1500, totalBudgetMs: 1500 } },
    { fetchImpl },
  );
  const ms = Date.now() - t0;
  t(ms < 5000, "a fully hung judge still returns quickly", `${ms}ms`);
  t(v._degraded === true && v.needs_human === true, "hung judge -> heuristic decision, still a card", v._degraded_reason);
  t(/host-a or host-b/.test(v.question), "the question is lifted from the agent's own report", v.question);
  t(v.options.length >= 2, "the options Pi listed are recovered", JSON.stringify(v.options));
  t(v.suggested_reply.includes("1.") && v.suggested_reply.includes("number"), "the one-click reply is still ready to answer with a digit", v.suggested_reply);
  t(v._model.includes("SlowServing"), "the card says which model was asked", v._model);
}

// --- 4. garbage back from the model is treated the same way (no crash, no lost card) ---
{
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "I think we should ask the user. Sorry!" } }] }) });
  const v = await judge({ project: "p", status: "needs_decision", result: "Should I deploy to production?" }, { language: "en", llm: { timeoutMs: 1200, totalBudgetMs: 1200 } }, { fetchImpl });
  t(v._degraded === true && v.needs_human === true && /deploy to production/.test(v.question), "not JSON is not an error: heuristic decision + the real question", JSON.stringify({ d: v._degraded, q: v.question }));
}

// --- 5. an assistant pre-fill is accepted (the model only sends the tail of the object) ---
{
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'true,"urgency":"normal","question":"Push now?","options":[],"reply":"Yes - push it","why":"ok"}' } }] }) });
  const r = await llmJson({ system: "s", user: "u", cfg: { llm: { provider: "FastServing", model: "fast-model", timeoutMs: 1500, totalBudgetMs: 1500 } }, prefill: '{"needs_human":', fetchImpl });
  t(r.parsed?.needs_human === true && r.parsed?.reply === "Yes - push it", "a pre-filled answer (tail only) still parses", JSON.stringify(r.parsed));
}

// --- 6. extractAgentAsk: the question and its options come out of free agent text ---
{
  const a = extractAgentAsk(AGENT_REPORT);
  t(/host-a or host-b/.test(a.question), "the LAST question of the report is the decision", a.question);
  t(a.options.length >= 3, "numbered options are recovered", JSON.stringify(a.options));
  const b = extractAgentAsk("All done, nothing to decide. Tests are green.");
  t(b.question === "" && b.options.length === 0, "a plain report asks for nothing", JSON.stringify(b));
  const zh = extractAgentAsk("我把图重新画好了。要不要现在推到 Overleaf？");
  t(/推到 Overleaf/.test(zh.question), "a question in any language is found", zh.question);
}

// --- 7. the reply draft: the question is copied in, the human only types under it ---
{
  const draft = buildReplyDraft({ question: "Restart on host-a or host-b, and may I delete ~/lbdrift_run?", options: ["1. host-a", "host-b", "keep everything"], plan: "1. host-a | 2. host-b" });
  t(draft.startsWith("Pi is asking:\n  Restart on host-a or host-b"), "the draft quotes what Pi is waiting for, on its own indented lines", JSON.stringify(draft.slice(0, 60)));
  t(/Options:\n {2}1\. host-a\n {2}2\. host-b\n {2}3\. keep everything/.test(draft) && /Answer with a number, or write your own below:\n$/.test(draft), "the draft numbers the options one per line, without a double number, and leaves a blank line under the hint", JSON.stringify(draft));
  t(!draft.includes("1. 1."), "an option that came pre-numbered is not numbered twice", draft);
  const onlyQ = buildReplyDraft({ question: "Deploy now?", options: [], plan: "" });
  t(onlyQ.includes("Deploy now?") && onlyQ.trim().endsWith("Your answer:"), "without options it is the question plus a blank to fill", JSON.stringify(onlyQ));
  t(buildReplyDraft({}) === "Yes — continue as planned.", "nothing known -> neutral fallback");
  const n = normalize({ needs_human: true, question: "Which host?", _degraded: true, _degraded_reason: "timeout", _ms: 1200, _model: "FastServing/fast-model" }, { project: "p", result: "…" });
  t(n.question === "Which host?" && n.degraded === true && n.judgeMs === 1200, "the card carries the question and the degraded flag", JSON.stringify({ q: n.question, d: n.degraded }));
}

// --- 8. the model must never be able to erase the agent's own options ----------------------
{
  const cfgJ = { language: "zh", llm: { timeoutMs: 800, totalBudgetMs: 900 } };
  const mk = (payload) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ needs_human: true, urgency: "normal", question: "要重启吗？", ...payload }) } }] }) });
  const base = { project: "p", status: "needs_decision", task_goal: "g", result: "r", options: ["现在重启", "等空闲", "我自己来"] };
  const empty = await judge(base, cfgJ, { fetchImpl: mk({ options: [] }) });
  t(JSON.stringify(empty.options) === JSON.stringify(["现在重启", "等空闲", "我自己来"]), "options:[] from the model falls back to the agent's own options (an empty array must not win)", JSON.stringify(empty.options));
  const str = await judge(base, cfgJ, { fetchImpl: mk({ options: "A 方案 | B 方案 | C 方案" }) });
  t(JSON.stringify(str.options) === JSON.stringify(["A 方案", "B 方案", "C 方案"]), "options sent as ONE string are split instead of becoming one item", JSON.stringify(str.options));
  const none = await judge(base, cfgJ, { fetchImpl: mk({}) });
  t(none.options.length === 3, "no options key at all: the agent's list survives", JSON.stringify(none.options));
  const { normalize } = await import("../lib/card.mjs");
  t(normalize({ options: [] }, { options: ["x", "y"], project: "p", result: "…" }).options.length === 2, "normalize() does not let an empty verdict array shadow the input options");
}

fs.rmSync("/tmp/pn-judge", { recursive: true, force: true });

console.log(`\njudge.test: ${ok} ok, ${fails.length} fail`);
if (fails.length) process.exit(1);
