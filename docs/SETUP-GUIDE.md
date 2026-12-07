# Mailboxes in three minutes

Everything you need to know about **sending** mail, **receiving** replies, and where the passwords live.
One rule holds everywhere: **a password never goes into `config.json`, never into a command line, never into a log.**

---

## 1. The two mailboxes

| | what it is | example |
|---|---|---|
| **sending mailbox** | the account Pi signs in to and sends the card from | `agent.these@gmail.com` |
| **receiving mailbox** | the inbox you read, and where you **answer** | the same address, or a colleague's |

They are usually the same address: you get the card, you hit *Reply*, the answer comes back to the
sending mailbox, pi-notify-smart reads it over IMAP and feeds it to the session that asked.

You may also use a **dedicated** sending mailbox (a bot account) and keep your personal inbox as the
receiver — that is what the per-level routing is for (see step 4).

## 2. Permissions: app passwords, not your login password

Most providers (Gmail, Outlook, OVH, Fastmail…) refuse raw IMAP/SMTP with your normal password.
Create an **app password** in your provider's security settings and give *that* to pi-notify-smart:

- Gmail: *Google Account → Security → 2-Step Verification → App passwords* → 16 characters.
- SMTP host `smtp.gmail.com`, port `587` (STARTTLS).
- IMAP host `imap.gmail.com`, port `993` (TLS), mailbox `INBOX`.

The **sender address must be the address you authenticate as**. Setting `--from someone@gmail.com`
with the credentials of `agent.these@gmail.com` is refused — that is deliberate anti-spoofing, and it
is the same rule whether you configure it from the slash command, the settings page or the CLI.

## 3. Where the password goes

`/pi-notify-smart setup` asks you in a dialog, then writes:

```
secrets/<account>.smtp.txt     mode 0600     <- the app password
secrets/<account>.imap.txt     mode 0600
config.json  … "passRef": "file:secrets/<account>.smtp.txt"
```

Accepted forms: `file:` (a 0600 file next to the config), `env:VAR` (an environment variable),
and `config:` only for reading a pre-1.x config once (it is migrated away).
Nothing ever prints the password back: the settings page and `prefs accounts` show `••••••••` or `🔑 file`.

If your UI cannot show dialogs (some pi-web setups), avoid typing the password into the terminal history:

```bash
echo 'YOUR-APP-PASSWORD' > ~/app-pass.txt && chmod 600 ~/app-pass.txt
/pi-notify-smart set-sender agent.these@gmail.com --global --pass-file ~/app-pass.txt
```

## 4. One door: the slash command

Every setting is read and written from inside a Pi session — no terminal, no config file, no restart:

```
/pi-notify-smart status                     who is notified here, sender, mailbox, intensity, reminders
/pi-notify-smart setup                      asks the scope, then sender · rights · receivers · reminders · intensity
/pi-notify-smart setup project              write it on the project level (this folder)
/pi-notify-smart setup session              … or on this session only
/pi-notify-smart setup --project my-app     … or on another project
/pi-notify-smart add <emails>               receivers of this session (add-receiver global|project|session …)
/pi-notify-smart remove <email>             drop one receiver
/pi-notify-smart stop | unset               mute this level (no fallthrough) / delete its rule
/pi-notify-smart auto heavy                 intensity here (add global|project|session for another level)
/pi-notify-smart reminder 3 every 20        how hard it may nag (0 = never remind)
/pi-notify-smart set-sender <email>         sender + SMTP/IMAP rights of a level
/pi-notify-smart accounts                   the sender accounts (masked, never the password)
/pi-notify-smart forget <name|address>      delete an account AND its 0600 secret files
/pi-notify-smart test                       one real card now
/pi-notify-smart pending                    the open cards
/pi-notify-smart thread | close             the cards of this session, and closing them
/pi-notify-smart ttl 180                    how long a card stays replyable
/pi-notify-smart pause | resume             stop / restart the automatic notifications
/pi-notify-smart timeline status            the map of your Pi sessions
/pi-notify-smart web                        the links (settings page, timeline, open cards)
/pi-notify-smart service status             the service itself (logs / start / stop / restart)
```

`/pi-notify-smart help` lists the same thing. The slash command talks to the same store as the settings
page (`/pi-notify-smart web` prints its link) and as the MCP tools — they are three views of one store,
so you never have to configure anything twice, and nothing is session-local unless you say so.

`cli.mjs` (the `pi-notify-smart` binary) stays as the internal driver: `serve` for the systemd service,
`mcp` for the agent's MCP server, plus the debugging verbs (`remind`, `check-email`, `timeline index`).

## 5. Who gets notified (levels)

`session` > `project` > `global`, most specific wins; no rule at any level means **nobody** is notified.

```bash
session > project > global, most specific wins
```

1. this **session** (session id),
2. else this **project** (directory name, or `PI_NOTIFY_PROJECT`),
3. else the **global** default — the level `setup` writes,
4. else nobody is notified: no email, and no LLM call is spent.

```
/pi-notify-smart me@gmail.com                   this session only
/pi-notify-smart add me@gmail.com               idem (add = add to the list, don't replace it)
/pi-notify-smart project me@gmail.com           every session of this project
/pi-notify-smart add project me@gmail.com       same, word form
/pi-notify-smart add-receiver global me@gmail.com  everything that has no tighter rule
/pi-notify-smart remove me@gmail.com            drop one address, this session
/pi-notify-smart stop                           this session is explicitly muted (no fallthrough)
/pi-notify-smart stop global                    mute the global default instead
/pi-notify-smart unset                          remove the session rule again (falls back up)
```

Intensity (independent of *who*, decides *how often*):
`/pi-notify-smart auto light|medium|heavy|off` — light = turns ≥ 3 min, medium = ≥ 90 s and ≥ 3 tool
calls, heavy = every completed turn, off = never automatically (`/pi-notify-smart test` still works).

