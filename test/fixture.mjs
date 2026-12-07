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
