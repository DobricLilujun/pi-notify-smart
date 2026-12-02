import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ROOT } from "./config.mjs";

/**
 * Gestion des secrets (mots de passe SMTP/IMAP duemetteur).
 *
 * Regles de securite :
 *  - le mot de passe ne vit JAMAIS dans config.json : on y stocke une REFERENCE
 *      "file:/chemin"  -> fichier 0600 dans ~/pi-notify/secrets/
 *      "env:NOM_VAR"   -> variable d'environnement du process (reglable dans les settings pi-web / mcp.json env)
 *      "config:xxx"    -> valeur en clair dans config.json (deconseille, garde pour compatibilite)
 *  - aucune sortie (CLI, page web, carte, log) ne revele le secret : seulement le type de ref + masque.
 */
export const SECRETS_DIR = process.env.PI_NOTIFY_SECRETS_DIR || path.join(ROOT, "secrets");

export function secretRef(value) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  if (/^(file|env|config):/.test(s)) return s;
  return null;
}

/** Ecrit un secret dans un fichier 0600 et renvoie la ref "file:...". */
export function storeSecret(name, clear) {
  const clean = String(name || "").replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!clean) throw new Error("nom de secret invalide");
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

/** Resout une ref (ou une valeur en clair) -> mot de passe, ou null. */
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
  return s; // valeur en clair directe
}

/** Description securisee d'une ref pour l'affichage (jamais le secret). */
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
