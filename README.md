# pi-notify — replyable Pi notifications (email/SMS) with per-level routing

**Install in two commands (Pi / pi-web):**

```bash
pi install npm:pi-notify-smart                      # or: pi install git:github.com/DobricLilujun/pi-notify-smart
# then, in any Pi session:
/notify my.email@gmail.com      # notify for THIS session
/notify test                    # send a test notification right now
/notify heavy                   # notify on every completed turn
/notify status                  # who is notified, which sender, which mailbox is watched
```

> `pi-notify-auto` is loaded when the Pi / pi-web **server process starts**: **restart** `pi-web` after
> `pi install` (a `/reload` inside a session does not reload extension code).
> The pipeline (LLM judgement + email + IMAP reply listening + settings page) runs as a small service:
> see `docs/pi-notify.service.example`, or `node cli.mjs serve`.

**What it does:** at the end of a task, Pi judges with its own model whether a human must step in; if so it sends a
**replyable email card** containing the model's last raw output. You reply by email (or from
`http://<LAN-IP>:8790`), and the answer is **injected back into the Pi session that asked the question**.
Without `/notify`, **nobody is notified**: everything is opt-in, per session / project / global.

```
task finished -> Pi's own model (same endpoint/key/model as settings.json)
                    +-- needs_human = true  -> "DECISION REQUIRED" card (+ SMS when enabled)
                    +-- needs_human = false -> plain completion notice

human answer  -> IMAP poll (or the reply page) -> inbox.json -> injected into the right Pi session
```

---

## Pieces

| File | Role |
| --- | --- |
| `server.mjs` | MCP (stdio) server: `pi_notify`, `pi_ask`, `pi_pending`, `pi_get_reply`, `pi_check_email`, `pi_judge_only`, `pi_channel_test` |
| `lib/llm.mjs` | reads `~/.pi/agent/settings.json` + `models.json` and calls **Pi's current model** (fallback: `pi --print`) |
| `lib/judge.mjs` | judgement prompt + JSON output schema |
| `lib/card.mjs` | text card (SMS) + HTML card (inline styles, Gmail-safe) + optional PNG render |
| `lib/notify.mjs` | SMTP send (nodemailer), Free Mobile SMS, rate limit, 15 min dedupe |
| `lib/routes.mjs` | three-level routing, senders/accounts, intensity, MCP env sync |
| `lib/secrets.mjs` | `file:` / `env:` secret references (never clear text in config) |
| `lib/core.mjs` | the full pipeline |
| `lib/inbox.mjs` | questions, replies, tokens, TTL, frozen routing |
| `lib/webserver.mjs` | reply pages + `/settings` page |
| `lib/imap.mjs` | email reply reading + acceptance rules |
| `cli.mjs` | everything without Pi: `judge`, `notify`, `prefs`, `serve`, `check-email`, `pause` |
| `extensions/pi-notify-auto.mjs` | extension: runs the pipeline on `agent_settled`, injects replies, provides `/notify` |

## Configuration (`config.json`, chmod 600)

Copy `config.example.json` to `config.json` and adapt. Never put passwords in it (see *Secrets*).

```jsonc
{
  "language": "en",                       // "en" | "zh" (language of the cards)
  "email": {
    "enabled": true,
    "host": "smtp.gmail.com", "port": 587, "secure": false,   // STARTTLS
    "user": "agent@gmail.com", "passRef": "file:/home/you/pi-notify/secrets/global.smtp.txt",
    "imap": { "enabled": true, "host": "imap.gmail.com", "port": 993, "secure": true,
              "mailbox": "INBOX", "user": "agent@gmail.com", "passRef": "file:.../global.imap.txt" },
    "policy": "all",                      // all | decision_only | none
    "inlineCard": false, "attachCardImage": false, "showRawOutput": true, "showWebButtons": true,
    "autoReplyText": "Confirm: continue with the plan from your last turn.",
    "continueReplyText": "Additional requirement: ",
    "global":   { "enabled": false, "to": [] },
    "projects": {}, "sessions": {}, "accounts": {}
  },
  "sms":  { "enabled": false, "policy": "always", "mode": "ping" },   // Free Mobile API, kept but off
  "card": { "renderImage": false, "width": 780, "theme": "light" },
  "web":  { "port": 8790, "baseUrl": "http://<LAN-IP>:8790", "adminToken": "", "ttlMinutes": 240 },
  "notify": { "oneEmailPerSession": true, "perSessionCooldownSec": 90, "reuseOpenQuestion": true },
  "rateLimit": { "maxPerWindow": 8, "windowMinutes": 20 }
}
```

