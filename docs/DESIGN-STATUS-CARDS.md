# Design: Status Cards, Heartbeat Monitoring & Pi Web Status Bar

This document specifies the design for three new outbound card kinds (`ack`, `progress`, `halted`), a card-based reminder band, turn heartbeat tracking, per-level configuration and slash commands, settings UI switches, and the Pi Web native status bar for **pi-notify-smart**.

---

## 1. Findings (Current Codebase)

### 1.1 Card Kinds and Rendering (`lib/card.mjs`)
- `normalize(verdict, input)` (`lib/card.mjs:87-93`) recognizes only **three** kinds: `"failure"` (`input.status === "failed"`), `"decision"` (`verdict?.needs_human || input.status === "needs_decision"`), and `"done"` (default).
- `KIND_ICON` (`lib/card.mjs:71`) maps `{ done: "✅", decision: "⚠️", failure: "❌" }`.
- `LABELS.zh` and `LABELS.en` (`lib/card.mjs:6-64`) hold localized titles, section headings, footer copy, and subject labels (`subjDone`, `subjDecision`, `subjFailure`, `subjReminder`).
- `htmlCard(c, cfg)` (`lib/card.mjs:198-245`) re-coerces `c.kind` to `decision | failure | done` (`:200`) and selects inline palette colors (`accent`, `soft`, `line` at `:201-203`). Its footer currently prints `pi-notify · ...` (`:242`) rather than `pi-notify-smart`.
- `mailtoReply({ to, subject, body })` (`lib/card.mjs:187-191`) prefixes `Re:` if absent.
- `renderCardImage(c, cfg)` (`lib/card.mjs:247-290`) writes HTML to `CARDS_DIR` and renders a PNG via Playwright with headless Chrome fallback.

### 1.2 Build-and-Send Pipeline (`lib/core.mjs`, `lib/notify.mjs`)
- Main entry point: `runNotify(input, opts)` (`lib/core.mjs:30`) normalizes the card, creates/refreshes the inbox question (`core.mjs:100-133`), builds the subject (`core.mjs:140-143`: `` `[pi-notify-smart] ${icon} ${kindLabel} · ${card.project}${tag}` `` where `tag` is `#pn:${q.id}`), renders HTML (`core.mjs:161`) and optional PNG (`core.mjs:155`), and sends via `sendEmail({ subject, html, pngPath, text }, cfg, route)` (`core.mjs:207`).
- `askHuman(input, opts)` (`lib/core.mjs:284-290`) wraps `runNotify` with `status: "needs_decision"`.
- Send primitives in `lib/notify.mjs`: `sendSms(text, cfg)` (`:5`) and `sendEmail({ subject, html, pngPath, text }, cfg, route)` (`:33`, nodemailer transport `:48-57`, timeout race `:61-70`, PNG attachment `cid:piCard` `:66`).
- Pre-send guards: dedupe (`core.mjs:175-176`, `notify.mjs:78-90`), per-session email cooldown (`core.mjs:183-190`), and open-question refresh-without-resend (`core.mjs:194-197`).
- Links block (`core.mjs:117-123`) uses `lib/inbox.mjs:283-297` (`questionLink`, `threadLink`, `closeLink`, `optionLink`) and downgrades to a single `pageLink` in email (`core.mjs:158-160`, `card.mjs:239`).

### 1.3 Reminder Resends Today (`lib/core.mjs:312-376`)
- `runReminders({ sessionId, project })` iterates `pendingQuestions()` (`:321`), skips questions with `replyCount > 0` (`:322`), resolves per-level policy via `resolveReminder(cfg, q0.project, q0.sessionId || null)` (`:326`), checks `sentCount >= maxTotal` (`:332`) and `Date.now() - (q0.lastMailAt || q0.created) < intervalMs` (`:333`).
- Reminder counter: `emailsSent` starts at `0` (`lib/inbox.mjs:90`, `lastMailAt: null` at `:91`), increments on the first card email (`core.mjs:221-228`), and is read as `sentCount = q0.emailsSent ?? 1` (`:331`) with display `n/maxTotal` (`n = sentCount + 1`, `:336-338`).
- Subject: `` `[pi-notify-smart] 🔁 ${L.subjReminder} ${n}/${maxTotal} · ${q0.project} #pn:${q0.id}` `` (`:338`).
- **Not a card**: `runReminders` hand-rolls a plain Arial `<div>` (`:353-361`) and plain text (`:339-352`), bypassing `normalize()`, `htmlCard()`, and `renderCardImage()` completely. Its footer also prints `pi-notify` (`:361`).
- Bookkeeping: `updateQuestion(q0.id, { lastMailAt: Date.now(), ...(mail.ok ? { emailsSent: n, reminderMailMsgId } : {}) })` (`:364`) backs off on failure without consuming a slot.

