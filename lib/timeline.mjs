// pi-notify-smart timeline: every exchange is a commit-like card.
// One card per TURN (what the human asked / what the agent did), grouped per session,
// sessions grouped per project, with branch lanes taken from Pi's session tree (id/parentId).
//
// Sources, all READ-ONLY:
//  - ~/.pi/agent/sessions/--<cwd>--/<ts>_<sessionId>.jsonl  (Pi's own session trees)
//  - inbox.json (notification cards + human replies, attached to their sessionId)
//  - state.json (heartbeats: which session is live right now)
// The only thing written is our own store: timeline.json / timeline-index.json under RUN_ROOT.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import crypto from "node:crypto";
import { RUN_ROOT, loadState } from "./config.mjs";
import { getQuestion, repliesFor } from "./inbox.mjs";

// paths come from lib/store.mjs (PI_NOTIFY_* > store pointer > package folder)
import { TL_PATH as _TL, TL_INDEX_PATH as _TLI } from "./store.mjs";
export const TL_PATH = _TL;
export const TL_INDEX_PATH = _TLI;
export const SESSIONS_DIR = process.env.PI_NOTIFY_SESSIONS_DIR || path.join(os.homedir(), ".pi", "agent", "sessions");

const h = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 16);

function readJson(p, fb) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fb;
  }
}
const writeJson = (p, d) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(d));
};

export function readTL() {
  const d = readJson(TL_PATH, { v: 1, sessions: {}, turns: {}, summaries: {}, live: {} });
  d.sessions ||= {};
  d.turns ||= {};
  d.summaries ||= {};
  d.live ||= {};
  return d;
}
export const writeTL = (d) => writeJson(TL_PATH, d);

/** project name of a session: same rule as the routing (folder --home-user-proj-x-- -> cwd basename) */
export function projectOf(cwd, folder) {
  if (cwd) {
    const b = path.basename(String(cwd).replace(/\/+$/, ""));
    if (b && b !== os.homedir()) return b;
    return b || "home";
  }
  const f = String(folder || "").replace(/^-+|-+$/g, "").replace(/-/g, "/");
  return path.basename(f) || "unknown";
}

