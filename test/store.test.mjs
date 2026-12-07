// 1.3.2: WHERE the store lives. PI_NOTIFY_* > store pointer > package folder, plus `store migrate`
// and the mail connect timeout (a dead mailbox must not hang a caller for minutes).
// Everything runs in a /tmp sandbox with its OWN pointer file: the real ~/.config is never touched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CLI = path.join(ROOT, "cli.mjs");

let n = 0;
const fails = [];
const ok = (c, label, extra = "") => {
  n++;
  if (c) console.log(`  ok   ${label}`);
  else {
    fails.push(label);
    console.log(`  FAIL ${label} ${String(extra).slice(0, 240)}`);
  }
};

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-store-"));
const env = (over = {}) => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: path.join(SB, "xdg-should-not-be-used"),
  // the judge reads ~/.pi/agent/{settings,models}.json; if the real Pi model is configured but
  // unreachable, its resolve+fallback can burn 35s and the bounded-mail assertions (20s) fail.
  // A sandbox PI_CONFIG_DIR makes the judge fail fast, exactly as on a machine without Pi.
  PI_CONFIG_DIR: path.join(SB, "pi-empty"),
  ...over,
});

const run = (args, over = {}, timeout = 60_000) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: env(over), encoding: "utf8", timeout });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {}
  return { code: r.status, json, stdout: r.stdout || "", stderr: r.stderr || "" };
};

console.log("\n== store location: env > pointer > package ==");

// --- 1. with PI_NOTIFY_* the answer is the environment, and `store where` says so
const A = path.join(SB, "A");
const withEnv = { PI_NOTIFY_CONFIG: path.join(A, "config.json"), PI_NOTIFY_RUN_ROOT: A, PI_NOTIFY_STORE_POINTER: path.join(SB, "pointer-A.json") };
const w1 = run(["store", "where"], withEnv);
ok(w1.code === 0 && w1.json?.ok, "`store where` answers", w1.stderr.slice(0, 200));
ok(w1.json?.source === "env" || w1.json?.store?.source === "env", "with PI_NOTIFY_* the source is env", JSON.stringify(w1.json?.store?.source));
ok(w1.json?.store?.config === path.join(A, "config.json"), "and the config is the one from the environment", w1.json?.store?.config);

// --- 2. without PI_NOTIFY_*, a pointer is followed instead of the package folder
const B = path.join(SB, "B");
fs.mkdirSync(B, { recursive: true });
const ptrB = path.join(SB, "pointer-B.json");
fs.writeFileSync(
  ptrB,
  JSON.stringify({ config: path.join(B, "config.json"), runRoot: B, secretsDir: path.join(B, "secrets"), inbox: path.join(B, "inbox.json"), state: path.join(B, "state.json") }, null, 2),
);
const w2 = run(["store", "where"], { PI_NOTIFY_STORE_POINTER: ptrB });
ok(w2.json?.store?.source === "pointer", "with only a pointer file, the source is pointer", JSON.stringify(w2.json?.store?.source));
ok(w2.json?.store?.config === path.join(B, "config.json"), "and the store is the one the pointer names", w2.json?.store?.config);
ok(!w2.json?.store?.config?.startsWith(ROOT), "nothing is resolved inside the npm package folder", w2.json?.store?.config);

// --- 3. env still wins over a pointer
const w3 = run(["store", "where"], { ...withEnv, PI_NOTIFY_STORE_POINTER: ptrB });
ok(w3.json?.store?.config === path.join(A, "config.json"), "PI_NOTIFY_* wins over the pointer", w3.json?.store?.config);

// --- 4. neither env nor pointer: the package folder, and the pointer is REFUSED (never pinned by accident)
const w4 = run(["store", "where"], { PI_NOTIFY_STORE_POINTER: path.join(SB, "pointer-none.json") });
ok(w4.json?.store?.source === "package", "with nothing set, the source is package", JSON.stringify(w4.json?.store?.source));
const w5 = run(["store", "pointer"], { PI_NOTIFY_STORE_POINTER: path.join(SB, "pointer-none.json") });
ok(w5.json?.ok === false && /not chosen on purpose/i.test(w5.json?.reason || ""), "a package-resolved store refuses to write the pointer", JSON.stringify(w5.json));
ok(!fs.existsSync(path.join(SB, "pointer-none.json")), "and no pointer file appears", "");