### 1.4 Reply Recording (`lib/inbox.mjs`, `lib/imap.mjs`, `lib/webserver.mjs`, `cli.mjs`)
- `recordReply(id, token, answer, source)` (`lib/inbox.mjs:120-163`) is **synchronous**. It validates token/expiry/closed/maxAppends, marks exact repeats on `seq > 1` with `duplicate: true` (`:131, 142`), updates `q.answered`, `q.replyCount`, `q.lastReplyAt`, `q.expires`, and writes `inbox.json`.
- `isPaused()` (`lib/inbox.mjs:24-26`) checks `PAUSE_PATH`.
- Three call sites record replies:
  1. IMAP poller: `lib/imap.mjs:195` (`source = "email"`).
  2. Web reply form / one-click action: `lib/webserver.mjs:495` (`source = "web"`).
  3. CLI manual reply: `cli.mjs:684` (`source = "cli"`).
- `q.route` (`lib/inbox.mjs:98`) records `{ scope, to, from, account, imapKey }` at creation time and is immutable (`updateQuestion` strips `patch.route` at `lib/inbox.mjs:66`).

### 1.5 Periodic Scan Loops & `state.json` (`cli.mjs`, `lib/config.mjs`, `lib/store.mjs`)
- `cli.mjs` `case "serve"` (`cli.mjs:154-203`) starts the HTTP server (`ensureServer(cfg, true)`) and runs two intervals:
  - **Loop A (IMAP poll)** (`cli.mjs:163-181`): `pollSec = max(15, cfg.email.imap.pollSec || 60)`, calls `pollEmailReplies(loadConfig())`.
  - **Loop B (reminder scan)** (`cli.mjs:184-197`): calls `runReminders({})` immediately and then every **5 minutes** (`300_000` ms, `:195`).
- `STATE_PATH` (`lib/store.mjs:84`, re-exported `lib/config.mjs:15-17`) is accessed via `loadState()` (`lib/config.mjs:161-166`) and `saveState(state)` (`lib/config.mjs:169-174`).
- Current `state.json` keys: `sent` (`lib/notify.mjs:9,25,82,88-90`), `mailBySession` (`lib/core.mjs:183-212`), `imapCursor` (`lib/imap.mjs:148,201`), `sessions` (written by `cli.mjs:652-657` on every 10s `replies --session` poll, read by `cli.mjs:635-643` and `lib/webserver.mjs:322`). There is no `beats` key today.

### 1.6 Per-Level Preferences & Settings UI (`lib/config.mjs`, `lib/routes.mjs`, `cli.mjs`, `lib/webserver.mjs`)
- `DEFAULTS` (`lib/config.mjs:19-105`) defines `email.sessions`, `email.projects`, `email.global` (`:57-60`) and `notify.reminder` (`:73`).
- `lib/routes.mjs` resolves per-level settings via a `["session", "project", "global"]` first-match-wins chain:
  - `resolveAuto` / `setAuto` (`lib/routes.mjs:155-214`).
  - `resolveReminder` / `setReminder` (`lib/routes.mjs:222-300`).
  - `resolveRoute` (`lib/routes.mjs:373+`) and `statusFor` (`lib/routes.mjs:742-763`).
- `cli.mjs` `case "prefs"` (`cli.mjs:236-390`) dispatches `prefs auto`, `prefs reminder`, etc., with `--level session|project|global --key <k>`.
- `lib/webserver.mjs` `/settings` (`lib/webserver.mjs:236-435`) renders tables and POST forms for global/project/session routing, accounts, and test sends.

