import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The page behind a 🔐 card: where the human types the SSH password / sudo passphrase / 2FA code.
 *
 * It is the ONLY entry point for a credential. The page encrypts what is typed, in the browser,
 * before anything is sent (see assets/secret-client.js): the server and every mailbox in between
 * only ever see ciphertext, and the private key never leaves the machine that is waiting.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SECRET_CLIENT_FILE = path.join(HERE, "assets", "secret-client.js");

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** JSON embedded in an attribute: escaped twice (HTML + JS string). */
const embed = (o) => esc(JSON.stringify(o)).replace(/&#x2F;/g, "/");

export function secretClientSource() {
  return fs.readFileSync(SECRET_CLIENT_FILE, "utf8");
}

export function secretInputPage({ req, cfg, L, status = "open", delivered = null }) {
  const base = String(cfg.web.baseUrl || "").replace(/\/+$/, "");
  const accent = "#b45309";
  const minutes = Math.max(0, Math.round((req.expires - Date.now()) / 60_000));
  const done =
    status === "delivered" || status === "consumed"
      ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:16px 18px;margin:14px 0">
          <div style="font-size:17px;font-weight:700;color:#065f46">🔓 ${esc(L.secretDoneTitle || "Input received - Pi is resuming")}</div>
          <div style="font-size:13.5px;color:#047857;margin-top:6px">${esc((L.secretDoneSub || "Encrypted with ${bytes} bytes; the key and the ciphertext are destroyed.").replace("${bytes}", String(delivered?.bytes ?? "?")))}</div>
        </div>`
      : status === "expired"
        ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:12px;padding:16px 18px;margin:14px 0;font-size:14px;color:#991b1b">${esc(L.secretExpired || "This input window closed. Ask Pi to try again.")}</div>`
        : `<form id="f" autocomplete="off">
            <label style="display:block;font-size:13px;letter-spacing:1.2px;text-transform:uppercase;color:#8a94a6;margin:0 0 8px">${esc(L.secretPrompt)}</label>
            <input id="v" name="secret" type="password" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" spellcheck="false"
              style="width:100%;box-sizing:border-box;font-size:17px;padding:14px;border:1px solid #cbd5e1;border-radius:10px;background:#ffffff;color:#111827" />
            <div id="hint" style="font-size:12.5px;color:#6b7280;margin-top:8px">${esc(L.secretClientHint || "Type it here: it is encrypted in this page before it is sent.")}</div>
            <button id="go" type="submit" style="display:block;width:100%;box-sizing:border-box;text-align:center;background:${accent};color:#ffffff;border:0;border-radius:11px;padding:15px 16px;margin:16px 0 8px;font-size:16px;font-weight:700;cursor:pointer">${esc(L.secretSend || "Encrypt and send")}</button>
            <div id="msg" style="font-size:13.5px;color:#991b1b;min-height:18px"></div>
          </form>
          <script type="module">
            import { seal } from "${base || ""}/secret-client.js";
            const meta = JSON.parse(document.getElementById("meta").textContent);
            const form = document.getElementById("f");
            const msg = document.getElementById("msg");
            const go = document.getElementById("go");
            form.addEventListener("submit", async (ev) => {
              ev.preventDefault();
              const value = document.getElementById("v").value;
              if (!value) { msg.textContent = ${JSON.stringify("empty")}; return; }
              go.disabled = true; go.textContent = ${JSON.stringify("…")};
              try {
                const env = await seal(value, { id: meta.id, pubB64: meta.pub });
                document.getElementById("v").value = "";
                const res = await fetch(meta.post, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
                const out = await res.json();
                if (out.ok) {
                  form.outerHTML = '<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:16px 18px"><div style="font-size:17px;font-weight:700;color:#065f46">🔓 ' +
                    ${JSON.stringify(L.secretDoneTitle || "Input received - Pi is resuming")}</div><div style="font-size:13.5px;color:#047857;margin-top:6px">' +
                    ${JSON.stringify(L.secretDoneSub || "")}</div></div>';
                } else { msg.textContent = out.error || ${JSON.stringify("rejected")}; go.disabled = false; go.textContent = ${JSON.stringify(L.secretSend || "Encrypt and send")}; }
              } catch (e) { msg.textContent = String(e && e.message || e); go.disabled = false; }
            });
          </script>`;

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${esc(L.subjSecret)}</title></head>
<body style="margin:0;background:#f4f6fa;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;padding:22px 16px 40px">
  <div style="background:${accent};color:#fff;border-radius:14px 14px 0 0;padding:20px 22px">
    <div style="font-size:19px;font-weight:700">🔐 ${esc(L.subjSecret)}</div>
    <div style="font-size:12.5px;opacity:.9;margin-top:5px">${esc(req.project)} · ${esc(L.secretExpires)}: ${minutes} min</div>
  </div>
  <div style="background:#fff;border:1px solid #e3e8ef;border-top:0;border-radius:0 0 14px 14px;padding:20px 22px">
    <div style="font-size:20px;font-weight:700;line-height:1.4;margin:0 0 10px">${esc(req.prompt)}</div>
    ${req.target ? `<div style="font-size:13.5px;color:#475569;margin:0 0 14px">${esc(L.secretTarget)}: <code style="background:#f1f5f9;padding:2px 6px;border-radius:5px">${esc(req.target)}</code></div>` : ""}
    ${req.note ? `<div style="font-size:13.5px;color:#475569;line-height:1.6;margin:0 0 14px">${esc(req.note)}</div>` : ""}
    <div id="meta" type="application/json" style="display:none">${embed({ id: req.id, pub: req.pub, post: `${base}/s/${encodeURIComponent(req.id)}?t=${encodeURIComponent(req.token)}` })}</div>
    ${done}
    <div style="background:#fff7ed;border:1px solid #fed7aa;border-left:3px solid #d97706;border-radius:8px;padding:12px 14px;font-size:13px;line-height:1.65;color:#7c2d12;margin-top:16px">${esc(L.secretWarn)}</div>
    <div style="font-size:12px;color:#8a94a6;margin-top:14px">${esc(L.secretCryptoNote || "ECDH P-256 + AES-256-GCM: only the machine running Pi can open this, and an input is usable once.")}</div>
  </div>
</div></body></html>`;
}
