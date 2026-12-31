// Heartbeat (state.json beats[sessionId]), cli.mjs beat mode, and Ongoing progress card scan
// SANDBOX FIRST: set PI_NOTIFY_* env BEFORE importing any project module
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { isolateStore } from "./fixture.mjs";

const SB = fs.mkdtempSync(path.join(os.tmpdir(), "pn-status-"));
isolateStore(); // start from nothing: no production path may leak in
process.env.PI_NOTIFY_CONFIG = path.join(SB, "config.json");
process.env.PI_NOTIFY_INBOX = path.join(SB, "inbox.json");
process.env.PI_NOTIFY_STATE = path.join(SB, "state.json");
process.env.PI_NOTIFY_PAUSE = path.join(SB, "paused");
process.env.PI_NOTIFY_RUN_ROOT = SB;

const { loadConfig, loadState, saveState } = await import("../lib/config.mjs");
const { resolveProgress, resolveHalted } = await import("../lib/routes.mjs");
const { updateBeat, runProgressScan, runHaltedScan, reportHalted } = await import("../lib/core.mjs");
const { PAUSE_PATH } = await import("../lib/inbox.mjs");
const {
  STATUS_KEY,
  STATUS_ICON,
  BAR_WIDTH,
  REPLY_FLASH_MS,
  STATUS_REFRESH_MS,
  renderProgressBar,
  formatStatusBar,
  createStatusBarController,
} = await import("../lib/statusbar.mjs");

let ok = 0;
let fail = 0;
const t = (cond, label, extra = "") =>
  cond ? (ok++, console.log("  ok   " + label)) : (fail++, console.log(`  FAIL ${label} ${extra}`));

const MIN = 60_000;
const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../cli.mjs");

function runCliBeat(args) {
  const out = execFileSync(process.execPath, [CLI, "beat", ...args], {
    env: { ...process.env },
    encoding: "utf8",
    timeout: 15_000,
  });
  return JSON.parse(out);
}

// 1) Config defaults & per-level resolution (session > project > global > default)
const defCfg = loadConfig();
t(
  defCfg.notify?.progress?.enabled === true &&
    defCfg.notify?.progress?.firstMin === 15 &&
    defCfg.notify?.progress?.everyMin === 15 &&
    defCfg.notify?.progress?.maxCards === 4 &&
    defCfg.notify?.reminder?.intervalMin === 180 &&
    defCfg.web?.ttlMinutes === 2880,
  "config defaults include notify.progress { firstMin: 15, everyMin: 15, maxCards: 4 }, reminder 180m, ttl 2880m (2d)",
  JSON.stringify({ progress: defCfg.notify?.progress, reminder: defCfg.notify?.reminder, ttl: defCfg.web?.ttlMinutes }),
);

const testCfg = {
  ...defCfg,
  email: {
    ...defCfg.email,
    enabled: true,
    from: "Pi <pi@example.com>",
    host: "smtp.example.com",
    projects: {
      demo: { to: ["dev@example.com"] },
      custom: { to: ["dev@example.com"], progress: { firstMin: 5, everyMin: 10, maxCards: 2 } },
    },
    sessions: {
      "sid-muted": { progress: { enabled: false } },
    },
    global: { enabled: true, to: ["global@example.com"] },
  },
};

const pDef = resolveProgress(testCfg, "demo", "sid-1");
t(
  pDef.enabled === true && pDef.firstMin === 15 && pDef.everyMin === 15 && pDef.maxCards === 4 && pDef.source === "default",
  "resolveProgress falls back to defaults when unset",
  JSON.stringify(pDef),
);
const pProj = resolveProgress(testCfg, "custom", "sid-1");
t(
  pProj.enabled === true && pProj.firstMin === 5 && pProj.everyMin === 10 && pProj.maxCards === 2 && pProj.source === "project",
  "resolveProgress picks up project-level overrides",
  JSON.stringify(pProj),
);
const pSess = resolveProgress(testCfg, "custom", "sid-muted");
t(
  pSess.enabled === false && pSess.source === "session",
  "session level can mute progress without touching project/global",
  JSON.stringify(pSess),
);

// 2) cli.mjs beat mode writes, refreshes, and closes state.json beats[sessionId]
const cliStart = runCliBeat([
  "--session",
  "sid-cli",
  "--project",
  "demo",
  "--turn",
  "turn-cli-1",
  "--start",
  "--reply",
  "Proceed with the refactor and run tests",
]);
t(
  cliStart.ok &&
    cliStart.beat.turnId === "turn-cli-1" &&
    cliStart.beat.project === "demo" &&
    cliStart.beat.running === true &&
    typeof cliStart.beat.startedAt === "number" &&
    typeof cliStart.beat.at === "number",
  "cli.mjs beat --start opens a running beat in state.json",
  JSON.stringify(cliStart),
);

const cliStep = runCliBeat([
  "--session",
  "sid-cli",
  "--project",
  "demo",
  "--turn",
  "turn-cli-1",
  "--step",
  "bash: npm test",
]);
t(
  cliStep.ok &&
    cliStep.beat.step === "bash: npm test" &&
    cliStep.beat.running === true &&
    cliStep.beat.at >= cliStart.beat.at,
  "cli.mjs beat --step refreshes at and step",
  JSON.stringify(cliStep),
);

const cliEnd = runCliBeat([
  "--session",
  "sid-cli",
  "--project",
  "demo",
  "--turn",
  "turn-cli-1",
  "--end",
]);
t(cliEnd.ok && cliEnd.beat.running === false, "cli.mjs beat --end closes the beat", JSON.stringify(cliEnd));

// A late fire-and-forget --step arriving after --end must not resurrect a closed beat
const cliLateStep = runCliBeat([
  "--session",
  "sid-cli",
  "--project",
  "demo",
  "--turn",
  "turn-cli-1",
  "--step",
  "read: late.mjs",
]);
t(
  cliLateStep.ok && cliLateStep.beat.running === false && loadState().beats["sid-cli"].running === false,
  "late --step after --end does not reopen a closed beat",
  JSON.stringify(cliLateStep),
);

// 3) Progress scan timing: firstMin, everyMin, maxCards, and card contents
const sent = [];
const mockSend = async (msg, _c, route) => {
  sent.push({ msg, route });
  return { channel: "email", ok: true, messageId: `<prog-${sent.length}@local>` };
};

