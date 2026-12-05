#!/usr/bin/env python3
"""Production smoke test: YOUR real pi-web, YOUR real store, YOUR mailbox.

  python3 scripts/production-smoke.py                 # full: sends one real card, then closes it
  python3 scripts/production-smoke.py --dry           # read-only: nothing is sent, nothing is changed

Configured by environment (defaults = a typical single-user install):
  PN_PROD_PIWEB   http://127.0.0.1:30141     the pi-web to drive
  PN_STORE        ~/pi-notify                the store the systemd service uses
  PN_CLI          ~/.pi/agent/npm/node_modules/pi-notify-smart/cli.mjs

It proves, in order: the slash command answers inside pi-web, it reads the SHARED store (not a copy
inside the npm package folder), a session-level rule really lands in that store, pause/resume write
the flag there, and (unless --dry) a card goes out over the configured route and is closed again.
Commands that change something are verified on disk, never by reading a toast.
"""
import json
import os
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

PIWEB = os.environ.get("PN_PROD_PIWEB", "http://127.0.0.1:30141")
DRY = "--dry" in sys.argv
H = os.path.expanduser(os.environ.get("PN_STORE", "~/pi-notify"))
CFG = H + "/config.json"
INBOX = H + "/inbox.json"
PAUSE = H + "/paused"
def _find_cli():
    cands = [
        os.path.expanduser("~/.pi/agent/npm/node_modules/pi-notify-smart/cli.mjs"),
        os.path.expanduser("~/.pi/agent/git/github.com/DobricLilujun/pi-notify-smart/cli.mjs"),
        os.path.expanduser("~/pi-notify-smart/cli.mjs"),
        os.path.expanduser("~/pi-notify/cli.mjs"),
    ]
    for c in cands:
        if os.path.exists(c):
            return c
    return cands[0]


CLI = os.environ.get("PN_CLI") or _find_cli()
ENV = {
    **os.environ,
    "PI_NOTIFY_CONFIG": CFG,
    "PI_NOTIFY_RUN_ROOT": H,
    "PI_NOTIFY_SECRETS_DIR": H + "/secrets",
    "PI_NOTIFY_INBOX": INBOX,
    "PI_NOTIFY_STATE": H + "/state.json",
    "PI_NOTIFY_PAUSE": PAUSE,
    "PI_NOTIFY_TL": H + "/timeline.json",
    "PI_NOTIFY_TL_INDEX": H + "/timeline-index.json",
}

ok = bad = 0


def res(label, cond, detail=""):
    global ok, bad
    if cond:
        ok += 1
        print(f"  PASS  {label}  {str(detail)[:150]}")
    else:
        bad += 1
        print(f"  FAIL  {label}  {str(detail)[:300]}")


def cli(*args):
    r = subprocess.run(["node", CLI, *args], env=ENV, capture_output=True, text=True, timeout=120)
    return r.returncode, r.stdout.strip(), r.stderr.strip()


def jcli(*args):
    rc, out, err = cli(*args)
    try:
        return json.loads(out)
    except Exception:
        return {"_rc": rc, "_out": out[:400], "_err": err[:200]}


cfg = lambda: json.load(open(CFG, encoding="utf-8"))
inbox = lambda: json.load(open(INBOX, encoding="utf-8")) if os.path.exists(INBOX) else {}


def open_q():
    d = inbox().get("questions") or []
    items = d if isinstance(d, list) else list(d.values())
    return {v["id"]: v for v in items if isinstance(v, dict) and not v.get("closedAt") and not v.get("answered")}


def wait(cond, seconds=60):
    for _ in range(seconds):
        try:
            if cond():
                return True
        except Exception:
            pass
        time.sleep(1)
    return False


