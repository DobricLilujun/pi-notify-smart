import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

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
  if (!prov || !modelId) throw new Error(`Ne peux pas resoudre le modele Pi (provider=${providerName}, model=${modelId})`);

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
  // retire les blocs de raisonnement eventuels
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

/** OpenAI-compatible call using Pi's own endpoint + key + model. */
export async function llmJson({ system, user, cfg }) {
  const target = resolvePiModel(cfg.llm || {});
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
    const res = await fetch(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(cfg.llm?.timeoutMs ?? 90000),
    });
    const txt = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${txt.slice(0, 300)}`);
    const j = JSON.parse(txt);
    const msg = j.choices?.[0]?.message;
    return (msg?.content || msg?.reasoning || "").trim();
  };

  let raw = null;
  const errors = [];
  try {
    raw = await post({ ...body, chat_template_kwargs: { enable_thinking: false } });
  } catch (e) {
    errors.push(`kwargs: ${e.message}`);
  }
  if (!raw) {
    try {
      raw = await post(body);
    } catch (e) {
      errors.push(`plain: ${e.message}`);
    }
  }
  if (!raw) {
    // dernier recours: relancer Pi lui-meme en mode print
    try {
      raw = execFileSync(
        process.env.PI_BIN || "pi",
        ["--print", "--no-session", "--no-tools", `${system}\n\n${user}`],
        {
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
          timeout: (cfg.llm?.timeoutMs ?? 90000) + 30000,
          // garde-fou anti-recursion si l'extension pi-notify-auto est chargee
          env: { ...process.env, PI_NOTIFY_AUTO: "0", PI_NOTIFY_NESTED: "1" },
        },
      );
    } catch (e) {
      errors.push(`pi-cli: ${String(e.message).slice(0, 200)}`);
    }
  }
  const parsed = extractJson(raw);
  return { parsed, raw, target, errors };
}
