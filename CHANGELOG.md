# Changelog pi-notify

## 1.1.0 - 2026-12-02

- **Intensité des notifications automatiques** : `/notify auto light|medium|heavy|off` (alias `/notify light`, `/notify heavy`…) réglable par niveau session/projet/global, résolu session > project > global.
  - `light` : tours ≥ 180 s ; `medium` (défaut) : ≥ 90 s **et** ≥ 3 appels d'outils ; `heavy` : à chaque tour terminé ; `off` : jamais.
  - `/notify auto --min-sec N --min-tools M` pour un réglage fin ; `PI_NOTIFY_AUTO_MODE` / `PI_NOTIFY_AUTO_MIN_SEC` / `PI_NOTIFY_AUTO_MIN_TOOLS` à l'environnement.
- Une règle qui ne porte que l'intensité (ou seulement l'émetteur) ne met plus le niveau inférieur en sourdine.
- Page de réglages : sélecteur d'intensité par niveau.
- `/notify status` affiche le mode effectif, les seuils et le niveau où la règle a été prise.

## 1.0.0 - 2026-12-02

- Paquet Pi installable (`pi install`) : l'extension `pi-notify-auto` est chargée depuis le paquet.
- `/notify` par NIVEAU : session, projet, global ; priorité session > project > global ; `stop` = muet, `unset` = retombe sur le niveau supérieur.
- Sans `/notify`, personne n'est notifié (opt-in strict, aucune dépense de modèle).
- `/notify set-sender` : émetteur par niveau avec droits de la boîte (compte SMTP + mot de passe), refus anti-usurpation, dialogue UI ou `--pass-file`.
- Secrets jamais en clair : refs `file:` (0600) ou `env:`, transmission par stdin, jamais dans les argv ni les logs.
- Réponses email : acceptation strictement liée au routage qui a créé la question (routage gelé), injection dans la session Pi d'origine.
- Page de réglages `http://<lan>:8790/settings`, compatibilité réglages MCP de pi-web (`PI_NOTIFY_*`, opt-in explicite par `PI_NOTIFY_LEVEL`).
- Harnais de tests : 73 assertions hors ligne (niveaux, émetteur, secrets, page web, env MCP, acceptation des réponses).