Use an **application password** from your mail provider (not the account password).
Tested providers: Gmail `smtp.gmail.com:587`, Free `smtp.freenbox.net:465`, Orange `smtp.orange.fr:465`, Zoho/Yandex `:465`.

## Routing levels: session / project / global

Priority, most specific first: **`session` > `project` > `global`**.
**No rule at any level = nobody is notified** (explicit opt-in). A level with `enabled: false` is an explicit
**mute** and does not fall through to a broader level.

Each level carries: `enabled`, `to[]`, `from` (sender), `account` (rights over the sending mailbox), `smtp{}`, `imap{}`, `auto` (intensity).

```jsonc
// config.json -> email
"global":   { "enabled": false, "to": ["a@example.com"] },
"projects": { "my-project": { "enabled": true, "to": ["boss@example.com", "cto@example.com"],
                              "from": "Agent <agent@example.org>", "account": "org-mail", "auto": "light" } },
"sessions": { "<pi session uuid>": { "enabled": true, "to": ["me@example.com"], "project": "my-project", "cwd": "/path" } },
"accounts": { "org-mail": { "smtp": { "host": "smtp.example.org", "port": 465, "user": "agent@example.org",
                                      "passRef": "file:/home/you/pi-notify/secrets/org-mail.smtp.txt" },
                            "imap": { "host": "imap.example.org", "port": 993, "user": "agent@example.org",
                                      "mailbox": "INBOX", "passRef": "file:/home/you/pi-notify/secrets/org-mail.imap.txt" } } }
```

A notification goes to **every** address of the winning level (one email, several recipients); a reply is accepted
from any of them.

### `/notify` (extension, in any Pi / pi-web session)

| command | effect |
| --- | --- |
| `/notify`, `/notify status` | state of THIS session: who is notified, sender, watched reply mailbox, level chain, intensity |
| `/notify a@x.com[,b@x.com]` | notify these addresses for THIS session (+ listen to their replies) |
| `/notify add` / `/notify remove <email>` | add / remove one address of the session |
| `/notify stop [<email>]` | remove one address; with no address (or when the last one goes) the session is **muted** |
| `/notify unset` | delete the session rule (falls back to project/global) |
| `/notify project <emails>` · `project stop` · `project unset` | the whole **project** |
| `/notify global <emails>` · `global stop` · `global unset` | **all of Pi** |
| `/notify auto light\|medium\|heavy\|off` (alias `/notify light`, `/notify heavy`, …) | notification **intensity** (see below) |
| `/notify set-sender <email> [--session\|--project\|--global] [--account name] [--with-creds]` | sender of a level + the mailbox rights (interactive prompt for SMTP/IMAP when needed) |
| `… --pass-file <file> [--imap-pass-file <file>] [--no-prompt]` | same thing **without any dialog**: the password is read from a file you prepared (never in argv, never displayed) then re-stored as a `file:` 0600 reference |
| `/notify accounts` | registered accounts (passwords never displayed) |
| `/notify test` | immediate test notification to check routing |

CLI equivalents (same single source of truth): `node cli.mjs prefs status|set|add|remove|stop|live|unset|auto|set-sender|accounts|test`.

### Notification intensity

