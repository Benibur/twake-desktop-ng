# Interface Electron de Twake Desktop NG (lot 6)

Application Electron 45 + Vite + React 18 + TypeScript, avec **cozy-ui** (148) et
**@linagora/twake-css** (ADR 005). Elle ne calcule rien de la synchronisation : elle s'abonne au service
de synchronisation (`twake-sync`) par son API locale JSON-RPC et affiche ce qu'il rapporte
(architecture § 2 et § 6, ADR 004).

| Écran | Fichier | Maquette |
|---|---|---|
| Assistant de premier lancement (adresse → autorisation OAuth intégrée → emplacement → hors ligne → terminé) | `src/renderer/views/Wizard.tsx` | `connexion.html` |
| Fenêtre principale « Twake Desktop » (état, raccourcis, applications Twake de l'espace, activité), toujours rouvrable | `src/renderer/views/Panel.tsx` (mode `main`), `src/renderer/AppsLauncher.tsx` | — |
| Menu natif de la barre système (Linux) + fenêtre « Activité » | `src/shared/trayMenu.ts`, `src/renderer/views/Panel.tsx` | `barre-systeme.html` |
| Panneau riche ancré à l'icône (Windows, macOS) | `src/renderer/views/Panel.tsx` | `barre-systeme.html` |
| Préférences (Hors ligne, Cache et espace disque, Réseau, Compte, Avancé) | `src/renderer/views/Preferences.tsx` | `preferences.html` |
| Résolution des conflits (liste, modifié des deux côtés, supprimé sur le serveur) | `src/renderer/views/Conflict.tsx` | `conflit.html` |
| Lanceur (raccourci global : dossiers, fichiers, applications, commandes) et Préférences › Lanceur | `src/renderer/views/Launcher.tsx`, `LauncherPrefs.tsx`, `src/main/launcher.ts` | `lanceur.html` |

| Modifications refusées par le serveur (P26 : raison en français, « Réessayer », « Annuler la modification ») ; refus d'un drive partagé passé en lecture seule, regroupés par drive (P48 : « Envoyer maintenant », « Annuler ») | `src/renderer/RefusedChanges.tsx` (fenêtre principale) | — |

Captures (Linux, conteneur `tdesk-e2e`) : `screenshots/` (`01-` assistant, `02-` menu, `03-` Activité,
`04-` panneau, `05-` préférences, `06-` conflits, `07-` avec le vrai `twake-sync`, `08-` éditeur Office,
`10-` fenêtre principale ; `11-vm-` : paquet installé dans la VM Ubuntu 24.04, fenêtres au premier plan sous GNOME Wayland,
menu lu par D-Bus dans `11-vm-menu-dbus.json`, par `tests/demo/vm-check-package.sh` ; `12-apps-` : applications Twake
en fenêtres, Drive en ligne, hors ligne, action refusée, écritures hors ligne, réseau rétabli, `12-apps-16` à `19` :
Accueil en ligne, hors ligne, action refusée, réseau rétabli, `bin/e2e apps`).

**Image de marque Twake** : logo officiel Twake (`src/shared/twakeMark.ts`, tracés du logo Twake Workplace de
cozy-stack) pour l'icône de l'application, de la barre système (avec une pastille d'état) et des fenêtres ; thème
Twake de cozy-ui (forcé en clair) et palette `@linagora/twake-css` ; fond décoratif de l'accueil Twake
(`--twake-hero`, repris de l'assistant redessiné de cozy-desktop). Aucun logo Cozy.

**Icônes de fichiers** : les mêmes que Twake Drive NG (`@linagora/twake-icons` 3.5 : `getFileTypeIcon(nom, mime)`
pour un fichier, `FileTypeFolder` pour un dossier, `FileTypeSharedDrive` pour un drive partagé), par une seule aide,
`src/renderer/fileIcon.tsx` (`FileIcon`) : activité, en attente, conflits, modifications refusées, fichiers en cache
des Préférences, arborescence hors ligne, résultats et aperçu du lanceur.

**Menu de la barre système** (même ordre dans le menu du clic droit et le pied du panneau Windows/macOS) : état
(et quota), **Ouvrir Twake** (fenêtre « Accueil » : l'application `home` de l'espace, P37), **Synchronisation et activité**
(ancien « Ouvrir Twake Desktop », renommé le 2026-12-22, P53 ; fenêtre principale : état de la synchro, activité, préférences), **Rechercher…** (le lanceur, P41), **Préférences**,
**Répertoires synchronisés** (le point de montage dans le gestionnaire de fichiers) ; puis « Activité récente ▸ »
(avec « Afficher toute l'activité… »), conflits ; puis pause / reprise, **Ouvrir Twake web** (l'espace Twake dans le
navigateur), Quitter. « Ouvrir Twake » et « Rechercher… » ont été ajoutés le 2026-12-22 sans changer l'ordre décidé
par Ben. Le **panneau Windows/macOS** les a aussi en bas (P54) : une ligne « Accueil » | « Rechercher… » au-dessus
des boutons Synchronisation (fenêtre principale), Préférences, Répertoires synchronisés, pause, Twake web.
**Activer l'application** ouvre l'**Accueil** (fenêtre `home`, ouverte connectée par un code de session, ADR 025) :
relancer l'application (liste des applications, autre `twake-desktop-ng` sans argument : verrou d'instance unique),
clic sur l'icône du Dock (macOS, événement `activate`, ignoré les 3 premières secondes), démarrage sans `--hidden`
(donc pas par l'entrée de démarrage de session). Sans compte : l'assistant. GNOME sans icône de barre système : la
fenêtre principale, comme avant. La fenêtre principale reste accessible par « Synchronisation et activité » et par le menu
Fenêtre › Twake Desktop NG des fenêtres d'applications.

**GNOME sous Wayland** : Mutter refuse le focus à une fenêtre ouverte depuis le menu de l'icône (pas de jeton
xdg-activation) et la place *sous* la fenêtre active : « Afficher toute l'activité… » semblait ne rien faire.
L'application passe donc par XWayland : dans une session Wayland, elle se relance aussitôt avec
`--ozone-platform=x11` (`app.commandLine.appendSwitch` arrive trop tard : plus aucune fenêtre) ;
`TDESK_OZONE=wayland` ou `--ozone-platform=wayland` pour l'éviter et met la fenêtre au premier plan
(`present()` : bref « toujours au-dessus »). Fichiers et le navigateur sont lancés par `gtk-launch` sous X11
(jeton de démarrage) pour venir au premier plan, sauf si Fichiers montre déjà ce dossier dans une fenêtre
(simple notification « … est prêt », comportement de Fichiers). Vérifié dans la VM Ubuntu 24.04 (ADR 023).

**Éditeur Office intégré (lot 7)** : `src/office/`, documenté à part dans `README-office.md` (OnlyOffice en ligne
et hors ligne, bascule, éditeurs pris chez la plateforme, coopération avec le service, `bin/e2e office`).

## Organisation

```
src/service/      contrat de l'API (contract.ts), client JSON-RPC typé (client.ts), transports (transport.ts),
                  service simulé (mock/ : serveur, scénarios, CLI)
src/shared/       textes et modèles partagés : present.ts (état → titres, lignes d'activité), trayMenu.ts, ipc.ts
src/main/         processus principal : main.ts (fenêtres, icône, IPC), oauth.ts, config.ts (réglages + secrets),
                  system.ts (vérifications, disque, lancement au démarrage), icons.ts (icônes dessinées en code)
src/preload/      pont `window.twake` (contextIsolation, sandbox)
src/apps/         applications Twake en fenêtres, interception et Drive hors ligne (lot 8)
src/renderer/     React : une seule page, la vue vient de `?view=`
tests/unit/       vitest (client ↔ service simulé sur un vrai socket, textes, menu, OAuth, secrets)
tests/e2e/        Playwright pour Electron dans tdesk-e2e (run-e2e.mjs), lecture/clic du menu par D-Bus (dbusmenu.py)
tests/integration/  même interface contre le vrai twake-sync (real-service.mjs)
stubs/            mui-bottom-sheet vide (dépendance git de cozy-ui refusée par pnpm 12, jamais affichée)
```

## Commandes

```
pnpm install                    # à la racine du dépôt (espace de travail pnpm : app/, tests/e2e/)
pnpm --filter twake-desktop-ng-app setup      # binaire Electron (node node_modules/electron/install.js)
cd app
pnpm build                      # main + preload + service simulé (esbuild) et interface (vite) dans dist/
pnpm typecheck && pnpm test     # TypeScript + tests unitaires (vitest)
pnpm start -- --service=mock:conflict          # lance l'application avec le service simulé (scénario « conflit »)
pnpm mock --socket /tmp/s.sock --scenario syncing --animate   # service simulé seul, pour un autre client
bin/e2e app                     # (racine) tests de bout en bout + captures dans app/screenshots/
bin/e2e app-real                # (racine) interface + client contre le vrai twake-sync, instance ui
```

Pour lancer l'interface sur un poste avec écran : `pnpm build && pnpm start` (sans `--service`, elle se
connecte au socket du vrai service, `~/.local/share/twake-desktop/twake-sync.sock`).

### Options (ligne de commande ou variables d'environnement)

| Option | Variable | Effet |
|---|---|---|
| `--service=mock[:scénario]` | `TDESK_SERVICE` | service simulé dans le processus principal, sur `<userData>/run/mock-service.sock` ; scénarios : `up_to_date`, `syncing`, `offline`, `conflict`, `error`, `paused`, `starting` |
| `--service=socket:/chemin` | `TDESK_SERVICE` | autre socket (défaut : socket du vrai service) |
| — | `TDESK_SERVICES` | plusieurs comptes (ADR 034) : `{"<id du compte>": "mock:…" \| "socket:/chemin"}` ; le service simulé d'un compte écoute sur `<userData>/run/mock-<id>.sock` |
| — | `TDESK_TEST_ACCOUNTS` | tests (avec `TDESK_TEST=1`) : comptes donnés sans assistant, `[{url, name, deviceName, label?, mountPoint?}]` ; `TDESK_TEST_TOKEN_FILES` : `{"<id>": fichier de jeton}` |
| `--tray-mode=panel\|menu` | `TDESK_TRAY_MODE` | force le panneau ancré (Windows/macOS) ou le menu natif (Linux) ; sert à tester le panneau sous Linux |
| `--open=main\|wizard\|activity\|preferences\|conflict\|panel` | `TDESK_OPEN` | ouvre une fenêtre au démarrage |
| `--app=<slug>` [`--account=<id>`] | | ouvre la fenêtre d'une application Twake (aussi à une instance déjà lancée) ; commande des applications épinglées (Windows) et des entrées de bureau des fenêtres d'applications (Linux) |
| `--hidden` | — | démarrage de session : aucune fenêtre (sinon la fenêtre principale s'ouvre) |
| — | `TDESK_OZONE=wayland` | garde Wayland natif (par défaut : XWayland dans une session Wayland, voir plus haut) |
| — | `TDESK_USER_DATA` | dossier des données (réglages, secrets, journaux) ; forcé en 700 |
| — | `TDESK_PASSWORD_STORE` | `--password-store` de Chromium (plus utilisé pour le compte) |
| `--sync-bin=` | `TDESK_SYNC_BIN` | chemin de `twake-sync` (compte dans le coffre, service) |
| — | `TDESK_SERVICE_MODE` | `systemd` ou `spawn` (processus détaché) ; défaut : systemd si `systemctl --user` répond |
| — | `TDESK_MOCK_ANIMATE=1` | le scénario `syncing` progresse puis se termine |
| `--launcher` | — | ouvre le lanceur ; l'application déjà lancée le reçoit (instance unique) : commande du raccourci GNOME sous Wayland |
| — | `TDESK_SINGLE_INSTANCE=1` | instance unique aussi en test (seconde instance `--launcher`) |
| — | `TDESK_LAUNCHER_KEEP=1` | le lanceur ne se ferme pas à la perte du focus |
| — | `TDESK_LAUNCHER_PORTAL=0` | ne pas essayer le portail GlobalShortcuts (Wayland) |
| — | `TDESK_LAUNCHER_OPEN=1` | en test, ouvrir vraiment les fichiers choisis dans le lanceur (sinon notés seulement) |
| — | `TDESK_TEST=1` | crochets de test (`globalThis.__tdesk`), panneau qui ne se ferme pas à la perte du focus |

## Connexion (OAuth 2, `src/main/oauth.ts`)

1. L'adresse saisie est normalisée (`ben` → `https://ben.twake.app`, `ben-drive.twake.app` → `ben.twake.app`) et
   vérifiée par `GET /public/prelogin` (404 si l'espace n'existe pas ; donne aussi le nom public).
2. Enregistrement dynamique : `POST /auth/register` avec `client_kind: "desktop"`,
   `client_name: "Twake Desktop NG (<nom de la machine>)"`, `software_id: github.com/Benibur/twake-desktop-ng`,
   `redirect_uris: ["http://localhost/twake-desktop-ng/oauth/callback"]`.
3. `GET /auth/authorize` avec PKCE (S256) et `state`, chargé dans une `WebContentsView` intégrée à l'assistant,
   dans la **partition persistante des fenêtres d'applications** (`persist:twake-apps`, lot 8, ADR 018) : le cookie
   de session web Twake (« Se souvenir de moi ») est gardé et ouvre ensuite les applications sans seconde connexion ;
   le jeton OAuth de l'appareil ne va jamais dans une page. La redirection vers l'adresse
   de rappel est interceptée (`webRequest.onBeforeRequest`), jamais chargée : pas de serveur local.
4. `POST /auth/access_token` (code + `code_verifier`). Portée : **`*`** (ADR 025, depuis le 2026-12-22 ; avant :
   `io.cozy.files io.cozy.settings:GET io.cozy.apps:GET`). cozy-stack demande alors, une fois, le **code à 6 chiffres
   reçu par e-mail** sur sa page d'autorisation ; l'assistant l'explique au-dessus du cadre (étape `email-code`).
   **Connexion automatique des applications** (`src/main/autologin.ts`) : avant d'ouvrir une application Twake sans
   session web dans la partition, ou dans le navigateur, `POST /auth/session_code` avec le jeton de l'appareil, puis
   `https://<application>/?session_code=…` (code à usage unique, jamais journalisé ni gardé). Session perdue (renvoi
   vers `/auth/login`) : nouveau code, au plus une fois par minute et par fenêtre. Installation antérieure (portée
   réduite) : Préférences › Compte › « Autoriser… » (même client, la synchro continue), proposé aussi une fois à la
   première fenêtre d'application. Tests : la page de code est remplie avec le code lu dans Mailpit par un assistant
   côté hôte (`tests/e2e/mailpit.mjs serve`) ; `tests/e2e/full-account.mjs` fait le même parcours sans navigateur.
5. Le compte (`instance`, `client_id`, `client_secret`, `registration_access_token`, jetons d'accès et de
   rafraîchissement) est enregistré **dans le coffre du système**, là où le service le lit (ADR 015, schéma dans
   `core/README.md` § « Compte et jetons ») : l'interface lance `twake-sync account save` (JSON sur l'entrée
   standard ; `src/main/account.ts`). Plus aucun secret dans `<userData>`. Refus si aucun coffre n'est disponible.
6. Étape 3 → 4 : l'interface **installe et démarre le service** sur le point de montage choisi
   (`src/main/service.ts`) ; l'étape 4 affiche l'arborescence réelle (`tree.list`, réessayée tant que le service
   démarre). « Terminer » attend le service (synchro initiale) puis épingle les dossiers choisis.
7. « Déconnecter cet appareil » : arrêt et désactivation du service, `DELETE /auth/register/:client_id` (l'appareil
   disparaît de la liste des appareils connectés), `twake-sync account delete`, fin de la session web **sur le
   serveur** (P47 : `DELETE /auth/login` exige le jeton d'application d'une page Twake ; il est lu dans la page,
   `data-cozy` ou `data-cozy-token`, et la requête part de la page, dans un monde isolé : une fenêtre d'application
   ouverte, sinon une fenêtre cachée de l'Accueil ; le jeton n'est ni journalisé ni sorti de la page ; journal
   `apps-signout` : `ended`, `no session`, `skipped` hors ligne), puis partition des applications et copies effacées,
   retour à l'assistant. Vérifié : la session disparaît de la liste des connexions du compte (`bin/e2e apps`,
   `ONLY=logout`).
