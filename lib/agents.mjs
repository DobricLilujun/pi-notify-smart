import fs from "node:fs";
import path from "node:path";
import { RUN_ROOT } from "./store.mjs";

/**
 * WHICH Pi session is asking?
 *
 * A notification created through the MCP door (psmart_notify) has no idea which session it came
 * from, and a card without a sessionId cannot route replies back to that session, cannot wake it,
 * and lands in the "orphan" bucket - which was exactly why one human reply waited 11 hours.
 *
 * The process tree tells us: every CLI call the extension makes is a CHILD of the pi process that
 * owns the session, and the MCP server is spawned by that same pi process. So the extension's
 * calls register `pid -> session`, and the MCP server finds its own session by walking up to the
 * pi process that started it.
 */
export const AGENTS_PATH = process.env.PI_NOTIFY_AGENTS || path.join(RUN_ROOT, "agents.json");

const STALE_MS = 15 * 60_000; // a pi process that has not been seen for 15 min is gone
const alive = (pid) => Number.isFinite(pid) && pid > 0 && fs.existsSync(`/proc/${pid}`);

function readRegistry() {
  try {
    const j = JSON.parse(fs.readFileSync(AGENTS_PATH, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

function writeRegistry(map) {
  const now = Date.now();
  for (const [pid, v] of Object.entries(map)) {
    const stale = now - (v.at || 0) > STALE_MS;
    if (stale || (v.pid !== undefined && !alive(v.pid))) delete map[pid];
  }
  // two Pi sessions beat at the same moment: a UNIQUE temp name per writer, and a re-merge
  // under a fresh read, so a lost race costs one entry - never a crash inside a session
  const dir = path.dirname(AGENTS_PATH);
  const tmp = path.join(dir, `agents.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const fresh = readRegistry();
      const merged = { ...fresh };
      for (const [pid, v] of Object.entries(map)) if (!merged[pid] || (merged[pid].at || 0) <= (v.at || 0)) merged[pid] = v;
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 1));
      fs.renameSync(tmp, AGENTS_PATH);
      try {
        fs.chmodSync(AGENTS_PATH, 0o600);
      } catch {}
      return merged;
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      if (attempt === 2) return map; // registration is an optimisation, never a reason to fail a beat
    }
  }
  return map;
}

/**
 * Called by the CLI whenever a command carries `--session` (beat / replies / notify): the parent
 * process of this CLI child IS the pi process that owns that session.
 */
export function registerAgent({ pid = process.ppid, sessionId, project = null, cwd = null, forcePid = null } = {}) {
  const at = forcePid || pid;
  if (!at || !sessionId) return { ok: false, skipped: "pid or session missing" };
  const map = readRegistry();
  map[String(at)] = { pid: at, sessionId, project: project || map[String(at)]?.project || null, cwd: cwd || map[String(at)]?.cwd || null, at: Date.now() };
  writeRegistry(map);
  return { ok: true, pid: at, sessionId, file: AGENTS_PATH };
}

/** All ancestors of `from` (self first), read from /proc - the chain from the MCP server to pi. */
function ancestry(from = process.pid, max = 12) {
  const chain = [];
  let pid = from;
  for (let i = 0; i < max && pid > 1; i++) {
    chain.push(pid);
    try {
      // /proc/<pid>/stat: "pid (comm) state ppid ..." - comm may contain spaces/parens
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
      pid = Number(rest[1]); // ppid
    } catch {
      break;
    }
  }
  return chain;
}

/**
 * The session this process belongs to, if we can prove it:
 *  1. an ancestor pid we registered (exact, always right), or
 *  2. exactly one live agent whose cwd is our cwd (safe only when it is unambiguous).
 */
export function resolveHostAgent({ fromPid = process.pid, cwd = process.cwd() } = {}) {
  const map = readRegistry();
  const now = Date.now();
  const fresh = Object.values(map).filter((v) => v?.sessionId && now - (v.at || 0) < STALE_MS);
  for (const pid of ancestry(fromPid)) {
    const hit = map[String(pid)];
    if (hit?.sessionId) return { sessionId: hit.sessionId, project: hit.project || null, cwd: hit.cwd || null, pid, how: "process-tree" };
  }
  const same = fresh.filter((v) => v.cwd && cwd && path.resolve(v.cwd) === path.resolve(cwd));
  const uniq = [...new Set(same.map((v) => v.sessionId))];
  if (uniq.length === 1) return { sessionId: uniq[0], project: same[0].project || null, cwd: same[0].cwd || null, how: "cwd-unique" };
  return null;
}

/** A short label for logs and the settings page. */
export function agentRegistry() {
  const map = readRegistry();
  const now = Date.now();
  return Object.values(map)
    .filter((v) => v?.sessionId)
    .map((v) => ({ pid: v.pid, sessionId: v.sessionId, project: v.project, cwd: v.cwd, seenSecAgo: Math.round((now - (v.at || 0)) / 1000), alive: alive(v.pid) }))
    .sort((a, b) => a.seenSecAgo - b.seenSecAgo);
}
