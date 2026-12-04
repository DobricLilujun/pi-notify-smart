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
    for _ in range(40):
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
    pg.goto(PIWEB, wait_until="domcontentloaded", timeout=60000)
    pg.wait_for_selector('button[title^="New session"]', timeout=60000)
    pg.click('button[title^="New session"]')
    pg.wait_for_selector("textarea.chat-input-textarea", timeout=60000)
    time.sleep(3)
    ta = pg.locator("textarea.chat-input-textarea")
    res("pi-web session is up", ta.count() == 1, ta.count())

    toasts = []
    pg.evaluate(
        """() => { window.__t=[]; new MutationObserver((ms)=>{for(const m of ms)for(const n of m.addedNodes){const x=(n.textContent||'').trim(); if(x&&x.length<900) window.__t.push(x);}}).observe(document.body,{childList:true,subtree:true}); }"""
    )

    def send(text, wait=9.0):
        ta.fill(text)
        ta.press("Enter")
        time.sleep(wait)

    def wait_body(needle, seconds=20):
        for _ in range(seconds):
            if needle in pg.inner_text("body"):
                return True
            time.sleep(1)
        return False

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
    send("/pi-notify-smart reminder 2 every 15", 5.0)
    ok_rem = wait_body("reminders [session] -> 2 reminder(s), every 15 min", 16)
    res("reminder <n> every <min> is settable inside the session", ok_rem, pg.inner_text("body")[-160:].replace("\n", " "))
    send("/pi-notify-smart status", 4.0)
    ok_rem2 = wait_body("reminders:", 14) and wait_body("2 reminder(s) every 15 min", 8)
    res("status shows the effective reminder policy + its level", ok_rem2, pg.inner_text("body")[-160:].replace("\n", " "))
    send("/pi-notify-smart reminder default", 4.0)
    ok_rem3 = wait_body("reminders [session]", 14)
    res("reminder default inherits the level above again", ok_rem3, pg.inner_text("body")[-160:].replace("\n", " "))

    print("== browser: /pi-notify-smart test really sends a card ==")
    before = {u for u, _, _ in imap_messages()}
    send("/pi-notify-smart test", 15.0)
    found = wait_new_card(before)
    res("a new card with a #pn: tag landed in the mailbox", bool(found), found[1][:90] if found else "none")
    if not found:
        print(f"\n{ok} browser checks passed, {bad} failed")
        b.close()
        sys.exit(1)
    _, subject, qid, card_mid = found

    print("== browser: answer that card twice by email -> injected into THIS pi-web session ==")
    mid1 = send_reply("Use the PR route, do not merge.", card_mid, qid)
    time.sleep(2)
    send_reply("APPEND: also add the e2e test before the PR.", mid1, qid)

    # the reply must travel: IMAP poll (<=60 s) -> recorded -> session tick (<=10 s) -> transcript
    injected = append_seen = False
    body_txt = ""
    for i in range(100):
        time.sleep(3)
        body_txt = pg.inner_text("body")
        if "[pi-notify-smart" in body_txt:
            injected = True
        if "APPEND #2" in body_txt:
            append_seen = True
        if injected and append_seen:
            break
        if i % 10 == 9:  # keep the view honest: reload the session page, then look again
            pg.reload(wait_until="domcontentloaded")
            time.sleep(2)
    res("the human reply was injected into the pi-web session", injected, f'{body_txt.count("[pi-notify-smart")} mention(s)')
    res("the SECOND reply is injected as an APPEND", append_seen, "looked for 'APPEND #2'")

    print("== browser: the same one command: pause / pages / timeline / service ==")
    send("/pi-notify-smart pause", 5.0)
    res("pause stops the notifications", wait_body("notifications PAUSED", 16), pg.inner_text("body")[-140:].replace("\n", " "))
    send("/pi-notify-smart status", 4.0)
    res("status shows the session is PAUSED", wait_body("PAUSED: no automatic notification", 16), pg.inner_text("body")[-140:].replace("\n", " "))
    send("/pi-notify-smart resume", 4.0)
    res("resume puts the notifications back", wait_body("notifications resumed", 16), pg.inner_text("body")[-140:].replace("\n", " "))
    send("/pi-notify-smart web", 4.0)
    ok_links = wait_body("/settings", 16) and wait_body("/timeline", 8)
    res("web prints the settings + timeline links", ok_links, pg.inner_text("body")[-160:].replace("\n", " "))
    send("/pi-notify-smart timeline status", 8.0)
    res("timeline status answers inside the session", wait_body("timeline:", 18), pg.inner_text("body")[-160:].replace("\n", " "))
    send("/pi-notify-smart service status", 8.0)
    ok_svc = wait_body("systemctl --user status", 18) or wait_body("no systemctl here", 4)
    res("service status answers inside the session", ok_svc, pg.inner_text("body")[-140:].replace("\n", " "))
    send("/pi-notify-smart ttl", 6.0)
    res("ttl shows how long a card stays replyable", wait_body("stays replyable for", 18), pg.inner_text("body")[-140:].replace("\n", " "))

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

    b.close()

print(f"\n{ok} browser checks passed, {bad} failed")
sys.exit(1 if bad else 0)
