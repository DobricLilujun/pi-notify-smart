# Changelog pi-notify-smart

## 1.7.2 - the extension glue is now tested, not just written

- `test/extension.test.mjs` (20 assertions) drives the real extension with a stub `pi` and a fake CLI, so the part that turns a blocked Pi into a card - and the human's answer back into a continuation - is verified instead of assumed: exactly one window per blocked tool call, for the right session and host; the wait never consumes the answer; the injected notice carries the consume command and never a value; an unanswered window is released when the command ends; `BatchMode=yes`/innocuous output opens nothing; a native prompt is reported only after the grace period and its card closes itself when the prompt is answered in the interface; no credential value ever reaches the debug log.
- `docs/SECRET-INPUT.md` records what that suite covers. Suite total: 15 files, 742 assertions.

 the e-mail backstop for a 🔐 card, found by testing against production

The first production run of the 🔐 door caught a real hole: a reply like *"trux-01 password is Probe-S3cr3t-…"* was **recorded**, because the guard only recognised a whole message that looks like a password, not a credential hidden inside a sentence.

- **`vault.credentialTokens()`** - token-level detection, used by `recordReply()` on secret cards: any token mixing letters with digits or symbols counts, plus a phrase backstop for "password is …" / "pass: …". Paths, URLs, e-mails, `user@host` and lowercase hostnames (`host-a`, `trux-01`, `sfpl-ai-01`) are deliberately **not** flagged, so legitimate guidance ("use ~/.ssh/id_ed25519 on host-a") still reaches the agent.
- **`notifySecretByMail()`** - a refused password earns the human exactly **one** mail pointing at the input page, carrying the page link and never repeating the secret (`secretMailHintAt` marks the card so it cannot loop).
- `docs/SECRET-INPUT.md` states the limit honestly: a password shaped exactly like `user@trux-01`, or a plain lowercase word, cannot be told apart from prose - which is why the 🔐 card has no mail button, says why, and the page is the only supported entry.
- `test/secrets.test.mjs`: +17 assertions (18 credential-token shapes, a password inside a sentence refused, the phrase backstop, guidance accepted, the one-shot guidance mail carrying the link and not the secret). 88 assertions in that file; 722 across the suite.

## 1.7.0 - 🔐 a blocked `ssh` asks the human, end-to-end encrypted

A command that stops on `root@db-1's password:` used to hang until a human came back to the keyboard, and the obvious workaround - "reply to the notification with the password" - puts that credential in Gmail, in our inbox, in the timeline and, if the agent reads the reply, in the model's context and the session file. This release adds the door that is actually safe, plus the ⏸ card for the other half of the problem (Pi stopped in front of a prompt or a consent it must not assume).

### Added
- **`lib/vault.mjs`** - one credential window per blocked command: an ephemeral **ECDH P-256** keypair whose private half never leaves this machine, a TTL, ciphertext stored apart from the inbox (everything `0600`), and a **single-use** rule - opening the value destroys key + ciphertext + window. Rejected on purpose: an envelope replayed onto another request, a tampered ciphertext (GCM tag), a foreign key, a plaintext POST, an expired window, a second take.
- **`lib/assets/secret-client.js`** - the browser does the crypto: ephemeral keypair → ECDH `deriveBits` → **HKDF-SHA256 implemented over HMAC** (so no exotic WebCrypto support is needed) → **AES-256-GCM**, binding the request id and the ephemeral key into both the HKDF info and the AAD. `lib/webserver.mjs` serves `/s/<id>` (a `type=password` field, no autocomplete, `no-store`, token-checked) and `/secret-client.js`, and accepts **only** envelopes: a plaintext POST is refused with an explanation, and the answer is metadata (`bytes`, `print`).
- **Two card families** (`lib/card.mjs`): **🔐 input needed** - the page is the only way in, so the card deliberately has **no mail button** and says why; **⏸ Pi is waiting for you** - urgent, one click to answer, and closed automatically when the local prompt is answered so it stops reminding.
- **Detection in the Pi extension**: `tool_execution_update` catches a credential prompt at the end of a tool's partial output (`password:`, `Enter passphrase for key '…':`, `[sudo] password for …:`, `2FA code:`, `y/n:`) for commands that can really block (`ssh`, `scp`, `sftp`, `rsync`, `sudo`, `mysql`, `psql`, `git push`, `docker login`, …) and never for ones already non-interactive (`-o BatchMode=yes`, `sshpass -p`, `-i ~/.ssh/…`, `< /dev/null`); `ui_prompt_start` / `ui_prompt_end` cover native `ctx.ui.confirm/input/select/editor` prompts after a 20 s grace. `lib/prompts.mjs` holds the patterns, shared with the tests.
- **Delivery to the waiting command, never to the model**: `secret run <id> --stdin | --env NAME` and `secret askpass <id>` for `SSH_ASKPASS_REQUIRE=force`. `ps` exposes argv to every user, so a secret never goes there (`--arg` exists as a documented last resort). When the input lands the agent is told only that it landed - bytes, and the command to consume it - so it can continue without ever seeing the value, which also keeps it out of the session file and away from the model provider.
- **Doors**: `/pi-notify-smart secret [status|ask|cancel|release|purge]` and `/pi-notify-smart blocked [request|resolve]`; `cli.mjs secret request|wait|watch|take|askpass|run|status|cancel|release|purge`; MCP `psmart_secret` (the agent asks for a credential itself - returns metadata and the consume command, never the value) and `psmart_blocked`. `secret release` cancels a window whose command finished but **never destroys an input the human already gave**.
- **Hardening around it**: `recordReply()` refuses an e-mail reply that looks like a credential on a 🔐 card (prose such as "use the deploy key" is still accepted and injected); `redactSecrets()` scrubs `password=…`, `sshpass -p…`, `SSHPASS=…`, private-key blocks and the usual env vars from anything stored, logged or injected; `purgeSecrets()` runs in the heartbeat and sweeps expired windows and stale ciphertext.
- `docs/SECRET-INPUT.md` - the design, the `SSH_ASKPASS` recipe, every door, and the limits stated plainly: a password typed into Gmail is already lost; an already-running `ssh` cannot be fed after the fact, so the injected notice hands the agent the exact re-run command and the staged value makes that retry instant.

