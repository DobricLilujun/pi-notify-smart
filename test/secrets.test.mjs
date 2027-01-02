// 🔐 the credential door: a blocked Pi asks a human, the browser encrypts, only this machine opens
// it once, and it goes to the waiting command - never to the model, never to a mailbox.
// Offline: mocked SMTP for the cards, a real HTTP server for the page, real child processes for the
// delivery, and the real `ssh` binary to prove SSH_ASKPASS works.
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { execFileSync, spawnSync } from "node:child_process";
import { isolateStore } from "./fixture.mjs";

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-secrets-"));
isolateStore();
const CLI = path.resolve(import.meta.dirname, "..", "cli.mjs");
const freePort = () =>
  new Promise((res) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
const PORT = await freePort();

process.env.PI_NOTIFY_CONFIG = path.join(SB, "config.json");
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_PAUSE = path.join(SB, "paused");
process.env.PI_NOTIFY_RUN_ROOT = SB;
process.env.PI_NOTIFY_CARDS_DIR = path.join(SB, "cards");
process.env.PI_NOTIFY_ATTACH_DIR = path.join(SB, "att");
process.env.PI_NOTIFY_AGENTS = path.join(SB, "agents.json");
process.env.PI_NOTIFY_WATCH_STATE = path.join(SB, "watch.json");
process.env.PI_NOTIFY_TL = path.join(SB, "tl.json");
process.env.PI_NOTIFY_TL_INDEX = path.join(SB, "tli.json");
process.env.PI_NOTIFY_SECRET_DIR = path.join(SB, "secret-requests");
process.env.PI_NOTIFY_SECRET_KEYS = path.join(SB, "secret-keys");
process.env.PI_NOTIFY_SECRET_ENC = path.join(SB, "secret-inbox");

const SECRET = "S3cr3t-Пароль-日本-🔐";
const BASE = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(
  process.env.PI_NOTIFY_CONFIG,
  JSON.stringify(
    {
      language: "en",
      email: { enabled: true, host: "127.0.0.1", port: 1, from: "Pi <pi@example.com>", to: ["human@example.com"], user: "human@example.com", pass: "x", imap: { enabled: false }, global: { enabled: true, to: ["human@example.com"] }, projects: {} },
      web: { enabled: true, port: PORT, baseUrl: BASE },
      notify: {},
      card: { renderImage: false },
    },
    null,
    2,
  ),
);

const vault = await import("../lib/vault.mjs");
const client = await import("../lib/assets/secret-client.js"); // the file the page loads
const inbox = await import("../lib/inbox.mjs");
const core = await import("../lib/core.mjs");

const prompts = await import("../lib/prompts.mjs");
const { startServer } = await import("../lib/webserver.mjs");

let ok = 0;
const fails = [];
const t = (cond, name, extra = "") => {
  if (cond) ok++;
  else fails.push(name);
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${extra}`}`);
};
const cliArgs = (...args) =>
  execFileSync(process.execPath, [CLI, ...args], { env: process.env, encoding: "utf8", maxBuffer: 8e6, timeout: 120_000 });
