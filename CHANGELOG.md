# Changelog pi-notify

## 1.2.0 - 2026-12-02

- **A - Direct reply unblocks the session**: when the human types directly in the Pi session (console / pi-web),
  the session's open cards are CLOSED (`superseded`): they stop blocking new notifications and refuse late email
  replies. Hooked on the `input` event (source interactive/rpc; extension-injected turns never count).
  New CLI: `cli.mjs close <qid...> | close --session SID [--project P] [--reason R]`.
- **B - Only decision/failure cards hold the exclusive slot**: a "done" card never reuses and never blocks another
  card (each gets its own question + email, still subject to the per-session cooldown). Questions now carry `kind`.
- **Reminders**: an unanswered card is re-mailed every 30 min (`notify.reminder.intervalMin`), max 5 emails in total
  (`maxTotal`); the reminder subject/body show `Reminder n/5` (提醒 n/5) and the card page shows the count.
  A failed reminder retries later without burning one of the 5 slots. Scan: extension tick (60 s) + `serve` loop (5 min,
  covers closed sessions).
- **Robustness**: the LLM judge no longer crashes the pipeline when the Pi model is unresolvable (heuristic fallback);
  the `pi --print` LLM fallback no longer loads the extension (print/nested pi skips every hook - no stray questions
  in the parent's inbox).
- Tests: `test/cards.test.mjs` (A/B/reminder behaviour). Suite: 107 assertions.

## 1.1.0 - 2026-12-02

- **English only**: every CLI/extension/web/error/test string is now English (the French strings are gone). Card language
  defaults to `"language": "en"`; `"zh"` is still available (`PI_NOTIFY_LANGUAGE`).
- **Notification intensity**: `/notify auto light|medium|heavy|off` (aliases `/notify light`, `/notify heavy`, …), set per
  session/project/global level, resolved session > project > global.
  - `light`: turns >= 180 s; `medium` (default): >= 90 s **and** >= 3 tool calls; `heavy`: every completed turn; `off`: never automatic.
  - `/notify auto --min-sec N --min-tools M` for fine tuning; `PI_NOTIFY_AUTO_MODE` / `PI_NOTIFY_AUTO_MIN_SEC` / `PI_NOTIFY_AUTO_MIN_TOOLS` in the environment.
- A rule carrying only the intensity (or only the sender) no longer mutes the level below: it inherits the receivers.
- Settings page: an intensity selector per level.
- `/notify status` shows the effective mode, the thresholds and the level where the rule was taken.
- Pre-publish audit (`scripts/audit-publish.mjs`, run by `prepack`): refuses secrets and personal data in the package.
- Tests: 88 assertions (`test/levels`, `test/reply`, `test/paths`).

## 1.0.0 - 2026-12-02

- Installable Pi package (`pi install`): the `pi-notify-auto` extension is loaded from the package.
- `/notify` per LEVEL: session, project, global; precedence session > project > global; `stop` = muted, `unset` = fall back to the broader level.
- Without `/notify`, nobody is notified (strict opt-in, no model spend).
- `/notify set-sender`: per-level sender with mailbox rights (SMTP account + password), anti-spoofing refusal, UI dialog or `--pass-file`.
- No clear-text secrets: `file:` (0600) or `env:` references, passed over stdin, never in argv or logs.
- Email replies: acceptance strictly tied to the routing that created the question (frozen routing), injected back into the originating Pi session.
- Settings page `http://<LAN-IP>:8790/settings`, pi-web MCP settings compatibility (`PI_NOTIFY_*`, explicit opt-in via `PI_NOTIFY_LEVEL`).
- Test harness: 73 offline assertions (levels, sender, secrets, web page, MCP env, reply acceptance).