### Tests
- `test/secrets.test.mjs` - **71 assertions**, driving the *same module the page loads* under Node's WebCrypto: crypto round trip; replay / tamper / foreign-key rejection; single use; expiry. The real HTTP page (password field, token check, `no-store`, no mail path) and endpoint (plaintext refused, envelope accepted, replay rejected). The 🔐 card's wording and the absence of a mail button. E-mail replies refused while prose is accepted. The ⏸ card and its auto-close. The CLI door end-to-end (stdin and env delivery, with the value proven absent from argv, stdout and the JSON report), the private key destroyed after use, and - with the **real `ssh` binary** - that `SSH_ASKPASS` really invokes our helper inside the blocked command and receives exactly what the human typed. A recursive grep over the whole store proves the secret never lands on disk.

## 1.6.4 - every mail is answerable: the missing reply button, found and fixed

**The reason some mails had no button.** The button is drawn only when the card carries `replyTag` + `mailto`, and those two fields are set only in the one code path that creates a reply question (`runNotify`). Three mail kinds are built elsewhere and were hard-wired to `mailto: null, replyTag: null`, so they rendered with no button and no reply box - and on this machine `email.showWebButtons` is off, so the mailto button is the only button there is:
- the **"Got it - Working!" receipt** (`buildAckCard`) - by far the most frequent: in session `01a2562e…` (hd-thesis-opt), **30 of its 35 cards** produced such a receipt; 64 receipt mails store-wide, all button-less.
- the **"Still Working" progress card** (`buildProgressCard`) and the red **"Interrupted" card** (`buildHaltedCard`) - they never referenced a card at all (`#pn:` tag absent), so even if a human typed a reply it would not have been attached to anything.
- a notification sent with `no_reply: true` (a caller asking for no decision thread) - the mail went out with no way back.

**The fix.**
- `buildAckCard` / `buildProgressCard` / `buildHaltedCard` take `mailto` + `replyTag`; the receipt's footnote switches from "no reply needed" to "to add a requirement, reply right here" when a button exists.
- `statusThread(project, sessionId, cfg, title)` in `lib/core.mjs`: the door a status mail answers into - the session's newest open card if it has one, otherwise a quiet **status thread** (`kind: "done"`, which the reminder scan never nags about, so it cannot become spam). One per session per TTL, reused by later progress mails.
- `replyMailtoFor()`: prefers a mailbox whose content we actually read, but **never drops the button** - falling back to any receiver of that level beats a mail with no way to answer. The subject carries `#pn:<card id>`, which is how the IMAP poll resolves a message back to a card.
- The receipt now sets `inReplyTo`/`references` to the card it answers and records `ackMailMsgId`; `sendEmail()` passes those headers through, so clients keep the conversation in one thread.
- `no_reply` keeps its meaning ("no decision thread") but the mail keeps a door via the status thread.

**Tests**: `test/buttons.test.mjs` - 21 new assertions, ending with the invariant measured over every mail the suite sends: *9 mails, 0 without a button*. It also proves the promise end-to-end: answering a receipt from a phone is accepted by `replyAcceptance` for the right card, resolves by the `#pn:` tag, and `extractAnswer` returns the human's own lines without the quoted draft. Two `status.test.mjs` assertions that demanded the old tag-less subjects were rewritten to demand the button. Suite total: **13 files, 627 assertions, 0 failures**.

## 1.6.3 - the text part of the mail gets the choices too

- A card with options rendered them only in the HTML; the **plain-text** alternative had just the one-click sentence. Now the text version lists them one per line, indented and numbered, followed by "reply with the number you want, or write your own" - the same thing the card shows. +3 assertions.

## 1.6.2 - the model can no longer erase the options the agent offered

- A judge answer with `"options": []` **or** with the options as one string (`"A | B | C"`) used to reach the card as an empty list: `verdict.options || input.options` treats `[]` as a value, and `normalizeOptions` on a string yields nothing. So a card could arrive with numbered options silently missing - which happened in production on the first 1.6.1 card.
- `optionList()` in `lib/judge.mjs` normalises array / string / absent before choosing between the model's list, the agent's `options`, and the options extracted from the report; `normalize()` no longer lets an empty verdict array shadow the input. +4 assertions (`test/judge.test.mjs`, 28 in that file now).

## 1.6.1 - the watcher stays quiet when it is switched off

- `runWatchScan()` returns the same shape in every branch (`skipped` is always a list of objects), and the heartbeat prints one line per distinct skip reason instead of iterating a string character by character (`[watch] skip: undefined - undefined` every minute with `watch.enabled: false`).
- `/pi-notify-smart watch status` now reports the open cards plainly (card id, agent, kind, whether the human already answered, the options on offer).

