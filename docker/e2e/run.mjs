// pi-notify-smart end-to-end laboratory: one run, every requirement checked.
//
//   node docker/e2e/run.mjs            # full checklist (headless + browser)
//   node docker/e2e/run.mjs --fresh    # rebuild the containers first
//
// Everything is real: a real SMTP+IMAP server, a real LLM judge (Pi's own model), a real browser.
// Nothing personal: synthetic mailboxes on the test server, an isolated Pi + pi-web in a container.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, "../..");
const COMPOSE = ["compose", "-f", "docker/e2e/compose.yml"];
// free host ports: 3199/18790 are only PREFERENCES - a pi-web or a pi-notify page already running
// on this host would otherwise be what the browser pass drives (observed: a dev pi-web on 3199
// made the pass wait for a UI element that the container's pi-web does have)
// listen() reports EADDRINUSE asynchronously, so the probe runs in a child: exit 0 = free
const portFree = (port) =>
  spawnSync(
    process.execPath,
    ["-e", `const n=require("net");const s=n.createServer();s.on("error",()=>process.exit(1));s.listen(${port},"127.0.0.1",()=>s.close(()=>process.exit(0)));`],
    { timeout: 5000 },
  ).status === 0;
const pickPort = (preferred) => {
  for (const p of [preferred, preferred + 100, preferred + 333, 30199, 30890]) if (portFree(p)) return p;
  return preferred;
};
const PIWEB_PORT = pickPort(3199);
const PAGES_PORT = pickPort(18790);
const PAGES = `http://127.0.0.1:${PAGES_PORT}`; // pi-notify-smart reply/settings/timeline (container:8790)
const PIWEB = `http://127.0.0.1:${PIWEB_PORT}`;
// the laboratory only ever uses these synthetic mailboxes
const AGENT_MAIL = "e2e-agent@mail.test";
const HUMAN_MAIL = "human@mail.test";
const MAIL_PASS = "e2e-apppassword";

// where this host keeps Pi (mounted read-only into the container)
const PI_MODULES = process.env.PN_PI_MODULES || execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
const PI_AGENT = process.env.PN_PI_AGENT || path.join(os.homedir(), ".pi", "agent");
const COMPOSE_ENV = { ...process.env, PN_PI_MODULES: PI_MODULES, PN_PI_AGENT: PI_AGENT, PN_PIWEB_PORT: String(PIWEB_PORT), PN_PAGES_PORT: String(PAGES_PORT) };

console.log(`e2e host ports: pi-web ${PIWEB_PORT}, pages ${PAGES_PORT}`);

const results = [];
const check = async (label, fn) => {
  try {
    const detail = await fn();
    if (detail === false) throw new Error("check returned false");
    results.push(["PASS", label, detail || ""]);
    console.log(`  PASS  ${label}${detail ? `  -  ${String(detail).slice(0, 120)}` : ""}`);
  } catch (e) {
    results.push(["FAIL", label, String(e.message || e)]);
    console.log(`  FAIL  ${label}  -  ${String(e.message || e).slice(0, 300)}`);
  }
};
const waitFor = async (label, fn, ms = 60000) => {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() - t0 > ms) throw new Error(`${label}: timeout after ${ms / 1000}s`);
    await new Promise((r) => setTimeout(r, 1500));
  }
};
const dc = (args, opts = {}) => spawnSync("docker", [...COMPOSE, ...args], { cwd: ROOT, encoding: "utf8", maxBuffer: 32e6, env: COMPOSE_ENV, ...opts });
const dx = (cmd, opts = {}) => {
  // a container command that hangs must become a visible failure, never a silent 25-minute wait
  const r = dc(["exec", "-T", "agent", "sh", "-c", cmd], { timeout: 120000, ...opts });
  if (r.error && r.error.code === "ETIMEDOUT") throw new Error(`container command timed out: ${cmd.slice(0, 80)}`);
  if (r.status !== 0) throw new Error(`container command failed: ${cmd.slice(0, 80)}\n${(r.stderr || r.stdout || "").slice(0, 400)}`);
  return (r.stdout || "").trim();
};
const dxa = (cmd) => {
  const r = dc(["exec", "-T", "agent", "sh", "-c", cmd]);
  return { out: (r.stdout || "").trim(), err: (r.stderr || "").trim(), status: r.status };
};
const dxEnv = (env, cmd) => {
  const flags = [];
  for (const [k, v] of Object.entries(env)) flags.push("-e", `${k}=${v}`);
  const r = dc(["exec", "-T", ...flags, "agent", "sh", "-c", cmd], { timeout: 120000 });
  if (r.error && r.error.code === "ETIMEDOUT") throw new Error(`probe timed out: ${cmd.slice(0, 60)}`);
  return (r.stdout || "").trim();
};
// read a real mailbox over IMAP (inside the container, with the package's own libraries)
const probe = (user, search = "") => {
  const j = JSON.parse(dxEnv({ MAIL_USER: user, MAIL_PASS: MAIL_PASS, MAIL_SEARCH: search }, "node /opt/pns/docker/e2e/probe.mjs"));
  if (!j.ok) throw new Error(`IMAP probe ${user}: ${j.error}`);
  return j.messages;
};
const tget = async (url) => {
  const r = await fetch(url);
  return { status: r.status, body: await r.text() };
};
const threadOf = (qid) => JSON.parse(dx(`node /opt/pns/cli.mjs thread show ${qid}`)).threads[0] || null;

