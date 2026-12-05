# How pi-notify-smart is developed and tested (the recipe)

The rule of this project: **every requirement gets a test case with a name you can read**, and a
release is only cut when all three layers are green. Nothing here touches a real mailbox, a real
`config.json`, or your running Pi.

```
layer 1  offline suites      8 files, 210 assertions        node test/all.mjs           (~40 s)
layer 2  Docker E2E          30 checks, real SMTP+IMAP+LLM  node docker/e2e/run.mjs     (~6 min)
layer 3  browser pass         ~20 checks in pi-web        (run by layer 2)
           + store/paths suite: which store a process reads (9 suites total)
```

---

## Layer 1 — offline suites (fast, no network, no mailbox)

```bash
npm test                 # all suites
npm run test:levels      # one suite
node test/thread.test.mjs
```

Every suite starts its own sandbox through environment variables, so `~/pi-notify-smart/config.json`,
`inbox.json`, `state.json` and `secrets/` are never written:

`PI_NOTIFY_CONFIG` · `PI_NOTIFY_RUN_ROOT` · `PI_NOTIFY_INBOX` · `PI_NOTIFY_STATE` · `PI_NOTIFY_TL` ·
`PI_NOTIFY_TL_INDEX` · `PI_NOTIFY_SESSIONS_DIR` · `PI_NOTIFY_SECRETS_DIR` · `PI_NOTIFY_PAUSE` · `PN_TEST_PORT`

| suite | what it proves |
|---|---|
| `levels.test.mjs` (59) | session/project/global precedence, mute vs unset, add/remove, sender anti-spoofing, secret refs (0600, masked display), intensity tiers, the slash command itself |
| `reply.test.mjs` (11) | who may answer a card: right mailbox, right sender, `In-Reply-To`/`References`/`Re:`, own notification refused, **routing frozen at creation** |
| `paths.test.mjs` (21) | the settings page POST and the pi-web *Settings → MCP* env write the **same** settings; MCP env is strict opt-in |
| `cards.test.mjs` (19) | the card HTML/text: raw model output, one reply shortcut, `#pn:` tag, reminder wording, no image |
| `thread.test.mjs` (33) | card = thread: reply #1 `answer`, #2+ `append`, TTL refresh, `#close`, web append form + Close button, `thread list/show/close`, maxAppends guard |
| `timeline.test.mjs` (43) | Pi JSONL → turn cards (user ask, tools, files, duration, tokens, branches), store digest, summary cache, `/timeline` + `/timeline/<sid>` pages and APIs |
| `setup.test.mjs` (20) | `/pi-notify-smart setup` wizard: sender + rights + receivers in three questions, then status/CLI/web agree; no clear password in config |
| `serve.test.mjs` (4) | `serve` polls replies because a **level/account** declares a mailbox (regression: the legacy flag used to be the only trigger) |

## Layer 2 — the Docker laboratory (real everything, still offline)

```bash
node docker/e2e/run.mjs            # reuses the containers
node docker/e2e/run.mjs --fresh    # rebuild from scratch (recommended before a release)
node docker/e2e/run.mjs --no-browser

Layer 1 is run with `npm test` (which is `node test/all.mjs`): every suite sets its own /tmp sandbox, so
never point PI_NOTIFY_* at a real store, and never export PI_NOTIFY_SETUP_QUIET while testing — that
variable makes the setup wizard skip its questions and the setup suite then fails for the wrong reason.
```

What it builds (`docker/e2e/compose.yml`):

- **mail** — GreenMail: a real SMTP (3025) + IMAP (3143) server with two synthetic accounts,
  `e2e-agent@mail.test` (sender) and `human@mail.test` (you). Self-signed TLS, hence `--insecure-tls true`.
- **agent** — a `node:22-slim` container that mounts this package and *your* Pi installation
  **read-only**, copies the model settings (so the judge uses the same model), runs
  `pi install /opt/pns`, `pi-notify-smart serve`, `pi-web` on `:3199`, and one real headless Pi turn.

Nothing personal is involved: the mailboxes are synthetic, the host's Pi state is mounted read-only,
and the whole state lives in a `docker volume` destroyed by `--fresh`.

The 30 checks, in the order they run:

| requirement | the check says |
|---|---|
| install as a Pi package | `pi install` loads the package inside the container |
| guided mailbox setup | `set-sender` accepted · SMTP/IMAP rights stored as secret files (0600) · no clear password anywhere in the config |
| three doors | the three routing levels are readable from the CLI |
| a real card | the pipeline delivered an email (judged by Pi's own model) · the card really arrived · From = the sending mailbox (no spoofing) · the card contains the raw model output and the reply tag |
| routing security | the question carries the frozen routing of the level that sent it |
| card = thread | reply #1 = the answer (seq 1) · reply #2 is detected as an APPEND on the SAME card · the thread stays open and its TTL was refreshed · the web card offers an append form + a Close control · the replies are offered to the session for injection |
| reminders | an answered thread is never treated as unanswered · an unanswered card IS reminded, and the reminder carries a way to close it · `#close` ends the thread · a closed card refuses further replies |
| intensity | light = only long turns · heavy = every completed turn |
| timeline | indexed the sessions of this container · cards attached to their session · the map page renders · a session page renders its turn cards · the timeline extension recorded live turns |

## Layer 3 — the browser pass (`docker/e2e/browser_check.py`)

Playwright drives **pi-web in the container** the way a human would:

1. open pi-web, start a fresh session;
2. `/pi-notify-smart human@mail.test` → the rule is visible in the session and on the settings page;
3. `/pi-notify-smart status` → sender + receivers + intensity are reported;
4. `/pi-notify-smart reminder 2 every 15` → settable inside the session, `status` shows the effective
   policy *and the level it was taken at*, `reminder default` inherits the level above again;
5. `/pi-notify-smart test` → a card with a `#pn:` tag really lands in the mailbox (read back over IMAP);
6. answer that card **twice by email** → both land in the *same* pi-web session, the second one as
   `APPEND #2`;
7. the rest of the one-door surface (`pause` / `resume` / `ttl` / `timeline index` / `web` / `service` /
   `pending`);
8. open `/timeline` → turn dots, per-project rows, and a session page with its cards.

**Stage order matters.** The write-effect stage runs **before** the reply/injection stage: an injected
reply starts a real model turn in that pi-web session (it can run for minutes), and a command typed into
a busy session is received as prose instead of executed. The pass also has a time budget
(`PN_BROWSER_BUDGET`, default 1260 s) that every wait helper clamps itself to, so a slow pass reports a
failing check ("the human pass finished inside its time budget") instead of hanging until the harness
kills it; python runs with `-u` so progress is never lost to buffering.

**How the write commands are verified.** Reading a toast or a transcript line is fragile: pi-web
re-renders, toasts disappear, and typing into a still-running turn can queue the text as prose. So a
command that *changes* something is asserted on its **effect inside the agent container** — the pause
flag file, `web.ttlMinutes` in the config store, the rebuilt timeline index — through
`docker compose exec`. `submit()` only counts the input as sent when the composer is really cleared
(Enter can be swallowed by a slash-completion popup, so Escape is pressed first), and `writes()`
re-types the command up to 3 times before calling it a failure. The browser layer therefore proves
that a human can drive pi-web; the numbers themselves never depend on UI timing.

Run it alone while iterating (the laboratory must already be up):

```bash
python3 docker/e2e/browser_check.py http://127.0.0.1:3199 http://127.0.0.1:18790
```

---

## The loop we follow for every change

1. **Write the requirement as a sentence.** *"A second email reply must extend the same task."*
2. **Write the smallest failing check** for it (offline if possible, E2E if it involves mail, browser
   if it involves a human using pi-web).
3. **Implement**, run that one suite (`npm run test:thread`), then `npm test`.
4. **Re-run the laboratory** (`node docker/e2e/run.mjs --fresh`) when the change touches delivery,
   IMAP, routing, the extension or the pages.
5. `npm run audit:publish` then `npm publish --dry-run` before any release.

Real defects this laboratory caught during v1.3 — each one now has a named check:

- `serve` only started the IMAP poll when the **legacy** `email.imap.enabled` flag was set, so a
  mailbox configured through `set-sender`/`setup` was never polled → no human reply ever arrived
  (fixed: the poll follows the routing; guarded by `test/serve.test.mjs`).
- the IMAP candidate list came from a `SUBJECT` search, and some servers do not match
  `Re: … #pn:xyz` → replies invisible (fixed: search `ALL`, filter locally, keep the cursor).
- the very first poll initialised the cursor at the newest message, which **discarded replies that had
  already arrived** (fixed: the first pass examines the newest messages and lets the acceptance rules decide).
- unrelated mail was being marked `\Seen` (fixed: only our consumed replies are marked).
- `pi install` inside a container tried to reinstall the host's packages (fixed: the laboratory keeps
  only the model settings).

## Adding a check

- offline: add `res("…", condition, detail)` lines to the closest suite in `test/`;
- end-to-end: add an `await check("…", async () => …)` step in `docker/e2e/run.mjs` — the helpers
  `dx()` (command in the container), `probe()` (read a mailbox over IMAP), `threadOf()` and
  `tget()` (fetch a page) cover 90 % of what you need;
- browser: add a `res("…", condition)` in `docker/e2e/browser_check.py`.
- store location / env plumbing: `test/store.test.mjs` (it always sets its own `PI_NOTIFY_STORE_POINTER`,
  so the suite never reads or writes the real `~/.config/pi-notify-smart/store.json`).
- production smoke (real mailbox, real pi-web): `python3 scripts/production-smoke.py --dry` — read-only;
  without `--dry` it really sends you one card and closes it again.

A check that cannot be named in one readable sentence is two checks.
