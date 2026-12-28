# Catalogue des tests et matrice des risques

_Créé le 2026-12-16 (demande de Ben : « des batteries de tests bien documentées, qu'on agrandit progressivement pour
couvrir les risques de régression et explorer tous les cas particuliers »). Conventions (nommage, étiquettes, où
ajouter un test, `bin/test`) : [conventions.md](conventions.md). À tenir à jour à chaque test ajouté ou bogue trouvé._

**En bref.** 23 suites, de quelques secondes (tests unitaires) à 45 minutes (tout `bin/test all`), plus les suites
des VM et l'exécution de nuit. Le moteur de synchro a une batterie de **cas particuliers** (`tests/core/edge.py`, 71
scénarios `EDGE-*`, instances jetables `edge` ou `robust`) et, depuis le 2026-12-24, des **tests aléatoires dirigés par
un modèle** (`tests/core/fuzz.py`, § 2 bis : deux postes et Drive web en même temps, pannes et arrêts brutaux,
invariant « aucun contenu perdu », réduction automatique des cas). Ensemble ils ont trouvé **23 bogues** (§ 4 :
BUG-EDGE-1 à 11, BUG-FUZZ-1 à 12), chacun corrigé avec son scénario devenu test de non-régression et, quand le chemin
le permet, un test unitaire. Les erreurs serveur (5xx, 429, réponses coupées ou perdues) ont un banc d'injection
(mandataire Python dans le conteneur). Les manques les plus risqués restants : gros arbres côté Windows, cas
Windows/macOS insensibles à la casse, notes Twake, mise à jour interrompue pendant l’installation, aucun jeton dans les journaux (§ 3).

## 1. Les suites

Lancer : tout ou partie par [`bin/test`](conventions.md#1-lancer-les-tests--bintest) (`fast`, `core`, `e2e`, `all`,
ou les noms de la première colonne). « Verrou » : la suite prend `flock /tmp/tdesk-e2e.lock`.

### 1.1 Tests rapides (à chaque commit, `bin/test fast`)

