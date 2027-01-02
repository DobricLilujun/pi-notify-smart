// The extension glue: does a blocked Pi actually get the card, and does the answer actually get
// back to it? Driven with a stub `pi` and a fake CLI, so every door the extension opens is recorded.
// SANDBOX FIRST: the extension resolves its lib/ paths (and thus the store) at import time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolateStore } from "./fixture.mjs";

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-ext-"));
isolateStore();

const CALLS = path.join(SB, "cli-calls.jsonl");
const FAKE = path.join(SB, "fake-cli.cjs");
fs.writeFileSync(
  FAKE,
  [
    'const fs = require("node:fs");',
    `const CALLS = ${JSON.stringify(CALLS)};`,
    "const args = process.argv.slice(2);",
    'fs.appendFileSync(CALLS, JSON.stringify(args) + String.fromCharCode(10));',
    "const out = (o) => process.stdout.write(JSON.stringify(o));",
    'if (args[0] === "secret" && args[1] === "request") return out({ ok: true, question_id: "qTEST", secret: { id: "sTEST", input_page: "http://x/s/sTEST?t=t", expires: new Date(Date.now() + 600000).toISOString() } });',
    'if (args[0] === "secret" && args[1] === "watch") return out({ ok: true, arrived: true, bytes: 12, print: "deadbeef" });',
    'if (args[0] === "secret" && (args[1] === "release" || args[1] === "cancel")) return out({ ok: true, kept: "open" });',
    'if (args[0] === "blocked" && args[1] === "request") return out({ ok: true, question_id: "qBLOCK" });',
    'if (args[0] === "blocked" && args[1] === "resolve") return out({ ok: true, closed: true });',
    'if (args[0] === "replies") return out([]);',
    'if (args[0] === "recover") return out({ ok: true, ownCards: [], ownReplies: [], projectCards: [], projectReplies: [] });',
    "out({ ok: true });",
  ].join("\n"),
);
process.env.PI_NOTIFY_CLI = FAKE;
process.env.PI_NOTIFY_DEBUG_LOG = path.join(SB, "debug.log");
process.env.PI_NOTIFY_RUN_ROOT = SB;
process.env.PI_NOTIFY_CONFIG = path.join(SB, "config.json");
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_PAUSE = path.join(SB, "paused");
process.env.PI_NOTIFY_CARDS_DIR = path.join(SB, "cards");
process.env.PI_NOTIFY_AGENTS = path.join(SB, "agents.json");
process.env.PI_NOTIFY_WATCH_STATE = path.join(SB, "watch.json");
process.env.PI_NOTIFY_TL = path.join(SB, "tl.json");
process.env.PI_NOTIFY_TL_INDEX = path.join(SB, "tli.json");
process.env.PI_NOTIFY_SECRET_DIR = path.join(SB, "sr");
process.env.PI_NOTIFY_SECRET_KEYS = path.join(SB, "sk");
process.env.PI_NOTIFY_SECRET_ENC = path.join(SB, "se");
process.env.PI_NOTIFY_BLOCKED_SEC = "1"; // clamped to the 5s floor by the extension
fs.writeFileSync(process.env.PI_NOTIFY_CONFIG, JSON.stringify({ email: { enabled: false }, web: { enabled: false }, notify: {} }));

const mod = await import("../extensions/pi-notify-auto.mjs");