### 1.7 Extension Turn Lifecycle (`extensions/pi-notify-auto.mjs`)
- Factory keeps local per-session state (`run`, `cwd`, `sid`, `notifyState`, `:190-196`). Returns early if `PI_NOTIFY_NESTED === "1"` (`:235-239`).
- Lifecycle hooks:
  - `session_start` (`:245`): captures `cwd`/`sid`, calls `refreshStatus()`.
  - `agent_start` (`:253`): resets `run = { t0: Date.now(), toolCalls: 0, messages: [] }`.
  - `input` (`:260`): on direct human input (`source !== "extension"`), fire-and-forgets `cli close --session <sid>`.
  - `tool_call` (`:269`): increments `run.toolCalls`, detects `subagent`/`workflow` delegation.
  - `agent_end` (`:276`): captures `event.messages`.
  - `agent_settled` (`:341-405`): checks intensity gate, builds `digest(run)`, fire-and-forgets `cli notify`. Note line `:397` currently uses `"pi-notify: decision required -> ..."` instead of `"pi-notify-smart: ..."`.
- Background timer (`:281-338`): every 10s calls `cli replies --session <sid>` to inject human replies; every 6th tick (~60s) calls `cli remind --session <sid>`.
- Slash command `/pi-notify-smart` (`:419+`): parses subcommands and level flags via `levelFromFlags` (`:409-417`) and shells out to `cli.mjs prefs ...`.
- `ctx.ui.setStatus` is not used anywhere yet.

---

## 2. Design

### 2.1 Card Kinds & Reminder Band (`lib/card.mjs`, `lib/core.mjs`)

All outbound status notifications share `htmlCard(c, cfg)` and `renderCardImage(c, cfg)` in `lib/card.mjs`. No new template engine or external dependency is introduced.

#### Card Kinds Palette & Semantics

| Kind | Accent | Soft BG | Border Line | Icon | Title (`en` / `zh`) | Reply Box / `#pn:` Tag |
|---|---|---|---|---|---|---|
| `done` (existing) | `#059669` | `#ecfdf5` | `#a7f3d0` | `✅` | `Task done` / `任务完成` | Optional (`replyTag`) |
| `decision` (existing) | `#d97706` | `#fff7ed` | `#fed7aa` | `⚠️` | `Your decision needed` / `需要你决定` | Yes (`mailto` + `#pn:`) |
| `failure` (existing) | `#dc2626` | `#fef2f2` | `#fecaca` | `❌` | `Task failed` / `任务失败` | Optional (`replyTag`) |
| **`ack`** (new) | `#0284c7` | `#f0f9ff` | `#bae6fd` | `📬` | `Got it` / `已收到回复` | **No** (never chains) |
| **`progress`** (new) | `#4f46e5` | `#eef2ff` | `#c7d2fe` | `⏳` | `Ongoing` / `任务进行中` | **No** (status only) |
| **`halted`** (new) | `#dc2626` | `#fef2f2` | `#fecaca` | `🚨` | `Interrupted — go back to Pi!` / `任务中断 — 请回到 Pi` | **No** (directs to Pi URL) |

#### Content Rules per New Kind
1. **`ack` (Receipt)**:
   - Subject: `[pi-notify-smart] 📬 Got it · <project> (<q.id>)` (deliberately **omits** `#pn:<id>` so mail loops/auto-responders never re-enter `recordReply`).
   - Body: quotes the human's reply verbatim (truncated at 400 chars with `…`), displays card id (`q.id`), project, and timestamp, and explicitly states *"No reply is needed."* (`footInfo`).
   - Plain-text fallback matches the same fields.
2. **`progress` ("Ongoing")**:
   - Subject: `[pi-notify-smart] ⏳ Ongoing (<elapsed>) · <project>` (no `#pn:` tag).
   - Body: shows elapsed time (`<N>m`), current step, the last few recorded steps (up to 5, newest last), and quotes the human reply that triggered the turn (`triggerReply`, truncated at 400 chars) when present.
   - Footer: `pi-notify-smart · information only` (no reply needed).
3. **`halted` ("Interrupted - go back to Pi")**:
   - Subject: `[pi-notify-smart] 🚨 Interrupted! Go back to Pi · <project>` (always contains `!`).
   - Body: loud red header and callout box naming the last step, elapsed time since turn start (and idle duration since last beat or explicit error message), telling the human to return to the Pi interface, and displaying the clickable base URL (`baseUrl(cfg)`).
   - Footer: `pi-notify-smart · action needed in Pi`.
