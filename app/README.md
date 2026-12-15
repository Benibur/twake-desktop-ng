# Interface Electron de Twake Desktop NG (lot 6)

Application Electron 45 + Vite + React 18 + TypeScript, avec **cozy-ui** (148) et
**@linagora/twake-css** (ADR 005). Elle ne calcule rien de la synchronisation : elle s'abonne au service
de synchronisation (`twake-sync`) par son API locale JSON-RPC et affiche ce qu'il rapporte
(architecture § 2 et § 6, ADR 004).

| Écran | Fichier | Maquette |
|---|---|---|
| Assistant de premier lancement (adresse → autorisation OAuth intégrée → emplacement → hors ligne → terminé) | `src/renderer/views/Wizard.tsx` | `connexion.html` |
| Menu natif de la barre système (Linux) + fenêtre « Activité » | `src/shared/trayMenu.ts`, `src/renderer/views/Panel.tsx` | `barre-systeme.html` |
| Panneau riche ancré à l'icône (Windows, macOS) | `src/renderer/views/Panel.tsx` | `barre-systeme.html` |
| Préférences (Hors ligne, Cache et espace disque, Réseau, Compte, Avancé) | `src/renderer/views/Preferences.tsx` | `preferences.html` |
| Résolution des conflits (liste, modifié des deux côtés, supprimé sur le serveur) | `src/renderer/views/Conflict.tsx` | `conflit.html` |

Captures (Linux, conteneur `tdesk-e2e`) : `screenshots/` (`01-` assistant, `02-` menu, `03-` Activité,
`04-` panneau, `05-` préférences, `06-` conflits, `07-` avec le vrai `twake-sync`).

## Organisation

```
src/service/      contrat de l'API (contract.ts), client JSON-RPC typé (client.ts), transports (transport.ts),
                  service simulé (mock/ : serveur, scénarios, CLI)
src/shared/       textes et modèles partagés : present.ts (état → titres, lignes d'activité), trayMenu.ts, ipc.ts
src/main/         processus principal : main.ts (fenêtres, icône, IPC), oauth.ts, config.ts (réglages + secrets),
                  system.ts (vérifications, disque, lancement au démarrage), icons.ts (icônes dessinées en code)
src/preload/      pont `window.twake` (contextIsolation, sandbox)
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
| `--tray-mode=panel\|menu` | `TDESK_TRAY_MODE` | force le panneau ancré (Windows/macOS) ou le menu natif (Linux) ; sert à tester le panneau sous Linux |
| `--open=wizard\|activity\|preferences\|conflict\|panel` | `TDESK_OPEN` | ouvre une fenêtre au démarrage |
| — | `TDESK_USER_DATA` | dossier des données (réglages, secrets, journaux) ; forcé en 700 |
| — | `TDESK_PASSWORD_STORE` | `--password-store` de Chromium (`gnome-libsecret` dans les tests) |
| — | `TDESK_MOCK_ANIMATE=1` | le scénario `syncing` progresse puis se termine |
| — | `TDESK_TEST=1` | crochets de test (`globalThis.__tdesk`), panneau qui ne se ferme pas à la perte du focus |

## Connexion (OAuth 2, `src/main/oauth.ts`)

1. L'adresse saisie est normalisée (`ben` → `https://ben.twake.app`, `ben-drive.twake.app` → `ben.twake.app`) et
   vérifiée par `GET /public/prelogin` (404 si l'espace n'existe pas ; donne aussi le nom public).
2. Enregistrement dynamique : `POST /auth/register` avec `client_kind: "desktop"`,
   `client_name: "Twake Desktop NG (<nom de la machine>)"`, `software_id: github.com/Benibur/twake-desktop-ng`,
   `redirect_uris: ["http://localhost/twake-desktop-ng/oauth/callback"]`.
