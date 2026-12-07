# pi-notify-smart — replyable notifications for Pi, with two-way email

Your Pi agent judges, at the end of a turn, whether **a human is actually needed**. If yes you get a
readable email card containing the agent's **raw output**; you answer it — by email, or on a web page —
and the answer is injected back into **the session that asked**. Answer a second time and you are
*appending a requirement to the same task*, not starting a new one.

```
Pi turn ends ──▶ Pi's own model judges "human needed?" ──▶ email card (raw output + #pn:<id>)
        ▲                                                        │
        │ human reply injected as a new turn                     ▼
        └── IMAP poll (60 s) ◀── you hit Reply and type one sentence
```

![a decision card](docs/img/card-decision.png)

## Three steps to the first card

```bash
pi install npm:pi-notify-smart        # or: pi install git:github.com/DobricLilujun/pi-notify-smart
pi-notify-smart serve &               # reply pages + settings + timeline + IMAP poll
                                      # (install it as a service: docs/pi-notify-smart.service.example)
```
That single command — or the systemd unit — is the only thing ever typed on the machine. Everything else
happens in the session below.

then, in any Pi **or pi-web** session:

```
/pi-notify-smart setup        # asks the scope (global by default), then: which mailbox sends ·
                            # its SMTP/IMAP app password · who receives · how many reminders · intensity
/pi-notify-smart test         # a real card lands in your inbox
```

Reply to that email. The next thing your agent says starts with
`[pi-notify-smart] Human reply received …`. Reply **again** and it says
`[pi-notify-smart APPEND #2 on card …] … extend, do not restart the task from scratch`.

Everything about mailboxes, app passwords and where secrets live: **[docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md)**
(3 minutes). Nothing else is required to start.

![a card answered twice, i.e. a thread](docs/img/card-thread.png)

## What is in the box

| piece | role |
|---|---|
| `cli.mjs` (bin `pi-notify-smart`) | **internal driver**: `serve` (the systemd service), `mcp` (the MCP server), and what `/pi-notify-smart` itself calls — you don't need it by hand |
| `server.mjs` | the MCP server: `psmart_notify`, `psmart_ask`, `psmart_pending`, `psmart_get_reply`, `psmart_check_email`, `psmart_judge_only`, `psmart_channel_test` |
| `extensions/pi-notify-auto.mjs` | the `/pi-notify-smart` command, the end-of-turn auto notification, reply injection |
| `extensions/pi-notify-timeline.mjs` | records each turn live, marks forks, feeds the timeline |
| web (same port `8790`) | `/q/<id>` card + thread · `/settings` levels, senders, accounts · `/timeline` the map of your sessions |

## One door: `/pi-notify-smart`

Everything — reading and writing — happens **inside a Pi session**, with no terminal, no config file and
no restart. The same command covers configuration, inspection and operations:

```
/pi-notify-smart status            who is notified here, sender, reply mailbox, intensity, reminders
/pi-notify-smart setup [global|project|session]     guided: sender, rights, receivers, reminders, intensity
/pi-notify-smart add <emails>      receivers (add-receiver global|project|session <emails> to choose the level)
/pi-notify-smart remove <email>    drop one receiver
/pi-notify-smart stop | unset      mute this level / delete its rule
/pi-notify-smart auto light|medium|heavy|off        how often Pi notifies by itself
/pi-notify-smart reminder 3 [every 20]              how hard it may nag an unanswered card (0 = never)
/pi-notify-smart set-sender <email>                 sender + SMTP/IMAP rights of a level (passwords -> 0600 files)
/pi-notify-smart accounts | forget <name|address>   the sender accounts, or delete one and its secrets
/pi-notify-smart test [email|sms|both] [message]    send one card now, to see the whole path
/pi-notify-smart pending           the open cards
/pi-notify-smart thread | close    the card(s) of this session, close them
/pi-notify-smart ttl [minutes]     how long a card stays replyable
/pi-notify-smart pause | resume    stop / restart automatic notifications
/pi-notify-smart timeline [status|index --summarize|show <sid>]      the story of your Pi sessions
/pi-notify-smart web               the links: settings page, timeline, open cards
/pi-notify-smart store [where|migrate]        WHERE the data lives, and how to move a stray store
/pi-notify-smart service [status|logs|start|stop|restart]            the notification service itself
```

**Where the data lives.** One place resolves every path: `PI_NOTIFY_*` (systemd unit, `mcp.json`, a shell
export) wins; otherwise the **store pointer** written by the service is followed; only as a last resort
the package folder is used. That is what keeps a plain terminal, a dev server and the systemd service on
*the same* inbox instead of quietly creating a second store inside the npm package folder. If a session
ever reports an empty sender/receivers list, run `/pi-notify-smart store where` — it says which store that
session is reading; `/pi-notify-smart store migrate [old-folder]` then copies that store into the right
place (never overwriting unless you pass `--force`).