## 1.6.0 - replies you can read, replies that always arrive, and a watch on non-Pi agents

### Fixed - your reply arrived as one paragraph
- **`extractAnswer()` keeps your line structure (`lib/imap.mjs`)**: it used to finish with `kept.join(" ")`, deleting **every line break of your reply** before it was stored. Quoted lines and the `--` signature are still stripped, paragraphs survive, cap 1 200 -> 4 000 characters.
- **Our own quoted draft is cut away**: when your mail client quotes the pre-filled draft back, everything up to the last `My answer:` / `你的回答：` marker is dropped, so only your words are delivered (your instruction used to be buried at the end of a long line).
- **`normalizeOptions()` (`lib/card.mjs`)** strips a leading `1.` / `1)` / `-` / `(a)` / `option 2:` (and stacked ones like `* 2.`) everywhere options are shown or numbered: a card reading `1. 1. Ignore it` is now impossible. The judge prompt asks the model not to number them either.
- **The mail draft is laid out, not written (`buildReplyDraft`)**: question wrapped on its own indented lines, options as an indented numbered list one per line, a blank line under "Answer with a number, or write your own below:". A draft cannot be bold, so the structure carries the meaning.
- **Your replies render as Markdown (`lib/webserver.mjs`)**: the card page, the thread list and the thank-you page used `esc()` (which collapses line breaks); they now go through `renderMarkdown` - escaped first, so still XSS-safe. The "Got it" receipt does the same and quotes 900 characters instead of 400.
- **The reply injected into the Pi session is a block (`extensions/pi-notify-auto.mjs`)**: a header line, the card and question it answers, then your words verbatim, indented - instead of one flat quoted sentence.

### Fixed - a reply could wait hours because the card did not know its session
- **The cause**: a card created through the MCP door had `sessionId: null` (`psmart_notify` had no `session_id` at all) - 20 of 78 cards over three days on one machine. Such a card is excluded from `unrepliedFor()` (it is injected only when *some* session of that project happens to be loaded) and Wake-on-Reply skipped it **in total silence**. That is how a human reply waited 11 hours.
- **`lib/agents.mjs` (new)**: any CLI call carrying `--session` registers `pi-pid -> {sessionId, project, cwd}` in `<store>/agents.json`; the MCP server walks its own `/proc` ancestry to find the pi process that spawned it and fills `session_id` (fallback: exactly one live session sharing the cwd). MCP cards now know their session, replies route back into it, and it can be woken.
- **`server.mjs`**: `psmart_notify`, `psmart_judge_only` and `psmart_ask` go through `withSession()`; `session_id` is a documented optional field.
- the registry write is race-safe (unique temp file per writer, merge under a fresh read, best-effort): two sessions beating in the same second can cost an entry, never crash the beat.
- **`runWakeScan()` never skips silently (`lib/wake.mjs`)**: a reply whose card has no session wakes - and adopts - the project's most recently seen session; when nothing can be woken the reason is reported (`[wake] skip: reply … - no session to wake …`), and after 20 minutes you get exactly one email saying the reply is queued and what to do about it. `adoptQuestion()` / `markReplyUndeliverable()` record it; `cli.mjs agents` shows the registry.