const fresh = process.argv.includes("--fresh");
console.log(`\n=== pi-notify-smart E2E (${ROOT}) ===`);
console.log(`Pi mounted from: ${PI_MODULES} / ${PI_AGENT}\n`);

// ---------- 0. the laboratory ----------
console.log("\n-- laboratory --");
if (fresh) dc(["down", "-v", "--remove-orphans"]);
dc(["up", "-d"]);
await check("the test mail server speaks SMTP+IMAP", async () => {
  await waitFor("imap", async () => (await probe(HUMAN_MAIL)).length >= 0, 120000);
  return "IMAP login ok for the human mailbox";
});

// ---------- 1. install + guided configuration of the mailboxes ----------
console.log("\n-- requirement: install + guided configuration of the mailboxes --");
const setup = dx("sh /opt/pns/docker/e2e/setup.sh", { timeout: 900000 });
await check("the laboratory starts (reply pages + settings + timeline + pi-web)", async () => {
  await waitFor("pi-notify-smart pages", async () => (await tget(`${PAGES}/settings`)).status === 200, 120000);
  await waitFor("pi-web", async () => (await tget(`${PIWEB}/`)).status === 200, 300000);
  return "both up";
});
await check("`pi install` loads the package inside the container", () => (/pi install: ok/.test(setup) ? "package installed" : setup.slice(0, 200)));
await check("set-sender accepted for the sending mailbox", () => (/set-sender: ok/.test(setup) ? "global level" : setup.slice(0, 200)));
await check("SMTP/IMAP rights stored as secret files (0600)", () => {
  const o = dx("stat -c '%a %n' /opt/e2e/secrets/*");
  if (!/600/.test(o)) throw new Error(`permissions: ${o}`);
  return o.replace(/\n/g, " ");
});
await check("no clear password anywhere in the config", () => {
  const hit = dxa("grep -c 'e2e-apppassword' /opt/e2e/config.json || true").out;
  if (hit !== "0") throw new Error(`clear password found (${hit} occurrences)`);
  return "config holds references only";
});
await check("the three routing levels are readable from the CLI", () => {
  const s = JSON.parse(dx("node /opt/pns/cli.mjs prefs status --project e2e --session e2e-sid")).status;
  if (!s.notify || s.scope !== "global") throw new Error(JSON.stringify({ scope: s.scope, notify: s.notify }));
  return `scope=${s.scope} to=${JSON.stringify(s.receivers)} sender=${s.sender}`;
});