| mode | rule |
| --- | --- |
| `light` | only **long** turns: >= 180 s (the number of tool calls is not counted) |
| `medium` | **default**: >= 90 s **and** >= 3 tool calls |
| `heavy` | **every completed turn** (0 s, 0 tool call) |
| `off` | no automatic notification (`/notify test` and forced notifications still work) |

```bash
/notify heavy                          # this session
/notify light --project                # the whole project
/notify auto off --global              # switch automatic notifications off everywhere
/notify auto --min-sec 45 --min-tools 2   # custom thresholds
```

- Stored on the level rule (`"auto": "heavy"`) and resolved **session > project > global**.
- A rule that carries only `auto` (or only the sender) does **not** mute the level below: it inherits the receivers.
- An explicitly muted level (`/notify stop`) stays muted: `auto` does not switch it back on.
- Per process (env): `PI_NOTIFY_AUTO_MODE`, `PI_NOTIFY_AUTO_MIN_SEC`, `PI_NOTIFY_AUTO_MIN_TOOLS`, `PI_NOTIFY_AUTO=0` (kill switch).
- Repetition is still guarded: an already open question does not re-send an email (unless `force`), and
  `notify.perSessionCooldownSec` is the minimum delay between two emails of the same session.
- `PASSE` in older logs meant "skipped"; current logs say `auto-notify SKIPPED (intensity=… 12s/0 tool_calls < 90s/3)`.

### Sender: security rule

The sender may differ per level, **but only to a mailbox you hold rights for**: the requested address must be exactly
the `smtp.user` of the account in use, and that account must have a password. Otherwise the rule is **refused**
(no silent fallback to the global password, i.e. no impersonation).

### Secrets

Passwords **never** live in `config.json`: only a reference, `file:` (a `secrets/<account>.<smtp|imap>.txt` file,
mode `0600`) or `env:NAME` (settable in pi-web Settings > MCP). They never travel through argv (`--creds-stdin`,
`--pass-file`) and never appear in any output, log or web page — only a mask (`••••••••`, `🔑 file`).
Some UIs (including the `/notify` command inside pi-web) do not render input dialogs: the extension never blocks
the session (`PI_NOTIFY_PROMPT_TIMEOUT_MS`, 45 s by default) and explains the two alternatives — the settings page
(password fields) or `--pass-file` / the MCP env. A display name with spaces (`My Agent <a@b.com>`) is preserved.

### Strict opt-in from the MCP environment

The MCP environment cannot turn notifications on by itself:

- `PI_NOTIFY_DEFAULT_TO` alone = a recorded **suggestion** (global stays disabled);
- `PI_NOTIFY_LEVEL=project` (with the MCP child `cwd` or `PI_NOTIFY_PROJECT`) or `PI_NOTIFY_LEVEL=global`
  is required for an explicit human choice.

Accounts (SMTP/IMAP rights) are always recorded: a credential is not an opt-in.
Other variables: `PI_NOTIFY_DEFAULT_FROM`, `PI_NOTIFY_ACCOUNT`, `PI_NOTIFY_SMTP_HOST/PORT/SECURE/USER/PASS[_REF]`,
`PI_NOTIFY_IMAP_HOST/PORT/SECURE/USER/MAILBOX/PASS[_REF]`, `PI_NOTIFY_LANGUAGE`, `PI_NOTIFY_WEB_PORT`, `PI_NOTIFY_BASE_URL`.
**Restart the project session after any env change** (the MCP child env is fixed at startup).

### Frozen routing of a question

`q.route` (level, recipients, IMAP mailbox) is written when the question is **created** and never replaced:
broadening the settings later grants no right to answer an already sent question. Acceptance rules
(`lib/imap.mjs`) require that a reply (1) arrives in the mailbox of the routing that sent the question, and
(2) comes from an address of **that level**. Covered by `test/reply.test.mjs`.

## Reply channels (human → Pi)

| Channel | How | Reachability |
| --- | --- | --- |
| One-click reply button + free-text area | link in the email → `http://<LAN-IP>:8790/q/<id>?t=<token>` | same LAN (or a tunnel) |
| **Reply to the email** (the main channel) | just reply; the subject already carries `#pn:<question_id>` | **anywhere**, no inbound port |
| Local CLI | `node cli.mjs reply <qid> "text"` | on this machine |