Under the hood there is a `pi-notify-smart` binary, but you never need it by hand: it is what the
**systemd service** (`serve`) and the **MCP server** (`mcp`) run, and what the slash command itself calls.
The settings page (`/pi-notify-smart web` gives you its link) is the same store, for when you prefer a
form, and the MCP tools (`psmart_*`) are the same pipeline for the agent.

![levels, senders and accounts on the settings page](docs/img/settings-levels.png)

## Routing levels

`session` > `project` > `global`, most specific wins. **No rule anywhere = nobody is notified** (and no
LLM call is spent). `stop` mutes a level explicitly instead of falling through.

```
/pi-notify-smart setup                    ONCE: sender + rights + receivers + reminders + intensity → GLOBAL
/pi-notify-smart setup project            the same wizard, written on the PROJECT level instead
/pi-notify-smart me@gmail.com             this session
/pi-notify-smart add a@x.com              add a receiver, this session
/pi-notify-smart add project a@x.com      ... the whole project
/pi-notify-smart add-receiver global a@x.com  ... all of Pi
/pi-notify-smart remove a@x.com           remove one address (this session; remove-receiver <level> to choose)
/pi-notify-smart global  a@x.com          everything else
/pi-notify-smart stop | unset             mute this session · remove its rule (stop global = mute global)
```

Everything typed inside a session concerns **that session** — except `setup` (which asks for its scope and
defaults to **global**), and any command where you name the level (`global` / `project` / `session`). So
you configure the mailboxes **once**, then only add receivers, remove them, or adjust the reminders.

**Reminders of an unanswered card** are a level setting too — no config file, no restart:

```
/pi-notify-smart reminder                what applies here, and which level it comes from
/pi-notify-smart reminder 3              3 reminder emails, then silence (this session)
/pi-notify-smart reminder 5 every 20     ·  and an interval of 20 minutes (`reminder 5 20` works too)
/pi-notify-smart reminder 0 | off        never remind / reminders off for this level
/pi-notify-smart reminder global 1       the default for all of Pi   (project <n> for the project)
/pi-notify-smart reminder default        remove the override, inherit again
/pi-notify-smart ack on|off|throttle 90  the "✓ Got it" receipt card sent once per reply of yours
/pi-notify-smart progress on|off|first 8|every 20|max 4   the "⏳ Ongoing" card for long-running turns
/pi-notify-smart halted on|off|after 4   the loud-red "❗ Interrupted" alert when a turn stalls
/pi-notify-smart images on|off|max 3|mb 1.5|mbtotal 3|detect  inline screenshots inside cards
                                         (every one of the four also accepts global|project|session)
```

**Intensity** is orthogonal (per level, same precedence): `auto light` (turns ≥ 3 min) · `medium`
(≥ 90 s and ≥ 3 tool calls) · `heavy` (every completed turn) · `off` (never automatic, `/pi-notify-smart test` still works).

**Sender rule (anti-spoofing):** a level may use any sender, but only through an account whose
authenticated `smtp.user` *is* that address. There is no silent fallback to another account's password.

**Secrets:** `file:` refs to 0600 files under `secrets/`, or `env:VAR`. Passwords never enter
`config.json`, never argv (the CLI takes them on stdin), never logs, never the UI.

**Frozen routing:** a question remembers the routing that created it, so widening a project rule later
does not let a new address answer an older card.

## A card is a thread

* reply **#1** answers the question;
* replies **#2, #3, …** append requirements to the *same* task (max 20, then the card closes);
* the thread lives 2 h (`web.ttlMinutes`), refreshed by every reply;
* close it with the **Close** button, by replying `#close` / `#stop` / `#end`, or `pi-notify-smart thread close`;
* an unanswered card is reminded every 30 min, 4 reminders at most by default — and that number is
  yours per level: `/pi-notify-smart reminder 3` (or `reminder 0` to never remind, `reminder 5 every 20`
  to change the interval). Every reminder carries the close control,
  and an answered thread is never treated as unanswered.

```bash
pi-notify-smart thread list | thread show <qid> | thread close [--session <sid>] [--project <p>]
```

## A repeat is not a new requirement
The one-click button on a card sends a **neutral** canned text (`email.autoReplyText`, default
`Yes — continue as planned.`) - never a sentence that reads like instructions. If the same words arrive
again on the same card they are recorded (`duplicate: true`, shown on the page as
`↻ duplicate (ignored)`) but never fed to the agent: a mail client that resends a reply, or a button
tapped five times, cannot inject five turns. Set `notify.thread.dropRepeats: false` if you really want
every repeat delivered; `notify.thread.maxAppends` (default 20) is the hard stop for one thread. Cards
that already collected repeats before this existed: `/pi-notify-smart thread dedupe` marks them (add
`dry` to just look), so they stop waking the agent.

