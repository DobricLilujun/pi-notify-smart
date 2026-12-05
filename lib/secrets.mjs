import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ROOT } from "./config.mjs";

/**
 * Secret handling (SMTP/IMAP passwords of the sender).
 *
 * Regles de securite :
 *  - the password NEVER lives in config.json: only a REFERENCE is stored there
 *      "file:/path"     -> 0600 file inside ~/pi-notify/secrets/
 *      "env:VAR_NAME"   -> process environment variable (set in pi-web settings / mcp.json env)
 *      "config:xxx"     -> clear value inside config.json (discouraged, kept for compatibility)
 *  - no output (CLI, web page, card, log) ever reveals the secret: only the reference kind + a mask.
 */
// the secrets folder follows the store, never the package folder (see lib/store.mjs)
import { SECRETS_DIR as _SECRETS_DIR } from "./store.mjs";
export const SECRETS_DIR = _SECRETS_DIR;

export function secretRef(value) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  if (/^(file|env|config):/.test(s)) return s;
  return null;
}

/** Write a secret to a 0600 file and return the "file:..." reference. */
export function storeSecret(name, clear) {
  const clean = String(name || "").replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!clean) throw new Error("invalid secret name");
  fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const p = path.join(SECRETS_DIR, `${clean}.txt`);
  fs.writeFileSync(p, String(clear), { mode: 0o600 });
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
  return `file:${p}`;
}

export function dropSecret(ref) {
  if (!ref || !String(ref).startsWith("file:")) return false;
  try {
    fs.rmSync(String(ref).slice(5), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Resolve a reference (or a clear value) -> password, or null. */
export function readSecret(ref) {
  if (ref == null || ref === "") return null;
  const s = String(ref).trim();
  if (s.startsWith("file:")) {
    try {
      return fs.readFileSync(s.slice(5), "utf8").trim() || null;
    } catch {
      return null;
    }
  }
  if (s.startsWith("env:")) {
    const v = process.env[s.slice(4)];
    return v ? String(v).trim() : null;
  }
  if (s.startsWith("config:")) return s.slice(7) || null;
  return s; // direct clear-text value
}

/** Safe description of a reference for display (never the secret itself). */
export function describeSecret(ref) {
  if (!ref) return { set: false };
  const s = String(ref);
  if (s.startsWith("file:")) return { set: true, kind: "file", path: s.slice(5), masked: "••••••••" };
  if (s.startsWith("env:")) {
    const name = s.slice(4);
    return { set: !!process.env[name], kind: "env", env: name, present_in_env: !!process.env[name], masked: "••••••••" };
  }
  if (s.startsWith("config:")) return { set: true, kind: "config", masked: "••••••••" };
  return { set: true, kind: "inline", masked: "••••••••" };
}

export function addrOf(from) {
  const m = /<([^>]+)>/.exec(String(from || ""));
  return (m ? m[1] : String(from || "")).trim().toLowerCase();
}

export function sameAddr(a, b) {
  return addrOf(a) === addrOf(b);
}

export function homePath(p) {
  return String(p || "").replace(/^~(?=\/|$)/, os.homedir());
}