### Added - watch an external agent (Codex CLI and friends)
- **`lib/agentwatch.mjs` (new)**, documented in `docs/EXTERNAL-AGENTS.md`: it reads `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (any `*.jsonl` for `kind: "generic"`), finds usage windows in `token_count` events (`used_percent` / `window_minutes` / `resets_at`, or the older `resets_in_seconds`), and raises an **Action Needed** card when the agent went quiet with its credit exhausted - percent, window, reset time and its own words included.
- When the session **moves again** it asks **"it moved - start it now?"** and only then acts. A restart runs **only** with a configured `resume.command` argv array **and** `resume.enabled`: no shell, the session's own cwd (refused when that directory is gone), a timeout, `{session}` / `{thread}` substitution, and the command printed on the card. "no" / "wait" / "leave it" close the card without touching anything.
- Doors: `/pi-notify-smart watch [status | once | dry | detect [agent] | on | off | add <id> --home <dir> [--resume-command '<json>'] [--enable-resume]]`, the same via `cli.mjs watch`. It rides the existing 60 s heartbeat and re-reads an untouched log at most every 5 minutes. `watch.enabled` defaults to **off**.

### Tests
- `test/watch.test.mjs` - 32 new assertions, offline (fixture rollout files in `/tmp`, mocked mail, `/bin/sh` as the restart command): the rate-limit formats (both variants), one card per state change, movement after a stop, yes/no answers, restart exactly once, a disabled resume never running, quota detection from a log sentence, and the two wake fixes (project fallback + adoption; a skip that is finally reported).
- `test/reply.test.mjs` +9 (draft-marker cut, preserved line breaks, option normalisation, draft layout, zh draft); `test/judge.test.mjs` aligned with the new draft shape. Whole suite: 12 files, 599 assertions.

## 1.5.1 - channel check works without credentials, and a cut report says so

- **`pi-notify-smart channel …` fixed (`cli.mjs`)**: the door used to prove SMTP/SMS work without the judge sent with the raw config instead of the routed mailbox, so `passRef: file:…` was never resolved and Gmail answered `Missing credentials for "PLAIN"`. It now routes exactly like a real notification (and uses `lib/routes.mjs`).
- **A declared cut (`lib/card.mjs`)**: a report longer than 12 000 characters ends with `… — cut at 12 000 characters, the rest stays in the Pi session` instead of stopping mid-sentence, so a truncated card can never be mistaken for the whole story.

## 1.5.0 - a slow model can no longer cost you a notification

- **The judge cannot block delivery any more (`lib/llm.mjs`)**: `psmart_notify` used to hang inside the judge call and never reach SMTP, so no card and no mail existed. Endpoints are now **raced in parallel** under a **hard total budget** (default 9 s per endpoint, 12 s overall, enforced by a timer and not only by per-request aborts): whatever the serving boxes do, a verdict comes back and the card is registered and mailed. Measured on a fleet where 2 of 3 endpoints hang: **3.2-6.3 s** instead of an MCP timeout at 180 s.
- **The judge runs on the model of the session that asked**: Pi reads `ctx.model` (and `model_select`) and passes `llm_provider` / `llm_model` through `notify`; the other configured endpoints stay in the race as backups (`resolveJudgeCandidates`), so the decision is made by the model that produced the work.
- **A `done` / `failed` the agent declared itself skips the judge (`llm.skipWhenExplicitStatus`, on by default)**: those cards go out instantly, no round-trip.
- **A much cheaper contract (`lib/judge.mjs`)**: the judge decides instead of restating the report (`needs_human` / `urgency` / `question` / `options` / `reply` / `why`), the answer is coaxed with an assistant **pre-fill** and parsed from the tail (`extractJson(raw, prefill)`), thinking is switched off in the request, output is capped at 400 tokens. ~1 400 output tokens became ~10, and a slow endpoint became survivable.
- **The agent's own question is lifted into the card (`extractAgentAsk`)**: even with no model at all the card states what Pi is waiting for (the last question, in any language, including Chinese) and numbers the options it listed, so the notification is answerable - `heuristicVerdict()` is the single source of truth for that path.
- **The reply draft quotes the question (`buildReplyDraft`)**: the mail body becomes `Pi is asking: …  1. …  2. …  (reply with the number, or write your own)  My answer:` instead of the generic "continue as planned", so the human types under the question or answers with a digit.
- **A degraded judge is visible, not silent**: the card carries a warning line with the reason (`the model was too slow to judge this - Pi sends its own report instead, and your reply still gets through`), and `notify` returns `judge: { model, ms, degraded, reason, errors, tried }`.
- **`notify … --llm-out /tmp/judge.json` (`cli.mjs`)** dumps what the judge really did - the way to check a model's output format instead of guessing (the previous `judged_by: "heuristic (invalid JSON)"` in production was invisible otherwise).
- **New test suite `test/judge.test.mjs` (23 assertions)**: a hung endpoint must not stop the decision; a fully hung judge must return in seconds with the question recovered; a non-JSON answer is treated the same way; a pre-filled tail still parses; the draft and the extraction behave as documented. The `pi --print` last resort is off the critical path (opt in with `PI_NOTIFY_LLM_PI_FALLBACK=1`).

## 1.4.9 - One-tap answers with a real plan + reply appendices

- **Pre-filled one-click reply (`lib/judge.mjs`, `lib/card.mjs`, `lib/core.mjs`)**: the judge now also writes `suggested_reply`, a short ready-to-send instruction; when the card offers options they come back numbered (`1. Rename Ch4 | 2. Rename Ch5 | 3. Remove one (reply with the number you want)`), so replying `2` is enough. If the model is unavailable, `buildSuggestedReply()` derives the same numbered list / concrete instruction from the card itself; an explicit `auto_reply` still wins.
- **Numbered options inside the card (`lib/card.mjs`)**: the options are also listed in the reply box, so the human can answer with a digit without opening anything else.
- **No "Open Reply Card" button (`lib/card.mjs`, `lib/core.mjs`)**: most readers are off-LAN, so the mail reply button is the single CTA (a LAN page link is still in the footer of the web card).
- **Reply appendices (`lib/attach.mjs`)**: files attached to a reply — by **email** (IMAP attachment) or on the **web reply card** (file input, `multipart/form-data`) — are copied to `<store>/attachments/<card id>/N-<name>` (mode `0600`, traversal-proof names, caps `maxFiles`/`maxMbPerFile`/`maxTotalMb`), stored on the reply, shown on the card page and acknowledged on the confirmation page. `cli.mjs replies` carries the paths and the Pi session's injection now ends with `APPENDICES attached by the human … read them with your file tools BEFORE acting`, so the agent detects and reads them. Files are pruned after `notify.attach.keepDays` (7) on each mail poll; `store where` lists the folder. +12 assertions.

## 1.4.8 - Stop nagging on "Task done" cards, auto-close superseded cards on reply & fix timer leak

- **No reminders on `kind: "done"` cards (`lib/core.mjs`)**: `runReminders()` now skips informational `Task done` cards; only `decision` and `failure` cards send reminder emails.
- **Auto-close older unanswered cards on reply (`lib/inbox.mjs`)**: replying to a newer card for a session automatically closes any older unanswered cards of the same session so superseded cards never send stray reminders.
- **Extension lifecycle & logging (`extensions/pi-notify-auto.mjs`)**: clears the 10 s poll timer on `session_shutdown` (preventing leaked timers and duplicate reminders after session reloads) and logs `notify FAILED` errors to `debug.log`.

## 1.4.7 - Anti-blocking hardening: 5m LLM budget, delivery-only dedupe, session isolation & incremental IMAP cursor

- **5-minute total LLM Judge budget (`lib/llm.mjs`, `lib/config.mjs`, `extensions/pi-notify-auto.mjs`)**: caps total LLM judge time to `llm.totalBudgetMs` (default `300000` ms = 5 min), only retries without `chat_template_kwargs` on HTTP 400/422 (skipping redundant retries on timeouts/5xx), replaces blocking `execFileSync` with async `execFile` bounded by remaining budget, and raises the extension's `notify` subprocess timeout to 6 min so heuristic fallback always completes and delivers the card.
- **Delivery-only dedupe & cooldown (`lib/core.mjs`)**: `markNotified()` and `mailBySession` are now recorded **only when a delivery actually succeeds** (`ok === true`), so a transient SMTP outage never locks out retries for 90 s / 15 min.
- **Strict session isolation (`lib/inbox.mjs`)**: `findOpenQuestion(project, sessionId)` matches only that session's own open cards, so an unowned (`sessionId: null`, e.g. MCP) card never blocks named Pi sessions in the same project.
- **Incremental IMAP cursor & error isolation (`lib/imap.mjs`, `cli.mjs`)**: advances `imapCursor` per processed UID (including terminal rejections such as `thread full` / `closed` / `expired`) inside a per-message `try/catch`, preventing old messages from being re-read every 60 s.

## 1.4.6 - Fix silent notification suppression after replying to a decision card

- **Fix (`lib/core.mjs`)**: an **already-answered** decision/failure card whose 2-day append thread was still open used to match `findOpenQuestion(..., { liveThread: true })` and silently suppress (`mailWant = false`) every subsequent decision notification for that session/project — while extending its own 2-day expiry each time. `runNotify()` now only reuses/suppresses against **unanswered** (`liveThread: false`) open decision/failure cards; answered threads still accept appends for 2 days without ever swallowing new turn notifications.

## 1.4.5 - Wake-on-Reply: zero idle sessions in RAM, instant wake when you reply

- **Wake-on-Reply (`lib/wake.mjs`)**: lets `pi-web` keep its default 10-minute idle session eviction (0 idle Pi sessions in memory) while still waking the exact target session within ~18 seconds whenever you reply by email or web card (`POST /api/agent/<sessionId> {"type":"get_state"}`).
- **Instant reply delivery on wake (`extensions/pi-notify-auto.mjs`)**: `session_start` now triggers reply polling within 500 ms so a newly woken session injects your reply immediately instead of waiting 10 s.
- **Daemon + web integration (`cli.mjs`, `lib/webserver.mjs`)**: both IMAP replies and web-card replies schedule a delayed wake (`delaySec: 18`, per-session `cooldownSec: 60`, skips already-live sessions and paused store), plus `cli.mjs wake [--session <sid>]` for manual checks.
- **Recovery fix (`lib/inbox.mjs`)**: `recoverableState()` and `adoptProjectCards()` now resolve `sessionId` via the card when absent on the reply record and check `!r.consumed`.

## 1.4.4 - Crash-safe persistence & automatic card/reply recovery

- **Crash-safe `inbox.json` persistence (`lib/inbox.mjs`)**: writes now use atomic temp-file + rename and maintain a valid `inbox.json.bak` snapshot. If Pi or the server crashes mid-write and truncates `inbox.json`, reads automatically recover from `inbox.json.bak`.
- **Automatic recovery on `session_start` (`extensions/pi-notify-auto.mjs`)**: reopening a session after a Pi crash automatically restores the live Pi Web status bar for any open card, delivers unclaimed replies, and notifies you if another crashed session in the same project still has live cards or replies.
- **`/pi-notify-smart recover [adopt]` & `cli.mjs recover`**: inspect open cards, unclaimed replies, and interrupted turns; run `/pi-notify-smart recover adopt` in a fresh session to claim still-open cards and pending replies from a crashed session in the same project.

## 1.4.3 - Markdown rendering in email & web cards (tables, code blocks, lists, links)

- **Rich Markdown rendering (`lib/markdown.mjs`)**: model outputs in email cards (`lib/card.mjs`) and web reply cards (`lib/webserver.mjs`) now render GFM tables (with header shading, zebra rows, borders, and column alignment), fenced code blocks, inline code, headings, bullet/numbered lists, blockquotes, bold/italic, and clickable `http(s)`/`mailto:` links — all with email-safe inline CSS and zero external dependencies.
- **XSS-safe**: raw HTML is always escaped and `javascript:` links are blocked.
- **Automated GitHub Releases**: `.github/workflows/publish.yml` now creates/updates the GitHub Release from `CHANGELOG.md` automatically after npm Trusted Publishing succeeds.

## 1.4.2 - cleaner README, 4-column card gallery, visual workflow diagram & sans-serif email font fix

- **README overhaul**: simplified layout with a visual `How it works` flow diagram (`docs/img/how-it-works.png`), a 4-column side-by-side card gallery (`Action Needed`, `Reply Card`, `Got it — Working!`, `Task Done`), and a compact 10-row `/pi-notify-smart` command cheatsheet.
- **Email font fix (`lib/card.mjs`)**: convert double quotes in `card.font` to single quotes inside the inline `style="..."` attribute so email clients render clean sans-serif instead of falling back to serif.
- **CI release workflow**: fixed shell quoting in the post-publish npm registry verification step.

## 1.4.1 - releases come from GitHub Actions, and the suite no longer needs a laptop

- **Default reminder cadence is now every 3 hours (`intervalMin: 180`, 5 emails = 15h), and cards stay replyable for 2 days (`ttlMinutes: 2880`).** Exhausting all reminders stops nagging without closing the card: replies still work until you reply directly inside Pi / Pi Web or the 2-day safety TTL expires.
- **Default Ongoing progress cadence is now 15 minutes (`firstMin: 15, everyMin: 15, maxCards: 4`).**
- **Cute animated card UI (English) for replies & reassurance:**
  - The web reply page (`/q/<id>`) and confirmation page (`/a/<id>`) now render as rounded English cards with an animated Pi Buddy mascot (waving on the reply card, typing with sparkles and bouncing dots on "Got it — working on it!").
  - Email **Got it — working on it!** receipt cards and **Still working** Ongoing cards now embed a cute animated cartoon mascot GIF (`lib/assets/mascot-working.gif`, CID-attached so it animates in Gmail, Apple Mail, and mobile clients).
  - Email cards surface a prominent **Open Reply Card** button right above the email-reply fallback.
- **Honest "Interrupted" detection (no more false alarms on long tools like `sleep 240`):** `runHaltedScan()` now checks the Pi session's 10s liveness stamp (`state.sessions[sid].ts`, grace 120s) in addition to the 60s turn heartbeat pulse, so a live Pi session running a long tool or command never triggers a false **Interrupted** alert.
- **`state.json` had no write discipline, and it was spamming you.** The reply server (reminder /
  Ongoing / Interrupted scans) and one short-lived `cli.mjs` per Pi session (heartbeat) both did a
  read-modify-write of the whole file. The scan saved the snapshot it had loaded *before* its SMTP
  send, erasing the heartbeat writes - including its own "this turn was already alerted" marker -
  so the same red **Interrupted** card was re-sent every 60 s (seen in production: the same
  `turnId` alerted for minutes on end). Writes are now serialized behind a bounded lock file with
  stale-lock takeover, merged per key on write (beats by freshest heartbeat, `sent` union,
  IMAP cursor = highest uid, live sessions = newest report), and written atomically (tmp + rename).
  The scans patch a single beat from a fresh read instead of saving an old snapshot. +11 tests,
  including two real subprocess writers.
- **Test suites were not hermetic**: they overrode only some `PI_NOTIFY_*` keys, so the rest fell
  back to *this machine's* store (pausing production for one minute broke `test/cards.test.mjs`).
  Every suite now starts from an empty env (`isolateStore()`) with its own paths; `test/serve`
  passes them explicitly.

- **Trusted publishing (`.github/workflows/publish.yml`)**: pushing a tag `v1.4.1` publishes
  `pi-notify-smart@1.4.1` to npm through OIDC - no npm token on any machine, provenance
  generated automatically. The job pins npm >= 11.5.1, checks the tag against
  `package.json`, runs the offline suite, runs the publish audit, then `npm publish`.
  Setup (once) and the exact trusted-publisher identity are in `docs/PUBLISHING.md`.
- **SMS credentials can be a reference now** (`sms.user` / `sms.pass` accept `file:` / `env:`
  like the mail passwords; `sendSms` resolves them before sending, a plain value still works).
  The Free Mobile key used to sit in `config.json` in clear text while SMTP/IMAP did not — both
  this checkout and the production store now keep it in a 0600 file (SMS stays disabled).
- **`bin` path fixed for `npm pkg fix`** (`"cli.mjs"`, no leading `./`).
- **The test suite is hermetic in a fresh clone**: `test/levels`, `test/paths`,
  `test/thread` and `test/timeline` used to copy the developer's **gitignored**
  `config.json` (real accounts, present only on this laptop) - a clean CI checkout failed
  with `ENOENT .../config.json`. They now use a committed fixture
  (`test/fixtures/config.base.json` + fake 0600 secret files, generated by
  `scripts/make-test-fixture.mjs`), and `test/paths` asserts no suite ever reads the
  developer config again. 458 -> 482 assertions, all green locally and in a scrubbed-env
  fresh clone.

## 1.4.0 - three card families, reassurance cards, a live status bar, and inline images

**Three card families** (one place decides colour/icon/subject - `lib/card.mjs`):
- ⚠️ **ACTION NEEDED** (crimson `#B4232A`): `decision`, `failure`, and the new `halted` alert - only these expect a reply.
- 🔔 **REMINDER** (slate-blue `#3F5C8C`): reminder resends (band `🔁 reminder n/max`), `ack` receipts and `progress` cards - information only, no reply expected.
- ✅ **DONE** (green `#2E7D52`): the task finished.