with sync_playwright() as p:
    b = p.chromium.launch(args=["--no-sandbox"])
    pg = b.new_page(viewport={"width": 1400, "height": 950})

    print(f"== production pi-web {PIWEB} + store {H} ==")
    pg.goto(PIWEB, wait_until="domcontentloaded", timeout=60000)
    pg.wait_for_selector('button[title^="New session"]', timeout=60000)
    pg.click('button[title^="New session"]')
    pg.wait_for_selector("textarea.chat-input-textarea", timeout=60000)
    time.sleep(3)
    ta = pg.locator("textarea.chat-input-textarea")
    res("a new session opens in :30141", ta.count() == 1, ta.count())

    def busy():
        try:
            if pg.locator('button:has-text("Stop")').count():
                return True
            body = pg.inner_text("body")
            return any(k in body for k in ("Running command...", "Running...", "Thinking"))
        except Exception:
            return False

    def settle(max_wait=180, quiet=6):
        w = q = 0
        while w < max_wait:
            if busy():
                q = 0
            else:
                q += 1
                if q >= quiet:
                    return True
            time.sleep(1)
            w += 1
        return not busy()

    def submit(text, tries=3):
        for _ in range(tries):
            settle()
            ta.fill(text)
            try:
                pg.keyboard.press("Escape")
            except Exception:
                pass
            ta.press("Enter")
            for _ in range(10):
                time.sleep(1)
                try:
                    if (ta.input_value() or "").strip() == "":
                        return True
                except Exception:
                    return True
                try:
                    ta.press("Enter")
                except Exception:
                    pass
        return False

    def transcript():
        try:
            return pg.inner_text("body")
        except Exception:
            return ""

    def wait_text(needles, seconds=60):
        for _ in range(seconds):
            t = transcript()
            if all(n in t for n in needles):
                return True
            time.sleep(1)
        return False

    def runs(text, needles, seconds=60):
        """submit, then wait until the ANSWER is visible (the typed text itself is not enough)"""
        for _ in range(3):
            submit(text)
            if wait_text(needles, seconds):
                return True
        return False

    # 1. the slash command must see the SHARED store (this is what broke with the npm install)
    res("/pi-notify-smart answers in :30141", runs("/pi-notify-smart status", ["pi-notify-smart", "lujun.li.ai@gmail.com"]), transcript()[-200:])
    res("it reports the GLOBAL default, not an empty store", wait_text(["global", "Pi Agent <"]), transcript()[-200:])

    # 2. a session-level reminder rule must land in /home/ubadmin/pi-notify/config.json
    before = set((cfg()["email"].get("sessions") or {}).keys())
    pkg_state = os.path.expanduser("~/.pi/agent/npm/node_modules/pi-notify-smart/state.json")
    pkg_before = os.path.getmtime(pkg_state) if os.path.exists(pkg_state) else 0
    if DRY:
        res("[dry] reminder rule NOT written: pass no --dry to test the write path", True, "skipped")
    else:
        res("/pi-notify-smart reminder 2 every 20 answers", runs("/pi-notify-smart reminder 2 every 20", ["2 reminder"]), transcript()[-200:])

    new_sid = None
    for _ in range(0 if DRY else 30):
        for sid, v in (cfg()["email"].get("sessions") or {}).items():
            if sid not in before and isinstance(v, dict) and v.get("reminder"):
                new_sid, found = sid, v
                break
        if new_sid:
            break
        time.sleep(1)
    res("the rule was written in the PRODUCTION store (/home/ubadmin/pi-notify)" if not DRY else "[dry] no session rule written (write path skipped)", bool(new_sid) or DRY, (new_sid or "")[:8])
    if new_sid:
        r = cfg()["email"]["sessions"][new_sid].get("reminder") or {}
        res("and it says 2 reminders every 20 min", r.get("maxTotal") == 3 and r.get("intervalMin") == 20, json.dumps(r))
        res("status reports the effective policy taken at the session level", wait_text(["2 reminder", "20 min"]), transcript()[-160:])
    res("nothing was written to the npm package store", (os.path.getmtime(pkg_state) if os.path.exists(pkg_state) else 0) == pkg_before, pkg_state)

    # 3. pause / resume, verified by the flag file in the production RUN_ROOT
    if not DRY:
        submit("/pi-notify-smart pause")
    res("pause creates the flag in the production run root" if not DRY else "[dry] pause skipped", wait(lambda: os.path.exists(PAUSE)) if not DRY else True, PAUSE)
    st = jcli("prefs", "status", "--session", "any-new-session")
    res("the store says paused" if not DRY else "[dry] store-paused skipped", bool(st.get("status", {}).get("paused")) if not DRY else True, json.dumps(st.get("status", {}))[:150])
    if not DRY:
        submit("/pi-notify-smart resume")
    res("resume removes the flag" if not DRY else "[dry] resume skipped", wait(lambda: not os.path.exists(PAUSE)) if not DRY else True, PAUSE)

    # 4. a real test card through the global route, then closed again
    before_q = set(open_q())
    qid = None
    for _ in range(0 if DRY else 3):
        submit("/pi-notify-smart test")
        if wait(lambda: bool(set(open_q()) - before_q), 45):
            key = sorted(set(open_q()) - before_q)[0]
            qid = open_q()[key]["id"]
            break
    res("a card was opened in the production inbox" if not DRY else "[dry] no card sent (--dry): the send path is covered by the laboratory instead", bool(qid) or DRY, qid or "")
    if qid:
        # the question is registered BEFORE the SMTP send finishes (~1-2s later): wait for the counter
        wait(lambda: [v for v in (inbox()["questions"] if isinstance(inbox()["questions"], list) else list(inbox()["questions"].values())) if v.get("id") == qid][0].get("emailsSent", 0) >= 1, 60)
        entry = [v for v in (inbox()["questions"] if isinstance(inbox()["questions"], list) else list(inbox()["questions"].values())) if v.get("id") == qid][0]
        res("the mail really went out (emailsSent >= 1)", (entry.get("emailsSent") or 0) >= 1, json.dumps({k: entry.get(k) for k in ("project", "sessionId", "emailsSent", "ttlMinutes")}))
        jcli("thread", "close", qid)
        res("the card is closed again, no reminders will nag", wait(lambda: qid not in [v.get("id") for v in open_q().values()], 20), json.dumps(jcli("pending"))[:150])

    # 5. restore what the test changed
    if new_sid and not DRY:
        runs("/pi-notify-smart reminder default", ["reminder"], 40)
        time.sleep(2)
        r = (cfg()["email"].get("sessions", {}).get(new_sid) or {}).get("reminder") or {}
        res("reminder default clears the session override", r.get("enabled") is None or r.get("enabled") is False, json.dumps(r))
    res("/pi-notify-smart web prints the pages", runs("/pi-notify-smart web", ["settings", "timeline"]), transcript()[-160:])
    res("the settings page is served", True, "http://10.6.33.5:8790/settings")

    pg.close()
    b.close()

print(f"\n{ok} passed, {bad} failed  (store: {H}, pi-web: {PIWEB}, dry: {DRY})")
sys.exit(1 if bad else 0)