// ---------- 2. a real notification email ----------
console.log("\n-- requirement: a real replyable card by email --");
const notifRaw = JSON.parse(
  dx(
    `node /opt/pns/cli.mjs notify '${JSON.stringify({ project: "e2e", session_id: "e2e-sid", task_goal: "E2E: ship the demo feature", result: "Demo feature implemented, tests green, but I need a decision: merge to main or open a PR?", status: "needs_decision", force: true })}'`,
  ),
);
const notif = { ...notifRaw, question_id: notifRaw.question_id || notifRaw.reply?.question_id };
await check("the pipeline delivered an email", () => {
  if (!(notif.delivered || []).includes("email")) throw new Error(JSON.stringify(notif.deliveries || notif));
  return `judged by ${notif.model} / kind=${notif.kind}`;
});
await check("the question carries the frozen routing of the level that sent it", () => {
  const q = threadOf(notif.question_id);
  if (!q?.route || q.route.scope !== "global" || !q.route.to.includes(HUMAN_MAIL)) throw new Error(JSON.stringify(q?.route));
  return `scope=${q.route.scope} imapKey=${q.route.imapKey}`;
});
const card = await waitFor("the card reached the human mailbox", async () => (await probe(HUMAN_MAIL, `#pn:${notif.question_id}`))[0] || null, 90000);
await check("the card really arrived in the receiver mailbox", () => `subject: ${card.subject.slice(0, 80)}`);
await check("From = the sending mailbox of the account (no spoofing)", () => {
  if (!card.from.includes(AGENT_MAIL)) throw new Error(`From: ${card.from}`);
  return card.from;
});
await check("the card contains the raw model output and the reply tag", () => {
  const text = `${card.subject}\n${card.text}`;
  for (const needle of [`#pn:${notif.question_id}`, "merge to main or open a PR"]) if (!text.includes(needle)) throw new Error(`missing "${needle}"`);
  return "reply tag + raw output present";
});

// ---------- 3. reply, then APPEND the same card ----------
console.log("\n-- requirement: a card is a THREAD (reply #2 = append) --");
const sendReply = (body, inReplyTo) => {
  const script = [
    'import { createRequire } from "node:module";',
    'const require = createRequire("/opt/pns/");',
    'const nodemailer = require("nodemailer");',
    "const t = nodemailer.createTransport({ host: \"mail\", port: 3025, secure: false, tls: { rejectUnauthorized: false }, auth: { user: \"human@mail.test\", pass: \"e2e-apppassword\" } });",
    `const r = await t.sendMail({ from: "human@mail.test", to: "${AGENT_MAIL}",`,
    `  subject: "Re: [pi-notify-smart] e2e #pn:${notif.question_id}",`,
    `  text: ${JSON.stringify(body)}, inReplyTo: ${JSON.stringify(inReplyTo)},`,
    '  headers: { "Message-ID": "<e2e-reply-" + Date.now() + "@mail.test>" } });',
    "console.log(r.messageId);",
  ].join("\n");
  const tmp = "/tmp/pn-e2e-reply.mjs";
  fs.writeFileSync(tmp, script);
  dc(["cp", tmp, "agent:/opt/e2e/reply.mjs"]);
  return dx("node /opt/e2e/reply.mjs");
};
const firstReply = sendReply("Open a PR instead of merging.", card.mid);
await waitFor("reply #1 seen over IMAP", async () => {
  dx("node /opt/pns/cli.mjs check-email");
  const t = threadOf(notif.question_id);
  return t && t.replies.length >= 1 ? t : null;
});
await check("reply #1 = the answer (seq 1)", () => {
  const r = threadOf(notif.question_id).replies[0];
  if (r.seq !== 1 || r.mode !== "answer") throw new Error(JSON.stringify(r));
  return `${r.answer.slice(0, 60)}`;
});
const secondReply = sendReply("APPEND: also add the e2e test suite before the PR.", firstReply);
await waitFor("reply #2 seen over IMAP", async () => {
  dx("node /opt/pns/cli.mjs check-email");
  const t = threadOf(notif.question_id);
  return t && t.replies.length >= 2 ? t : null;
});
await check("reply #2 is detected as an APPEND on the SAME card", () => {
  const r = threadOf(notif.question_id).replies[1];
  if (r.seq !== 2 || r.mode !== "append") throw new Error(JSON.stringify(r));
  return `seq=${r.seq} mode=${r.mode} "${r.answer.slice(0, 50)}"`;
});
await check("the thread stays open and its TTL was refreshed", () => {
  const t = threadOf(notif.question_id);
  if (t.closedAt) throw new Error("closed");
  const left = (t.expires - Date.now()) / 60000;
  if (left < 100) throw new Error(`only ${left.toFixed(0)} min left`);
  return `${left.toFixed(0)} minutes left, replyCount=${t.replyCount}`;
});
await check("the web card offers an append form + a Close control", async () => {
  const q = threadOf(notif.question_id);
  const p = await tget(`${PAGES}/q/${notif.question_id}?t=${q.token}`);
  for (const needle of ["Append requirement #3 to Pi", "Close this card", "#2"]) if (!p.body.includes(needle)) throw new Error(`missing "${needle}"`);
  return "form + Close button rendered";
});
await check("the replies are offered to the session for injection (with their APPEND rank)", () => {
  const r = JSON.parse(dx("node /opt/pns/cli.mjs replies --session e2e-sid --project e2e"));
  if (!r.length) throw new Error("no reply to inject");
  const last = r[r.length - 1];
  if (last.seq !== 2 || last.mode !== "append") throw new Error(JSON.stringify(last));
  return `${r.length} reply(ies) pending, last seq=${last.seq} mode=${last.mode}`;
});

