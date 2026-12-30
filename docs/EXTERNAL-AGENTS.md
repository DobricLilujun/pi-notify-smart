# Watching an external coding agent (Codex CLI, or any CLI that appends to a session log)

`pi-notify-smart` also watches agents that are **not** Pi: it reads the session log the agent
writes, notices when it stops because its **credit / usage window is exhausted**, tells you by
email, and when the session moves again asks **"start it now?"** — with the decision staying yours.

```
Codex runs out of credit ──▶ ⚠️ Action Needed card: "Codex stopped: credit exhausted - restart it now?"
                                     │  1. Restart it now   2. Wait for the reset   3. Leave it alone
                                     │
        (you choose 1, and a restart command is configured and enabled)
                                     ▼
                             the command runs, the card closes with "restart executed"

later, the session log moves again ──▶ 🔄 card: "Codex moved again - start it now?"  (yes / no)
```

## 1. Turn it on

Everything is done through the slash command (the CLI below is the same door, for scripts):

```text
/pi-notify-smart watch add codex --home ~/.codex --project "agent:codex"
/pi-notify-smart watch detect codex        # what it can see right now: percent, window, reset time
/pi-notify-smart watch status              # what is watched, and whether auto-restart is enabled
```

Then give that routing level a receiver, like any other level:

```text
/pi-notify-smart notify --project agent:codex --to you@example.com
```

`watch detect` prints what the watcher reads per session — that is how you confirm the format
before trusting it:

```json
{ "agent": "codex",
  "sessions": [ { "file": "sessions/2026/12/29/rollout-…jsonl",
                  "mtime": "29/12/2026, 11:58:02", "silenceSec": 604,
                  "percent": 100, "windowMin": 300, "resetsAt": "29/12/2026, 12:30:00",
                  "quotaText": null, "halted": true, "cwd": "/home/me/repo" } ] }
```

## 2. What it reads (Codex CLI)

`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, one JSON event per line. The watcher looks for
`payload.type == "token_count"` and reads `payload.rate_limits`:

```json
{"type":"event_msg","payload":{"type":"token_count","rate_limits":{
  "primary":   {"used_percent": 100, "window_minutes": 300,  "resets_at": 1764000000},
  "secondary": {"used_percent": 41,  "window_minutes": 10080, "resets_at": 1764500000}}}}
```

Older builds report `resets_in_seconds` instead of `resets_at` — both are handled, and the parser
searches the event for any `used_percent` instead of trusting one path. When a build changes, the
fallback still works: a quota **sentence** in the log (`usage limit`, `rate limit`, `credit`,
`try again later`, `容量`, `额度用尽`, …) is enough to call it stopped, and you can add your own:

```bash
node cli.mjs watch add mycli --home ~/.mycli --kind generic --quota 'credit exhausted,quota exceeded'
```

A session counts as **stopped** when it has been silent for `quietSec` (default 150 s) **and** a
window is at/over `usedPercent` (default 95 %) or a quota sentence was seen. Nothing is inferred
from CPU or process state, so a sleeping agent is never mistaken for a stopped one.

## 3. Restarting: nothing happens without your explicit command

Restarting an external agent is only done when **you** configured the command **and** enabled it:

```bash
node cli.mjs watch add codex --home ~/.codex \
  --resume-command '["codex","exec","--resume","last"]' --enable-resume
```

* the command is stored as an argv array and run with **no shell**, in the session's own working
  directory, with a timeout (default 3 min);
* `{session}` and `{thread}` in `--resume-args` are substituted with the log path / thread id;
* if the working directory does not exist any more, the run is **refused** and the card says so;
* with a command configured but `--enable-resume` absent, the card only *tells* you the command;
* the card text always states what answering "yes" will run — the decision and the knowledge stay
  with the human.

## 4. Knobs

```jsonc
"watch": {
  "enabled": true,          // off by default: watching another agent is opt-in
  "agents": [{
    "id": "codex", "label": "Codex (work laptop)",
    "kind": "codex",        // "codex" = sessions/YYYY/MM/DD/rollout-*.jsonl ; "generic" = any *.jsonl
    "home": "~/.codex",
    "notifyProject": "agent:codex",   // which routing level receives the cards
    "quietSec": 150,        // silence before a quota stop is declared
    "usedPercent": 95,      // window percent that counts as exhausted
    "maxAgeHours": 30,      // sessions quieter than this are dropped
    "quotaPatterns": ["credits? exhausted"],   // added to the built-in list
    "restartHint": "codex resume",             // shown on the card when no command is configured
    "resume": { "enabled": false, "command": ["codex","exec","--resume","last"], "args": ["{thread}"] }
  }]
}
```

The scan runs inside the same 60 s heartbeat as progress / halted / wake (`cli.mjs serve`). A log
nobody touched is re-read at most every 5 minutes, so watching costs almost nothing.

## 5. Where things are remembered

`<store>/watch.json` — per session: last mtime/size, the percent last seen, which card was sent
and whether its answer was executed. That is what guarantees **one card per state change** and
**at most one restart per card**. Delete the file to make the watcher re-announce everything.