let ok = 0;
const fails = [];
const t = (cond, name, extra = "") => {
  if (cond) ok++;
  else fails.push(name);
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${extra}`}`);
};
const calls = () => (fs.existsSync(CALLS) ? fs.readFileSync(CALLS, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const hadCall = (pred) => calls().find(pred);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the stub Pi ---------------------------------------------------------------------------
const handlers = new Map();
const sent = [];
const ui = { setStatus() {}, notify() {}, setWidget() {}, custom() {} };
const pi = {
  on(evt, fn) {
    if (!handlers.has(evt)) handlers.set(evt, []);
    handlers.get(evt).push(fn);
  },
  registerCommand() {},
  registerTool() {},
  sendMessage(msg) {
    sent.push(msg);
    return Promise.resolve();
  },
  events: {},
};
const fire = async (evt, event = {}, ctx) => {
  for (const fn of handlers.get(evt) || []) await fn(event, ctx ?? { cwd: path.join(SB, "repo"), ui, sessionManager: { getSessionId: () => "sid-ext" }, model: { id: "test-model", provider: "p" }, isIdle: () => true });
};

t(typeof mod.default === "function", "the extension exports a factory");
mod.default(pi);
t((handlers.get("tool_execution_update")?.length ?? 0) > 0, "it hooks tool_execution_update (the credential prompt detector)");
t((handlers.get("ui_prompt_start")?.length ?? 0) > 0 && (handlers.get("ui_prompt_end")?.length ?? 0) > 0, "it hooks ui_prompt_start / ui_prompt_end (native Pi prompts)");

await fire("session_start", { reason: "startup" });
await wait(250);

// ---- 1. a tool call blocked on a password → 🔐 card, then a notice when the answer lands ----
await fire("tool_execution_start", { toolCallId: "tc1", toolName: "bash", args: { command: "ssh root@db-1.internal 'systemctl status nginx'" } });
t(!hadCall((c) => c[0] === "secret" && c[1] === "request"), "the command alone is not enough to bother the human");

await fire("tool_execution_update", { toolCallId: "tc1", toolName: "bash", args: {}, partialResult: "Connecting to db-1...\nroot@db-1.internal's password:" });
await wait(400);
const ask = hadCall((c) => c[0] === "secret" && c[1] === "request");
t(Boolean(ask), "a password prompt in the tool's output opens one 🔐 input window");
t(ask && ask.includes("--target") && ask[ask.indexOf("--target") + 1] === "root@db-1.internal", "and it names the host the credential is for", JSON.stringify(ask));
t(ask && ask.includes("--session") && ask[ask.indexOf("--session") + 1] === "sid-ext", "bound to this session");

await wait(600);
t(Boolean(hadCall((c) => c[0] === "secret" && c[1] === "watch" && c[2] === "sTEST")), "it waits for the answer WITHOUT opening it");
const notice = sent.find((m) => String(m.content || "").includes("secret run"));
t(Boolean(notice), "when the answer lands, the agent is told to continue");
t(Boolean(notice) && !JSON.stringify(notice).includes("hunter2") && !/bytes: undefined/.test(notice.content), "the notice carries the consume command and never a value", String(notice?.content || "").slice(0, 90));
t(Boolean(notice) && /never echo it|Never echo it/i.test(notice.content), "and it tells the agent not to echo or ask again");

await fire("tool_execution_end", { toolCallId: "tc1", toolName: "bash", isError: false });
await wait(300);
t(Boolean(hadCall((c) => c[0] === "secret" && c[1] === "release" && c[2] === "sTEST")), "when the command finishes, an unanswered window is released (never an answered one)");

// ---- 2. a prompt that never asks for a secret stays silent -----------------------------------
const beforeAsk = calls().filter((c) => c[0] === "secret" && c[1] === "request").length;
await fire("tool_execution_start", { toolCallId: "tc2", toolName: "bash", args: { command: "ssh -o BatchMode=yes root@db-2.internal true" } });
await fire("tool_execution_update", { toolCallId: "tc2", toolName: "bash", args: {}, partialResult: "batch mode, no prompt\nlast login: Fri Jan 2\n" });
await wait(300);
t(calls().filter((c) => c[0] === "secret" && c[1] === "request").length === beforeAsk, "a non-interactive command or innocuous output raises nothing");

// ---- 3. a native Pi prompt → ⏸ card after a grace, closed when answered locally ------------
const beforeBlocked = calls().filter((c) => c[0] === "blocked" && c[1] === "request").length;
await fire("ui_prompt_start", { reason: "ui_prompt", kind: "confirm", title: "Delete the 40 GB run folder?" });
t(calls().filter((c) => c[0] === "blocked" && c[1] === "request").length === beforeBlocked, "a quick prompt is not reported at all (grace period)");
await wait(6200);
const blocked = calls().filter((c) => c[0] === "blocked" && c[1] === "request").at(-1);
t(calls().filter((c) => c[0] === "blocked" && c[1] === "request").length === beforeBlocked + 1 && Boolean(blocked), "a prompt still unanswered after the grace sends the ⏸ card once");
t(blocked && blocked.includes("--kind") && blocked[blocked.indexOf("--kind") + 1] === "confirm", "the card says what kind of prompt is blocking", JSON.stringify(blocked));
t(blocked && blocked.includes("--title") && blocked[blocked.indexOf("--title") + 1].includes("Delete the 40 GB"), "and what it is asking");

await fire("ui_prompt_end", {});
await wait(400);
t(Boolean(hadCall((c) => c[0] === "blocked" && c[1] === "resolve" && c[2] === "qBLOCK")), "answering the prompt in the Pi interface closes the card (no stray reminders)");

// ---- 4. nothing sensitive is written to the debug log --------------------------------------
const log = fs.existsSync(process.env.PI_NOTIFY_DEBUG_LOG) ? fs.readFileSync(process.env.PI_NOTIFY_DEBUG_LOG, "utf8") : "";
t(log.includes("🔐") && log.includes("⏸"), "the debug log records both cards (it shows the id, not a value)", log.slice(-160));
t(!/password:\s*\S/.test(log) && !log.includes("hunter2"), "and no credential value ever reaches the log");

if (!fails.length) fs.rmSync(SB, { recursive: true, force: true }); else console.log("sandbox kept: " + SB + "\nlast debug:\n" + (fs.existsSync(process.env.PI_NOTIFY_DEBUG_LOG) ? fs.readFileSync(process.env.PI_NOTIFY_DEBUG_LOG, "utf8").split("\n").slice(-4).join("\n") : ""));
console.log(`\nextension.test: ${ok} ok, ${fails.length} fail`);
if (fails.length) process.exit(1);