const cliJson = (...args) => {
  try {
    return JSON.parse(cliArgs(...args));
  } catch (e) {
    return { parseError: String(e?.message || e).slice(0, 200) };
  }
};
const noPlaintext = (label) => {
  // the probe files are where the test deliberately lets the child process capture the secret
// (that is the proof it arrived); everything the product writes must stay free of it
const PROBES = new Set(["child-out.json", "child-env.json", "askpass-marker.json.raw"]);
let found = "";
  try {
    found = execFileSync("grep", ["-rl", SECRET, SB], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .filter((f) => !PROBES.has(path.relative(SB, f)))
      .join("\n");
  } catch {
    found = ""; // grep exits 1 when nothing matches, which is exactly the result we want
  }
  t(found === "", `${label}: the secret is nowhere on disk`, found ? ` -> ${found.split("\n").map((f) => path.relative(SB, f)).join(",")}` : "");
};

const srv = await startServer(JSON.parse(fs.readFileSync(process.env.PI_NOTIFY_CONFIG, "utf8")), false);
t(Boolean(srv.server), "the reply server is up for the input page", srv.error);

// --- 1. the crypto, with the exact module the browser loads ---------------------------------
{
  const req = vault.newSecretRequest({ project: "demo", prompt: "root@db-1's password:", target: "root@db-1.internal", ttlMin: 10 });
  t(req.status === "open" && req.pub.length > 40, "a request carries its own ephemeral public key", `${req.id}`);
  const env = await client.seal(SECRET, { id: req.id, pubB64: req.pub });
  t(Object.keys(env).sort().join(",") === "ct,epk,id,iv,v", "the browser sends only an envelope", Object.keys(env).join(","));
  const rec = vault.receiveEnvelope(env);
  t(rec.ok && rec.bytes === Buffer.byteLength(SECRET) && !("value" in rec), "the server accepts the envelope and never receives the clear value", JSON.stringify(rec));
  t(vault.getSecretRequest(req.id).status === "delivered", "the input is recorded as delivered");
  const taken = vault.takeDeliveredSecret(req.id);
  t(taken.ok && taken.value === SECRET, "the local side decrypts it (browser ECDH+HKDF+AES-GCM <-> Node)", taken.error || "");
  const again = vault.takeDeliveredSecret(req.id);
  t(!again.ok && /exactly once/.test(again.error || ""), "a credential is usable exactly once", again.error);
  noPlaintext("crypto round trip");

  // hostile cases
  const a = vault.newSecretRequest({ project: "p", prompt: "x" });
  const b = vault.newSecretRequest({ project: "p", prompt: "y" });
  t(!vault.receiveEnvelope(vault.sealForTest("zz", { id: a.id, pubB64: b.pub })).ok, "an envelope sealed for another request is rejected");
  const c = vault.newSecretRequest({ project: "p", prompt: "z" });
  const good = vault.sealForTest("good", { id: c.id, pubB64: c.pub });
  t(!vault.receiveEnvelope({ ...good, ct: good.ct.slice(0, -4) + "AAAA" }).ok, "a tampered ciphertext is rejected (AES-GCM tag)");
  t(!vault.receiveEnvelope({ id: c.id, secret: "hunter2" }).ok, "plaintext is refused outright", "");
  const e = vault.newSecretRequest({ project: "p", prompt: "live", ttlMin: 1 });
  const ev = vault.receiveEnvelope(vault.sealForTest("x", { id: e.id, pubB64: e.pub }));
  t(ev.ok && vault.getSecretRequest(e.id).status === "delivered", "a live window accepts an input");
  const exp = vault.newSecretRequest({ project: "p", prompt: "old", ttlMin: 1 });
  vault.burn(exp.id, "expired");
  t(!vault.takeDeliveredSecret(exp.id).ok, "an expired window hands nothing over");
  noPlaintext("hostile cases");
}

// --- 2. the page and the POST endpoint -------------------------------------------------------
{
  const req = vault.newSecretRequest({ project: "demo", prompt: "root@db-1's password:", target: "root@db-1.internal", ttlMin: 10, note: "the ssh command is still running" });
  const url = `${BASE}/s/${req.id}?t=${req.token}`;
  const pageRes = await fetch(url);
  const html = await pageRes.text();
  t(pageRes.status === 200, "GET /s/<id> serves the input page");
  t(/type="password"/.test(html) && /autocomplete="one-time-code"/.test(html), "the field is a password field (no autocomplete, no history)");
  t(html.includes("/secret-client.js") && html.includes(req.pub), "the page loads the browser crypto module and carries the public key");
  t(pageRes.headers.get("cache-control") === "no-store", "the page is never cached");
  t(!html.includes("mailto:"), "the input page offers no e-mail path");
  const js = await fetch(`${BASE}/secret-client.js`);
  t(js.status === 200 && /javascript/.test(js.headers.get("content-type")) && (await js.text()).includes("export async function seal"), "the crypto module is served to the browser");
  t((await fetch(`${BASE}/s/${req.id}?t=wrong`)).status === 403, "a wrong token cannot open the page");
  t((await fetch(`${BASE}/s/nope?t=x`)).status === 404, "an unknown request id is 404");

  const plain = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: SECRET }) });
  const pr = await plain.json();
  t(plain.status === 400 && /envelope/.test(pr.error || ""), "a plaintext POST is refused (the page encrypts, nothing else is accepted)", pr.error);

  const env = await client.seal(SECRET, { id: req.id, pubB64: req.pub });
  const post = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
  const out = await post.json();
  t(post.status === 200 && out.ok && out.bytes === Buffer.byteLength(SECRET) && !JSON.stringify(out).includes(SECRET), "the browser's envelope is accepted and answered with metadata only", JSON.stringify(out));
  const replay = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
  const rr = await replay.json();
  t(!rr.ok, "the same envelope cannot be posted twice", rr.error);
  noPlaintext("page + endpoint");
}

