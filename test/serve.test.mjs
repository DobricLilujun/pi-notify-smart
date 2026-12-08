// Regression test for `cli.mjs serve`: the reply polling must start from the ROUTING.
// A level/account that declares an IMAP mailbox is the opt-in; the legacy global
// email.imap.enabled flag is no longer the only way to get one (and used to be, which
// silently lost every human reply for anyone configured through set-sender / setup).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PN_TEST_PORT || 8899);
const SERVE_RUN = fs.mkdtempSync(path.join(os.tmpdir(), "pn-serve-run-"));
let ok = 0;
let bad = 0;
const res = (label, cond, detail = "") => {
  if (cond) {
    ok++;
    console.log(`  ok   ${label}`);
  } else {
    bad++;
    console.log(`  FAIL ${label}  ${String(detail).slice(0, 300)}`);
  }
};

function sandbox(withImap) {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), "pn-serve-"));
  const cfgPath = path.join(sb, "config.json");
  const cfg = {
    language: "en",
    web: { port: PORT, baseUrl: `http://127.0.0.1:${PORT}`, ttlMinutes: 120 },
    sms: { enabled: false },
    email: {
      enabled: true,
      from: "Agent <agent@mail.test>",
      host: "smtp.test",
      port: 587,
      secure: false,
      user: "agent@mail.test",
      passRef: "env:PN_T_PASS",
      global: { enabled: true, to: ["human@mail.test"], account: "a1" },
      projects: {},
      sessions: {},
      accounts: {},
    },
    notify: { reminder: { enabled: false } },
  };
  if (withImap) {
    // ONLY an account + the global level declare the mailbox: no legacy email.imap block
    cfg.email.accounts.a1 = {
      smtp: { host: "smtp.test", port: 587, secure: false, user: "agent@mail.test", passRef: "env:PN_T_PASS" },
      imap: { host: "imap.test", port: 143, secure: false, user: "agent@mail.test", mailbox: "INBOX", passRef: "env:PN_T_PASS" },
    };
    cfg.email.global.account = "a1";
  } else {
    cfg.email.accounts.a1 = { smtp: { host: "smtp.test", port: 587, secure: false, user: "agent@mail.test", passRef: "env:PN_T_PASS" } };
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return { sb, cfgPath };
}

function serveOutput(withImap) {
  const { cfgPath } = sandbox(withImap);
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, "cli.mjs"), "serve"], {
      env: {
        ...process.env,
        PI_NOTIFY_CONFIG: cfgPath,
        PI_NOTIFY_RUN_ROOT: SERVE_RUN,
        PI_NOTIFY_INBOX: path.join(os.tmpdir(), "pn-serve-inbox.json"),
        PI_NOTIFY_STATE: path.join(os.tmpdir(), "pn-serve-state.json"),
        // every store path is explicit: an inherited PI_NOTIFY_* (or this machine's store
        // pointer) must never point the serve loop at the production store
        PI_NOTIFY_NO_STORE_POINTER: "1",
        PI_NOTIFY_PAUSE: path.join(SERVE_RUN, "paused"),
        PI_NOTIFY_SECRETS_DIR: path.join(SERVE_RUN, "secrets"),
        PI_NOTIFY_CARDS_DIR: path.join(SERVE_RUN, "cards"),
        PI_NOTIFY_TUNNEL: path.join(SERVE_RUN, "tunnel.json"),
        PI_NOTIFY_TL: path.join(SERVE_RUN, "timeline.json"),
        PI_NOTIFY_TL_INDEX: path.join(SERVE_RUN, "timeline-index.json"),
        PI_NOTIFY_WEB_PORT: String(PORT),
        PN_T_PASS: "test-password",
      },
    });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    setTimeout(() => {
      try {
        p.kill("SIGKILL");
      } catch {}
      resolve(out);
    }, 4000);
  });
}

console.log("\n== serve: the reply mailbox comes from the routing ==");
const withImap = await serveOutput(true);
res("serve starts the IMAP poll when a level/account declares a mailbox", /IMAP poll every \d+s \(1 mailbox/.test(withImap), withImap);
res("that mailbox is named in the log", /imap\.test|agent@mail\.test/.test(withImap), withImap.split("\n").find((l) => /IMAP poll/.test(l)));

console.log("\n== serve: nothing is polled when nobody configured a mailbox ==");
const noImap = await serveOutput(false);
res("serve says the poll is disabled instead of pretending", /IMAP poll disabled/.test(noImap), noImap);
res("no poll loop is started", !/IMAP poll every/.test(noImap), noImap);

console.log(`\n== ${ok} ok / ${bad} FAIL ==`);
process.exit(bad ? 1 : 0);