| Suite (`bin/test`) | Ce qu'elle couvre | Lancer à la main | Où | Durée | Données |
|---|---|---|---|---|---|
| `lint` | shellcheck des scripts, syntaxe des aides Python de test, JSON valides | voir `bin/test` | serveur, CI (`lint`) | 5 s | — |
| `rust-unit` | `cargo test` : 88 tests de `twake-core` au 2026-12-22 (planificateur et règles de conflit `planner.rs` 16, base SQLite `store.rs` 17, file d'opérations `ops.rs` 14, noms `names.rs` 3, drives `drives.rs` 7, rattrapage `recovery.rs` 4, flux `sync.rs` 3, jetons `api.rs` 3 et `secrets.rs` 2, cache, réseau, verrou d'édition…) et des tests Windows (`twake-vfs-windows`, exécutés dans la VM) | `docker run … tdesk-rust:22.04 cargo test` (`core/README.md`) | serveur ; VM Windows pour la partie Windows | 30 s (+1 min de compilation) | aucune (bases temporaires, serveur simulé) |
| `rust-unit` (index plein texte) | `twake-index` : 24 tests (moteur : racinisation, accents, expression exacte, préfixe, extraits, remplacement et suppression, changement de format ; extraction : encodages, binaire, HTML/XML, docx, pptx dans l'ordre, xlsx, odt, bombe zip, zip abîmé, RTF, courriel sans pièces jointes, PDF abîmé ; indexeur : plan des passages) ; `twake-sync/tests/fulltext.rs` : 2 tests de bout en bout avec le vrai processus fils (indexation à l'arrivée, renommage sans réextraction, modification, corbeille, suppression, éviction gardée, PDF piégé mis de côté, redémarrage sans réextraction ; fils borné en texte et tué au délai) ; mesure `bench_large_tree` (ignorée par défaut, `core/README.md`) | `cargo test -p twake-index -p twake-sync` | serveur, CI (`rust`) | 15 s | bases et fichiers temporaires |
| `rust-clippy` | lints Rust, avertissements = erreurs (Linux) | `cargo clippy --release -p twake-core -p twake-sync -- -D warnings` | serveur ; CI (Windows, MSVC) | 10 s | — |
| `app-unit` | typecheck + 179 tests Vitest de l'appli : `apps.test.ts` (19 : hôtes, Mango, réponses hors ligne de Drive, écritures hors ligne), `apps-list.test.ts` (4 : applications de l'espace dans le lanceur, sans celles qu'il cache de son Accueil), `oauth.test.ts` (16 : PKCE, état du retour, coffre, cycle de vie du service), `office.test.ts` (19 : éditeurs, heuristique D2 bis, journal anti-plantage, verrou d'édition, F.1/F.3), `present.test.ts` (9 : textes du panneau et du menu), `service.test.ts` (9 : client JSON-RPC, socket 600, reconnexion), `windows.test.ts` (11 : tube nommé, clé Run, mises à jour NSIS, associations), `updater.test.ts` (3 : mise à jour AppImage coupée ou de somme fausse, rien d'installé) | `pnpm --filter twake-desktop-ng-app test` | serveur, CI (`app`) | 10 s | service simulé |

### 1.2 Moteur de synchro contre la vraie stack (`bin/test core`, verrou)

Toutes dans le conteneur `tdesk-e2e:22.04` (FUSE, `NET_ADMIN` pour les coupures `ip link`), binaire `twake-sync`
construit par `tests/core/run.sh` ; chacune travaille dans un dossier créé pour l'exécution puis détruit.

| Suite | Ce qu'elle couvre | Lancer | Durée | Données |
|---|---|---|---|---|
| `core` | `in-container.sh` (lecture seule : synchro initiale comparée à un parcours indépendant, lecture à la demande md5, xattr, coupure) ; `write-in-container.sh` (23 : création, `If-Match`, conflit, création hors ligne) ; `tree-in-container.sh` (32 : mkdir, renommage, déplacement, enregistrement atomique, corbeille, rejeu hors ligne) ; `conflicts-in-container.sh` (47 : règles du planificateur, dossier « en attente d'envoi », `rm -r` = une opération, résolution par l'API, version du serveur écartée retrouvée à la corbeille) ; `cache-in-container.sh` (35 : épinglage, éviction LRU, états, API, pause, hors ligne immédiat) ; `sharing-in-container.sh` (32 : lecture seule = `EACCES`, membre en écriture d'un drive) | `tests/core/run.sh <dossier>` | 4-6 min | `alice` (lecture), `claire`, `bob` (jeu `sharing`) |
| `core-names` | noms entre systèmes (ADR 020) : NFD/NFC, casse, noms interdits sous Windows (16) | `ONLY=names tests/core/run.sh <dossier>` | 30 s | `claire` |
| `core-recovery` | arrêt brutal avec fichiers ouverts, « Récupérés », envoi dont le contenu a disparu (ADR 021, 14) | `ONLY=recovery …` | 40 s | `claire` |
| `core-editlock` | `item.info`, verrou d'édition (bail, connexion fermée), « garder à jour » (ADR 016, 28) | `ONLY=editlock …` | 1 min | `claire` |
| `core-nm` | hors ligne et connexion limitée vus par NetworkManager (bus simulé, 17) | `ONLY=nm …` | 40 s | `claire` |
| `core-inval` | invalidation du cache du noyau, mesure (ADR 022) | `ONLY=inval TRIALS=10 …` | 1-2 min | `claire` |
| `core-drives` | déplacements entre Drive personnel et drives partagés (ADR 019, 26) | `ONLY=drives …` | 1 min | jeu `sharing` (`bob`, `alice`) |
| **`core-edge`** | **cas particuliers de synchro `EDGE-*`** (§ 2) : 49 scénarios dont 12 de drives partagés `EDGE-SD-*` (2026-12-22), échecs connus marqués | `ONLY=edge [EDGE_ONLY=EDGE-MV] tests/core/run.sh <dossier>` | 3-5 min | instance **`edge`**, vide, réservée, et **`edge2`** propriétaire des drives (`bin/stack reset edge`) |
| `core-keyring` (hors `all`) | compte dans le Secret Service, rafraîchissement du jeton ; deux comptes côte à côte (ADR 034 : `--instance`, refus sans, deux montages, rafraîchissement de l'un sans toucher l'autre) | `ONLY=keyring …` | 7 min (compilation comprise) | `ui`, `perso` |
| **`core-fuzz`** | **tests aléatoires dirigés par un modèle** (§ 2 bis) : deux postes et Drive web en même temps, pannes, invariants « aucun contenu perdu », réduction automatique | `ONLY=fuzz FUZZ_PROFILE=short tests/core/run.sh <dossier>` | 5-9 min | instance **`robust`**, vide, réservée (`bin/stack reset robust`) |
| `core-fuzz-long` (hors `all`, nuit) | idem, profil long, rapport `fuzz/report.html` | `ONLY=fuzz FUZZ_PROFILE=long …` | 3 h + réduction | `robust` |
| `core-soak` (hors `all`) | EDGE-TR-03 pendant `EDGE_SOAK_S` (1 800 s) : descripteurs et mémoire stables | `bin/test core-soak` | 30 min | `robust` |
| `core-keyring` (hors `all`) | compte dans le Secret Service, rafraîchissement du jeton | `ONLY=keyring …` | 30 s | `ui` |
| `core-bigfile` (hors `all`) | envoi en flux de 2 Gio, mémoire bornée, progression (9) | `ONLY=bigfile SIZE_MB=2048 …` (dossier sur disque) | 3-5 min | `claire` |
| `core-revoke` (hors `all`, **destructif**) | drive retiré avec des modifications non envoyées → « Récupérés » (9) | `ONLY=revoke …` puis `bin/stack reset sharing` | 1 min | jeu `sharing` |
| (mesures) | 100 000 éléments : synchro initiale, redémarrage, 50 000 changements hors ligne des deux côtés, délai temps réel (`bench_large.py`, `latency.py`, résultats `results-large.json`) | `python3 tests/core/bench_large.py` | 15-30 min | instance `large` |

### 1.3 Interface Electron et bout en bout (`bin/test e2e`, verrou)

| Suite | Ce qu'elle couvre | Lancer | Durée | Données |
|---|---|---|---|---|
| `e2e-app` | assistant (OAuth réel), pages de connexion entières dans la fenêtre de l'assistant, même basse (espace simulé), menu de la barre système (D-Bus), fin de session (SIGTERM), panneau, préférences, conflits, premier lancement avec le vrai service ; plusieurs comptes (ADR 034) : deux services simulés (menu, vues fusionnées, pastilles, lanceur, bande des fenêtres, préférences « Comptes », retrait après envoi, dernier compte retiré vu par le lanceur) et l'assistant deux fois avec deux vrais `twake-sync` (coffre, montages, retrait d'un compte sans toucher l'autre) (≈ 170 vérifications, captures) ; CI : la partie service simulé | `bin/e2e app` (`ONLY=wizard,signin,tray,panel,prefs,conflicts,refused,reauth,flow,multi,multiflow`) | 6-9 min | `ui`, `perso`, `pro` |
| `e2e-app-real` | client TypeScript et interface sur le vrai `twake-sync` : API, pause, épinglage, arbre, cache ; puis deux comptes (perso, pro) sur deux vrais services dans une même application : menu, pause d'un seul compte, activité fusionnée | `bin/e2e app-real` | 3-4 min | `ui`, `perso`, `pro` |
| `e2e-office` | éditeur intégré : éditeurs et polices du serveur, coédition, hors ligne, bascule en ligne → local, divergence → copie de conflit, verrou, journal anti-plantage (45) | `bin/e2e office` (`ONLY=assets,online,offline,switch,div,lock,crash`) | 5-8 min | `claire` |
| `e2e-apps` | applications Twake en fenêtres, session web partagée, Drive hors ligne par interception, écritures hors ligne depuis Drive, retour du réseau (68) | `bin/e2e apps` (`ONLY=launcher,online,offline,writes,back`) | 5-8 min | `alice` |
| `e2e-temoin` (hors `all`) | auto-test du banc (Xvfb, barre système, FUSE, coupure) | `bin/e2e temoin` | 1 min | — (CI aussi) |

### 1.4 VM, paquets, Windows (hors `bin/test`)

| Suite | Ce qu'elle couvre | Lancer | Où | Durée |
|---|---|---|---|---|
| Fumée Linux + mises à jour | paquet deb/rpm installé, service empaqueté, appli lancée dans GNOME, captures ; `--update-to` : l'AppImage se remplace, deb/rpm téléchargés et installés (17 vérifications par VM) | `bin/deploy-vms [--update-to M]` (`tests/packaging/vm-smoke.sh`) | VM Ubuntu 24.04, Fedora | 10-15 min |
| Canal de test | page de téléchargement derrière le SSO, flux de mise à jour seulement avec jeton | `tests/packaging/check-feed.sh` | serveur (chaîne publique) | 5 s |
| Paquet dans la VM | seul le paquet installé, menu D-Bus, fenêtres, Nautilus | `tests/demo/vm-install-package.sh`, `vm-check-package.sh` | VM Ubuntu | 5 min |
| Premier lancement | assistant réel piloté par CDP, compte dans le trousseau, service systemd, emblèmes | `tests/demo/vm-flow.sh` (`app/tests/e2e/vm-wizard.mjs`) | VM Ubuntu | 5 min |
| Nautilus | emblèmes et menu contextuel de l'extension | `tests/nautilus/run.sh` | conteneur Nautilus 46 | 3 min |
| VFS Windows | 9 scénarios Cloud Files : arbre initial, hydratation, épingler / libérer, changements locaux et distants, hors ligne + rejeu, conflit, corbeille (`results.json`) | `tests/windows/run_tests.py` (après `tests/windows/deploy.sh`) | VM Windows 11 | 10 min |
| Cas particuliers sous Windows | les scénarios `EDGE-*` de `tests/core/edge.py` rejoués contre `twake-vfs` (§ 2 bis) : 54 sur 58 (DK-01/02, MT-02/03 sans objet), SD-12/13, NM-04 et CR-04 en version Windows | `tests/windows/edge_win.py [--no-build]` (`EDGE_ONLY=…`, `EDGE_VERBOSE=1`) | VM Windows 11 + instances `winedge` / `winedge2` | 12 min |
| Appli Windows installée | parité de l'API, verrou, Office hors ligne + conflit, applications et Drive hors ligne, index plein texte (61) ; avec les fumées : 75 | `bin/deploy-windows --checks` (`app/tests/e2e/vm-windows.mjs`) | VM Windows 11 | 15 min |
| Nuit | tests aléatoires longs (`core-fuzz-long`) et longue durée (`core-soak`), rapport publié | `bin/nightly` (minuteur systemd utilisateur, 2 h, seulement si `main` a changé) | serveur | 3 h 30 |
| CI GitHub | lint, témoin, appli (typecheck, Vitest, build, e2e simulé), paquets Linux, installateur Windows (clippy MSVC), macOS 15 et 26 (§ 1.5, Vitest et paquet sans certificat, non bloquant) | push sur `main` ou `ci/**` | GitHub | 15 min |

### 1.5 macOS (`bin/test macos-rust macos-swift macos-build macos-finder`, sur un Mac ; jamais dans `all`)

| Suite | Ce qu'elle couvre | Où | Durée |
|---|---|---|---|
| `macos-rust` | rustfmt, clippy et tests de `twake-core`, `twake-index` (dont la sonde de l'isolement), `twake-service` et `twake-vfs-macos` (méthodes `fp.*` : listes, changements depuis une position, création, modification, corbeille, drives partagés, limite de place, contenu sans le serveur, changements du serveur montrés avant l'envoi des nôtres, menu du Finder, ce qui est redit après une mise à jour ; le vrai binaire contre un serveur simulé, dont un PDF retrouvé par son texte). Ces tests tournent aussi sous Linux dans `rust-unit` | Mac, CI (`macos`) | 30 s (+2 min de compilation) |
| `macos-swift` | extension File Provider et superviseur contre un faux service sur un vrai socket (55) : ce qui est envoyé au service (seulement les champs modifiés), ce qui est rendu à macOS (dont les entrées du menu et les badges), chaque erreur, l'annulation, un service qui s'arrête, contenus laissés par un arrêt ; place à libérer que macOS refuse d'abord ; relance du service, un seul superviseur à la fois, compte retiré, application jetée, remplacée ou déplacée, journal, emplacements | Mac, CI (`macos`) | 30 s |
| `macos-build` | `macos/build.sh` sans certificat : tout compile, s'assemble et se signe « ad hoc » (le résultat ne peut pas tourner) | Mac, CI (`macos`) | 1 min (+2 min de compilation) |
| (paquet) | `SIGN_ID=- TEAM=UNSIGNED bin/build macos` : l'application entière en dmg et zip, signatures contrôlées par `codesign --verify --deep` ; le résultat est jeté | Mac, CI (`macos`) | 1 à 2 min |
| `macos-finder` | le vrai dossier dans le Finder, l'application signée et un serveur Twake à elle (`tests/macos/finder.py`, 17 scénarios) : lire, enregistrer (dont à la façon de Word), dossiers, noms (accents, casse, longueur), noms que macOS confond, corbeille du Mac et de Twake, suppression directe, dossier jeté pendant que Twake y ajoute un fichier, conserver sur ce Mac puis libérer, étiquettes et dates, fichiers techniques, recherche dans le contenu, conflit, réseau coupé puis rétabli, service et superviseur tués. `big`, à demander : 100 000 éléments et les seuils de [`mesures-performances.md`](../environnement/mesures-performances.md) | Mac avec Docker et l'application d'essai activée ; pas la CI (il faut un certificat et l'accord de l'utilisateur dans Réglages) | 3 min |

La partie Electron du Mac est dans `app-unit`, sur tous les systèmes : `macos.test.ts` (fiche des comptes, inscription et réparation du superviseur, ouverture par le service, compte retiré, corbeille vidée, notifications, dossier Applications, menus et Dock) et `app-windows.test.ts` (fenêtre Drive hors ligne, reconnexion d'un compte retiré).

Pas encore couvert par une suite : ce que le Finder montre (badges, menus, dont « Remettre »), les drives partagés et une mise à jour de l'application, dans le vrai dossier. Essayés à la main, voir [`macos/README.md`](../../macos/README.md) et le journal.

## 2. Cas particuliers de synchro : `tests/core/edge.py`

Chaque scénario travaille dans `/<exécution>/<id>` de l'instance `edge` ; le service tourne en
`--poll 0 --no-realtime` et les deux côtés divergent par `pause` → changements → `resume`. Chaque scénario finit
par la comparaison **base locale == montage == serveur** du dossier. Résultat du 2026-12-16 : voir la colonne
(dernier passage complet : 37 réussis, 0 échec, 0 échec connu).

Drives partagés (EDGE-SD-*, 2026-12-22) : l'instance **`edge2`** (créée avec `edge` par `bin/stack reset edge`)
possède des drives partagés avec `edge` en écriture, créés neufs avant chaque exécution par
`tests/core/edge_drives.py` (invitation lue dans Mailpit, acceptée par `edge`) et supprimés après : « Drive A » et
« Drive B » (même propriétaire), « Drive Retiré » et « Drive Retiré 2 » (`edge` en est retiré), « Drive Lecture »
(passé en lecture seule), deux « Projet », « Drive Englobant » avec « Drive Compta » à l'intérieur (P50), et un dossier partagé avec `edge` (partage synchronisé) dont un sous-dossier est le drive « Drive Interne ». EDGE-SD-09 relance le service avec le temps réel et un compte qui peut
suivre `io.cozy.sharings` (`token-edge-full.json` : la portée `*` des nouvelles installations demande le code e-mail,
impossible par la CLI ; `io.cozy.sharings:GET` donne le même abonnement) ; EDGE-SD-10 avec le compte de portée réduite. Chaque scénario travaille dans son dossier `<exécution>-<id>` du drive, créé par le
propriétaire ; la comparaison porte sur ce dossier (serveur vu par `edge2` == montage). Sans `edge2`, ces
scénarios échouent avec un message qui le dit.

Erreurs serveur provoquées (EDGE-ER-02/03) : un **mandataire HTTP** (`FaultProxy`, dans `edge.py`, bibliothèque
standard) tourne dans le conteneur devant l'instance (https) et répond à certaines requêtes par 5xx / 429 (avec
`Retry-After`) au lieu de les transmettre ; la stack n'est pas modifiée. Le service refuse de changer d'adresse
d'instance sur sa base : ces scénarios lancent un second service (dossier de données à lui, même point de montage)
dont le compte pointe sur le mandataire, puis remettent le service habituel (`proxied()`).

| Id | Risque | Scénario | Résultat |
|---|---|---|---|
| EDGE-MV-01 | déplacements | dossier renommé des deux côtés : le nom du serveur l'emporte, le contenu suit | ✅ |
| EDGE-MV-02 | déplacements | fichier déplacé localement dans un dossier mis à la corbeille sur le serveur : dossier restauré | ✅ |
| EDGE-MV-03 | déplacements | fichier modifié localement pendant que son dossier parent est déplacé sur le serveur | ✅ |
| EDGE-MV-04 | déplacements | fichier renommé sur le serveur pendant une modification locale | ✅ |
| EDGE-MV-05 | déplacements | a → b puis nouveau a | ✅ |
| EDGE-MV-06 | déplacements | noms échangés par un nom temporaire (a→t, b→a, t→b) | ✅ (BUG-EDGE-2 corrigé) |
| EDGE-MV-07 | déplacements | dossier a → b → c → b : un seul déplacement, même identifiant | ✅ |
| EDGE-MV-08 | déplacements | parent renommé puis enfant renommé | ✅ |
| EDGE-MV-09 | déplacements | déplacements croisés (A dans B ici, B dans A sur le serveur) : cycle | ✅ (BUG-EDGE-3 corrigé) |
| EDGE-MV-10 | déplacements | fichier déplacé localement pendant qu'il est mis à la corbeille sur le serveur : restauré puis déplacé dans le même cycle, sans 412 | ✅ (BUG-FUZZ-1 corrigé, 2026-12-24) |
| EDGE-MV-11 | perte de données | fichier renommé par-dessus un autre (enregistrement d'éditeur) pendant que son propre déplacement est encore en route (requête retenue 3 s par le mandataire, règle `delay`), puis modifié sur le serveur avant que sa suppression n'y arrive (retenue 3 s elle aussi) : la modification du serveur reste, le fichier remplacé porte le contenu renommé | ✅ (BUG-FUZZ-6 et BUG-RENAME-1 corrigés, § 4 bis) |
| EDGE-DL-01 | perte de données | `rm -r` local d'un dossier dont un fichier est modifié sur le serveur | ✅ (BUG-EDGE-4 corrigé) |
| EDGE-DL-02 | perte de données | fichier modifié localement, son dossier mis à la corbeille sur le serveur | ✅ (BUG-EDGE-6 corrigé) |
| EDGE-DL-03 | perte de données | fichier détruit sur le serveur (corbeille vidée) pendant une modification locale : recréé | ✅ |
| EDGE-DL-04 | perte de données | créé puis supprimé avant envoi : rien n'est envoyé, rien dans la corbeille | ✅ |
| EDGE-DL-05 | perte de données | modifié, supprimé sur le serveur, remodifié avant la synchro | ✅ |
| EDGE-DL-06 | perte de données | fichier modifié sur le serveur depuis la dernière relève, puis lu à la demande : la nouvelle version, entière, pas EIO | ✅ (BUG-FUZZ-2 corrigé, 2026-12-24) |
| EDGE-DL-07 | perte de données | fichier renommé puis supprimé localement pendant qu'il est modifié sur le serveur : revient sous le nom du serveur | ✅ (BUG-FUZZ-3 corrigé, 2026-12-24) |
| EDGE-DL-08 | perte de données | fichier réenregistré (réécrit, puis complété) pendant l'envoi de sa version précédente (débit sortant bridé) : la dernière version arrive sur le serveur, rien ne reste en file | ✅ (2026-12-24) |
| EDGE-DL-09 | perte de données | fichier mis à la corbeille sur le serveur juste avant d'être écrit sur le poste (la mise à jour faite à l'ouverture apporte la corbeille) : restauré à sa place avec la modification locale | ✅ (BUG-FUZZ-7 corrigé, 2026-12-26) |
| EDGE-DL-10 | perte de données | dossier renommé puis supprimé avec son contenu (`rm -r`) pendant qu'un fichier dedans est modifié sur le serveur : le dossier et le fichier reviennent sous les noms du serveur, rien en file | ✅ (BUG-FUZZ-8 corrigé, 2026-12-26) |
| EDGE-DL-11 | perte de données | dossier supprimé avec son contenu (`rm -r`) pendant que le serveur y ajoute un fichier que le poste n'a pas encore vu : le dossier et le nouveau fichier restent, le reste est supprimé, rien en file | ✅ (BUG-FUZZ-10 corrigé, 2026-12-26) |
| EDGE-DL-12 | perte de données | fichier renommé puis mis à la corbeille sur le serveur pendant qu'il est modifié sur le poste : restauré avec la version locale sous le nom du serveur, rien en file | ✅ (BUG-FUZZ-11 corrigé, 2026-12-27) |
| EDGE-DL-13 | perte de données | dossier créé sur le poste (avec un fichier dedans) pendant que son parent est mis à la corbeille sur le serveur, après la dernière lecture du flux : le parent est restauré, le nouveau dossier et son fichier arrivent sur le serveur | ✅ (BUG-FUZZ-12 corrigé, 2026-12-27) |
| EDGE-TY-01 | types | fichier remplacé localement par un dossier du même nom | ✅ |
| EDGE-TY-02 | types | fichier remplacé sur le serveur par un dossier du même nom | ✅ |
| EDGE-TY-03 | types | même nom créé des deux côtés : fichier ici, dossier sur le serveur | ✅ |
| EDGE-TY-04 | types | dossier (avec contenu) remplacé localement par un fichier du même nom | ✅ |
| EDGE-NM-01 | noms | renommage d'un dossier qui ne change que la casse | ✅ |
| EDGE-NM-02 | noms | même nom créé en NFC ici et en NFD (Mac) sur le serveur | ✅ |
| EDGE-NM-03 | noms | nom long (229 octets UTF-8, caractères multi-octets) | ✅ |
| EDGE-NM-04 | noms | noms à encoder dans l'URL (`%#&?=+;`), espaces au début et à la fin, émoji, point final, tabulation | ✅ |
| EDGE-ER-01 | erreurs serveur | le serveur refuse un envoi (HTTP 500 injecté par le mandataire de pannes du test, comme ER-02/03) : reste en attente, nouvel essai, visible, lisible, puis envoyé une seule fois quand le serveur accepte | ✅ (BUG-EDGE-5 corrigé) |
| EDGE-ER-02 | erreurs serveur | 503 + `Retry-After` sur deux envois (mandataire) : état « serveur indisponible », activité `sync_retry`, contenu lisible, envoyé une fois le serveur revenu | ✅ |
| EDGE-ER-03 | erreurs serveur | 500 puis 429 sur le flux des changements : le moteur réessaie seul (sans action locale) et rattrape | ✅ |
| EDGE-ER-04 | erreurs serveur | lecture à la demande : 503 (mandataire) puis réponse coupée à mi-chemin (longueur annoncée, moitié envoyée, connexion fermée) : réessayée, le lecteur reçoit le contenu entier dès la première lecture, pas d'état « hors ligne », rien de partiel dans le cache | ✅ (BUG-EDGE-9 corrigé) |
| EDGE-ER-05 | erreurs serveur | envoi qui n'atteint pas le serveur pendant plusieurs cycles (connexion fermée sans réponse par le mandataire, règle `drop`), puis un 503 : envoyé quelques secondes après, une seule fois | ✅ (BUG-FUZZ-4 corrigé) |
| EDGE-ER-06 | erreurs du serveur | création faite par le serveur mais sa réponse perdue (502), renvoyée : le fichier déjà créé est repris, pas créé une seconde fois, même s'il a été renommé entre-temps | ✅ (BUG-FUZZ-9 corrigé, 2026-12-26) |
| EDGE-CR-01 | plantages | service tué (-9) au milieu d'un envoi de 6 Mo (réseau bridé), redémarré | ✅ |
| EDGE-CR-02 | plantages | service tué (-9) avec une file de changements d'arborescence, redémarré | ✅ |
| EDGE-CR-04 | plantages | service tué (-9) au milieu d'un téléchargement à la demande (débit entrant bridé) : le lecteur ne reçoit jamais un contenu partiel, rien ne reste dans `cache/tmp` après le redémarrage, lecture suivante entière | ✅ (BUG-EDGE-10 corrigé) |
| EDGE-CR-03 | plantages | service tué (-9) pendant la synchro initiale (flux des changements lu page par page, 12 dossiers × 15 fichiers), redémarré : arbre complet, rien en double ; le montage s'ouvre tout de suite avec l'arbre déjà reçu et le reste arrive en arrière-plan (question Q4 du chantier) | ✅ (2026-12-24) |
| EDGE-OF-01 | hors ligne | dossier renommé hors ligne pendant que le serveur y ajoute un fichier | ✅ |
| EDGE-OF-02 | hors ligne | réseau qui coupe trois fois pendant un envoi | ✅ (a révélé BUG-EDGE-7, corrigé) |
| EDGE-OF-03 | hors ligne | réseau lent avec pertes (`tc netem` : 150 ms ± 50, 5 % de pertes, 8 Mbit/s, et débit entrant limité) : 4 Mo envoyés et 4 Mo reçus, entiers, une seule fois | ✅ (2026-12-24, ≈ 100 s) |
| EDGE-OF-04 | hors ligne | réseau figé dans les deux sens 45 s (tous les paquets perdus, lien toujours « up », comme un Wi-Fi perdu) pendant un envoi et une lecture à la demande : la lecture rend la main (erreur, jamais un contenu partiel) au lieu de rester bloquée, l'envoi et la lecture aboutissent après | ✅ (2026-12-24 : la lecture rend la main en ≈ 37 s) |
| EDGE-DK-01 | disque | cache plein : la lecture échoue proprement (EIO immédiat), le service tient, repart une fois la place libérée | ✅ |
| EDGE-DK-02 | disque | disque des données (en attente d'envoi, base) plein : écriture refusée avec **ENOSPC**, base intègre, repart ensuite | ✅ |
| EDGE-MT-01 | horloge | fichier daté de 2100 et de 1970 (décalage d'horloge) : envoyé normalement | ✅ |
| EDGE-MT-02 | métadonnées | bit exécutable : serveur → poste ; `chmod +x` / `-x` local → serveur | ✅ (BUG-EDGE-1 corrigé) |
| EDGE-MT-03 | métadonnées | lien symbolique dans le dossier Twake Drive : refusé, rien envoyé | ✅ |
| EDGE-SE-01 | sécurité | service démarré avec un umask 022 sur des dossiers de données et de cache neufs : dossiers en 700, fichiers en 600 (base, contenus en attente d'envoi, cache), socket de l'API en 600 | ✅ (BUG-EDGE-11 corrigé) |
| EDGE-TR-01 | gros arbres | arborescence de 60 niveaux créée localement | ✅ (3 s) |
| EDGE-TR-02 | gros arbres | 1 000 fichiers écrits dans un dossier puis `rm -r` ; les 1 000 fichiers listés dans le montage | ✅ (≈ 15 s d'envoi, `rm -r` = 1 opération ; a révélé BUG-EDGE-8, corrigé) |
| EDGE-TR-03 | gros arbres | longue durée (`EDGE_SOAK_S`, 90 s par défaut, 1 800 s dans `bin/test core-soak`) : modifications, lectures, renommages, suppressions et changements serveur en boucle ; descripteurs ouverts et mémoire du service stables | ✅ (2026-12-24, 90 s : 24 descripteurs stables, mémoire de 26 à 44 Mo) |
| EDGE-AU-01 | jetons | appareil déconnecté sur la plateforme (client OAuth révoqué) avec des changements non envoyés : état `auth_expired`, rien de perdu, tout part après reconnexion | ✅ |
| EDGE-SD-01 | drives | dossier (avec fichiers et sous-dossier) rangé par son propriétaire dans un drive : les fichiers arrivent chez le membre (listage par la route du drive, H1) | ✅ (2026-12-22) |
| EDGE-SD-02 | drives | fichier épinglé déplacé du drive A au drive B (même propriétaire) par un autre client : même inode, toujours épinglé, rien de retéléchargé (H2) | ✅ (2026-12-22) |
| EDGE-SD-02b | drives | idem de B vers A (l'autre ordre de lecture des flux, H2) | ✅ (2026-12-22) |
| EDGE-SD-03 | drives | dossier avec fichier déplacé de A à B par un autre client, puis fichier modifié localement : envoyé par les routes de B (H2) | ✅ (2026-12-22) |
| EDGE-SD-04 | perte de données | fichier en cache sorti d'un drive hors ligne, puis membre retiré du drive avant l'envoi : le fichier reste à sa destination et est envoyé ; un fichier rangé dans le drive revient à sa place (H3) | ✅ (2026-12-22) |
| EDGE-SD-05 | drives | flux du drive A en 502 (mandataire) : Drive personnel et drive B continuent, état **`warning`** (`warning_kind: drive_unavailable`, plus d'`error_kind`, P49) nommant « Drive A », déplacement B → A retenu puis retrouvé avec le même inode (H4, P34) | ✅ (2026-12-22) |
| EDGE-SD-06 | drives | déplacement Drive personnel → drive d'une autre instance dont la réponse est perdue (le mandataire transmet puis répond 502), repris : un seul exemplaire, aucun refus (H5) | ✅ (2026-12-22) |
| EDGE-SD-07 | noms | deux drives nommés « Projet » : « Projet » et « Projet (2) », chacun avec son contenu (M1) | ✅ (2026-12-22) |
| EDGE-SD-08 | drives | drive passé en lecture seule avec deux modifications en attente : gardées (`refused`), une alerte, pas de copie de conflit, conflit → « Récupérés », « Envoyer maintenant », droits revenus → envoi, « Annuler » → « Récupérés » (P35) | ✅ (2026-12-22) |
| EDGE-SD-09 | drives | partages gardés en local, temps réel : `sharings.list` (drive, membres, droits), `mirror.status` ; drive passé en lecture seule **vu en 0,2 s** sans écriture ni scrutation, nouveau fichier refusé (`EACCES`), `drive_read_only` ; modification faite en pause puis lecture seule : retenue `refused` **sans requête** (« read-only: … », serveur inchangé) ; droits revenus → envoyée, `drive_writable` (P6 b, P35) | ✅ (2026-12-22) |
| EDGE-SD-10 | drives | compte de portée réduite (installation antérieure à l'ADR 025) avec temps réel : abonnement `io.cozy.sharings` refusé et abandonné, une seule connexion, fichiers toujours signalés (0,2 s), partages quand même gardés (P6 b) | ✅ (2026-12-22) |
| EDGE-SD-11 | drives | dossier créé (avec un fichier) et renommage faits hors ligne dans un drive, puis membre retiré : activité `drive_changes_dropped` nommant le dossier et « a.txt → b.txt », fichier dans « Récupérés/Drive Retiré 2 » (P51) | ✅ (2026-12-22) |
| EDGE-SD-12 | drives | drive dans un drive (P50, ADR 027) : montré une seule fois dans le drive englobant, lien symbolique relatif dans « Drives partagés » (même inode par les deux chemins, un seul contenu en cache), modification par le lien et déplacement vers le drive englobant envoyés, ajout du propriétaire vu, lien absent du serveur et non supprimable / renommable (`EACCES`) ; puis `edge` quitte le drive englobant : le drive intérieur prend sa place sous « Drives partagés » avec les mêmes lignes (inode, épinglage, cache), local == serveur, modification envoyée par ses propres routes | ✅ (2026-12-23) |
| EDGE-SD-13 | drives | drive dans un dossier partagé avec nous (P50) : montré une seule fois, dans le dossier (copie reconnue par `XorID`), lien `../Dossier partagé …/Sous-drive` dans « Drives partagés », RPC `drives.links`, modification par le lien arrivée chez le propriétaire (par le partage du dossier) | ✅ (2026-12-23) |
| EDGE-SD-14 | perte de données | dossier partagé avec nous (partage synchronisé, pas un drive) dont le propriétaire nous retire, avec trois modifications en attente (fichier modifié, fichier et sous-dossier créés) : tout reste sur notre instance (copie du dossier ou « Récupérés »), rien en échec, activité `share_removed`, local == serveur | ✅ (2026-12-24 ; partages relus chaque minute) |

## 2 bis. Tests aléatoires dirigés par un modèle : `tests/core/fuzz.py`

_Ajouté le 2026-12-24 (chantier « robustesse », `points/robustesse.md`)._ Les scénarios `EDGE-*` vérifient des cas qu'on a pensé à écrire ; le fuzz cherche ceux qu'on n'a pas imaginés. Un **cas** est tiré d'une graine : un petit arbre de départ, puis des tours où trois acteurs agissent **en même temps** sur le même dossier : deux services `twake-sync` (deux postes du même utilisateur, chacun son client OAuth et son montage, pilotés par le montage comme un utilisateur : créer, réécrire, ajouter, enregistrement atomique, renommer, changer la casse, déplacer, supprimer, `mkdir`, dossier renommé / déplacé / `rm -r`, lectures qui téléchargent ; noms non ASCII, NFC et NFD) et la plateforme par l'API des fichiers, comme Drive web (créer, PUT, renommer, déplacer, corbeille, suppression définitive, dossiers). Pendant ce temps, un **plan de pannes** perturbe chaque service par son propre mandataire (`ChaosProxy` : coupure, 5xx / 429, réponse perdue après exécution, téléchargement tronqué, lenteur) et par des arrêts brutaux (-9) suivis d'un redémarrage.

Après chaque tour, tout est rétabli, le fuzz attend la stabilisation, puis vérifie les invariants :
- I1 arbre : base de chaque service == son montage == serveur, et les deux postes identiques ;
- I2 contenu : **aucun contenu perdu** : chaque écriture porte un jeton unique, qui doit se trouver sur le serveur, dans une copie de conflit ou dans « Récupérés », sauf si un acteur qui l'avait **vu** l'a remplacé ou supprimé ;
- I3 doublons : un jeton dans plusieurs fichiers seulement si les autres sont des copies de conflit ou des récupérés ; pas de « nom (2) » que personne n'a demandé, pas de reste `.twake-swap` ;
- I4 file : files des deux services vides (rien en attente, en échec ou refusé) ;
- I5 santé : services vivants, aucune panique, aucune erreur inattendue renvoyée à une opération locale ;
- I6 vivacité : stabilisation en moins de `FUZZ_SETTLE` secondes (180).

Un cas qui échoue est enregistré (`case.json`), puis **réduit automatiquement** (delta debugging sur ses actions et ses pannes, services et dossier neufs à chaque essai) en `minimal.json` et une recette lisible (`recipe.txt`) qui sert à écrire le scénario `EDGE-*` de non-régression ; le cas réduit est rejoué plusieurs fois et son taux de reproduction indiqué (même graine = mêmes actions et même plan ; l'entrelacement des fils, lui, ne se rejoue pas à l'identique). L'oracle est vérifié à chaque exécution courte : un autotest détruit un contenu dans le dos du modèle et doit voir un échec « content ».

Lancer (instance vide **`robust`**, `bin/stack reset robust`) :
- `bin/test core-fuzz` (dans `bin/test core`) : profil court, ≈ 4 min de cas (3 tours, 10 actions par acteur, une panne par service et par tour) puis réduction (5 min au plus) ;
- `bin/test core-fuzz-long` (hors `all`, pour la nuit) : profil long, 3 h de cas plus gros (6 tours, 25 actions, 3 pannes) ;
- à la main : `ONLY=fuzz FUZZ_PROFILE=short|long [FUZZ_SEED=n] [FUZZ_BUDGET=s] tests/core/run.sh <dossier>` ; rejouer un cas : `FUZZ_REPLAY=<dossier>/fuzz/<cas>/minimal.json`.
- Rapport : `<dossier>/fuzz/report.html` (un tableau par cas : graine, verdict, invariants violés, recette réduite, journaux) et `report.json`.
- Exécution de nuit (`bin/nightly`, minuteur systemd utilisateur `infra/nightly/`, installé par `bin/nightly install`) : chaque nuit à 2 h, **seulement si `main` a changé** depuis la dernière exécution, `core-fuzz-long` puis `core-soak` sur la dernière version de `main`, dans un worktree détaché `~/dev/twake-desktop-wt/_nightly`. Rapport publié sans secret (résumé, `report.html`, recettes réduites ; tout fichier qui ressemble à un jeton est retiré) sur https://tests.tdesk.dev.sonadresse.com (derrière Authelia) ; sorties complètes, privées, dans `~/.local/state/tdesk-nightly/runs` (7 dernières). `bin/nightly status` : minuteur, dernier commit testé ; `bin/nightly run --force` : relancer sans changement de `main`.

Bogues trouvés (§ 4) : BUG-FUZZ-1 (EDGE-MV-10), BUG-FUZZ-2 (EDGE-DL-06), BUG-FUZZ-3 (EDGE-DL-07), dès les graines 1 et 2 ; BUG-FUZZ-4 (EDGE-ER-05) et BUG-FUZZ-5 (cause pas encore trouvée) par la première campagne longue (graine 31) ; BUG-FUZZ-6 (EDGE-MV-11) par l'exécution courte suivante ; BUG-FUZZ-7 (EDGE-DL-09) et BUG-FUZZ-8 (EDGE-DL-10) par des exécutions courtes du 2026-12-26 ; BUG-FUZZ-9 (EDGE-ER-06) et BUG-FUZZ-10 (EDGE-DL-11) en rejouant en entier le cas de la graine 31 ; BUG-FUZZ-11 (EDGE-DL-12) et BUG-FUZZ-12 (EDGE-DL-13) par la première exécution de nuit (2026-12-27, graine 36955). Faux positifs de l'oracle corrigés en route : copie de conflit renommée par un acteur, lecture préalable d'un renommage par-dessus un fichier hors ligne, `rm -r` du modèle qui supprimait un fichier arrivé par le flux entre sa lecture et sa suppression (il lit maintenant chaque fichier juste avant de l'effacer), fichier disparu pendant la lecture des contenus par l'oracle (404 : erreur de l'outil au lieu d'un constat ; il relit l'arbre, puis signale « l'arbre change encore »), vus à la première exécution de nuit (2026-12-27).

## 2 bis. Les mêmes cas particuliers sous Windows : `tests/windows/edge_win.py`

Ajouté le 2026-12-24 (chantier « windows », § 6 point 3). Le code des scénarios est celui de `edge.py` : `edge_win.py` le charge et remplace ses primitives par des équivalents Windows, pilotés depuis le serveur par **une seule** connexion SSH vers un exécuteur PowerShell persistant dans la VM (`tests/windows/winsession.py`, ~14 ms par appel au lieu de 1,6 s par `winps`) :

- opérations de fichiers sous le montage → la racine de synchro de test `%USERPROFILE%\Twake Edge` (renommage par `MoveFileExW`, `rm -r` par `rd /s /q` car `Directory.Delete` saute les fichiers fantômes, chemins longs en `\\?\`) ;
- le service → un `twake-vfs.exe` à part (tâche planifiée `TwakeVfsEdge`, dossier `%LOCALAPPDATA%\TwakeEdge`, `--poll 0 --no-realtime` comme sous Linux), sans toucher à l'application installée ni à `winui` ; `settle` attend deux balayages locaux finis (Windows voit les changements au balayage suivant, Linux sur le moment) puis un état « à jour » écrit après ;
- attribut `id` → `item.info` ; `st_ino` → l'identité du fichier fantôme ; coupure réseau → règle de pare-feu dans la VM ; `tc` → stratégie QoS sur `twake-vfs.exe` ;
- le mandataire de pannes reste sur le serveur, joint par la VM via un tunnel SSH inverse ;
- comptes `winedge` (membre) et `winedge2` (propriétaire des drives, `tests/core/edge_drives.py` avec `EDGE_MEMBER=winedge`) ;
- journal du service de chaque scénario dans `/tmp/tdesk-test-$USER/winedge-run/edge-win-<id>.log` (en cas d'échec, ou toujours avec `EDGE_VERBOSE=1`).

Sans objet sous Windows : EDGE-DK-01/02 (tmpfs limité du conteneur Linux ; sous Windows le contenu est dans les fichiers fantômes, éviction testée par `run_tests.py`), EDGE-MT-02 (pas de bit exécutable sur NTFS), EDGE-MT-03 (liens symboliques réservés aux administrateurs). Versions Windows : EDGE-SD-12/13 (raccourcis `.lnk` au lieu de liens symboliques ; un raccourci supprimé revient), EDGE-NM-04 (noms que Windows accepte), EDGE-CR-04 (pas de `cache/tmp` : le téléchargement va droit dans le fichier fantôme, et la stratégie QoS ne freine que ce que la VM envoie ; le téléchargement est ralenti par le mandataire, règle `slow` ajoutée à `FaultProxy`, et lu par un autre processus de la VM).

Résultat du 2026-12-24 : **54 réussis sur 54 applicables** (dont les 7 scénarios ajoutés à `edge.py` le même jour par le chantier « robustesse »), après correction de 15 bogues du service Windows (§ 4 ter).

## 3. Matrice des risques

Pour chaque domaine : ce qui est couvert (avec les tests) et les **manques**, classés par risque (⚠ = à faire en
priorité).

### Perte de données
- Couvert : règles « modifié vs supprimé » (`planner.rs::modify_vs_remote_trash_restores`,
  `local_delete_vs_remote_modify_redownloads`, `local_item_in_a_remotely_trashed_dir_restores_it`,
  `store.rs::hard_delete_of_a_dirty_node_keeps_it`), conflits (`conflicts-in-container.sh` d.txt / e.txt),
  EDGE-DL-01…05, EDGE-MV-02, EDGE-AU-01 ; contenu en attente jamais évincé (`cache-in-container.sh`), arrêt brutal
  (`core-recovery`, EDGE-CR-01/02), partage retiré (`core-revoke`), disque plein (EDGE-DK-01/02).
- Couvert aussi (2026-12-16) : erreurs serveur transitoires et définitives
  (`ops.rs::server_error_is_retried_later_and_content_stays_readable`, `permanent_error_is_visible_and_content_kept`,
  EDGE-ER-01/02/03), `rm -r` vs modification serveur (`planner.rs::rm_r_of_a_folder_keeps_the_remotely_modified_file`,
  EDGE-DL-01).
- Couvert aussi (2026-12-24) : erreur serveur et réponse coupée pendant un téléchargement à la demande (EDGE-ER-04,
  BUG-EDGE-9 corrigé), dossier partagé retiré avec des modifications en attente (EDGE-SD-14), tests aléatoires
  « aucun contenu perdu » entre deux postes et Drive web (§ 2 bis).
- Manques : quota dépassé (413) en vrai (`quota_exceeded` n'est testé que côté interface) ;
  état incohérent « contenu local sans envoi en attente » (BUG-FUZZ-5, cause pas trouvée).

### Conflits
- Couvert : `planner.rs` (contenu, même contenu, renommages croisés, nom déjà pris), `write-in-container.sh`,
  `conflicts-in-container.sh` (copie de conflit, trois résolutions), EDGE-TY-03, EDGE-NM-02, Office
  (`e2e-office` div/lock, `office.test.ts` F.3), Windows (`run_tests.py` conflict, `vm-windows.mjs`).
- Manques : conflit sur un fichier **jamais téléchargé** modifié hors ligne des deux côtés (`tree` le fait sans
  conflit) ; dossier ici vs fichier sur le serveur (l'inverse de EDGE-TY-03) ; conflit en chaîne (la copie de conflit
  elle-même en conflit) ; date des copies autour de minuit (unitaire côté appli seulement).

### Déplacements et renommages
- Couvert : `store.rs::rename_and_move_keep_identity`, `tree-in-container.sh`, EDGE-MV-01…09, drives (`core-drives`).
- Couvert aussi (2026-12-16) : `ops.rs::swapped_names_are_moved_in_order_without_conflict`,
  `planner.rs::crossed_moves_keep_the_server_tree`, `ops.rs::restore_of_a_folder_comes_before_its_content`.
- Couvert aussi (2026-12-27) : enregistrement par renommage, une ou deux fois, pendant qu'une requête sur le même fichier
  est en route ; ce qui était attaché au fichier remplacé (BUG-RENAME-1 et 2, § 4).
- Manques : cycle de trois noms ou plus (a→b→c→a : même code, seul l'échange à deux est testé) ; déplacement d'un dossier **non téléchargé**
  contenant des fichiers en cours d'envoi ; `move_and_trash_file_from_inside_move`, `trash_file_and_move_parent`,
  `move_overwriting_dir` (cozy-desktop, § 5) ; déplacement vers un dossier partagé en lecture seule en hors ligne.

### Noms entre systèmes
- Couvert : `names.rs` (3), `core-names` (16), EDGE-NM-01…04, `engine.rs::names` (Windows) ; macOS, deux noms qui ne
  diffèrent que par la casse ou la normalisation (ADR 020 § 6) : `replicated_fs.rs` et `fs/tests.rs` (`macos-rust`).
- Manques : ⚠ **Windows** : ces mêmes noms (suffixe local pas encore fait) ; chemins > 260 caractères sous Windows ; noms de plus de 255 octets et noms
  contenant `/` (unitaires seulement : la stack de test refuse au-delà de ~245 octets, § 4) ; renommage
  compatible → incompatible → compatible (cozy-desktop `platform_incompatibilities`).

### Hors ligne / en ligne
- Couvert : coupures franches (`write`, `tree`, `cache`, EDGE-OF-01/02), NetworkManager (`core-nm`), « Wi-Fi d'hôtel »
  (`bin/vm offline`, VM), Office (`e2e-office` offline/switch), Drive hors ligne (`e2e-apps`).
- Couvert aussi (2026-12-24) : réseau lent avec pertes (EDGE-OF-03), réseau figé sans coupure du lien (EDGE-OF-04),
  coupures et réponses perdues au hasard dans les tests aléatoires (§ 2 bis).
- Manques : portail captif (le serveur répond du HTML) ; mise en veille / réveil du poste (VM seulement, manuel) ;
  retour du réseau pendant une résolution de conflit.

### Plantages et redémarrages
- Couvert : `recovery.rs` (2), `core-recovery` (14), EDGE-CR-01/02, journal anti-plantage Office (`e2e-office` crash),
  service relancé par l'appli (`oauth.test.ts` spawn, `windows.test.ts`).
- Couvert aussi (2026-12-24) : arrêt pendant la synchro initiale (EDGE-CR-03), pendant un téléchargement (EDGE-CR-04,
  BUG-EDGE-10 corrigé), arrêts au hasard dans les tests aléatoires (§ 2 bis).
- Manques : arrêt pendant l'application d'une
  page du flux (transaction SQLite) ; base SQLite corrompue ou d'un ancien schéma (migration testée :
  `store.rs::migrates_a_v2_database`, corruption non) ; plantage de l'appli pendant que le service écrit.

### Drives partagés et partages retirés
- Couvert : `sharing-in-container.sh` (lecture seule, membre en écriture), `core-drives`, `core-revoke` (drive
  retiré, « Récupérés »), `drives.rs` (7), `recovery.rs` (4), EDGE-SD-01…11 (2026-12-22 : dossier entré dans un
  drive, déplacements entre deux drives d'un propriétaire dans les deux ordres, drive retiré avant l'envoi d'un
  déplacement, drive injoignable, déplacement entre instances repris, drives de même nom, droits passés en lecture
  seule avec des modifications en attente ; partages gardés en local et droits vus par le temps réel, compte de
  portée réduite, changements hors ligne emportés par un drive retiré).
- Couvert aussi (2026-12-24) : dossier partagé (pas drive) retiré avec des modifications en attente (EDGE-SD-14).
- Manques : propriétaire qui supprime
  le drive (et non retire le membre) ; conflit dans un drive entre deux membres (bob et alice) ;
  drive dont la racine est un fichier (B1) ; coût des flux de drives d'organisation (M4).

### Gros arbres, performances
- Couvert : mesures 100 000 éléments (`bench_large.py`), envoi de 2 Gio (`core-bigfile`), EDGE-TR-01/02, cache du
  noyau (`core-inval`).
- Couvert aussi (2026-12-24) : mémoire et descripteurs sur une longue durée (EDGE-TR-03, `bin/test core-soak`).
- Manques : 100 000 éléments sous Windows (placeholders) ; 10 000 fichiers dans un même dossier (listage FUSE, `ls` paginé) ; `git clone` ou `rsync` dans le montage (prévu par
  l'environnement de test § 5.4, pas automatisé).

### Recherche : index plein texte (ADR 028)
- Couvert : `rust-unit` (ci-dessus) ; `service.test.ts` (contrat `search.query` sur le service simulé) ; `bin/e2e launcher` (section « Dans le contenu », mots surlignés, capture `13-lanceur-2b-contenu.png`) ; mesures `bench_large_tree`.
- Couvert aussi : groupe `core` « read » (alice) : docx, PDF et Markdown lus à la demande, indexés, retrouvés hors ligne par `search.query` avec extrait.
- Isolement du processus fils (ADR 032) : `twake-index/tests/sandbox.rs` (sonde : réseau TCP local et Internet, UDP/DNS, socket Unix, fichiers, `/proc/<service>/mem`, `ptrace`, `io_uring`, nouveau processus ; délai et mémoire), Linux (`rust-unit`), Windows (CI `windows-packages`, essayé dans la VM) et macOS (`macos-rust` ; en plus : service système de téléchargement, informations sur le service, signal, descripteurs hérités) ; évaluateur du filtre seccomp (`sandbox::linux::tests`) ; PDF et docx extraits dans le confinement par le vrai binaire (`fulltext.rs`).
- Fusion avec la recherche du serveur dans le lanceur (F6) : `remote-search.test.ts` (lecture de la réponse de `POST /files/search`, plages UTF-16, fusion sans doublon) ; `bin/e2e launcher` (mock) : réponse du serveur lue dans un fichier (`TDESK_TEST_REMOTE_SEARCH`), le fichier trouvé par le serveur s'ajoute après ceux de l'ordinateur (capture `13-lanceur-2b-contenu.png`) ; service réel : la pile répond 503, rien n'est ajouté.
- Fenêtre Drive hors ligne (étape 2) : `apps.test.ts` (`POST /files/search` au format de la plateforme, pages, plages UTF-16, refus, 503 sans index, drapeau ajouté à la page) ; `bin/e2e apps` scénario `offline` : recherche tapée dans le champ de Drive, mots du texte d'un docx, résultat affiché en 0,4 s (capture `12-apps-21-recherche-hors-ligne.png`).
- Préférences › Recherche : `run-e2e.mjs` suite `prefs` (service simulé) : état et isolement affichés, dossier exclu enregistré par le service (`index_exclude`), pause (capture `05-preferences-recherche.png`) ; `fulltext.rs::an_excluded_folder_is_not_indexed_and_leaves_the_index` (vrai indexeur : exclure un dossier parent retire le fichier de l'index, le réinclure l'y remet) ; `settings.rs` (validation de la liste). Extrait de la liste du lanceur : `snippet.test.ts`.
- Windows (`twake-vfs`) : `fulltext.rs::a_content_not_downloaded_is_skipped_then_indexed_once_it_is` (source de contenus enfichable : un fantôme non téléchargé n'est pas noté, il est regardé une fois puis plus avant le délai, indexé après `recheck_absent`) ; essai manuel dans la VM (2026-12-23) : `search.status` (198 indexés + 2 vides = les 200 fichiers hydratés ; `sandbox` = AppContainer + job), `search.query` (extraits), fantôme ouvert → indexé en 1 s, aucun des 69 fantômes téléchargé par l'indexeur. Automatique depuis le 2026-12-24 : `vm-windows.mjs` scénario `search` (13 vérifications : `search.status` avec AppContainer + job, txt et docx ouverts retrouvés par un mot de leur texte en moins de 2 s, fantôme jamais ouvert ni lu ni téléchargé (attribut RECALL_ON_DATA_ACCESS), lanceur « Dans le contenu » avec le mot dans l'extrait de la liste, fenêtre Drive hors ligne : `POST /files/search` répondu par l'index avec `meta.highlights`).
- Vrais documents (2026-12-24) : banc de mesure ponctuel hors du dépôt (corpus de 4 170 fichiers dans `~/.cache/tdesk-corpus`, scripts dans `~/.cache/tdesk-bench`) : résultat de chaque fichier, temps, mémoire, comparaison avec `pdftotext`, taille de l'index, temps des requêtes ; ses constats sont couverts par des tests unitaires (HTML : caractère multioctet après `&`, `>` dans un attribut ; xlsx ligne par ligne, feuille `Sheet2.xml`, textes sans cellules ; en-têtes docx, zones de texte, ODF sans modifications suivies ; PDF par MuPDF avec police standard non incluse et mot coupé en fin de ligne ; PDF sans page ; document protégé ; extrait d'un long texte trouvé loin du début).
- Manques : banc de vrais documents automatique (le corpus n'est pas redistribuable en entier) ; noms et textes NFD venus de macOS ; mémoire de l'indexeur sur une longue durée ; fusion avec la vraie recherche du serveur essayée à la main sur l'espace `search` (OpenSearch, Q6), le test automatique utilise une réponse enregistrée ; Windows : modification locale pas encore envoyée (indexée après l'envoi).

### Office : un seul envoyeur, bascules
- Couvert : ADR 016 de bout en bout (`e2e-office` : online, offline, switch, div, lock, crash), `core-editlock`,
  `office.test.ts`, Windows (`vm-windows.mjs` office).
- Manques : bascule pendant un enregistrement en cours ; xlsx/pptx hors ligne (docx seulement en e2e) ; deux
  fenêtres locales sur le même document ; macOS (l'éditeur n'y est pas encore).

### Applications Twake (interception PWA)
- Couvert : `apps.test.ts` (19), `e2e-apps` (68), Windows (`vm-windows.mjs` apps) ; fermer, recharger ou quitter sans
  perdre ce qui vient d'être tapé (`app-windows.test.ts`), OnlyOffice à rouvrir après une coupure (`apps-preload.test.ts`).
- Manques : changement de version de Drive (forme des requêtes) — à détecter par un test de contrat sur les réponses
  enregistrées ; autres applications que Drive hors ligne ; session web expirée pendant le hors ligne ; fermer une
  fenêtre dont la page a quelque chose à envoyer : Playwright répond lui-même à la question de la page, `e2e-apps` ne
  peut pas le vérifier (essayé à la main avec Notes et OnlyOffice, 2026-12-26).

### Sécurité : jetons, secrets, sockets
- Couvert : socket de l'API en mode 600 (`conflicts-in-container.sh`, `service.test.ts`, `e2e-app-real`), jetons dans
  le coffre du système et aucun jeton en clair (`e2e-app`, `core-keyring`, `secrets.rs::file_store_roundtrip_is_private`),
  rafraîchissement et refus (`api.rs`), révocation (EDGE-AU-01, déconnexion dans `e2e-app`), PKCE et vérification de
  l'état OAuth (`oauth.test.ts`), flux de mise à jour à jeton (`check-feed.sh`), aucun port TCP ouvert (`e2e-apps`),
  jeton retiré des pages gardées (`apps.test.ts`), fuite de jeton dans la VM Windows (`bin/deploy-windows`), droits
  du dossier de données Windows (`tests/windows/deploy.sh`).
  Droits des dossiers de données, en attente d'envoi et cache sous Linux : 700 / 600 quel que soit l'umask
  (EDGE-SE-01, BUG-EDGE-11 corrigé).
- Manques : ⚠ aucun jeton dans les **journaux** du service et de l'appli (à vérifier par un `grep` systématique en fin de
  suite) ; tube nommé Windows accessible à un autre utilisateur ; appli lancée avec un jeton d'une autre instance.

### Paquets, mises à jour
- Couvert : `bin/deploy-vms` (installation, service empaqueté, mise à jour AppImage / deb / rpm), `check-feed.sh`,
  `vm-install-package.sh --via-update`, NSIS (`windows.test.ts`, `bin/deploy-windows`), build CI. Mise à jour
  interrompue au téléchargement (`updater.test.ts` : le vrai electron-updater AppImage, réglé par notre
  `configureUpdater`, contre un flux local) : téléchargement coupé ou somme SHA-512 fausse, rien n'est installé, même
  à la fermeture, l'AppImage en place reste ; un bon téléchargement la remplace à la fermeture.
- Manques : ⚠ mise à jour interrompue **à l'installation** sous Linux (AppImage : electron-updater 6.8.11 supprime
  l'ancien fichier avant de mettre le nouveau à sa place, un arrêt entre les deux laisse le poste sans application ;
  test en VM à faire, correctif non retenu pour l'instant, `points/robustesse.md` Q2) ; retour à une version précédente
  (base d'un schéma plus récent) ; mise à jour pendant une synchro ou une édition Office ; Debian 12/13 et Ubuntu
  22.04/26.04 (seules Ubuntu 24.04 et Fedora ont une VM).

### Spécificités Windows
- Couvert : `run_tests.py` (9 scénarios Cloud Files), `vm-windows.mjs` (48), `windows.test.ts` (11),
  `engine.rs::names`, `rpc.rs::drive_paths`, clippy MSVC en CI.
- Couvert aussi (2026-12-24) : cas particuliers de la § 2 rejoués sous Windows (`edge_win.py`, § 2 bis), dont chemins longs (EDGE-TR-01), renommage de casse (EDGE-NM-01), drives partagés (EDGE-SD-*).
- Couvert aussi (2026-12-28) : l'application ne passe pas `--instance` à `twake-vfs.exe`, qui refuse cette option (`oauth.test.ts`). Avant, plus aucun compte ne pouvait être connecté sous Windows depuis l'ADR 034 : trouvé en installant le paquet dans une VM.
- Manques : collisions de casse (deux noms qui ne diffèrent que par la casse sur le serveur) ; fichiers verrouillés par une autre
  application (Word, antivirus) ; déplacement dans l'Explorateur d'un fichier en cours d'hydratation ; veille.

### Disque, horloge
- Couvert : EDGE-DK-01/02, éviction sous le seuil d'espace libre (`cache.rs`), EDGE-MT-01.
- Manques : vraie horloge décalée du poste (pas de `faketime` dans l'image, et le conteneur ne peut pas changer
  l'heure) : à faire dans une VM ; dates de l'activité et des copies de conflit avec une horloge fausse.

## 4. Bogues trouvés le 2026-12-16 (tous corrigés le même jour)

Corrections du 2026-12-16 (après-midi), chacune avec son scénario devenu test de non-régression :

| Id | Cause | Correction | Tests |
|---|---|---|---|
| BUG-EDGE-5 | toute réponse ni réseau ni 4xx connue finissait en `failed` silencieux ; la lecture d'un fichier jamais envoyé ne cherchait le contenu local que dans les opérations « en attente » | nouvelle classe d'erreur `Unavailable` (5xx, 429, 408, avec `Retry-After`) : l'opération reste en attente, retenue avec un délai croissant (2 s … 10 min, ou `Retry-After`), activité `sync_retry`, état `error` / `server_unavailable` + `retry_at` ; un cycle entier en 5xx est réessayé seul ; les autres erreurs → `failed` + activité `sync_error` + `failed_ops` dans l'état, méthode `ops.retry` ; contenu lisible aussi pour un envoi `failed`, un nouvel enregistrement relance l'envoi ; un 5xx au renouvellement du jeton n'est plus pris pour une révocation ; textes de l'interface (`present.ts`) | EDGE-ER-01/02/03, `ops.rs` (3), `error.rs` (1), `present.test.ts` |
| BUG-EDGE-3 | le planificateur ne regardait que les éléments modifiés des deux côtés ; le cycle vient d'un déplacement local (A) et d'un déplacement serveur d'un autre élément (B) | `planner.rs::fix_move_cycles` : un déplacement local qui crée un cycle est annulé (l'arborescence du serveur l'emporte), activité `move_cancelled` ; l'exécuteur n'envoie jamais un déplacement dans son propre sous-arbre | EDGE-MV-09, `planner.rs::crossed_moves_keep_the_server_tree` |
| BUG-EDGE-2 | déplacements de fichiers envoyés en parallèle, sans ordre entre eux | un déplacement attend l'élément qui tient encore son nom sur le serveur s'il part lui-même ; un cycle passe d'abord par un nom temporaire `x.twake-swap-<n>.ext` (l'élément de plus petit inode du cycle) | EDGE-MV-06, `ops.rs::swapped_names_are_moved_in_order_without_conflict` |
| BUG-EDGE-6 | restaurations dans l'ordre de la file, fichier avant dossier | une restauration attend celle d'un ancêtre lui aussi en attente de restauration (restaurer le dossier ramène le fichier) | EDGE-DL-02, `ops.rs::restore_of_a_folder_comes_before_its_content` |
| BUG-EDGE-4 | « supprimé vs modifié → retélécharger » ne ramenait que le fichier, pas ses dossiers supprimés (`rm -r` = une seule opération « corbeille » sur le dossier) | les dossiers supprimés au-dessus reviennent (leur opération retirée), les autres éléments supprimés gardent leur suppression avec une opération chacun | EDGE-DL-01, `planner.rs::rm_r_of_a_folder_keeps_the_remotely_modified_file` |
| BUG-EDGE-1 | `setattr` ignorait le mode | colonne `l_executable` (schéma v5), opération `meta` (`PATCH executable` avec `If-Match`) ; un aller-retour `chmod` avant envoi n'envoie rien | EDGE-MT-02 (+x et -x), `ops.rs::executable_bit_is_sent` |
| (constat) ENOSPC | toute erreur d'écriture du service rendait EIO | `Error::is_disk_full` → ENOSPC dans le montage | EDGE-DK-02 (vérifie ENOSPC) |

Tableau d'origine (comportement constaté avant correction) :

| Id | Scénario | Ce qui se passe | Gravité |
|---|---|---|---|
| BUG-EDGE-1 | EDGE-MT-02 | `chmod +x` dans le montage est accepté puis ignoré (`fs.rs` `setattr`) : le bit exécutable n'est pas envoyé (l'architecture § 4.7 dit « conservé ») ; serveur → poste fonctionne | faible |
| BUG-EDGE-2 | EDGE-MV-06 | échange de deux noms par un nom temporaire (a→t, b→a, t→b), ce que font des éditeurs et des scripts : les deux déplacements partent en parallèle, chacun reçoit 409 sur le nom de l'autre, et **les deux fichiers sont renommés « a (conflit Edge …).txt » / « b (conflit …) »**, sur le serveur et sur le poste. Rien de perdu, mais les noms voulus par l'utilisateur le sont | moyenne |
| BUG-EDGE-3 | EDGE-MV-09 | déplacements croisés (A dans B ici, B dans A sur le serveur) : le déplacement local reçoit deux fois 412 et est **mis de côté comme conflit** ; la base locale garde un cycle, **A et B disparaissent du montage**, et l'état dit « à jour ». Les fichiers sont sur le serveur | haute |
| BUG-EDGE-4 | EDGE-DL-01 | `rm -r` d'un dossier dont un fichier a été modifié sur le serveur entre-temps : l'unique opération « corbeille » du dossier part quand même, la version plus récente du serveur finit **dans la corbeille** (récupérable 30 jours) ; la règle « supprimé vs modifié → retélécharger » n'est pas appliquée sous un dossier supprimé | moyenne |
| BUG-EDGE-5 | EDGE-ER-01 | une erreur qui n'est ni réseau ni 4xx connue (ici HTTP 500) met l'opération en **« failed » pour toujours** : aucune nouvelle tentative, aucune entrée d'activité, état « à jour » avec `pending_ops` 0 ; et le fichier devient **illisible dans le montage** (EIO : la lecture tente un téléchargement d'un élément jamais envoyé), son contenu reste dans le dossier « en attente d'envoi ». L'utilisateur croit son fichier en sécurité | **haute** |
| BUG-EDGE-6 | EDGE-DL-02 | fichier modifié dans un dossier mis à la corbeille sur le serveur : le planificateur restaure le fichier **et** le dossier, en parallèle ; si le fichier passe d'abord, cozy-stack recrée son dossier, et le dossier d'origine revient sous le nom « F (n) » : **dossier en double** et base locale différente du serveur (rien de perdu). Piste : ne restaurer que l'ancêtre le plus haut mis à la corbeille | moyenne |

| BUG-EDGE-8 (**corrigé** 2026-12-23) | EDGE-TR-02 | 1 000 fichiers écrits dans un dossier neuf : **un fichier perdu de vue** (suite complète `ONLY=edge` : échecs répétés sur main le 2026-12-23, vert relancé seul). Le fichier `f0917.txt`, créé 0,7 ms après que la création du dossier sur le serveur a abouti, n'apparaît ni dans le montage, ni sur le serveur ; son envoi reste « en attente » pour toujours (`pending_ops` = 1 : attente de 300 s puis du `rm -r` dépassées) ; le `rm -r` ne le voit pas. Ce n'était pas un réveil manquant du service : le montage lit l'identifiant du dossier parent (temporaire, `tmp-…`), puis écrit le fichier avec ; entre les deux, le moteur (autre connexion SQLite) a remplacé cet identifiant par celui du serveur et rattaché les enfants déjà là. Le fichier gardait comme parent un identifiant qui n'existe plus : ligne orpheline, invisible, envoi différé (« dossier pas encore créé ») à chaque cycle. Même course pour `mkdir`, `rename` vers ce dossier et sous Windows (`twake-vfs`). Corrigé : les anciens identifiants de dossiers sont gardés une heure (table `id_aliases`, schéma v9, écrite par `adopt_remote` et `recreate_as_new`) ; création de fichier (désormais une seule transaction), de dossier, déplacement, recherche d'un enfant et listage d'un identifiant temporaire suivent l'identifiant actuel dans leur transaction. Tests : `store.rs::creation_with_the_former_id_of_its_folder_lands_in_the_folder`, `ops.rs::file_created_while_its_folder_is_being_created_is_uploaded` (échouent sans la correction : ligne orpheline, envoi différé) ; EDGE-TR-02 compte aussi les fichiers listés dans le montage (la comparaison local == serveur ne voyait pas l'orphelin : 999 fichiers + le dossier des deux côtés) | **haute** (fichier de l'utilisateur absent du serveur, sans signal autre que « synchronisation en cours ») |
| BUG-EDGE-7 (**corrigé**) | EDGE-OF-02 | `rm` dans le montage juste après un envoi : **EIO** (« database is locked ») ; une transaction SQLite différée lisait puis écrivait après un commit du moteur, `SQLITE_BUSY` immédiat (le délai d'attente ne s'applique pas). Corrigé : transactions `IMMEDIATE` (`store.rs`, `Store::init`) ; test de non-régression `store.rs::concurrent_write_transactions_wait_instead_of_busy` (échoue sans la correction) | haute (intermittent) |
| BUG-FUZZ-1 (**corrigé** 2026-12-24) | tests aléatoires (`tests/core/fuzz.py`), puis EDGE-MV-10 | fichier déplacé sur un poste pendant que le serveur le met à la corbeille : le moteur le restaure puis envoie le déplacement, qui reçoit **412 trois fois** et est **mis de côté comme conflit** ; le poste garde le fichier à sa nouvelle place, le serveur (et l'autre poste) à l'ancienne, et l'état dit « à jour » (arbres différents pour de bon). Cause : la file est lue une fois au début du cycle ; la restauration (exécutée d'abord) donne en base la révision restaurée aux opérations de l'élément, mais le déplacement part de la copie lue avant. Corrigé : chaque opération est relue juste avant d'être préparée, et une restauration remet à zéro les essais des opérations qu'elle rebase. Tests : `ops.rs::move_after_a_restore_in_the_same_cycle_uses_the_restored_revision` (échoue sans la correction : 412), EDGE-MV-10 (vérifie qu'aucun 412 n'est reçu) | moyenne (rien de perdu, mais arbres différents sans alerte) |
| BUG-FUZZ-2 (**corrigé** 2026-12-24) | tests aléatoires (`tests/core/fuzz.py`), puis EDGE-DL-06 | ouvrir un fichier jamais téléchargé que l'autre poste (ou Drive web) vient de modifier : **EIO** (« integrity error » : le md5 du contenu téléchargé n'est pas celui que le poste connaît), jusqu'à la relève suivante (30 s par défaut sans temps réel) ; un `rm -r` qui lit d'abord ses fichiers échoue de même. Corrigé : le montage réveille le moteur (relève), attend au plus 10 s la nouvelle version (taille, md5), télécharge à nouveau, puis invalide les seuls attributs du fichier dans le noyau (pas ses pages : sans blocage pendant la lecture) ; sans cela, une lecture pouvait s'arrêter à l'ancienne taille (course avec l'invalidation faite par le moteur en fin de cycle, vue une fois dans la suite complète : 9 octets lus sur 2000). Test : EDGE-DL-06, quatre fois de suite (échoue sans la correction : EIO ; la course de la taille ne se reproduit pas à coup sûr) | moyenne (lecture refusée, rien de perdu) |
| BUG-FUZZ-3 (**corrigé** 2026-12-24) | tests aléatoires (`tests/core/fuzz.py`), puis EDGE-DL-07 | fichier renommé puis supprimé sur un poste pendant que l'autre poste le modifie : la règle « modifié vs supprimé → retélécharger » le fait revenir, mais **sous le nom local** du renommage, sans opération pour l'envoyer ; la base du poste dit « b.txt », le serveur « a.txt », pour de bon, et l'état dit « à jour ». Corrigé : la version du serveur revient avec le nom et la place du serveur (le renommage ou le déplacement local est parti avec la suppression : ses opérations et ses valeurs locales sont retirées). Tests : `planner.rs::renamed_then_deleted_locally_vs_remote_modify_comes_back_under_the_server_name`, EDGE-DL-07 (échouent sans la correction) | moyenne (rien de perdu, arbres différents sans alerte) |
| BUG-FUZZ-4 (**corrigé** 2026-12-24) | tests aléatoires (`tests/core/fuzz.py`, graine 31), puis EDGE-ER-05 | chaque essai d'envoi qui échouait faute de réseau comptait comme un essai : hors ligne, le moteur réessaie à chaque cycle, le compteur montait vite, et la première erreur serveur après une coupure faisait attendre l'envoi **plus de dix minutes** (attente doublée à chaque essai, plafonnée à 600 s) ; un premier 412 après une coupure mettait aussi l'opération **de côté comme conflit** au lieu de la replanifier (seuil de 3 essais déjà atteint). Corrigé : une erreur réseau marque l'opération comme essayée (la vérification d'un déplacement dont la réponse s'est perdue en a besoin, H5) sans augmenter le compteur. Tests : `ops.rs::network_failures_do_not_pile_up_attempts` (échoue sans la correction : 8 essais comptés), EDGE-ER-05 (échoue sans la correction : rien d'envoyé en 30 s) | moyenne (changements retenus dix minutes après une coupure, ou mis de côté en conflit) |
| BUG-FUZZ-5 (**corrigé en partie** 2026-12-24) | tests aléatoires (`tests/core/fuzz.py`, graine 31, campagne longue) | un fichier s'est retrouvé avec un contenu local enregistré mais plus aucun envoi en attente ni fichier dans le dossier d'attente (cause pas encore trouvée : enregistrements successifs et déplacements pendant un envoi, sous pannes ; non reproduit à la demande, EDGE-DL-08 passe) ; quand le serveur a modifié ce fichier, le planificateur échouait (« content conflict … without local content ») et **tout le cycle de synchro échouait, pour toujours**, relancé 4 fois par seconde : plus rien ne se synchronisait sur ce poste. Corrigé : un élément que le planificateur ne peut pas réconcilier est laissé tel quel et journalisé, les autres continuent (une erreur de base ou de disque arrête toujours le cycle). Test : `planner.rs::an_item_that_cannot_be_reconciled_does_not_block_the_others` (échoue sans la correction). Reste ouvert : la cause de l'état incohérent (le cas 31-0 reste dans l'exécution de nuit) | **haute** (synchro arrêtée sans alerte ; le contenu de ce fichier est perdu) |
| BUG-FUZZ-6 (**corrigé** 2026-12-24) | tests aléatoires (`tests/core/fuzz.py`, graine 23899, exécution courte), puis EDGE-MV-11 | un fichier déplacé puis aussitôt renommé par-dessus un autre (enregistrement d'éditeur) pendant que la requête du déplacement est en route : le renommage donne à la ligne du fichier l'identité de sa cible, puis la réponse du déplacement lui rendait l'identité du fichier déplacé ; le contenu destiné à la cible partait alors **par-dessus le fichier déplacé**, effaçant la version qu'un autre poste venait d'y envoyer (aucune copie de conflit). Corrigé : la réponse d'un déplacement, d'une méta ou d'un nouvel envoi n'est appliquée à la ligne que si celle-ci porte toujours l'identité visée par la requête ; sinon le flux des changements apporte l'état du serveur. Tests : `ops.rs::answer_for_an_item_replaced_meanwhile_is_not_applied_to_its_row` (échoue sans la correction : la ligne reprend l'identité du fichier déplacé), EDGE-MV-11 (échoue sans la correction) | **haute** (version d'un autre poste écrasée sans trace) |
| BUG-FUZZ-7 (**corrigé** 2026-12-26) | tests aléatoires (`tests/core/fuzz.py`, graine 96199, exécution courte), puis EDGE-DL-09 | un fichier mis à la corbeille depuis Drive web juste avant qu'un éditeur du poste l'enregistre : l'ouverture met d'abord à jour depuis le serveur, ce qui apporte la corbeille, puis l'écriture prenait la corbeille comme dernier emplacement connu. Le planificateur ne voyait aucun changement du serveur (aucune restauration), l'envoi échouait (404), le fichier était recréé… dans la corbeille, refusé, et le moteur recommençait sans fin (plus de 1 300 essais en une minute, synchro du poste jamais à jour) ; le fichier avait **disparu du poste** et sa nouvelle version n'atteignait jamais le serveur. Corrigé : un fichier à la corbeille du serveur avec une modification locale est restauré comme les autres (il revient à sa place, avec la version locale) ; un élément à recréer dont le seul emplacement connu est la corbeille va dans « Récupérés ». Tests : `planner.rs::local_edit_of_a_file_trashed_just_before_restores_it` (échoue sans la correction : aucune restauration), EDGE-DL-09 (échoue sans la correction : fichier invisible, envoi bloqué) | **haute** (version perdue de vue, synchro bloquée) |
| BUG-FUZZ-8 (**corrigé** 2026-12-26) | tests aléatoires (`tests/core/fuzz.py`, graine 99476, exécution courte, réduit à 56 actions), puis EDGE-DL-10 | un dossier renommé puis supprimé avec son contenu (`rm -r`) sur un poste, pendant qu'un fichier dedans est modifié sur le serveur : le moteur garde le dossier pour le fichier (suppression annulée), mais **gardait aussi le nouveau nom local**, alors que l'opération qui devait l'envoyer avait été remplacée par la suppression. Le poste montrait un nom que le serveur n'a jamais reçu, sous lequel il ne voyait plus le contenu arrivé du serveur, et se disait à jour. Corrigé : quand une suppression locale est annulée (dossier gardé pour un changement du serveur, ou son contenu), un renommage ou un déplacement local resté sans son opération est abandonné, l'élément reprend le nom et la place du serveur (même règle que BUG-FUZZ-3 pour un fichier). Tests : `planner.rs::renamed_then_deleted_folder_kept_for_a_server_change_takes_the_server_name` (échoue sans la correction : nom local sans opération), EDGE-DL-10 (échoue sans la correction : le poste garde « Renommé ») | **haute** (poste et serveur divergent sans alerte) |
| BUG-FUZZ-9 (**corrigé** 2026-12-26) | tests aléatoires (`tests/core/fuzz.py`, graine 31, cas complet rejoué ; caché jusque-là par l'oracle, qui tolère les copies de conflit), puis EDGE-ER-06 | une création que le serveur a faite mais dont la réponse n'est jamais revenue (réponse perdue, coupure, service tué) était renvoyée telle quelle. Le flux des changements apportait souvent d'abord le fichier créé : le moteur le prenait pour le fichier de quelqu'un d'autre et renommait le sien « (conflit …) », d'où **deux copies du même contenu** sur le serveur ; renommé localement entre-temps, il laissait un **doublon** sous l'ancien nom. Corrigé : une création est notée « envoyée » avant de partir (colonne `ops.sent_at`, schéma 10) ; au renvoi, un fichier du dossier au contenu et à la taille identiques, inconnu du poste ou seulement arrivé par le flux, est repris comme réponse (puis renommé si besoin), et le planificateur ne renomme plus en conflit une création envoyée dont le jumeau arrivé par le flux a le même contenu. Tests : `ops.rs::creation_whose_answer_was_lost_is_adopted_not_sent_twice`, `lost_creation_brought_by_the_feed_is_adopted_not_renamed`, EDGE-ER-06 (échouent sans la correction : deux POST ; copie de conflit et doublon) | moyenne (doublons sur le serveur, rien de perdu) |
| BUG-FUZZ-10 (**corrigé** 2026-12-26) | tests aléatoires (`tests/core/fuzz.py`, graine 31, cas complet rejoué, tour 3 : fichier créé par Drive web retrouvé dans la corbeille), puis EDGE-DL-11 | un dossier supprimé localement avec son contenu (`rm -r`, une seule opération « corbeille » pour le dossier) pendant que le serveur y ajoutait un fichier (Drive web, autre poste, ou déplacé là) : le planificateur ne regardait que les enfants déjà connus et modifiés (BUG-EDGE-4), pas les nouveaux ; le nouveau fichier, jamais vu par le poste, **partait dans la corbeille avec le dossier**. Corrigé : les deux chemins de suppression (`rmdir` sous Linux, `trash_local_tree` sous Windows) marquent supprimé chaque enfant visible avant le dossier ; un enfant encore vivant sous un dossier supprimé localement est donc arrivé après : les dossiers au-dessus reviennent (leur opération retirée), ses frères supprimés gardent leur suppression. Tests : `planner.rs::rm_r_of_a_folder_keeps_a_file_the_server_added_meanwhile`, EDGE-DL-11 (échouent sans la correction : le nouveau fichier finit dans la corbeille). **macOS** : le système ne supprime que le dossier, en un geste, ses enfants ne sont pas marqués ; avec cette règle, tout dossier plein jeté revenait aussitôt. Ce que Twake ajoute, déplace ou modifie y est donc noté à son arrivée (`replica_news`), et seul cela ramène le dossier. Tests : `fs/tests.rs::a_folder_deleted_here_goes_with_what_it_held`, scénarios `delete`, `trash` et `unseen` de `macos-finder`. Reste une fenêtre étroite : un fichier ajouté entre la lecture du flux et l'envoi de la suppression (quelques dixièmes de seconde) | **haute** (fichier d'un autre utilisateur ou poste mis à la corbeille sans qu'on l'ait vu, récupérable 30 jours) |
| BUG-FUZZ-11 (**corrigé** 2026-12-27) | première exécution de nuit (`core-fuzz-long`, graine 36955, cas 1 réduit à 31 actions, reproduit 3 fois sur 3), puis EDGE-DL-12 | un fichier renommé sur le serveur puis mis à la corbeille pendant qu'il était modifié sur le poste : le moteur le restaure (modifié localement contre supprimé sur le serveur) et, en attendant, l'affiche à son dernier nom synchronisé (un nom local provisoire). Ce nom provisoire **restait après la restauration**, sans opération pour l'envoyer : le poste montrait l'ancien nom, le serveur le nouveau, et le poste se disait à jour. Corrigé : à la réponse de la restauration, le nom et le dossier locaux sont abandonnés sauf si un renommage ou un déplacement local reste à envoyer (son opération), comme pour BUG-FUZZ-3 et 8. Tests : `ops.rs::restore_takes_the_name_the_server_gave_before_trashing`, EDGE-DL-12 (échouent sans la correction : le poste garde « a.txt ») | **haute** (poste et serveur divergent sans alerte) |
| BUG-FUZZ-12 (**corrigé** 2026-12-27) | première exécution de nuit (`core-fuzz-long`, graine 36955, cas 0 réduit à 100 actions, 3 fois sur 3 la nuit, pas en journée : question de timing), puis EDGE-DL-13 | un dossier créé sur le poste dans un dossier mis à la corbeille sur le serveur depuis la dernière lecture du flux : le serveur répond 404 (« le dossier parent est dans la corbeille ») et la création **échouait définitivement**, alors qu'une création de fichier dans le même cas attend le planificateur. Le dossier et ce qui avait été écrit dedans n'arrivaient jamais sur le serveur, puis **disparaissaient du poste**, file vide. Corrigé : un 404 sur une création de dossier laisse l'opération en attente et relance un cycle ; la lecture du flux montre le parent à la corbeille et le planificateur le restaure. Tests : `ops.rs::folder_creation_in_a_folder_gone_on_the_server_waits_for_the_planner`, EDGE-DL-13 (échouent sans la correction : échec définitif ; dossier et fichier perdus) | **haute** (contenu de l'utilisateur perdu) |
| BUG-EDGE-9 (**corrigé** 2026-12-24) | EDGE-ER-04 | lecture d'un fichier jamais téléchargé quand le serveur répond 503 ou que la réponse est coupée en route : **EIO** immédiat ; après une réponse coupée, le montage se croyait de plus **« hors ligne »** (la coupure était lue comme une erreur réseau) et refusait toute lecture à la demande pendant une dizaine de secondes, alors que le serveur répondait. Corrigé : un téléchargement est réessayé deux fois (attente courte : `Retry-After` plafonné à 2 s, sinon 300 ms × essai) sur 5xx, 429 ou réponse coupée ; une réponse coupée est une erreur à part (`Error::Interrupted`), pas « hors ligne » ; un serveur injoignable n'est pas réessayé (le lecteur est fixé tout de suite). Tests : `cache.rs::transient_server_error_on_a_download_is_retried`, `cut_answer_is_retried_and_not_offline`, `unreachable_server_is_not_retried`, EDGE-ER-04 (échoue sans la correction : EIO puis « hors ligne ») | moyenne (lecture refusée, rien de perdu) |
| BUG-EDGE-10 (**corrigé** 2026-12-24) | EDGE-CR-04 | service tué au milieu d'un téléchargement à la demande : le fichier partiel reste pour toujours dans `cache/tmp` (jamais nettoyé, ni au redémarrage ni par l'éviction du cache, qui ne voit que les entrées enregistrées) ; un gros fichier interrompu plusieurs fois remplit le disque sans que l'utilisateur le voie. Corrigé : au démarrage, le cache supprime les téléchargements laissés par un processus mort (les fichiers temporaires portent le pid : `<id>.<pid>.<n>` ; ceux d'un processus vivant sont gardés ; hors Unix, ceux de plus d'un jour). Tests : `cache.rs::downloads_left_by_a_dead_process_are_removed`, EDGE-CR-04 (échoue sans la correction : un fichier laissé) | basse (place disque perdue, rien de perdu) |
| BUG-CONFLICTS-1 (**corrigé** 2026-12-26) | essai à la main, puis `conflicts-in-container.sh` | conflit résolu par « Garder ma version » alors qu'une version du même fichier avait été remplacée moins de 15 minutes avant : la version du serveur n'était plus **ni dans l'historique, ni à la corbeille**, alors que le dialogue la promettait dans l'historique (par défaut, cozy-stack ne garde pas une version remplacée moins de 15 minutes après la dernière gardée). Corrigé : avant l'envoi, la version remplacée est copiée sur le serveur et la copie mise à la corbeille, sous le nom « Nom (version écartée AAAA-MM-JJ).ext » ; l'envoi ne part pas tant que ce n'est pas fait. Tests : `ops.rs::replaced_version_is_set_aside_before_the_upload`, `upload_waits_for_the_replaced_version_to_be_set_aside`, `upload_stays_when_the_replaced_version_cannot_be_set_aside`, `upload_leaves_when_the_server_finds_nothing_to_copy`, `planner.rs::mine_marks_the_server_version_to_set_aside`, `store.rs::rename_over_keeps_the_version_to_set_aside`, `conflicts-in-container.sh` (échoue sans la correction : « replaced server version lost ») | **haute** (version d'un autre poste perdue sans trace) |
| BUG-RENAME-1 (**corrigé** 2026-12-27) | relecture du moteur pendant l'essai du vrai Finder (enregistrement d'éditeur), puis essais unitaires | un changement fait ici **pendant qu'une requête sur le même fichier est en route** (création surtout). (1) Fichier neuf renommé par-dessus un autre pendant sa création, soit un enregistrement d'éditeur ordinaire dès que l'envoi part vite : la réponse redonnait à la ligne l'identité du fichier temporaire, **la nouvelle version n'était jamais envoyée au document**, et le serveur gardait le fichier temporaire. (2) Enregistré une seconde fois ainsi pendant l'envoi de la première version : conflit entre deux versions du même utilisateur. (3) Enregistré de nouveau pendant sa création : l'ancien contenu était remontré jusqu'à l'envoi suivant. (4) Élément supprimé pendant sa création : erreur dans l'activité, et l'élément revenait. (5) Nom refusé (409) au renommage d'un fichier remplacé entre-temps : renommage abandonné en silence. Corrigé : la réponse va à la ligne qui porte maintenant l'élément visé (BUG-FUZZ-6 généralisé) ; ce que plus aucune ligne ne porte part à la corbeille Twake dans le même passage de la file. Tests, tous en échec sans la correction : `ops.rs::a_new_file_renamed_over_another_while_it_is_being_created`, `saved_again_by_a_rename_over_while_the_first_version_is_being_sent`, `a_new_file_saved_again_while_it_is_being_created`, `an_item_deleted_while_it_is_being_created_goes_to_the_trash`, `a_name_taken_on_the_server_after_a_rename_over_gets_a_suffix`. Reste : création dont la réponse s'est perdue, renommée par-dessus un autre avant d'être reprise : le fichier temporaire peut rester sur le serveur | **haute** (version de l'utilisateur jamais envoyée, sans alerte) |
| BUG-RENAME-2 (**corrigé** 2026-12-27) | même relecture | un fichier renommé par-dessus un autre **perdait ce qui était attaché à la cible** : « toujours disponible », favori (jusqu'au passage suivant du flux), conflit ouvert (resté sans fichier ; entre les deux versions du même conflit, il proposait de supprimer le seul fichier restant). Envoi de la cible mis de côté après une erreur : resté en erreur pour toujours ; envoi de la source mis de côté : renommage refusé (**EIO**). Dans un drive partagé d'un autre compte, le fichier laissé derrière n'allait pas à la corbeille (requête faite dans le Drive personnel, 404 pris pour « déjà fait ») et revenait. Corrigé dans `store.rs::replace_target` ; l'opération retient le drive (`ops.remote_drive`, schéma 11). Tests, tous en échec sans la correction : `store.rs::rename_over_keeps_the_pin_the_favourite_and_the_open_conflict`, `rename_over_the_other_version_settles_the_conflict`, `rename_over_settles_the_contents_parked_after_an_error`, `ops.rs::a_file_renamed_over_another_in_a_shared_drive_is_trashed_there` | moyenne |
| BUG-MAC-1 (**corrigé** 2026-12-27) | `macos-finder`, scénario `save` | macOS : un fichier écrit à côté puis **renommé par-dessus un autre** (enregistrement de beaucoup d'éditeurs) devenait **un nouveau document chez Twake**, l'ancien partait à la corbeille avec son historique et ses partages. Dès que le fichier neuf a une demi-seconde, macOS demande de supprimer l'ancien, puis de créer ou de renommer le neuf, sans dire que l'un remplace l'autre. Corrigé : un fichier qui prend le nom d'un autre supprimé directement il y a moins de 5 s en est une nouvelle version, comme sous Linux et Windows ; s'il était déjà chez Twake, son propre document part à la corbeille. **Aussi** : une suppression dit maintenant quelle version le Mac avait, et une version arrivée chez Twake entre-temps n'est plus supprimée sans avoir été vue. Tests, en échec sans la correction : `fs/tests.rs::a_file_renamed_over_another_one_is_a_new_version_of_it`, `a_file_of_twake_renamed_over_another_one`, `a_new_file_under_the_name_of_a_deleted_one`, `a_version_this_mac_never_had_stays`, scénarios `save` et `word`. Les éditeurs qui mettent d'abord l'original de côté (Word, vim) gardent aussi le document | **haute** (partages et historique détachés du document) |
| BUG-MAC-2 (**corrigé** 2026-12-27) | `macos-finder`, scénario `save` | macOS : un programme renomme un fichier puis en écrit un autre sous l'ancien nom, 0,3 s plus tard ou davantage : **le fichier renommé restait sur le Mac et n'arrivait jamais chez Twake**, sans erreur. Pour macOS, le document est le fichier qui porte le nom : le neuf en est la nouvelle version. L'original, dont macOS a déjà traité le nouveau nom, n'est plus jamais regardé. Corrigé : quand un document change de nom et de contenu, le service regarde le fichier resté sous le nom d'avant ; si macOS ne le suit plus, il repose sa date et macOS l'envoie (`contents.rs::notice`). Tests, en échec sans la correction : `fs/tests.rs::a_file_left_where_the_document_was_is_noticed`, scénario `save` | **haute** (fichier jamais envoyé, sans alerte) |
| BUG-MAC-3 (**corrigé** 2026-12-27) | essai à la main : application d'essai remplacée pendant que des fichiers arrivaient | macOS 27.3.1 : rechargé plusieurs fois en quelques secondes pendant que macOS travaille sur un dossier, comme peut le faire une mise à jour, l'extension revient mais **la base de ce dossier reste verrouillée : plus rien ne part vers Twake ni n'en arrive**, sans message (19 minutes, jusqu'à la réparation à la main). Un seul rechargement pendant une activité ordinaire n'a rien bloqué (3 essais sur 3). Corrigé : le superviseur, qui demande à macOS la liste des fichiers gardés une minute après son démarrage puis toutes les 10 minutes, fait recharger l'extension quand la base est encore verrouillée 20 secondes plus tard (`Supervisor/Known.swift`, `onceUnlocked`). Test : `SupervisorTests.aFolderThatMacOSKeepsLocked`. Le plus souvent, **macOS s'en remet seul** : sur six mises à jour faites pendant que des fichiers arrivaient (2026-12-28), la base s'est verrouillée six fois, macOS a redémarré son service Fichiers six fois, et le dossier remarchait après 16 à 48 s. Reste : ce rechargement, fait à la main, a débloqué le dossier deux fois sur deux, mais le superviseur n'a pas encore eu à le faire sur un vrai blocage | **haute** (synchro arrêtée sans alerte) |
| BUG-MAC-4 (**corrigé** 2026-12-28) | `macos-finder`, scénario `trash`, le Mac étant chargé | macOS : un élément jeté, effacé de la corbeille du Mac, puis **restauré depuis le web dans les secondes qui suivent repartait à la corbeille de Twake**. macOS demande la suppression après coup : le service, qui avait déjà reçu la restauration, la prenait pour une suppression directe. Corrigé : la version que macOS a de l'élément dit s'il était dans la corbeille ; s'il n'y est plus, la suppression est refusée et macOS le remet à sa place. Test, en échec sans la correction : `fs/tests.rs::an_item_restored_at_twake_while_the_trash_is_emptied_stays` | moyenne (restauration annulée, rien de perdu) |
| BUG-MAC-5 (**corrigé** 2026-12-28) | journal du superviseur, pendant des mises à jour répétées | macOS : **une connexion refusée était fermée deux fois** (superviseur et extension). Entre les deux, son numéro pouvait être donné à un autre fil, dont le fichier ou la connexion était coupé à tort. Vu trois fois au démarrage : un service non lancé (« NSPOSIXErrorDomain 9 ») ou arrêté aussitôt, relancé 2 s plus tard. Corrigé : `Connection` (`Shared/Service.swift`) ne ferme que dans `deinit`, que Swift appelle aussi quand `init` échoue. Test : `ServiceTests.aFailedConnectionClosesNothingOfTheOthers` (sans la correction, plus d'une fermeture sur trois touchait un autre fil) | moyenne (service relancé seul, retard de quelques secondes) |
| BUG-EDGE-11 (**corrigé** 2026-12-24) | EDGE-SE-01 | les dossiers de données et de cache suivaient l'umask de la session : avec l'umask courant (022), **dossiers en 755 et fichiers en 644**, donc la base (noms et arborescence de tous les fichiers), les contenus en attente d'envoi et le cache des fichiers lus étaient **lisibles par les autres comptes du poste**. Corrigé : le service fixe son umask à 077 au démarrage et ferme (700) les dossiers de données et de cache créés plus ouverts par une version antérieure. Test : EDGE-SE-01 (échoue sans la correction : 755 / 644) | **haute** (fuite de contenus sur un poste partagé) |

Autres constats, non marqués comme bogues :
- EDGE-DK-02 : disque des données plein → l'application recevait **EIO** et non **ENOSPC** : corrigé le 2026-12-16
  (ENOSPC, vérifié par le scénario).
- EDGE-NM-03 : la stack de test du 2026-12-16 (stockage sur disque, fichier temporaire « nom + nombre ») refusait
  les noms de plus de ~245 octets avec un HTTP 500 ; la stack reconstruite les accepte, la production (Swift) aussi.
  EDGE-ER-01 ne s'appuie plus sur cette limite (2026-12-22).
- Le seuil d'espace libre du cache (1 Go) éviction le cache en continu sur un petit disque (constaté avec un tmpfs de
  256 Mo) : à rendre proportionnel ou à documenter.

## 4 ter. Bogues du service Windows trouvés par `edge_win.py` (2026-12-24, tous corrigés)

Premier passage : 21 réussis, 26 échecs. Les échecs venaient pour moitié du banc (chemins longs, encodage, `rm -r`, attente d'un balayage) et pour moitié du service ; corrections dans la PR du chantier « windows », chaque scénario devenu test de non-régression :

- **EDGE-MV-05/06** (perte côté serveur) : fichier renommé puis nouveau fichier créé sous l'ancien nom (ce que font les éditeurs) : le nouveau était pris pour une nouvelle version de l'original, le fichier renommé devenait un nouvel élément, et le cycle suivant mettait le nouveau à la corbeille sur le serveur. Le fichier fantôme retrouvé ailleurs garde l'élément ; celui de l'ancien chemin est nouveau.
- **EDGE-MV-03** : fichier en cours d'écriture dans un dossier déplacé par le serveur : perdu de vue jusqu'au balayage complet suivant. Les chemins en attente suivent les déplacements (`Dirty::move_prefix`, test `dirty_paths_follow_a_move`).
- **EDGE-DL-01/02** : écritures de moins d'une seconde et suppressions tout juste signalées appliquées après les changements du serveur ; dossier supprimé envoyé élément par élément. Désormais enregistrées avant (cycle distant reporté de 5 s au plus) ; dossier supprimé mis à la corbeille du plus profond au plus haut, le planificateur ramène le fichier modifié sur le serveur.
- **EDGE-ER-01/02/03** : erreurs 5xx / 429 sans état « erreur » ni délai croissant ; maintenant comme `twake-sync` (`server_unavailable`, `retry_at`, `Retry-After`).
- **EDGE-TY-02** : éléments à réappliquer (nom pas encore libre) laissés jusqu'au réveil suivant, état « à jour » : réessayés quelques fois tout de suite, état « en attente ».
- **EDGE-MT-01** : fichier daté dans le futur considéré « en cours d'écriture » pour toujours (jamais envoyé).
- **EDGE-CR-01** : état « synchronisation » absent pendant un long cycle (gros envoi).
- **EDGE-SD-04** (H3) : fichier téléchargé déplacé hors d'un drive hors ligne, puis drive retiré : contenu introuvable pour `twake-core`. Copié là où il le cherche.
- **EDGE-SD-06** (H5) : élément retiré du disque alors que son déplacement vers un drive d'une autre instance attendait encore d'être repris.
- **EDGE-SD-08** (P35) : modifications en attente dans un drive passé en lecture seule rangées tout de suite dans « Récupérés » au lieu d'être gardées (envoyer / annuler) ; droits oubliés au redémarrage (attribut lecture seule jamais retiré si le drive repassait en écriture service arrêté).
- **EDGE-DL-06** : fichier lu à la demande après un changement sur le serveur pas encore tiré : « L'opération de cloud a échoué » (taille et md5 du fichier fantôme périmés). L'hydratation repart avec la taille actuelle (`CF_OPERATION_TYPE_RESTART_HYDRATION`) et le nouveau contenu.
- **EDGE-DL-07** (perte côté serveur) : fichier supprimé localement pendant que sa nouvelle version était tirée (délai de grâce des suppressions) : la suppression partait avec la révision du serveur et mettait la nouvelle version à la corbeille. La version du serveur revient désormais (supprimé contre modifié).
- **EDGE-SD-11** : dossier d'un drive retiré gardé pour toujours car il contenait des changements locaux, déjà rangés dans « Récupérés » par `twake-core` ; ce que le service n'avait pas encore vu y va aussi, puis le dossier part.
- Copies des contenus envoyés (`work\`) jamais effacées (disque qui grossit) : effacées quelques minutes après l'envoi confirmé.
- `status.json` sans les champs de `twake-sync` (`failed_ops`, `refused_ops`, `drives_refused`, `conflicts`, chiffres du cache, `paused`).

## 4 bis. Tests instables à fiabiliser

Aucun test instable connu (2026-12-28). Les sept relevés sont fiabilisés (les quatre premiers : P27) :

| Date | Suite / vérification | Symptôme | Cause | Correction (2026-12-22, sauf mention) | Preuve |
|---|---|---|---|---|---|
| 2026-12-17 | `bin/e2e office`, `[switch]` réouverture en collaboratif, nouvelle clé de session | clés « k0 → k1 → k1 » : vérification en échec | **le test** comparait les deux dernières clés ; or quand l'éditeur ne s'ouvre pas à temps juste après l'envoi (attente de 25 s dépassée, cas prévu), l'application refait `GET /office/:id/open`, qui rend la **même** nouvelle clé (journal du passage en échec : tentative 1 expirée, tentative 2 avec la même clé) | la clé de la session finale est comparée à celle de la session coupée par le réseau ; le détail liste les clés et les nouvelles tentatives d'ouverture | 6 passages `ONLY=switch,div` verts |
| 2026-12-17 | `bin/e2e apps`, `[views]` import hors ligne de 200 Mo écrit en flux | md5 `1B2M2Y8AsgTpgAmY7PhCfg==` (fichier **vide**) lu juste après l'écriture | **le produit** : `twake-sync` (FUSE) n'enregistrait un fichier écrit qu'à `release`, que le noyau envoie en arrière-plan **après** le retour de `close()` ; un autre processus qui ouvrait le fichier aussitôt voyait l'ancien contenu (vide pour un fichier neuf) | enregistrement au `flush` (synchrone avec `close()`), `release` ne reprend que ce qui a été écrit après ; nouvelle vérification dans `ONLY=write tests/core/run.sh` (5 × 64 Mo copiés puis relus aussitôt) ; diagnostic (taille lue, état du service) dans le test e2e | ancien binaire : **5/5 lus vides** ; nouveau : 5/5 identiques ; 5 passages `bin/e2e apps` complets verts |
| 2026-12-22 | `ONLY=edge tests/core/run.sh`, EDGE-ER-01 (serveur qui refuse un envoi) | échec sur main : aucun HTTP 500 | **le test** comptait sur la stack de test pour refuser un nom de 255 octets ; la stack reconstruite l'accepte | le refus est provoqué par le mandataire de pannes de `edge.py` (`FaultProxy`, comme ER-02/03 : tout envoi reçoit 500 jusqu'à la levée), mêmes vérifications (envoi en attente et réessayé, état « erreur », activité `sync_retry`, contenu lisible, contenu gardé dans « en attente ») ; puis envoi unique une fois le refus levé (rien ne reste bloqué pour la suite) | 3 passages `EDGE_ONLY=EDGE-ER` verts |
| 2026-12-24 | `ONLY=edge EDGE_ONLY=EDGE-MV`, EDGE-MV-11 (renommé par-dessus pendant un déplacement en route) | avec la correction de BUG-FUZZ-6 : 1 échec sur 7 passages (`x.txt` resté « X » sur le serveur, arbres différents), 6 réussites, dont 4 de suite seul | sans doute **le produit** : BUG-RENAME-1 (§ 4) laissait une nouvelle version ne jamais partir ; l'échec lui-même n'a pas été reproduit. **Le test**, ensuite : son attente fixe de 4 s laissait partir la suppression du fichier laissé derrière avant la modification du serveur | BUG-RENAME-1 corrigé (2026-12-27) ; le mandataire retient aussi la suppression, et la modification du serveur se fait pendant ce temps (2026-12-28) | 12 passages verts, le poste étant très chargé |
| 2026-12-28 | `ONLY=edge`, EDGE-SD-01 (dossier rangé dans un drive par son propriétaire) | 1 échec, sur un poste très chargé : aucun des fichiers attendus | **le test** : après `kick`, `settle` acceptait la fin d'un cycle commencé avant, qui avait déjà lu le serveur ; le journal du service montre les fichiers arrivés 1,3 s après la vérification | `settle` attend un cycle commencé après le dernier `kick` (toute la suite) | EDGE-SD-01 vert, et toute la suite `edge` avec cette attente, sauf EDGE-CR-01 (ligne suivante) |
| 2026-12-28 | `ONLY=edge`, EDGE-CR-01 (service tué au milieu d'un envoi) | 1 échec sur 6 passages : « upload under way when killed », alors que l'envoi était en route | **le test** lisait le nombre d'envois en attente dans `status.json`, écrit au début du cycle : un fichier arrivé juste après est envoyé par ce cycle sans y être compté (reproduit en réveillant le moteur 0,48 s avant l'écriture). L'application n'est pas touchée : le service recompte à chaque demande | attente de l'état du fichier (`user.twake.state` = `syncing`), lu en direct | 6 passages verts |
| 2026-12-16 | `app/tests/unit/oauth.test.ts`, cycle de vie du service (A.2) | troisième faux service jamais lancé, sur GitHub seulement | **le test** : le faux service note ses arguments à sa première ligne de shell ; le troisième était arrêté par `uninstall()` aussitôt lancé, avant que `/bin/sh` ait exécuté cette ligne (machines lentes). Ni ETXTBSY ni fourche de vitest : reproduit à coup sûr en retardant le démarrage du faux service | chaque étape attend que le service lancé se soit signalé (état, pas durée ; diagnostic en cas d'échec) ; `retry: 2` et pauses retirés ; même course corrigée dans le test « spawn mode » | 10 passages du fichier + 5 de toute la suite sous charge CPU (16 boucles) verts ; démarrage retardé de 0,7 s : vert |

Règle : un test instable n'est pas ignoré ; il est listé ici avec son symptôme, puis fiabilisé (attente d'un état plutôt
que d'une durée, journal de diagnostic en cas d'échec).

## 5. Cas particuliers recensés (cozy-desktop et ADR) : couverts ou non

Sources : `~/dev/cozy-desktop/test/scenarios` (65 scénarios), `test/integration` (19 fichiers), ADR 016, 019-022.
« Couvert » = un test du dépôt le vérifie (id ou fichier) ; « n/a » = sans objet avec un VFS (pas de surveillance
du disque côté Linux) ou notre modèle (identité = identifiant serveur).

| Cas | Source | État |
|---|---|---|
| ajout puis suppression d'un dossier et d'un fichier avant synchro | `add_delete_dir_and_file` | couvert EDGE-DL-04 |
| ajout de fichier, de dossiers, accents dans un dossier accentué | `add_file`, `create_dirs`, `create_accentuated_file_in_accentued_dir` | couvert `write`, `tree` |
| corbeille d'un fichier, d'un dossier avec contenu | `add_trash_*`, `trash_dir_with_content` | couvert `tree`, `conflicts` (`rm -r`) |
| suppression définitive sur le serveur | `delete_*_permanently`, `permanent_deletion` | partiel : EDGE-DL-03 (avec modification locale) ; sans modification locale non |
| changement de casse, d'encodage | `case_and_encoding`, `case_or_encoding_change` | couvert Linux (`core-names`, EDGE-NM-01/02) et macOS (`macos-rust`) ; Windows non |
| changement de casse non synchronisé puis suppression | `change_unmerged_doc_case_then_delete` | non couvert |
| dossier créé dans un dossier déplacé | `create_dir_into_moved_one` | non couvert |
| a → b puis nouveau a (fichier) | `move_a_to_b_and_create_a` | couvert EDGE-MV-05 |
| a → b puis nouveau a (dossier) | `move_dir_a_to_b_and_create_a` | non couvert |
| a → c et b → a (échanges) | `move_files_a_to_c_and_b_to_a`, `move_a_to_c_and_b_to_a_dir_dir_delay` | couvert EDGE-MV-06 (BUG-EDGE-2 corrigé) |
| déplacé puis remplacé, remplacé puis édité | `move_then_replace_file`, `move_replace_then_edit_moved_file`, `move_and_replace_file_with_update` | non couvert |
| déplacé puis mis à la corbeille (fichier, dossier, depuis un déplacement) | `move_and_trash_*`, `move_and_trash_file_from_inside_move` | non couvert |
| déplacé et modifié | `move_and_update_file` | couvert EDGE-MV-04 (renommage serveur + modification locale), `planner.rs::local_rename_and_remote_content_change_merge` |
| dossier a → b → c → b, déplacements successifs | `move_dir_a_to_b_to_c_to_b`, `move_*_successive*` | couvert EDGE-MV-07 (dossier) ; fichier partiel |
| dossier déplacé et sous-fichier modifié / remplacé | `move_dir_and_update_subfile`, `move_dir_and_replace_subfile` | partiel : EDGE-MV-03 (déplacement serveur) |
| contenu d'un dossier déplacé puis dossier mis à la corbeille | `move_dir_content_and_trash_dir` | non couvert |
| dossier déplacé depuis l'extérieur | `move_dir_from_the_outside` | n/a Linux (`mv` vers FUSE = copie, couvert par les créations) |
| dossier déplacé dans un dossier nouvellement créé | `move_dir_into_created_one` | couvert `tree` (hors ligne) |
| parent et enfant déplacés, sous-dossier renommé après le parent | `move_dir_parent_and_child`, `rename_subdir_after_parent` | couvert EDGE-MV-08 |
| événements dans le désordre | `move_*_reversed_events` | n/a Linux (FUSE ordonné) ; **à couvrir sous Windows** |
| déplacement depuis un déplacement | `move_from_inside_move`, `move_file_inside_move` | non couvert |
| écraser un dossier / deux fois | `move_overwriting_dir`, `move_overwriting_twice` | non couvert |
| écraser un fichier (enregistrement atomique) | `move_overwriting_file`, `replace_file_with_file`, `ods_update_through_osl_tmp_file`, `update_through_unignored_tmp_file` | couvert `tree` (rename-over) ; LibreOffice réel non |
| deux dossiers de même préfixe déplacés | `move_two_dirs_same_prefix` | non couvert (risque faible : identité par id) |
| fichier remplacé par un dossier, dossier par un fichier | `replace_file_with_dir`, `replace_dir_with_file` | couvert EDGE-TY-01/02/04 |
| renommage identique (casse), boucle locale | `rename_identical*` | couvert `core-names` ; boucle n/a |
| restauration depuis la corbeille | `restore` | couvert `conflicts` (`rm -r` puis restauration) |
| fichier mis à la corbeille et parent déplacé | `trash_file_and_move_parent` | non couvert |
| modifié, supprimé, remplacé | `update_delete_then_replace_file` | partiel EDGE-DL-05 |
| synchro interrompue puis reprise | `interrupted_sync` | partiel EDGE-CR-01/02 ; synchro initiale interrompue non |
| bit exécutable | `executable` | couvert EDGE-MT-02 (BUG-EDGE-1 corrigé) |
| date seule modifiée, dates anciennes (422) | `mtime-update`, `update` (older timestamp) | couvert EDGE-MT-01 (dates non synchronisées par choix) |
| fichier local vs dossier distant du même nom | `conflict_resolution` | couvert EDGE-TY-03 ; l'inverse non |
| conflit d'identité (deux noms égaux pour un système insensible à la casse) | `id_conflict` | couvert macOS (`macos-rust`) ; Windows non |
| noms incompatibles avec la plateforme, renommages compatible ↔ incompatible | `platform_incompatibilities`, `user_alert_rename` | partiel `core-names` (Linux) ; Windows non |
| synchro sélective (dossier exclu) | `differential_sync` | n/a (fichiers à la demande) ; épinglage couvert `cache` |
| notes Twake (`.cozy-note`) modifiées, déplacées | `notes` | **non couvert** |
| plusieurs erreurs de synchro, états d'erreur | `multiple_sync_problems`, `sync_state` | couvert EDGE-ER-01/02/03 (BUG-EDGE-5 corrigé : `sync_retry`, `sync_error`, `failed_ops`) ; plusieurs erreurs à la fois non |
| ADR 016 : un seul envoyeur, verrou, bascules | ADR 016 | couvert `e2e-office`, `core-editlock`, `vm-windows.mjs` ; macOS non |
| ADR 019 : déplacement entre drives, même / autre instance, dossier, hors ligne, rename-over → EXDEV | ADR 019 | couvert `core-drives`, `drives.rs` |
| ADR 019 : déplacement vers un drive retiré entre-temps | ADR 019 | couvert EDGE-SD-04 (hors du drive et vers le drive) |
| ADR cozy-desktop « Shared drives » : risques H1-H5, M1, M2 (`analyses/adr-cozy-desktop-drives-partages.md`) | analyse 2026-12-17 | couverts EDGE-SD-01…08 (2026-12-22) ; M3-M6, B1-B7 non |
| ADR 020 : NFC/NFD, casse, noms Windows, noms impossibles sous Linux | ADR 020 | couvert `core-names`, `names.rs`, EDGE-NM-* ; suffixe couvert macOS (`macos-rust`), Windows non (pas fait) |
| ADR 021 : arrêt brutal, « Récupérés », drive retiré | ADR 021 | couvert `core-recovery`, `core-revoke` ; dossier partagé retiré non |
| ADR 022 : invalidation du cache du noyau | ADR 022 | couvert `core-inval` |
| architecture § 4.6 : 409 → suffixe, 412 → replanifier, 413 quota, 403 lecture seule | architecture | 409 couvert (EDGE-TY-03, MV-06), 412 couvert (`write`, EDGE-MV-09), 403 couvert (`sharing`), **413 non**, 5xx / 429 couverts (EDGE-ER-01/02/03) |
| architecture § 4.7 : liens symboliques ignorés | architecture | couvert EDGE-MT-03 (refusés) |
| architecture § 4.7 : reprise d'un gros envoi interrompu | architecture | partiel EDGE-CR-01 (repart de zéro, fichier complet, pas de doublon) |

## 6. Prochaines étapes proposées

1. ~~Trier les bogues de la § 4~~ (fait le 2026-12-16 : tous corrigés).
2. Banc d'injection de pannes HTTP : fait pour les envois et le flux (mandataire Python, EDGE-ER-02/03) ; reste :
   téléchargements à la demande, réponse coupée, latence.
3. ~~Rejouer les scénarios `EDGE-*` contre le VFS Windows~~ (fait le 2026-12-24 : `tests/windows/edge_win.py`, § 2 bis, 15 bogues corrigés § 4 ter).
   latence (réponses coupées et téléchargements à la demande : faits le 2026-12-24, EDGE-ER-04).
3. Rejouer les scénarios `EDGE-*` contre le VFS Windows (même aide `Api`, pilotage par SSH dans la VM).
4. Combler les « non couvert » de la § 5 par lots de 5-10 scénarios.
5. Exécution de nuit en place depuis le 2026-12-26 (`bin/nightly`, `core-fuzz-long` et `core-soak`, rapport sur
   https://tests.tdesk.dev.sonadresse.com) ; reste à y ajouter `bin/test core-edge` si la nuit le permet.
6. Tests aléatoires (§ 2 bis) : les rejouer contre le VFS Windows (chantier « windows ») ; ajouter les drives
   partagés, les éditions Office et les dossiers épinglés aux actions du générateur.
