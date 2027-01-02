// One committed base config for every sandboxed suite.
// The developer's own config.json is gitignored and full of real accounts: a suite that
// copies it works on the laptop and dies in a fresh clone (and it reads real settings).
// So the suites copy this fixture instead: same shape, fake credentials, absolute
// passRef files under test/fixtures/store (mode 0600, fake content).
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
export const FIXTURE = path.join(ROOT, "test", "fixtures", "config.base.json");
export const FIXTURE_SECRETS = path.join(ROOT, "test", "fixtures", "store");

// Copy the fixture INTO a sandbox and re-point both global passRefs at copies inside that
// sandbox, so a suite can only ever read/write its own secret files.
export function seedConfig(sandbox, { secretsDir } = {}) {
  const cfgPath = path.join(sandbox, "config.json");
  const secDir = secretsDir || path.join(sandbox, "secrets");
  fs.mkdirSync(secDir, { recursive: true });
  const c = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  for (const [ref, file] of [
    [c.email.passRef, "global.smtp.txt"],
    [c.email.imap?.passRef, "global.imap.txt"],
  ]) {
    if (!ref) continue;
    const dst = path.join(secDir, file);
    fs.copyFileSync(path.join(FIXTURE_SECRETS, file), dst);
    fs.chmodSync(dst, 0o600);
  }
  c.email.passRef = `file:${path.join(secDir, "global.smtp.txt")}`;
  if (c.email.imap) c.email.imap.passRef = `file:${path.join(secDir, "global.imap.txt")}`;
  fs.writeFileSync(cfgPath, JSON.stringify(c, null, 2));
  return cfgPath;
}

// Every PI_NOTIFY_* a machine can export (the systemd unit, mcp.json, this developer's shell):
// a suite that overrides only the keys it uses would otherwise resolve the OTHERS to the
// production store - it could read real settings and even write them (that is how pausing the
// production store for one minute broke test/cards.test.mjs). So suites start from nothing.
const PI_NOTIFY_KEYS = [
  "CONFIG", "RUN_ROOT", "CARDS_DIR", "ATTACH_DIR", "STATE", "SECRETS_DIR", "INBOX", "PAUSE", "TUNNEL",
  "TL", "TL_INDEX", "SESSIONS_DIR", "SESSIONS", "STORE_POINTER", "WEB_PORT", "DEFAULT_TO", "WATCH_STATE", "AGENTS", "SECRET_DIR", "SECRET_KEYS", "SECRET_ENC",
  "LEVEL", "ACCOUNT", "SMS_USER", "SMS_PASS", "NO_STORE_POINTER",
];

/** Delete every inherited PI_NOTIFY_* and forbid the machine store pointer. Call BEFORE setting the sandbox env. */
export function isolateStore() {
  for (const k of PI_NOTIFY_KEYS) delete process.env[`PI_NOTIFY_${k}`];
  // also drop the MCP/UI convenience variables that configure a sender
  for (const k of Object.keys(process.env)) if (/^PI_NOTIFY_(SMTP|IMAP)_/.test(k)) delete process.env[k];
  process.env.PI_NOTIFY_NO_STORE_POINTER = "1";
}
