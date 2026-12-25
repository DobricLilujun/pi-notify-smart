/**
 * Reply attachments ("附录").
 *
 * A human may attach a file to their reply — by email (SMTP attachment) or on the web reply
 * card (file input). Those files are copied into the store under the card id so the Pi agent can
 * read them with its own tools, and their ABSOLUTE PATHS are injected with the reply text.
 * Nothing is uploaded anywhere: the store stays on the machine, files are capped and never
 * executed.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ATTACH_DIR } from "./store.mjs";

const safeName = (name) => {
  const base = String(name || "attachment").split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, "").trim();
  // a clean, shell-friendly file name (no spaces, no quotes, no traversal); the original is kept as `orig`
  const clean = (base || "attachment")
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return clean || "attachment";
};

function caps(cfg) {
  const a = cfg?.notify?.attach || {};
  return {
    enabled: a.enabled !== false,
    maxFiles: Math.max(0, Number(a.maxFiles ?? 5)),
    maxMbPerFile: Math.max(0.01, Number(a.maxMbPerFile ?? 2)),
    maxTotalMb: Math.max(0.01, Number(a.maxTotalMb ?? 6)),
  };
}

/**
 * Copy accepted attachments into <store>/attachments/<qid>/<n>-<safe-name>.
 * `files`: [{ filename, content: Buffer|string, contentType? }]
 * Returns { staged: [{name, file, bytes, type}], dropped: [{name, reason}] }.
 */
export function stageAttachments(files, { qid = null, cfg = null } = {}) {
  const list = Array.isArray(files) ? files : [];
  const staged = [];
  const dropped = [];
  if (!list.length) return { staged, dropped };
  const P = caps(cfg);
  if (!P.enabled) {
    for (const f of list) dropped.push({ name: safeName(f?.filename), reason: "attachments disabled (notify.attach.enabled=false)" });
    return { staged, dropped };
  }
  const maxFile = P.maxMbPerFile * 1024 * 1024;
  const maxTotal = P.maxTotalMb * 1024 * 1024;
  let total = 0;
  for (const f of list) {
    const name = safeName(f?.filename);
    if (staged.length >= P.maxFiles) {
      dropped.push({ name, reason: `over the ${P.maxFiles}-file limit` });
      continue;
    }
    let buf = Buffer.isBuffer(f?.content) ? f.content : Buffer.from(String(f?.content ?? ""));
    if (!buf.length) {
      dropped.push({ name, reason: "empty file" });
      continue;
    }
    if (buf.length > maxFile) {
      dropped.push({ name, reason: `too large (${(buf.length / 1e6).toFixed(1)} MB > ${P.maxMbPerFile} MB)` });
      continue;
    }
    if (total + buf.length > maxTotal) {
      dropped.push({ name, reason: `total size cap (${P.maxTotalMb} MB) reached` });
      continue;
    }
    const dir = path.join(ATTACH_DIR, qid || `tmp-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const n = staged.length + 1;
      const fname = `${n}-${name}`;
      const file = path.join(dir, fname);
      fs.writeFileSync(file, buf, { mode: 0o600 });
      total += buf.length;
      staged.push({ name: fname, file, bytes: buf.length, orig: String(f?.filename || name).split(/[\\/]/).pop().slice(0, 120), type: f?.contentType || f?.mimetype || null });
    } catch (e) {
      dropped.push({ name, reason: `could not be saved (${String(e?.message || e).slice(0, 80)})` });
    }
  }
  return { staged, dropped };
}

/** One line telling the agent the reply carries appendices and where they are. */
export function attachmentNote(staged) {
  const list = Array.isArray(staged) ? staged : [];
  if (!list.length) return null;
  const items = list.map((a) => `${a.file} (${Math.round((a.bytes || 0) / 1024)} KB)`).join(", ");
  return `APPENDICES attached by the human to this reply — open and read them with your file tools before acting: ${items}`;
}

/** Minimal multipart/form-data parser (web reply card uploads). */
export function parseMultipart(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ""));
  if (!m) return { fields: {}, files: [] };
  const boundary = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ""));
  const fields = {};
  const files = [];
  let pos = body.indexOf(boundary);
  while (pos !== -1) {
    const next = body.indexOf(boundary, pos + boundary.length);
    if (next === -1) break;
    const part = body.slice(pos + boundary.length, next);
    const sep = part.indexOf("\r\n\r\n");
    if (sep !== -1) {
      const head = part.slice(0, sep).toString("utf8");
      let data = part.slice(sep + 4);
      if (data.slice(-2).toString() === "\r\n") data = data.slice(0, -2);
      const nameM = /name="([^"]*)"/i.exec(head);
      const fileM = /filename="([^"]*)"/i.exec(head);
      const typeM = /content-type:\s*([^\r\n;]+)/i.exec(head);
      const field = nameM ? nameM[1] : null;
      if (field && fileM !== null && fileM !== undefined) {
        const filename = fileM[1];
        if (filename) files.push({ filename, content: data, contentType: typeM ? typeM[1].trim() : "application/octet-stream" });
      } else if (field) {
        fields[field] = data.toString("utf8");
      }
    }
    pos = next;
  }
  return { fields, files };
}

/** Delete attachment files (and empty card folders) older than maxAgeMs. */
export function pruneAttachments(maxAgeMs = 7 * 86400_000, now = Date.now()) {
  let removed = 0;
  try {
    if (!fs.existsSync(ATTACH_DIR)) return { removed: 0 };
    for (const qid of fs.readdirSync(ATTACH_DIR)) {
      const dir = path.join(ATTACH_DIR, qid);
      let st;
      try {
        st = fs.statSync(dir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        try {
          const fs2 = fs.statSync(p);
          if (now - fs2.mtimeMs > maxAgeMs) {
            fs.rmSync(p, { force: true });
            removed++;
          }
        } catch {}
      }
      try {
        if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
      } catch {}
    }
  } catch {}
  return { removed };
}

export { ATTACH_DIR };