8. Autorisation refusée par le serveur (`status.error_kind = auth_expired`, le service n'a pas pu rafraîchir) :
   bandeau « Reconnexion nécessaire » → « Reconnecter… » (déconnexion puis assistant).

## Applications Twake en fenêtres, Drive hors ligne (lot 8, `src/apps/`)

Détail et limites mesurées : `docs/architecture/applications-pwa.md` § 9 ter (ADR 018).

- **Lanceur** (fenêtre principale) : toutes les applications installées (`GET /apps/` avec le jeton de l'appareil,
  sauf `onboarding` et celles que l'espace cache de son Accueil web, `GET /settings/flags`), liste gardée dans
  `<userData>/apps.json` ; un clic ouvre l'application **dans sa fenêtre**.
- **Fenêtres** (`windows.ts`) : une `BaseWindow` par application, page dans une `WebContentsView` de la partition
  `persist:twake-apps` (bac à sable, aucun pont, aucune IPC), bandeau d'information de Twake Desktop NG au-dessus
  (vue séparée), titre « Application — domaine », menu Navigation / Fenêtre. Liens : même application → même
  fenêtre, autre application de l'espace → sa fenêtre, pages de connexion de l'espace → même fenêtre, le reste →
  navigateur par défaut. Fermer la fenêtre, recharger la page ou quitter demande d'abord à la page, comme dans un
  navigateur (`leave`) : elle a quatre secondes pour envoyer ce qui vient d'être tapé (OnlyOffice, Notes). Sinon, et
  tout de suite hors ligne, une question propose « Annuler » ou « Fermer quand même ».
- **Interception** : `protocol.handle('https')` sur la partition. Requêtes vers `errors.cozycloud.cc` → 204 (jamais
  envoyées). En ligne, passage au réseau par `net.request` (cookies de la partition, redirections rendues à
  Chromium) ; la fenêtre Drive garde des copies utiles (`cache.ts`, `<userData>/apps-cache/drive/`, jeton de la page
  retiré). Hors ligne (état `status.offline` du service, ou requête échouée), la fenêtre Drive est servie par
  `drive-offline.ts` : arborescence par `tree.list` / `item.info` du service, contenus lus dans le montage
  (seulement s'ils sont sur l'appareil), copies gardées pour le reste. `navigator.onLine` est forcé à vrai dans
  Drive (`preload.ts`, rien d'exposé à la page).
- **Écritures hors ligne** (deuxième étape, § 9 quater) : créer un dossier, importer un fichier (et « Remplacer »),
  renommer, déplacer, mettre à la corbeille sont faits **dans le dossier Twake Drive** (le montage : `mkdir`,
  `rename`, `rm -r`, écriture ; `mountFiles` dans `drive-offline.ts`), comme depuis l'Explorateur : le service les
  met en file avec des identifiants `tmp-…` et les envoie au retour du réseau (l'interception n'envoie jamais rien
  elle-même, ADR 016). Réponse : le document de l'élément tel que le service le décrit ensuite. Le reste (partages,
  favoris, restauration, copie…) reçoit un 503 « Hors ligne : action disponible au retour du réseau. » et le
  bandeau le dit.
- **Partages hors ligne** (P6 b, 2026-12-22) : `GET /sharings/doctype/io.cozy.files`, `/sharings/drives` et
  `/sharings/:id` sont répondus depuis les partages gardés par le service (`sharings.list`, `sharings.get`), plus frais
  que la dernière réponse vue en ligne ; repli sur celle-ci si le service ne sait pas répondre.
- **Vues et contenus hors ligne** (troisième étape, § 9 quinquies) : Récents, Favoris et les requêtes
  `referenced_by` sont répondus par le service (`files.query`, puis le même sous-ensemble de Mango), plus seulement
  par la dernière réponse vue en ligne ; favori et références des documents viennent du service. Contenus servis
  **en flux** depuis le montage, avec les requêtes partielles (`Range` → 206) ; les imports hors ligne sont écrits
  **en flux** dans le dossier Twake Drive (plus de copie en mémoire, plus de limite de taille, H.2). Vignettes :
  celles du serveur gardées en ligne, sinon faites sur l'appareil pour une image PNG/JPEG disponible hors ligne
  (`nativeImage`). En ligne, les contenus de fichiers ne sont plus copiés en mémoire par l'interception.
- **Préchargement** (`prefetch.ts`, `AppWindows.prefetchApps` : Drive puis l'Accueil, P56) : en arrière-plan quand l'appareil est en ligne
  (20 s après le démarrage, 5 s après la connexion de l'assistant, au retour du réseau, toutes les 6 h), les fichiers
  de la version installée de Drive (paquet `GET /apps/drive/download/<version>` avec le jeton de l'appareil, borné à
  64 Mo) puis, si la page n'est pas gardée ou si la version a changé, une **visite cachée** de Drive avec la session
  web (page rendue par la plateforme, réglages, Récents, Partages, Favoris). Drive s'ouvre alors hors ligne même s'il
  n'a jamais été ouvert en ligne sur l'ordinateur. Version notée dans `apps-cache/drive/prefetch.json` ; rien n'est
  refait tant qu'elle ne change pas (une requête).
- **Accueil (application `home`, P37)** : fenêtre ouverte par « Ouvrir Twake » et par l'activation de l'application
  (voir le menu de la barre système). **Hors ligne en lecture seule** (`app-offline.ts`, `KEPT_APPS` dans
  `windows.ts`) : en ligne, ses fichiers et ses lectures de l'espace (GET, POST `_find`…) sont gardés dans
  `<userData>/apps-cache/home/` (jeton d'application retiré des pages et des réponses JSON ; jamais `/auth`,
  `/realtime`, `/apps/:slug/open`, contenus de fichiers) ; hors ligne, ces copies répondent, chaque écriture
  (installer une application, lancer un connecteur, changer un réglage) reçoit un 503 « Hors ligne : action disponible
  au retour du réseau. » et le bandeau « cette action sera disponible au retour du réseau » ; bandeau permanent
  « Accueil affiche les dernières informations vues en ligne, en lecture seule » ; retour du réseau : rechargement
  automatique avec le bandeau habituel. `navigator.onLine` forcé à vrai comme pour Drive. Mesuré : 34 à 44
  réponses, 8 Mo (alice). **Préchargé comme Drive** (P56, `prefetchApp('home')`, après Drive dans `prefetchApps`) :
  paquet de la version de home et visite cachée, seulement quand la version change ; l'Accueil s'ouvre donc hors ligne
  même s'il n'a jamais été ouvert en ligne sur l'ordinateur (home 1.96.0 : 27 fichiers, 9 Mo, 8,7 s). Sans
  préchargement réussi (jamais en ligne depuis l'installation) : page « a besoin du réseau ».
- **Retour du réseau** : bandeau « Connexion rétablie : Twake Drive se met à jour… » (ou « envoi des modifications
  faites hors ligne… » : la page attend alors que la file du service soit vide, au plus 60 s), rechargement
  automatique, puis « … est à jour ». Autres applications hors ligne : page « a besoin du réseau », rechargée au retour.
- **Application qui ne répond pas** alors que l'espace répond (`GET /version`) : page « … ne répond pas », sans passer
  hors ligne ; l'application est redemandée après 5 s, puis de moins en moins souvent (60 s au plus).
- La bannière de Drive « Installez Twake Drive pour ordinateur » est masquée dans la fenêtre Drive (règle de style
  `DRIVE_CSS`, `insertCSS`, G.5), comme le bloc « Gagnez du temps ! Installez l'outil de synchronisation… » que Drive
  affiche sous un fichier sans aperçu.
- **Documents Office** ouverts depuis Drive (route `#/onlyoffice/<id>` ou visionneuse `#/…/file/<id>` d'un docx,
  xlsx, pptx) : éditeur de Twake Desktop NG (`src/office`), par le montage quand le service connaît le fichier.
- Crochets de test (`TDESK_TEST=1`) : `__tdesk.openApp(slug)`, `__tdesk.listApps()`, `__tdesk.apps.*` (état,
  clics réels, bandeau, cookies, `prefetch`, `memory`) ; journal `apps-online-request` des requêtes de Drive en
  ligne (tests seulement). Pas de préchargement automatique en test (l'e2e l'appelle).

## Lanceur (raccourci global, v1 sans assistant, `src/main/launcher.ts`)

Maquette page 10 (`maquette/lanceur.html`), pistes : `docs/ux/accueil-et-assistant-ia.md` § 3. Logique pure et testée
dans `src/shared/launcher.ts` (préfixes, repli des accents, classement, complétion, commandes, raccourci par OS) ;
fenêtre `src/renderer/views/Launcher.tsx` (+ `launcher.css`) ; recherche des noms par le service
(`search.names`, `core/README.md`).

- **Fenêtre** : sans cadre, transparente autour du panneau (ombre et coins dessinés en CSS), toujours au-dessus, hors
  de la barre des tâches, **créée cachée** 3 s après le démarrage (tout de suite avec `--launcher`) : l'afficher ne
  coûte qu'un `show()`. Centrée en haut de l'écran sous le pointeur. Fermée par Échap, à la perte du focus, ou après
  une action. Ouverte par le raccourci global, `--launcher`, **« Rechercher… » du menu de la barre système** (P41,
  juste après « Synchronisation et activité » ; aussi en bas du panneau Windows/macOS, P54 : utile sous Wayland tant que le raccourci n'existe pas), le champ
  « Rechercher… » de la fenêtre principale, la
  commande « Ouvrir le lanceur » des Préférences. Coût : un moteur de rendu de plus gardé en mémoire.
- **Un seul champ**, résultats au fil de la frappe :
  - sans préfixe : **dossiers et fichiers** (service, `search.names` : toute l'arborescence, hors ligne compris,
    accents/casse/NFC-NFD ignorés ; mots dans le désordre, un mot peut être dans le nom d'un dossier parent),
    **applications Twake** (liste du lanceur de la fenêtre principale, gardée dans `apps.json`), **commandes** ;
    groupes « Meilleur résultat », Dossiers, Fichiers, Applications, Commandes ;
  - `/` : **parcours des dossiers** au clavier (jetons « Twake Drive › Projets › … », Tab entre dans le dossier choisi,
    ⌫ sur le champ vide remonte et resélectionne le dossier d'où l'on vient, le texte filtre le dossier) ;
  - `>` : applications et commandes : pause / reprise de la synchro, préférences, réglage du raccourci, ouvrir le
    dossier Twake Drive, activité, fenêtre principale, Twake dans le navigateur, résoudre les conflits (s'il y en a),
    **nouveau document** texte / feuille de calcul / présentation (« >nouveau document Compte rendu » le nomme ;
    créé dans le dernier dossier ouvert depuis le lanceur — gardé par la fenêtre du lanceur, racine du Drive au
    départ —, ou Tab pour choisir le dossier en mode `/`, en partant de ce dernier dossier : ⌫ remonte, Tab entre, ↵
    sur « Créer … » crée ; P43, vérifié par `bin/e2e launcher`, en attendant de savoir lire le dossier ouvert dans
    l'explorateur ; documents vierges d'ONLYOFFICE, `src/main/templates`, ouverts dans l'éditeur Twake) ;
  - `#`, `@`, `?` : annoncés « bientôt » (tags, personnes, assistant).
- **Classement** : pertinence (même échelle côté service et côté interface : nom exact 1000, début 900, début de mot
  750, ailleurs 600, tous les mots 400+) + **usage** : fréquence (log) × récence (demi-vie 7 jours) + la même saisie
  ramène ce qui avait été choisi (« bud » → le fichier ouvert la dernière fois avec « bud »). Historique local
  `<userData>/launcher-history.json` (300 éléments, 300 saisies au plus ; jamais envoyé). À l'ouverture : « Récents »
  (historique), « Modifiés récemment » (`files.query recent`), applications.
- **Complétion grise** du meilleur résultat, acceptée par Tab (ou →) : le champ prend le nom exact.
- **Aperçu** à droite : emplacement, **état local** (sur cet ordinateur, toujours disponible hors ligne, en ligne
  seulement, en attente d'envoi, en conflit), taille, date, interrupteur « Toujours disponible hors ligne » (Ctrl D,
  `pin`/`unpin`), actions avec raccourcis. Fichier : ↵ ouvrir (docx/xlsx/pptx dans l'éditeur Twake, le reste avec
  l'application par défaut, par le dossier Twake Drive), Ctrl ↵ afficher dans le gestionnaire de fichiers, ⇧ ↵ afficher
  dans Twake Drive (fenêtre Drive, dossier parent). Dossier : ↵ gestionnaire de fichiers, Ctrl ↵ Twake Drive, Tab
  entrer. Application : ↵ sa fenêtre, Ctrl ↵ le navigateur.
- **Hors ligne** : la recherche marche (base locale) ; un fichier en ligne seulement est grisé avec « réseau
  nécessaire », ↵ explique au lieu d'ouvrir ; les applications autres que Drive sont marquées « a besoin du réseau » ;
  pied « Hors ligne · index local depuis … ». Service arrêté : applications et commandes seulement, avec un message.
- **Raccourci global** (Préférences › Lanceur : saisie au clavier, retour au défaut, état et méthode) :
  - Windows **Ctrl Alt Espace** (Alt Espace = menu de fenêtre et PowerToys Run), macOS **⌥ Espace**, Linux **Super
    Espace**, sauf sous **GNOME : Ctrl Alt Espace** (Super Espace y change la source de saisie, P42 ;
    `XDG_CURRENT_DESKTOP` contient GNOME, Unity ou ubuntu) ; si le raccourci par défaut est pris (l'enregistrement
    échoue), le suivant avec une note ; aucun libre ou raccourci choisi pris → message « déjà utilisé par une autre
    application » ;
  - **X11, Windows, macOS** : `globalShortcut` d'Electron ;
  - **Wayland** : une application ne peut pas capter une touche elle-même (sous XWayland, où l'application tourne par
    défaut, une capture X11 ne marche que si une fenêtre X11 a le focus : elle n'est donc pas utilisée). D'abord le
    **portail `GlobalShortcuts`** de xdg-desktop-portal s'il existe (KDE Plasma, GNOME 48+) : petit programme
    `src/main/launcher-portal.py` (python3-gi, livré dans le bundle et lancé par `python3 -c`) qui garde la session
    du portail ouverte et signale chaque activation ; sinon, sous GNOME, l'application **propose de créer un raccourci
    personnalisé GNOME** (gsettings, `custom-keybindings/twake-desktop-ng-launcher/`) qui lance
    `twake-desktop-ng --launcher`, en évitant un raccourci déjà pris dans GNOME (Super Espace = « changer de source de
    saisie » par défaut → Ctrl Alt Espace) ; « Retirer » le supprime ; sinon (autres bureaux Wayland) la commande à
    associer soi-même est affichée ;
  - **Proposition par notification** (P42, GNOME Wayland sans portail) : à la fin de l'assistant, ou une fois au
    premier démarrage d'une installation existante, une notification « Cliquez ici pour que Ctrl Alt Espace ouvre le
    lanceur… » ; un clic crée le raccourci GNOME, une seconde notification confirme (ou dit pourquoi, et un clic ouvre
    Préférences › Lanceur). Une seule fois en tout (`launcherGnomeOffered` dans `config.json`) ; journal
    `launcher-gnome-offer` (`offered`, `not needed`, `already offered`) ;
  - `--launcher` sur une application déjà lancée : la seconde instance passe la main au tout début de son démarrage
    (pas de relance sous X11) ; mesuré 120 à 130 ms de la commande au lanceur affiché (conteneur).
- **Mesures** (conteneur `tdesk-e2e`, Xvfb) : affichage (show → première image peinte avec le nouveau contenu) 31 à
  43 ms à la première ouverture, 7 à 25 ms ensuite ; recherche dans le service 1 à 3 ms sur le jeu simulé ; mesures
  sur 100 000 éléments dans `core/README.md`.
- Crochets de test (`TDESK_TEST=1`) : `__tdesk.launcher.show/hide/visible/timings/opened/shortcut/apply/history/gnome`,
  `gnomeOffer`, `gnomeOfferClick` (la notification elle-même n'est pas cliquée en test).
- **Limites** : la sélection de l'explorateur, les tags, les personnes, le contenu des fichiers et l'assistant ne
  sont pas faits (v1) ; le portail et le raccourci GNOME ne sont vérifiés qu'avec des doubles (faux portail D-Bus,
  faux `gsettings`), pas sur un vrai GNOME/KDE ; la notification de P42 n'est pas vérifiée sur un vrai GNOME (clic
  appelé par le crochet de test) ; Windows non essayé (pas de VM utilisée) ; sous macOS, la fenêtre, les fichiers récents et
  l'ouverture dans le Finder sont essayés dans l'application installée, pas la frappe du raccourci ; le focus d'une fenêtre ouverte par un processus en
  arrière-plan peut être refusé par certains gestionnaires de fenêtres (non observé sous openbox).

## Service de synchronisation (`src/main/service.ts`)

- Binaire `twake-sync` cherché dans cet ordre : `--sync-bin=` / `TDESK_SYNC_BIN`, `resources/` de l'application
  empaquetée, `~/.local/bin`, `/usr/lib/twake-desktop-ng`, `/opt/twake-desktop-ng`, `PATH`.
- **Un service par compte** (ADR 034). Linux avec `systemd --user` : unité modèle `twake-sync@<id>.service`
  (`<id>` = hôte de l'espace en minuscules, `:port` écrit `_port`). Le paquet livre
  `/usr/lib/systemd/user/twake-sync@.service` ; sans paquet (développement, archive), l'interface écrit
  `~/.config/systemd/user/twake-sync@.service`. Chaque compte a son fichier
  `~/.config/twake-desktop-ng/accounts/<id>.env` (`TWAKE_MOUNT`, `TWAKE_INSTANCE`, `TWAKE_DATA_DIR`, `TWAKE_CACHE_DIR`) ;
  l'unité lance `twake-sync --instance … --data-dir … --cache-dir … mount …`. Puis `daemon-reload`, `enable`, `start`
  (ou `restart` si un fichier a changé). « Relancer le service » = `systemctl --user restart twake-sync@<id>.service`.
  Le retrait d'un compte arrête et désactive son unité, efface son `.env` (et notre modèle avec le dernier compte).
- **Passage d'une installation à un compte** : `config.json` (`account` en tête) devient `accounts: [ … ]` avec un
  compte dans l'**emplacement historique** (`~/.local/share/twake-desktop`, `~/.cache/twake-desktop`, partition
  `persist:twake-apps`) ; l'ancienne unité `twake-sync.service` est désactivée (`disable --now`) au premier
  `install`, la nôtre dans `~/.config` effacée. Les autres comptes : `…/twake-desktop/accounts/<id>/`.
- Sans gestionnaire `systemd --user` (conteneurs, certaines distributions) : l'interface lance elle-même
  `twake-sync mount` en processus détaché, un par compte (pid dans `<userData>/run/twake-sync.pid` pour le compte de
  l'emplacement historique, `<userData>/run/<id>/` pour les autres ; journal `<userData>/logs/twake-sync.log` ou
  `twake-sync-<id>.log`), et le relance au démarrage de l'application. `TDESK_SERVICE_MODE=spawn|systemd` force le mode.
- Le coffre : un élément par compte (`twake-sync --instance <espace> account save|show|delete`, ADR 034). Sous Windows, qui n'a qu'un compte, l'option n'est pas passée : `twake-vfs.exe` la refuse.
- Windows n'a encore qu'un compte dans l'application (« Ajouter un compte » y est refusé) : la partie Windows de l'ADR 034 reste à faire, dans un chantier à part (« multi-compte Windows »).
- Le service n'est géré que si aucun autre n'a été choisi (`--service=`, `TDESK_SERVICE`, `TDESK_SERVICES` absents).
- **Windows** (`src/main/service-windows.ts`, ADR 024) : `twake-vfs.exe` pris dans `resources\bin\` ; compte écrit par
  `twake-vfs account save` (Gestionnaire d'identifiants) ; démarrage à l'ouverture de session par la **clé Run** de
  l'utilisateur (`HKCU\…\Run`, valeur `TwakeDesktopNG.Sync` : `conhost.exe --headless twake-vfs.exe --root … run`,
  session interactive, sans fenêtre ni élévation) ; l'interface le démarre aussi tout de suite (processus détaché).
  « Relancer le service » : pid lu dans son `status` (il peut venir de la clé Run), arrêt, redémarrage ; déconnexion :
  clé supprimée, service arrêté. Journal du service : `<userData>\logs\twake-vfs.log`. Détail :
  `docs/environnement/paquets-windows.md`.
- **macOS** (`src/main/service-macos.ts`, ADR 037, [`macos/README.md`](../macos/README.md)) : l'application ne lance pas le
  service. Elle écrit la fiche de chaque compte (`accounts/<id>/account.json`) dans le dossier commun du groupe
  d'applications ; un superviseur, agent que macOS démarre avec la session (`SMAppService`), lance un service par compte et
  déclare les dossiers dans le Finder. `MacAgent` l'inscrit, le répare et, si l'utilisateur interdit l'activité en
  arrière-plan, le lance lui-même le temps de l'application. Le compte est dans le Trousseau.

## Particularités de macOS (`src/main/desktop-macos.ts`)

- Le vrai service ne marche que dans l'application empaquetée et signée ; en développement, l'application prend le service
  simulé.
- **Emplacement** : macOS le choisit. L'assistant le montre, puis fait activer l'extension dans les Réglages et attend
  `status.folder.enabled`.
- **Ouvrir un fichier du Drive** : par le service (`fp.show`, `macOpener`), jamais par `shell.openPath`, qui gèlerait
  l'application le temps d'une question de macOS. Si rien ne s'ouvre, un message dit pourquoi : service arrêté, élément
  disparu, extension pas encore activée, aucune application pour ce fichier. Pour la même raison, la fenêtre Drive hors ligne
  montre la liste des fichiers mais renvoie au Finder pour leur contenu.
- **Corbeille du Mac vidée** : une notification explique, une seule fois, que rien n'est effacé chez Twake (`TrashNotice`).
  L'activité lue à la connexion au service compte aussi : l'application pouvait être fermée à ce moment-là.
- **Notifications** : à la première, macOS demande à l'utilisateur s'il les accepte et n'affiche pas le message.
  L'application fait donc poser la question à la fin de l'assistant (`askForNotifications`).
- **Dossier Applications** : ouverte d'ailleurs, l'application propose de s'y déplacer ou de quitter, car l'agent retient
  son emplacement.
- **Dock** : l'icône n'y est que lorsqu'une fenêtre est ouverte. Un clic ouvre l'« Accueil » (P37), ou ramène l'assistant s'il
  est ouvert.
- **Menu du Finder** : « Ouvrir dans Twake Drive », « Partager via Twake… » et « Résoudre le conflit… » arrivent par
  l'évènement `open-url`, une adresse `twake-desktop-ng:…` que le service donne à l'application (`fromFinder`,
  `src/main/main.ts` ; [`macos/README.md`](../macos/README.md)). Reçue pendant le démarrage, elle attend que les comptes
  soient prêts, et l'« Accueil » ne s'ouvre pas en plus.
- **Fenêtres des applications Twake** : elles ont les menus du Mac et mettent l'icône de l'application dans le Dock. Essayées
  avec Accueil et Drive.
- **Pas encore** : éditeur Office, « Nouveau document », mise à jour automatique (elle demande la signature Developer ID).
- Paquet, installation, mise à jour : [`paquets-macos.md`](../docs/environnement/paquets-macos.md).

## Extension Nautilus (`linux/nautilus/twake_desktop_ng.py`)

Extension `python3-nautilus` (API 4.0, Nautilus 43+, repli 3.0) : emblèmes d'après l'attribut étendu
`user.twake.state` (icônes propres `linux/icons/emblems/twake-*.svg` : en ligne, sur cet appareil, toujours conservé,
en attente, envoi, conflit), colonne « Twake » (état en mots), menu contextuel « Toujours conserver sur cet appareil »
(`pin`) et « Libérer de l'espace » (`cache.evict`) sur le socket du service ; l'emblème est relu pendant 20 s après
l'action (téléchargement en arrière-plan). Installation : livrée par les paquets deb/rpm dans `/usr/share/nautilus-python/extensions/` et
`/usr/share/icons/hicolor/scalable/emblems/` ; à la main : `~/.local/share/…` (mêmes sous-dossiers), puis `nautilus -q`.
**Vérifié dans Nautilus 46** (Ubuntu 24.04, conteneur `tdesk-nautilus`, `tests/nautilus/run.sh`) : les emblèmes
s'affichent en grille et en liste, les deux entrées du menu changent l'état (captures `screenshots/09-*`).

## Contrat avec le service de synchronisation

Le contrat est celui de `twake-sync` (`core/README.md` § « API locale du service »), typé dans
`src/service/contract.ts`. Le service simulé parle exactement le même protocole. Les ajouts proposés par le lot 6
sont pour la plupart **implémentés par `twake-sync`** depuis l'intégration (tableau ci-dessous).

### Transport

- Socket Unix `~/.local/share/twake-desktop/twake-sync.sock` (créé par `twake-sync mount`, **mode 600**) ;
  sous Windows, un **tube nommé** réservé à l'utilisateur, dont `twake-vfs` écrit le nom dans
  `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe` : point d'accès `pipefile:<ce fichier>`, relu à chaque connexion
  (`resolveEndpoint`, `src/service/transport.ts`) ; `net.connect` de Node gère les deux. macOS : le même
  socket Unix, placé dans le conteneur du groupe d'applications (ADR 037). Le service y ajoute à `status` le champ
  `folder {path, enabled, error}` et la méthode `fp.show {path | local_path, reveal?}`.
- JSON-RPC 2.0, **un objet JSON par ligne** dans chaque sens, plusieurs requêtes par connexion.
- Le client ouvre **deux connexions** : une pour les requêtes, une dédiée à `subscribe` (après `subscribe`, le
  service n'envoie plus que des notifications sur cette connexion). Reconnexion automatique toutes les secondes ;
  à la reconnexion, `subscribe {after_id: <dernière activité reçue>}` : aucune entrée n'est perdue.
- Si le service ne répond pas : état « Service arrêté » et bouton « Relancer le service » (voir « Service de
  synchronisation »).

### Méthodes

| Méthode | Paramètres | Résultat | Utilisée par |
|---|---|---|---|
| `status` | — | `{state, pending_ops, conflicts, offline, paused, cache_bytes, cache_files, cache_limit_bytes, pinned_roots, pinned_files, pinned_total_bytes (taille de tout ce qui est préchargé, reçu ou non), since_start_s, last_cycle_s, pulled, pushed, fetched, planner, realtime, at, error?}` ; `state` ∈ `up_to_date`, `syncing`, `offline`, `paused`, `error`, `warning`, `starting` (`warning`, P49 : un drive partagé injoignable, le reste à jour → en-tête et pastille **orange**, `drives_unavailable` le nomme) ; `refused_ops`, `drives_refused` (P35) | en-tête, icône, menu |
| `activity` | `{limit?, after_id?}` | `[{id, at, kind, data}]`, les plus récentes d'abord | onglet « Activité récente », sous-menu |
| `ops.list` | `{all?}` | `[{id, kind, state, attempts, last_error, not_before, item_path, …}]` | onglet « En attente » |
| `ops.retry` | `{id?}` | `{retried}` | « Modifications refusées » : « Réessayer » (une, toutes) |
| `drives.refused` | — | `[{sharing_id, name, read_only, ops, items, next_retry}]` (Linux et Windows) | « Modifications refusées » : un groupe par drive (P48) |
| `drives.refused.send` / `drives.refused.cancel` | `{sharing_id}` | `{retried}` / `{cancelled, recovered}` | « Envoyer maintenant » / « Annuler » (nos versions dans « Récupérés/<drive> ») |
| `sharings.list` / `sharings.get` | `{filter?}` / `{id}` | partages gardés par le service (P6 b) | fenêtre Drive hors ligne (« Partagés avec moi / par moi ») |
| `ops.revert` | `{id}` | `{reverted, kind, recovered_path}` ; `-32000` si non annulable (Linux et Windows) | « Annuler la modification » (affiché si `ops.list {all}` donne `revertible: true`) |
| `conflicts.list` | `{all?}` | `[{id, kind, orig_name, copy_name, orig_path, copy_path, copy_uploaded, created_at, state, resolution, shared_drive}]` | onglet « Conflits », dialogue (`shared_drive {owner}` : nomme la corbeille du propriétaire du drive) |
| `conflicts.resolve` | `{id, choice: keep_both \| mine \| server}` | `{resolved}` | dialogue de conflit |
| `pin` / `unpin` | `{path}` ou `{id}` | `{id, path, pinned}` | assistant (étape 4), Préférences › Hors ligne |
| `pause` / `resume` | — | `{paused}` | menu, panneau, bandeau « Reprendre » |
| `settings.get` / `settings.set` | `{cache_limit_bytes}` | `{cache_limit_bytes, evicted_files, evicted_bytes}` | Préférences › Cache |
| `subscribe` | `{after_id?}` | `{subscribed: true}` puis notifications `{"method":"event","params":…}` | flux d'événements |

Événements : `{type: "status", status}` et `{type: "activity", entry}`. Types d'activité affichés : ceux de
`twake-sync` (`offline_read`, `offline`, `online`, `conflict`, `conflict_resolved`, `rename_conflict`, `name_clash`,
`restore`, `redownload`, `forbidden`, `quota_exceeded`, `pin`, `unpin`, `pause`, `resume`, `pinned_downloaded`),
avec, pour chacun, un texte français (`src/shared/present.ts`). Champs utiles de `data` : `path`, `by` (auteur d'un
changement distant), `files`.

Erreurs : `-32700`, `-32600`, `-32601`, `-32602`, `-32000` (service), `-32003` (hors ligne), `-32004` (introuvable).

### Ajouts du lot 6

État : ✅ dans `twake-sync` (intégration du 15 décembre), ⏳ service simulé seulement.

| Ajout | Pourquoi |
|---|---|
| ✅ `tree.list {path, files?}` → `[{id, path, name, type, size, pinned, partially_pinned, offline_state: none\|downloading\|up_to_date, progress?, has_children}]` | arbre des dossiers à précharger (assistant, Préférences › Hors ligne) ; sans lui, message « utilisez le clic droit… » |
| ✅ `cache.list {limit}` → `[{id, path, size, last_open_at, pinned}]`, `cache.evict {path} \| {all: true}` | « Les plus gros fichiers en cache », « Libérer », « Vider tout le cache automatique » ; section masquée sinon |
| ✅ `resync` | « Revérifier tous les fichiers » |
| ✅ `pause {duration_s}` + `status.paused_until` | pause temporaire, « Reprise automatique dans 1 h 52 » |
| ✅ champs de `status` (`error_kind` : `auth_expired`, `service` ; pas encore `disk_full`) : `transfer {items, done_bytes, total_bytes, eta_s}`, `last_sync_at`, `offline_since`, `quota {used_bytes, total_bytes}`, `pinned_bytes`, `items`, `db_bytes`, `error_kind` (`disk_full`…) | textes de la maquette (« Envoi de 7,9 Mo · environ 20 s », « Depuis 10:12 », quota, bandeau « Libérer de l'espace… ») |
| ✅ (2026-12-15) `ops.list` : `size`, `progress_bytes` pour l'envoi en cours | barre de progression d'un fichier |
| ✅ (2026-12-15 ; `modified_by` souvent `null` : le serveur ne note pas toujours l'auteur) `conflicts.list` : `local {modified_at, size}`, `remote {modified_at, size, modified_by, trashed}`, `kind: deleted_remote` | dialogue de conflit complet (auteur, heures, tailles ; cas « supprimé sur le serveur ») |
| ✅ (2026-12-15) événement `{type: "conflicts", conflicts}` | facultatif : l'interface relit `conflicts.list` quand `status.conflicts` change |
| ✅ (2026-12-15 ; en plus `evicted`, `name_warning`, `recovered`, `upload_lost`, `share_removed`, `prefetch_resumed`) activité : `uploaded`, `downloaded` (`by`), `created`, `renamed` (`from`), `moved`, `trashed`, `prefetch_suspended` | activité récente lisible (« Envoyé », « Modifié par Alice · téléchargé ») |
| ✅ (2026-12-15, `settings.get`/`settings.set` du service ; en plus `prefetch_on_metered`) réglages : `min_free_bytes`, `evict_after_days`, `upload_limit_bps`, `download_limit_bps` | Préférences (l'interface peut cesser de les garder dans sa configuration) |

### Service simulé

`src/service/mock/` : serveur JSON-RPC sur socket Unix (600), scénarios scriptés (`scenarios.ts`, textes et
fichiers de la maquette), transitions réalistes (pause/reprise, épinglage puis `pinned_downloaded`, résolution de
conflit, éviction du cache, envoi qui progresse avec `--animate`). Méthodes de contrôle (simulé seulement) :
`mock.scenario {name, animate?}`, `mock.state` (derniers appels reçus), `mock.activity {kind, data}`,
`mock.conflict {name}`.

## Paquets et mises à jour (lot 9)

- `electron-builder.config.cjs` : deb, rpm, AppImage (`appId` `app.twake.desktop.ng`, exécutable
  `twake-desktop-ng`) ; construit par `bin/build linux` (racine), jamais à la main. `packaging/linux/` : unité
  `systemd --user` de `twake-sync` (livrée, non activée) et scripts d'installation. `scripts/make-icons.mjs` : icônes
  PNG à partir de `src/main/icons.ts`.
- `src/main/updater.ts` : electron-updater, fournisseur `generic`, canal de Préférences › Avancé
  (`<flux>/<canal>/<canal>-linux.yml`), jeton porteur dans l'en-tête `Authorization` (ADR 017). Éteint si
  l'application n'est pas empaquetée, en mode test (`TDESK_TEST=1`) ou sans jeton. Réglages : `TDESK_UPDATE_FEED`,
  `TDESK_UPDATE_TOKEN`, `<userData>/update-token`, sinon `resources/update.json` écrit par `bin/build`. Crochets de
  test : `TDESK_UPDATE_DELAY_S`, `TDESK_UPDATE_INTERVAL_S`, `TDESK_UPDATE_RESTART=1` (installe dès le
  téléchargement). Détail : `docs/environnement/paquets-linux.md`.
- **Windows** : cible NSIS par utilisateur (`win`, `nsis` dans `electron-builder.config.cjs`, `TDESK_TWAKE_VFS`),
  `packaging/windows/installer.nsh` (arrêt du service avant de remplacer les fichiers, nettoyage à la
  désinstallation), `icon.ico` produit par `scripts/make-icons.mjs` ; construit par le job CI `windows-packages` (pas
  de wine sur le serveur). Mise à jour : `<flux>/<canal>/<canal>.yml`, installation silencieuse à la fermeture ; les
  builds de la CI n'ont pas de jeton : `%APPDATA%\Twake Desktop NG\update-token`. Détail :
  `docs/environnement/paquets-windows.md`.
- **macOS** : `.dmg` et `.zip` pour Apple Silicon, construits par `bin/build macos` sur un Mac (cible `mac`). « Twake
  Drive.app » (service, superviseur, extension) est construite et signée à part par `macos/build.sh`, puis prise telle quelle
  (`TDESK_MACOS_CONTENTS`). Pas de notarisation ni de mise à jour automatique pour l'instant. Détail :
  [`macos/README.md`](../macos/README.md).

## Tests

- **Unitaires** (`pnpm test`, aussi en CI ; dont `apps.test.ts` : adresses et liens, Mango, réponses hors ligne de Drive) : client ↔ service simulé sur un vrai socket (mode 600,
  ordre de l'activité, codes d'erreur, événements, reconnexion avec `after_id`, épinglage, cache), textes de
  la maquette par scénario, menu de la barre système, OAuth (adresse, PKCE, rappel, enregistrement, révocation),
  compte dans le coffre (par un `twake-sync` simulé), unité systemd, fichier d'environnement du paquet, service
  lancé / relancé / arrêté en mode détaché.
- **Bout en bout** (`bin/e2e app`, 54 vérifications) : assistant avec **OAuth réel** contre l'instance `ui`
  (connexion, consentement, jeton vérifié sur `/files`, compte dans gnome-keyring par le Secret Service, aucun jeton
  dans les données de l'application, épinglage, déconnexion avec révocation) ; menu natif **lu et cliqué par D-Bus** (dbusmenu) : libellés, sous-menu, pause/reprise,
  « Afficher toute l'activité… », « Préférences… », « Relancer le service » ; fenêtre Activité dans les 7 états ;
  panneau ancré (mode forcé) ; préférences (épinglage, curseur du cache, libérer, réseau) ; conflits (les deux
  types, choix envoyés au service) ; nouveau conflit poussé → menu et notification. `ONLY=wizard,tray,panel,prefs,conflicts,flow`
  pour un sous-ensemble ; la CI lance tout sauf `wizard` et `flow` (mot de passe de `ui` absent).
  Suite **`flow`** (premier lancement réel, 25 vérifications) : assistant + OAuth réel → compte dans le coffre →
  `twake-sync` lancé par l'application (mode détaché : pas de systemd dans le conteneur) → arborescence réelle à
  l'étape 4 → « à jour » (fenêtre Activité, menu D-Bus) → fichiers dans `~/Twake Drive`, dossier épinglé préchargé
  → « Relancer le service » (nouveau processus, reconnexion) → déconnexion (service arrêté, montage retiré, compte effacé).
- **Avec le vrai service** (`bin/e2e app-real`, 34 vérifications) : `twake-sync` compilé depuis `core/`, montage
  du Drive de `ui` dans le conteneur (compte complet de `bin/stack account ui`), toutes les méthodes du contrat et
  les ajouts (`tree.list`, `cache.list`, `cache.evict`, champs de `status`, pause temporaire) par le client
  TypeScript, puis l'interface sur le vrai socket (menu D-Bus « ✓ Votre Drive est à jour », pause depuis le menu,
  arborescence des Préférences, curseur du cache).
- **Applications en fenêtres** (`bin/e2e apps`, lot 8) : instance `alice`, vrai `twake-sync` (montage FUSE, `/Documents`
  épinglé), vraie coupure du réseau (`ip link set eth0 down`) ;
  `ONLY=launcher,online,views,offline,writes,back,cold,autologin,home,logout`
  (`writes` : écritures hors ligne par l'interface de Drive dans un dossier `/E2E-hors-ligne-<horodatage>` créé
  pour l'essai puis supprimé ; `back` vérifie alors l'état du serveur : mêmes identifiants, pas de doublon ; `views` :
  Récents / Favoris / Partages hors ligne, cas limites et fichiers de 200 Mo dans `/E2E-vues-<horodatage>`, un
  fichier supprimé sur le serveur pendant la coupure par un assistant côté hôte, `tests/e2e/apps/helper.mjs` ;
  `cold` : premier démarrage hors ligne après le préchargement ; `home` : Accueil, menu de la barre système, activation,
  hors ligne en lecture seule, puis profil vide : préchargement de l'Accueil et démarrage à froid hors ligne, P56 ; `logout` : fin de la session web sur le serveur, P47). Voir
  `tests/e2e/apps/run-apps-e2e.mjs` et le rapport `report-apps.md` ; captures `screenshots/12-apps-*`. La suite
  `wizard` de `bin/e2e app` vérifie aussi que Drive s'ouvre sans seconde connexion après l'assistant
  (`TDESK_E2E_INSTANCE=alice.$(bin/stack domain)` pour la lancer sur `alice`).
- **Lanceur** (`bin/e2e launcher`, `ONLY=mock,portal,gnome,real`) : `tests/e2e/launcher/run-launcher-e2e.mjs` ; service
  simulé (`--launcher` en seconde instance, délai d'affichage, recherche, accents, complétion, historique, `/`, `>`,
  nouveau document dans le dernier dossier ou choisi par Tab (P43), applications, hors ligne, Échap, perte du focus,
  Préférences, conflit de raccourci entre deux
  clients X11) ; Wayland avec un faux portail (`fake-portal.py`) et un faux `gsettings` (`fake-gsettings.py`, dont la
  proposition par notification de P42) ; vrai
  `twake-sync` de l'instance `ui` (temps de `search.names`, ouverture, vraie coupure réseau). Captures `13-lanceur-*`.
- **VM Ubuntu** : `tests/demo/install-ubuntu-app.sh` (application, `twake-sync`, extension Nautilus) puis
  `tests/demo/vm-flow.sh` (assistant piloté par le protocole DevTools, `tests/e2e/vm-wizard.mjs`).

## Questions ouvertes

1. Jetons vers le service : **tranché, option A** (ADR 015, à valider par Ben).
2. Démarrage du service : l'interface active l'unité (la sienne, ou celle du paquet du lot 9 avec
   `twake-sync.env`). Windows : tâche planifiée à faire.
3. Ajouts restants : `progress_bytes` d'un envoi (corps envoyé en une fois), `modified_by` des conflits, réglages
   (`min_free_bytes`…), événement `conflicts`.
4. Choix de l'interface gardés côté interface pour l'instant (limites de débit, connexion limitée, proxy, canal de
   mise à jour) : à transmettre au service quand il saura les appliquer.
5. Un seul compte par session ; se connecter à un autre espace exige de déplacer l'ancienne base (le service refuse
   une base d'une autre instance) : effacer ou archiver les données locales à la déconnexion ?
