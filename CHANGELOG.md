# Changelog pi-notify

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