4. **Reminder Band (`c.reminder = { n, maxTotal, closeUrl, closeKeywords }`)**:
   - `runReminders()` (`lib/core.mjs:312-376`) stops hand-rolling HTML and instead builds a card object from `q0` (preserving `q0.kind || "decision"`, `q0.project`, `q0.question`, `q0.note`, `replyTag: "#pn:" + q0.id`, `mailto`, `pageLink`) with `c.reminder = { n, maxTotal, closeUrl, closeKeywords }`.
   - When `c.reminder` is present, `htmlCard()` renders a prominent reminder band directly below the project strip:
     - Shows `🔁 Reminder <n>/<maxTotal>` and a compact link to close the card & stop reminders (`closeUrl`) plus the reply close keywords (`#close`, etc.).
   - Subject stays `[pi-notify-smart] 🔁 Reminder <n>/<maxTotal> · <project> #pn:<id>` so `lib/imap.mjs:171` continues to match replies identically.
   - `emailsSent` increment and backoff-on-failure behavior remain unchanged.
5. **Footer Branding**:
   - `lib/card.mjs:242` changes from `pi-notify · ...` to `pi-notify-smart · ...` across all card kinds.

---

### 2.2 Configuration Keys & Per-Level Resolution (`lib/config.mjs`, `lib/routes.mjs`)

Added under `DEFAULTS.notify` in `lib/config.mjs`:

```js
notify: {
  // ...existing keys...
  ack:      { enabled: true, throttleSec: 45 },
  progress: { enabled: true, firstMin: 8, everyMin: 20, maxCards: 4 },
  halted:   { enabled: true, afterMin: 4 },
}
```

#### Per-Level Storage & Precedence
Stored in `config.json` inside the exact same level bags as `auto` and `reminder`:
- `email.sessions[sessionId].{ack, progress, halted}`
- `email.projects[project].{ack, progress, halted}`
- `email.global.{ack, progress, halted}`

Resolution order is always **`session > project > global > default`** (first level where the key is defined wins, matching `resolveAuto` and `resolveReminder` in `lib/routes.mjs`).

#### Resolvers, Setters & Clamping (`lib/routes.mjs`)

| Setting | Resolver / Setter | Clamping Limits | Returned Shape |
|---|---|---|---|
| `ack` | `resolveAck(cfg, project, sessionId)` / `setAck(cfgFile, level, key, patch)` | `throttleSec`: `0..3600` | `{ enabled, throttleSec, source }` |
| `progress` | `resolveProgress(cfg, project, sessionId)` / `setProgress(cfgFile, level, key, patch)` | `firstMin`: `1..240`, `everyMin`: `1..240`, `maxCards`: `0..20` | `{ enabled, firstMin, everyMin, maxCards, source }` |
| `halted` | `resolveHalted(cfg, project, sessionId)` / `setHalted(cfgFile, level, key, patch)` | `afterMin`: `1..120` | `{ enabled, afterMin, source }` |

- Passing `patch = null | "unset" | "default"` deletes the override at that level so resolution falls back to the next level.
- `statusFor(cfg, { project, sessionId, cwd })` (`lib/routes.mjs:742`) includes `ack`, `progress`, and `halted` in its returned status object.

---

### 2.3 Receipt (`ack`) Flow

- Helper `sendAckForReply(questionId, reply)` lives in `lib/core.mjs` (keeping `lib/inbox.mjs` synchronous and dependency-free).
- Called non-fatally right after `recordReply()` returns `{ ok: true, reply }` at all three reply entry points:
  - `lib/imap.mjs:195` (email replies)
  - `lib/webserver.mjs:495` (web replies)
  - `cli.mjs:684` (CLI replies)
- **Skip conditions** (checked in order):
  1. `reply.duplicate === true`
  2. `isPaused()` is true
  3. `!cfg.email.enabled`
  4. `!ackCfg.enabled` (resolved via `resolveAck(cfg, q.project, q.sessionId)`)
  5. `Date.now() - (q.lastAckAt || 0) < ackCfg.throttleSec * 1000`
  6. No valid receivers/sender on the card's route
- **Route fidelity**: resolves SMTP credentials/sender using `resolveRoute(cfg, q.project, q.sessionId)` and, when `q.route?.to?.length` is present, sends to the exact `q.route.to` receivers (and `q.route.from` / `q.route.account` if still configured) so the receipt always reaches the same destination as the original card.
- On successful send: `updateQuestion(q.id, { lastAckAt: Date.now() })`.

---

### 2.4 Heartbeat Shape, CLI Mode & Extension Hooks

