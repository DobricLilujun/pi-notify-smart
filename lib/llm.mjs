import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const PI_DIR = process.env.PI_CONFIG_DIR || path.join(os.homedir(), ".pi", "agent");

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function resolveEnv(v) {
  if (typeof v !== "string") return v;
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(v.trim());
  if (m) return process.env[m[1]] || "";
  return v;
}

/**
 * Resolve the model Pi itself is using (settings.json defaultProvider/defaultModel),
 * or the model of the session that asked (`override.provider` / `override.model`) - the
 * decision is made by the SAME model the human is talking to.
 */
export function resolvePiModel(override = {}) {
  const settings = readJson(path.join(PI_DIR, "settings.json"));
  const models = readJson(path.join(PI_DIR, "models.json"));
  const providers = models.providers || {};

  const providerName =
    override.provider && override.provider !== "auto"
      ? override.provider
      : settings.defaultProvider || Object.keys(providers)[0];
  const modelId =
    override.model && override.model !== "auto"
      ? override.model
      : settings.defaultModel || providers[providerName]?.models?.[0]?.id;

  const prov = providers[providerName];
  if (!prov || !modelId) throw new Error(`cannot resolve the Pi model (provider=${providerName}, model=${modelId})`);

  return {
    provider: providerName,
    model: modelId,
    baseUrl: (prov.baseUrl || "").replace(/\/+$/, ""),
    apiKey: resolveEnv(prov.apiKey || process.env.PI_NOTIFY_LLM_KEY || ""),
    api: prov.api || "openai-completions",
  };
}

/**
 * Candidate models for the decision, best first:
 *   1. the model of the session that produced this task (asked for explicitly by the user)
 *   2. what config.llm / settings.json says
 *   3. the other configured serving endpoints
 * Self-hosted serving is flaky: racing a few endpoints is far faster than retrying them one
 * after the other, and it is what keeps the notification flowing when one box is loaded.
 */