3. `GET /auth/authorize` avec PKCE (S256) et `state`, chargé dans une `WebContentsView` intégrée à l'assistant,
   dans une session mémoire séparée (le cookie de connexion Twake n'est pas gardé). La redirection vers l'adresse
   de rappel est interceptée (`webRequest.onBeforeRequest`), jamais chargée : pas de serveur local.
4. `POST /auth/access_token` (code + `code_verifier`). Portée : `io.cozy.files io.cozy.settings:GET io.cozy.apps:GET`.
5. Secrets (`client_id`, `client_secret`, `registration_access_token`, jetons) chiffrés par `safeStorage`
   d'Electron, donc par le coffre du système (libsecret / gnome-keyring sous Linux, Trousseau, DPAPI), dans
   `<userData>/secrets/account.bin` (fichier 600, dossier 700). Refus d'enregistrer si aucun coffre n'est disponible.
6. « Déconnecter cet appareil » : `DELETE /auth/register/:client_id` (l'appareil disparaît de la liste des appareils
   connectés), puis effacement des secrets et retour à l'assistant.

**À brancher** : la transmission des jetons au service (voir « Questions ouvertes »).

## Contrat avec le service de synchronisation

Le contrat est celui de `twake-sync` (lot 5, `core/README.md` § « API locale du service »), typé dans
`src/service/contract.ts`. Le service simulé parle exactement le même protocole. Les ajouts marqués
**proposé** ne sont pas (encore) dans `twake-sync` : l'interface les utilise s'ils répondent et se dégrade
proprement sinon (erreur `-32601`).

### Transport

- Socket Unix `~/.local/share/twake-desktop/twake-sync.sock` (créé par `twake-sync mount`, **mode 600**) ;
  sous Windows, un tube nommé (`\\.\pipe\twake-sync`, **proposé**) : `net.connect` de Node gère les deux, rien
  à changer dans le client. macOS (extension File Provider) : un autre `Transport` (pont XPC) avec la même
  interface `open() → Channel`.
- JSON-RPC 2.0, **un objet JSON par ligne** dans chaque sens, plusieurs requêtes par connexion.
- Le client ouvre **deux connexions** : une pour les requêtes, une dédiée à `subscribe` (après `subscribe`, le
  service n'envoie plus que des notifications sur cette connexion). Reconnexion automatique toutes les secondes ;
  à la reconnexion, `subscribe {after_id: <dernière activité reçue>}` : aucune entrée n'est perdue.
- Si le service ne répond pas : état « Service arrêté » et bouton « Relancer le service »
  (`systemctl --user start twake-sync.service` sous Linux).

### Méthodes

| Méthode | Paramètres | Résultat | Utilisée par |
|---|---|---|---|
| `status` | — | `{state, pending_ops, conflicts, offline, paused, cache_bytes, cache_files, cache_limit_bytes, pinned_roots, pinned_files, since_start_s, last_cycle_s, pulled, pushed, fetched, planner, realtime, at, error?}` ; `state` ∈ `up_to_date`, `syncing`, `offline`, `paused`, `error`, `starting` | en-tête, icône, menu |
| `activity` | `{limit?, after_id?}` | `[{id, at, kind, data}]`, les plus récentes d'abord | onglet « Activité récente », sous-menu |
| `ops.list` | `{all?}` | `[{id, kind, state, attempts, last_error, not_before, item_path, …}]` | onglet « En attente » |
| `conflicts.list` | `{all?}` | `[{id, kind, orig_name, copy_name, orig_path, copy_path, copy_uploaded, created_at, state, resolution}]` | onglet « Conflits », dialogue |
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

### Ajouts proposés (implémentés par le service simulé)

| Ajout | Pourquoi |
|---|---|
| `tree.list {path}` → `[{id, path, name, type, size, pinned, partially_pinned, offline_state: none\|downloading\|up_to_date, progress?, has_children}]` | arbre des dossiers à précharger (assistant, Préférences › Hors ligne) ; sans lui, message « utilisez le clic droit… » |
| `cache.list {limit}` → `[{id, path, size, last_open_at, pinned}]`, `cache.evict {path} \| {all: true}` | « Les plus gros fichiers en cache », « Libérer », « Vider tout le cache automatique » ; section masquée sinon |
| `resync` | « Revérifier tous les fichiers » |
| `pause {duration_s}` + `status.paused_until` | pause temporaire, « Reprise automatique dans 1 h 52 » |
| champs de `status` : `transfer {items, done_bytes, total_bytes, eta_s}`, `last_sync_at`, `offline_since`, `quota {used_bytes, total_bytes}`, `pinned_bytes`, `items`, `db_bytes`, `error_kind` (`disk_full`…) | textes de la maquette (« Envoi de 7,9 Mo · environ 20 s », « Depuis 10:12 », quota, bandeau « Libérer de l'espace… ») |
| `ops.list` : `size`, `progress_bytes` pour l'envoi en cours | barre de progression d'un fichier |
| `conflicts.list` : `local {modified_at, size}`, `remote {modified_at, size, modified_by, trashed}`, `kind: deleted_remote` | dialogue de conflit complet (auteur, heures, tailles ; cas « supprimé sur le serveur ») |
| événement `{type: "conflicts", conflicts}` | facultatif : l'interface relit `conflicts.list` quand `status.conflicts` change |
| activité : `uploaded`, `downloaded` (`by`), `created`, `renamed` (`from`), `moved`, `trashed`, `prefetch_suspended` | activité récente lisible (« Envoyé », « Modifié par Alice · téléchargé ») |
| réglages : `min_free_bytes`, `evict_after_days`, `upload_limit_bps`, `download_limit_bps` | Préférences (aujourd'hui gardés dans la configuration de l'interface) |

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
  (`<flux>/<canal>/<canal>-linux.yml`), jeton porteur dans l'en-tête `Authorization` (ADR 015). Éteint si
  l'application n'est pas empaquetée, en mode test (`TDESK_TEST=1`) ou sans jeton. Réglages : `TDESK_UPDATE_FEED`,
  `TDESK_UPDATE_TOKEN`, `<userData>/update-token`, sinon `resources/update.json` écrit par `bin/build`. Crochets de
  test : `TDESK_UPDATE_DELAY_S`, `TDESK_UPDATE_INTERVAL_S`, `TDESK_UPDATE_RESTART=1` (installe dès le
  téléchargement). Détail : `docs/environnement/paquets-linux.md`.

## Tests

- **Unitaires** (`pnpm test`, 25 tests, aussi en CI) : client ↔ service simulé sur un vrai socket (mode 600,
  ordre de l'activité, codes d'erreur, événements, reconnexion avec `after_id`, épinglage, cache), textes de
  la maquette par scénario, menu de la barre système, OAuth (adresse, PKCE, rappel, enregistrement, révocation),
  coffre de secrets (600/700, refus sans coffre).
- **Bout en bout** (`bin/e2e app`, 54 vérifications) : assistant avec **OAuth réel** contre l'instance `ui`
  (connexion, consentement, jeton vérifié sur `/files`, secrets dans gnome-keyring, épinglage, déconnexion avec
  révocation) ; menu natif **lu et cliqué par D-Bus** (dbusmenu) : libellés, sous-menu, pause/reprise,
  « Afficher toute l'activité… », « Préférences… », « Relancer le service » ; fenêtre Activité dans les 7 états ;
  panneau ancré (mode forcé) ; préférences (épinglage, curseur du cache, libérer, réseau) ; conflits (les deux
  types, choix envoyés au service) ; nouveau conflit poussé → menu et notification. `ONLY=wizard,tray,panel,prefs,conflicts`
  pour un sous-ensemble ; la CI lance tout sauf `wizard` (mot de passe de `ui` absent).
- **Avec le vrai service** (`bin/e2e app-real`, 21 vérifications) : `twake-sync` compilé depuis `core/`, montage
  du Drive de `ui` dans le conteneur, toutes les méthodes du contrat par le client TypeScript, puis l'interface
  sur le vrai socket (menu D-Bus « ✓ Votre Drive est à jour », pause depuis le menu, curseur du cache).

## Questions ouvertes

1. **Jetons vers le service** : l'interface obtient les jetons OAuth ; `twake-sync` lit aujourd'hui un fichier
   (`--token-file`). Proposition : le service lit le même secret dans le coffre (libsecret, attribut
   `application=twake-desktop-ng`) ; ou méthode `account.set` sur le socket (600). À trancher avec le lot 5.
2. **Démarrage du service** : qui lance `twake-sync mount` après l'assistant (service `systemd --user` installé par
   le paquet, lot 9) ? L'interface ne fait que `systemctl --user start twake-sync.service` pour le relancer.
3. Ajouts proposés ci-dessus : à intégrer dans `twake-sync` (surtout `tree.list`, `transfer`, `quota`, détails de conflit).
4. Choix de l'interface gardés côté interface pour l'instant (limites de débit, connexion limitée, proxy, canal de
   mise à jour) : à transmettre au service quand il saura les appliquer.