// a realistic recent base: the store drops entries older than a day, and a test seeded in 2025
// would have its closed beats pruned for the wrong reason
const t0 = Date.now() - 6 * 60 * MIN;
updateBeat({
  sessionId: "sid-run",
  project: "demo",
  turnId: "t-run-1",
  start: true,
  reply: "Please migrate the database and verify all suites",
  now: t0,
});
updateBeat({ sessionId: "sid-run", project: "demo", turnId: "t-run-1", step: "read: lib/core.mjs", now: t0 + 1 * MIN });
updateBeat({ sessionId: "sid-run", project: "demo", turnId: "t-run-1", step: "edit: lib/core.mjs", now: t0 + 3 * MIN });
updateBeat({ sessionId: "sid-run", project: "demo", turnId: "t-run-1", step: "bash: node test/status.test.mjs", now: t0 + 6 * MIN });

// The extension pulses a running turn every 60s (the beat timer in pi-notify-auto): a long single
// tool emits no tool_call in between, and a SILENT beat is the Interrupted card's business, never
// the Ongoing card's. The fixtures pulse the same way the extension does.
function pulseRunning(now) {
  for (const [sid, b] of Object.entries(loadState().beats || {})) {
    if (b?.running) updateBeat({ sessionId: sid, project: b.project, turnId: b.turnId, step: b.step || "working", now });
  }
}

// Before firstMin (15m): 0 cards sent
pulseRunning(t0 + 14 * MIN);
const rBeforeFirst = await runProgressScan({ now: t0 + 14 * MIN, send: mockSend, cfg: testCfg });
t(rBeforeFirst.sent.length === 0 && sent.length === 0, "first delay respected: nothing sent at 14m (< 15m)", JSON.stringify(rBeforeFirst));

// At firstMin (15m): 1st progress card sent
pulseRunning(t0 + 15 * MIN);
const rFirst = await runProgressScan({ now: t0 + 15 * MIN, send: mockSend, cfg: testCfg });
t(rFirst.sent.length === 1 && rFirst.sent[0].ok && sent.length === 1, "first progress card sent at 15m", JSON.stringify(rFirst));
const firstHtml = sent[0]?.msg?.html || "";
const firstSubj = sent[0]?.msg?.subject || "";
t(
  firstHtml.includes('data-card="pi-notify-smart"') &&
    firstHtml.includes('data-kind="progress"') &&
    firstHtml.includes("Ongoing") &&
    firstHtml.includes("Please migrate the database and verify all suites") &&
    firstHtml.includes("15m") &&
    firstHtml.includes("bash: node test/status.test.mjs") &&
    firstHtml.includes("read: lib/core.mjs") &&
    firstHtml.includes("edit: lib/core.mjs") &&
    firstHtml.includes('src="cid:pnmascot"') &&
    (sent[0]?.msg?.images || []).some((im) => im.cid === "pnmascot" && /mascot-working\.gif$/.test(im.name)) &&
    firstSubj.includes("STILL WORKING") &&
    /#pn:[a-z0-9]+/.test(firstSubj) &&
    firstHtml.includes("mailto:") &&
    /<a[^>]+href="mailto:/.test(firstHtml),
"progress card: shared template, mascot GIF, quotes the starting reply, elapsed time, current + recent steps - AND it carries the reply button (#pn tag + mailto)",
);

// Cadence respected: before everyMin (15m after 15m = 30m) -> nothing sent
pulseRunning(t0 + 29 * MIN);
const rTooSoon = await runProgressScan({ now: t0 + 29 * MIN, send: mockSend, cfg: testCfg });
t(rTooSoon.sent.length === 0 && sent.length === 1, "cadence respected: nothing sent 14m after first card (< 15m)", JSON.stringify(rTooSoon));

// At 30m (15m after 15m): 2nd card sent
pulseRunning(t0 + 30 * MIN);
const rSecond = await runProgressScan({ now: t0 + 30 * MIN, send: mockSend, cfg: testCfg });
t(rSecond.sent.length === 1 && sent.length === 2, "2nd progress card sent after 15m cadence (at 30m)", JSON.stringify(rSecond));

// At 45m: 3rd card sent
pulseRunning(t0 + 45 * MIN);
const rThird = await runProgressScan({ now: t0 + 45 * MIN, send: mockSend, cfg: testCfg });
t(rThird.sent.length === 1 && sent.length === 3, "3rd progress card sent at 45m", JSON.stringify(rThird));

// At 60m: 4th card sent (hits maxCards = 4)
pulseRunning(t0 + 60 * MIN);
const rFourth = await runProgressScan({ now: t0 + 60 * MIN, send: mockSend, cfg: testCfg });
t(rFourth.sent.length === 1 && sent.length === 4, "4th progress card sent at 60m (reaches maxCards=4)", JSON.stringify(rFourth));

// maxCards respected: at 75m and 120m -> 0 cards sent
pulseRunning(t0 + 75 * MIN);
const rOver1 = await runProgressScan({ now: t0 + 75 * MIN, send: mockSend, cfg: testCfg });
pulseRunning(t0 + 120 * MIN);
const rOver2 = await runProgressScan({ now: t0 + 120 * MIN, send: mockSend, cfg: testCfg });
t(
  rOver1.sent.length === 0 && rOver2.sent.length === 0 && sent.length === 4,
  "maxCards respected: no 5th card sent after hitting maxCards=4",
  JSON.stringify({ rOver1, rOver2, total: sent.length }),
);

// 4) Nothing at all once the beat is closed
const sentBeforeClose = sent.length;
updateBeat({ sessionId: "sid-closed", project: "demo", turnId: "t-close-1", start: true, step: "read: a.mjs", now: t0 });
updateBeat({ sessionId: "sid-closed", project: "demo", turnId: "t-close-1", end: true, now: t0 + 2 * MIN });
pulseRunning(t0 + 16 * MIN);
const rAfterClose1 = await runProgressScan({ now: t0 + 16 * MIN, send: mockSend, cfg: testCfg });
pulseRunning(t0 + 40 * MIN);
const rAfterClose2 = await runProgressScan({ now: t0 + 40 * MIN, send: mockSend, cfg: testCfg });
t(
  rAfterClose1.sent.length === 0 && rAfterClose2.sent.length === 0 && sent.length === sentBeforeClose,
  "nothing at all is sent once the beat is closed",
  JSON.stringify({ rAfterClose1, rAfterClose2 }),
);

