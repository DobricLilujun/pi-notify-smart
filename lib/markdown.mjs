/**
 * Zero-dependency, XSS-safe Markdown -> email-safe inline-styled HTML renderer.
 * Designed for Pi model outputs in email cards (Gmail / Apple Mail / Outlook / mobile)
 * and the web reply card. All raw HTML is escaped first; only safe http(s)/mailto links
 * are turned into <a> tags.
 */

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function renderInline(raw) {
  // 1) Stash inline code spans so emphasis/link regexes never touch code contents
  const codeSpans = [];
  let s = String(raw ?? "").replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(
      `<code style="background:#eef2f7;color:#0f172a;padding:1px 5px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12.5px">${esc(code)}</code>`,
    );
    return `\u0000CODE${idx}\u0000`;
  });

  // 2) Escape all remaining HTML
  s = esc(s);

  // 3) Markdown links [text](url) — allow only http(s) and mailto
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
    if (!/^(https?:\/\/|mailto:)/i.test(url)) return m;
    return `<a href="${url}" style="color:#2563eb;text-decoration:underline">${label}</a>`;
  });

  // 4) Bold, italic, strikethrough
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");

  // 5) Restore inline code spans
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)] || "");
  return s;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSep(line) {
  const t = line.trim();
  if (!t.includes("|") || !t.includes("-")) return false;
  const cells = splitTableRow(t);
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseAlignments(line) {
  return splitTableRow(line).map((c) => {
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
}

/**
 * Render Markdown text to clean, email-client-compatible HTML with inline styles.
 */
export function renderMarkdown(input) {
  const src = String(input ?? "").replace(/\r\n?/g, "\n");
  if (!src.trim()) return "";

  const lines = src.split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block ```
    const fence = /^```([a-zA-Z0-9_-]*)\s*$/.exec(line.trim());
    if (fence) {
      i++;
      const codeLines = [];
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing ```
      blocks.push(
        `<pre style="margin:10px 0;padding:11px 13px;background:#0f172a;color:#e2e8f0;border-radius:8px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word"><code>${esc(codeLines.join("\n"))}</code></pre>`,
      );
      continue;
    }

    // Horizontal rule
    if (/^(\s*[-*_]\s*){3,}$/.test(line)) {
      blocks.push(`<hr style="border:0;border-top:1px solid #e2e8f0;margin:12px 0"/>`);
      i++;
      continue;
    }

    // Heading (# .. ####)
    const h = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (h) {
      const level = h[1].length;
      const size = level === 1 ? 17 : level === 2 ? 15.5 : 14.5;
      blocks.push(
        `<div style="font-size:${size}px;font-weight:700;color:#0f172a;margin:12px 0 6px;line-height:1.35">${renderInline(h[2])}</div>`,
      );
      i++;
      continue;
    }

    // GFM Table: header row + separator row
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = parseAlignments(lines[i + 1]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thHtml = headers
        .map(
          (cell, idx) =>
            `<th style="text-align:${aligns[idx] || "left"};padding:8px 10px;background:#f1f5f9;color:#334155;font-size:12px;font-weight:700;border:1px solid #dde4ee">${renderInline(cell)}</th>`,
        )
        .join("");
      const bodyHtml = rows
        .map((row, rIdx) => {
          const bg = rIdx % 2 === 1 ? "#f8fafc" : "#ffffff";
          const tds = headers
            .map(
              (_, idx) =>
                `<td style="text-align:${aligns[idx] || "left"};padding:7px 10px;background:${bg};color:#1f2937;font-size:13px;line-height:1.5;border:1px solid #e2e8f0;vertical-align:top">${renderInline(row[idx] ?? "")}</td>`,
            )
            .join("");
          return `<tr>${tds}</tr>`;
        })
        .join("");
      blocks.push(
        `<div style="margin:10px 0;overflow-x:auto"><table role="table" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border:1px solid #dde4ee;border-radius:8px;overflow:hidden"><thead><tr>${thHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote (> ...)
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        `<blockquote style="margin:8px 0;padding:8px 12px;border-left:3px solid #94a3b8;background:#f1f5f9;color:#334155;border-radius:0 6px 6px 0;font-size:13.5px;line-height:1.6">${qLines.map(renderInline).join("<br>")}</blockquote>`,
      );
      continue;
    }

    // Unordered list (- , * , • )
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ""));
        i++;
      }
      blocks.push(
        `<ul style="margin:6px 0 8px;padding:0 0 0 20px;line-height:1.65">${items.map((it) => `<li style="margin:3px 0">${renderInline(it)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // Ordered list (1. , 2. )
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        `<ol style="margin:6px 0 8px;padding:0 0 0 22px;line-height:1.65">${items.map((it) => `<li style="margin:3px 0">${renderInline(it)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // Regular paragraph (coalesce consecutive non-special lines)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^(\s*[-*_]\s*){3,}$/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i++;
    }
    blocks.push(`<div style="margin:0 0 8px;line-height:1.7">${pLines.map(renderInline).join("<br>")}</div>`);
  }

  return blocks.join("");
}