#### `state.json` Shape (`beats[sessionId]`)
```json
{
  "beats": {
    "<sessionId>": {
      "turnId": "t1730000000000a1b2",
      "startedAt": 1730000000000,
      "at": 1730000045000,
      "step": "bash: npm test",
      "project": "pi-notify-smart",
      "running": true,
      "steps": [
        { "at": 1730000010000, "step": "read: lib/core.mjs" },
        { "at": 1730000045000, "step": "bash: npm test" }
      ],
      "triggerReply": "Yes — continue as planned.",
      "progressSent": 0,
      "lastProgressAt": null,
      "haltedSentTurnId": null,
      "error": null
    }
  }
}
```
- The six contract fields (`turnId`, `startedAt`, `at`, `step`, `project`, `running`) are top-level on `beats[sessionId]`.
- `steps` is a ring buffer capped at the last 5 distinct/recent steps for rendering the `progress` card.
- `triggerReply` holds the human reply that initiated the turn (if injected by the extension), truncated to 400 chars.
- `progressSent`, `lastProgressAt`, `haltedSentTurnId`, and `error` hold per-turn scan bookkeeping so restarts of `serve` never lose cadence or dedupe state.

#### `cli.mjs beat` Mode
```
node cli.mjs beat --session <sid> [--project <name>] [--turn <turnId>] [--step <text>] [--start | --end] [--reply <text>] [--error <msg>]
```
- `--start`: opens a turn for `sessionId`. Sets `running = true`, `turnId` (generated if omitted), `startedAt = now`, `at = now`, `step = flags.step || "started"`, `steps = []`, `project`, `triggerReply = flags.reply || null`, `progressSent = 0`, `lastProgressAt = null`, `error = null`.
- `--step <text>`: refreshes `at = now`, updates `step`, pushes `{ at: now, step }` onto `steps` (trimmed to last 5). If `turnId` matches (or no beat exists yet and `--turn` is provided), keeps `running = true`.
- `--end`: closes the turn (`running = false`, `at = now`). Does not delete the record immediately so `haltedSentTurnId` and normal-close state remain observable; stale closed beats older than 24h are pruned on write.
- `--error <msg>`: records `error = String(msg).slice(0, 400)` and `at = now` so the next scan (or immediate handler) sends one `halted` card for that `turnId`.

#### Extension Wiring (`extensions/pi-notify-auto.mjs`)
All `cli beat` calls are **strictly fire-and-forget** (`void cli(...).catch(() => {})`), never blocking hooks or Stop:
- `agent_start`: generates `turnId = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)`, attaches it to `run`, and spawns `cli beat --session <sid> --project <proj> --turn <turnId> --start` (passing `--reply <lastInjectedReply>` if this turn was triggered by a human reply injection, then clearing `lastInjectedReply`).
- `tool_call`: formats a compact summary of the tool call (e.g. `bash: npm test`, `read: lib/core.mjs`, `edit: cli.mjs`, max 120 chars). Throttled to at most once every 5s per turn (unless the tool name changes) to avoid spawning a subprocess on rapid tool bursts, then spawns `cli beat --session <sid> --project <proj> --turn <turnId> --step <summary>`.
- `agent_settled` & `session_shutdown`: spawns `cli beat --session <sid> --project <proj> --turn <turnId> --end`. Because `agent_settled` always closes the beat on normal completion, a normally completed turn can never trigger a `halted` card.

---

### 2.5 Periodic Scan Rules (`lib/core.mjs` `runBeatScan()`, `cli.mjs serve`)

`cli.mjs` `case "serve"` adds a 60-second scan loop (`setInterval(beatScan, 60_000)` + immediate run) calling `runBeatScan({ now })` in `lib/core.mjs`. The 60s cadence ensures `halted.afterMin = 4` is detected within ~1 minute instead of waiting for the 5-minute reminder loop.