// Closing mid-turn stops further progress cards immediately
updateBeat({ sessionId: "sid-mid", project: "demo", turnId: "t-mid-1", start: true, step: "bash: build", now: t0 });
pulseRunning(t0 + 16 * MIN);
const rMid1 = await runProgressScan({ now: t0 + 16 * MIN, send: mockSend, cfg: testCfg });
t(rMid1.sent.length === 1, "mid-turn running session sends 1st progress card at 16m");
updateBeat({ sessionId: "sid-mid", project: "demo", turnId: "t-mid-1", end: true, now: t0 + 18 * MIN });
pulseRunning(t0 + 35 * MIN);
const rMid2 = await runProgressScan({ now: t0 + 35 * MIN, send: mockSend, cfg: testCfg });
t(rMid2.sent.length === 0, "closing mid-turn stops further progress cards immediately");

// 5) Session mute and pause suppress progress cards
updateBeat({ sessionId: "sid-muted", project: "custom", turnId: "t-mute-1", start: true, step: "bash: work", now: t0 });
pulseRunning(t0 + 15 * MIN);
const rMuted = await runProgressScan({ now: t0 + 15 * MIN, send: mockSend, cfg: testCfg });
t(rMuted.sent.length === 0, "session-level progress mute suppresses cards for that session");

updateBeat({ sessionId: "sid-pause", project: "demo", turnId: "t-pause-1", start: true, step: "bash: work", now: t0 });
fs.writeFileSync(PAUSE_PATH, new Date().toISOString());
pulseRunning(t0 + 15 * MIN);
const rPaused = await runProgressScan({ now: t0 + 15 * MIN, send: mockSend, cfg: testCfg });
fs.rmSync(PAUSE_PATH, { force: true });
t(rPaused.sent.length === 0 && rPaused.skipped === "paused", "paused store suppresses progress cards", JSON.stringify(rPaused));

// 6) Halted ("Interrupted - go back to Pi") config defaults & per-level resolution
t(
  defCfg.notify?.halted?.enabled === true && defCfg.notify?.halted?.afterMin === 4,
  "config defaults include notify.halted { enabled: true, afterMin: 4 }",
  JSON.stringify(defCfg.notify?.halted),
);

const haltedCfg = {
  ...testCfg,
  web: { ...testCfg.web, baseUrl: "http://pi-test.local:8790" },
  email: {
    ...testCfg.email,
    projects: {
      ...testCfg.email.projects,
      fastfail: { to: ["dev@example.com"], halted: { afterMin: 2 } },
    },
    sessions: {
      ...testCfg.email.sessions,
      "sid-halt-muted": { halted: { enabled: false } },
    },
  },
};

const hDef = resolveHalted(haltedCfg, "demo", "sid-1");
t(hDef.enabled === true && hDef.afterMin === 4 && hDef.source === "default", "resolveHalted falls back to defaults when unset", JSON.stringify(hDef));
const hProj = resolveHalted(haltedCfg, "fastfail", "sid-1");
t(hProj.enabled === true && hProj.afterMin === 2 && hProj.source === "project", "resolveHalted picks up project-level overrides", JSON.stringify(hProj));
const hSess = resolveHalted(haltedCfg, "fastfail", "sid-halt-muted");
t(hSess.enabled === false && hSess.source === "session", "session level can mute halted alerts without touching project/global", JSON.stringify(hSess));

// Reset beats in state.json so halted assertions observe only Stage D turns
// (a plain empty object would MERGE: "replace" is how a writer says "this key is authoritative")
saveState({ sent: [], beats: {} }, { replace: ["sent", "beats"] });
const haltedSent = [];
const mockHaltedSend = async (msg, _c, route) => {
  haltedSent.push({ msg, route });
  return { channel: "email", ok: true, messageId: `<halt-${haltedSent.length}@local>` };
};

// 7) Stale running heartbeat sends exactly ONE red halted card per turnId
updateBeat({ sessionId: "sid-stale", project: "demo", turnId: "t-stale-1", start: true, step: "read: schema.sql", now: t0 });
updateBeat({ sessionId: "sid-stale", project: "demo", turnId: "t-stale-1", step: "bash: migrate-db", now: t0 + 2 * MIN });