// --- 3. the card: 🔐 by mail, with a page link and NO mailto ---------------------------------
{
  const sent = [];
  const send = async (m) => {
    sent.push(m);
    return { channel: "email", ok: true, messageId: `<sec-${sent.length}@example.com>` };
  };
  const r = await core.requestSecret({ project: "demo", session_id: "sid-sec-1", prompt: "root@db-1's password:", target: "root@db-1.internal", ttlMin: 12, send });
  const mail = sent[0];
  t(r.ok && r.delivered.join() === "email", "a 🔐 card is mailed", JSON.stringify(r.deliveries || r));
  t(/INPUT NEEDED/i.test(mail.subject) && /#pn:/.test(mail.subject), "the subject says input needed and carries the card tag", mail.subject);
  t(mail.html.includes("🔐") && mail.html.includes("/s/"), "the card links to the encrypted input page");
  t(!/mailto:/.test(mail.html) && !/mailto:/.test(mail.text), "a secret card offers NO reply-by-mail button, on purpose");
  t(mail.text.includes("Gmail"), "and the mail explains why the password must not be typed into it");
  const q = inbox.getQuestion(r.question_id);
  t(q.kind === "secret" && q.secretId === r.secret.id, "the card is a secret question bound to the vault request", JSON.stringify({ kind: q.kind, secretId: q.secretId }));
  const reply = inbox.recordReply(q.id, q.token, SECRET, "email");
  t(!reply.ok && /input page/.test(reply.error || ""), "a human who replies to that mail with a password is refused", reply.error);
  const sneaky = inbox.recordReply(q.id, q.token, "the ssh password on trux-01 is Pr0be!Xy-9988", "email");
  t(!sneaky.ok, "a password hidden inside a sentence is refused too", sneaky.error || "");
  const given = inbox.recordReply(q.id, q.token, "password is hunter-2", "email");
  t(!given.ok, "a reply that literally hands a password over is refused by the phrase backstop", given.error || "");
  const prose = inbox.recordReply(q.id, q.token, "use the deploy key, there is no password", "email");
  t(prose.ok, "prose guidance is still accepted (it is not a credential)");
  const paths = inbox.recordReply(q.id, q.token, "use ~/.ssh/id_ed25519 on host-a or sfpl-ai-01, root@db-1.internal", "email");
  t(paths.ok, "paths, hostnames and user@host guidance are not mistaken for a credential", paths.error || "");
  // ... and the human is told once where the password does belong
  const mailsBefore = sent.length;
  const { notifySecretByMail } = await import("../lib/notify.mjs");
  const hint = await notifySecretByMail(q, (await import("../lib/config.mjs")).loadConfig(), { send });
  t(hint.ok && sent.length === mailsBefore + 1, "a refused password earns one mail pointing at the page", JSON.stringify(hint));
  t(sent[sent.length - 1].text.includes("/s/") && !sent[sent.length - 1].text.includes(SECRET), "that mail carries the page link and never repeats the secret");
  noPlaintext("card + reply rules");
}

// --- 4. ⏸ the blocked card (native prompt / consent) -----------------------------------------
{
  const sent = [];
  const send = async (m) => {
    sent.push(m);
    return { channel: "email", ok: true, messageId: `<blk-${sent.length}@example.com>` };
  };
  const r = await core.requestBlocked({ project: "demo", session_id: "sid-sec-2", promptKind: "confirm", title: "Allow rm -rf of the 40 GB run folder?", body: "Pi stopped in front of a confirmation prompt.", options: ["yes, delete it", "no, keep it"], waitingSec: 45, send });
  const mail = sent[0];
  t(r.ok, "a ⏸ card is mailed");
  t(/Pi is waiting for you/i.test(mail.subject) && mail.html.includes("⏸"), "the subject and icon say Pi is STOPPED", mail.subject);
  t(/mailto:/.test(mail.html) && /yes, delete it/.test(mail.html), "unlike a secret card, it answers by one click");
  const resolved = core.resolveBlocked(r.question_id, "answered in the Pi interface");
  t(resolved && inbox.getQuestion(r.question_id).closedAt != null, "answering the native prompt closes the card (no more reminders)", inbox.getQuestion(r.question_id).closedReason);
}

// --- 5. the CLI door, end to end: request → page → `secret run` into stdin -------------------
{
  const req = cliJson("secret", "request", "--project", "demo", "--session", "sid-cli", "--prompt", "root@db-1's password:", "--target", "root@db-1.internal", "--ttl", "20");
  t(req.question_id && req.secret?.id && req.secret.input_page.includes("/s/"), "`secret request` creates the card + window (mail fails on purpose here)", JSON.stringify(req).slice(0, 180));
  const id = req.secret.id;
  const st = cliJson("secret", "status");
  t(st.open >= 1 && st.requests.some((r) => r.id === id), "`secret status` lists the open windows without leaking anything", JSON.stringify(st).slice(0, 140));

  const url = `${BASE}/s/${id}?t=${req.secret.input_page.split("t=")[1]}`;
  const env = await client.seal(SECRET, { id, pubB64: vault.getSecretRequest(id).pub });
  const post = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
  t((await post.json()).ok, "the human's encrypted input lands (through the real HTTP endpoint)");

  // the secret must reach the child through stdin, and never through argv
  const probe = path.join(SB, "stdin-probe.mjs");
  fs.writeFileSync(probe, "import fs from 'node:fs';const got=fs.readFileSync(0,'utf8').replace(/\\n$/,'');fs.writeFileSync(process.env.OUT, JSON.stringify({ got, argv: process.argv.slice(1), cmd: process.execPath }));");
  const out = path.join(SB, "child-out.json");
  const run = spawnSync(process.execPath, [CLI, "secret", "run", id, "--stdin", "--timeout", "30", "--", process.execPath, probe], { env: { ...process.env, OUT: out }, encoding: "utf8", timeout: 60_000 });
  const summary = JSON.parse(run.stdout || "{}");
  const child = JSON.parse(fs.readFileSync(out, "utf8"));
  t(summary.ok && summary.exitCode === 0 && summary.delivered_via === "stdin", "`secret run` hands the credential to the waiting command", run.stdout?.slice(0, 200) + run.stderr?.slice(0, 160));
  t(child.got === SECRET, "the command received exactly what the human typed");
  t(!JSON.stringify(child.argv).includes(SECRET) && !run.stdout.includes(SECRET), "the credential never appears in argv, stdout or the CLI's JSON report");
  t(!fs.existsSync(path.join(process.env.PI_NOTIFY_SECRET_KEYS, `${id}.key`)), "the private key is destroyed after use");
  const gone = cliJson("secret", "wait", id, "--timeout", "2");
  t(!gone.ok, "the window cannot be served twice", JSON.stringify(gone).slice(0, 120));

  // env-var delivery
  const req2 = cliJson("secret", "request", "--project", "demo", "--prompt", "sudo password:", "--target", "build-1");
  const id2 = req2.secret.id;
  await fetch(`${BASE}/s/${id2}?t=${req2.secret.input_page.split("t=")[1]}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await client.seal(SECRET, { id: id2, pubB64: vault.getSecretRequest(id2).pub })) });
  const out2 = path.join(SB, "child-env.json");
  fs.writeFileSync(path.join(SB, "env-probe.mjs"), "import fs from 'node:fs';fs.writeFileSync(process.env.OUT, JSON.stringify({ got: process.env.PW || '', argv: process.argv.slice(1) }));");
  const run2 = spawnSync(process.execPath, [CLI, "secret", "run", id2, "--env", "PW", "--timeout", "30", "--", process.execPath, path.join(SB, "env-probe.mjs")], { env: { ...process.env, OUT: out2 }, encoding: "utf8", timeout: 60_000, cwd: SB });
  t(fs.existsSync(out2) && JSON.parse(fs.readFileSync(out2, "utf8")).got === SECRET, "--env hands it over as an environment variable", `${run2.stdout || ""}${run2.stderr || ""}`.slice(0, 200));
  noPlaintext("CLI door");
}

// --- 6. SSH_ASKPASS: the real ssh binary calls our helper and gets the password --------------
{
  const req = cliJson("secret", "request", "--project", "demo", "--prompt", "root@127.0.0.1's password:", "--target", "root@127.0.0.1", "--ttl", "10");
  const id = req.secret?.id;
  t(Boolean(id), "a window exists for the ssh run", JSON.stringify(req).slice(0, 120));
  await fetch(req.secret.input_page, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await client.seal(SECRET, { id, pubB64: vault.getSecretRequest(id).pub })) });
  const marker = path.join(SB, "askpass-marker.json");
  // wrapper: proves ssh really invoked SSH_ASKPASS, and records what the helper returned
  const wrapper = path.join(SB, "askpass-wrapper.sh");
  fs.writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      `V=$("${process.execPath}" ${JSON.stringify(CLI)} secret askpass ${id} --timeout 25 2>"${path.join(SB, "askpass-err.txt")}")`,
      `printf '%s' "$V" > "${marker}.raw"`,
      `printf '%s\n' "$V"`,
    ].join("\n"),
    { mode: 0o755 },
  );
  const res = spawnSync("ssh", ["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no", "-o", "NumberOfPasswordPrompts=1", "-o", "ConnectTimeout=5", "root@127.0.0.1", "true"], {
    env: { ...process.env, SSH_ASKPASS: wrapper, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" },
    encoding: "utf8",
    timeout: 40_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const raw = fs.existsSync(`${marker}.raw`) ? fs.readFileSync(`${marker}.raw`, "utf8").replace(/\n$/, "") : "";
  t(fs.existsSync(`${marker}.raw`), "ssh invoked SSH_ASKPASS, so the helper really runs inside the blocked command", (res.stderr || "").slice(0, 140));
  t(raw === SECRET, "and the helper returned exactly the credential the human typed", `${raw.length} bytes`);
  t(!fs.existsSync(path.join(process.env.PI_NOTIFY_SECRET_KEYS, `${id}.key`)), "the key is burned after ssh consumed it");
  const sshFailed = res.status !== 0; // expected: nothing listens for a real auth on 127.0.0.1
  t(sshFailed, "the run then continues on its own path (ssh proceeded past the prompt)", String(res.status));
  noPlaintext("SSH_ASKPASS");
}

// --- 7. release / cancel: an answered input is never destroyed -------------------------------
{
  const open = cliJson("secret", "request", "--project", "demo", "--prompt", "abandoned:", "--ttl", "10");
  const rel = cliJson("secret", "release", open.secret.id);
  t(rel.ok && rel.status === "cancelled", "release cancels a window nobody answered", JSON.stringify(rel));
  const answered = cliJson("secret", "request", "--project", "demo", "--prompt", "answered:", "--ttl", "10");
  await fetch(answered.secret.input_page, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await client.seal(SECRET, { id: answered.secret.id, pubB64: vault.getSecretRequest(answered.secret.id).pub })) });
  const rel2 = cliJson("secret", "release", answered.secret.id);
  t(rel2.ok && rel2.kept === "delivered", "release never destroys an input the human already gave", JSON.stringify(rel2));
  const taken = cliArgs("secret", "take", answered.secret.id);
  t(taken === SECRET, "and it is still usable afterwards");
  noPlaintext("release/cancel");
}

// --- 8. detection of the blocked state (what the extension watches) --------------------------
{
  // the detector itself, including the shapes that used to slip through
  const credCases = {
    "trux-01 password is Probe-S3cr3t-日本-🔐-RotatedAfter": true,
    "hunter2": true,
    "Ab-2027!x": true,
    "the password is hunter-2": true,
    "pass: letmein": true,
    "use the deploy key, there is no password needed": false,
    "use ~/.ssh/id_ed25519 instead": false,
    "run it on host-a or sfpl-ai-01": false,
    "root@db-1.internal": false,
    "https://wiki.local/creds": false,
    "10.6.32.15": false,
    "Docker GitHub Overleaf": false,
  };
  for (const [text, want] of Object.entries(credCases)) {
    const got = vault.credentialTokens(text).length > 0;
    t(got === want, `credential token ${want ? "caught" : "ignored"}: ${JSON.stringify(text.slice(0, 46))}`, JSON.stringify(vault.credentialTokens(text)));
  }

  const promptCases = {
    "root@db-1.internal's password:": true,
    "Enter passphrase for key '/home/ubadmin/.ssh/id_ed25519':": true,
    "[sudo] password for ubadmin:": true,
    "Please enter your 2FA code:": true,
    "Last login: Thu Jan 1 10:00:00 on pts/0": false,
    "The password was rotated last week.": false,
  };
  for (const [text, want] of Object.entries(promptCases)) {
    const got = prompts.detectCredentialPrompt(text).matched;
    t(got === want, `prompt ${want ? "detected" : "ignored"}: ${JSON.stringify(text.slice(0, 46))}`, String(got));
  }
  const cmds = { "ssh root@db-1.internal true": true, "scp a.txt deploy@build-1:/srv/": true, "ssh -o BatchMode=yes root@db-1 true": false, "sshpass -p x ssh root@db-1": false, "echo done": false };
  for (const [cmd, want] of Object.entries(cmds)) t(prompts.isInteractiveCredentialCommand(cmd) === want, `command classified: ${JSON.stringify(cmd)}`);
  const hint = prompts.secureRerunHint("/p/cli.mjs", "s9", "ssh root@db-1");
  t(hint.viaAskpass.includes("SSH_ASKPASS_REQUIRE=force") && hint.viaStdin.includes("--stdin"), "the hint the agent gets shows both safe ways to consume it");
}

srv.server?.close();
fs.rmSync(SB, { recursive: true, force: true });
console.log(`\nsecrets.test: ${ok} ok, ${fails.length} fail`);
if (fails.length) process.exit(1);