## Reassurance cards, a live status bar, inline images

Every outbound card belongs to exactly one of **three families** - the family decides the colour:

| family | when | look |
|---|---|---|
| **⚠️ ACTION NEEDED** | a decision, a failure, or an interrupted turn | crimson band `#B4232A` |
| **🔔 REMINDER** | reminder resends, `✓ Got it` receipts, `⏳ Ongoing` progress | slate-blue band `#3F5C8C` |
| **✅ DONE** | the task finished | green band `#2E7D52` |

While a session works, Pi Web shows a tiny one-line status (key `pi-notify-smart`): `📤 summarizing & sending…`, then a countdown while it waits for your reply (`⏳ waiting reply [██████░░░░] 18m/30m · next reminder 12m (1/5)`), then a brief `✓ reply received`. It never blocks the interface.

For the moments a decision depends on something you must SEE (a screenshot, a plot, a diff render): pass `images: ["/abs/path.png"]` to `notify` (the MCP tool has the same field). Accepted images are copied into the store, embedded **inside the email** (CID - readable on a phone) and shown on the card page. Caps: 3 images, 1.5 MB each, 3 MB total; anything dropped is named with its reason, never silently.

## Timeline: the story of your sessions

`/timeline` (same service, same port) indexes **every** Pi session: one card per user turn — what you
asked, what the agent did, tools, files, duration, tokens, branch lanes — plus the notification cards
attached to the turn that produced them. Summaries are written by Pi's own model and cached forever by
content hash; retention is permanent by default.

```bash
pi-notify-smart timeline status
pi-notify-smart timeline index [--summarize]      # backfill (kill switch: PI_NOTIFY_TL_LLM=0)
pi-notify-smart timeline show <sessionId>
```

![the timeline map](docs/img/timeline-map.png)
![a session timeline with its cards](docs/img/timeline-session.png)

## MCP tools

Register the server once in `~/.pi/agent/mcp.json` (exposure `direct`):

```json
{ "mcpServers": { "pi-notify-smart": { "command": "pi-notify-smart", "args": ["mcp"], "exposure": "direct" } } }
```

| tool | what it does |
|---|---|
| `psmart_notify` | end of task: judgement + card (+ reply link) |
| `psmart_ask` | blocking question, one-click reply + free text (`waitSeconds` ≤ 120) |
| `psmart_pending` | open questions and unread replies |
| `psmart_get_reply` | fetch an answer (can wait for it) |
| `psmart_check_email` | run the IMAP poll now |
| `psmart_judge_only` | judge, send nothing |
| `psmart_channel_test` | test email/SMS delivery |

## Pi package

`pi.extensions` declares both extensions, so `pi install` loads them from the package:

```bash
pi install npm:pi-notify-smart
pi install git:github.com/DobricLilujun/pi-notify-smart
pi list · pi remove npm:pi-notify-smart · pi -e npm:pi-notify-smart   # one invocation only
```

`/notify` still works as a **deprecated alias** for one release (`PI_NOTIFY_ALIAS=0` removes it).

## Testing

```bash
npm test                       # 10 suites, ~460 assertions, all in sandboxes (~2 min)
node docker/e2e/run.mjs        # Docker laboratory: real SMTP+IMAP, isolated Pi + pi-web, 30 checks
```

The laboratory also drives pi-web **through a browser** (10 more checks). Full recipe, the
requirement → check map, and the bugs it caught: **[docs/TESTING.md](docs/TESTING.md)**.

Publishing guard: `npm run audit:publish` (runs on `prepack`) refuses any tarball containing
`config.json`, `secrets/`, `inbox*.json`, `state.json`, logs, or real-secret / personal-data signatures.
The screenshots above are rendered from synthetic data for exactly that reason.

The suites need nothing from the machine: they seed `test/fixtures/config.base.json` (committed,
fake credentials), never your gitignored `config.json` — a clean clone runs them too.

## Releasing

`git tag v1.4.1 && git push origin v1.4.1` — GitHub Actions publishes it to npm with **trusted
publishing (OIDC)**: no npm token anywhere, provenance included, and the workflow re-runs the
suite + the audit first. One-time setup and the identity chain: **[docs/PUBLISHING.md](docs/PUBLISHING.md)**.

Ad-hoc checks without Pi:

```bash
pi-notify-smart judge  '{"project":"x","task_goal":"…","result":"…"}'
pi-notify-smart notify '{"project":"x","task_goal":"…","result":"…","force":true}'
pi-notify-smart prefs status --project x
```

## Decision threshold

Pi's own model answers `needs_human` + a card kind (`decision` / `done` / `failed` / …) + urgency. A
notification is only sent when: a routing level has receivers, the intensity tier for that level allows
it, and the judge says a human is required. `force: true` (or `/pi-notify-smart test`) bypasses the
threshold — never the routing.

## License

MIT
