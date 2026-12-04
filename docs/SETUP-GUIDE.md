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

## 4. The three doors, same settings

The routing (who is notified), the sender and the mailboxes can be read and written from **three
places that all use one store**. Configure it once, see it everywhere.

| door | when it is handy | what you type |
|---|---|---|
| **slash command** (inside any Pi or pi-web session) | you are working and want the rule for *this* session/project | `/pi-notify-smart setup` |
| **settings page** `http://<lan>:8790/settings` | you want the whole picture: levels, senders, accounts, live sessions | a form, no typing |
| **CLI / MCP env** (`pi-notify-smart prefs …`, `PI_NOTIFY_*`) | systemd, containers, pi-web's *Settings → MCP* row | `prefs set-sender …` |

```bash
/pi-notify-smart setup                      # asks the scope, then 4 questions: sender, rights,
                                          # receivers, reminders → written on GLOBAL by default
/pi-notify-smart setup project              # same wizard, written on the PROJECT level (this folder)
/pi-notify-smart setup session              # ... on THIS session only
/pi-notify-smart setup --project my-app     # ... on another project
/pi-notify-smart add boss@x.com             # add a receiver: this session by default
/pi-notify-smart add-receiver global boss@x.com    # … or project / session, named explicitly
/pi-notify-smart remove boss@x.com          # remove one address (remove-receiver <level> … to choose)
```

**One rule to remember:** anything typed inside a session changes **that session** — except `setup`
(which asks which scope to write, defaulting to **global**), and any command where you name the level
(`global` / `project` / `session`). You configure the mailboxes once, afterwards you only add or remove
receivers, or tune the reminders. Nothing needs a config file, a terminal, or a restart.

Set `PI_NOTIFY_SETUP_QUIET=1` in the environment (or pass `--global` / `--project <name>` / `--session`)
if you want the wizard to skip the scope question — handy in scripts and containers.

```bash
pi-notify-smart prefs set-sender --level global \
  --from 'Pi Agent <agent.these@gmail.com>' --account gmail-agent \
  --smtp-host smtp.gmail.com --smtp-port 587 --smtp-user agent.these@gmail.com \
  --imap-host imap.gmail.com --imap-port 993 --imap-user agent.these@gmail.com --mailbox INBOX \
  --creds-stdin < creds.json          # {"smtpPass":"…","imapPass":"…"}  (never argv)
pi-notify-smart prefs set --level global --to me@gmail.com
pi-notify-smart prefs status --project my-app --session <sid>
```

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
