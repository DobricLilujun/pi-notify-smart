<div align="center">

# 🔔 pi-notify-smart

**Two-way email & web card notifications for [Pi](https://github.com/badlogic/pi-mono) — step away from your desk and keep your agent moving.**

[![npm version](https://img.shields.io/npm/v/pi-notify-smart?color=3F5C8C&label=npm)](https://www.npmjs.com/package/pi-notify-smart)
[![license](https://img.shields.io/badge/license-MIT-2E7D52)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-334155)](package.json)

</div>

---

## How it works

Your Pi agent finishes a turn, asks **the same model that ran the session** whether a human is actually needed, and sends a clean card with its **raw output**. Reply from your phone (email or the web Reply Card) and your answer wakes **the exact Pi session** that asked — reply again anytime to *append* requirements.

<p align="center">
  <img src="docs/img/how-it-works.png" alt="How pi-notify-smart works" width="100%" />
</p>

## Card styles

Every notification fits one of three visual families (**Action Needed** · **Reminder / Reassurance** · **Done**) — plus a cute animated Reply Card on the web and an animated mascot GIF in email receipts.

<table>
  <tr>
    <td width="25%" valign="top" align="center">
      <b>⚠️ Action Needed</b><br/>
      <sub>Email · decision or failure</sub><br/><br/>
      <img src="docs/img/card-decision.png" alt="Action Needed card" width="100%" />
    </td>
    <td width="25%" valign="top" align="center">
      <b>💬 Reply Card</b><br/>
      <sub>Web · one-click or custom reply</sub><br/><br/>
      <img src="docs/img/card-reply.png" alt="Cute Web Reply Card" width="100%" />
    </td>
    <td width="25%" valign="top" align="center">
      <b>✓ Got it — Working!</b><br/>
      <sub>Email · animated receipt on reply</sub><br/><br/>
      <img src="docs/img/card-ack.png" alt="Got it receipt card" width="100%" />
    </td>
    <td width="25%" valign="top" align="center">
      <b>✅ Task Done</b><br/>
      <sub>Email · finished + follow-up</sub><br/><br/>
      <img src="docs/img/card-done.png" alt="Task Done card" width="100%" />
    </td>
  </tr>
</table>

> Also built in: **⏳ Still Working** progress cards every 15 min (`docs/img/card-progress.png`), **❗ Interrupted** alerts (only when the Pi session truly stops pinging), **inline CID screenshots** readable on your phone, and a compact live **Pi Web status bar**. A slow or dead model never costs you a notification: endpoints are raced under a 12-second budget and the card falls back to Pi's own question and options. It also watches agents that are **not** Pi — Codex CLI (or any CLI appending to a session log): *"credit exhausted, it stopped"* and *"it moved again — start it now?"* cards, with any restart going through a command you configured and enabled ([setup](docs/EXTERNAL-AGENTS.md)).
> And when a command stops on `root@db-1's password:`: a **🔐 card** asks you, you type it on a page that **encrypts in your browser**, and only the waiting command can open it - once (`SSH_ASKPASS` / stdin). It never reaches e-mail, the inbox, the timeline or the model. [How it works →](docs/SECRET-INPUT.md)

---

## Quick start (2 minutes)

**1. Install the Pi package**

```bash
pi install npm:pi-notify-smart
```

**2. Start the background listener** (reply web pages, IMAP polling, reminders & timeline on port `8790`)

```bash
pi-notify-smart serve &
# or run as a systemd user service: docs/pi-notify-smart.service.example
```

**3. Configure once inside any Pi / pi-web session**

```text
/pi-notify-smart setup    # guided wizard: mailbox, app password (saved 0600), receivers & defaults
/pi-notify-smart test     # send a real card to your inbox
```

Reply to that card — your session immediately receives your reply, sends back a **✓ Got it — working on it!** card, and resumes. Need Gmail/SMTP app-password steps? See **[docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md)**.

---

## One door: `/pi-notify-smart`

Everything runs right inside Pi — no hand-editing config files, no restarts:

| Command | What it does |
|---|---|
| `/pi-notify-smart status` | Effective receivers, sender, reminders, progress & pause state |
| `/pi-notify-smart setup [global\|project\|session]` | Guided setup wizard (defaults to `global`) |
| `/pi-notify-smart add <email>` / `remove <email>` | Add or remove receivers (add `project` or `global` for broader scope) |
| `/pi-notify-smart stop` / `unset` | Mute this level / remove override to inherit |
| `/pi-notify-smart auto light\|medium\|heavy\|off` | Auto-notify threshold (`medium` = ≥90 s & ≥3 tool calls) |
| `/pi-notify-smart reminder <n> [every <min>]` | Reminder count & interval (`0` / `off` disables) |
| `/pi-notify-smart progress first 15 every 15 max 4` | Tune **⏳ Still Working** updates (`ack`, `halted`, `images` work the same way) |
| `/pi-notify-smart ttl <minutes>` | How long cards keep listening for replies |
| `/pi-notify-smart pause` / `resume` | Pause or resume all outbound notifications |
| `/pi-notify-smart web` / `pending` / `close` | Links to Settings & Timeline, list or close open cards |
| `/pi-notify-smart recover [adopt]` | Restore open cards/replies after a crash (`adopt` claims dead project cards) |

---

## Smart defaults

- **Rich Markdown cards:** Model outputs in email & web cards render **Markdown natively** — GFM tables, code blocks, lists, headings, and safe clickable links (XSS-escaped).
- **Reminders & 2-day listening:** Unanswered cards remind every **3 hours** (5 emails total). After reminders end, the card **keeps listening for 2 days** until you reply directly in Pi / Pi Web or it expires.
- **Wake-on-Reply (zero idle RAM):** Keeps `0` idle Pi sessions in memory (`pi-web` keeps its 10-min idle shutdown). When you reply to a sleeping session, `pi-notify-smart` wakes **only that session** on demand (~18 s) and delivers your reply immediately.
- **Crash-safe persistence & recovery:** `inbox.json` uses atomic writes + `.bak` auto-recovery; reopening a session restores its status bar and pending replies, or run `/pi-notify-smart recover adopt` to claim cards from a crashed session.
- **Reassurance while Pi works:** Instant animated **✓ Got it — working on it!** email receipt on reply, **⏳ Still Working** card every **15 min**, and **❗ Interrupted** only when the Pi session itself stops pinging (long commands never false-alarm).
- **Answer with one tap:** the one-click reply is pre-filled by Pi's own model — a short concrete plan, or your options numbered (`1. Rename Ch4 | 2. Rename Ch5 …`) so replying `2` is enough. No "continue as planned" guesswork.
- **Reply with appendices:** attach a file to your reply (email attachment or the file box on the web card) and Pi copies it into the store and reads it before acting — patches, logs, screenshots, reference PDFs.
- **Threaded, repeat-safe & isolated:** Reply #1 answers; replies #2+ append requirements; duplicates are ignored. Routing is `session > project > global`, and credentials stay in `0600` files (`file:`) or `env:VAR`.

---

## Web dashboard & session timeline

The same server on port `8790` serves `/settings` (visual routing & card toggles) and `/timeline` (a visual map of every Pi session, turn, branch, and card):

<table>
  <tr>
    <td width="50%" valign="top" align="center">
      <b>🗺️ Session Timeline (<code>/timeline</code>)</b><br/><br/>
      <img src="docs/img/timeline-map.png" alt="Session timeline map" width="100%" />
    </td>
    <td width="50%" valign="top" align="center">
      <b>⚙️ Settings & Routing (<code>/settings</code>)</b><br/><br/>
      <img src="docs/img/settings-levels.png" alt="Settings and routing levels" width="100%" />
    </td>
  </tr>
</table>

---

## MCP & Documentation

Optional MCP registration in `~/.pi/agent/mcp.json` (exposes `psmart_notify`, `psmart_ask`, `psmart_pending`, `psmart_get_reply`, `psmart_check_email`, `psmart_judge_only`, `psmart_channel_test`):

```json
{ "mcpServers": { "pi-notify-smart": { "command": "pi-notify-smart", "args": ["mcp"], "exposure": "direct" } } }
```

- **[Setup Guide](docs/SETUP-GUIDE.md)** — Gmail/IMAP app passwords, LAN URL, systemd service, secret storage
- **[Testing](docs/TESTING.md)** — offline test suite (`npm test`, 500+ assertions) & Docker end-to-end lab
- **[Publishing](docs/PUBLISHING.md)** — GitHub Actions OIDC trusted publishing & release checklist
- **[Changelog](CHANGELOG.md)** — release history

## License

MIT