// At t0 + 5m (3m since last beat at t0 + 2m < afterMin=4m): nothing sent
const hBefore = await runHaltedScan({ now: t0 + 5 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(hBefore.sent.length === 0 && haltedSent.length === 0, "halted respects afterMin: nothing sent 3m after last beat (< 4m)", JSON.stringify(hBefore));

// At t0 + 6m (4m since last beat >= afterMin=4m): 1 red halted card sent
const hStale = await runHaltedScan({ now: t0 + 6 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(
  hStale.sent.length === 1 && hStale.sent[0].ok && hStale.sent[0].reason === "stale" && haltedSent.length === 1,
  "stale running beat sends halted card at afterMin (4m)",
  JSON.stringify(hStale),
);
const hHtml = haltedSent[0]?.msg?.html || "";
const hSubj = haltedSent[0]?.msg?.subject || "";
const hText = haltedSent[0]?.msg?.text || "";
t(
  hHtml.includes('data-card="pi-notify-smart"') &&
    hHtml.includes('data-kind="halted"') &&
    hHtml.includes("#B4232A") &&
    hHtml.includes("Interrupted - go back to Pi") &&
    hHtml.includes("Go back to the Pi interface") &&
    hHtml.includes("bash: migrate-db") &&
    hHtml.includes("6m") &&
    hHtml.includes("http://pi-test.local:8790") &&
    hText.includes("http://pi-test.local:8790") &&
    hSubj.includes("!") &&
    hSubj.includes("Interrupted") &&
    /#pn:[a-z0-9]+/.test(hSubj) &&
    /<a[^>]+href="mailto:/.test(hHtml),
  "halted card is red, shared template, ! in subject, names last step + elapsed + base URL - AND carries the reply button",
);

// Repeated scans for the same turnId must never send a 2nd halted card
const hRepeat1 = await runHaltedScan({ now: t0 + 12 * MIN, send: mockHaltedSend, cfg: haltedCfg });
const hRepeat2 = await runHaltedScan({ now: t0 + 30 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(
  hRepeat1.sent.length === 0 && hRepeat2.sent.length === 0 && haltedSent.length === 1,
  "exactly ONE halted card is sent per turnId across repeated scans",
  JSON.stringify({ hRepeat1, hRepeat2, total: haltedSent.length }),
);

// A fresh turnId on the same session can produce its own halted card if it also stalls
updateBeat({ sessionId: "sid-stale", project: "demo", turnId: "t-stale-2", start: true, step: "bash: reindex", now: t0 + 40 * MIN });
// the server sees the turn while it runs (that is what makes later silence meaningful)
await runHaltedScan({ now: t0 + 41 * MIN, send: mockHaltedSend, cfg: haltedCfg });
const hNewTurn = await runHaltedScan({ now: t0 + 45 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(
  hNewTurn.sent.length === 1 && hNewTurn.sent[0].turnId === "t-stale-2" && haltedSent.length === 2,
  "a new turnId on the same session gets its own single halted card if it stalls",
  JSON.stringify(hNewTurn),
);

// 8) Explicit error report sends ONE halted card immediately (before afterMin)
updateBeat({ sessionId: "sid-err", project: "demo", turnId: "t-err-1", start: true, step: "bash: deploy", now: t0 });
const cliErr = runCliBeat([
  "--session",
  "sid-err",
  "--project",
  "demo",
  "--turn",
  "t-err-1",
  "--error",
  "Process exited with code 137 (OOM)",
]);
t(cliErr.ok && cliErr.beat.error === "Process exited with code 137 (OOM)", "cli.mjs beat --error records explicit error on beat", JSON.stringify(cliErr));
const hErr = await runHaltedScan({ now: t0 + 1 * MIN, send: mockHaltedSend, cfg: haltedCfg });
const errHtml = haltedSent[haltedSent.length - 1]?.msg?.html || "";
t(
  hErr.sent.length === 1 &&
    hErr.sent[0].reason === "error" &&
    errHtml.includes("Process exited with code 137 (OOM)") &&
    errHtml.includes("bash: deploy") &&
    errHtml.includes("http://pi-test.local:8790"),
  "explicit error on beat sends halted card immediately before afterMin",
  JSON.stringify(hErr),
);
const hErrAgain = await runHaltedScan({ now: t0 + 10 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(hErrAgain.sent.length === 0, "explicit error turn never sends a second halted card on later scans", JSON.stringify(hErrAgain));

// Direct reportHalted() helper sends immediately and dedupes against subsequent calls and scans
updateBeat({ sessionId: "sid-rep", project: "demo", turnId: "t-rep-1", start: true, step: "edit: server.mjs", now: t0 });
const rep1 = await reportHalted({
  sessionId: "sid-rep",
  project: "demo",
  turnId: "t-rep-1",
  error: "Unhandled exception in tool",
  now: t0 + 1 * MIN,
  send: mockHaltedSend,
  cfg: haltedCfg,
});
const rep2 = await reportHalted({
  sessionId: "sid-rep",
  project: "demo",
  turnId: "t-rep-1",
  error: "Unhandled exception in tool",
  now: t0 + 2 * MIN,
  send: mockHaltedSend,
  cfg: haltedCfg,
});
const repScan = await runHaltedScan({ now: t0 + 10 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(
  rep1.ok === true && rep2.skipped === "already sent" && repScan.sent.length === 0,
  "reportHalted sends once and dedupes against repeat calls and scans for the same turnId",
  JSON.stringify({ rep1, rep2, repScan }),
);

// 9) A turn that closed normally NEVER produces a halted card
const sentBeforeNormalClose = haltedSent.length;
updateBeat({ sessionId: "sid-ok-close", project: "demo", turnId: "t-ok-1", start: true, step: "bash: npm test", now: t0 });
updateBeat({ sessionId: "sid-ok-close", project: "demo", turnId: "t-ok-1", end: true, now: t0 + 2 * MIN });
const hClosed1 = await runHaltedScan({ now: t0 + 10 * MIN, send: mockHaltedSend, cfg: haltedCfg });
const hClosed2 = await runHaltedScan({ now: t0 + 60 * MIN, send: mockHaltedSend, cfg: haltedCfg });
const hLateErr = await reportHalted({
  sessionId: "sid-ok-close",
  project: "demo",
  turnId: "t-ok-1",
  error: "late noise after normal close",
  now: t0 + 12 * MIN,
  send: mockHaltedSend,
  cfg: haltedCfg,
});
t(
  hClosed1.sent.length === 0 &&
    hClosed2.sent.length === 0 &&
    hLateErr.skipped === "closed normally" &&
    haltedSent.length === sentBeforeNormalClose,
  "a turn that closed normally never produces a halted card (even on later scan or late error)",
  JSON.stringify({ hClosed1, hClosed2, hLateErr }),
);

// 10) Session-level halted mute and paused store suppress halted cards
updateBeat({ sessionId: "sid-halt-muted", project: "fastfail", turnId: "t-hmute-1", start: true, step: "bash: work", now: t0 });
await runHaltedScan({ now: t0 + 1 * MIN, send: mockHaltedSend, cfg: haltedCfg }); // witness its pulse
const hMuted = await runHaltedScan({ now: t0 + 10 * MIN, send: mockHaltedSend, cfg: haltedCfg });
t(hMuted.sent.length === 0, "session-level halted mute suppresses halted alerts for that session", JSON.stringify(hMuted));

updateBeat({ sessionId: "sid-halt-pause", project: "demo", turnId: "t-hpause-1", start: true, step: "bash: work", now: t0 });
fs.writeFileSync(PAUSE_PATH, new Date().toISOString());
const hPaused = await runHaltedScan({ now: t0 + 10 * MIN, send: mockHaltedSend, cfg: haltedCfg });
fs.rmSync(PAUSE_PATH, { force: true });
t(hPaused.sent.length === 0 && hPaused.skipped === "paused", "paused store suppresses halted alerts", JSON.stringify(hPaused));

// 10b) A beat this process never watched running is left alone: a pi-web restart used to declare
// every leftover running beat "Interrupted" and then "Ongoing" - two cards about a session that
// ended hours ago. Silence only means something after a pulse.
{
  const orphanAt = Date.now() - 30 * MIN;
  saveState({
    beats: {
      "sid-orphan": { turnId: "t-orphan", startedAt: orphanAt, at: orphanAt, step: "bash: old job", project: "demo", running: true, closedNormally: false, progressSent: 0, lastProgressAt: null, haltedSentTurnId: null, error: null },
    },
  });
  const o1 = await runHaltedScan({ now: Date.now(), send: mockHaltedSend, cfg: haltedCfg });
  const o2 = await runHaltedScan({ now: Date.now(), send: mockHaltedSend, cfg: haltedCfg });
  const p1 = await runProgressScan({ now: Date.now(), send: mockSend, cfg: testCfg });
  t(
    !o1.sent.some((x) => x.sessionId === "sid-orphan") && !o2.sent.some((x) => x.sessionId === "sid-orphan"),
    "an orphan beat this process never saw running never produces an Interrupted card",
    JSON.stringify([o1.sent.map((x) => x.sessionId), o2.sent.map((x) => x.sessionId)]),
  );
  t(!p1.sent.some((x) => x.sessionId === "sid-orphan"), "nor an Ongoing card", JSON.stringify(p1.sent.map((x) => x.sessionId)));
  updateBeat({ sessionId: "sid-orphan", project: "demo", turnId: "t-orphan", step: "bash: alive again", now: Date.now() });
  await runHaltedScan({ now: Date.now(), send: mockHaltedSend, cfg: haltedCfg }); // the pulse is seen now
  const o3 = await runHaltedScan({ now: Date.now() + 30 * MIN, send: mockHaltedSend, cfg: haltedCfg });
  t(
    o3.sent.some((x) => x.sessionId === "sid-orphan" && x.reason === "stale"),
    "once its pulse has been seen, going silent IS reported",
    JSON.stringify(o3.sent.map((x) => [x.sessionId, x.reason])),
  );
  // and the reason this design works at all: the extension keeps a running turn's pulse alive
  const extSrc = fs.readFileSync(new URL("../extensions/pi-notify-auto.mjs", import.meta.url), "utf8");
  t(
    /setInterval\(\s*\(\)\s*=>\s*\{[\s\S]{0,200}fireBeat\(\["--turn", run\.turnId/.test(extSrc) && /, 60_000\)/.test(extSrc),
    "the extension pulses a running turn every 60s (a long single tool must not look like death)",
  );

  // 10b) Live Pi session executing a long tool (e.g. `bash: sleep 240`): beat.at goes quiet
  // past afterMin (4m), but st.sessions[sid].ts is fresh because the extension still pings every 10s.
  // MUST NOT fire Interrupted, and MUST still allow Ongoing at 15m; once session ping stops (>120s),
  // THEN Interrupted fires.
  const tLong = Date.now() + 100 * MIN;
  updateBeat({ sessionId: "sid-long-tool", project: "demo", turnId: "t-sleep-240", start: true, step: "bash: sleep 240", now: tLong });
  const stLive = loadState();
  stLive.sessions = { ...(stLive.sessions || {}), "sid-long-tool": { project: "demo", ts: tLong + 16 * MIN - 10_000 } };
  saveState(stLive);
  const hWhileLive = await runHaltedScan({ now: tLong + 16 * MIN, send: mockHaltedSend, cfg: haltedCfg });
  t(
    !hWhileLive.sent.some((x) => x.sessionId === "sid-long-tool"),
    "live session running a long tool (beat quiet 16m, session ping 10s ago) NEVER fires Interrupted",
    JSON.stringify(hWhileLive.sent),
  );
  const pWhileLive = await runProgressScan({ now: tLong + 16 * MIN, send: mockSend, cfg: testCfg });
  t(
    pWhileLive.sent.some((x) => x.sessionId === "sid-long-tool" && x.ok),
    "live session running a long tool DOES send Ongoing progress card at 15m+",
    JSON.stringify(pWhileLive.sent),
  );
  // Now the session actually dies (no ping for 3 minutes > liveGraceSec=120s)
  const hAfterDeath = await runHaltedScan({ now: tLong + 19 * MIN, send: mockHaltedSend, cfg: haltedCfg });
  t(
    hAfterDeath.sent.some((x) => x.sessionId === "sid-long-tool" && x.reason === "stale"),
    "once the Pi session stops pinging (>120s), Interrupted DOES fire",
    JSON.stringify(hAfterDeath.sent),
  );
  updateBeat({ sessionId: "sid-long-tool", project: "demo", turnId: "t-sleep-240", end: true, now: tLong + 20 * MIN });
}

// 11) Pi Web native compact status bar (lib/statusbar.mjs)
const hasBarePiNotify = (s) => typeof s === "string" && /pi-notify(?!-smart)/.test(s);

t(
  STATUS_KEY === "pi-notify-smart" &&
    STATUS_ICON === "🔔" &&
    BAR_WIDTH === 10 &&
    STATUS_REFRESH_MS === 30_000 &&
    REPLY_FLASH_MS === 4_000,
  "statusbar constants match contract (key=pi-notify-smart, icon=🔔, 10-block bar, 30s refresh, 4s reply flash)",
);

t(
  renderProgressBar(0, 30 * MIN) === "░░░░░░░░░░" &&
    renderProgressBar(18 * MIN, 30 * MIN) === "██████░░░░" &&
    renderProgressBar(30 * MIN, 30 * MIN) === "██████████" &&
    renderProgressBar(45 * MIN, 30 * MIN) === "██████████" &&
    renderProgressBar(-5 * MIN, 30 * MIN) === "░░░░░░░░░░",
  "renderProgressBar produces 10-block Unicode bars and clamps bounds",
);

const sbIdle = formatStatusBar({ phase: "idle" }, t0);
const sbClosed = formatStatusBar({ phase: "closed" }, t0);
const sbNull = formatStatusBar(null, t0);
t(sbIdle === undefined && sbClosed === undefined && sbNull === undefined, "formatStatusBar returns undefined for idle/closed/null");

const sbSending = formatStatusBar({ phase: "sending" }, t0);
t(
  sbSending === "🔔 pi-notify-smart · 📤 summarizing & sending…" && !hasBarePiNotify(sbSending),
  "formatStatusBar sending state matches contract and uses pi-notify-smart",
  sbSending,
);

const sbWaiting = formatStatusBar(
  {
    phase: "waiting",
    createdAt: t0,
    lastMailAt: t0,
    expires: t0 + 120 * MIN,
    emailsSent: 1,
    reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
  },
  t0 + 18 * MIN,
);
t(
  sbWaiting === "🔔 pi-notify-smart · ⏳ waiting reply [██████░░░░] 18m/30m · next reminder 12m (1/5)" && !hasBarePiNotify(sbWaiting),
  "formatStatusBar waiting state renders 10-block countdown progress bar with reminder interval and count",
  sbWaiting,
);

const sbWaitingRem2 = formatStatusBar(
  {
    phase: "waiting",
    createdAt: t0,
    lastMailAt: t0 + 30 * MIN,
    expires: t0 + 120 * MIN,
    emailsSent: 2,
    reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
  },
  t0 + 45 * MIN,
);
t(
  sbWaitingRem2 === "🔔 pi-notify-smart · ⏳ waiting reply [█████░░░░░] 15m/30m · next reminder 15m (2/5)" && !hasBarePiNotify(sbWaitingRem2),
  "formatStatusBar waiting state resets progress bar after reminder send and advances counter (2/5)",
  sbWaitingRem2,
);

const sbWaitingDisabled = formatStatusBar(
  {
    phase: "waiting",
    createdAt: t0,
    lastMailAt: t0,
    expires: t0 + 120 * MIN,
    emailsSent: 1,
    reminder: { enabled: false, intervalMin: 30, maxTotal: 5 },
  },
  t0 + 12 * MIN,
);
t(
  sbWaitingDisabled === "🔔 pi-notify-smart · ⏳ waiting reply (12m elapsed)" && !hasBarePiNotify(sbWaitingDisabled),
  "formatStatusBar falls back to elapsed-only when reminders are disabled",
  sbWaitingDisabled,
);

const sbWaitingExhausted = formatStatusBar(
  {
    phase: "waiting",
    createdAt: t0,
    lastMailAt: t0,
    expires: t0 + 120 * MIN,
    emailsSent: 5,
    reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
  },
  t0 + 12 * MIN,
);
t(
  sbWaitingExhausted === "🔔 pi-notify-smart · ⏳ waiting reply (12m elapsed)" && !hasBarePiNotify(sbWaitingExhausted),
  "formatStatusBar falls back to elapsed-only when reminders are exhausted",
  sbWaitingExhausted,
);

const sbExpired = formatStatusBar(
  {
    phase: "waiting",
    createdAt: t0,
    lastMailAt: t0,
    expires: t0 + 60 * MIN,
    emailsSent: 1,
    reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
  },
  t0 + 60 * MIN,
);
t(sbExpired === undefined, "formatStatusBar returns undefined once card expires", String(sbExpired));

const sbReplied = formatStatusBar({ phase: "replied", repliedAt: t0, flashMs: 4_000 }, t0 + 1_000);
const sbRepliedAfter = formatStatusBar({ phase: "replied", repliedAt: t0, flashMs: 4_000 }, t0 + 4_000);
t(
  sbReplied === "🔔 pi-notify-smart · ✅ reply received" && !hasBarePiNotify(sbReplied) && sbRepliedAfter === undefined,
  "formatStatusBar shows reply received during flash window and clears after",
  JSON.stringify({ sbReplied, sbRepliedAfter }),
);

// Controller lifecycle: sending -> waiting -> local refresh -> reminder sync -> reply flash -> clear -> close/expiry
const calls = [];
let fakeNow = t0;
const ctrl = createStatusBarController({
  setStatus: (key, text) => calls.push({ key, text }),
  now: () => fakeNow,
  refreshMs: 25,
  flashMs: 40,
});

ctrl.setSending();
t(
  calls.length === 1 &&
    calls[0].key === "pi-notify-smart" &&
    calls[0].text === "🔔 pi-notify-smart · 📤 summarizing & sending…",
  "controller setSending emits status under key pi-notify-smart",
  JSON.stringify(calls[0]),
);

ctrl.setWaiting({
  questionId: "q-sb-1",
  createdAt: t0,
  lastMailAt: t0,
  expires: t0 + 120 * MIN,
  emailsSent: 1,
  reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
});
t(
  calls[calls.length - 1].text === "🔔 pi-notify-smart · ⏳ waiting reply [░░░░░░░░░░] 0m/30m · next reminder 30m (1/5)",
  "controller setWaiting emits initial 0m/30m waiting bar",
  JSON.stringify(calls[calls.length - 1]),
);

// Advance fake clock and let local refresh interval fire (no CLI spawns)
fakeNow = t0 + 18 * MIN;
await new Promise((r) => setTimeout(r, 45));
t(
  calls[calls.length - 1].text === "🔔 pi-notify-smart · ⏳ waiting reply [██████░░░░] 18m/30m · next reminder 12m (1/5)",
  "controller local refresh timer updates bar from cached timestamps without CLI spawns",
  JSON.stringify(calls[calls.length - 1]),
);

// Sync reminder sent -> resets bar and bumps (1/5) -> (2/5)
fakeNow = t0 + 30 * MIN;
ctrl.syncReminderSent({ questionId: "q-sb-1", emailsSent: 2, lastMailAt: fakeNow });
t(
  calls[calls.length - 1].text === "🔔 pi-notify-smart · ⏳ waiting reply [░░░░░░░░░░] 0m/30m · next reminder 30m (2/5)",
  "controller syncReminderSent resets countdown and updates reminder counter",
  JSON.stringify(calls[calls.length - 1]),
);

// Reply received flashes briefly then clears via setStatus("pi-notify-smart", undefined)
ctrl.setReplied();
t(
  calls[calls.length - 1].key === "pi-notify-smart" &&
    calls[calls.length - 1].text === "🔔 pi-notify-smart · ✅ reply received",
  "controller setReplied shows reply received status",
  JSON.stringify(calls[calls.length - 1]),
);
fakeNow += 5_000;
await new Promise((r) => setTimeout(r, 70));
t(
  calls[calls.length - 1].key === "pi-notify-smart" && calls[calls.length - 1].text === undefined && ctrl.getState().phase === "idle",
  "controller automatically clears status bar after reply flash",
  JSON.stringify(calls[calls.length - 1]),
);

// Close clears immediately
fakeNow = t0;
ctrl.setWaiting({
  questionId: "q-sb-2",
  createdAt: t0,
  lastMailAt: t0,
  expires: t0 + 60 * MIN,
  emailsSent: 1,
  reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
});
ctrl.clear();
t(
  calls[calls.length - 1].key === "pi-notify-smart" && calls[calls.length - 1].text === undefined,
  "controller clear immediately clears status bar on close",
  JSON.stringify(calls[calls.length - 1]),
);

// Expiry clears automatically on refresh
ctrl.setWaiting({
  questionId: "q-sb-3",
  createdAt: t0,
  lastMailAt: t0,
  expires: t0 + 60 * MIN,
  emailsSent: 1,
  reminder: { enabled: true, intervalMin: 30, maxTotal: 5 },
});
fakeNow = t0 + 61 * MIN;
await new Promise((r) => setTimeout(r, 45));
t(
  calls[calls.length - 1].key === "pi-notify-smart" && calls[calls.length - 1].text === undefined && ctrl.getState().phase === "idle",
  "controller clears status bar automatically when card expires",
  JSON.stringify(calls[calls.length - 1]),
);

// Verify every single emitted call uses key "pi-notify-smart" and never bare "pi-notify"
t(
  calls.every((c) => c.key === "pi-notify-smart" && !hasBarePiNotify(c.text)),
  'all emitted status bar updates use key "pi-notify-smart" and never bare "pi-notify"',
);
ctrl.dispose();

console.log("\n== status-card switches: one door, per-level resolution ==");
{
  const { setNotifyPref, resolveAck, resolveImages } = await import("../lib/routes.mjs");
  const CFGF = process.env.PI_NOTIFY_CONFIG;
  loadConfig(); // make sure the sandbox config file exists
  const r1 = setNotifyPref(CFGF, "session", "sid-sw", "ack", { throttleSec: 10 });
  t(r1.ok && r1.ack.enabled === true && r1.ack.throttleSec === 10, "prefs ack writes a session policy; declaring a number turns it ON", JSON.stringify(r1));
  const r2 = setNotifyPref(CFGF, "global", null, "ack", { enabled: false });
  t(r2.ok && r2.ack.enabled === false && r2.ack.source === "global", "prefs ack off works at the global level", JSON.stringify(r2));
  const eff = resolveAck(loadConfig(), null, "sid-sw");
  t(eff.enabled === true && eff.throttleSec === 10 && eff.source === "session", "session rule wins over the global off (session > global)", JSON.stringify(eff));
  const rBad = setNotifyPref(CFGF, "global", null, "progress", { firstMin: 999 });
  t(!rBad.ok && /firstMin must be 1\.\.240/.test(rBad.error || ""), "an out-of-range number is refused", JSON.stringify(rBad));
  const rUnset = setNotifyPref(CFGF, "session", "sid-sw", "ack", null);
  const eff2 = resolveAck(loadConfig(), null, "sid-sw");
  t(rUnset.ok && eff2.source === "global" && eff2.enabled === false, "unset falls back to the global rule correctly", JSON.stringify(eff2));
  const rImg = setNotifyPref(CFGF, "project", "proj-sw", "images", { maxImages: 1, maxMbPerImage: 0.5 });
  t(rImg.ok && rImg.images.maxImages === 1 && rImg.images.maxMbPerImage === 0.5, "prefs images tunes inline-image caps per project", JSON.stringify(rImg));
  t(resolveImages(loadConfig(), "proj-sw", null).maxImages === 1, "resolveImages reads the project rule back");
  const rLevel = setNotifyPref(CFGF, "planet", null, "ack", {});
  t(!rLevel.ok, "an unknown level is refused");
}

// Regression (the bug seen in production): state.json is written by the reply server AND by one
// short-lived cli.mjs per Pi session. A full-snapshot save used to erase the other writer, which
// deleted the "this turn was already alerted" marker -> a red Interrupted card every 60 seconds.
console.log("\n== state.json: several writers at once ==");
{
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const beat = async (args) => { await run(process.execPath, [CLI, "beat", ...args], { env: process.env }); };

  // 1) two processes, two different sessions: both beats must survive
  const snap = loadState();
  await Promise.all([
    beat(["--session", "sid-race-a", "--project", "demo", "--turn", "t-race", "--step", "bash: long job"]),
    beat(["--session", "sid-race-b", "--project", "demo", "--turn", "t-race", "--step", "edit: big.sql"]),
  ]);
  t(!!loadState().beats["sid-race-a"] && !!loadState().beats["sid-race-b"], "two concurrent writers each keep their own beat");
  saveState(snap); // the stale full snapshot, exactly what the scan used to write back
  const afterStale = loadState();
  t(!!afterStale.beats["sid-race-a"] && !!afterStale.beats["sid-race-b"], "saving an OLD snapshot no longer erases the other writers", JSON.stringify(Object.keys(afterStale.beats).filter((k) => k.startsWith("sid-race"))));

  // 2) marker written by the scan + heartbeat written by the session: both must be kept
  const nowR = Date.now();
  updateBeat({ sessionId: "sid-mark", project: "demo", turnId: "t-mark", start: true, step: "bash: sleep 300", now: nowR });
  const scanSnap = loadState(); // the scan read the state, then it sends an email (seconds)
  await beat(["--session", "sid-mark", "--project", "demo", "--turn", "t-mark", "--step", "bash: still running"]);
  scanSnap.beats["sid-mark"].haltedSentTurnId = "t-mark";
  saveState(scanSnap);
  const mk = loadState().beats["sid-mark"];
  t(mk.haltedSentTurnId === "t-mark", "the alerted marker survives a concurrent heartbeat write", JSON.stringify({ marker: mk.haltedSentTurnId, step: mk.step }));
  t(mk.running === true && mk.step === "bash: still running", "the fresher heartbeat still wins for the live fields", JSON.stringify({ running: mk.running, step: mk.step }));
  const quiet = await runHaltedScan({ now: nowR + 30 * MIN, send: mockHaltedSend, cfg: haltedCfg });
  t(!quiet.sent.some((s) => s.sessionId === "sid-mark"), "the scan stays quiet for a turn already marked", JSON.stringify(quiet.sent.map((s) => s.sessionId)));

  // 3) a turn closed by another process must not be resurrected by an older snapshot
  updateBeat({ sessionId: "sid-end", project: "demo", turnId: "t-end", start: true, step: "bash: job", now: Date.now() });
  const beforeEnd = loadState();
  await beat(["--session", "sid-end", "--project", "demo", "--turn", "t-end", "--end"]);
  beforeEnd.beats["sid-end"].step = "stale step";
  saveState(beforeEnd);
  const ended = loadState().beats["sid-end"];
  t(ended.running === false && ended.closedNormally === true, "--end from another process is not undone by an older snapshot", JSON.stringify({ running: ended.running, closed: ended.closedNormally }));

  // 4) the other shared keys: watermark + quota
  saveState({ imapCursor: { "box:1": 100 } });
  saveState({ imapCursor: { "box:1": 90 } });
  t(loadState().imapCursor["box:1"] === 100, "the IMAP watermark never goes backwards (no re-reading old mail)");
  const T = Date.now();
  saveState({ sent: [{ ts: T - 5000, channel: "email", code: 200 }] }, { replace: ["sent"] });
  saveState({ sent: [{ ts: T - 4000, channel: "sms", code: 200 }] });
  t(loadState().sent.length === 2, "quota records from two writers both survive", JSON.stringify(loadState().sent));
  saveState({ sent: [{ ts: T - 4000, channel: "sms", code: 200 }] });
  t(loadState().sent.length === 2, "the same record written twice is not counted twice", JSON.stringify(loadState().sent));
  saveState({ sent: [{ ts: T - 30 * 24 * 3600_000, channel: "email", code: 200 }] });
  t(loadState().sent.length === 2, "a record older than a day is dropped: the file stays bounded", JSON.stringify(loadState().sent));

  // the same bound for beats, plus the resurrection guard: a beat closed minutes ago is still
  // known, so a late event cannot turn it back into a live turn
  saveState({ beats: { "sid-ancient": { turnId: "old", at: T - 3 * 24 * 3600_000, running: false, closedNormally: true } } });
  t(!loadState().beats["sid-ancient"], "a beat closed more than a day ago is dropped (bounded file)");
  updateBeat({ sessionId: "sid-live", project: "demo", turnId: "t-live", start: true, step: "bash: work", now: T });
  updateBeat({ sessionId: "sid-live", project: "demo", turnId: "t-live", end: true, now: T - 60_000 });
  t(!!loadState().beats["sid-live"], "a beat closed a minute ago is still known", JSON.stringify(loadState().beats["sid-live"] || null));
}

// SMS credentials as a REFERENCE (file:/env:), never clear text in config.json:
// the Free Mobile key used to sit in config.json in the clear while the mail passwords did not.
{
  const { storeSecret, dropSecret } = await import("../lib/secrets.mjs");
  const { sendSms } = await import("../lib/notify.mjs");
  const refPass = storeSecret("test-sms-pass", "REFPASS123");
  const refUser = storeSecret("test-sms-user", "REFUSER");
  t(/^file:/.test(refPass) && (fs.statSync(refPass.slice(5)).mode & 0o777) === 0o600, "the SMS reference is a 0600 file");

  let seenQuery = "";
  const srv = await new Promise((res) => {
    const s = http.createServer((req, r) => {
      seenQuery = new URL(req.url, "http://x").search;
      r.writeHead(200, { "content-type": "application/json" });
      r.end('{"ok":true}');
    });
    s.listen(0, "127.0.0.1", () => res(s));
  });
  const cfgSms = {
    sms: { enabled: true, endpoint: `http://127.0.0.1:${srv.address().port}/sms`, user: refUser, pass: refPass, maxLength: 480, pingMaxLength: 90 },
    rateLimit: { maxPerWindow: 8, windowMinutes: 20 },
  };
  const s1 = await sendSms("hello", cfgSms);
  const q = new URLSearchParams(seenQuery);
  t(s1.ok === true && q.get("user") === "REFUSER" && q.get("pass") === "REFPASS123", "file:/env: SMS credentials are resolved before sending", JSON.stringify({ code: s1.code, user: q.get("user") }));
  t(!JSON.stringify(cfgSms.sms).includes("REFPASS123"), "config keeps only the reference (no clear key)");
  const s2 = await sendSms("hello", { ...cfgSms, sms: { ...cfgSms.sms, pass: "file:/nonexistent/pn-secret.txt" } });
  t(s2.ok === false && /credentials missing/.test(s2.error || ""), "an unreadable secret file = missing credentials, not a bogus send", JSON.stringify(s2));
  const s3 = await sendSms("hello", { ...cfgSms, sms: { ...cfgSms.sms, user: "PLAINUSER", pass: "PLAINPASS" } });
  t(s3.ok === true && new URLSearchParams(seenQuery).get("pass") === "PLAINPASS", "a plain value still works (backward compatible)");
  srv.close();
  dropSecret(refPass);
  dropSecret(refUser);
}

// 14) Wake-on-Reply: keeps 0 idle Pi sessions in memory and wakes ONLY sleeping sessions with unclaimed replies
{
  const { runWakeScan, resetWakeCooldowns } = await import("../lib/wake.mjs");
  const { newQuestion, recordReply, claimReplies } = await import("../lib/inbox.mjs");
  resetWakeCooldowns();

  const wakeHits = [];
  const fakeFetch = async (url, init) => {
    wakeHits.push({ url, method: init?.method, body: JSON.parse(init?.body || "{}") });
    return { ok: true, status: 200, text: async () => '{"success":true}' };
  };
  const wakeCfg = {
    ...defCfg,
    notify: {
      ...defCfg.notify,
      wake: { enabled: true, delaySec: 18, cooldownSec: 60, liveGraceSec: 30, piWebUrl: "http://127.0.0.1:30141" },
    },
  };

  // A sleeping session (not in state.sessions, or ping > 30s ago) receives a reply
  const qW = newQuestion({ project: "wake-proj", question: "Wake sleeping session?", sessionId: "sid-sleep-1", kind: "decision" });
  const rW = recordReply(qW.id, qW.token, "Wake up and run tests!", "email");
  const tReply = rW.reply.at;

  // Before delaySec (10s < 18s): do NOT wake yet (give live tick() a chance)
  const wEarly = await runWakeScan({ cfg: wakeCfg, fetchImpl: fakeFetch, now: tReply + 10_000 });
  t(wEarly.woken.length === 0 && wakeHits.length === 0, "wake waits delaySec (18s) before waking a session", JSON.stringify(wEarly));

  // If the session IS live (pinged 5s ago), do NOT wake
  const stLiveW = loadState();
  stLiveW.sessions = { ...(stLiveW.sessions || {}), "sid-sleep-1": { project: "wake-proj", ts: tReply + 20_000 } };
  saveState(stLiveW);
  const wLive = await runWakeScan({ cfg: wakeCfg, fetchImpl: fakeFetch, now: tReply + 25_000 });
  t(wLive.woken.length === 0 && wakeHits.length === 0, "wake skips sessions that are already live (< 30s since last ping)", JSON.stringify(wLive));

  // Now the session is sleeping (ping was 60s ago > 30s): wake fires POST /api/agent/<sid> {"type":"get_state"}
  const wSleep = await runWakeScan({ cfg: wakeCfg, fetchImpl: fakeFetch, now: tReply + 80_000 });
  t(
    wSleep.woken.length === 1 &&
      wSleep.woken[0].ok === true &&
      wakeHits.length === 1 &&
      wakeHits[0].url === "http://127.0.0.1:30141/api/agent/sid-sleep-1" &&
      wakeHits[0].method === "POST" &&
      wakeHits[0].body.type === "get_state",
    "wake sends POST /api/agent/<sid> {type:'get_state'} for a sleeping session with an unclaimed reply",
    JSON.stringify({ wSleep, wakeHits }),
  );

  // Cooldown prevents spamming wake inside 60s
  const wCool = await runWakeScan({ cfg: wakeCfg, fetchImpl: fakeFetch, now: tReply + 100_000 });
  t(wCool.woken.length === 0 && wakeHits.length === 1, "wake cooldown suppresses duplicate wakes within cooldownSec", JSON.stringify(wCool));

  // Once the reply is claimed, no more wakes even after cooldown expires
  claimReplies([rW.reply.id]);
  const wDone = await runWakeScan({ cfg: wakeCfg, fetchImpl: fakeFetch, now: tReply + 200_000 });
  t(wDone.woken.length === 0 && wakeHits.length === 1, "claimed replies never trigger a wake", JSON.stringify(wDone));
}

fs.rmSync(SB, { recursive: true, force: true });
console.log(`\nstatus.test: ${ok} ok, ${fail} fail`);
if (fail) process.exit(1);
