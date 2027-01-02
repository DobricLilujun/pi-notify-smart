import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { RUN_ROOT } from "./store.mjs";

/**
 * Secrets that a running Pi needs (an SSH password, a sudo passphrase, a 2FA code, an approval).
 *
 * Why this file exists: a blocked `ssh host` cannot ask the human, and the human is not at the
 * keyboard. The obvious answer - "reply to the notification mail with the password" - is the worst
 * possible one: the password would sit in Gmail, in our sent folder, in inbox.json, in the timeline,
 * in the debug log and (worst of all) in the model's context and the session file. So:
 *
 *   - Pi (or the extension) opens a REQUEST: a prompt, a target, a TTL, and an ephemeral
 *     ECDH P-256 public key. The private key never leaves this machine (0600 file, deleted on use).
 *   - The human opens the card page, types the secret, and the BROWSER encrypts it
 *     (ECDH -> HKDF-SHA256 -> AES-256-GCM, the same scheme as the server side, in the same file
 *     `assets/secret-client.js` that the test imports). Only ciphertext travels and is stored.
 *   - The waiting local process (askpass / `secret run`) decrypts it and hands it to the command
 *     through stdin or an env var - never argv, never the model's context.
 *   - Everything is then burned: private key, ciphertext, and the request metadata.
 *
 * The mail is only ever a pointer: a secret card carries NO reply-by-email button on purpose.
 */

const REQ_DIR = process.env.PI_NOTIFY_SECRET_DIR || path.join(RUN_ROOT, "secret-requests");
const KEY_DIR = process.env.PI_NOTIFY_SECRET_KEYS || path.join(RUN_ROOT, "secret-keys");
const ENC_DIR = process.env.PI_NOTIFY_SECRET_ENC || path.join(RUN_ROOT, "secret-inbox");

export const KDF_SALT_PREFIX = "pi-notify-smart-secret-v1:";
export const KDF_INFO_PREFIX = "pi-notify-smart/aes-256-gcm/";
export const CURVE = "P-256";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(String(s || ""), "base64url");

function ensureDirs() {
  for (const d of [REQ_DIR, KEY_DIR, ENC_DIR]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

const safeId = (id) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(id || "")) ? String(id) : null);
const reqFile = (id) => path.join(REQ_DIR, `${id}.json`);
const keyFile = (id) => path.join(KEY_DIR, `${id}.key`);
const encFile = (id) => path.join(ENC_DIR, `${id}.enc`);

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
function writePrivate(p, text) {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
}

/** Fingerprint of a value: safe to log (it proves delivery without revealing anything). */
export function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------- server side

/** Create the keypair of a request. The private key stays on this machine. */
export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    pub: b64u(publicKey.export({ type: "spki", format: "der" })),
    priv: b64u(privateKey.export({ type: "pkcs8", format: "der" })),
  };
}

