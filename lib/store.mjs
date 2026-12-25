// One place resolves every path this package uses, in one precedence order:
//
//   1. PI_NOTIFY_* environment variables  (the intentional choice: systemd unit, mcp.json, a shell export)
//   2. a STORE POINTER written by a process that had them set  (so a terminal that forgot them
//      still lands on the same store instead of quietly creating one inside the npm package folder)
//   3. this package's own folder  (the last resort, used by a fresh checkout)
//
// The pointer contains PATHS ONLY — never a password, never a token. It is written 0600.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(HERE, "..");

const ENV_KEYS = {
  config: "PI_NOTIFY_CONFIG",
  runRoot: "PI_NOTIFY_RUN_ROOT",
  cardsDir: "PI_NOTIFY_CARDS_DIR",
  attachDir: "PI_NOTIFY_ATTACH_DIR",
  state: "PI_NOTIFY_STATE",
  secretsDir: "PI_NOTIFY_SECRETS_DIR",
  inbox: "PI_NOTIFY_INBOX",
  pause: "PI_NOTIFY_PAUSE",
  tunnel: "PI_NOTIFY_TUNNEL",
  timeline: "PI_NOTIFY_TL",
  timelineIndex: "PI_NOTIFY_TL_INDEX",
};

export const POINTER_PATH =
  process.env.PI_NOTIFY_STORE_POINTER ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "pi-notify-smart", "store.json");

function isUnder(p, root) {
  const r = path.resolve(root);
  const a = path.resolve(p);
  return a === r || a.startsWith(r + path.sep);
}

function readJsonObject(p) {
  try {
    const v = JSON.parse(fs.readFileSync(p, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** The pointer, or null. A broken or unusable pointer is ignored, never fatal. */
export function readPointer() {
  if (process.env.PI_NOTIFY_NO_STORE_POINTER === "1") return null;
  const raw = readJsonObject(POINTER_PATH);
  if (!raw) return null;
  const out = {};
  for (const [k, env] of Object.entries(ENV_KEYS)) {
    const v = raw[k];
    if (typeof v !== "string" || !v.trim() || !path.isAbsolute(v)) continue;
    const abs = path.resolve(v);
    // A pointer written long ago may point at a sandbox that no longer exists (a test run, a /tmp
    // instance). Such an entry is stale: ignore it and derive that path from the store root instead
    // of letting a dead folder win.
    const dir = k.endsWith(".json") || k === "config" || k === "state" || k === "inbox" || k === "timeline" || k === "timelineIndex" || k === "pause" || k === "tunnel" ? path.dirname(abs) : abs;
    if (k !== "runRoot" && !fs.existsSync(dir)) continue;
    if (k === "runRoot" && !fs.existsSync(abs)) continue;
    out[k] = abs;
  }
  return Object.keys(out).length ? out : null;
}

const PTR = readPointer();
const envSet = (k) => {
  const v = process.env[ENV_KEYS[k]];
  return typeof v === "string" && v.trim() ? path.resolve(v) : null;
};

/** "env" (explicitly configured) | "pointer" (found through the pointer) | "package" (fresh checkout) */
export const STORE_SOURCE = Object.keys(ENV_KEYS).some((k) => envSet(k)) ? "env" : PTR ? "pointer" : "package";

const pick = (k, fallback) => envSet(k) || (PTR && PTR[k]) || fallback;

export const RUN_ROOT = pick("runRoot", PACKAGE_ROOT);
export const CONFIG_PATH = pick("config", path.join(RUN_ROOT, "config.json"));
export const CARDS_DIR = pick("cardsDir", path.join(RUN_ROOT, "cards"));
export const ATTACH_DIR = pick("attachDir", path.join(RUN_ROOT, "attachments"));
export const STATE_PATH = pick("state", path.join(RUN_ROOT, "state.json"));
export const SECRETS_DIR = pick("secretsDir", path.join(RUN_ROOT, "secrets"));
export const INBOX_PATH = pick("inbox", path.join(RUN_ROOT, "inbox.json"));
export const TUNNEL_PATH = pick("tunnel", path.join(RUN_ROOT, "tunnel.json"));
export const PAUSE_PATH = pick("pause", path.join(RUN_ROOT, "paused"));
export const TL_PATH = pick("timeline", path.join(RUN_ROOT, "timeline.json"));
export const TL_INDEX_PATH = pick("timelineIndex", path.join(RUN_ROOT, "timeline-index.json"));

/** What a pointer would look like for the paths resolved right now. Paths only, no secrets. */
export function pointerSnapshot() {
  return {
    writtenAt: new Date().toISOString(),
    config: CONFIG_PATH,
    runRoot: RUN_ROOT,
    cardsDir: CARDS_DIR,
    attachDir: ATTACH_DIR,
    state: STATE_PATH,
    secretsDir: SECRETS_DIR,
    inbox: INBOX_PATH,
    pause: PAUSE_PATH,
    tunnel: TUNNEL_PATH,
    timeline: TL_PATH,
    timelineIndex: TL_INDEX_PATH,
  };
}

/**
 * Record where the store lives, so a process launched WITHOUT the PI_NOTIFY_* variables
 * still finds it. Only call this when the location was chosen on purpose (env / explicit command):
 * writing it from a "package" resolution would pin a wrong store for everyone.
 */
export function writeStorePointer({ force = false } = {}) {
  if (!force && STORE_SOURCE === "package") return { ok: false, reason: "the store location was not chosen on purpose (no PI_NOTIFY_* in this environment); refusing to pin the package folder" };
  // An ephemeral store (a test sandbox, a throwaway instance) must never become THE pointer of this
  // machine. A sandbox that wants its own pointer declares it with PI_NOTIFY_STORE_POINTER.
  const inTemp = [RUN_ROOT, CONFIG_PATH].some((p) => isUnder(p, os.tmpdir()));
  if (!force && inTemp && !process.env.PI_NOTIFY_STORE_POINTER) {
    return { ok: false, reason: "this store is inside a temp folder (a sandbox or a second instance): it must not become the machine-wide pointer; set PI_NOTIFY_STORE_POINTER to isolate it" };
  }
  try {
    const snap = pointerSnapshot();
    fs.mkdirSync(path.dirname(POINTER_PATH), { recursive: true, mode: 0o700 });
    const tmp = `${POINTER_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snap, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, POINTER_PATH);
    return { ok: true, pointer: POINTER_PATH, wrote: snap };
  } catch (e) {
    return { ok: false, reason: `could not write the store pointer: ${e.message}` };
  }
}

/** Where the data actually is, for `store where` and for bug reports. */
export function describeStore() {
  return {
    source: STORE_SOURCE, // env | pointer | package
    pointer: POINTER_PATH,
    pointerExists: fs.existsSync(POINTER_PATH),
    config: CONFIG_PATH,
    configExists: fs.existsSync(CONFIG_PATH),
    runRoot: RUN_ROOT,
    secretsDir: SECRETS_DIR,
    inbox: INBOX_PATH,
    state: STATE_PATH,
    timeline: TL_PATH,
    timelineIndex: TL_INDEX_PATH,
    cards: CARDS_DIR,
    attachments: ATTACH_DIR,
    pause: PAUSE_PATH,
    packageRoot: PACKAGE_ROOT,
  };
}