// --- 5. an intentional store DOES write a pointer, and the pointer holds paths only
const C = path.join(SB, "C");
const ptrC = path.join(SB, "pointer-C.json");
const w6 = run(["store", "pointer"], { PI_NOTIFY_CONFIG: path.join(C, "config.json"), PI_NOTIFY_RUN_ROOT: C, PI_NOTIFY_SECRETS_DIR: path.join(C, "secrets"), PI_NOTIFY_STORE_POINTER: ptrC });
ok(w6.json?.ok === true && fs.existsSync(ptrC), "with PI_NOTIFY_* set, the pointer is written", JSON.stringify(w6.json).slice(0, 200));
const ptrTxt = fs.existsSync(ptrC) ? fs.readFileSync(ptrC, "utf8") : "";
ok(/"config":/.test(ptrTxt) && !/(pass|token|secret)\s*:\s*"/i.test(ptrTxt.replace(/secretsDir/g, "")), "the pointer contains paths, never a secret", ptrTxt.slice(0, 200));
ok((fs.statSync(ptrC).mode & 0o777) === 0o600, "the pointer file is 0600", (fs.statSync(ptrC).mode & 0o777).toString(8));

// --- 6. a sandbox may never become the machine pointer, and a stale pointer entry is ignored
const REAL_PTR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "pi-notify-smart", "store.json");
const before = fs.existsSync(REAL_PTR) ? fs.readFileSync(REAL_PTR, "utf8") : null;
const leak = run(["store", "pointer"], { PI_NOTIFY_CONFIG: path.join(C, "config.json"), PI_NOTIFY_RUN_ROOT: C });
ok(leak.json?.ok === false && /temp folder/i.test(leak.json?.reason || ""), "a /tmp store refuses to write the machine-wide pointer", JSON.stringify(leak.json).slice(0, 200));
const after = fs.existsSync(REAL_PTR) ? fs.readFileSync(REAL_PTR, "utf8") : null;
ok(before === after, "and the real ~/.config pointer is untouched by a sandbox run", before === after ? "unchanged" : "OVERWRITTEN");

const STALE = path.join(SB, "stale");
fs.mkdirSync(STALE, { recursive: true });
const ptrStale = path.join(SB, "pointer-stale.json");
fs.writeFileSync(ptrStale, JSON.stringify({ config: path.join(STALE, "config.json"), runRoot: STALE, cardsDir: "/tmp/pn-does-not-exist-12345/cards", tunnel: "/tmp/pn-does-not-exist-12345/tunnel.json" }));
const w7 = run(["store", "where"], { PI_NOTIFY_STORE_POINTER: ptrStale });
ok(w7.json?.store?.cards === path.join(STALE, "cards"), "a pointer entry pointing at a dead folder is ignored, not obeyed", w7.json?.store?.cards);

console.log("\n== store migrate: a store created in the wrong place, moved to the right one ==");
const STRAY = path.join(SB, "stray");
const DST = path.join(SB, "dst");
fs.mkdirSync(path.join(STRAY, "cards"), { recursive: true });
fs.mkdirSync(path.join(STRAY, "secrets"), { recursive: true });
fs.writeFileSync(path.join(STRAY, "config.json"), JSON.stringify({ email: { enabled: true, from: "agent@example.org", accounts: {}, projects: {}, sessions: {}, global: { enabled: true, to: ["you@example.org"] } }, passRef: "file:" + path.join(STRAY, "secrets", "x.smtp.txt") }, null, 2));
fs.writeFileSync(path.join(STRAY, "secrets", "x.smtp.txt"), "app-password-never-printed");
fs.writeFileSync(path.join(STRAY, "inbox.json"), JSON.stringify({ questions: [], replies: [] }));
fs.writeFileSync(path.join(STRAY, "state.json"), "{}");
fs.writeFileSync(path.join(STRAY, "cards", "c1.png"), "PNG");