## 6. Answering, appending, closing

A card is a **thread**:

1. first reply  → answers the question, the session continues;
2. second and later replies → **append** new requirements to the *same* task
   (`[pi-notify-smart APPEND #2 on card …] extend, do not restart`);
3. the thread stays open for 2 h (refreshed by each reply) and can be closed by the web **Close**
   button, by replying `#close` / `#stop` / `#end`, or with `pi-notify-smart thread close`.

While a card is unanswered it is reminded every 30 min, **4 reminders at most** by default, and every
reminder carries the close control. Answered threads are never treated as unanswered.

### How hard may it nag? (`reminder`)

The reminder policy is a level setting like everything else — set the default globally, override it for
one project or session:

```
/pi-notify-smart reminder 3                  # 3 reminder emails, then silence (this session)
/pi-notify-smart reminder 5 every 20         # … and an interval of 20 minutes
/pi-notify-smart reminder 0                  # never remind: the first email is the last one
/pi-notify-smart reminder off                # reminders off for this level
/pi-notify-smart reminder default            # remove the override, inherit again
/pi-notify-smart reminder global 1           # the default for all of Pi
/pi-notify-smart reminder project 0          # this project never gets a reminder
/pi-notify-smart reminder                    # show what applies here and where it comes from
```

Same thing from the CLI (`pi-notify-smart prefs reminder --level global --max 2 --every 20`) and from the
settings page, where each level form has a **Set reminders** field and the tables show a `reminders`
column (`🔁 2 × 20 min`, `🚫 none`, or `inherit`). Writing a number at a level turns the reminders on
for that level; `0` (or `off`) turns them off.

## 7. Keeping it running

The service does three things: serves the reply/settings/timeline pages, polls the reply mailbox every
60 s, and scans reminders every 5 min.

```bash
pi-notify-smart serve                     # foreground
cp docs/pi-notify-smart.service.example /etc/systemd/system/   # as a service
systemctl daemon-reload && systemctl enable --now pi-notify-smart
```

The poll is enabled as soon as **any** level or account declares an IMAP mailbox — you do not have to
switch anything else on.

Once it is installed, you never touch `systemctl` again: from inside a Pi session

```
/pi-notify-smart service status      is it running, with which config
/pi-notify-smart service logs        the last 25 lines
/pi-notify-smart service restart     start it again after a change
/pi-notify-smart pause | resume      stop the notifications without stopping the service
```

### If the same reply keeps arriving
A card is a thread and can absorb many replies. Repeating the identical words on one card adds nothing, so
they are stored as `duplicate` and never handed to the agent (the human page shows `↻ duplicate (ignored)`).
The canned text behind the one-click button is neutral by default (`email.autoReplyText`); you can set your
own wording in Settings, but keep it obviously canned - a button that says "continue with the plan from
your last turn" gets mistaken for a new requirement. `notify.thread.maxAppends` (default 20) is the hard
stop for one thread.

## Status cards, the Pi Web status bar, inline images

Everything the extension sends belongs to one of three families - ⚠️ ACTION NEEDED (decision / failure / interrupted, crimson), 🔔 REMINDER (reminders, receipts, ongoing, slate-blue), ✅ DONE (green). Only ACTION cards expect a reply.

Three reassurance cards, each switchable per level (`session` > `project` > `global`):

```
/pi-notify-smart ack on|off|throttle <sec>       "✓ Got it" receipt for every reply you send (default on, 45 s throttle)
/pi-notify-smart progress on|off|first 8|every 20|max 4   "⏳ Ongoing" card while a turn keeps running (default on)
/pi-notify-smart halted on|off|after <min>       red "❗ Interrupted - go back to Pi" when a turn stalls (default on, 4 min)
```

Pi Web shows a small live line next to the composer (`🔔 pi-notify-smart …`) with a reminder countdown while a card waits for you; it disappears when you reply or the card closes.

To put a screenshot or plot **inside** the email (you can be anywhere - no laptop needed):

```
/pi-notify-smart images on|off|max 3|mb 1.5|mbtotal 3|detect
```

and the agent passes `images: ["/abs/path.png"]` when it notifies. Files over the caps are dropped and the card says exactly which and why.

## One store for every process

The service, the slash command, the settings page and the MCP tools must read **the same** store, or a
session will happily configure a rule the service never sees. One module resolves every path, in this
order:

1. `PI_NOTIFY_CONFIG`, `PI_NOTIFY_RUN_ROOT`, `PI_NOTIFY_SECRETS_DIR`, `PI_NOTIFY_INBOX`,
   `PI_NOTIFY_STATE`, `PI_NOTIFY_TL`, `PI_NOTIFY_TL_INDEX`, `PI_NOTIFY_PAUSE` — the intentional choice
   (the systemd unit sets them; `mcp.json` should too);
2. the **store pointer** at `~/.config/pi-notify-smart/store.json`, written by the service at startup —
   paths only, mode `0600`, never a secret. It exists so a shell that forgot the variables still lands on
   the same data instead of creating a second store inside the npm package folder;
3. the package folder, as a last resort (a fresh checkout).

Check it from inside any session:

```
/pi-notify-smart store where         which store this session reads, and how it was found
/pi-notify-smart store migrate [old-folder] [--force]     move a stray store into the configured one
```

Symptom of a split store: `/pi-notify-smart status` says *no sender / nobody notified* right after you
configured everything on the settings page. Then `store where` will show a config under
`.../node_modules/pi-notify-smart/` — fix it by exporting the variables in the shell that starts pi-web
(put them **before** the "not interactive, return" guard in `~/.bashrc` if you also start sessions from
scripts), or by running `store migrate`.

