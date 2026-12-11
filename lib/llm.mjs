import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const PI_DIR = process.env.PI_CONFIG_DIR || path.join(os.homedir(), ".pi", "agent");

function resolveEnv(v) {
  if (typeof v !== "string") return v;
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(v.trim());
  if (m) return process.env[m[1]] || "";
  return v;
}

/** Resolve the model Pi itself is currently using (settings.json defaultProvider/defaultModel). */
export function resolvePiModel(override = {}) {
  let settings = {};
  let models = { providers: {} };
  try {
    settings = JSON.parse(fs.readFileSync(path.join(PI_DIR, "settings.json"), "utf8"));
  } catch {}
  try {
    models = JSON.parse(fs.readFileSync(path.join(PI_DIR, "models.json"), "utf8"));
  } catch {}

  const providerName =
    override.provider && override.provider !== "auto"
      ? override.provider
      : settings.defaultProvider || Object.keys(models.providers)[0];
  const modelId =
    override.model && override.model !== "auto"
      ? override.model
      : settings.defaultModel || models.providers[providerName]?.models?.[0]?.id;

  const prov = models.providers[providerName];
  if (!prov || !modelId) throw new Error(`cannot resolve the Pi model (provider=${providerName}, model=${modelId})`);

  return {
    provider: providerName,
    model: modelId,
    baseUrl: (prov.baseUrl || "").replace(/\/+$/, ""),
    apiKey: resolveEnv(prov.apiKey || process.env.PI_NOTIFY_LLM_KEY || ""),
    api: prov.api || "openai-completions",
  };
}

function extractJson(text) {
  if (!text) return null;
  // strip any reasoning blocks
  const cleaned = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidates = [];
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
  candidates.push(cleaned);
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {}
  }
  return null;
}

/** OpenAI-compatible call using Pi's own endpoint + key + model, bounded by a 5-minute total budget. */
export async function llmJson({ system, user, cfg, fetchImpl = fetch, piRunner = null }) {
  const target = resolvePiModel(cfg.llm || {});
  const totalBudgetMs = Math.max(1000, Number(cfg.llm?.totalBudgetMs ?? 300_000)); // 5-minute total budget
  const perAttemptMs = Math.max(1000, Number(cfg.llm?.timeoutMs ?? 90_000));
  const deadline = Date.now() + totalBudgetMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  const body = {
    model: target.model,
    temperature: cfg.llm?.temperature ?? 0.2,
    max_tokens: 1400,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };

  const post = async (payload) => {
    const budget = Math.min(perAttemptMs, remainingMs());
    if (budget < 500) throw new Error("LLM total budget exhausted");
    const res = await fetchImpl(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(budget),
    });
    const txt = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${txt.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    const j = JSON.parse(txt);
    const msg = j.choices?.[0]?.message;
    return (msg?.content || msg?.reasoning || "").trim();
  };

  let raw = null;
  let kwargsRejected = false;
  const errors = [];
  try {
    raw = await post({ ...body, chat_template_kwargs: { enable_thinking: false } });
  } catch (e) {
    errors.push(`kwargs: ${e.message}`);
    // Only retry without chat_template_kwargs if the server explicitly rejected the schema (400/422)
    if (e.status === 400 || e.status === 422) kwargsRejected = true;
  }
  if (!raw && kwargsRejected && remainingMs() > 2000) {
    try {
      raw = await post(body);
    } catch (e) {
      errors.push(`plain: ${e.message}`);
    }
  }
  if (!raw && remainingMs() > 5000) {
    // last resort: async pi --print bounded strictly by remaining budget (never blocks event loop)
    const runPi =
      piRunner ||
      ((timeout) =>
        new Promise((resolve, reject) => {
          execFile(
            process.env.PI_BIN || "pi",
            ["--print", "--no-session", "--no-tools", `${system}\n\n${user}`],
            {
              encoding: "utf8",
              maxBuffer: 8 * 1024 * 1024,
              timeout,
              env: { ...process.env, PI_NOTIFY_AUTO: "0", PI_NOTIFY_NESTED: "1" },
            },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
          );
        }));
    try {
      raw = await runPi(remainingMs());
    } catch (e) {
      errors.push(`pi-cli: ${String(e.message).slice(0, 200)}`);
    }
  }
  const parsed = extractJson(raw);
  return { parsed, raw, target, errors };
}