**Reassurance while you are away**:
- `ack`: one short "✓ Got it" receipt per recorded reply, quoting your words (skipped for duplicates/paused, throttled 45s).
- `progress`: while a turn keeps running, an "⏳ Ongoing" card after 8 min, then every 20 min, max 4 per turn - it quotes the reply that started the work, the elapsed time, the current step and the last steps. Heartbeat: `state.json beats[]` + `cli.mjs beat`, written fire-and-forget by the extension.
- `halted`: if a running turn stops heartbeating (4 min) or reports an error, exactly ONE loud-red "❗ Interrupted - go back to Pi" card per turn. A clean finish never triggers it.
- Reminder resends now render through the SAME card template (they used a plain HTML fragment).

**Pi Web live status bar** (`ctx.ui.setStatus("pi-notify-smart", …)`): while sending `🔔 pi-notify-smart · 📤 summarizing & sending…`; while waiting for your reply a compact countdown `⏳ waiting reply [██████░░░░] 18m/30m · next reminder 12m (1/5)` refreshed locally every 30 s; a 4 s `✓ reply received` then it clears. Never blocks Stop/turns.

**Inline verification images**: `notify images:[paths]` (MCP: same field) copies accepted files into the store under the card id, embeds them IN the email (CID) and on the card page (token-checked). Caps: 3 images / 1.5 MB each / 3 MB total - anything dropped is named with its reason on the card.

