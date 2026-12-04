#!/bin/sh
# Runs INSIDE the e2e container: configure pi-notify-smart for the test mail server, install the package into Pi.
set -e
echo "== e2e setup =="
mkdir -p /opt/e2e/secrets /root/.pi/agent

# shims for pi / pi-web (the host installs are bind-mounted read-only under /opt/pi)
cat > /usr/local/bin/pi <<'SH'
#!/bin/sh
exec node /opt/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js "$@"
SH
cat > /usr/local/bin/pi-web <<'SH'
#!/bin/sh
exec node /opt/pi/node_modules/@agegr/pi-web/bin/pi-web.js "$@"
SH
chmod +x /usr/local/bin/pi /usr/local/bin/pi-web

# a COPY of the model settings: the judge uses the same endpoint, the host stays untouched
[ -f /opt/pi-host/settings.json ] && cp /opt/pi-host/settings.json /root/.pi/agent/settings.json
[ -f /opt/pi-host/models.json ] && cp /opt/pi-host/models.json /root/.pi/agent/models.json

# keep ONLY the model settings: the host machine's installed packages/extensions/skills must not
# be re-installed inside the laboratory (that would need the internet and build tools)
node -e '
const fs = require("fs");
const p = "/root/.pi/agent/settings.json";
if (fs.existsSync(p)) {
  const s = JSON.parse(fs.readFileSync(p, "utf8"));
  s.packages = []; s.extensions = []; s.skills = []; s.prompts = []; s.themes = [];
  s.enableInstallTelemetry = false; s.quietStartup = true;
  fs.writeFileSync(p, JSON.stringify(s, null, 2));
}'
grep -o '"packages":[^]]*]' /root/.pi/agent/settings.json | head -1 || true
grep -o '"model"[^,]*' /root/.pi/agent/settings.json | head -1 || echo "(no model settings copied)"

# 1) the sending mailbox + its SMTP/IMAP rights, through the documented non-dialog path.
#    --insecure-tls: the test server uses a self-signed certificate (never the default in production).
cat > /tmp/creds.json <<'JSON'
{ "smtpPass": "e2e-apppassword", "imapPass": "e2e-apppassword" }
JSON
node /opt/pns/cli.mjs prefs set-sender --level global \
  --from 'E2E Agent <e2e-agent@mail.test>' --account mail-e2e \
  --smtp-host mail --smtp-port 3025 --smtp-secure false --smtp-user e2e-agent@mail.test \
  --imap-host mail --imap-port 3143 --imap-secure false --imap-user e2e-agent@mail.test --mailbox INBOX \
  --insecure-tls true --creds-stdin < /tmp/creds.json > /tmp/setsender.json
grep -q '"ok": true' /tmp/setsender.json && echo "set-sender: ok" || { cat /tmp/setsender.json; exit 1; }

# 2) the human of this laboratory (global level) + heavy intensity (notify on every turn)
node /opt/pns/cli.mjs prefs set --level global --to human@mail.test >/dev/null
node /opt/pns/cli.mjs prefs auto heavy --level global >/dev/null

# 3) install the package into this container's Pi (loading the extension is what we test)
pi install /opt/pns >/tmp/pi-install.log 2>&1 || { tail -5 /tmp/pi-install.log; exit 1; }
grep -q "/opt/pns" /tmp/pi-install.log && echo "pi install: ok"

# 4) start the pi-notify-smart service (reply pages + settings + timeline + IMAP polling) and pi-web
nohup setsid node /opt/pns/cli.mjs serve > /opt/e2e/serve.log 2>&1 < /dev/null &
sleep 1
PI_WEB_NO_OPEN=1 nohup setsid node /opt/pi/node_modules/@agegr/pi-web/bin/pi-web.js -p 3199 -H 0.0.0.0 > /opt/e2e/piweb.log 2>&1 < /dev/null &
echo "serve + pi-web started"

# 5) one REAL Pi turn inside the container: that is what loads the extensions
#    (notification + timeline) and what the timeline must then be able to show
mkdir -p /opt/e2e/work
cd /opt/e2e/work && timeout 300 pi -p "Reply with exactly: OK" > /opt/e2e/pi-turn.log 2>&1 || echo "pi turn failed (see pi-turn.log)"
tail -1 /opt/e2e/pi-turn.log

# 6) index the sessions that exist now (this container's own Pi session is in there)
node /opt/pns/cli.mjs timeline index > /opt/e2e/tl-index.json 2>&1 || true
echo "== e2e setup done =="
