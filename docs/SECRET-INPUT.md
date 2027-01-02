# 🔐 Secret input & ⏸ blocked cards

A Pi run gets blocked in two situations the notification system used to handle badly:

1. **a command is waiting for a credential** - `ssh user@host` asking for a password is by far the
   most common, then `sudo`, a key passphrase, a 2FA code, `docker login`, `mysql -p`…
2. **Pi is stopped in front of a prompt** - `ctx.ui.confirm()` / `input()` / `select()`, or a
   go/no-go the agent must not decide on its own.

`pi-notify-smart` now handles both, with one hard rule: **a credential must never travel through
e-mail, land in the inbox, appear in the timeline, or enter the model's context.** It is encrypted
in the human's browser and can be opened exactly once, by the machine running Pi, by the command
that needs it.

```
ssh asks for a password                Pi stops on ctx.ui.confirm()
        │                                       │
 tool output ends with "…password:"     ui_prompt_start (after 20s grace)
        │                                       │
        └──────────────┬────────────────────────┘
                       ▼
        🔐 / ⏸ card  (mail + web, urgent)
                       │  the human opens the page and types it
                       ▼
        browser: ECDH P-256 → HKDF-SHA256 → AES-256-GCM
                       │  only ciphertext is sent
                       ▼
        server stores the envelope (0600) → wakes the session if asleep
                       │
        the waiting command opens it once (stdin / env / SSH_ASKPASS)
                       │  key + ciphertext + window destroyed
                       ▼
        the agent gets a notice "the credential arrived - consume it like this"
        (never the value)
```

## 1. The SSH case, the way it should be run

`SSH_ASKPASS` is the only mechanism that hands a password to `ssh` without a TTY, and it is what
this feature plugs into:

```bash
SSH_ASKPASS_REQUIRE=force \
SSH_ASKPASS='node ~/.pi/agent/npm/node_modules/pi-notify-smart/cli.mjs secret askpass <secret-id>' \
  ssh root@db-1.internal 'systemctl status nginx'
```

* `secret askpass` **blocks** until the human types the password on the secure page, then prints it
  once on stdout (which is all `ssh` asks for). The command is blocked, not the model.
* It never prints the value on stderr, never writes it to a file, and burns the key as it hands it
  over.
* For programs that read stdin instead (`mysql`, `psql`, `gpg`, `sudo -S`, a script), use:

```bash
node …/cli.mjs secret run <secret-id> --stdin -- mysql -h db.internal -u root -p
node …/cli.mjs secret run <secret-id> --env SSHPASS -- sshpass -e ssh root@db-1.internal
```

`--stdin` and `--env` are deliberate: **argv is world-visible in `ps`, so a secret never goes there**
(`--arg` exists for tools with no other option, and is documented as a last resort).

## 2. Doors

| Door | What it does |
|---|---|
| `/pi-notify-smart secret status` | open input windows (id, prompt, target, expiry - never a value) |
| `cli.mjs secret request --prompt "root@db-1's password:" --target root@db-1.internal [--ttl 15]` | open a window + send the 🔐 card |
| `cli.mjs secret askpass <id>` | for `SSH_ASKPASS`: wait, print once, burn |
| `cli.mjs secret run <id> [--stdin \| --env NAME] -- <cmd…>` | wait, then run the command with the credential |
| `cli.mjs secret watch <id>` | wait for arrival **without** opening it (used by the extension) |
| `cli.mjs secret take <id>` | print it once, for piping (last resort) |
| `cli.mjs secret release <id>` | cancel a window whose command already finished - never destroys an input the human already gave |
| `cli.mjs secret cancel <id>` / `secret purge` | close a window / clean expired windows and their ciphertext |
| MCP `psmart_secret` | the agent asks for a credential itself; returns metadata + how to consume it, never the value |
| MCP `psmart_blocked` | "Pi is stopped on a prompt/consent", answered by one click like a decision |

## 3. What the Pi extension detects

* `tool_execution_update` – the tool's **partial output ends with a credential prompt**
  (`password:`, `Enter passphrase for key '…':`, `[sudo] password for …:`, `2FA code:`, `y/n:`…).
  Detected once per tool call, and only for commands that could actually block (`ssh`, `scp`,
  `sftp`, `rsync`, `sudo`, `mysql`, `psql`, `git push`, `docker login`, …) and never for ones
  already solved non-interactively (`-o BatchMode=yes`, `sshpass -p`, `-i ~/.ssh/…`, `< /dev/null`).