/** all Pi session files, newest first */
export function discoverSessions(dir = SESSIONS_DIR) {
  const out = [];
  let folders = [];
  try {
    folders = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const folder of folders) {
    const full = path.join(dir, folder);
    let files = [];
    try {
      if (!fs.statSync(full).isDirectory()) continue;
      files = fs.readdirSync(full).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(full, f);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const m = /_(01[0-9a-z-]+)\.jsonl$/.exec(f);
      out.push({
        file,
        folder,
        sessionId: m ? m[1] : path.basename(f, ".jsonl"),
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        firstTs: (f.match(/^(\d{4}-\d{2}-\d{2}T[\d-]+)/) || [])[1] || null,
      });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** one user turn = a human message, then everything the agent did until the next human message */
function extractTurns(file, { maxToolLines = 200 } = {}) {
  return new Promise((resolve, reject) => {
    const turns = [];
    const entries = new Map(); // id -> {parentId, type, turnIndex}
    const children = new Map(); // parentId -> [ids]
    let header = null;
    let cur = null;
    let idx = 0;
    const turnOfEntry = (id) => {
      let cur2 = id;
      let guard = 0;
      while (cur2 && guard++ < 2000) {
        const e2 = entries.get(cur2);
        if (e2 && e2.turnIdx != null) return turns[e2.turnIdx];
        cur2 = e2?.parentId ?? null;
      }
      return null;
    };
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (e.type === "session") {
        header = { id: e.id, cwd: e.cwd, version: e.version, timestamp: e.timestamp };
        return;
      }
      if (e.id) {
        entries.set(e.id, { parentId: e.parentId || null, type: e.type });
        if (e.parentId) children.set(e.parentId, [...(children.get(e.parentId) || []), e.id]);
      }
      const m = e.type === "message" ? e.message : null;
      if (!m) {
        if (e.type === "compaction") {
          const own = e.id ? turnOfEntry(e.parentId) : null;
          if (own) own.compacted = true;
          else if (cur) cur.compacted = true;
        }
        return;
      }
      const isHuman = m.role === "user" && !(m.isMeta || (Array.isArray(m.content) && m.content.length === 1 && m.content[0].type === "toolResult"));
      if (isHuman) {
        if (cur) turns.push(cur);
        if (e.id) entries.set(e.id, { parentId: e.parentId || null, type: e.type, turnIdx: turns.length });
        cur = {
          i: idx++,
          at: e.timestamp || header?.timestamp || null,
          entryId: e.id || null,
          parentId: e.parentId || null,
          asked: textOf(m.content).slice(0, 1200),
          agentDid: [],
          lastText: "",
          tools: {},
          toolCalls: 0,
          files: [],
          models: [],
          tokens: { input: 0, output: 0 },
          compacted: false,
        };
        return;
      }
      // assign the message to the turn of its NEAREST ancestor human entry:
      // Pi interleaves branch (fork) entries, so arrival order alone would mix two lanes.
      const owner = e.parentId ? turnOfEntry(e.parentId) : cur;
      const t = owner || cur;
      if (!t) return;
      if (m.role === "assistant") {
        const parts = Array.isArray(m.content) ? m.content : [];
        for (const p of parts) {
          if (p.type === "toolCall" || p.type === "tool_use") {
            const name = p.name || p.toolName || "?";
            t.tools[name] = (t.tools[name] || 0) + 1;
            t.toolCalls++;
            const f = p.input?.path || p.input?.file_path || p.input?.notebook_path;
            if (f && t.files.length < 40 && !t.files.includes(f)) t.files.push(f);
            if ((name === "bash" || name === "edit") && typeof p.input?.command === "string") {
              for (const mm of p.input.command.matchAll(/([^\s"'`;|&]+\/[\w./-]+\.(?:mjs|js|ts|json|md|py|sh|txt|html))/g)) {
                if (t.files.length < 40 && !t.files.includes(mm[1])) t.files.push(mm[1]);
              }
            }
          } else if (p.type === "text" && p.text) {
            if (t === cur) t.lastText = p.text.trim().slice(0, 900);
            else t.branchText = (t.branchText || "") + p.text.trim().slice(0, 300);
          }
        }
        if (m.model) t.models.push(m.model);
        if (m.usage) {
          t.tokens.input += m.usage.input_tokens || m.usage.input || 0;
          t.tokens.output += m.usage.output_tokens || m.usage.output || 0;
        }
      } else if (m.role === "toolResult") {
        const name = m.toolName || "?";
        const err = /error|failed|not found|denied/i.test(textOf(m.content).slice(0, 300));
        t.agentDid.push(`${name}${err ? " (error)" : ""}`);
        if (err) t.errors = (t.errors || 0) + 1;
        if (t.agentDid.length > maxToolLines) t.agentDid.shift();
      }
    });
    rl.on("close", () => {
      if (cur) turns.push(cur);
      // duration of a turn = until the next turn starts
      for (let i = 0; i < turns.length; i++) {
        const a = turns[i].at ? Date.parse(turns[i].at) : null;
        const b = turns[i + 1]?.at ? Date.parse(turns[i + 1].at) : null;
        turns[i].durationSec = a && b ? Math.max(0, Math.round((b - a) / 1000)) : null;
        turns[i].tools = Object.entries(turns[i].tools).reduce((o, [k, v]) => ({ ...o, [k]: v }), {});
        turns[i].models = [...new Set(turns[i].models)];
        turns[i].hash = h(`${turns[i].asked}|${turns[i].lastText}|${turns[i].toolCalls}`);
      }
      resolve({ header, turns, forks: forksOf(entries, children), entriesMap: entries });
    });
    rl.on("error", reject);
  });
}

const textOf = (c) =>
  Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join(" ") : String(c || "");

/**
 * Branch lanes: an entry with several children is a fork (Pi's in-place branching / tree).
 * Each turn gets `lane`: the index of the branch it belongs to, and `forkAt` the turn it split from.
 */
function forksOf(entries, children) {
  const forks = [];
  for (const [id, kids] of children) if (kids.length > 1) forks.push({ entryId: id, kids });
  return forks;
}

function assignLanes(turns, forks, entriesMap = new Map()) {
  if (!forks.length) {
    for (const t of turns) {
      t.lane = 0;
      t.forkAt = null;
    }
    return { lanes: 1, forks: [] };
  }
  const forkAtEntry = new Map(forks.map((f) => [f.entryId, f]));
  const laneOfEntry = new Map();
  const byTurnEntry = new Map(turns.map((t) => [t.entryId, t]));
  let lanes = 1;
  const out = [];
  for (const f of forks) {
    // the fork sits under an assistant/tool entry: walk up to the turn that owns it
    let up = f.entryId;
    let ownerTurn = byTurnEntry.get(up) || null;
    let guard = 0;
    while (!ownerTurn && up && guard++ < 3000) {
      const e = entriesMap.get(up);
      up = e?.parentId ?? null;
      ownerTurn = up ? byTurnEntry.get(up) || null : null;
    }
    const baseLane = ownerTurn ? ownerTurn.lane ?? 0 : 0;
    out.push({ atTurn: ownerTurn?.i ?? null, entryId: f.entryId, branches: f.kids.length });
    f.kids.forEach((kid, n) => {
      if (n === 0) laneOfEntry.set(kid, baseLane);
      else {
        lanes++;
        laneOfEntry.set(kid, lanes - 1);
      }
    });
  }
  for (const t of turns) {
    t.lane = laneOfEntry.get(t.entryId) ?? t.lane ?? 0;
    const f = out.find((o) => o.entryId === t.parentId);
    t.forkAt = f ? f.atTurn ?? Math.max(0, t.i - 1) : null;
  }
  return { lanes, forks: out };
}

/** deterministic (free) summary of a turn, used when the model is off/unavailable */
export function fallbackSummary(turn) {
  const did = turn.agentDid || [];
  const tools = Object.entries(turn.tools || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} x${v}`);
  return {
    title: (turn.asked || "task").split("\n")[0].slice(0, 70),
    agentDid: [
      turn.toolCalls ? `${turn.toolCalls} tool call(s): ${tools.slice(0, 4).join(", ")}` : "no tool call (answer only)",
      turn.files.length ? `files touched: ${turn.files.slice(0, 4).join(", ")}` : "no file touched",
      turn.lastText ? `last answer: ${turn.lastText.slice(0, 180)}` : "no final answer recorded",
    ],
    humanAsked: (turn.asked || "").slice(0, 240),
    outcome: (turn.errors ? `${turn.errors} tool call(s) failed` : "completed"),
    degraded: true,
  };
}

/** one call to Pi's own model per turn, cached forever by content hash */
export async function summarizeTurn(turn, cfg) {
  const tl = readTL();
  const cached = tl.summaries[turn.hash];
  if (cached) return cached;
  if (cfg?.timeline?.summarize === false || process.env.PI_NOTIFY_TL_LLM === "0") return fallbackSummary(turn);
  try {
    const { llmJson } = await import("./llm.mjs");
    const sys =
      "You write the HISTORY CARD of one work turn of a coding agent, for a human reviewing a timeline. " +
      "Reply with JSON only: {\"title\": string<=70 chars, \"humanAsked\": string<=200, \"agentDid\": [3 short bullets, each <=140 chars], \"outcome\": \"completed|partial|failed|answered|blocked\"}. " +
      "Be concrete: name the files, commands, tests and decisions that actually happened. No praise, no filler.";
    const user = JSON.stringify({
      asked: (turn.asked || "").slice(0, 900),
      toolCalls: turn.toolCalls,
      tools: turn.tools,
      files: turn.files.slice(0, 12),
      lastAnswer: (turn.lastText || "").slice(0, 900),
      toolNamesUsed: (turn.agentDid || []).slice(-12),
    });
    const j = await llmJson({ system: sys, user, cfg });
    const s = {
      title: String(j.title || turn.asked || "turn").slice(0, 80),
      humanAsked: String(j.humanAsked || turn.asked || "").slice(0, 240),
      agentDid: (Array.isArray(j.agentDid) ? j.agentDid : []).map((x) => String(x).slice(0, 160)).slice(0, 5),
      outcome: String(j.outcome || "completed").slice(0, 20),
      model: j._model || "llm",
      at: Date.now(),
    };
    if (!s.agentDid.length) return { ...fallbackSummary(turn), title: s.title };
    const tl2 = readTL();
    tl2.summaries[turn.hash] = s;
    writeTL(tl2);
    return s;
  } catch {
    return fallbackSummary(turn);
  }
}

/**
 * Index sessions into the store.
 * opts: { cfg, summarize, limit, force, onProgress(done,total) }
 */
export async function indexAll(opts = {}) {
  const { cfg = null, summarize = true, limit = 0, force = false, onProgress = null, dir = SESSIONS_DIR } = opts;
  const found = discoverSessions(dir);
  const idx = readJson(TL_INDEX_PATH, { v: 1, files: {} });
  const tl = readTL();
  let done = 0;
  let skipped = 0;
  const maxBytes = (cfg?.timeline?.maxSessionFileMb || 24) * 1024 * 1024;
  const targets = found.filter((s) => (force || idx.files[s.file]?.sig !== `${s.mtimeMs}:${s.size}`) && s.size <= maxBytes);
  for (const s of (limit ? targets.slice(0, limit) : targets)) {
    const { header, turns, forks, entriesMap } = await extractTurns(s.file);
    const sessionId = header?.id || s.sessionId;
    const cwd = header?.cwd || null;
    const project = projectOf(cwd, s.folder);
    const { lanes, forks: forkPoints } = assignLanes(turns, forks, entriesMap);
    let summaries = 0;
    if (summarize) {
      for (const t of turns) {
        t.summary = await summarizeTurn(t, cfg);
        summaries++;
      }
    }
    tl.sessions[sessionId] = {
      id: sessionId,
      project,
      cwd,
      file: s.file,
      startedAt: header?.timestamp || s.firstTs,
      lastAt: turns.length ? turns[turns.length - 1].at : header?.timestamp,
      turns: turns.length,
      lanes,
      forkPoints,
      toolCalls: turns.reduce((a, t) => a + t.toolCalls, 0),
      tokens: turns.reduce((a, t) => ({ input: a.input + t.tokens.input, output: a.output + t.tokens.output }), { input: 0, output: 0 }),
      indexedAt: Date.now(),
    };
    tl.turns[sessionId] = turns.map((t) => ({
      i: t.i,
      at: t.at,
      lane: t.lane,
      forkAt: t.forkAt,
      asked: t.asked,
      toolCalls: t.toolCalls,
      tools: t.tools,
      files: t.files,
      durationSec: t.durationSec,
      lastText: t.lastText,
      errors: t.errors || 0,
      branchText: t.branchText || null,
      hash: t.hash,
      summary: t.summary || tl.summaries[t.hash] || null,
      models: t.models,
      tokens: t.tokens,
      compacted: t.compacted,
    }));
    idx.files[s.file] = { sig: `${s.mtimeMs}:${s.size}`, sessionId, project, turns: turns.length, at: Date.now() };
    writeJson(TL_INDEX_PATH, idx);
    writeTL(tl);
    done++;
    onProgress?.(done, targets.length, { sessionId, project, turns: turns.length, summaries });
    if (limit && done >= limit) break;
  }
  skipped = targets.length - done;
  return { ok: true, filesFound: found.length, indexed: done, pending: Math.max(0, skipped), summarizedSummaries: Object.keys(tl.summaries).length, sessions: Object.keys(tl.sessions).length };
}

/** cards (notification questions) + human replies attached to their session */
export function cardsFor(sessionId) {
  const tl = readTL();
  const out = [];
  for (const sid of [sessionId]) {
    for (const q of Object.values(tl.cards || {})) if (q.sessionId === sid) out.push(q);
  }
  // live from inbox (source of truth)
  const st = readJson(TL_PATH, {});
  void st;
  return out;
}

/** refresh the card list of a session from inbox.json (questions are the source of truth) */
export function syncCards(cfg) {
  const tl = readTL();
  tl.cards ||= {};
  const store = readJson(process.env.PI_NOTIFY_INBOX || path.join(RUN_ROOT, "inbox.json"), { questions: [] });
  for (const q of store.questions || []) {
    if (!q.sessionId) continue;
    const replies = repliesFor(q.id);
    tl.cards[q.id] = {
      id: q.id,
      sessionId: q.sessionId,
      project: q.project,
      kind: q.kind,
      question: (q.question || "").slice(0, 300),
      created: q.created,
      expires: q.expires,
      closedAt: q.closedAt || null,
      replyCount: replies.length,
      firstReply: replies[0]?.answer ? String(replies[0].answer).slice(0, 200) : null,
      appends: replies.slice(1).map((r) => ({ seq: r.seq, at: r.at, answer: String(r.answer).slice(0, 200) })),
    };
    tl.turns[q.sessionId] ||= [];
  }
  writeTL(tl);
  return Object.keys(tl.cards).length;
}

/** called by the timeline extension on agent_settled: record the turn that just happened */
export function recordLiveTurn({ sessionId, project, cwd, asked, lastText, toolCalls = 0, tools = {}, files = [], durationSec = null, at = null }) {
  const tl = readTL();
  const id = sessionId || "unknown";
  tl.sessions[id] ||= { id, project: project || null, cwd: cwd || null, startedAt: at || new Date().toISOString(), turns: 0, lanes: 1, forkPoints: [], toolCalls: 0, tokens: { input: 0, output: 0 }, live: true };
  tl.sessions[id].project = project || tl.sessions[id].project;
  tl.sessions[id].cwd = cwd || tl.sessions[id].cwd;
  tl.sessions[id].live = true;
  tl.sessions[id].lastAt = at || new Date().toISOString();
  tl.turns[id] ||= [];
  const turn = {
    i: tl.turns[id].length,
    at: at || new Date().toISOString(),
    lane: 0,
    forkAt: null,
    asked: String(asked || "").slice(0, 1200),
    toolCalls,
    tools,
    files: files.slice(0, 40),
    durationSec,
    lastText: String(lastText || "").slice(0, 900),
    hash: h(`${asked}|${lastText}|${toolCalls}|${id}|${tl.turns[id].length}`),
    summary: null,
    models: [],
    tokens: { input: 0, output: 0 },
    live: true,
  };
  tl.turns[id].push(turn);
  tl.sessions[id].turns = tl.turns[id].length;
  tl.sessions[id].toolCalls += toolCalls;
  writeTL(tl);
  return turn;
}

/** mark that the human branched this session (Pi tree fork / undo): a new lane starts */
export function markFork(sessionId, { at = null, note = null } = {}) {
  const tl = readTL();
  const id = sessionId || "unknown";
  tl.sessions[id] ||= { id, project: null, cwd: null, startedAt: at || new Date().toISOString(), turns: 0, lanes: 1, forkPoints: [], toolCalls: 0, tokens: { input: 0, output: 0 } };
  const s = tl.sessions[id];
  s.lanes = (s.lanes || 1) + 1;
  s.forkPoints ||= [];
  s.forkPoints.push({ atTurn: (tl.turns[id] || []).length - 1, at: at || new Date().toISOString(), note, live: true });
  writeTL(tl);
  return { lanes: s.lanes, atTurn: (tl.turns[id] || []).length - 1 };
}

/** live heartbeats from state.json: which sessions are being watched right now */
export function liveSessions() {
  const st = loadState();
  const now = Date.now();
  return Object.entries(st.sessions || {})
    .map(([id, v]) => ({ id, ...v, alive: now - (v.ts || 0) < 120_000 }))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

/** projects -> sessions overview for the web map */
export function overview() {
  const tl = readTL();
  const live = new Map(liveSessions().map((s) => [s.id, s]));
  const byProject = new Map();
  for (const s of Object.values(tl.sessions)) {
    const p = s.project || "unknown";
    if (!byProject.has(p)) byProject.set(p, []);
    byProject.get(p).push({
      ...s,
      alive: live.get(s.id)?.alive || false,
      heartbeat: live.get(s.id)?.ts || null,
      cards: Object.values(tl.cards || {}).filter((c) => c.sessionId === s.id).length,
      appends: Object.values(tl.cards || {}).reduce((a, c) => a + (c.sessionId === s.id ? c.appends.length : 0), 0),
    });
  }
  const projects = [...byProject.entries()]
    .map(([project, sessions]) => ({
      project,
      sessions: sessions.sort((a, b) => Date.parse(b.lastAt || 0) - Date.parse(a.lastAt || 0)),
      turns: sessions.reduce((a, s) => a + (s.turns || 0), 0),
      lastAt: sessions.map((s) => s.lastAt).sort().reverse()[0] || null,
    }))
    .sort((a, b) => Date.parse(b.lastAt || 0) - Date.parse(a.lastAt || 0));
  return { projects, totals: { projects: projects.length, sessions: Object.keys(tl.sessions).length, turns: Object.values(tl.turns).reduce((a, t) => a + t.length, 0), summaries: Object.keys(tl.summaries).length, cards: Object.keys(tl.cards || {}).length } };
}

export function sessionTimeline(sessionId, cfg) {
  const tl = readTL();
  const session = tl.sessions[sessionId] || null;
  const turns = (tl.turns[sessionId] || []).map((t) => ({ ...t, summary: t.summary || tl.summaries[t.hash] || null }));
  const cards = Object.values(tl.cards || {}).filter((c) => c.sessionId === sessionId);
  return { session, turns, cards, live: liveSessions().find((s) => s.id === sessionId) || null };
}

/** attach a card to the turn that was running when it was sent (for the map markers) */
export function cardTurnIndex(sessionId, cardCreatedMs) {
  const turns = readTL().turns[sessionId] || [];
  let best = -1;
  for (const t of turns) {
    const at = Date.parse(t.at || 0);
    if (at && at <= cardCreatedMs) best = t.i;
  }
  return best;
}