**One door for every switch**: `/pi-notify-smart ack|progress|halted|images [on|off|throttle N|first N|every N|max N|after N|mb N|mbtotal N|detect|default] [global|project|session]`; the settings page mirrors them and shows the effective values; `status` prints them too.

## 1.3.5 - fix 3-minute freeze after every turn / Stop

Found in production: after any turn ended (or when clicking Stop in pi-web), the session stayed busy
for 3 minutes and could not send new messages or stop immediately.

- `extensions/pi-notify-timeline.mjs`: `cli()` spawned `cli.mjs timeline turn -` without capturing
  the child handle or writing/closing `stdin`, so the child hung waiting for EOF until the 180s
  timeout killed it — and `agent_settled` awaited it. Fixed by writing `p.stdin.end(stdin)` with a
  30s default timeout, and making `session_start`, `agent_settled`, and `session_before_fork`
  fire-and-forget so timeline recording never blocks the UI or Stop.

## 1.3.4 - a command to tidy repeats recorded before the guard

1.3.3 stopped *new* repeats from being fed to the agent, but the replies a card already had stay pending,
so a card with 20 identical replies still wakes the agent 20 times, one per turn.

- `lib/inbox.mjs`: `dedupeReplies({ dryRun })` - walks every thread in reply order and marks each exact
  repeat of an earlier reply `duplicate: true`. Nothing is deleted: the card page still shows every line.