* `ui_prompt_start` / `ui_prompt_end` – a native prompt. After `PI_NOTIFY_BLOCKED_SEC` (default
  20 s, so a quick confirmation stays silent) the ⏸ card goes out; answering the prompt locally
  closes the card, so it stops reminding.

When the credential arrives, the agent is told with a message like: *"the credential has been
entered (N bytes). It is deliberately not in this message and never will be. Consume it inside a
single command: `secret run <id> --stdin -- …` / `SSH_ASKPASS=…`"*. So the agent can continue
without ever seeing the value - which also keeps it out of the session file and the model provider.

Disable the detectors with `PI_NOTIFY_SECRET_DETECT=0` (credential prompts) or raise the grace with
`PI_NOTIFY_BLOCKED_SEC=45`.

## 4. Why "end-to-end" means what it means here

* The card carries a **public key** generated for that request alone (SPKI, P-256).
* The page (`/s/<id>?t=<token>`, `no-store`, a `type=password` field with no autocomplete) imports
  `/secret-client.js` and does: ephemeral keypair → `deriveBits` ECDH → HKDF-SHA256 (implemented on
  top of HMAC so it needs no exotic WebCrypto support) → AES-256-GCM. The AAD and the HKDF info
  both bind the **request id and the ephemeral key**, so an envelope cannot be replayed onto another
  request or rewritten by whoever serves the page.
* The server accepts **only** that envelope: a plaintext `POST` is rejected with an explanation, and
  the endpoint answers with `{bytes, print}` - metadata, never the value.
* Storage is `0600` and separated from the inbox (`secret-requests/`, `secret-keys/`,
  `secret-inbox/`). Opening a value deletes key + ciphertext + window. `purgeSecrets()` (run by the
  heartbeat) sweeps expired windows and stale ciphertext.
* E-mail replies to a 🔐 card that carry a credential are refused (`vault.credentialTokens()`: any
  token mixing letters with digits/symbols, plus a phrase backstop for "password is …"), and the
  human gets **one** mail pointing at the page (`notifySecretByMail`) - never a nagging loop.
  Prose guidance ("use ~/.ssh/id_ed25519 on host-a", `root@db-1.internal`) is accepted, because
  paths, URLs, hostnames and `user@host` are not passwords.
* The detector is a backstop, not a proof: a password that looks exactly like `user@trux-01` or a
  plain lowercase word ("hunter") cannot be distinguished from prose. That is why the 🔐 card has no
  mail button at all, spells out the reason, and the page is the only supported entry.
* `redactSecrets()` scrubs `password=…`, `sshpass -p…`, `SSHPASS=…`, private-key blocks and the
  usual env vars from anything the product stores, logs or injects.

## 5. Limits, honestly

* If a human insists on mailing the password anyway, it is already too late: the mail went through
  the provider. The design makes that path refused-by-default and awkward on purpose, but nothing
  here can protect a secret the human typed into Gmail.
* An already-running `ssh` cannot be fed after the fact - the credential must be requested through
  the askpass/stdin door from the start (the ⏸/🔐 card's injected notice gives the agent the exact
  command to re-run, and the typed value is staged, so the retry is instant).
* The page is served on the LAN (or through the existing tunnel door). Off-LAN, use
  `/pi-notify-smart tunnel` first, or answer from a device on the network.
* `watch.json`-style state (`secret-requests/`) is per store, like everything else.

## 6. Tests

`test/extension.test.mjs` (20 assertions) drives the real extension with a stub `pi` and a fake CLI, and proves the glue end to end: a `password:` appearing in a tool's partial output opens exactly **one** window for the right session and host, the wait does **not** consume the answer, the agent then receives a notice carrying the consume command and **no value**, an unanswered window is released when the command finishes, a `BatchMode=yes` command or innocuous output opens nothing, a native prompt is reported only after the grace and its card is closed automatically when the prompt is answered locally, and no credential value ever reaches the debug log.

`test/secrets.test.mjs` (71 assertions) runs the browser module in Node's WebCrypto - the same file
the page loads - and proves: the crypto round trip, tamper/replay/foreign-key rejection, single use,
expiry, the page (password field, token check, `no-store`, no mail path), plaintext POST refused,
the 🔐 card's wording and absence of a mail button, e-mail replies with a password refused while
prose is accepted, the ⏸ card + its auto-close, `secret request/status/wait/run/release`, delivery
by stdin and by env **without ever appearing in argv or stdout**, the private key destroyed after
use, and - with the real `ssh` binary - that `SSH_ASKPASS` really invokes our helper inside the
blocked command and receives exactly what the human typed. Plus `grep -r` over the whole store
proving the secret is nowhere on disk.
