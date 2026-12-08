#!/usr/bin/env python3
"""Browser pass of the pi-notify-smart E2E: a human drives pi-web.

  python3 browser_check.py <piweb-url> <pages-url> [previous-qid]

Environment (defaults match docker/e2e/compose.yml):
  PN_SMTP_PORT=11025 PN_IMAP_PORT=11143 PN_MAIL_USER=human@mail.test PN_MAIL_PASS=... PN_AGENT_MAIL=e2e-agent@mail.test

What it proves, in a real browser:
  1. the /pi-notify-smart command exists in pi-web and can set receivers + send a test card
  2. that card really lands in a mailbox (read back over IMAP)
  3. answering it twice by email gets INJECTED into that pi-web session,
     the second one as an APPEND (the agent is told to extend, not to restart)
  4. the timeline page shows that session and its turn cards
"""
import email
from email.header import decode_header, make_header
import imaplib
import json
import os
import smtplib
import urllib.request
import sys
import subprocess
import time
from email.message import EmailMessage
from email.utils import make_msgid

from playwright.sync_api import sync_playwright

PIWEB = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3199"
PAGES = sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:18790"
SMTP_PORT = int(os.environ.get("PN_SMTP_PORT", "11025"))
IMAP_PORT = int(os.environ.get("PN_IMAP_PORT", "11143"))
HUMAN = os.environ.get("PN_MAIL_USER", "human@mail.test")
AGENT = os.environ.get("PN_AGENT_MAIL", "e2e-agent@mail.test")
MPASS = os.environ.get("PN_MAIL_PASS", "e2e-apppassword")

# A human pass may be slow, but it may never hang the harness: every wait helper clamps itself to
# this budget, and the pass reports a failure instead of sitting there until the harness kills it.
BUDGET_S = float(os.environ.get("PN_BROWSER_BUDGET", "1260"))
DEADLINE = time.time() + BUDGET_S
left = lambda: max(0, int(DEADLINE - time.time()))

ok = 0
bad = 0


def res(label, cond, detail=""):
    global ok, bad
    if cond:
        ok += 1
        print(f"  BROWSER PASS  {label}  {str(detail)[:120]}")
    else:
        bad += 1
        print(f"  BROWSER FAIL  {label}  {str(detail)[:300]}")


def dec(value):
    """Headers arrive RFC2047-encoded ("=?UTF-8?Q?..."); decode them before matching."""
    if not value:
        return ""
    try:
        return str(make_header(decode_header(value)))
    except Exception:
        return str(value)


def imap_messages(user=HUMAN):
    """All messages of a mailbox: (uid, subject, message_id)."""
    out = []
    with imaplib.IMAP4("127.0.0.1", IMAP_PORT) as c:
        c.login(user, MPASS)
        c.select("INBOX")
        typ, data = c.search(None, "ALL")
        for num in data[0].split():
            typ, raw = c.fetch(num, "(BODY.PEEK[])")
            if not raw or not isinstance(raw[0], tuple):
                continue
            m = email.message_from_bytes(raw[0][1])
            out.append((num.decode(), dec(m.get("Subject")), m.get("Message-ID") or ""))
    return out


def send_reply(body, in_reply_to, qid):
    msg = EmailMessage()
    msg["From"] = HUMAN
    msg["To"] = AGENT
    msg["Subject"] = f"Re: [pi-notify-smart] e2e #pn:{qid}"
    msg["Message-ID"] = make_msgid(domain="mail.test")
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    msg.set_content(body)
    with smtplib.SMTP("127.0.0.1", SMTP_PORT, timeout=20) as s:
        try:
            s.login(HUMAN, MPASS)
        except smtplib.SMTPException:
            pass
        s.send_message(msg)
    return msg["Message-ID"]