For each `[sessionId, beat]` in `loadState().beats`:
1. **Global gates**: if `isPaused()` or `!cfg.email.enabled`, return early.
2. **Route gate**: resolve `route = resolveRoute(cfg, beat.project, sessionId)`; if `!route.notify`, skip.
3. **Halted check (evaluated BEFORE progress — escalate-instead-of-repeat)**:
   - Resolve `H = resolveHalted(cfg, beat.project, sessionId)`.
   - Stale condition: `beat.running === true && (now - beat.at) >= H.afterMin * 60_000`.
   - Explicit error condition: `Boolean(beat.error)`.
   - If `H.enabled && (stale || explicitError)`:
     - **Per-turn dedupe**: if `beat.haltedSentTurnId === beat.turnId`, skip (already sent once for this turn).
     - Send ONE `halted` card with `beat.step`, elapsed time (`now - beat.startedAt`), idle time (`now - beat.at`) or `beat.error`, and `baseUrl(cfg)`.
     - On send success: set `beat.haltedSentTurnId = beat.turnId` and save state.
     - Skip progress check for this beat (never send `progress` on a stalled/halted turn).
4. **Progress check**:
   - Only if `beat.running === true` and `beat.haltedSentTurnId !== beat.turnId`.
   - Resolve `P = resolveProgress(cfg, beat.project, sessionId)`.
   - Skip if `!P.enabled || P.maxCards <= 0`.
   - **Cap**: skip if `(beat.progressSent || 0) >= P.maxCards`.
   - **First delay**: if `(beat.progressSent || 0) === 0`, require `(now - beat.startedAt) >= P.firstMin * 60_000`.
   - **Cadence**: if `(beat.progressSent || 0) >= 1`, require `(now - (beat.lastProgressAt || 0)) >= P.everyMin * 60_000`.
   - Send ONE `progress` card with `beat.triggerReply`, elapsed time, `beat.step`, and `beat.steps`.
   - On send success: `beat.progressSent = (beat.progressSent || 0) + 1`, `beat.lastProgressAt = now`, save state.
5. **Closed beat**: when `beat.running === false` and `!beat.error`, neither `progress` nor `halted` is ever sent.

---

### 2.6 Pi Web Native Status Bar (`ctx.ui.setStatus("pi-notify-smart", text)`)

#### Pure Formatter (`lib/status-bar.mjs`, exported as `formatStatusBar`)
A pure, zero-dependency helper `formatStatusBar(state, now = Date.now())` computes the exact status bar string (or `undefined` to clear), allowing direct unit testing without a Pi runtime:

- **Naming & icon invariant**: every non-empty string begins with `🔔 pi-notify-smart · ` (never shortened to `pi-notify`).
- **State 1 — Idle / closed / expired**:
  - `state == null` or `state.phase === "idle"` or (`state.phase === "waiting"` and `state.expiresAt && now >= state.expiresAt`) → returns `undefined`.
- **State 2 — Sending**:
  - `state.phase === "sending"` → `"🔔 pi-notify-smart · 📤 summarizing & sending…"`.
- **State 3 — Waiting for human reply**:
  - `state.phase === "waiting"`:
    - When reminders are enabled and remaining (`state.reminderEnabled && state.maxTotal > 1 && state.emailsSent < state.maxTotal && state.intervalMin > 0`):
      - `intervalMs = state.intervalMin * 60_000`
      - `sinceMs = Math.max(0, now - (state.lastMailAt || state.createdAt || now))`
      - `elapsedMin = Math.min(state.intervalMin, Math.floor(sinceMs / 60_000))`
      - `remMin = Math.max(0, state.intervalMin - elapsedMin)`
      - `filled = Math.max(0, Math.min(10, Math.round((sinceMs / intervalMs) * 10)))`
      - `bar = "█".repeat(filled) + "░".repeat(10 - filled)`
      - Returns: `` `🔔 pi-notify-smart · ⏳ waiting reply [${bar}] ${elapsedMin}m/${state.intervalMin}m · next reminder ${remMin}m (${state.emailsSent}/${state.maxTotal})` ``
      - Example: `"🔔 pi-notify-smart · ⏳ waiting reply [██████░░░░] 18m/30m · next reminder 12m (1/5)"`
    - When reminders are disabled or exhausted (`!state.reminderEnabled || state.maxTotal <= 1 || state.emailsSent >= state.maxTotal`):
      - `elapsedMin = Math.max(0, Math.floor((now - (state.createdAt || now)) / 60_000))`
      - Returns: `` `🔔 pi-notify-smart · ⏳ waiting reply (${elapsedMin}m elapsed)` ``
- **State 4 — Reply received**:
  - `state.phase === "replied"` → `"🔔 pi-notify-smart · ✅ reply received"`.