const ptrD = path.join(SB, "pointer-D.json");
const m1 = run(["store", "migrate", "--from", STRAY], { PI_NOTIFY_CONFIG: path.join(DST, "config.json"), PI_NOTIFY_RUN_ROOT: DST, PI_NOTIFY_SECRETS_DIR: path.join(DST, "secrets"), PI_NOTIFY_STORE_POINTER: ptrD });
ok(m1.code === 0 && m1.json?.ok, "`store migrate` runs", (m1.stderr || "").slice(0, 200));
ok(fs.existsSync(path.join(DST, "config.json")), "config.json moved to the configured store", m1.json?.config);
ok(fs.existsSync(path.join(DST, "secrets", "x.smtp.txt")) && fs.readFileSync(path.join(DST, "secrets", "x.smtp.txt"), "utf8") === "app-password-never-printed", "the secret file moved with it", m1.json?.moved?.secrets);
ok(fs.existsSync(path.join(DST, "cards", "c1.png")), "cards moved too", JSON.stringify(m1.json?.moved?.cards));
ok(fs.existsSync(path.join(DST, "inbox.json")) && fs.existsSync(path.join(DST, "state.json")), "inbox + state moved too", JSON.stringify(m1.json?.moved));
ok(fs.existsSync(path.join(STRAY, "config.json")), "the old store is left in place (a copy, not a move)", "");
ok(fs.existsSync(ptrD), "and the pointer is written so env-less processes find the new place", ptrD);

const m2 = run(["store", "migrate", "--from", STRAY], { PI_NOTIFY_CONFIG: path.join(DST, "config.json"), PI_NOTIFY_RUN_ROOT: DST, PI_NOTIFY_SECRETS_DIR: path.join(DST, "secrets"), PI_NOTIFY_STORE_POINTER: ptrD });
ok((m2.json?.moved?.config?.skipped || "").includes("already exists"), "a second migrate refuses to overwrite config.json", JSON.stringify(m2.json?.moved?.config));
const m3 = run(["store", "migrate", "--from", STRAY, "--force"], { PI_NOTIFY_CONFIG: path.join(DST, "config.json"), PI_NOTIFY_RUN_ROOT: DST, PI_NOTIFY_SECRETS_DIR: path.join(DST, "secrets"), PI_NOTIFY_STORE_POINTER: ptrD });
ok(m3.json?.ok && m3.json?.moved?.config?.copied, "--force overwrites on purpose", JSON.stringify(m3.json?.moved?.config));
const m4 = run(["store", "migrate", "--from", DST], { PI_NOTIFY_CONFIG: path.join(DST, "config.json"), PI_NOTIFY_RUN_ROOT: DST, PI_NOTIFY_STORE_POINTER: path.join(SB, "pointer-E.json") });
ok(m4.json?.ok && /this store IS/.test(m4.json?.nothing || ""), "migrating a store onto itself says so instead of copying", JSON.stringify(m4.json).slice(0, 160));

console.log("\n== a dead mailbox costs seconds, not minutes ==");
const D = path.join(SB, "D");
fs.mkdirSync(D, { recursive: true });
fs.writeFileSync(
  path.join(D, "config.json"),
  JSON.stringify(
    {
      email: {
        enabled: true,
        from: "agent@example.org",
        to: "you@example.org",
        host: "10.255.255.1", // TEST-NET: no route, connects simply hang unless a timeout exists
        port: 587,
        secure: false,
        user: "agent@example.org",
        pass: "x",
        connectTimeoutMs: 1500,
        accounts: {},
        projects: {},
        sessions: {},
        global: { enabled: true, to: ["you@example.org"] },
      },
      sms: { enabled: false },
      web: { port: 8899, baseUrl: "http://127.0.0.1:8899" },
    },
    null,
    2,
  ),
);
fs.writeFileSync(path.join(D, "inbox.json"), JSON.stringify({ questions: [], replies: [] }));
const t0 = Date.now();
const t1 = run(["prefs", "test", "--project", "pn-store"], { PI_NOTIFY_CONFIG: path.join(D, "config.json"), PI_NOTIFY_RUN_ROOT: D, PI_NOTIFY_SECRETS_DIR: path.join(D, "secrets"), PI_NOTIFY_STORE_POINTER: path.join(SB, "pointer-F.json") }, 30_000);
const dur = Date.now() - t0;
ok(t1.code === 0 && t1.json, "`prefs test` against an unreachable host still answers", (t1.stderr || "").slice(0, 200));
ok(dur < 20_000, `and it comes back in ${dur}ms (bounded by email.connectTimeoutMs)`, dur);
const emailDelivery = (t1.json?.deliveries || []).find((d) => d.channel === "email");
ok(emailDelivery && !emailDelivery.ok, "the failure is reported as a failed delivery, not a hang", JSON.stringify(emailDelivery));

console.log(`\n== ${n - fails.length} ok / ${fails.length} FAIL (sandbox ${SB}) ==`);
if (fails.length) process.exitCode = 1;
