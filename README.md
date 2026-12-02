# pi-notify — notifications Pi repondables (email/SMS) + reglages par niveau

**Installe en 2 commandes (Pi / pi-web) :**

```bash
pi install git:github.com/DobricLilujun/pi-notify    # l'extension + le pipeline
# puis, dans n'importe quelle session Pi :
/notify mon.email@gmail.com     # notifier POUR CETTE SESSION
/notify test                    # recevoir une notification de test tout de suite
/notify heavy                   # notifier a chaque tour termine
/notify status                  # qui est notifie, quel emetteur, quelle boite ecoute
```

> L'extension `pi-notify-auto` est chargee par Pi/pi-web au demarrage du serveur : **redemarre** `pi-web`
> apres `pi install` (un `/reload` ne recharge pas le code de l'extension).
> Le pipeline (jugement LLM + email + ecoute IMAP + page de reglages) tourne comme un petit service :
> vois `docs/pi-notify.service.example` pour systemd, ou `node cli.mjs serve`.

**Ce que ca fait :** a la fin d'une tache, Pi juge lui-meme (avec ton propre modele) si un humain doit intervenir ;
si oui il envoie une **carte email repondable** (avec la derniere sortie brute du modele). Tu reponds par mail
(ou depuis `http://<IP-LAN>:8790`), et la reponse est **reinjectee dans la session Pi qui a pose la question**.
Sans `/notify`, **personne n'est notifie** : tout est opt-in, par session / projet / global.

---

# pi-notify

Notifie l'humain quand une tache de Pi se termine — en decidable **si un humain doit intervenir**.

> **Canal UNIQUE = EMAIL Gmail (envoi + reponse). Le SMS est desactive (`sms.enabled=false`).**
> (l'API SMS de Free ne savait pas lire les SMS recus, et le reseau bloque les tunnels publics ; le code SMS reste
> present mais desactive).
> Tu reponds **en repondant simplement au mail** (sujet = `#pn:<question_id>`) -> poll IMAP -> injecte dans Pi.

```
tache finie  ->  LLM de Pi (memes endpoint/cle/modele que settings.json)
                     |
                     +-- needs_human = true  ->  SMS (gratuit, Free Mobile) + email "DECISION REQUISE"
                     +-- needs_human = false ->  notification discrete + email de fin (pas de SMS par defaut)
```

``
Reponse de l'humain  ->  repondeur HTTP (port 8790, systemd) ou poll IMAP
                     ->  inbox.json  ->  pi_get_reply / extension -> pi.sendUserMessage() dans Pi
```

La carte est rendu deux fois :
- **SMS** : carte texte compacte (<= `sms.maxLength` caracteres, Free = HTTP 200)
- **email** : carte HTML + PNG 780x~620 joint (corps de mail = carte, comme un MMS)

## Pieces

| Fichier | Role |
|---|---|
| `server.mjs` | serveur MCP (stdio) : `pi_notify`, `pi_judge_only`, `pi_channel_test` |
| `lib/llm.mjs` | lit `~/.pi/agent/settings.json` + `models.json` et appelle **le modele courant de Pi** (fallback : `pi --print`) |
| `lib/judge.mjs` | prompt de jugement + schema JSON de sortie |
| `lib/card.mjs` | carte texte (SMS) + carte HTML + rendu PNG (playwright, sinon chrome headless) |
| `lib/notify.mjs` | SMS Free (GET `smsapi.free-mobile.fr`), email (nodemailer), anti-ratelimit, anti-doublon 15 min |
| `lib/core.mjs` | pipeline complet |
| `cli.mjs` | tests sans Pi + mode `serve` (repondeur) + `tunnel` |
| `lib/inbox.mjs` | questions envoyees, reponses recues, jetons, TTL |
| `lib/webserver.mjs` | pages de reponse mobiles (boutons + zone de texte libre) |
| `lib/imap.mjs` | lecture des reponses par email (poll IMAP, `#pn:<id>` dans le sujet) |
| `~/.pi/agent/extensions/pi-notify-auto/` | extension : declenche le pipeline tout seul a `agent_settled` |

## Config (`config.json`, chmod 600)

```json
{
  "language": "zh",                       // zh | fr | en  (langue des cartes)
  "sms":   { "enabled": false, "user": "...", "pass": "...",
             "mode": "ping",            // ping = SMS court ; "card" = SMS long (carte complete)
             "policy": "always",        // always = SMS aussi quand rien n'est a decider
             "includeLink": false,      // lien web dans le SMS (inutile hors LAN)
             "pingMaxLength": 90, "maxLength": 480, "maxLengthZh": 240 },
  "email": { "enabled": true, "host": "smtp.gmail.com", "port": 587, "secure": false,   // STARTTLS
             "imap": { "enabled": true, "host": "imap.gmail.com", "port": 993, "secure": true, "mailbox": "INBOX" }, "host": "", "port": 587, "secure": false, "user": "", "pass": "",
             "from": "", "to": "", "policy": "all", "attachCardImage": true },
  "card":  { "renderImage": true, "width": 780 },
  "web":   { "port": 8790, "baseUrl": "http://<IP-LAN>:8790", "adminToken": "", "ttlMinutes": 240 },
  "rateLimit": { "maxPerWindow": 8, "windowMinutes": 20 }
}
```

  // email = canal principal : "policy":"all", "inlineCard":true, "showWebButtons":true

Reponse par email : activer `email.imap` (host/port 993/user/pass) ; `email.imap.enabled=true`.
L'extension relance le poll IMAP toutes les 60 s ; `pi_check_email` le fait a la demande.

### Routage par projet (from / to / compte SMTP+IMAP differents selon le projet)

```jsonc
"email": {
  "from": "Pi Agent <toi@gmail.com>",
  "to": ["toi@gmail.com"],                       // regle par defaut (liste possible)
  "accounts": { "testmail": { "host": "127.0.0.1", "port": 1025, "secure": false,
                              "imap": { "enabled": true, "host": "...", "port": 993, "user": "...", "pass": "..." } } },
  // un projet = nom du dossier de la session (pi-web inclus). `to` = 1 OU PLUSIEURS adresses :
  "projects": {
    // EMETTEUR VERROUILLE : jamais de `from` par projet, l'envoi sort toujours du compte authentifie.
    "mon-api": { "to": ["chef@x.com", "cto@x.com"], "account": "testmail" },
    "mon-projet": { "to": ["toi@gmail.com"] }
  }
}
```

**L'emetteur est unique et verrouille** (`email.from` = le compte SMTP authentifie) : ce qui se regle
par projet, c'est la RECEPTION (`to`, une ou plusieurs adresses) et le compte de lecture `account`.
Un `from` par projet est silencieusement jete (CLI, MCP, page de reglages).

```bash
node ~/pi-notify/cli.mjs route list
node ~/pi-notify/cli.mjs route set <projet> "<from>" "<to1,to2,...>" [compte]   # remplace les destinataires
node ~/pi-notify/cli.mjs route add <projet> "<to2,to3>"                         # ajoute aux destinataires
node ~/pi-notify/cli.mjs route unset <projet>
node ~/pi-notify/cli.mjs route set default "<from>" "<to1,to2>"                 # regle globale
```

**Dans pi-web (recommande, par projet)** : Settings -> MCP -> onglet **PROJECT** (du projet
concerne) -> Add MCP (ou editer `pi-notify`) -> champs Environment :

```jsonc
"env": {
  "PI_NOTIFY_PROJECT": "mon-projet",
  "PI_NOTIFY_DEFAULT_TO": "a@gmail.com,b@gmail.com"
}
```

Le serveur MCP ecrit ces reglages dans `~/pi-notify/config.json` au demarrage :
**il faut relancer la session du projet apres toute modif d'env** (le MCP redemarre).

**Fichier directement** : `~/pi-notify/cli.mjs route set|add|unset|list|detect` ou éditer le `PROJECT`Une notification part vers **toutes** les adresses `to` du projet (un seul mail, multi-destinataires) ;
une reponse est acceptee **depuis n'importe laquelle**. Le bouton mailto repond a la premiere adresse.
**La detection des reponses suit la meme regle** : chaque boite mail distincte (defaut + comptes + projets) est
scenee en IMAP, et une reponse n'est acceptee que si elle arrive dans la boite du projet et vient de l'adresse `to` du projet.

### Une seule notification par session

`notify.oneEmailPerSession=true` + `notify.perSessionCooldownSec=90` : au dela d'un tour de refroidissement, rien n'est
renvoye (sauf `force:true`). `notify.reuseOpenQuestion=true` : une seule question ouverte par projet/session
(la relance met a jour la meme question, meme tag `#pn:`, pas de fil de mails en serie).
Desactive tout pendant un debug : `node ~/pi-notify/cli.mjs pause on|off`.

Policies : `sms.policy` = `decision_only` | `always` | `never` ; `email.policy` = `all` | `decision_only` | `none`.

Env equivalents : `PI_NOTIFY_SMS_USER/PASS`, `PI_NOTIFY_SMTP_HOST/PORT/USER/PASS`, `PI_NOTIFY_EMAIL_FROM/TO`, `PI_NOTIFY_LANGUAGE`.

### Activer l'email

Renseigner un SMTP (fournisseur mail -> **mot de passe d'application**, pas le mot de passe du compte) :

```bash
python3 - <<'EOF'
import json,os
p=os.path.expanduser('~/pi-notify/config.json'); c=json.load(open(p))
c['email'].update(enabled=True, host='smtp.freenbox.net', port=465, secure=True,
                  user='ton@mail', pass='mot de passe d application', from_='ton@mail <ton@mail>', to='ton@mail')
json.dump(c, open(p,'w'), indent=2); os.chmod(p,0o600)
EOF
node ~/pi-notify/cli.mjs channel '{"channel":"email","message":"test pi-notify"}'
```

Fournisseurs testables en France : Free `smtp.freenbox.net:465`, Orange `smtp.orange.fr:465`, Gmail `smtp.gmail.com:587` (mot de passe d'application requis), Zoho/Yandex `:465`.

## Canaux de reponse (l'humain -> Pi)

| Canal | Comment | Reachabilite |
|---|---|---|
| Bouton unique "reponse automatique" + zone de texte | lien dans l'email -> page mobile `http://<ip>:8790/q/<id>?t=<jeton>` | meme LAN (ou tunnel) |
| **Reponse mail (seul canal actif)** | tu reponds au mail recu (le sujet porte deja `#pn:<question_id>`) | **partout**, aucun port entrant |
| CLI local | `node ~/pi-notify/cli.mjs reply <qid> "texte"` | sur la machine |

L'email recu contient : la carte HTML + **la capture inline** (`cid:piCard`, effet MMS) + les boutons LAN
(desactivables : `email.showWebButtons=false`) + l'instruction « reponds a ce mail ».

**Regles de lecture IMAP** (`lib/imap.mjs`) : seuls sont pris les messages dont le sujet contient `#pn:<id>` **et**
qui sont de vraies reponses (`In-Reply-To`/`References` vers le Message-ID note a l'envoi, ou sujet commencant par `Re:`) ;
nos propres notifications sont ignores et marquees vues ; l'expediteur doit etre `email.to` ; corps decode par
`mailparser` (multipart, quoted-printable, base64, text/html, UTF-8/CJK) puis suppression citations + signature.
Si rien n'arrive, la capture de carte peut echouer -> `card_png_error` dans la reponse de l'outil.
Le poll IMAP (`email.imap`) enleve les citations/signatures et gere quoted-printable, base64, text/html et UTF-8/CJK.

Retour dans Pi : `pi_get_reply` (peut **bloquer** jusqu'a 120 s en attendant la reponse) ou injection automatique par
l'extension (`pi.sendUserMessage(..., {deliverAs:"followUp"})`, poll 10 s). Le champ `consumed` evite les doubles injections.

```bash
systemctl --user status pi-notify     # repondeur (port 8790) - deja actif + enable au demarrage
systemctl --user restart pi-notify
node ~/pi-notify/cli.mjs pending      # questions ouvertes + leurs liens
node ~/pi-notify/cli.mjs answers      # reponses recues non injectees
node ~/pi-notify/cli.mjs check-email  # relance le poll IMAP
node ~/pi-notify/cli.mjs pause on|off # interrupteur global (auto-notif + injection) pendant les tests
node ~/pi-notify/cli.mjs tunnel       # cloudflared (voir limite reseau plus bas)
```

*Jetons* : chaque question a un token aleatoire (lien non devinable), TTL 4 h (`web.ttlMinutes`), conservation 7 jours.
Pour `inbox.json` (liste complete), renseigner `web.adminToken` puis appeler `/inbox.json?key=...`.

**Limite reseau** : `cloudflared` obtient une URL `trycloudflare.com` mais le plan de donnees
(HTTPS sortant **port 7844** / QUIC) est coupe par le reseau d'entreprise -> erreur 1033. Solutions :
(a) telephone sur le meme WiFi -> lien `http://<IP-LAN>:8790/...` ; (b) tunnel SSH inverse vers un serveur public ;
(c) reponses par email (IMAP), qui marchent de n'importe ou.

## Utilisation dans Pi

MCP (global, `~/.pi/agent/mcp.json`, exposition `direct`) :

```
mcp__pi_notify__pi_notify        # fin de tache : jugement + carte (+ lien de reponse si decision)
mcp__pi_notify__pi_ask           # question bloquante avec BOUTONS (SMS + email) ; waitSeconds <= 120
mcp__pi_notify__pi_pending       # questions en attente + reponses pas encore lues
mcp__pi_notify__pi_get_reply     # recupere la reponse (peut attendre le clic)
mcp__pi_notify__pi_check_email   # relance le poll IMAP
mcp__pi_notify__pi_judge_only    # juge + carte, n'envoie rien
mcp__pi_notify__pi_channel_test  # test SMS/email
```

```bash
pi mcp list      # pi-notify: connected, 3 tools
```

Extension auto (`~/.pi/agent/extensions/pi-notify-auto/`) : declenche le pipeline a `agent_settled`,
seulement si le run a dure >= `PI_NOTIFY_AUTO_MIN_SEC` (90 s) et fait >= `PI_NOTIFY_AUTO_MIN_TOOLS` (3) appels d'outils.
Commande `/notify [texte]` pour forcer. Desactiver : `PI_NOTIFY_AUTO=0` (auto) et `PI_NOTIFY_INJECT=0` (injection des reponses).
Apres toute modif de config : `/reload` (ou redemarrer Pi).

## Tests de non-regression (harnais local, sans credentiel reel)

```bash
# SMTP + UI de test (bind localhost seulement)
docker run -d --name mailpit --restart=always -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
cp config.json config.test.json   # puis pointer email.host=127.0.0.1 port=1025 from/to test.local
PI_NOTIFY_CONFIG=config.test.json node cli.mjs notify '{"project":"x","status":"needs_decision", ... ,"force":true}'
curl -s http://127.0.0.1:8025/api/v1/messages | head -c 300     # mail recu, Inline carte.png
```
(Mailpit n'expose pas d'IMAP ; la lecture des reponses a ete validee sur le vrai compte Gmail.)
La decoupe du corps est testable unitairement
(`textBody`/`extractAnswer` : quoted-printable, base64, HTML, UTF-8/CJK, suppression des citations) ;
le lien IMAP reel ne sera valide qu'avec un vrai compte mail.

## Tests

```bash
cd ~/pi-notify
node cli.mjs judge   '{"project":"x","task_goal":"...","result":"..."}'   # sans envoi
node cli.mjs notify  '{"project":"x","task_goal":"...","result":"...", "force":true}'
node cli.mjs channel '{"channel":"sms","message":"test"}'
```

Codes retour Free : `200` envoye, `400` parametre manquant, `402` trop de SMS, `403` login/cle invalides, `500` serveur.
Attention : `POST` avec les parametres **dans le body** est rejecte par le serveur Free (400) ; passer par le query string.

## Ce que voit l'humain dans le mail

1. en-tete (type + projet + priorite)
2. **la derniere sortie du modele, mot pour mot** (`output` passe par `pi_notify`/l'extension; ne pas la resumer)
3. la question, **un seul bouton** (reponse automatique pre-remplie) + zone de texte libre
4. la mention « ou reponds a ce mail, sujet = `#pn:<id>` »

## Pi-Web : les extensions se chargent au demarrage du serveur

Changer `~/.pi/agent/extensions/pi-notify-auto/index.mjs` necessite de **redemarrer le
processus pi-web** (`Ctrl+C` puis relance, ou kill + relance) : `/reload` dans une session
ne recharge PAS le code des extensions. Les sessions survivent (fichiers sur disque).
Verifier le chargement : `cat ~/.pi/agent/extensions/pi-notify-auto/debug.log`
(ligne `extension chargee vN...` a l'heure du redemarrage).

## Repondre a n'importe quelle notification

`done` comme `decision` creent une question de reponse (#pn:<id>) : le mail contient un bouton
qui ouvre un brouillon deja cible sur la boite surveillee. Corps pre-rempli :
`email.autoReplyText` (decision) ou `email.continueReplyText` (done/echec, par defaut `追加要求：`)
-> l'humain peut enchaainer de nouvelles exigences. `no_reply: true` desactive la question pour un envoi.

## Installation en tant que paquet Pi

Le projet est un **paquet Pi** (mot-cle `pi-package`) : l'extension `pi-notify-auto` est chargee depuis le paquet,
plus depuis `~/.pi/agent/extensions`.

```bash
pi install /home/ubadmin/pi-notify     # ou: pi install npm:pi-notify une fois publie sur npm
pi list                                 # la source apparait (../../pi-notify)
pi remove /home/ubadmin/pi-notify       # desinstaller
pi -e /home/ubadmin/pi-notify           # essaie pour UNE invocation, sans toucher aux reglages
```

- `package.json` declare `pi.extensions = ["./extensions/pi-notify-auto.mjs"]` + `pi.changelogPath`.
- L'extension resout `cli.mjs` **relativement au paquet** (sinon `~/pi-notify`), et le log de debug dans
  `~/.pi/agent/extensions/pi-notify-auto/debug.log` (`PI_NOTIFY_DEBUG_LOG` pour deplacer).
- Le serveur MCP (`server.mjs`) et le service systemd restent declares separement (`~/.pi/agent/mcp.json`,
  `systemctl --user status pi-notify`) : le paquet fournit l'extension + le pipeline, pas l'enregistrement MCP.
- Publier sur npm : `cd ~/pi-notify && npm publish` (le mot-cle `pi-package` rend le paquet visible dans la
  galerie pi). Tant que ce n'est pas publie, `pi install` accepte le chemin local ou `git:`.

## Reglages par NIVEAU (session / project / global)

Ordre de priorite, du plus specifique au plus general : `session > project > global`.
**Aucune regle a aucun niveau = personne n'est notifie** (opt-in explicite).
Chaque niveau porte : `enabled`, `to[]`, `from` (emetteur), `account` (droits de la boite emettrice), `smtp{}`, `imap{}`.

```jsonc
// config.json -> email
"global":   { "enabled": false, "to": ["a@gmail.com"] },
"projects": { "mon-projet": { "enabled": true, "to": ["b@gmail.com"], "from": "These <these@agency.com>", "account": "gmail-these" } },
"sessions": { "<uuid de session Pi>": { "enabled": true, "to": ["c@gmail.com"], "project": "mon-projet", "cwd": "/chemin" } },
"accounts": { "gmail-these": { "smtp": { "host":"smtp.gmail.com","port":587,"user":"these@agency.com","passRef":"file:.../secrets/gmail-these.smtp.txt" },
                                 "imap": { "host":"imap.gmail.com","port":993,"user":"these@agency.com","mailbox":"INBOX","passRef":"file:..." } } }
```

### `/notify` (extension `pi-notify-auto`, dans n'importe quelle session Pi / pi-web)

| commande | effet |
|---|---|
| `/notify` ou `/notify status` | etat de CETTE session : qui est notifie, quel emetteur, quelle boite ecoute, chaines des niveaux |
| `/notify a@x.com[,b@x.com]` | notifier ces adresses pour CETTE session + ecouter leurs reponses |
| `/notify add` / `/notify remove <email>` | ajouter / retirer une adresse de la session |
| `/notify stop [<email>]` | retirer une adresse ; sans adresse (ou derniere retiree) = session MUETTE |
| `/notify unset` | supprimer la regle de la session (retombe sur project/global) |
| `/notify project <emails>` / `project stop` / `project unset` | tout le PROJET |
| `/notify global <emails>` / `global stop` / `global unset` | TOUT Pi |
| `/notify set-sender <email> [--session\|--project\|--global] [--account nom] [--with-creds]` | emetteur du niveau + droits de la boite (dialogue interactif : SMTP host/port/user, mot de passe, IMAP) |
| `... --pass-file <fichier> [--imap-pass-file <fichier>] [--no-prompt]` | meme chose **sans dialogue** : le mot de passe est lu dans un fichier que l'humain a prepare (jamais dans les argv, jamais affiche), puis re-stocke en `file:` 0600 |
| `/notify auto light\|medium\|heavy\|off` (alias `/notify light`, `/notify heavy`, …) | **intensite** de la notification automatique : `light` = tours >= 180 s, `medium` = >= 90 s ET >= 3 appels d'outils (defaut), `heavy` = a chaque tour termine, `off` = jamais automatique. Se regle aussi par niveau (`--project`, `--global`) et se resout session > project > global |
| `/notify accounts` | comptes enregistres (le mot de passe n'est jamais affiche) |
| `/notify test` | notification de test immediate pour verifier le routage |

### Emetteur : regle de securite

L'emetteur peut changer par niveau, **mais seulement vers une boite dont on possede les droits** :
l'adresse demandee doit etre exactement le `smtp.user` du compte utilise, et ce compte doit avoir un mot de passe.
Sinon la regle est REFUSEE (pas de repli silencieux sur le mot de passe global = pas d'usurpation d'identite).

Les mots de passe ne vivent **jamais** dans `config.json` : seulement une reference
`file:` (fichier `secrets/<compte>.<smtp|imap>.txt`, mode `0600`) ou `env:NOM` (reglable dans les settings MCP de pi-web).
Ils ne transitent **jamais** par les argv (`--creds-stdin`) et n'apparaissent dans aucune sortie, log ou page web.
Le mot de passe global herite de l'ancienne config (champ `email.pass` en clair) a ete migre vers
`secrets/global.smtp.txt` / `secrets/global.imap.txt` (0600) + references `file:`.

Certains contextes d'interface (dont la commande `/notify` dans pi-web) n'affichent pas les dialogues de saisie :
l'extension ne bloque **jamais** la session (delai `PI_NOTIFY_PROMPT_TIMEOUT_MS`, 45 s par defaut) et explique les
deux voies alternatives : page reglages (champs mot de passe) ou `--pass-file` / env MCP.
Un nom d'emetteur avec espaces (`Mon Agent <a@b.com>`) est recolle correctement par la commande.

### Intensite de la notification automatique (`/notify auto`)

| mode | regle |
|---|---|
| `light` | seulement les tours **longs** : >= 180 s (le nombre d'appels d'outils n'est pas compte) |
| `medium` | **defaut** : >= 90 s **et** >= 3 appels d'outils |
| `heavy` | **a chaque tour termine** (0 s, 0 appel) |
| `off` | aucune notification automatique ( `/notify test` et les notifications forcees marchent toujours) |

```bash
/notify heavy                 # cette session
/notify light --project       # tout le projet
/notify auto off --global     # eteint l'auto partout
/notify auto --min-sec 45 --min-tools 2   # reglage fin (custom)
```

- Le reglage est stocke dans la regle du niveau (`"auto": "heavy"`), resolu **session > project > global**,
  et une regle qui ne porte que `auto` (ou seulement l'emetteur) **ne rend pas muet** le niveau inferieur.
- Une regle explicitement muette (`/notify stop`) reste muette : `auto` ne rallume pas la notification.
- A l'env (par process) : `PI_NOTIFY_AUTO_MODE=light|medium|heavy|off`, `PI_NOTIFY_AUTO_MIN_SEC`, `PI_NOTIFY_AUTO_MIN_TOOLS`, `PI_NOTIFY_AUTO=0` (coupe-circuit).
- Les notifications repetees restent protegees : une question deja ouverte ne re-emet pas de mail (sauf `force`), et le delai minimal entre deux relances est `notify.perSessionCooldownSec`.

### Opt-in strict (le defaut = personne n'est notifie)

L'environnement MCP ne peut pas allumer la notification tout seul :
`PI_NOTIFY_DEFAULT_TO` seul = **suggestion** enregistrree (niveau global laisse desactive) ;
il faut `PI_NOTIFY_LEVEL=project` (+ le `cwd` du child MCP ou `PI_NOTIFY_PROJECT`) ou `PI_NOTIFY_LEVEL=global`
pour que ce soit un choix explicite de l'humain. Les comptes (droits SMTP/IMAP) sont enregistres dans tous les cas :
un credential n'est pas un opt-in.

### Routage gele d'une question

`q.route` (niveau, destinataires, boite IMAP) est ecrit a la **creation** de la question et n'est plus jamais remplace :
elargir le reglage ensuite (global, autre niveau) ne donne le droit de repondre a aucune question deja partie.

### Trois facons de regler (memes donnees)

1. **`/notify ...`** dans la session (session / projet / global).
2. **Page reglages** `http://<lan>:8790/settings` : niveaux, emetteur par niveau, comptes + champs mot de passe, test d'envoi.
3. **pi-web → Settings → MCP** (globale ou par projet) sur le serveur `pi-notify`, via `env` :
   `PI_NOTIFY_DEFAULT_TO`, `PI_NOTIFY_DEFAULT_FROM`, `PI_NOTIFY_PROJECT`, `PI_NOTIFY_LEVEL=session|project|global`,
   `PI_NOTIFY_ACCOUNT`, `PI_NOTIFY_SMTP_HOST/PORT/SECURE/USER/PASS`, `PI_NOTIFY_IMAP_HOST/PORT/USER/MAILBOX/PASS`.
   Le child MCP demarre avec le dossier de la session comme `cwd` : pi-notify en deduit le projet automatiquement.

### Ecoute des reponses

`watchedMailboxes()` agrge les boites de TOUS les niveaux (global, projets, sessions, comptes) : une regle
session qui choisit un autre compte IMAP fait surveiller cette boite. Une reponse n'est acceptee que si
(1) elle arrive dans la boite du routage qui a envoy la question (`q.route.imapKey`), et (2) son expediteur
est dans la liste de destinataires **de ce niveau** (`q.route.to`). Les regles sont testees dans `test/reply.test.mjs`.

## Tests

```bash
node test/all.mjs      # 69 assertions : niveaux, priorit, muet, emetteur+droits, secrets, page web, env MCP (opt-in strict), routage gele, acceptation des reponses
```
Tout tourne dans des sandbox (`PI_NOTIFY_CONFIG`, `PI_NOTIFY_RUN_ROOT`, `PI_NOTIFY_INBOX`, `PI_NOTIFY_STATE`,
`PI_NOTIFY_SECRETS_DIR`) : l'tat reel n'est jamais touch.

## Seuil de decision (ce qui declenche une alerte humaine)

Question posee / options a choisir / blocage sur credentials, acces, argent, action physique / action irreversible a confirmer
/ tests echoues touchant a une decision produit / resultat qui contredit l'objectif. Sinon : notification de fin simple.