#### Extension Integration (`extensions/pi-notify-auto.mjs`)
- Guards every call with `if (typeof lastCtx?.ui?.setStatus === "function") lastCtx.ui.setStatus("pi-notify-smart", text)`.
- **Sending**: right before spawning `cli notify` in `agent_settled`, sets `barState = { phase: "sending" }` and renders immediately.
- **After `cli notify` returns**: if a question card was created/open (`res.question_id`), caches `{ phase: "waiting", questionId, createdAt, lastMailAt, emailsSent, maxTotal, intervalMin, reminderEnabled, expiresAt }` from the response + `notifyState.reminder` and renders immediately; otherwise clears (`barState = null`).
- **Local 30s refresh timer**: `setInterval(renderBar, 30_000)` (`unref()`'d) recomputes `formatStatusBar(barState, Date.now())` purely from cached timestamps — **zero extra CLI spawns per tick**.
- **Sync on existing events**:
  - `cli remind` (existing 60s tick): updates cached `emailsSent` / `lastMailAt` if a reminder was sent.
  - `cli replies` (existing 10s tick): when a reply is injected, sets `barState = { phase: "replied" }`, renders immediately, and schedules a 4s timer (`4_000` ms) to clear (`barState = null`, `setStatus("pi-notify-smart", undefined)`).
  - `input` hook (`cli close --session`) and `/pi-notify-smart close`: clears `barState` immediately.
  - `session_shutdown`: clears timer and status bar.
- Also fixes the existing `"pi-notify: decision required -> ..."` string at `extensions/pi-notify-auto.mjs:397` to `"pi-notify-smart: decision required -> ..."`.

---

### 2.7 Slash Commands (`/pi-notify-smart`) & Settings Page (`/settings`)

#### Slash Commands (only `/pi-notify-smart` may modify these settings)
All three new subcommands support `--level session|project|global` (as well as the existing positional shorthand handled by `levelFromFlags` in `extensions/pi-notify-auto.mjs:409-417`):

- `/pi-notify-smart ack [on|off|throttle N|unset] [--level session|project|global]`
- `/pi-notify-smart progress [on|off|first N|every N|max N|unset] [--level session|project|global]`
- `/pi-notify-smart halted [on|off|after N|unset] [--level session|project|global]`

Each delegates to `cli.mjs prefs ack|progress|halted [--level <lvl>] [--key <k>] [--on|--off|--unset] [--throttle N|--first N|--every N|--max N|--after N]`.

- `/pi-notify-smart status` prints three additional lines showing effective settings and resolution source:
  - `ack: on (throttle 45s, rule from default)` / `off (rule from session)`
  - `progress: on (first 8m, every 20m, max 4, rule from default)` / `off (rule from project)`
  - `halted: on (after 4m, rule from default)` / `off (rule from global)`
- `getArgumentCompletions` adds `"ack"`, `"progress"`, and `"halted"` with second-word completions (`on`, `off`, `throttle`, `first`, `every`, `max`, `after`, `unset`, `--level`).

#### Settings Page (`lib/webserver.mjs` `/settings`)
Adds a **"Status cards (Receipt / Progress / Halted)"** section to `/settings`:
- Displays current effective global defaults and any project/session overrides.
- Provides a POST form (`action="status_cards_save"`) with level selector (`global | project | session`), optional key, and the three switches + threshold inputs:
  - **Receipt (ack)**: enabled checkbox + `throttleSec` (default `45`)
  - **Progress (ongoing)**: enabled checkbox + `firstMin` (`8`), `everyMin` (`20`), `maxCards` (`4`)
  - **Halted (interrupted)**: enabled checkbox + `afterMin` (`4`)
- Calls `setAck`, `setProgress`, `setHalted` from `lib/routes.mjs` and redirects back to `/settings` with a confirmation banner.

---

### 2.8 Anti-Spam Rules

Explicitly grounded in the five anti-spam primitives from prior art:

1. **Dedupe**:
   - `ack`: never sent for replies marked `duplicate: true` (`lib/inbox.mjs:131`).
   - `halted`: strictly one card per `turnId` via `beat.haltedSentTurnId === beat.turnId`.
   - Standard cards continue using `alreadyNotified` (`lib/notify.mjs:80`) and `reuseOpenQuestion` (`lib/core.mjs:194`).
2. **Throttle**:
   - `ack`: per-card cooldown `notify.ack.throttleSec` (default `45s`) tracked via `q.lastAckAt`.
   - `progress`: initial delay `notify.progress.firstMin` (`8m`) + minimum spacing `notify.progress.everyMin` (`20m`) tracked via `beat.lastProgressAt`.
   - `halted`: staleness debounce `notify.halted.afterMin` (`4m`) tracked via `beat.at`.
   - Extension `tool_call` heartbeats are throttled to at most once every 5s per turn.
3. **Cap**:
   - `progress`: hard cap `notify.progress.maxCards` (default `4`) per turn.
   - `reminder`: hard cap `notify.reminder.maxTotal` (default `5` total emails per card).
   - `thread`: hard cap `notify.thread.maxAppends` (`20`).
4. **Escalate-instead-of-repeat**:
   - When a running beat reaches `halted.afterMin`, `runBeatScan()` emits **one** red `halted` card and stops emitting `progress` cards for that `turnId`.
   - When a human replies to an open card, reminders stop permanently (`q.replyCount > 0`) and a single `ack` confirms receipt.
5. **Suppress**:
   - `isPaused()` suppresses `ack`, `progress`, and `halted` (as well as auto-notify).
   - Per-level `enabled: false` (`session > project > global`) mutes any of the three independently without altering global defaults.
   - `PI_NOTIFY_NESTED=1` suppresses all extension hooks and beat emissions.
   - `ack`, `progress`, and `halted` cards omit `#pn:<id>` reply tags and `mailto` buttons so auto-responders or replies can never chain into new replies or acks.
   - Closing a turn normally (`cli beat --end` on `agent_settled`/`session_shutdown`) suppresses `halted`.

---

## 3. Contract Adaptations to the Real Codebase

1. **Async receipt sending vs. synchronous `recordReply()`**: `lib/inbox.mjs:120` is synchronous and has no dependency on `lib/core.mjs` or `lib/notify.mjs`. Rather than making `recordReply()` async (which would break existing callers and create a circular import), `sendAckForReply()` lives in `lib/core.mjs` and is called from the three reply entry points (`lib/imap.mjs:195`, `lib/webserver.mjs:495`, `cli.mjs:684`).
2. **Scan interval granularity**: `serve` currently runs the reminder scan every 5 minutes (`cli.mjs:195`), which is coarser than `notify.halted.afterMin = 4`. Adding a dedicated 60-second beat scan loop in `serve` satisfies the 4-minute staleness threshold without altering the 5-minute reminder cadence.
3. **Auxiliary fields on `beats[sessionId]`**: Alongside the six contract fields (`turnId`, `startedAt`, `at`, `step`, `project`, `running`), `beats[sessionId]` stores bounded auxiliary fields (`steps` last 5, `triggerReply`, `progressSent`, `lastProgressAt`, `haltedSentTurnId`, `error`) so `progress` can show recent steps + quoted starting reply and `serve` survives restarts without duplicate `halted` or over-cap `progress` sends.
4. **Reminder conversion to card template**: `runReminders()` (`lib/core.mjs:312-376`) currently hand-rolls HTML and bypasses `lib/card.mjs`. Converting it to pass a card object with `c.reminder` into `htmlCard()` / `renderCardImage()` unifies styling while preserving `#pn:<id>` subject routing (`lib/imap.mjs:171`) and `emailsSent` failure backoff.
5. **Receipt routing fidelity**: `q.route` is recorded at question creation (`lib/inbox.mjs:98`). `sendAckForReply()` uses `q.route` receivers/sender (backed by account credentials from `resolveRoute`) so receipts always go to the same route and receivers as the card.
6. **Status bar testability & headless safety**: Extracting `formatStatusBar(state, now)` into a pure module (`lib/status-bar.mjs`) lets unit tests assert bar rendering, icon, `"pi-notify-smart"` naming, and clearing without mocking Pi's extension host. Extension calls guard `typeof ctx?.ui?.setStatus === "function"` for headless `--print` sessions.
7. **Zero extra CLI spawns for status bar**: `cli notify` returns open card metadata (`question_id`, `created`, `lastMailAt`, `emailsSent`, `expires`) so the extension caches it and refreshes the progress bar locally every 30s; `cli remind`, `cli replies`, and `cli close` update or clear that cache on their existing cadences.
8. **Branding cleanup**: Existing `"pi-notify"` strings in `lib/card.mjs:242`, `lib/core.mjs:361`, and `extensions/pi-notify-auto.mjs:397` are normalized to `"pi-notify-smart"` to enforce the naming invariant everywhere.
