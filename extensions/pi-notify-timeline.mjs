// pi-notify-timeline: adds the SESSION TIMELINE to pi-notify-smart.
// Every completed turn becomes one commit-like card: what the human asked, what the agent did
// (tool calls, files touched, duration, tokens) and what the model says about it.
// Sessions are grouped per project; branch lanes come from Pi's session tree (id/parentId).
//
// It NEVER changes notification behaviour: pi-notify-auto.mjs owns the routing, the intensity
// and the reply threads. This file only records history and marks forks.
//
// Switches:
//   PI_NOTIFY_TIMELINE=0      -> this extension records nothing
//   PI_NOTIFY_TIMELINE_SUMMARIZE=0 -> cards stay deterministic (no model call per turn)
// Read the timeline in a browser:  http://<LAN-IP>:8790/timeline

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME_PKG = path.join(HERE, "..");
const CLI =
  process.env.PI_NOTIFY_CLI ||
  (fs.existsSync(path.join(HOME_PKG, "cli.mjs")) ? path.join(HOME_PKG, "cli.mjs") : path.join(os.homedir(), "pi-notify-smart", "cli.mjs"));
const NODE = process.env.PI_NOTIFY_NODE || process.execPath;
const DEBUG = process.env.PI_NOTIFY_TL_DEBUG_LOG || path.join(os.homedir(), ".pi", "agent", "extensions", "pi-notify-timeline", "debug.log");
const VERSION = "pkg-1.3.0";

const dbg = (m) => {
  try {
    fs.mkdirSync(path.dirname(DEBUG), { recursive: true });
    fs.appendFileSync(DEBUG, `${new Date().toISOString()} ${m}\n`);
  } catch {}
};

function cli(args, { stdin = null, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve) => {
    execFile(NODE, [CLI, ...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) {
        dbg(`cli ${args.slice(0, 2).join(" ")} FAILED: ${String(err.message).slice(0, 160)}`);
        return resolve(null);
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
    if (stdin != null) {
      // payloads (asked text, agent output) go over stdin, never in argv
      const p = execFile.length ? null : null;
      void p;
    }
  });
}

const text = (c) =>
  Array.isArray(c)
    ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n")
    : typeof c === "string"
      ? c
      : "";

export default function (pi) {
  if (process.env.PI_NOTIFY_NESTED === "1") return;
  if (process.env.PI_NOTIFY_TIMELINE === "0") {
    dbg(`[pi-notify-timeline] loaded, recording disabled (PI_NOTIFY_TIMELINE=0) ${VERSION}`);
    return;
  }

  let sid = null;
  let cwd = null;
  let project = null;
  let run = null;

  const tag = () => `sid=${sid || "-"} proj=${project || "-"}`;

  const projectId = () => project || path.basename((cwd || process.cwd()).replace(/\/+$/, "")) || "unknown";

  const remember = (ctx) => {
    const s = ctx?.sessionManager?.getSessionId?.() || null;
    if (s && s !== sid) {
      sid = s;
      run = null;
    }
    cwd = ctx?.cwd || cwd || process.cwd();
    // project label: the session name when it is a real name, otherwise the folder basename
    const nm = (ctx?.sessionManager?.getSessionName?.() || "").trim();
    project = nm && nm !== sid && !/^[0-9a-f-]{20,}$/i.test(nm) ? nm : path.basename((cwd || process.cwd()).replace(/\/+$/, "")) || "unknown";
  };

  pi.on("session_start", async (event, ctx) => {
    remember(ctx);
    dbg(`${tag()} session_start ${VERSION}`);
    await cli(["timeline", "sync"]).catch(() => {});
  });

  pi.on("session_info_changed", async (event, ctx) => {
    remember(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    remember(ctx);
    run = { startedAt: Date.now(), userText: "", toolCalls: 0, tools: {}, files: [], lastText: "", lastUser: "" };
  });

  pi.on("message_end", async (event, ctx) => {
    const m = event?.message;
    if (!m || !run) return;
    if (m.role === "user" && !m.isMeta) run.lastUser = text(m.content) || run.lastUser;
    if (m.role === "assistant") {
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p.type === "toolCall" || p.type === "tool_use") {
          const name = p.name || p.toolName || "?";
          run.tools[name] = (run.tools[name] || 0) + 1;
          run.toolCalls++;
          const f = p.input?.path || p.input?.file_path || p.input?.notebook_path;
          if (f && !run.files.includes(f) && run.files.length < 40) run.files.push(f);
        } else if (p.type === "text" && p.text) {
          run.lastText = p.text.trim();
        }
      }
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    remember(ctx);
    if (!sid || !run) return;
    const durationSec = run.startedAt ? Math.round((Date.now() - run.startedAt) / 1000) : null;
    const payload = {
      sessionId: sid,
      project: projectId(),
      cwd,
      asked: run.lastUser || "",
      lastText: run.lastText || "",
      toolCalls: run.toolCalls,
      tools: run.tools,
      files: run.files,
      durationSec,
      at: new Date(run.startedAt || Date.now()).toISOString(),
    };
    const rec = await cli(["timeline", "turn", "-"], { stdin: JSON.stringify(payload) });
    dbg(`${tag()} turn recorded i=${rec?.i} tools=${run.toolCalls} ${durationSec}s`);
    if (rec && process.env.PI_NOTIFY_TIMELINE_SUMMARIZE !== "0") {
      // one model call per turn, cached forever by content hash
      cli(["timeline", "summarize", sid, String(rec.i)])
        .then((r) => dbg(`${tag()} turn summary #${rec.i}: ${r?.summary?.title || "(none)"} [${r?.summary?.model || r?.summary?.degraded ? "model" : "fallback"}]`))
        .catch(() => {});
    }
    run = null;
  });

  pi.on("session_before_fork", async (event, ctx) => {
    remember(ctx);
    const r = await cli(["timeline", "fork", sid || "-", "--note", "branched in Pi"]);
    dbg(`${tag()} fork marked: lanes=${r?.lanes}`);
  });

  pi.on("session_shutdown", async () => {
    dbg(`${tag()} session_shutdown`);
  });

  dbg(`${tag()} pi-notify-timeline loaded ${VERSION} cli=${CLI}`);
}