The extension polls replies every 10 s per session and injects them with
`pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`; `pi_get_reply` can also **block** up to 120 s.
The `consumed` flag prevents double injection. Questions carry a random token, TTL `web.ttlMinutes` (4 h), kept 7 days.

```bash
systemctl --user status pi-notify      # reply server + IMAP poll (port 8790)
node cli.mjs pending                   # open questions and their links
node cli.mjs answers                   # replies received but not injected
node cli.mjs check-email               # run the IMAP poll now
node cli.mjs pause on|off              # global switch (auto-notification + injection)
curl http://<LAN-IP>:8790/settings     # routing, senders, accounts, live sessions, test send
```

Network note: `cli.mjs tunnel` (cloudflared) needs outbound HTTPS on port 7844/QUIC; on restricted networks use the
phone on the same WiFi, an SSH reverse tunnel, or plain email replies (which work from anywhere).

## MCP tools (registered in `~/.pi/agent/mcp.json`, exposure `direct`)

```
pi_notify        end of task: judgement + card (+ reply link)
pi_ask         blocking question with a one-click reply + free text (waitSeconds <= 120)
pi_pending     open questions + replies not read yet
pi_get_reply   fetch an answer (can wait for the click)
pi_check_email run the IMAP poll
pi_judge_only  judge only, sends nothing
pi_channel_test send a test email/SMS
```

## Pi package

`pi-notify-auto` ships as a **Pi package** (`pi-package` keyword), so it is loaded from the package, not from
`~/.pi/agent/extensions`:

```bash
pi install npm:pi-notify-smart                        # published package
pi install git:github.com/DobricLilujun/pi-notify-smart     # git source
pi list                                               # installed sources
pi remove npm:pi-notify-smart
pi -e npm:pi-notify-smart                             # try it for one invocation only
```

- `package.json` declares `pi.extensions = ["./extensions/pi-notify-auto.mjs"]` and `pi.changelogPath`.
- The extension resolves `cli.mjs` **relative to the package** (otherwise `~/pi-notify`); the debug log is
  `~/.pi/agent/extensions/pi-notify-auto/debug.log` (`PI_NOTIFY_DEBUG_LOG` moves it).
- The MCP server and the systemd service are registered separately (`~/.pi/agent/mcp.json`, `docs/pi-notify.service.example`).

## Tests

```bash
cd ~/pi-notify
npm test              # 88 assertions, all in sandboxes
npm run test:levels   # levels, precedence, mute, sender rights, secrets, /notify, intensity
npm run test:reply    # reply acceptance rules + frozen routing
npm run test:paths    # settings page POST + pi-web MCP env (strict opt-in)
```

Every suite runs in a sandbox (`PI_NOTIFY_CONFIG`, `PI_NOTIFY_RUN_ROOT`, `PI_NOTIFY_INBOX`, `PI_NOTIFY_STATE`,
`PI_NOTIFY_SECRETS_DIR`, `PI_NOTIFY_PAUSE`): real state is never touched.

Publishing guard: `npm run audit:publish` (also runs on `prepack`) refuses any package containing `config.json`,
`secrets/`, `inbox*.json`, `state.json`, logs, or content matching real-secret / personal-data signatures.

Ad-hoc checks without Pi:

```bash
node cli.mjs judge  '{"project":"x","task_goal":"...","result":"..."}'
node cli.mjs notify '{"project":"x","task_goal":"...","result":"...","force":true}'
node cli.mjs channel '{"channel":"email","message":"test pi-notify"}'
```

## Decision threshold (what triggers a human alert)

A question was asked / options to choose / blocked on credentials, access, money, a physical action / an irreversible
or outward-facing action to confirm / failing tests that imply a product decision / a result that contradicts the goal.
Otherwise: a plain completion notice.

## License

MIT — see `LICENSE`.