export function newSecretRequest({ project, prompt, target = "", ttlMin = 10, kind = "secret", note = "", allowEmail = false } = {}) {
  if (!prompt || !project) throw new Error("project and prompt are required");
  ensureDirs();
  const id = `s${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
  const { pub, priv } = generateKeyPair();
  const now = Date.now();
  const req = {
    id,
    token: crypto.randomBytes(9).toString("base64url"),
    kind,
    project: String(project).slice(0, 80),
    prompt: String(prompt).slice(0, 200),
    target: String(target).slice(0, 200),
    note: String(note).slice(0, 500),
    pub,
    keyPrint: fingerprint(pub + id).slice(0, 8),
    created: now,
    expires: now + Math.max(1, Number(ttlMin) || 10) * 60_000,
    allowEmail: !!allowEmail, // off by default: a password by e-mail is not end-to-end encrypted
    attempts: 0,
    status: "open", // open | delivered | consumed | expired | cancelled
  };
  writePrivate(reqFile(id), JSON.stringify(req, null, 1));
  writePrivate(keyFile(id), priv);
  return { ...req, file: reqFile(id) };
}

export function getSecretRequest(id) {
  const sid = safeId(id);
  if (!sid) return null;
  return readJson(reqFile(sid));
}

export function pendingSecretRequests() {
  try {
    ensureDirs();
    return fs
      .readdirSync(REQ_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => readJson(path.join(REQ_DIR, f)))
      .filter((r) => r && (r.status === "open" || r.status === "delivered"));
  } catch {
    return [];
  }
}

function patchSecret(id, patch) {
  const r = getSecretRequest(id);
  if (!r) return null;
  Object.assign(r, patch);
  writePrivate(reqFile(id), JSON.stringify(r, null, 1));
  return r;
}

const hkdfInfo = (id, epk) => `${KDF_INFO_PREFIX}${id}/${epk}`;
const hkdfSalt = (id) => `${KDF_SALT_PREFIX}${id}`;
const aadOf = (id, epk, iv) => JSON.stringify(["v1", id, epk, iv]);

/** Server-side sealing: used by the tests to mimic a browser, and by nothing in production. */
export function sealForTest(plaintext, { id, pubB64 }) {
  const eph = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const staticPub = crypto.createPublicKey({ key: unb64u(pubB64), format: "der", type: "spki" });
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: staticPub });
  const epk = b64u(eph.publicKey.export({ type: "spki", format: "der" }));
  const key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(hkdfSalt(id)), Buffer.from(hkdfInfo(id, epk)), 32));
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aadOf(id, epk, b64u(iv))));
  const ct = Buffer.concat([c.update(Buffer.from(String(plaintext), "utf8")), c.final(), c.getAuthTag()]);
  return { v: 1, id, epk, iv: b64u(iv), ct: b64u(ct) };
}

/** Decrypt an envelope with this request's private key. Internal: returns the clear value. */
function decryptEnvelope(envelope) {
  const id = safeId(envelope?.id);
  if (!id) return { ok: false, error: "bad request id" };
  const req = getSecretRequest(id);
  if (!req) return { ok: false, error: "unknown or already burned request" };
  if (Date.now() > req.expires && req.status === "open") {
    patchSecret(id, { status: "expired" });
    return { ok: false, error: "request expired" };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(String(envelope?.ct || "")) || !envelope?.epk || !envelope?.iv) {
    if (req.status === "open") patchSecret(id, { attempts: (req.attempts || 0) + 1 });
    return { ok: false, error: "the body must be an encrypted envelope (the page encrypts in your browser)" };
  }
  const privPath = keyFile(id);
  if (!fs.existsSync(privPath)) return { ok: false, error: "this request was already served (its key is burned)" };
  try {
    const priv = crypto.createPrivateKey({ key: unb64u(fs.readFileSync(privPath, "utf8")), format: "der", type: "pkcs8" });
    const ephPub = crypto.createPublicKey({ key: unb64u(envelope.epk), format: "der", type: "spki" });
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: ephPub });
    const key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(hkdfSalt(id)), Buffer.from(hkdfInfo(id, String(envelope.epk))), 32));
    const ivBuf = unb64u(envelope.iv);
    const ctBuf = unb64u(envelope.ct);
    const d = crypto.createDecipheriv("aes-256-gcm", key, ivBuf);
    d.setAAD(Buffer.from(aadOf(id, String(envelope.epk), String(envelope.iv))));
    d.setAuthTag(ctBuf.subarray(ctBuf.length - 16));
    const clear = Buffer.concat([d.update(ctBuf.subarray(0, ctBuf.length - 16)), d.final()]).toString("utf8");
    return { ok: true, value: clear, request: req };
  } catch (e) {
    if (req.status === "open") patchSecret(id, { attempts: (req.attempts || 0) + 1 });
    return { ok: false, error: `could not decrypt (${String(e.message).slice(0, 80)})` };
  }
}

/**
 * The web POST endpoint. Verifies and stores ONLY the ciphertext envelope; the answer itself is
 * never returned to the browser, never written in the clear, and readable only by a local process
 * holding the private key. `bytes`/`print` prove the input arrived without revealing it.
 */
export function receiveEnvelope(envelope) {
  const opened = decryptEnvelope(envelope);
  if (!opened.ok) return opened;
  const req = opened.request;
  if (req.status !== "open") return { ok: false, error: `request is ${req.status}` };
  writePrivate(encFile(req.id), JSON.stringify({ ...envelope, at: Date.now() }));
  patchSecret(req.id, {
    status: "delivered",
    deliveredAt: Date.now(),
    bytes: Buffer.byteLength(opened.value),
    print: fingerprint(opened.value),
    epkPrint: fingerprint(envelope.epk).slice(0, 8),
  });
  return { ok: true, id: req.id, bytes: Buffer.byteLength(opened.value), print: fingerprint(opened.value) };
}

/** A browser already posted: read the stored envelope and decrypt it. */
export function takeDeliveredSecret(id) {
  const sid = safeId(id);
  if (!sid) return { ok: false, error: "bad id" };
  const req = getSecretRequest(sid);
  if (!req) return { ok: false, error: "unknown request" };
  if (req.status === "consumed") return { ok: false, error: "already used (a secret is delivered exactly once)" };
  if (req.status === "expired" || Date.now() > req.expires) {
    burn(sid, "expired");
    return { ok: false, error: "expired" };
  }
  if (req.status !== "delivered") return { ok: false, error: `no input yet (status: ${req.status})` };
  const enc = readJson(encFile(sid));
  if (!enc) return { ok: false, error: "the encrypted input is gone" };
  const opened = decryptEnvelope(enc);
  if (!opened.ok) return opened;
  const summary = { id: sid, status: "consumed", at: Date.now(), bytes: Buffer.byteLength(opened.value), print: fingerprint(opened.value), project: req.project, target: req.target, prompt: req.prompt };
  fs.rmSync(keyFile(sid), { force: true });
  fs.rmSync(encFile(sid), { force: true });
  writePrivate(reqFile(sid), JSON.stringify(summary, null, 1));
  return { ok: true, value: opened.value, request: summary };
}

/** Block until the human has answered (used by `secret wait` / askpass). */
export async function waitForSecret(id, { timeoutMs = 600_000, pollMs = 1000, onTick = null, shouldStop = () => false } = {}) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 600_000);
  for (;;) {
    const r = getSecretRequest(id);
    if (!r) return { ok: false, error: "unknown request" };
    if (r.status === "cancelled") return { ok: false, error: "cancelled by the human" };
    if (r.status === "delivered") return takeDeliveredSecret(id);
    if (Date.now() > r.expires) {
      patchSecret(id, { status: "expired" });
      return { ok: false, error: "expired" };
    }
    if (shouldStop()) return { ok: false, skipped: "stopped" };
    if (Date.now() >= deadline) return { ok: false, error: "timeout: the human did not answer in time" };
    onTick?.(r);
    await new Promise((res) => setTimeout(res, Math.max(250, pollMs)));
  }
}

/** Delete everything about a request (the secret is single-use, and so is its key). */
export function burn(id, status = "cancelled") {
  const sid = safeId(id);
  if (!sid) return { ok: false, error: "bad id" };
  fs.rmSync(keyFile(sid), { force: true });
  fs.rmSync(encFile(sid), { force: true });
  const r = getSecretRequest(sid);
  if (r) {
    const keep = { id: sid, status, at: Date.now(), bytes: r.bytes ?? null, print: r.print ?? null, project: r.project, target: r.target, prompt: r.prompt };
    writePrivate(reqFile(sid), JSON.stringify(keep, null, 1));
    // an unopened request leaves nothing behind at all
    if (!r.bytes) fs.rmSync(reqFile(sid), { force: true });
  }
  return { ok: true, id: sid, status };
}

export function cancelSecret(id, reason = "cancelled") {
  return burn(id, reason === "cancelled" ? "cancelled" : "expired");
}

/** Housekeeping: expired requests and stale ciphertext must not pile up. */
export function purgeSecrets({ keepHours = 12, now = Date.now() } = {}) {
  let purged = 0;
  for (const dir of [REQ_DIR, KEY_DIR, ENC_DIR]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        if (fs.statSync(p).mtimeMs < now - keepHours * 3600_000) {
          fs.rmSync(p, { force: true });
          purged++;
        }
      } catch {}
    }
  }
  for (const r of pendingSecretRequests()) if (now > r.expires && r.status === "open") patchSecret(r.id, { status: "expired" });
  return { purged };
}

// ------------------------------------------------------------- redaction

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  [/\b(password|passwd|pass|passphrase|secret|token|api[_ -]?key|otp|2fa|pin)\b(\s*[:=]\s*)(\S{3,})/gi, (_m, k, sep, v) => `${k}${sep}${v.length > 3 ? `${v.slice(0, 1)}***${v.slice(-1)}` : "***"}`],
  [/(\bsshpass\s+(?:-p|--password=))\s*\S+/gi, "$1***"],
  [/(^|\s)(-p\S{3,}|--password=\S{2,})/g, (_m, sp, flag) => `${sp}${flag.slice(0, flag.startsWith("--") ? 11 : 2)}***`],
  [/\b(PGPASSWORD|MYSQL_PWD|SSHPASS|POSTGRES_PASSWORD|VAULT_TOKEN|GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY)=(\S+)/g, "$1=***"],
];

/**
 * Scrub anything that looks like a credential out of a text we are about to store, log or inject.
 * Conservative on purpose: it must never mangle a normal answer.
 */
export function redactSecrets(text) {
  let out = String(text ?? "");
  for (const [re, repl] of SECRET_PATTERNS) out = out.replace(re, repl);
  return out;
}

/**
 * Credential-shaped tokens inside a human's reply. Used to refuse a password that arrives by
 * e-mail on a 🔐 card: with a sentence around it ("trux-01 password is Ab-2027!x") a whole-text
 * guess fails, so we look at the tokens.
 *
 * Deliberately safe-first: a path, a URL, an e-mail or `user@host` is NOT a password (that is the
 * common legitimate guidance "use ~/.ssh/id_ed25519"), while any token mixing letters with digits
 * or symbols is treated as one. A false refusal costs the human a pointer to the page; a false
 * acceptance puts the credential in Gmail, the inbox and the model's context.
 */
// A path, a URL, an e-mail, `user@host` or a hostname (`trux-01`, `sfpl-ai-01`) is not a password:
// that is the legitimate guidance the human is allowed to send as prose.
const isPathOrHost = (tk) =>
  tk.includes("/") ||
  tk.includes("\\") ||
  /@[\w.-]+[\w.]$/.test(tk) /* e-mail or user@host, but not P@ssw0rd! */ ||
  /^\d{1,3}(\.\d{1,3}){3}$/.test(tk) /* bare IP */ ||
  /\.(local|internal|localdomain|internal\.lan)$/.test(tk) ||
  /^[a-z][a-z0-9]*(-[a-z0-9]+){1,2}$/.test(tk) /* host-a, trux-01, sfpl-ai-01: lowercase segments */;

// Backstop for a 🔐 card: when the sentence literally hands over a secret ("password is hunter-2"),
// refuse it whatever the token looks like.
const GIVEN_CREDENTIAL_RE = /\b(?:password|passphrase|passwd|pass|pin|otp|2fa|one[- ]time code|verification code|token|secret)\s*(?:is|are|:|=|for)\s+\S{3,}/i;

export function credentialTokens(text) {
  const out = [];
  for (const raw of String(text ?? "").split(/\s+/)) {
    const tk = raw.replace(/^[^\w~.-]+|[^\w~.-]+$/g, "");
    if (tk.length < 6 || tk.length > 200 || isPathOrHost(tk)) continue;
    const hasDigit = /[0-9]/.test(tk);
    const hasSymbol = /[^\w]/.test(tk);
    const hasLetter = /[\p{L}]/u.test(tk);
    if (hasLetter && (hasDigit || hasSymbol)) out.push(tk);
  }
  if (!out.length && GIVEN_CREDENTIAL_RE.test(String(text ?? ""))) out.push("<given credential>");
  return out;
}

/** A one-word human hint for "this reply looks like a secret, do not send it here". */
export function looksSecret(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (/^-----BEGIN/.test(t)) return true;
  if (/^(?:\S+@[\w.-]+|[\w.-]+):(?:\S{4,})$/.test(t)) return true; // user@host:password
  const words = t.split(/\s+/).length;
  return words <= 2 && t.length >= 6 && !/[.?！!？]\s*$/.test(t) && /^[^ ]+$/.test(t) && /[^0-9]/.test(t);
}