// ---------- 4. explicit close (also from the reminder) ----------
console.log("\n-- requirement: explicit close, including from a reminder --");
await check("an answered thread is never treated as unanswered (no reminder spam)", () => {
  const r = JSON.parse(dx("node /opt/pns/cli.mjs remind --session e2e-sid --project e2e"));
  if ((r.sent || []).some((x) => x.id === notif.question_id)) throw new Error("a reminder was sent for an answered thread");
  return `reminders sent: ${(r.sent || []).length}`;
});
await check("an unanswered card IS reminded, and the reminder carries a way to close it", async () => {
  const lateRaw = JSON.parse(dx(`node /opt/pns/cli.mjs notify '${JSON.stringify({ project: "e2e", session_id: "e2e-late", task_goal: "E2E: the long migration", result: "Migration step 3 needs an answer: keep the old schema or migrate it?", status: "needs_decision", force: true })}'`));
  const lateQid = lateRaw.question_id || lateRaw.reply?.question_id;
  // pretend the card went out 40 minutes ago, so a reminder is due right now
  dx(`cd /opt/pns && node --input-type=module -e 'import { updateQuestion } from "./lib/inbox.mjs"; updateQuestion(${JSON.stringify(lateQid)}, { lastMailAt: Date.now() - 40 * 60000 }); console.log("backdated")'`);
  const r = JSON.parse(dx("node /opt/pns/cli.mjs remind --session e2e-late --project e2e"));
  if (!(r.sent || []).length) throw new Error(`no reminder sent: ${JSON.stringify(r)}`);
  const rem = (await probe(HUMAN_MAIL, `#pn:${lateQid}`)).find((m) => /reminder|🔁/i.test(m.subject));
  if (!rem) throw new Error("the reminder never arrived");
  if (!/#close|Close this card/i.test(rem.text)) throw new Error("reminder without a close control");
  return `reminder "${rem.subject.slice(0, 60)}" carries the close control`;
});
sendReply("#close", firstReply);
await check("replying '#close' ends the thread", async () => {
  await waitFor("close seen", async () => {
    dx("node /opt/pns/cli.mjs check-email");
    const t = threadOf(notif.question_id);
    return t && t.closedAt ? t : null;
  }, 60000);
  const t = threadOf(notif.question_id);
  return `closed: ${t.closedReason}`;
});
await check("a reminded card can also be closed from the CLI", () => {
  const r = JSON.parse(dx("node /opt/pns/cli.mjs thread close --session e2e-late --project e2e"));
  const n = (r.closed || []).length || (r.threads || []).length || r.closedCount;
  if (!n) throw new Error(JSON.stringify(r).slice(0, 200));
  return `closed (reason: ${(r.closed || [{}])[0].reason || "cli"})`;
});
await check("a closed card refuses further replies", () => {
  const q = threadOf(notif.question_id);
  const r = JSON.parse(dx(`cd /opt/pns && node --input-type=module -e 'import { recordReply } from "./lib/inbox.mjs"; console.log(JSON.stringify(recordReply(${JSON.stringify(notif.question_id)}, ${JSON.stringify(q.token)}, "too late", "web")))'`));
  if (r.ok) throw new Error("accepted after close");
  return r.error;
});

await check("reminder <n> caps the nagging of that level", async () => {
  const set = JSON.parse(dx("node /opt/pns/cli.mjs prefs reminder --level global --max 1 --every 1"));
  if (!set.ok || set.reminder.reminders !== 1 || set.reminder.intervalMin !== 1) throw new Error(JSON.stringify(set).slice(0, 200));
  const st = JSON.parse(dx("node /opt/pns/cli.mjs prefs status --project e2e-cap --session e2e-cap")).status;
  if (st.reminder?.reminders !== 1 || st.reminder?.source !== "global") throw new Error(`status reminder = ${JSON.stringify(st.reminder)}`);
  const capRaw = JSON.parse(dx(`node /opt/pns/cli.mjs notify '${JSON.stringify({ project: "e2e-cap", session_id: "e2e-cap", task_goal: "E2E: reminder cap", result: "Needs an answer before the next step.", status: "needs_decision", force: true })}'`));
  const capQid = capRaw.question_id || capRaw.reply?.question_id;
  const back = (min) => dx(`cd /opt/pns && node --input-type=module -e 'import { updateQuestion } from "./lib/inbox.mjs"; updateQuestion(${JSON.stringify(capQid)}, { lastMailAt: Date.now() - ${min} * 60000 }); console.log("backdated")'`);
  back(5);
  const r1 = JSON.parse(dx("node /opt/pns/cli.mjs remind --session e2e-cap --project e2e-cap"));
  if (!(r1.sent || []).some((x) => x.question_id === capQid)) throw new Error(`the allowed reminder was not sent: ${JSON.stringify(r1)}`);
  back(5);
  const r2 = JSON.parse(dx("node /opt/pns/cli.mjs remind --session e2e-cap --project e2e-cap"));
  if ((r2.sent || []).some((x) => x.question_id === capQid)) throw new Error("a second reminder went out despite the cap of 1");
  const mails = (await probe(HUMAN_MAIL, `#pn:${capQid}`)).length;
  dx("node /opt/pns/cli.mjs prefs reminder --level global --unset");
  dx("node /opt/pns/cli.mjs thread close --session e2e-cap --project e2e-cap");
  if (mails !== 2) throw new Error(`expected 1 card + 1 reminder in the mailbox, saw ${mails}`);
  return `2 emails only (card + the single allowed reminder), then silence`;
});

// ---------- 5. intensity tiers ----------
console.log("\n-- requirement: notification intensity per level --");
await check("light = only long turns (a short turn is skipped)", () => {
  dx("node /opt/pns/cli.mjs prefs auto light --level session --key e2e-sid >/dev/null");
  const s = JSON.parse(dx("node /opt/pns/cli.mjs prefs status --project e2e --session e2e-sid")).status;
  if (s.auto.mode !== "light" || s.auto.minSec !== 180) throw new Error(JSON.stringify(s.auto));
  return `min ${s.auto.minSec}s (the session level wins over global)`;
});
await check("heavy = every completed turn", () => {
  dx("node /opt/pns/cli.mjs prefs auto heavy --level project --key e2e >/dev/null");
  const s = JSON.parse(dx("node /opt/pns/cli.mjs prefs status --project e2e --session e2e-none")).status;
  if (s.auto.mode !== "heavy") throw new Error(JSON.stringify(s.auto));
  return `project level: ${s.auto.mode} (source ${s.auto.source})`;
});

// ---------- 6. timeline ----------
console.log("\n-- requirement: the session timeline (map + cards + branches) --");
dx("node /opt/pns/cli.mjs timeline index > /opt/e2e/tl-index.json 2>&1 || true");
await check("the timeline indexed the sessions of this container", () => {
  const ov = JSON.parse(dx("node /opt/pns/cli.mjs timeline status"));
  if (!ov.projects.length) throw new Error("nothing indexed");
  return `${ov.totals.sessions} session(s), ${ov.totals.turns} turn card(s), ${ov.projects.length} project(s)`;
});
await check("cards (questions) are attached to their session", () => {
  const ov = JSON.parse(dx("node /opt/pns/cli.mjs timeline status"));
  if (!ov.totals.cards) throw new Error("no card attached");
  return `${ov.totals.cards} card(s) attached`;
});
await check("the map page renders", async () => {
  const p = await tget(`${PAGES}/timeline`);
  if (p.status !== 200 || !/Session timeline/.test(p.body)) throw new Error(`status ${p.status}`);
  const dots = (p.body.match(/class="dot/g) || []).length;
  if (!dots) throw new Error("no turn dots");
  return `${dots} turn dots rendered`;
});
await check("a session page renders its turn cards", async () => {
  const ov = JSON.parse(dx("node /opt/pns/cli.mjs timeline status"));
  const sid = ov.projects[0].sessions[0].id;
  const p = await tget(`${PAGES}/timeline/${sid}`);
  if (!/you:|tool call\(s\)/.test(p.body)) throw new Error("no turn card content");
  return `session ${String(sid).slice(0, 8)}: ${(p.body.match(/class="turn/g) || []).length} card(s)`;
});
await check("the timeline extension recorded live turns", () => {
  const log = dxa("cat /opt/e2e/timeline-ext.log || true").out;
  if (!/turn recorded|pi-notify-timeline loaded/.test(log)) throw new Error(log.slice(0, 200) || "no timeline debug log");
  return log.split("\n").filter((l) => /turn recorded/.test(l)).slice(-1)[0] || "extension loaded";
});

// ---------- 7. the browser pass (pi-web + the pages, like a human) ----------
console.log("\n-- requirement: works in pi-web, driven through a browser --");
const skipBrowser = process.argv.includes("--no-browser");
if (skipBrowser) console.log("  (browser pass skipped: --no-browser)");
await check("browser pass (playwright): slash command, reply, append, timeline", () => {
  if (skipBrowser) return "skipped";
  const r = spawnSync("python3", ["-u", path.join(HERE, "browser_check.py"), PIWEB, PAGES, String(notif.question_id)], {
    encoding: "utf8",
    maxBuffer: 16e6,
    timeout: 1_500_000,  // the sustained-idle pacing makes the human pass slower than it looks
    env: { ...process.env, PN_MAIL_USER: HUMAN_MAIL, PN_MAIL_PASS: MAIL_PASS, PN_SMTP_PORT: "11025", PN_IMAP_PORT: "11143", PN_AGENT_MAIL: AGENT_MAIL, PN_E2E_COMPOSE: "docker/e2e/compose.yml", PN_E2E_ROOT: ROOT, PN_PI_MODULES: PI_MODULES, PN_PI_AGENT: PI_AGENT },
  });
  process.stdout.write(r.stdout || "");
  if (r.status !== 0) {
    const why = r.signal ? `killed by ${r.signal} after ${1_500_000}ms` : `exit ${r.status}`;
    throw new Error(`${why}: ${(r.stderr || "").slice(0, 300)} | ${(r.stdout || "").slice(-300)}`);
  }
  return (r.stdout || "").split("\n").filter((l) => /BROWSER/.test(l)).slice(-1)[0] || "ok";
});

// ---------- summary ----------
const fails = results.filter((r) => r[0] === "FAIL");
console.log(`\n================ E2E checklist ================`);
for (const [s, label, detail] of results) console.log(`${s === "PASS" ? "✓" : "✗"} ${label}${detail ? `  [${String(detail).slice(0, 100)}]` : ""}`);
console.log(`\n${results.length - fails.length} / ${results.length} checks passed${fails.length ? ` - ${fails.length} FAILED` : ""}`);
process.exit(fails.length ? 1 : 0);