export function resolveJudgeCandidates(override = {}, { limit = 3 } = {}) {
  const settings = readJson(path.join(PI_DIR, "settings.json"));
  const providers = readJson(path.join(PI_DIR, "models.json")).providers || {};
  const out = [];
  const seen = new Set();
  const push = (t) => {
    if (!t || !t.baseUrl || !t.model) return;
    const k = `${t.provider}|${t.model}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(t);
  };

  try {
    push(resolvePiModel(override)); // the session model (or the configured one)
  } catch {}
  try {
    push(resolvePiModel({})); // the machine default, when different
  } catch {}

  // always try the other configured endpoints too (capped): the session model may be the very
  // endpoint that is loaded or down, and a hung box must never decide the notification's fate
  for (const name of Object.keys(providers)) {
    if (out.length >= limit) break;
    const prov = providers[name] || {};
    for (const m of prov.models || []) {
      if (out.length >= limit) break;
      push({
        provider: name,
        model: m.id,
        baseUrl: (prov.baseUrl || "").replace(/\/+$/, ""),
        apiKey: resolveEnv(prov.apiKey || process.env.PI_NOTIFY_LLM_KEY || ""),
        api: prov.api || "openai-completions",
      });
    }
  }
  void settings;
  return out;
}

function extractJson(text, prefix = "") {
  if (!text) return null;
  // strip any reasoning blocks
  const cleaned = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidates = [];
  // an assistant pre-fill comes back as the TAIL only: put back exactly what we sent it
  if (prefix) candidates.push(prefix + cleaned);
  if (fenced) candidates.push(fenced[1]);
  const start = cleaned.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    for (let i = start; i < cleaned.length; i++) {
      if (cleaned[i] === "{") depth++;
      else if (cleaned[i] === "}") {
        depth--;
        if (depth === 0) {
          candidates.push(cleaned.slice(start, i + 1));
          break;
        }
      }
    }
  }
  candidates.unshift(`{${cleaned}`);
  candidates.push(cleaned);
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {}
  }
  return null;
}

/**
 * OpenAI-compatible JSON call, raced across candidates under ONE hard budget.
 * Never throws and never blocks longer than `llm.totalBudgetMs`: a slow or dead serving
 * box must cost a heuristic card, never a missing notification.
 *
 * Speed notes (measured on the local serving fleet): the latency is dominated by the
 * completion, so the judge asks for a tiny object and we pre-fill the opening brace
 * (assistant prefill) - the model then continues instead of re-deciding how to start.
 */
export async function llmJson({ system, user, cfg, prefill = "", candidates = null, fetchImpl = fetch, piRunner = null }) {
  const llm = cfg?.llm || {};
  const perAttemptMs = Math.max(1000, Number(llm.timeoutMs ?? 9000));
  const totalBudgetMs = Math.max(perAttemptMs, Number(llm.totalBudgetMs ?? 12000));
  const deadline = Date.now() + totalBudgetMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  const list = candidates && candidates.length ? candidates : resolveJudgeCandidates(llm);
  const body = (target) => ({
    model: target.model,
    temperature: llm.temperature ?? 0,
    max_tokens: Number(llm.maxTokens ?? 400),
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
      ...(prefill ? [{ role: "assistant", content: prefill }] : []),
    ],
  });

  const errors = [];
  const call = async (target, payload, budget) => {
    const res = await fetchImpl(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(500, budget)),
    });
    const txt = await res.text();
    if (!res.ok) {
      const err = new Error(`${target.provider}/${target.model}: HTTP ${res.status}: ${txt.slice(0, 160)}`);
      err.status = res.status;
      throw err;
    }
    const j = JSON.parse(txt);
    const msg = j.choices?.[0]?.message;
    return (msg?.content || msg?.reasoning || "").trim();
  };

  const attempts = list.map(async (target) => {
    const budget = Math.min(perAttemptMs, remainingMs());
    if (budget < 500) throw new Error("LLM budget exhausted");
    let raw = "";
    try {
      raw = await call(target, { ...body(target), chat_template_kwargs: { enable_thinking: false } }, budget);
    } catch (e) {
      // only a schema rejection is worth a second round-trip; a timeout or 5xx is not
      if (e.status === 400 || e.status === 422) {
        raw = await call(target, body(target), Math.min(perAttemptMs, remainingMs()));
      } else throw e;
    }
    const parsed = extractJson(raw, prefill);
    if (!parsed) throw new Error(`${target.provider}/${target.model}: not JSON (${String(raw).slice(0, 80)})`);
    return { parsed, raw, target };
  });

  // why the judge degraded is worth keeping: it shows up on the card and in `prefs test`
  for (const p of attempts) p.catch((e) => errors.push(String(e?.message || e).slice(0, 160)));

  let winner = null;
  // the budget is enforced HERE, not only per request: whatever a candidate does (a socket that
  // never errors, a fake that never settles), the judge returns when the clock is over
  const settleBy = new Promise((resolve) => setTimeout(() => resolve(null), Math.max(50, deadline - Date.now()) + 50));
  const raced = await Promise.race([Promise.any(attempts).catch(() => null), settleBy]);
  if (raced) winner = raced;

  // last resort: ask pi itself, but only if the budget still allows it (off by default:
  // spawning a whole agent is the slowest possible answer to a notification)
  if (!winner && llm.piFallback !== false && process.env.PI_NOTIFY_LLM_PI_FALLBACK === "1" && remainingMs() > 6000) {
    const runPi =
      piRunner ||
      ((timeout) =>
        new Promise((resolve, reject) => {
          execFile(
            process.env.PI_BIN || "pi",
            ["--print", "--no-session", "--no-tools", `${system}\n\n${user}`],
            { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout, env: { ...process.env, PI_NOTIFY_AUTO: "0", PI_NOTIFY_NESTED: "1" } },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
          );
        }));
    try {
      const raw = await runPi(remainingMs());
      const parsed = extractJson(raw, prefill);
      if (parsed) winner = { parsed, raw, target: { provider: "pi-cli", model: "print" } };
    } catch (e) {
      errors.push(`pi-cli: ${String(e.message).slice(0, 160)}`);
    }
  }

  const target = winner?.target || list[0] || { provider: "?", model: "?" };
  return { parsed: winner?.parsed || null, raw: winner?.raw || "", target, errors, tried: list.map((t) => `${t.provider}/${t.model}`) };
}