def wait_new_card(before):
    """(uid, subject, question id, Message-ID) of the first card we have not seen yet."""
    for _ in range(max(1, min(40, left() // 2))):
        for uid, subject, msgid in imap_messages():
            if uid not in before and "#pn:" in subject:
                qid = subject.split("#pn:")[1].strip().split()[0]
                return uid, subject, qid, msgid
        time.sleep(2)
    return None


with sync_playwright() as p:
    b = p.chromium.launch(args=["--no-sandbox"])
    pg = b.new_page(viewport={"width": 1400, "height": 950})

    print("== browser: pi-web, a fresh session ==")
    # the container has to boot pi-web AND the SPA; on a busy host 60s is not enough (observed:
    # the very first wait_for_selector timed out while the machine was running the other suites)
    for attempt in range(4):
        try:
            pg.goto(PIWEB, wait_until="domcontentloaded", timeout=60000)
            pg.wait_for_selector('button[title^="New session"]', timeout=90000)
            break
        except Exception as e:
            if attempt == 3:
                raise
            print(f"  (pi-web UI not ready yet: {type(e).__name__}, retrying)")
            time.sleep(5)
    pg.click('button[title^="New session"]')
    pg.wait_for_selector("textarea.chat-input-textarea", timeout=90000)
    time.sleep(3)
    ta = pg.locator("textarea.chat-input-textarea")
    res("pi-web session is up", ta.count() == 1, ta.count())

    toasts = []
    pg.evaluate(
        """() => { window.__t=[]; new MutationObserver((ms)=>{for(const m of ms)for(const n of m.addedNodes){const x=(n.textContent||'').trim(); if(x&&x.length<900) window.__t.push(x);}}).observe(document.body,{childList:true,subtree:true}); }"""
    )

    def send(text, wait=9.0):
        ta.fill(text)
        try:
            pg.keyboard.press("Escape")  # a completion popup must not swallow the Enter
        except Exception:
            pass
        ta.press("Enter")
        time.sleep(wait)

    OBSERVER = """() => { if (window.__t) return 'kept'; window.__t = []; new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) { const x = (n.textContent || '').trim(); if (x && x.length < 900) window.__t.push(x); } }).observe(document.body, { childList: true, subtree: true }); return 'installed'; }"""

    def toasts():
        # the extension answers with ctx.ui.notify: the toasts are the reliable witness.
        # pi-web may re-render or reload, so the observer is re-installed when it disappeared.
        for _ in range(3):
            try:
                pg.evaluate(OBSERVER)
                return pg.evaluate("() => (window.__t || []).join(String.fromCharCode(10))")
            except Exception:
                time.sleep(1)
        return ""

    def wait_toast(needle, seconds=26):
        for _ in range(seconds):
            if needle in toasts():
                return True
            time.sleep(1)
        return False

    def busy():
        # pi-web marks a running turn with a Stop control and/or a "Running" hint; typing into a busy
        # session would send the command as prose instead of executing it.
        try:
            if pg.locator('button:has-text("Stop")').count() or pg.locator('button[title*="top"]').count():
                return True
            body = pg.inner_text("body")
            if "Running command..." in body or "Running..." in body or "Thinking" in body:
                return True
        except Exception:
            return False
        return False

    def settle(max_wait=180, quiet_polls=4):
        # The idle has to be SUSTAINED: pi-web flickers between streaming states, and a command typed
        # while the agent is still working is received as prose instead of executed.
        waited = 0
        quiet = 0
        while waited < max(1, min(max_wait, left())):
            if busy():
                quiet = 0
            else:
                quiet += 1
                if quiet >= quiet_polls:
                    return True
            time.sleep(1)
            waited += 1
        return not busy()

    def send2(text, wait=3.0):
        settle()
        send(text, wait)

    def wait_body(needle, seconds=20):
        for _ in range(min(seconds, left())):
            if needle in pg.inner_text("body"):
                return True
            time.sleep(1)
        return False

    def wait_answer(needles, seconds=45):
        # pi-web shows an extension notification either as a toast or inside the transcript: watch both.
        for _ in range(min(seconds, left())):
            try:
                hay = toasts() + "\n" + pg.inner_text("body")
            except Exception:
                hay = ""
            if any(n in hay for n in needles):
                return True
            time.sleep(1)
        return False

    def tail():
        try:
            return (toasts() + "\n" + pg.inner_text("body"))[-200:].replace("\n", " ")
        except Exception:
            return ""

    print("== browser: /pi-notify-smart (the command exists, sets the receiver) ==")
    send(f"/pi-notify-smart {HUMAN}", 6.0)
    seen = wait_body(HUMAN, 20)
    if not seen:
        # the settings page is the other view of the same rule
        try:
            with urllib.request.urlopen(PAGES + "/settings", timeout=10) as r:
                seen = HUMAN in r.read().decode("utf-8", "replace")
        except Exception:
            pass
    res("/pi-notify-smart is registered in pi-web (the rule is visible)", seen, "receiver rule created for this session")

    send("/pi-notify-smart status", 4.0)
    ok_status = wait_body("intensity:", 16) and wait_body("levels:", 6)
    res("status reports sender + receivers + intensity", ok_status, pg.inner_text("body")[-200:].replace("\n", " "))

    print("== browser: /pi-notify-smart reminder (how hard it may nag, from the slash command) ==")
    send2("/pi-notify-smart reminder 2 every 15")
    ok_rem = wait_toast("reminders [session] -> 2 reminder(s), every 15 min")
    res("reminder <n> every <min> is settable inside the session", ok_rem, toasts()[-160:].replace("\n", " "))
    send2("/pi-notify-smart status")
    ok_rem2 = wait_toast("reminders: 2 reminder(s) every 15 min")
    res("status shows the effective reminder policy + its level", ok_rem2, toasts()[-160:].replace("\n", " "))
    send2("/pi-notify-smart reminder default")
    ok_rem3 = wait_toast("reminders [session]")
    res("reminder default inherits the level above again", ok_rem3, toasts()[-160:].replace("\n", " "))

    print("== browser: /pi-notify-smart test really sends a card ==")
    before = {u for u, _, _ in imap_messages()}
    found = None
    attempts = 0
    for attempt in range(3):
        attempts = attempt + 1
        settle(max_wait=150, quiet_polls=4)
        send("/pi-notify-smart test", 12.0)
        found = wait_new_card(before)
        if found:
            break  # while the session is still working, a typed command can be received as prose: retry
    if not found:
        print(f"\n{ok} browser checks passed, {bad} failed")
        b.close()
        sys.exit(1)
    _, subject, qid, card_mid = found

    print("== browser: the same one command, verified by its EFFECT inside the container ==")
    # The UI witness (toast / transcript text) is fragile: pi-web re-renders, toasts disappear, and
    # typing into a still-running turn queues the command as prose. So the commands that WRITE
    # something are verified on disk, inside the agent container: no UI timing involved.
    COMPOSE_FILE = os.environ.get("PN_E2E_COMPOSE", "")
    COMPOSE_CWD = os.environ.get("PN_E2E_ROOT", "") or None

    def dexec(cmd, timeout=40):
        if not COMPOSE_FILE:
            return 126, "", "PN_E2E_COMPOSE is not set: the browser pass cannot read the container"
        try:
            r = subprocess.run(["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T", "agent", "sh", "-c", cmd], cwd=COMPOSE_CWD, capture_output=True, text=True, timeout=timeout)
            return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()
        except Exception as e:
            return 126, "", str(e)

    def wait_for(cond, seconds=60):
        for _ in range(min(seconds, left())):
            try:
                if cond():
                    return True
            except Exception:
                pass
            time.sleep(1)
        return False

    _, pause_file, _ = dexec("printenv PI_NOTIFY_PAUSE")  # read the real path from the container, never guess it
    if not pause_file:
        _, pause_file, _ = dexec('node -e "console.log(process.env.PI_NOTIFY_PAUSE||\'\')"')
    pause_file = pause_file or "/opt/e2e/pause"

    def submit(text, tries=2):
        # Type it and make sure the composer was really CLEARED (= submitted). pi-web can keep the text
        # there when a completion was accepted instead of the message sent: press Enter again.
        for attempt in range(tries):
            settle(max_wait=90, quiet_polls=2)
            try:
                ta.click()  # after a navigation the composer may not have focus: fill() alone can be a no-op
                pg.wait_for_timeout(250)
            except Exception:
                pass
            ta.fill(text)
            try:
                pg.keyboard.press("Escape")  # dismiss a slash-completion popup: Enter must SEND, not complete
            except Exception:
                pass
            ta.press("Enter")
            for _ in range(8):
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

    def writes(text, check, tries=3):
        # Type the command in the UI, then verify the EFFECT inside the container. If the UI swallowed
        # the input (busy session, completion accepted), settle and type it again like a human would.
        for attempt in range(tries):
            settle(max_wait=120, quiet_polls=3)
            submit(text)
            if wait_for(check, 40):
                return True, attempt + 1
        return False, tries

    # an injected reply starts a real model turn in that session (it can run for minutes): the write
    # commands must wait for it, or they are received as prose instead of executed.
    res("the session went idle before the write commands were typed", settle(max_wait=240, quiet_polls=5), "quiet for 5 consecutive checks")
    ok_p, n_p = writes("/pi-notify-smart pause", lambda: dexec(f'test -e "{pause_file}"')[0] == 0)
    res("pause executed in pi-web: the pause flag appears on disk", ok_p, f"flag file: {pause_file} (after {n_p} attempt(s))")

    ok_r, n_r = writes("/pi-notify-smart resume", lambda: dexec(f'test ! -e "{pause_file}"')[0] == 0)
    res("resume executed: the pause flag disappears", ok_r, f"flag file: {pause_file} (after {n_r} attempt(s))")

    ok_t, n_t = writes("/pi-notify-smart ttl 90", lambda: dexec('node -e \'const c=require(process.env.PI_NOTIFY_CONFIG);process.stdout.write(String(c.web&&c.web.ttlMinutes))\'')[1] == "90")
    res("ttl 90 executed: the store keeps 90 minutes", ok_t, f"web.ttlMinutes in the config store (after {n_t} attempt(s))")
    writes("/pi-notify-smart ttl 120", lambda: dexec('node -e \'const c=require(process.env.PI_NOTIFY_CONFIG);process.stdout.write(String(c.web&&c.web.ttlMinutes))\'')[1] == "120")

    dexec('rm -f "$PI_NOTIFY_TL_INDEX"')
    ok_tl, n_tl = writes("/pi-notify-smart timeline index", lambda: int(dexec('wc -c < "$PI_NOTIFY_TL_INDEX" 2>/dev/null || echo 0')[1] or 0) > 2)
    res("timeline index executed from pi-web: it rebuilds the index file", ok_tl, f"index file rebuilt inside the container (after {n_tl} attempt(s))")

    send2("/pi-notify-smart web")
    res("web prints the settings + timeline links", wait_answer(["/settings", "settings: http"]), tail())
    send2("/pi-notify-smart service status")
    res("service status answers inside the session", wait_answer(["systemctl", "no systemctl here", "not managed by systemd"]), tail())
    send2("/pi-notify-smart pending")
    res("pending answers about the open cards", wait_answer(["open card", "#qmx"]), tail())

    print("== browser: answer that card twice by email -> injected into THIS pi-web session ==")
    session_url = pg.url  # the page that owns the card: come back to exactly that session
    mid1 = send_reply("Use the PR route, do not merge.", card_mid, qid)
    time.sleep(2)
    send_reply("APPEND: also add the e2e test before the PR.", mid1, qid)

    # the reply must travel: IMAP poll (<=60 s) -> recorded -> session tick (<=10 s) -> transcript
    injected = append_seen = False
    body_txt = ""
    for i in range(70):
        time.sleep(3)
        body_txt = pg.inner_text("body")
        if "[pi-notify-smart" in body_txt:
            injected = True
        if "APPEND #2" in body_txt:
            append_seen = True
        if injected and append_seen:
            break
        if i % 10 == 9:
            # Go back to the session that owns the card. Typing into the composer would RESUME it as a
            # new pi session, and reloading can land on another one: the injection is only visible in
            # the transcript of the session that received it.
            try:
                if "session" in (session_url or ""):
                    pg.goto(session_url, wait_until="domcontentloaded")
                else:
                    pg.reload(wait_until="domcontentloaded")
            except Exception:
                pg.reload(wait_until="domcontentloaded")
            time.sleep(2)
    res("the human reply was injected into the pi-web session", injected, f'{body_txt.count("[pi-notify-smart")} mention(s)')
    res("the SECOND reply is injected as an APPEND", append_seen, "looked for 'APPEND #2'")


    print("== browser: the timeline page ==")
    pg.goto(PAGES + "/timeline", wait_until="domcontentloaded", timeout=60000)
    body = pg.inner_text("body")
    res("/timeline renders in the browser", "Session timeline" in body, body[:120].replace("\n", " "))
    dots = pg.locator("a.dot").count()
    res("turn cards are visible as dots", dots > 0, f"{dots} dots")
    rows = pg.locator(".tl").count()
    res("sessions are grouped per project", rows > 0, f"{rows} rows")
    link = pg.locator("a[href^='/timeline/']").first
    if link.count():
        link.click()
        pg.wait_for_load_state("domcontentloaded")
        sbody = pg.inner_text("body")
        res("a session timeline opens with its cards", "tool call" in sbody or "you:" in sbody, sbody[:120].replace("\n", " "))

    res("the human pass finished inside its time budget", time.time() < DEADLINE, f"budget {int(BUDGET_S)}s")
    b.close()

print(f"\n{ok} browser checks passed, {bad} failed")
sys.exit(1 if bad else 0)
