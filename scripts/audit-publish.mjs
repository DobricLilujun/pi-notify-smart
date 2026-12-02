#!/usr/bin/env node
// Pre-publish guard: no secret and no personal data may leave the package.
// NOTE: this script must NEVER trigger a `npm pack` that re-runs prepack -> --ignore-scripts.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const FORBIDDEN = /(^|\/)(config\.json|config\.test\.json|secrets\/|inbox[^/]*\.json|state\.json|cards\/|[^/]*\.log$|NOTES-PERSONNEL\.md$|\.env|scripts\/audit-denylist\.local\.json)/;

// signatures of a real secret (not placeholders like a@gmail.com)
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}\b/, // Gmail app password
  /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:8790\b/, // LAN IP + service port
  /app[-_ ]?password\s*[:=]\s*\S{8,}/i,
];

// a clear password assignment is only suspicious in shipped config files
// (test fixtures legitimately contain fake ones like smtpPass: "SMTPSECRET")
const CONFIG_ONLY_PATTERNS = [/["']?(smtp|imap)?pass["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i];
const isConfigFile = (f) => /(^|\/)(config[^/]*\.json|[^/]*\.example)$/.test(f);

// personal denylist (gitignored): when absent, only the heuristics above apply
let denylist = [];
const dlPath = path.join(ROOT, "scripts", "audit-denylist.local.json");
if (fs.existsSync(dlPath)) {
  try {
    denylist = JSON.parse(fs.readFileSync(dlPath, "utf8")).tokens || [];
  } catch (e) {
    console.error("audit: cannot read scripts/audit-denylist.local.json:", e.message);
    process.exit(1);
  }
}

let files;
try {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8", maxBuffer: 32e6 });
  const j = JSON.parse(out);
  files = (Array.isArray(j) ? j : [j]).flatMap((p) => (p.files || []).map((f) => f.path));
} catch (e) {
  console.error("audit: `npm pack --dry-run --json --ignore-scripts` a echoue:", String(e.message).slice(0, 300));
  process.exit(1);
}

const bad = files.filter((f) => FORBIDDEN.test(f));
if (bad.length) {
  console.error("PUBLISH REFUSED: forbidden files in the package:\n  " + bad.join("\n  "));
  process.exit(1);
}

const hits = [];
for (const rel of files.filter((f) => /\.(mjs|js|cjs|json|md|txt|example)$|\bexample\b/.test(f))) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  const txt = fs.readFileSync(abs, "utf8");
  const pats = isConfigFile(rel) ? SECRET_PATTERNS.concat(CONFIG_ONLY_PATTERNS) : SECRET_PATTERNS;
  for (const re of pats) {
    const m = txt.match(re);
    if (m) hits.push(`${rel}: ${re} -> ${String(m[0]).slice(0, 60)}`);
  }
  for (const t of denylist) {
    if (t && txt.includes(t)) hits.push(`${rel}: jeton personnel (${t.slice(0, 12)}...)`);
  }
}
if (hits.length) {
  console.error("PUBLISH REFUSED: sensitive content detected:\n  " + hits.join("\n  "));
  process.exit(1);
}
console.log(`audit ok: ${files.length} files in the package, no secret and no personal data`);