- `/pi-notify-smart thread dedupe [dry]` (CLI: `cli.mjs thread dedupe [--dry]`) runs it and reports
  how many were marked out of how many replies. Idempotent.

## 1.3.3 — a tapped button must not impersonate a requirement

Found in production: one card received **20 identical email replies** and each one woke the agent.
The cards themselves were the cause - the one-click button and the prefilled `mailto:` body carried
`"Confirm: continue with the plan from your last turn."`, a sentence that reads like an instruction.
The thread cap (`notify.thread.maxAppends: 20`) is what finally stopped it.

- **Neutral canned text by default**: `email.autoReplyText` is now `"Yes — continue as planned."` and
  `email.continueReplyText` `"Additional requirement: "`. Both ship in code (not only in
  `config.example.json`), and the answer page uses the configured value instead of its own sentence.
- **A repeat on the same thread is recorded, never handed to the agent** (`notify.thread.dropRepeats`,
  default true): identical words on one card (spacing/case ignored) are stored with `duplicate: true`,
  shown on the human page as `↻ duplicate (ignored)`, and excluded from every reply feed. A mail client
  that resends, or a button tapped five times, cannot inject five turns.
- `scripts/production-smoke.py`: `--dry` no longer asserts writes it skipped, and the installed CLI is
  auto-detected (npm or git or the dev tree).

## 1.3.2 - 2026-12-04

- **One store, no matter how you call it** (lib/store.mjs): every path is resolved in ONE place,
  `PI_NOTIFY_*` > **store pointer** > package folder. A process that starts *without* the variables
  (a plain terminal, a dev server, a different harness) used to silently create a second store
  inside the npm package folder - now it follows the pointer written by the service, so slash
  settings, the web page and the systemd service stay the same data.
- **The pointer cannot be poisoned by a sandbox**: a store inside a temp folder (a test run, a
  throwaway instance) refuses to write the machine-wide pointer, and a pointer entry that points into a
  temp folder or at a folder that no longer exists is ignored (derived from the store root instead).
  An isolated run that wants its own pointer declares it with `PI_NOTIFY_STORE_POINTER`.
- **`/pi-notify-smart store where`** prints where the data actually lives and how it was found
  (`env` / `pointer` / `package`). `/pi-notify-smart store migrate [old-folder] [--force]` copies a
  store created in the wrong place into the configured one (config, inbox, state, timeline, cards,
  secrets), refuses to overwrite unless `--force`, and writes the pointer afterwards.
  CLI: `pi-notify-smart store where|pointer|migrate`.
- **A dead mailbox can no longer hang anything**: SMTP and IMAP connects are bounded by
  `email.connectTimeoutMs` (default 20s, `PI_NOTIFY_MAIL_TIMEOUT_MS`), and a send is additionally
  bounded as a whole. `prefs test` used to sit for ~90s against an unreachable mailbox.
- **`setup` no longer dies on its own built-in test**: if that test cannot deliver, the wizard still
  prints the full "setup done" summary and says plainly that the mailbox did not answer. `test`
  likewise reports "the mailbox did not answer in 90s" instead of `Command failed: ...`.
- The one-shot CLI exits as soon as its output is flushed, instead of waiting for a lingering socket.
- New offline suite `test/store.test.mjs` (26 assertions): pointer precedence, pointer refusal when
  the store was not chosen on purpose, 0600 pointer with paths only, migrate (copy not move,
  no-clobber, `--force`, migrate-onto-itself), and the bounded mail timeout.

## 1.3.1 - 2026-12-04

- **Set up once, not per session**: `/pi-notify-smart setup` now writes the **global default**
  (sending mailbox, SMTP/IMAP rights, receivers) instead of a session rule. `--session` or
  `--project <name>` still scope the wizard elsewhere. Nothing else has to be configured per session
  or per project.
- **Add / remove receivers at any level**: `/pi-notify-smart add <emails>`, `add project <emails>`,
  `add-receiver global <emails>`, `remove <email>`, `remove-receiver global <email>` (aliases
  `add-receiver` / `remove-receiver`). The slash menu completes the level word. Anything typed inside a
  session remains session-scoped unless a level (`global` / `project` / `session`) is named.
- **`pi-notify-smart prefs add|remove --level global|project|session`** documented in README and
  `docs/SETUP-GUIDE.md` with the "configure once globally, then add/remove receivers" model.
- **One door: no CLI required any more.** `/pi-notify-smart` now covers everything a human ever does —
  `status · setup · add · remove · stop · unset · auto · reminder · set-sender · accounts · forget ·
  test [email|sms|both] · pending · thread · close · ttl · pause · resume · timeline · web · service`.
  New verbs: `pause|resume` (stops every automatic notification, from any entry point), `ttl <minutes>`,
  `forget <name|address>` (deletes an account **and** its 0600 secret files and detaches the levels that
  used it), `pending`, `web` (page links), `timeline status|index|show`, `service status|logs|start|
  stop|restart`, `test sms|both`. `cli.mjs` remains the internal driver for `serve`/`mcp` and debugging.
- **`setup` is the whole configuration, in the slash command**: it asks the **scope**
  (global by default, `setup project` / `setup session` / `--project <name>` to choose) and then walks
  through sender, SMTP/IMAP rights, receivers, **reminders** and intensity — all written on that one
  level, with the effective values shown before you answer. `PI_NOTIFY_SETUP_QUIET=1` skips the scope
  question for scripts. No config file, no terminal, no restart.
- **`reminder`: the nagging policy becomes a setting**, per level like everything else:
  `/pi-notify-smart reminder <n> [every <min>] [off|on|default] [global|project|session]`,
  `pi-notify-smart prefs reminder --level global --max 2 --every 20`, and a **Set reminders** field plus a
  `reminders` column on the settings page. `0` = never remind; writing a number at a level turns them on
  for that level. Resolution: session > project > global > `notify.reminder`. `prefs status` and
  `/pi-notify-smart status` print the effective policy and where it comes from.
- **Fix `thread close <qid>`**: a bare card id was swallowed by the `thread show` branch and closed
  nothing, so the reminder emails kept going for a card nobody would answer. `thread close` with neither
  an id nor `--session`/`--project` now says so instead of staying silent.


- **Test layer, deterministic witnesses** (not shipped in the package): the browser pass no longer trusts toasts or transcript text. Commands that change state (`pause` / `resume` / `ttl` / `timeline index`) are asserted on their effect inside the agent container — the pause flag file, `web.ttlMinutes` in the config store, the rebuilt timeline index. An input counts as submitted only when the composer is really cleared (Escape before Enter, so a slash-completion popup cannot swallow it), retried up to 3 times. The intermittent UI-timing false reds are gone.
## 1.3.0 - 2026-12-04

- **Rename**: the package, the slash command, the bin, the MCP server and its tools are now
  `pi-notify-smart` / `psmart_*`. `/notify` stays as a **deprecated alias** for one release
  (`PI_NOTIFY_ALIAS=0` removes it). Environment variables keep the `PI_NOTIFY_*` names.
- **A card is a thread**: reply #1 answers, replies #2+ **append** requirements to the same task
  ("extend, do not restart"). Thread stays open `web.ttlMinutes` (now 120, refreshed by each reply),
  closes on `#close` / `#stop` / `#end`, on the web **Close** button, or with
  `pi-notify-smart thread close`. `thread list | show | close` on the CLI. maxAppends guard (20).
- **Reminders**: answered threads are never treated as unanswered; every reminder shows the reply
  count and carries a way to close the card.
- **`/pi-notify-smart setup`**: three-question guided setup (sending mailbox, SMTP/IMAP app password,
  receivers), same store as the settings page and the CLI. `--pass-file` for UIs without dialogs.
- **Timeline** (`/timeline`, `pi-notify-smart timeline …`, `extensions/pi-notify-timeline.mjs`): every
  Pi session indexed as turn cards (ask, tools, files, duration, tokens, branch lanes) with the
  notification cards attached; summaries written by Pi's own model and cached by content hash.
- **Fix `serve` + IMAP**: the reply poll follows the ROUTING (any level/account declaring a mailbox
  enables it). Previously only the legacy `email.imap.enabled` flag started it, so a mailbox configured
  through `set-sender`/`setup` was never polled and human replies never arrived.
- **Fix IMAP reliability**: candidates come from `ALL` + local filtering instead of a `SUBJECT` search
  (some servers never match `Re: … #pn:xyz`); the first poll no longer discards replies that arrived
  before it; unrelated mail is no longer marked `\Seen`.
- **Fix delivery switch**: saving an account with real SMTP rights sets `email.enabled`.
- **New**: `pi-notify-smart mcp` (MCP over stdio through the package bin), `--insecure-tls` for
  self-signed LAN/test servers, email subjects `[pi-notify-smart]`.
- **Testing**: 8 offline suites (212 assertions) + a Docker laboratory that runs a real SMTP+IMAP
  server, an isolated Pi + pi-web and 30 end-to-end checks, plus 10 Playwright checks driving pi-web
  as a human does (`docker/e2e/`, `docs/TESTING.md`).
- Docs: short README quickstart, `docs/SETUP-GUIDE.md` (mailboxes, app passwords, secret refs),
  `docs/TESTING.md` (the requirement -> check map), synthetic screenshots in `docs/img/`.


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
