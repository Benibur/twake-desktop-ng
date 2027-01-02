# Journal du projet Twake Desktop

## 2026-12-11 — Étape 1 : maquette graphique

- Projet démarré : cahier des charges en 4 livrables, chacun validé par Ben avant le suivant.
- Maquette HTML statique dans `maquette/`, sans dépendance ni build, servie sur `127.0.0.1:8210`.
  8 pages : sommaire, connexion (assistant en 5 étapes), explorateur, barre système, préférences,
  conflit, OnlyOffice, applications/PWA. Un sélecteur Windows / macOS / Linux change le décor de
  chaque écran ; des boutons simulent les états (réseau coupé, conflit, etc.).
- Choix de conception reflétés dans la maquette (à confirmer au dossier d'architecture) :
  - États de fichier : en ligne seulement, en cache (coche vide), toujours disponible (coche
    pleine, convention OneDrive), en attente d'envoi, synchro en cours, en conflit.
  - Deux mécanismes hors ligne : cache automatique (LRU, plafonné) et préchargement (épinglé).
  - Conflit : la copie « (conflit Ben date) » est créée tout de suite, sans attendre de décision ;
    le dialogue sert à ranger, et les versions écartées restent dans l'historique du Cozy.
  - OnlyOffice : coupure brève gérée par la reconnexion native ; coupure longue = bascule vers
    un moteur local sans fermer la fenêtre ; au retour, divergence traitée comme un conflit.
  - Linux / GNOME : AppIndicator n'affiche qu'un menu natif, donc menu simple et fenêtre
    « Activité » à part.
- Vérifié : captures headless (Chromium) des 8 pages sur les 3 OS et les principaux états,
  aucune erreur JS. Pas vérifié : rendu sur un écran réel de petite taille (< 1280 px).
- Questions ouvertes notées dans les panneaux de la maquette : multi-comptes, seuil de taille
  pour le cache, fusion assistée par OnlyOffice, apps Twake (Mail, Chat) dans le lanceur, moteur
  OnlyOffice local (point le plus risqué).

## 2026-12-13 — Retour de Ben sur la maquette : branding Twake
- Tout ce que voit l'utilisateur est au nom de la plateforme **Twake** : « compte / espace Twake »,
  « applications Twake », Twake Drive (historique, corbeille), instances en `ben.twake.app`. « Cozy »
  ne reste que dans les notes techniques, comme nom de technologie (cozy-stack, cozy-drive, stack Cozy).
  Règle ajoutée au `CLAUDE.md` du projet, pour les livrables suivants aussi.
- Maquette publiée sur `https://maquette.tdesk.dev.sonadresse.com` (dev-hub, Authelia).

## 2026-12-13 — Étape 2 commencée (partielle) : dossier d'architecture v0.1
- Ben a demandé de démarrer l'architecture pendant sa relecture de la maquette, sur un périmètre
  réduit : VFS, synchronisation, hors ligne, base locale, panneau de la barre système.
- Dossier : `docs/architecture/architecture.md` ; ADR 001 à 004 au statut « proposé ».
  Publié sur `https://docs.tdesk.dev.sonadresse.com` (lecteur Markdown + Mermaid, `docs/index.html`).
- Choix proposés : service de synchro séparé de l'interface, cœur Rust partagé (embarqué dans
  l'extension macOS), Cloud Files (Windows), File Provider (macOS), FUSE 3 (Linux), SQLite, identité
  par identifiant serveur, modèle à trois états et journal d'opérations, Tray Electron avec menu natif
  sous Linux.
- Vérifié dans la documentation : API `_changes` / `realtime` / versions / `If-Match` de cozy-stack ;
  la crate `cloud-filter` se dit expérimentale ; Electron documente un clic non fiable sous Linux
  (StatusNotifierItem) ; cozy-desktop est toujours maintenu mais indexe par chemin (PouchDB).
- Non vérifié, signalé « à vérifier » dans le dossier : version de macOS de `contentPolicy`, rendu des
  emblèmes dans Nautilus 45 et suivantes, reprise d'envoi dans l'API, identité de paquet nécessaire
  pour les propriétés personnalisées Windows.
- Piège : diagramme Mermaid, ne pas relier une flèche à un `subgraph` (chemins NaN) ; utiliser
  la syntaxe `A <-->|libellé| B`.

## 2026-12-13 — Base locale : SQLite ou PouchDB ? (question de Ben)
- Clonés dans `~/dev` : `cozy-desktop` (cozy-labs) et `cozy-stack` (linagora). cozy-stack n'était
  pas encore cloné, contrairement à ce que pensait Ben.
- Constaté dans cozy-desktop : PouchDB (LevelDB) **sans réplication CouchDB** avec le serveur.
  L'observateur distant lit `/files/_changes` (position `remoteSeq`), `Merge` réécrit dans PouchDB,
  `Sync` consomme le flux de changements local (`localSeq`). Les `_id` sont dérivés du chemin, avec
  des compteurs `sides {target, local, remote}`.
- Constaté dans cozy-stack : réplication en lecture de `io.cozy.files` possible (`/data/io.cozy.files/
  _changes`, `_bulk_get`, `_revs_diff`, `_local`), utilisée par les applications mobiles ; écriture par
  `/data` interdite (403 « reserved »). Des comportements sont réservés aux clients `desktop`
  (antivirus, décisions des 2026-12-01 et 02). Drives partagés : un flux `_changes` par drive.
- Dossier v0.2 : § 3.5 réécrit (comparaison A SQLite / B PouchDB, la sémantique CouchDB conservée,
  piste d'une API locale compatible CouchDB pour la PWA) ; § 3.6 complété (`client_kind` desktop,
  flux des drives partagés) ; ADR 003 mise à jour. Proposition maintenue : A, décision à Ben.

## 2026-12-13 — Décision : SQLite + cœur Rust
- Ben valide l'option A (SQLite avec la sémantique de révisions de CouchDB, cœur en Rust). ADR 001
  et 003 passent à « accepté ». ADR 002 et 004 restent « proposé ».

## 2026-12-13 — Piste mise de côté : base locale servie aux applications web
- Ben trouve l'idée intéressante, mais pour plus tard : tous les doctypes en local, servis aux
  applications web Twake depuis la base locale plutôt que par le CouchDB du serveur. Consignée au § 9.1
  du dossier, à reprendre avec la partie « applications en local ».

## 2026-12-13 — cozy-desktop est déjà « Twake Desktop »
- Dans le dépôt cozy-desktop : `productName: "Twake Desktop"`, `appId: io.cozy.desktop`, refonte de
  l'accueil au design Twake (2026-10-05, `@linagora/twake-css`), environnement de recette Twake
  (2026-12-10). Question posée à Ben : successeur, produit à part ou prototype ? § 7.3 mis à jour.

## 2026-12-13 — Décisions de Ben sur les questions ouvertes
- Nom : **Twake Desktop NG**, nouvelle version entièrement différente du Twake Desktop actuel
  (cozy-desktop). Interface en React avec cozy-ui et `@linagora/twake-css` (ADR 005). Maquette
  renommée (32 occurrences).
- OS : Windows 11 ; macOS 13 et suivants ; Ubuntu 22.04, 24.04 et 26.04, Debian 12 et 13, Fedora
  (ADR 006). Ben a demandé de remonter à la LTS précédente : 22.04 ajoutée, elle servira de base de
  construction (glibc 2.35) ; fin du support standard en avril 2027.
- Linux : FUSE obligatoire, sans mode de repli. Drives partagés dès la v1.
- Dossier v0.3. Prochaine étape proposée : compléter l'architecture (OnlyOffice, PWA), puis
  l'étape 3, sans coder avant la validation du plan (étape 4).

## 2026-12-13 — Étude OnlyOffice et étape 3, menées en parallèle
- Deux agents en parallèle, à la demande de Ben. Fichiers produits : `docs/architecture/onlyoffice.md`
  et ADR 007 ; `docs/environnement/environnement-de-test.md` et ADR 008 à 012 (statut « proposé »).
  Publiés sur `docs.tdesk`.
- OnlyOffice : en ligne, éditeur du serveur de la plateforme (`/office/:id/open`) ; hors ligne,
  éditeurs web d'OnlyOffice (web-apps, sdkjs) embarqués avec un serveur local imité et x2t en
  WebAssembly (version de CryptPad). **Vérifié dans le code** : à la coupure, l'éditeur en ligne
  suspend l'édition (`disableEditing(true, 'reconnect')`), avec 50 tentatives × 2 s par défaut, puis
  passe en lecture seule. La maquette (état ②) promettait « continuez à écrire » : corrigée (édition
  suspendue, bascule locale après ~10 s).
- Références clonées en lecture seule : `~/dev/ref-onlyoffice/{sdkjs,server,web-apps}` (1,1 Go).
- Étape 3 : vérifié sur le serveur KVM depuis un conteneur rootless (crun, keep_original_groups),
  FUSE en conteneur, `tc netem` en conteneur, accès IPv4 aux noms publics, `cp --reflink`. GTK 3 absent
  de l'hôte, donc Electron testé dans un conteneur. Aucune commande sudo nécessaire ; environ 150 Go
  de disque à accorder.
- En attente de Ben : licence (AGPL ?), position sur Euro-Office, retour automatique en collaboratif,
  perte maximale acceptable, réglages de reconnexion OnlyOffice en production ; disque, licence
  Windows, forge et CI, Apple Developer, signature Windows, Mac (location ou achat).

## 2026-12-13 — Réponses de Ben (OnlyOffice, environnement)
- Licence **AGPLv3** (ADR 013). Moteur Office au choix plus tard (OnlyOffice, Euro-Office,
  ElixirOffice) : interface « moteur Office » dès le premier code, inscrite dans `docs/todo.md`.
  Retour automatique en collaboratif sans divergence. Questions 4 et 5 expliquées, en attente.
- Disque accordé : 295 Go libres sur `/` (btrfs, minimum estimé 235 Go) pour environ 150 Go prévus,
  plus 490 Go non alloués dans le VG (extension = décision humaine). Windows 11 en version
  d'évaluation. GitHub sur le compte `Benibur`, dépôt public. Signature et Mac : plus tard.
- Contrôle avant publication : pas de secret, ni d'adresse e-mail, ni d'information sur le serveur
  ou l'autre utilisateur dans le dépôt (le domaine `dev.sonadresse.com` y figure, il est public).

## 2026-12-13 — OnlyOffice : Q4 et Q5
- Q4 : Ben pense que la récupération dans le client est faisable ; noté, sans contournement
  (pas d'enregistrement forcé périodique). Q5 : rien pour l'instant.

## 2026-12-13 — VM réduites, nom du dépôt
- VM du serveur : Windows 11, Ubuntu 24.04 et Fedora (60 à 70 Go) ; autres distributions en
  conteneur ; PC de Ben sur le canal de mise à jour automatique (ses VM locales éventuelles aussi).
- Dépôt GitHub : `Benibur/twake-desktop-ng` (public, AGPLv3).

## 2026-12-13 — Dépôt public créé
- `https://github.com/Benibur/twake-desktop-ng` (public), avec README et LICENSE AGPLv3. État
  actuel poussé (conception). Ensuite : un envoi par étape validée.

## 2026-12-13 — Lot 1 démarré : stack Twake de test en place
- Plan de réalisation (étape 4) rédigé par un agent en parallèle : `docs/plan/plan-de-realisation.md`
  (lots 1 à 9, lots reportés, point de décision après les prototypes 2 et 3).
- `infra/stack/` : cozy-stack (image du 2026-12-02), CouchDB 3.4, OnlyOffice Document Server **10.0.0**,
  Mailpit ; réseau `dev-hub_default` ; routes dev-hub `*.cozy.tdesk` et `onlyoffice.cozy.tdesk` hors
  SSO, `mail.tdesk` derrière Authelia. Secrets dans `~/.config/tdesk/stack.env`.
- `bin/stack` (init, up, reset, passwords, token, cli) ; jeu `small` (21 fichiers générés par
  python-docx, openpyxl et python-pptx dans un conteneur jetable).
- Pièges : l'image cozy-stack n'a pas `wget` (utiliser `curl`) ; Twake Drive n'ouvre OnlyOffice
  qu'avec le drapeau `drive.office.enabled` (posé par `bin/stack reset`) ; la route est
  `#/onlyoffice/<file-id>`.
- Vérifié : accès public (303 vers la connexion, `/version`, contrôle de santé d'OnlyOffice), jeton
  OAuth et flux `/files/_changes`, test navigateur (connexion d'alice, Drive, docx ouvert dans
  OnlyOffice en édition). Pas encore vérifié : l'enregistrement après édition (rappel d'OnlyOffice vers
  la stack).

## 2026-12-14 — Création de documents Office : drapeau `drive.office.write`
- Ben a vu la fenêtre « Votre offre actuelle ne vous permet pas… » en créant un document. Twake Drive
  exige `drive.office.write` (en plus de `drive.office.enabled`) pour créer ; sinon il affiche le
  paywall. Drapeau posé sur les trois comptes et ajouté à `bin/stack reset`. Vérifié : la création
  ouvre l'éditeur, sans paywall.

## 2026-12-14 — Validation OnlyOffice et décisions sur le plan
- Ben a vérifié sur la stack : ouvrir un fichier dans OnlyOffice, l'éditer, le fermer, le rouvrir avec
  son contenu (l'enregistrement par rappel fonctionne).
- Plan : lots 2 et 3 en parallèle ; seuils du lot 2 (100 000 éléments en moins de 5 min ; « à jour »
  en moins d'1 min sans changement ; 1 000 changements en moins de 2 min, scénario à confirmer) ;
  prototypes en VM RDP jusqu'au lot 9 ; Mac à la fin.

## 2026-12-14 — Lot 1 : conteneur de test graphique Linux
- Image `tdesk-e2e:22.04` (`infra/e2e/`, 1 Go) et application Electron « témoin » (`tests/e2e/`,
  Electron 45.7.0, playwright-core 1.66.0). `bin/e2e temoin` vérifie, sans sudo : montage FUSE,
  fenêtre et captures, accès à la stack de test, icône de barre système enregistrée (observateur SNI
  maison sur D-Bus), coupure réseau (`ip link down`) puis retour, journaux JSON, rapport Markdown.
  Tout est vert.
- Pièges : pnpm 12 ne lit plus le champ `pnpm` de package.json (`allowBuilds` dans
  pnpm-workspace.yaml) ; Electron 45 n'a de toute façon plus de script d'installation (lancer
  `install.js`) ; `ip link set eth0 down` efface la route par défaut (la mémoriser, puis la restaurer
  avec `ip route replace`).
- Reste du lot 1 : VM (Ubuntu 24.04, Fedora, Windows 11 en évaluation), RDP, squelette de CI.

## 2026-12-14 — Seuils précisés ; travail autonome de nuit
- Les 1 000 changements = métadonnées seulement ; mesure complémentaire « en ligne » (quelques
  secondes). Ben autorise à avancer seul la nuit et à prendre des décisions sûres, validées après coup :
  elles sont regroupées dans `docs/arbitrages.md`.

## 2026-12-14 (nuit) — Lot 1 : VM de test
- VM Linux construites depuis les images cloud officielles + cloud-init (décision A1 de
  `docs/arbitrages.md`) : Ubuntu 24.04.5 en quelques minutes, Fedora 45 (Workstation) en environ
  5 minutes. Bureau en français, session automatique, SSH par clé, GNOME Remote Desktop (mode système),
  agent invité QEMU. Écrans de bienvenue, invitation à changer de version et verrouillage désactivés.
- Windows 11 Entreprise **évaluation** en français par `dockur/windows` (VERSION=11e), en Docker rootless
  avec KVM : installation sans intervention en environ 7 min, OpenSSH par le script OEM (clé, PowerShell).
- Vérifié : RDP des trois VM avec FreeRDP (le bon mot de passe passe, un mauvais est refusé),
  captures QMP, coupure réseau QMP (`set_link`) puis reconnexion automatique de NetworkManager.
- Pièges : un disque différentiel créé sur l'hôte avec un chemin de base absolu est introuvable dans le
  conteneur (chemin relatif) ; `dockur` signale btrfs, d'où `chattr +C` sur les dossiers de disques ;
  `dockur` redirige les ports par l'adresse du conteneur, pas par 127.0.0.1 ; FreeRDP `/auth-only`
  renvoie « exit status 1 » en cas de **succès** (0 = échec, avec `LOGON_FAILURE`).
- CI GitHub Actions écrite (shellcheck, JSON/YAML, e2e témoin), non poussée.
- Lancés en parallèle cette nuit : prototypes des lots 2 (Rust, FUSE) et 3 (OnlyOffice local).

## 2026-12-14 (nuit) — Lot 2, première tranche
- Agent en arrière-plan : `core/` (workspace Rust : twake-core, twake-sync), `infra/rust/` (image de
  construction Ubuntu 22.04), `tests/core/`. Synchro `_changes` → SQLite, FUSE en lecture, écriture
  simple, file hors ligne, détection de conflit. Détails et questions : `docs/arbitrages.md` § D1.
- Mes tests de lecture relancés : tout passe. Jetons de test exposés dans /tmp environ 25 min :
  révoqués par `bin/stack reset`.
- Leçon : pas de `git add -A` tant qu'un agent écrit dans le dépôt (mes commits du lot 1 ont embarqué
  des fichiers intermédiaires des agents ; sans conséquence, rien n'est poussé).

## 2026-12-14 (nuit) — Lot 3 : prototype OnlyOffice hors ligne
- Agent en arrière-plan : `prototypes/onlyoffice-local/`. Édition hors ligne de docx, xlsx et pptx
  dans Electron, sans Document Server : éditeurs 10.0.0 non modifiés, faux client socket.io injecté
  (`window.io`, que sdkjs utilise s'il existe), protocole `oo://`, x2t en WebAssembly (CryptPad).
  37/37 vérifications dans un conteneur sans réseau ; scénario docx relancé par moi : vert.
- `asc_nativeGetFile` fonctionne pour texte, tableur et présentation, y compris depuis le processus
  principal : le point le plus risqué de la bascule est levé (à confirmer contre le serveur en ligne).
- À régler avant toute diffusion : polices Microsoft du Document Server, x2t WebAssembly à recompiler
  depuis ONLYOFFICE/core, avis juridique sur le logo. Ajouté à `docs/todo.md`.

## 2026-12-14 (nuit) — Lot 3 : bascule réelle
- Agent : bascule en ligne → local → en ligne contre le vrai Document Server de la stack (claire,
  dossier `/OTL-bascule`), docx/xlsx/pptx, 83/83 ; scénario sans divergence relancé par moi : vert.
- Découverte : la sauvegarde finale de la session par le DS arrive 20 à 45 s après la coupure (ping
  socket.io + `savetimeoutdelay`) ; le prototype l'attend (heuristique). Il faudra une information de la
  plateforme sur l'état des sessions OnlyOffice : question à Ben.

## 2026-12-14 (nuit) — Lot 2 : 100 000 éléments et mesures
- Agent : jeu `large` (générateur déterministe, import en 22 min sur l'instance dédiée `large`),
  mesures du scénario de Ben : 8,4 s / 0,1 s / 8,5 s / 0,15 s pour des seuils de 5 min / 1 min /
  2 min / quelques s. Opérations d'arborescence FUSE et WebSocket temps réel. 70/70 tests ; les 32
  tests d'arborescence relancés par moi : verts.
- `include_file_path` retiré des requêtes `_changes` (+60 % de coût côté serveur, inutile au client).
- Bug corrigé : `open(O_TRUNC)` hors ligne d'un fichier jamais téléchargé (FUSE_ATOMIC_O_TRUNC).

## 2026-12-14 — Retours de Ben sur les arbitrages
- Lot 1 validé → premier envoi de tout le travail sur GitHub. La CI échouait : gabarit Go non
  entre guillemets dans `infra/stack/cozy.yml` (YAML invalide) et fichier de verrouillage pnpm périmé.
  Corrigés.
- Visionneuses web des trois VM derrière Authelia, sans port publié : les conteneurs des VM rejoignent
  `dev-hub_default` ; QEMU sert son VNC en WebSocket (5700), noVNC 1.7.0 est servi par le Caddy de
  dev-hub (copie dans `~/vm/novnc`, hors dépôt).
- Spécification des attentes envers cozy-stack (sessions OnlyOffice) : `docs/specs/`. Délai de grâce de
  la bascule ramené à 3 s. Seuils du lot 2 resserrés. Piste : récupérer l'éditeur depuis la plateforme.

## 2026-12-14 (soir) — Décisions
- `EIO` hors ligne ; dossier séparé « en attente d'envoi » ; `rm -r` en une seule mise à la corbeille.

## 2026-12-14 (nuit) — Lot 5 : moteur de synchronisation complet (branche de travail, non fusionnée)
- Modèle à trois états en base (schéma v3, migration automatique) : colonnes *locales* et *base*
  **creuses** (NULL quand rien ne diverge), état visible = `coalesce(local, distant)`. Choix : un arbre
  propre de 100 000 éléments ne coûte rien de plus, et le planificateur ne parcourt que les éléments sales.
- Planificateur et conflits (§ 4.4, § 4.5) : copie « Nom (conflit <nom public> date).ext » envoyée tout de
  suite, restauration (`POST /files/trash/:id`, recréation si supprimé définitivement), suppression locale
  annulée si le serveur a modifié, le nom du serveur gagne, suffixe sur les noms en double. Résolution par
  l'API (garder les deux / ma version / celle du serveur), toujours par les versions ou la corbeille.
- Décisions de Ben appliquées : dossier « en attente d'envoi » jamais évincé (déplacé dans le cache après
  envoi) ; `rm -r` = une seule mise à la corbeille (suppressions retenues 1,5 s puis regroupées au `rmdir`
  du parent) ; `EIO` hors ligne + événement `offline_read` ; envois parallèles (4) ; WebSocket + 30 s.
- Détection du réseau : rtnetlink (toujours) et NetworkManager par `gdbus` (quand présent, sans
  bibliothèque D-Bus). Première lecture hors ligne : **3 ms au lieu de 8,2 s**.
- Cache LRU (10 Go par défaut), épinglage hérité avec téléchargement immédiat et rafraîchissement, états
  `online | cached | pinned | pending | syncing | conflict`. API locale JSON-RPC sur socket Unix (mode 600),
  documentée dans `core/README.md`.
- Jeu `sharing` (`bin/stack reset sharing`) : invitations acceptées sans navigateur (Mailpit → découverte →
  formulaire d'autorisation avec connexion par phrase de passe dérivée pour le dossier ; API `accept` pour le
  drive). Constat : le serveur **n'interdit pas** l'écriture dans un partage synchronisé en lecture seule (elle
  n'est juste jamais propagée) : le client refuse (`EACCES`). Drives partagés : un flux par drive, sous
  « Drives partagés » ; la racine du drive n'est pas dans son flux (créée localement).
- Mesures avec 50 ms de RTT (jeu `large`) : 9,8 s / 0,40 s / 21,3 s / 0,3 s pour 60 / 5 / 30 / 2 s.
  Impasses et leçons : (1) SQLite n'utilise pas un index d'expression dans une jointure → CTE récursives en
  36 s ; colonnes générées indexées → 0,11 s. (2) Par l'adresse publique, Docker rootless relaie le TCP en
  espace utilisateur avec une petite fenêtre : avec 50 ms, débit plafonné vers 1,2 Mo/s (artefact du banc) ;
  mesures faites par le réseau Docker interne (TCP du noyau), l'adresse publique donnant quand même 58,5 s
  pour (a) après passage à `fields` et à des pages de 5 000.
- Tests : 38 unitaires, 180 vérifications d'intégration (6 suites) + 11 pour NetworkManager simulé ; clippy
  sans avertissement.
- Reste : déplacement Drive personnel ↔ drive partagé (`/sharings/drives/move`), invalidation du cache noyau,
  noms incompatibles entre OS, OAuth `desktop`. ADR proposés (à rédiger après validation) : modèle à trois états
  creux, `rm -r` regroupé par suppressions retenues, refus local en lecture seule, API JSON-RPC sur socket Unix.

## 2026-12-14 (soir) — Point de décision franchi
- Ben : prototypes concluants ; nuit : lot 5 et lot 4 en parallèle, puis lot 6 ; Claude pousse le
  travail vérifié une fois la CI verte ; pas de limite de jetons. Agents dans des copies de travail
  git séparées (branches), fusion par Claude après vérification.

## 2026-12-14 (nuit) — Lot 4 : adaptateur Windows Cloud Files (agent, branche dédiée)
- Nouvelle crate `core/crates/twake-vfs-windows` (binaire `twake-vfs.exe`), `twake-core` réutilisé tel quel
  (seule retouche : `tcp_user_timeout`, propre à Linux dans reqwest). Compilation croisée depuis Linux,
  cible GNU (`infra/rust-windows`) : pas de licence MSVC à accepter. `windows-rs` directement, sans
  `cloud-filter` (ADR 014).
- VM Windows 11 (build 26300), instance dédiée `win` (`bin/stack reset win`) : racine « Twake Drive » dans le
  volet de navigation, colonne Statut, fichiers fantômes depuis SQLite, hydratation à l'ouverture,
  « Toujours conserver » / « Libérer de l'espace » (menu contextuel réel), modifications locales et
  distantes, enregistrements atomiques (deux motifs), hors ligne + rejeu, conflit (mis de côté), états
  personnalisés « En attente d'envoi » / « Conflit ». 9 scénarios automatiques verts
  (`tests/windows/run_tests.py`), vérifiés contre l'API du serveur ; 7 captures.
- Découvertes : l'enregistrement par `StorageProviderSyncRootManager` et les états personnalisés marchent
  **sans identité de paquet** ; l'Explorateur ne fait que poser l'attribut épinglé / non épinglé, c'est au
  service d'hydrater ou de libérer ; Windows ne garde pas de copie d'un fichier fantôme supprimé dans la
  Corbeille (d'où `RecycleBinUri` = corbeille Twake).
- Outils : `tests/windows/winps` (PowerShell par SSH), tâches planifiées dans la session interactive pour
  le service, les captures et les actions de l'Explorateur, coupure réseau par iptables dans le conteneur
  de la VM (`tests/windows/net.sh`, dockur n'a pas de QMP).
- Impasse : piloter le nouveau Bloc-notes au clavier simulé (restauration des onglets) : abandonné, motifs
  d'enregistrement reproduits par script.
- Ouvert : parcours local complet à chaque signal (à rendre incrémental pour 100 000 éléments), copies de
  conflit (lot 5), délai de connexion hors ligne de `twake-core` qui ralentit les cycles (8 s par adresse).

## 2026-12-15 (nuit) — Lot 6 : interface Electron (agent, branche dédiée)
- `app/` : Electron 45 + Vite 8 + React 18 + TypeScript, **cozy-ui 148** et `@linagora/twake-css` ; espace de
  travail pnpm à la racine (`app/`, `tests/e2e/` ; les prototypes gardent leur verrou : `--ignore-workspace`).
  cozy-ui marche avec Vite (code `transpiled/` en ESM) à condition d'importer `cozy-ui/dist/cozy-ui.min.css`
  (variables lues à l'exécution par son thème MUI), d'ajouter `BreakpointsProvider` et `I18n` (twake-i18n), et
  ses dépendances implicites (`prop-types`, `lodash`, `cozy-logger`). Sa dépendance git `mui-bottom-sheet` est
  refusée par pnpm 12 et sa version publiée tire react-spring, react-native et three.js : remplacée par un module
  vide (`app/stubs/`), jamais affiché.
- Contrat aligné sur l'API JSON-RPC de `twake-sync` (lot 5) ; service simulé parlant le même protocole, avec
  des ajouts **proposés** (arbre `tree.list`, progression, quota, détails de conflit…) dont l'absence est gérée
  (`-32601`). Détail : `app/README.md`.
- OAuth réel : enregistrement dynamique `client_kind: desktop`, PKCE, vue intégrée à l'assistant, rappel
  intercepté (pas de serveur local), secrets par `safeStorage` (gnome-keyring vérifié), révocation à la
  déconnexion. Nouvelle instance `ui` (`bin/stack reset ui`), additive.
- Tests : 25 unitaires ; `bin/e2e app` 54 vérifications vertes (menu natif lu et cliqué par D-Bus/dbusmenu,
  OAuth contre la stack, captures X11) ; `bin/e2e app-real` 21 vérifications vertes contre le vrai `twake-sync`.
- Ouvert : transmission des jetons de l'interface au service, lancement du service après l'assistant (lot 9).

## 2026-12-15 (nuit) — Lots 4, 5 et 6 fusionnés
- Lot 4 (Windows) puis lot 5 (moteur) fusionnés ; la compilation Windows cassait (écoute réseau
  netlink propre à Linux dans twake-core) : module réservé à Linux, signatures adaptées, suite Windows
  9/9 après correction. Lot 6 (interface) fusionné ; témoin vert. Détails : `docs/arbitrages.md` § E.
- Incident : `pnpm store prune` lancé par un agent sur le magasin partagé `/opt/pnpm-store`.

## 2026-12-15 — Intégration du lot 6 : jetons, service lancé par l'application, API, Nautilus (branche de travail)
- **Jetons (option A, ADR 015)** : un seul compte JSON dans le coffre du système (Secret Service sous Linux,
  Gestionnaire d'identifiants sous Windows), écrit par l'interface via `twake-sync account save` (une seule
  implémentation du schéma, en Rust) et lu par le service. Plus de blob `safeStorage`. Rafraîchissement dans
  `twake-core` : sur 401, et sur les 400 « Expired token » / « Invalid JWT token » de cozy-stack (découverte : un
  jeton expiré ne donne pas 401), relecture du coffre puis `refresh_token`, réécriture. Refus → `auth_expired`,
  bandeau « Reconnecter… ». `bin/stack account <instance>` fabrique un compte complet sans navigateur
  (`cozy-stack instances refresh-token-oauth`).
- **Service** : à l'étape 3 → 4 de l'assistant, l'interface installe l'unité `systemd --user` (ou, sans gestionnaire
  systemd comme dans le conteneur de test, lance `twake-sync` détaché) ; l'étape 4 montre l'arborescence réelle ;
  « Relancer le service » et la déconnexion pilotent le service. Si le paquet du lot 9 a installé
  `/usr/lib/systemd/user/twake-sync.service`, l'interface n'écrit que `~/.config/twake-desktop-ng/twake-sync.env`
  (constaté en croisant l'agent du lot 9 dans la VM : sans cela, notre unité masquait la sienne).
- **API** : `tree.list`, `cache.list`, `cache.evict` (« Libérer de l'espace »), `resync`, `pause {duration_s}`,
  `status.transfer/last_sync_at/offline_since/quota/items/pinned_bytes/db_bytes/error_kind`, détails des conflits,
  activité `uploaded/downloaded/created/renamed/trashed/evicted`. Repli `-32601` de l'arbre retiré de l'interface.
- **Nautilus** : extension `python3-nautilus` (emblèmes propres, colonne, menu). Vérifiée dans **Nautilus 46**
  (Ubuntu 24.04) en conteneur : les emblèmes s'affichent en grille et en liste, les deux actions marchent.
- **VM Ubuntu** : application et extension installées (`tests/demo/install-ubuntu-app.sh`), assistant piloté par
  DevTools jusqu'à l'OAuth réel ; **bloqué à l'enregistrement du compte** : la session de la VM s'ouvre sans
  trousseau « login » (pas de collection par défaut), et le trousseau que j'ai créé pour y remédier est verrouillé
  (mot de passe passé avec un saut de ligne). La suppression de ce fichier m'a été refusée : à faire par Ben. Un
  autre agent (paquets, lot 9) utilisait la VM en même temps : j'ai arrêté mes essais de service pour ne pas le gêner.
- Vérifié : cargo test (45) et clippy propres (Linux et cible Windows GNU), 30 tests unitaires de l'interface,
  `bin/e2e app` 75/75 (dont la suite `flow` : assistant → coffre → service → « à jour » → montage), `app-real` 31/31,
  `temoin` vert, `tests/core` keyring 15/15, conflits, cache et lecture (alice) sans échec, Nautilus 5/5.
- Ouvert : Windows (tâche planifiée, Gestionnaire d'identifiants non essayé dans la VM), progression d'un envoi,
  auteur des modifications distantes, un seul compte par session.
## 2026-12-15 — Lot 7 : OnlyOffice intégré dans l'application (agent, branche dédiée)
- `app/src/office/` : interface « moteur Office » + adaptateur OnlyOffice ; éditeurs **pris chez le serveur
  OnlyOffice de la plateforme** (build lu dans `api.js`, jeu élagué `manifest.json` + polices d'`AllFonts.js`,
  cache par version, « fetch-through ») ; x2t-wasm 9.3.2 seule ressource livrée (sha512), dans un `utilityProcess` ;
  fenêtre avec la barre de la maquette (pastille de mode, avatars, état d'enregistrement, bandeaux, mention
  ONLYOFFICE) ; bascule (3 s), retour automatique, divergence ; journal anti-plantage avec récupération.
- Décision proposée (ADR 016) : **un seul envoyeur par document**. Fichiers du montage édités en local : écrits dans
  le montage, envoyés par `twake-sync` ; après une bascule, rien dans le montage avant le retour (sinon course avec
  la sauvegarde finale de notre session OnlyOffice, D2 bis).
- Impasses et corrections en route : x2t.js chargé comme module ES (le `package.json` de l'app est `"type":
  "module"`) → `package.json` CommonJS posé à côté ; contrôle de format appliqué à tort à la sortie de x2t (`DOCY;v10`
  binaire) au lieu de l'extraction (`DOCY;v5`) ; fausse divergence quand le service envoyait notre propre Ctrl+S
  avant le retour (l'éditeur retient le md5 de ce qu'il a écrit) ; l'extraction n'est pas stable octet pour octet
  (5 envois successifs) → compteur de modifications du faux serveur ; réouverture en ligne qui ne finit pas juste
  après un envoi (DS qui ferme encore la session) → nouvelle configuration et nouvel essai ; fichiers d'éditeur
  refusés (403) par le DS → ignorés.
- Vérifié : `bin/e2e office` (vrai `twake-sync` sur claire, coupure réelle) ; 37 tests unitaires.
- Ouvert : heuristique D2 bis (API des sessions), curseur perdu à la bascule, `item.info` / verrou d'édition à
  ajouter au service, rafraîchissement du jeton, Windows/macOS.

## 2026-12-15 (nuit) — Lot 9, partie Linux : paquets, mise à jour automatique, versions de test (agent, branche dédiée)
- `bin/build linux` : conteneur `tdesk-build:22.04` (Ubuntu 22.04, Rust, Node 24, pnpm, rpm), build sur une copie de
  l'arbre de travail (rien de l'hôte n'est lu ni modifié), caches en volumes Docker. electron-builder 26 : deb, rpm,
  AppImage ; Electron déjà téléchargé réutilisé ; aucun `node_modules` dans le paquet (esbuild empaquette aussi
  electron-updater). `appId` `app.twake.desktop.ng` (ADR 017).
- Pièges : electron-builder exige `homepage` et `author` (ajoutés par `extraMetadata`, `package.json` intact) ;
  les options `fpm` doivent précéder les fichiers ; le script `%postun` par défaut retire les liens lors d'une
  mise à jour rpm (l'ancien `%postun` passe après le nouveau `%post`) : scripts propres qui ne nettoient que si
  l'application a disparu ; AppImage avec le runtime statique (`toolsets.appimage: 1.0.3`) : pas de `libfuse2`.
- Flux de mise à jour hors SSO, jeton porteur vérifié par un matcher `expression` de Caddy (jeton courant ou
  précédent, 32 caractères minimum, sinon rien ne correspond, même 404 que pour un nom inconnu) ; jetons dans
  `~/.config/dev-hub/tdesk-updates.env`, `bin/dh updates-token` (dev-hub, commit local). Vérifié par la chaîne
  publique : `tests/packaging/check-feed.sh` (8/8), `test/e2e.sh` de dev-hub vert.
- VM : `bin/deploy-vms` installe, lance l'unité empaquetée de `twake-sync` sous un autre nom
  (`tdesk-pkg-sync`, jamais `twake-sync.service` qui appartient à l'application ou à la démo), lance l'appli dans
  la session GNOME et vérifie processus, version, icône (StatusNotifierItem du bon processus), socket, flux ;
  test de mise à jour bout en bout. Pièges : `/proc/<pid>/environ` inutilisable (Chromium l'écrase) ; Chromium
  déplace son processus principal dans un *scope* systemd à lui, et l'AppImage mise à jour est relancée hors de
  l'unité : processus retrouvés par leur exécutable.
- Découvert : `twake-sync` ne se termine pas après le démontage sur SIGTERM (fil D-Bus) ; `TimeoutStopSec=10`
  dans l'unité, correction à faire dans `core/`. Pendant les essais, l'unité utilisateur `twake-sync.service` de la démo
  de la VM Ubuntu a disparu (vraisemblablement une autre session de travail : une autre appli Electron de
  développement tournait dans la VM ; mes scripts n'ont jamais supprimé de fichier d'unité). Comme l'unité
  empaquetée n'était plus masquée, mes deuxième et troisième essais l'ont démarrée puis arrêtée sous son vrai nom :
  corrigé, les scripts ne touchent plus du tout à `twake-sync.service`.
- Ouvert : dépôt apt/dnf signé, Windows et macOS (signature), icône de barre système sous Fedora (extension).

## 2026-12-15 — Retour de Ben
- ADR 015, 016 et 017 acceptés. Visionneuse Ubuntu : 404 du VNC de QEMU sur `/websockify` (il
  n'accepte que `/`) ; réécriture dans Caddy. Trousseau verrouillé de la VM mis de côté à la demande de Ben
  (refusé à l'agent par le contrôle de permissions) ; parcours complet dans la VM : 9/9.

## 2026-12-15 — Partie PWA du dossier d'architecture (agent, branche dédiée)

- Rédigé `docs/architecture/applications-pwa.md` et l'ADR 018 (proposé) : fenêtres d'applications dans une
  partition persistante commune, session web gardée par l'assistant (S1), Drive hors ligne par **interception
  de ses requêtes** (option C) servies par le service ; écritures hors ligne par le montage et la file.
- Constaté dans le code : Twake Drive web n'a ni PouchLink ni *service worker* ; son `StackLink` refuse tout
  quand `navigator.onLine` est faux. Le code de session (`/auth/session_code`) exige un jeton de portée
  maximale d'un client « flagship » certifié (401 pour le jeton de l'appareil). `io.cozy.files` n'est pas
  inscriptible par `/data` (403).
- Expériences jetables (`/tmp/tdesk-pwa-exp/`, hors dépôt) : relevé des requêtes de Drive 1.113.0 sur
  l'instance `ui` ; rejeu sans réseau depuis une table locale (Chromium, puis Electron 45 avec
  `protocol.handle('https')` dans un conteneur `--network none`) : Drive inchangé s'affiche, à condition de
  forcer `navigator.onLine` ; la WebSocket temps réel n'est pas interceptée.
- Impasses notées : option B (réplication locale) sans client dans Drive ; option A exige de modifier Drive.
- Questions ouvertes pour Ben : § 10 du document (session gardée, lanceur, colonne « Disponibilité »,
  rechargement au retour du réseau, écritures dès la v1, Sentry, Office depuis Drive).
## 2026-12-15 — Moteur de synchro : comblement des manques du lot 5 (agent, branche dédiée)
- **Déplacements entre drives** (ADR 019) : `POST /sharings/drives/move` choisi à l'envoi en comparant la zone du
  parent distant et du parent visible (un `rename(2)` reste local, même inode, hors ligne compris). Constaté sur la
  stack : même instance ⇒ même identifiant ; entre instances ⇒ le serveur copie puis **détruit** la source, nouvel
  identifiant, pas d'historique. Découvert au passage : côté propriétaire, un `PATCH` vers son propre drive reçoit
  422 (l'opération finissait en échec) ; les drives possédés sont maintenant enregistrés (`owned_drive`).
- **Cache du noyau** (ADR 022) : notifications FUSE après chaque cycle ; changement serveur visible à travers le
  cache en 0,14 s (5 s sans, 1 s avant) ; durée de validité portée à 5 s.
- **Noms** (ADR 020) : NFC à l'envoi, recherche par équivalence canonique, casse respectée avec avertissement,
  substituts pour les noms impossibles sous Linux. Impasse : la stack de test (stockage disque) refuse les noms de
  plus de 255 octets (500), donc tests unitaires seulement pour ce cas.
- **Rien n'est perdu** (ADR 021) : rapprochement du dossier « en attente d'envoi » au démarrage (nouveau fichier
  gardé en place, fichier existant modifié → « Récupérés », envoi sans contenu → `upload_lost`) ; drive retiré →
  modifications non envoyées dans « Récupérés/<drive> ». Premier essai du test de révocation avec le réseau coupé :
  impossible de révoquer depuis le conteneur, remplacé par une pause de la synchro.
- **Bogue trouvé par les tests** : une suppression retenue (regroupement du `rm -r`, 1,5 s) passait après la
  création d'un fichier du même nom (`mv -f` entre drives, `rm a; echo > a`) ⇒ 409 et suffixe de conflit ; la
  suppression est maintenant libérée dès qu'un nouvel élément prend le nom.
- **Connexion limitée** (NetworkManager `Metered`), **envois en flux** (2 Gio, RSS 18,6 Mo ; avant : fichier entier
  en mémoire, deux fois), progression en octets, limites de débit, réglages du service, `modified_by` (le serveur
  ne note pas la personne pour un envoi dans un drive : souvent `null`), conflits `deleted_remote`, événement
  `conflicts`, `error_kind: disk_full`.
- Jeu `sharing` : second drive « Drive Projets » (bob en écriture) pour les déplacements entre deux drives.
- Vérifié : 57 tests unitaires, clippy Linux et cible Windows propres, suites existantes 185/185 (lecture, écriture,
  arborescence, conflits, cache, partages), nouvelles suites `drives` 27, `inval` 4, `names` 16, `recovery` 14,
  `revoke` 9, `bigfile` 9, `nm` 16.
- Ouvert : suffixes locaux de casse sous Windows/macOS (VFS), « Récupérés » envoyé au serveur ou local seulement
  (question pour Ben), reprise d'envoi interrompu.

## 2026-12-15 — Retours de Ben sur l'application Linux (agent, branche `linux-ui-feedback`)

- **Image de marque** : l'icône (application, barre système, fenêtres, paquets) était un nuage blanc sur carré bleu,
  trop proche de Cozy Drive. Remplacée par le **logo officiel Twake** (tracés du logo Twake Workplace de
  `cozy-stack/assets/icons`, le même que l'assistant redessiné de cozy-desktop), dessiné par le code (petit
  rastériseur de chemins SVG dans `icons.ts`, toujours aucun binaire dans le dépôt), avec la pastille d'état.
  Thème : cozy-ui en thème Twake forcé en clair, fond « hero » de l'accueil Twake, logo + « Twake Desktop ».
  L'icône `app-icon.svg` de twake-drive est encore le nuage orange : écartée (c'est l'icône de l'app Drive).
- **Menu** : « Ouvrir Twake Desktop », « Préférences », « Répertoires synchronisés » en haut, « Ouvrir Twake web »
  en bas ; même ordre dans le panneau Windows/macOS. Nouvelle **fenêtre principale** (état, raccourcis,
  applications Twake de l'espace par `GET /apps/`, activité) : toujours rouvrable, ramenée par une seconde
  exécution (liste des applications) et ouverte quand l'application est lancée à la main.
- **« Afficher toute l'activité… » ne marchait pas** : la fenêtre était bien créée (vue par le protocole DevTools,
  `visibilityState: visible`) mais GNOME sous Wayland la plaçait **sous** la fenêtre active (pas de jeton
  d'activation pour un clic dans le menu de GNOME Shell). Même cause pour « Ouvrir Twake Drive » et « Applications
  Twake » (Fichiers et Firefox lancés par `xdg-open` : simple notification « … est prêt » ; Ben avait cliqué
  plusieurs fois, visible dans `app.jsonl`). Corrigé : XWayland + mise au premier plan, et `gtk-launch` sous X11
  pour Fichiers et le navigateur (ADR 023, proposé). Vérifié dans la VM, avant et après.
- **Fenêtre impossible à rouvrir** : c'était l'assistant (écran « Votre Drive est prêt ») au premier lancement ;
  une fois l'appareil connecté, le menu n'offrait plus de moyen de le rouvrir, et aucune fenêtre principale
  n'existait. L'écran final propose maintenant « Ouvrir Twake Desktop ».
- Trouvé en passant : l'entrée de démarrage de session avait un `Exec=` cassé (`…/electron --hidden` sans
  l'application en développement ; chemin `/opt/Twake Desktop NG/…` non protégé par des guillemets pour le
  paquet) : corrigée et réécrite à chaque démarrage. Les paquets livrent maintenant l'extension Nautilus et ses
  emblèmes, x2t (éditeur Office hors ligne) et l'association aux docx/xlsx/pptx. `bin/publish` n'efface plus les
  installateurs Windows du canal `test` (il ne gardait que les 2 dernières versions, toutes plateformes confondues).
- Le paquet construit d'abord avec `app.commandLine.appendSwitch('ozone-platform', 'x11')` **n'affichait plus
  aucune fenêtre** (processus principal en Wayland, GPU en X11 : « XGetWindowAttributes failed for window 1 ») ;
  le test de développement passait car le drapeau était donné sur la ligne de commande. Corrigé : l'application se
  relance avec le drapeau. Leçon : vérifier le paquet lui-même dans la VM, pas seulement l'application de
  développement. Un rapport de plantage d'Ubuntu (apport) est apparu en tuant cette version cassée ; supprimé.
- Limite connue : « Répertoires synchronisés » alors que Fichiers montre déjà `~/Twake Drive` → notification
  « « Twake Drive » est prêt » au lieu de la fenêtre (Fichiers ne réutilise pas le jeton pour une fenêtre existante).
- « Ouvrir Twake web » n'ouvrait rien avec le paquet : le Firefox de la VM (snap) lancé par `gtk-launch` héritait
  des tubes de sortie de l'application et mourait de SIGPIPE quand Node les fermait (délai de `execFile`).
  Corrigé : `gtk-launch` détaché, sorties ignorées ; chaque ouverture est notée dans `app.jsonl` (`open-folder`,
  `open-url`, moyen utilisé).
- Mise à jour de la VM par le chemin normal : l'application installée (0.1.2612150113, puis les versions
  suivantes) a trouvé et téléchargé la nouvelle version sur le canal `test` ; le paquet téléchargé a été installé
  par `apt` (le clic sur la notification passe par `pkexec`, qui demande le mot de passe administrateur).
  Scripts : `tests/demo/vm-install-package.sh <version> [--via-update]`, `tests/demo/vm-check-package.sh <version>`.
## 2026-12-15 — Lot 9, partie Windows : le produit dans la VM Windows 11 (branche `lot9-windows`)
- Service `twake-vfs.exe` : l'API JSON-RPC de `twake-sync` sur un **tube nommé** (DACL utilisateur + SYSTEM, clients
  distants refusés, `FILE_FLAG_FIRST_PIPE_INSTANCE`, nom publié dans `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe`
  que l'appli relit à chaque connexion) ; `item.info` pour l'éditeur (pas d'attributs étendus sous Windows) ;
  pause ; `account save|show|delete|refresh` (code déplacé dans `twake-core`, partagé avec `twake-sync`) ; mutex
  par session ; compte attendu 60 s ; base liée à une seule instance.
- Démarrage : **clé Run** de l'utilisateur plutôt que la tâche planifiée du lot 4 (aucun droit administrateur ;
  ADR 024). L'appli relance un service qu'elle n'a pas démarré grâce au `pid` de son `status`.
- Installateur NSIS par utilisateur, construit par la CI (exécuteur Windows). Pièges : git refuse tout l'arbre sur
  NTFS à cause du nom `a:b interdit sous Windows.txt` du jeu de test, même en extraction partielle par
  `actions/checkout` (extraction manuelle avec `core.protectNTFS=false`) ; NSIS sur Linux exige wine (le
  désinstallateur généré est exécuté) ; le dossier d'installation prend le nom du paquet (`twake-desktop-ng-app`,
  corrigé par `extraMetadata.name` pour Windows) ; la version de fichier d'un exe Windows a des champs de 16 bits
  (`0.1.2612150906` devient `0.1.65535.0`, la version de l'entrée de désinstallation reste juste) ; `sha256sum`
  de Git pour Windows écrit `*nom` ; PowerShell 5.1 abîme les guillemets des arguments de programmes natifs et
  ajoute un BOM UTF-8 dans les tubes (`twake-vfs rpc <méthode> -` lit les paramètres sur l'entrée standard).
- Trouvé : au premier démarrage sur un dossier non vide (restes de la racine du lot 4 que `Remove-Item` n'avait pas
  pu supprimer), le moteur envoyait tout comme de nouveaux fichiers (copies « (conflit local …) » sur `winui`) :
  le service met désormais le dossier de côté (« Twake Drive (ancien …) ») ; instance `winui` remise à zéro ;
  `bin/deploy-windows` renomme ce qui résiste à la suppression.
- Vérifié dans la VM (`bin/deploy-windows --version 0.1.2612150906 --update-to 0.1.2612150907`) : installation
  silencieuse (16 s), assistant OAuth réel, compte dans le Gestionnaire d'identifiants (lu dans la session : le coffre
  n'est pas lisible depuis SSH avec une clé), service dans la session 1, API « à jour », Explorateur, panneau ancré,
  docx ouvert dans l'éditeur (collaboratif), mise à jour N → N+1 en 20 à 32 s, 19/19 (installation silencieuse, appli et service
  relancés). CI : `windows-packages` vert.
- Ouvert : signature, jeton du flux pour les builds de la CI (fichier `update-token` pour l'instant), format de
  version, superviseur du service, conflits Windows (copie de conflit), x2t dans l'installateur.

## 2026-12-15 (après-midi) — Réponses de Ben sur la PWA ; liste des questions
- Décisions PWA consignées (§ 9 bis du document PWA, arbitrages § I) ; maquette Drive sans colonne
  « Disponibilité ». Nouvelle liste unique `docs/questions-en-attente.md` (31 points, recommandations).
  À faire : association des extensions Office dans l'installateur Windows.

## 2026-12-15 (soir) — Tous les points en suspens tranchés

Quatre passages de questions avec Ben (`questions-en-attente.md`) : PWA (cookie de session partagé, Drive en
lecture seule hors ligne d'abord), synchro (2.1-2.8, « Récupérés » envoyé, notification sur déplacement entre
instances), compte, Office (verrou d'édition, retéléchargement des documents en cache édités récemment, x2t
compilé par nous, fenêtre qui reste sur notre version en cas de conflit au retour, préférence collaborative
gardée), paquets Windows, docs (page « Accès et outils » sans mot de passe). API des sessions OnlyOffice et
historique lors d'un déplacement entre instances : contributions à préparer avec Ben, pas de signalement.
ADR 002, 004, 007-010, 012, 014, 018-024 acceptées, 011 reportée, décisions A1-A8 acceptées.
Anomalie notée : sans session systemd utilisateur, relancer l'application relance le service.

## 2026-12-15 (soir) — Éditeur Office et service : item.info, verrou d'édition, « garder à jour », F.1-F.3

Décisions B.3, B.4, F.1-F.3 réalisées (branche dédiée, agent). `twake-sync` : `item.info {local_path}` sous Linux
(l'éditeur n'a plus besoin de `getfattr`, gardé en repli) ; verrou d'édition `edit.begin/end` : un changement du serveur
sur un fichier ouvert dans l'éditeur local est **retenu** (table `held_changes`) au lieu de remplacer le fichier, appliqué à
la fin du verrou ; bail de 60 s renouvelé **et** lié à la connexion JSON-RPC (l'application meurt → verrou levé). Si
l'éditeur enregistre pendant ce temps, la version retenue est appliquée et le planificateur fait la copie de conflit de
notre version (rien d'écrasé). `cache.keep_fresh` : les versions du Document Server d'un document édité récemment et
en cache sont téléchargées aussitôt (7 jours). Côté éditeur : verrou pris avant de lire un fichier édité en local (pas
après une bascule : le service doit rapatrier la sauvegarde finale de notre session) ; retour avec vrai conflit → la
fenêtre reste sur notre copie, rouverte en collaboratif, bandeau « Modifié par … pendant votre absence : ouvrir sa
version » ; « toujours en local » → l'éditeur suit la copie de conflit faite par le service ; un document sans fichier
dans le dossier Twake Drive ne s'ouvre plus hors ligne (F.1). Dates des copies de l'éditeur en heure locale.
Vérifié : `ONLY=editlock tests/core/run.sh` (28/28), tests unitaires Rust et app, `bin/e2e office` (voir le rapport).
Ouvert : la date des copies faites par le service est encore UTC (`today_utc`, décision 2.2) ; pas de verrou sous Windows.

## 2026-12-15 (soir) — Points tranchés : petites réalisations (branche `worktree-agent-ae8130690b22c2e54`)
- **A.1** Menu de l'icône : « Quitter (la synchronisation continue) » (Linux, menu du panneau Windows/macOS) ;
  `tests/demo/vm-install-package.sh` connaît aussi l'ancien libellé des versions installées.
- **A.2** Sans session systemd utilisateur (mode `spawn`), relancer l'application **garde** le service s'il tourne avec
  le même exécutable (même fichier : une mise à jour le remplace), les mêmes arguments et le même dossier
  (`twake-sync.spawn.json`, vérifié contre `/proc/<pid>/cmdline` à cause de la réutilisation des pid). Trouvé en
  ajoutant l'étape « quitter, relancer » au test de bout en bout : le service héritait des descripteurs de Chromium
  (verrous LevelDB, caches, sockets de l'application), si bien que Playwright attendait sans fin la fermeture de
  l'application ; `twake-sync` ferme désormais au démarrage tout descripteur hérité au-delà de 0-2.
- **2.2** Copies de conflit, fichiers « récupérés » et dossier mis de côté datés en **heure locale**
  (`util::today_local` : `localtime_r` sous Unix, `GetLocalTime` sous Windows ; `conflictName` de l'éditeur aussi).
- **2.3 / 2.4** Le dossier technique « Partages reçus » (`io.cozy.files.shared-with-me-dir`) est masqué : son contenu
  est enregistré avec la racine comme parent (comme la racine d'un drive sous « Drives partagés ») ; un élément dont
  le nom est déjà pris à la racine y reste, et le dossier ne réapparaît que dans ce cas. Un renommage local d'un
  partage replié l'envoie avec la vraie racine comme `dir_id` (il sort du dossier technique sur le serveur). Les
  raccourcis « <drive>.url » déposés à la racine pour un drive dont on est membre sont masqués (comparaison par nom,
  avec le `cleanFilename` de la plateforme). Les invitations en attente (.url dans « Partages reçus ») restent
  visibles, à la racine. Vérifié en lecture seule sur bob (montage) : « Projet partagé » à la racine, ni
  « Partages reçus » ni « Drive Équipe.url ».
- **3.1** Déjà fait (« Twake Desktop NG (<machine>) ») : fonction testée `deviceName`, « .local » de macOS retiré.
- **C.2** Déplacement exécuté vers un drive partagé d'une autre instance (nouvel id) : activité `moved_to_drive`
  (nom du drive, propriétaire, `history: false`) à la place de `moved`, et notification « « X » déplacé dans
  « Drive » — Les membres de ce drive partagé y ont désormais accès. Son historique des versions n'a pas suivi. »
- **Windows** : association docx/xlsx/pptx dans l'installateur NSIS (`win.fileAssociations`, un ProgID par
  extension dans HKCU, verbe traduit « Ouvrir avec Twake Desktop NG », extension rendue aux autres applications à la
  désinstallation). Une ouverture avec un fichier n'ouvre que l'éditeur. Vérifié sous Linux : `electron-builder --win
  nsis` compile le désinstallateur avec les nouvelles macros et s'arrête à wine (absent) ; l'installateur lui-même
  sera construit par la CI.
- Tests : `cargo test` (62, conteneur tdesk-rust), clippy (Linux et Windows croisé), 58 tests unitaires de l'appli,
  `bin/e2e app` (suites wizard à conflicts vertes, puis flow 25/25), `bin/e2e app-real` (31/31). Non lancés : le test
  `ONLY=sharing` du cœur (il écrit dans le jeu « sharing » partagé), la VM Windows.
- Limite : avec la seule commande `twake-sync sync --all-feeds`, les racines des drives n'apparaissent pas sous
  « Drives partagés » (déjà le cas avant ces changements ; le montage les montre).

## 2026-12-15 (soir) — Lot 8, première étape : applications en fenêtres, Drive hors ligne en lecture seule
- Fait (`app/src/apps/`, détail dans `architecture/applications-pwa.md` § 9 ter) : page de connexion de l'assistant
  dans la partition persistante des fenêtres d'applications (session web gardée, jeton de l'appareil jamais dans une
  page) ; lanceur avec toutes les applications installées ; une fenêtre par application, liens entre applications,
  liens externes vers le navigateur ; interception `https` de la partition : en ligne passage au réseau et copies,
  hors ligne Drive servi par `twake-sync` (`tree.list`, nouvel `item.info` Linux, contenus du montage) ; écritures
  refusées avec bandeau « disponible au retour du réseau » ; rechargement automatique au retour du réseau ;
  rapports d'erreurs vers `errors.cozycloud.cc` bloqués ; documents Office de Drive vers notre éditeur.
- Impasse : `ses.fetch` pour le passage au réseau (suit les redirections lui-même : la page de connexion s'affichait
  sous l'adresse de Drive ; `redirect: 'manual'` échoue en Electron 45) → `net.request`, redirections rendues à
  Chromium.
- Impasse : l'aperçu PDF hors ligne restait vide (le « worker » du lecteur n'est chargé qu'au premier aperçu, jamais
  vu en ligne) → les fichiers nommés par les scripts de Drive sont préchargés en arrière-plan.
- Constat : sur la stack de test, le drapeau Office de Drive est inactif pour `alice` : un docx s'ouvre dans la
  visionneuse (`#/…/file/<id>`), pas sur `#/onlyoffice/<id>` ; les deux routes mènent à notre éditeur.
- Vérifié : `bin/e2e apps` 34/34 (instance `alice`, vrai `twake-sync`, vraie coupure réseau : racine hors ligne à
  froid en 0,4 s, aperçu PDF depuis le cache, création refusée avec bandeau, retour du réseau et rechargement) ;
  suite `wizard` de `bin/e2e app` sur `alice` (Drive sans seconde connexion, session effacée à la déconnexion) ;
  `pnpm test` (66 tests dont 13 nouveaux). Non vérifié : Windows, macOS, OIDC, *intents*, Office hors ligne depuis Drive.
- Ouvert (questions pour Ben, § 9 ter) : bannière « Installez Twake Drive pour ordinateur » dans notre fenêtre,
  « Créer » actif hors ligne, Matomo.
- File d'attente des e2e : un `bin/e2e app` d'un autre agent a gardé `/tmp/tdesk-e2e.lock` environ une heure
  (suite `flow` bloquée) ; mes essais ont attendu.

## 2026-12-15 (soir) — Fusion des trois chantiers, VM à jour

Fusionnés dans main : petits points décidés, éditeur Office ↔ service (verrou, cache tenu à jour, F.1-F.3), lot 8
première étape (applications dans leurs fenêtres, Drive hors ligne en lecture seule). Conflits : un seul
`item.info` dans twake-sync (champs Office + champs de `tree.list` et `available`), repli des partages reçus
aussi après application des changements retenus. Vérifié sur main fusionnée : cargo test (65), clippy, tests de
l'app (77), `bin/e2e app-real`, `apps`, `office`, `app` : tout vert. CI verte après deux corrections (SC2155 dans
`bin/e2e`, attente dans le test A.2). VM Ubuntu : paquet 0.1.2612151817 (17/17) ; VM Windows : 0.1.2612151811
(13/13). Nouvelles questions G.1 à G.7 dans `questions-en-attente.md`.

## 2026-12-16 — Lot 8, deuxième étape : écritures hors ligne dans la fenêtre Drive

- Fait (décision de Ben du 2026-12-15) : hors ligne, dans la fenêtre Drive inchangée, « Créer » → « Dossier »,
  « Importer » (et « Remplacer » après un nom déjà pris), « Renommer », « Déplacer vers… », « Supprimer » (corbeille)
  fonctionnent. Détail : `architecture/applications-pwa.md` § 9 quater.
- Décision : **par le montage**, pas par de nouvelles méthodes JSON-RPC. Chaque écriture devient `mkdir`, `rename`,
  `rm -r` ou une écriture de fichier dans le dossier Twake Drive, comme depuis l'Explorateur : un seul chemin pour les
  modifications locales (SQLite tout de suite, file, `tmp-…`, `rm -r` regroupé, lecture seule des partages, règles
  de conflit), aucun code Rust ajouté, même principe sous Windows. Le service reste le seul envoyeur (ADR 016).
  Prix : le contenu passe par FUSE, taille/md5 calculés sur les octets écrits (FUSE enregistre à la fermeture,
  de façon asynchrone), envoi gardé en mémoire, « ne pas remplacer » vérifié par `lstat` avant `rename`.
- Constat : Drive envoie le **document entier** dans `PATCH` (cozy-client `save`) ; on applique `name`/`dir_id` et on
  refuse si autre chose change (favori…), plutôt que de le perdre en silence.
- Impasse : après un renommage, Drive relit les éléments par `POST /files/_all_docs` ; la route manquait (503) et
  l'interface se figeait (plus aucun menu). Route ajoutée.
- Retour du réseau : si la fenêtre a écrit hors ligne, le rechargement attend que la file du service soit vide
  (`pending_ops = 0`, 60 s au plus) : la page rechargée a les identifiants serveur. Une écriture partie au serveur
  qui échoue pour cause de réseau n'est pas rejouée localement (pas de doublon possible).
- G.5 : bannière « Installez Twake Drive pour ordinateur » masquée (`insertCSS`) ; G.6 : boutons de Drive laissés.
- Vérifié : `bin/e2e apps` 59/59 (toutes les suites, instance `alice`, vrai `twake-sync`, vraie
  coupure) : six écritures par l'interface de Drive, nouvel état après rechargement à froid hors ligne, file de
  6 opérations ; au retour, serveur == attendu, mêmes identifiants pour renommé, déplacé, mis à la corbeille, un seul
  exemplaire des éléments créés, contenu identique, nouveau dossier ouvert sous son identifiant serveur. Tests unitaires
  de l'app (dont 6 nouveaux sur les écritures). Non vérifié : Windows, macOS, conflits réels déclenchés depuis la
  fenêtre Drive, gros fichiers.

## 2026-12-16 (nuit) — Windows au niveau de Linux pour l'éditeur Office et les applications Twake

Objectif : combler les écarts Windows (service `twake-vfs`, éditeur Office, fenêtres d'applications du lot 8).
- **Service** : parité de l'API locale avec `twake-sync` pour ce que l'application utilise : `edit.begin`/`edit.end`
  (verrou d'édition : bail, levé quand la connexion au tube se ferme ; changement du serveur retenu), `cache.keep_fresh`
  (nouvelle version hydratée aussitôt), champs de `tree.list`/`item.info` de la fenêtre Drive (`dir_id, rev, md5, mime,
  mtime, pinned, available`). Code du verrou mis en commun dans `twake_core::editlock` (twake-sync l'utilise aussi).
- **Décision** : le moteur Windows lance maintenant le **planificateur de `twake-core`** après chaque `pull` (avant :
  un 412 restait « mis de côté », sans copie de conflit). La copie de conflit est posée sur le disque en renommant le
  fichier qui porte notre version (identité changée d'abord, puis renommage ; l'original revient en fichier fantôme
  de la version du serveur). Pourquoi renommer plutôt que recopier : l'éditeur continue sur notre version, il la
  retrouve sous le nom de la copie, comme sous Linux.
- **Constat** : l'installateur Windows de la CI **n'avait pas x2t** (journal de la VM : « x2t introuvable … ») : aucune
  édition hors ligne possible. Le job `windows-packages` le télécharge maintenant (`fetch-x2t.mjs` adapté à Windows ;
  pas encore vérifié sur la CI, rien n'a été poussé).
- **Impasse levée** : « pas de construction locale sous Linux (wine) » ; l'image `electronuserland/builder:wine`
  construit l'installateur NSIS : `bin/build windows` (3 min), installé par `bin/deploy-windows --no-publish`.
  Aussi `tests/windows/deploy-dev.sh` (remplace asar, x2t et service de l'application installée).
- Petits défauts trouvés : `--open=panel` passé à une 2e instance ouvrait la fenêtre principale (le contrôle de
  `bin/deploy-windows` passait grâce à d'anciennes lignes du journal) ; une session d'éditeur dont la page avait disparu
  était réutilisée ; hors ligne, un fichier non hydraté faisait attendre ≈ 20 s (refus immédiat par `available`) ;
  trois tests de `twake-core` n'étaient pas portables (séparateur, base ouverte, `statvfs`).
- Vérifié : clippy Windows (cible GNU) et Linux, `cargo test` Linux, tests unitaires Windows **exécutés dans la VM**
  (twake-core 62, twake-vfs 2), `pnpm test` (77) ; VM Windows 11, installateur local, assistant réel sur `winui`,
  `bin/deploy-windows --checks` : 47/47 vérifications Windows (API, Office hors ligne + conflit, applications et Drive
  hors ligne), 62/62 avec les tests de fumée.
- Non vérifié : la CI Windows avec ces changements (pas de poussée), bascule en ligne → local en cours d'édition sous
  Windows, xlsx/pptx hors ligne, résolutions « la mienne » / « celle du serveur » sous Windows (« garder les deux » vérifiée
  par `conflicts.resolve` dans la VM), `AppUserModelID`.
- VM Windows laissée avec la version locale 0.1.2612160016 installée (assistant réel, `winui`), application lancée,
  réseau rétabli ; dossiers de test `/WinCheck-*` laissés dans `winui`. Dernier passage : 62/62 (`bin/deploy-windows
  --version 0.1.2612160016 --no-publish --checks`). La prochaine version de la CI publiée la remplacera par la mise à jour.

## 2026-12-16 (nuit) — Écritures hors ligne dans Drive, Windows à niveau, x2t compilé par nous

- **Lot 8, étape 2** fusionnée : écritures hors ligne dans la fenêtre Drive par le dossier Twake Drive (e2e 59/59).
  Questions H.1-H.3.
- **Windows** fusionné : parité de l'API de `twake-vfs` (verrou d'édition partagé `twake-core/editlock.rs`,
  `cache.keep_fresh`, champs de `tree.list`), copies de conflit par le planificateur, x2t inclus dans l'installateur de
  la CI (il manquait : pas d'édition hors ligne sous Windows), fenêtres d'applications ; 62/62 dans la VM.
  `bin/build windows` construit l'installateur en local (wine).
- **x2t** : construction reproductible fusionnée (`bin/build x2t`) ; le passage de l'application à notre x2t attend la
  publication du binaire (question I.1, commit `53e7109` gardé sur sa branche).
- CI : test du cycle de vie du service instable sur GitHub (ETXTBSY probable) → lancement du service réessayé ; fausse
  alerte « jeton » dans la vérification Windows (liste des appareils connectés de Drive) → la vérification cherche des
  valeurs de jeton. Toutes les suites e2e vertes sur main ; VM Ubuntu 0.1.2612160036 (17/17), Windows 0.1.2612160030.

## 2026-12-16 — Pistes d'UX : écran d'accueil et assistant IA

- Demande de Ben : un accueil moins austère qui fasse comprendre les deux usages (synchro et applications), et une
  dizaine de pistes pour un assistant IA en panneau latéral qui pilote les applications.
- Maquette : page 8 `accueil.html` (6 pistes, × 4 états de synchro) et page 9 `assistant-ia.html` (12 pistes) ;
  synthèse et recherche dans `docs/ux/accueil-et-assistant-ia.md` ; questions K.1-K.3.
- Recherche faite sur les produits de décembre 2026 (Copilot, Gemini dans Chrome, Claude in Chrome, Atlas, Comet,
  Dia, Notion, Slack, Linear, Cursor…) et WebMCP. Points saillants : Atlas déprécié, aperçu agentique d'Edge repris
  par Copilot Cowork ; WebMCP en essai d'origine dans Chrome (M149-156), API encore mouvante.
- Trouvaille côté plateforme : cozy-stack a déjà des « chat actions » (`docs/ai.md`) — le client déclare des outils,
  la stack ne les exécute jamais, `x-user-written` protège les destinataires. C'est la base proposée pour la v1.
- Vérifié : captures headless des 2 pages (pistes et états, 3 OS sur un échantillon), aucune erreur JS. Pas vérifié :
  lecture du fond d'écran et des raccourcis de la home web avec nos jetons.

## 2026-12-16 (soir) — Lot 8, troisième étape : Drive hors ligne plus complet

- Fait (détail : `architecture/applications-pwa.md` § 9 quinquies) : **Récents et Favoris** hors ligne répondus par le
  service, plus seulement par la dernière réponse vue en ligne ; **premier démarrage hors ligne** sans visite
  préalable de Drive (préchargement en arrière-plan) ; contenus **en flux avec `Range`** ; **imports hors ligne en flux**
  (H.2 : plus de limite) ; **vignettes** faites sur l'appareil pour les images disponibles hors ligne.
- Service (`twake-sync`) : le flux demande aussi `cozyMetadata.favorite` (champ imbriqué, accepté par `fields`) et
  `referenced_by`, gardés dans une table creuse `file_meta` (schéma v4 ; migration : flux relus une fois). Nouvelle
  méthode **`files.query {view: recent | favorites | referenced}`** ; `tree.list` / `item.info` donnent `favorite` et
  `referenced_by`. À ajouter dans `twake-vfs` (Windows) : `files.query` et ces deux champs (le moteur commun les a
  déjà) ; sans eux, la fenêtre garde le comportement d'avant.
- Choix : la fenêtre reconnaît la vue d'un `_find` (favori, références, récents) et prend ses **candidats** au service,
  puis applique la requête de Drive telle quelle (Mango) : pas de traduction vue par vue des requêtes de Drive.
  Partages : la liste des partages reste la copie gardée (le service ne connaît ni membres ni droits), les éléments
  viennent du service.
- Choix : premier démarrage hors ligne = **paquet** de la version installée de Drive (`/apps/drive/download/<version>`,
  jeton de l'appareil, redirection vers l'archive publique du registre ; 268 fichiers, 28 Mo pour Drive 1.114, borné à
  64 Mo) + **visite cachée** de Drive avec la session web pour la page rendue par la plateforme et ses premières
  réponses. Rien n'est refait tant que la version ne change pas (une requête). Écarté : explorer les scripts pour
  trouver leurs morceaux (leurs noms sont calculés à l'exécution par le bundler), rendre nous-mêmes le modèle de page
  (jeton, polices, thème, drapeaux : fragile).
- Constat : Drive garde ses listes en mémoire ; une vue déjà vue en ligne dans la page n'est redemandée qu'au
  rechargement (l'e2e recharge à froid après la coupure, comme le fait un démarrage hors ligne).
- Constat (Electron) : `protocol.handle` charge entier un corps de requête fait d'un **Blob en mémoire** (premier essai
  de l'e2e : +420 Mo pour 200 Mo) ; un **fichier de l'ordinateur** (sélecteur, glisser-déposer) arrive bien en flux
  (+50 Mo au plus). L'e2e donne désormais un vrai fichier au champ « Importer » (protocole DevTools). Pas de limite de
  taille ajoutée.
- En ligne : l'interception ne copiait pas les téléchargements sur disque mais les lisait entiers en mémoire pour
  rien (clone de la réponse) ; corrigé.
- Vérifié : `bin/e2e apps` **86/86** (nouveaux scénarios `views` et `cold`, instance `alice`, vrai `twake-sync`, vraie
  coupure, assistant côté hôte pour supprimer un fichier sur le serveur pendant la coupure), tests unitaires de l'app
  (90), `cargo fmt`/`clippy`/`test` Linux (twake-core 67), clippy Windows (cible GNU, `twake-vfs-windows` + `twake-core`),
  `tests/core/run.sh` `ONLY=cache` (35/35) et `ONLY=editlock` (28/28). Drive est passé de 1.113 à 1.114 sur la
  stack entre deux essais : le préchargement a pris la nouvelle version.
- Vignettes : un lien de vignette du serveur n'est plus donné hors ligne que si sa copie a été gardée (sinon image
  cassée au lieu de l'icône du type) ; vérifié dans Récents. (Les PDF de test apparaissent sans icône en ligne comme
  hors ligne : leur vraie vignette est une page blanche.)
- Questions pour Ben : § 9 quinquies (partages hors ligne, visite cachée et paquet du registre, vignettes PDF/vidéo,
  relecture des flux à la migration v4).
- Non vérifié : Windows (`twake-vfs` n'a pas encore `files.query`), macOS, `<video>`, jeu `large`, migration v4 d'une
  vraie base existante, retrait des fichiers d'une ancienne version de Drive en conditions réelles (tests unitaires).

## 2026-12-16 (soir) — Batteries de tests documentées, cas particuliers de synchro

Demande de Ben : « des batteries de tests bien documentées, qu'on agrandit progressivement pour couvrir les risques de
régression et explorer les cas particuliers ».
- **Catalogue** `docs/tests/catalogue.md` : les 20 suites (quoi, comment, où, durée, données), matrice des risques
  (13 domaines : couvert / manques), bogues à trier, et 47 cas particuliers recensés dans les scénarios de
  cozy-desktop et nos ADR (couvert / non couvert). **Conventions** `docs/tests/conventions.md` : nommage
  (`EDGE-<DOMAINE>-<NN>`, `BUG-<SUITE>-<n>`), étiquettes, échecs connus (xfail / XPASS), « chaque bogue corrigé a son
  test de non-régression », où ajouter un test. Rubrique « Tests » ajoutée au site de docs.
- **`bin/test`** : `fast` (lint, `cargo test`, clippy, typecheck + Vitest : 3-5 min), `core`, `e2e`, `all`, ou des
  suites nommées ; verrou `flock /tmp/tdesk-e2e.lock` pris suite par suite (les autres sessions passent entre deux),
  tableau récapitulatif à la fin. Les suites destructives ou des VM restent hors `all`.
- **Cas particuliers** `tests/core/edge.py` (`ONLY=edge tests/core/run.sh`), 35 scénarios contre une instance
  **`edge`** dédiée et vide (`bin/stack reset edge`, ajoutée à `bin/stack`) : pour ne jamais toucher aux jeux
  partagés et pouvoir révoquer, vider la corbeille, remplir le disque. Divergence déterministe : service en
  `--poll 0 --no-realtime`, `pause` → changements des deux côtés → `resume`. Disques de données et de cache sur des
  tmpfs de taille fixe (scénarios disque plein). Chaque scénario se termine par base locale == montage == serveur.
- Résultat : 29 réussis et 6 échecs connus (dernier passage complet par `bin/test core-edge` : suite verte, 3 min
  plus l'attente du verrou), **7 bogues** trouvés. Corrigé (petit, évident) : **BUG-EDGE-7** — un `rm` dans le montage
  pouvait répondre EIO (« database is locked ») juste après un envoi : transactions SQLite différées → `IMMEDIATE`,
  test de non-régression qui échoue sans la correction. Marqués « échec connu », à trier : BUG-EDGE-5 (erreur 500 →
  opération « failed » pour toujours, sans avertissement, fichier illisible dans le montage), BUG-EDGE-3 (déplacements
  croisés → les deux dossiers disparaissent du montage), BUG-EDGE-2 (échange de noms → deux copies « conflit »),
  BUG-EDGE-4 (`rm -r` vs modification serveur → version serveur à la corbeille), BUG-EDGE-6 (restauration parallèle
  fichier + dossier → dossier « F (n) » en double), BUG-EDGE-1 (bit exécutable non envoyé).
- Constats : la stack de test refuse les noms de plus de ~245 octets (HTTP 500, stockage disque) ; le seuil d'espace
  libre du cache (1 Go) vide le cache en continu sur un petit disque ; disque plein → EIO et non ENOSPC.
- Vérifié : `bin/test fast` (lint, cargo test 67, clippy, 83 tests Vitest) ; `bin/test core-edge` complet ; suite
  `tests/core/run.sh` par défaut verte (lancée par erreur sans `ONLY` lors du premier essai : 0 échec).
  Non vérifié : `bin/test core` et `bin/test e2e` complets par `bin/test` (suites existantes inchangées, d'autres agents
  les faisaient tourner au même moment) ; rien dans les VM.

## 2026-12-16 (soir) — Polices libres de l'éditeur local, numéros de version aa.MMjj.HHmm, confort des VM

Branche d'agent (worktree), non fusionnée, non poussée.

- **Polices libres** (bloquant pour diffuser) : l'éditeur local ne prend plus **aucune** police sur le Document
  Server (son image installe les polices Microsoft, non redistribuables ; les copier sur le poste reste une
  redistribution : le point « polices » du § 9 ter de `architecture/onlyoffice.md` est révisé). L'application livre
  `resources/fonts` : sous-ensemble d'`ONLYOFFICE/core-fonts` `v10.0.0.169` (`infra/fonts/fonts.list`), équivalents
  métriques Liberation (Arial, Times New Roman, Courier New, Arial Narrow), Carlito (Calibri), Caladea (Cambria), plus
  DejaVu, Open Sans, OpenSymbol, Asana Math, Droid Sans Fallback (CJK), Noto, Lohit ; 103 fichiers, 27 Mo (16 Mo
  zippés, contre 165 Mo pour le jeu du serveur). `NOTICE.md` et textes de licence livrés ; Liberation 1.07.4 est en
  GPL 2 avec exception pour les polices (source d'origine citée), les autres en OFL, Apache 2.0, licence Bitstream Vera.
- Index (`AllFonts.js`, vignettes, `fonts/NNN`) régénéré par **`allfontsgen` compilé par nous** depuis le même
  `ONLYOFFICE/core` que notre x2t (`bin/build fonts`, `infra/fonts`, ICU 74.2 comme `build_tools`, `graphics` sans HEIF,
  `--use-system=false`). Archive reproductible (même sha512 sur deux constructions), épinglée dans
  `app/src/office/fonts.ts` ; `scripts/fetch-fonts.mjs`, `bin/build linux|windows` l'exigent (construite au besoin).
  Impasses : construire l'outil a demandé, comme pour x2t, les sources tierces de `core` (libxml, html, harfbuzz,
  brotli, hyphen épinglé) et les en-têtes boost ; le dossier `src/` (polices d'origine) et l'index côté serveur pour x2t
  ont été retirés du jeu (doublon de 27 Mo ; notre x2t-wasm n'a pas d'accès aux fichiers).
- Vérifié : `bin/e2e office` **57/57** (dont le nouveau scénario `fonts` : docx en Calibri, Cambria, Arial, Times,
  Courier ouvert hors ligne → Carlito, Caladea, Liberation Sans / Serif / Mono chargées depuis le jeu, même nombre de
  pages (2) qu'en ligne ; captures `08-13-polices-en-ligne.png` et `08-14-polices-libres-hors-ligne.png` : mêmes
  coupures de ligne) ; aucune police téléchargée au préchargement ; 87 tests unitaires ; paquets Linux
  `26.1216.2202` contenant `resources/fonts`.
- Non vérifié / reste : le jeu n'est **pas publié** (adresse prévue dans `fonts.ts`) : la CI Windows construit sans
  (avertissement, repli sur les polices du serveur) tant qu'il ne l'est pas (`docs/todo.md`, à voir avec la question
  I.1) ; x2t toujours sans polices (export PDF local) ; liste des polices de l'éditeur (vignettes) non regardée à
  l'écran ; Calibri et Cambria n'existent pas non plus sur le Document Server de la stack (Carlito, Caladea des deux
  côtés) : la comparaison en ligne / hors ligne ne vaut vraiment que pour Arial, Times et Courier.
- **Numéros de version** (décision 5.6) : `aa.MMjj.HHmm` en UTC, **zéros de tête enlevés** (`26.1216.2202`,
  `26.105.930` le 5 janvier à 9 h 30 : semver les interdit, l'ordre est le même), chaque partie ≤ 65535 (Windows).
  `bin/build version` (utilisé par la CI), versions explicites contrôlées. Transition : majeure 26 > 0, donc plus
  récente que toutes les `0.1.<aaMMjjHHmm>` installées. Vérifié : semver d'electron-updater (`gt`), `dpkg
  --compare-versions` dans la VM Ubuntu (0.1.2612160036 installée), `rpm.vercmp` dans la VM Fedora, paquets deb, rpm,
  AppImage et `test-linux.yml` construits en `26.1216.2202`. Non vérifié : une vraie mise à jour par le canal de test
  (pas publié une version d'une branche non fusionnée sur le canal partagé), l'installateur Windows (CI non lancée).
- **VM** (agent dédié) : presse-papiers de l'écran web (QEMU `qemu-vdagent` + `spice-vdagent`, panneau
  Presse-papiers de noVNC, déjà présent dans la page servie par dev-hub : rien à changer dans dev-hub), vérifié dans
  les deux sens dans les VM Ubuntu et Fedora (texte seulement) ; extension AppIndicator dans la VM Fedora, icône et menu
  de la barre système visibles (décision 5.2) ; les deux dans le cloud-init (images non reconstruites). Après le
  redémarrage, la VM Ubuntu a redemandé le trousseau de connexion (déverrouillé à la main, reviendra au prochain
  démarrage : correction durable déjà listée pour Ben dans `arbitrages.md`). VM Ubuntu et Fedora laissées allumées.

## 2026-12-16 (nuit) — Correction des bogues de synchro trouvés par les cas particuliers (BUG-EDGE-1 à 6)

Les six bogues laissés « échec connu » par la suite `edge` sont corrigés ; leurs scénarios sont redevenus des tests
ordinaires (plus aucune marque) et chacun a aussi un test unitaire. Détail (cause, correction, tests) dans
`docs/tests/catalogue.md` § 4 ; règles mises à jour dans l'architecture § 4.4, 4.6, 4.7.
- **BUG-EDGE-5 (erreurs serveur)** : nouvelle classe d'erreur `Unavailable` (5xx, 429, 408, `Retry-After` lu).
  L'opération reste en attente, retenue avec un délai croissant (2 s, 4 s… 10 min, +25 % d'aléa ; `Retry-After`
  l'emporte, plafonné à 1 h), les autres continuent ; activité `sync_retry` à la première erreur ; état `error` /
  `server_unavailable` avec `retry_at` (jamais « à jour » pendant l'attente). Un cycle entier en erreur (flux des
  changements) est réessayé seul avec le même délai, même en `--poll 0`. Erreurs définitives (4xx qui ne peuvent pas
  réussir) : `failed`, activité `sync_error`, compteur `failed_ops` dans l'état, méthode `ops.retry`. Le contenu
  local reste lisible dans tous les cas, et un nouvel enregistrement relance un envoi refusé. Au passage : un 5xx
  au renouvellement du jeton n'est plus pris pour une révocation (« reconnectez-vous »). Interface : textes
  « Serveur Twake indisponible » et « N modifications refusées par le serveur » (`present.ts`), champs ajoutés au
  contrat.
- **Banc d'injection de pannes** : pas de Toxiproxy (prévu par l'ADR 009, jamais installé, et il travaille au
  niveau TCP : en https il ne peut pas répondre 503). À la place, un petit mandataire HTTP en Python dans le
  conteneur de test (`FaultProxy`, `edge.py`) devant l'instance, qui répond 5xx / 429 aux requêtes choisies. Le
  service refuse une autre adresse d'instance sur sa base : les scénarios EDGE-ER-02/03 démarrent un second service
  (données à part, même montage) branché sur le mandataire. La stack n'est pas modifiée.
- **BUG-EDGE-3 (déplacements croisés)** : le planificateur annule le déplacement local qui crée un cycle
  (l'arborescence du serveur l'emporte, comme pour « renommé des deux côtés ») ; activité `move_cancelled` avec la
  destination voulue. Rien ne disparaît.
- **BUG-EDGE-2 (échange de noms)** : un déplacement attend l'élément qui tient encore son nom sur le serveur s'il
  part lui-même ; un cycle (a↔b) passe d'abord par un nom temporaire `a.twake-swap-<n>.txt` (extension gardée pour
  que le serveur ne change pas le type), visible une fraction de seconde par les autres clients.
- **BUG-EDGE-6** : une restauration attend celle d'un dossier parent (restaurer le dossier ramène le fichier).
- **BUG-EDGE-4** (`rm -r` vs modification serveur) : choix **« laissé en place »**, pas « Récupérés » : c'est la
  règle existante « supprimé ici, modifié là-bas → la version du serveur revient », étendue aux dossiers au-dessus
  (ils reviennent aussi) ; les autres éléments supprimés gardent leur suppression (une opération chacun).
  « Récupérés » (ADR 021) reste pour un contenu qui n'a plus de destination ; ici la destination existe encore.
- **BUG-EDGE-1** : `chmod +x` / `-x` envoyé (`PATCH executable` avec `If-Match`), colonne `l_executable`
  (schéma v5, migration automatique). Et le disque plein répond maintenant **ENOSPC** et non EIO.
- Vérifié : `ONLY=edge tests/core/run.sh` complet, **37 réussis, 0 échec, 0 échec connu** (dont EDGE-ER-02/03
  nouveaux) ; suite `tests/core/run.sh` par défaut (voir le rapport de fin) ; `bin/test fast` (lint, `cargo test`
  77, clippy, typecheck + 91 tests Vitest) ; clippy Windows `x86_64-pc-windows-gnu -D warnings` (twake-core et
  twake-vfs-windows) et `cargo fmt --check`. Non vérifié : VM (Windows, Fedora, Ubuntu), suites e2e de l'appli.
- Questions pour Ben : (1) une erreur 5xx qui dure (cas de EDGE-ER-01 : nom refusé par la stack de test) est
  réessayée sans fin, au plus toutes les 10 min, état « serveur indisponible » : faut-il la passer en « refusée »
  au bout d'un certain temps (24 h ?) ; (2) l'interface affiche `failed_ops` mais n'a pas encore de bouton
  « Réessayer » (`ops.retry` existe côté service) ni de liste des modifications refusées ; (3) le nom temporaire
  `*.twake-swap-<n>.*` des échanges de noms convient-il ?
- Second passage, à la demande de Ben (« la workplace devient le moyen de collaborer avec des agents ») : page 8b
  `accueil-agents.html`, six pistes (missions, équipe humains + agents, La Une, parapheur, dossiers qui
  travaillent, vues générées). Piste recommandée : les **dossiers qui travaillent**, qui s'appuient sur les
  assistants de cozy-stack (prompt + dossier comme base de connaissance) et sur le Drive synchronisé. Question K.4.

## 2026-12-17 — Maquette du lanceur (raccourci global)

- Demande de Ben : un raccourci de l'OS qui ouvre un lanceur à complétion (dossier, fichier, tag, contact,
  application, prompt à l'assistant). Page 10 `lanceur.html`, onze états : ouverture (contexte, récents, aide aux
  préfixes), saisie libre, parcours de dossiers, tags combinés, personnes, actions d'un résultat, commandes, phrase
  → action, question à l'assistant, sélection de l'explorateur, hors ligne. Section 3 de
  `docs/ux/accueil-et-assistant-ia.md`, question K.5.
- Point technique relevé : sous Wayland, pas de raccourci global sans le portail `GlobalShortcuts` (ou un raccourci
  GNOME qui lance l'application) ; Alt Espace est déjà pris sous Windows.
- Vérifié : captures des 11 états (Windows), échantillon macOS et Linux, aucune erreur JS.

## 2026-12-17 — RDP des VM Linux : écran blanc, passage en partage de bureau
- Constat de Ben : Remmina (tunnel SSH intégré) vers la VM Ubuntu donne un écran blanc, puis la fenêtre se ferme.
  Reproduit depuis le serveur avec FreeRDP, sans tunnel : ni Remmina ni le tunnel ne sont en cause.
- Cause : GNOME Remote Desktop en mode système (« connexion à distance ») ; le passage de la connexion de l'écran
  de connexion GDM au client n'a jamais lieu avec la session automatique (`No connection waiting for handover`,
  coupure à 30 s). Même échec sous Fedora, dont la session locale avait en plus été fermée (relancée par un
  redémarrage). Le 14 décembre, seule l'authentification avait été testée (`/auth-only`) : leçon, vérifier
  l'affichage (capture) et pas seulement le mot de passe.
- Correctif : partage de bureau (démon utilisateur) sur la session `tdesk` ; service utilisateur
  `tdesk-session-setup` qui déverrouille (ou crée) le trousseau « login » au démarrage de la session et enregistre
  les identifiants RDP (complément de l'ADR 010). `infra/vm/session/`, cloud-init des deux VM, `bin/vm rdp-setup`,
  `bin/vm rdp-check` (FreeRDP dans un conteneur `tdesk-rdpcheck`, sur le réseau du conteneur de la VM).
- Vérifié : Ubuntu et Fedora, appliqué en direct puis **après redémarrage** de chaque VM : trousseau déverrouillé
  au démarrage, bureau affiché, session encore ouverte à 40 s. Non vérifié : reconstruction des images de base
  (`bin/vm build`) avec le nouveau cloud-init (rendu YAML et fichiers embarqués contrôlés seulement) ; d'ici là,
  après un `bin/vm start <vm>` (état neuf), relancer `bin/vm rdp-setup <vm>`.

## 2026-12-17 — Mesures de charge sur `large` (moteur actuel) et trois points chauds corrigés

- Nouvelles mesures rejouables : `tests/perf/run.sh` (enveloppe `tests/core/bench_large.py`, 50 ms de latence ajoutée,
  sérialisé par `flock`), méthode et résultats dans `docs/environnement/mesures-performances.md`. Le jeu généré n'a pas
  de gros dossier (au plus ≈ 50 éléments) : `tests/perf/big_folders.py` ajoute une fois `/Perf gros dossiers`
  (10 000 fichiers ; 1 000 sous-dossiers), l'instance compte maintenant ≈ 114 500 éléments.
- Seuils de Ben tous tenus sous Linux : (a) 11,0 s (11,4 s par le service sur une base vide), (b) 0,70 s, (c) 22,4 s
  avec arbre identique au serveur, (d) 0,37 s.
- Points chauds corrigés : FUSE `readdir` quadratique sur un gros dossier (liste prise à l'`opendir` : `ls -R` du
  montage 9-12 s → 1,7 s, mémoire 125 → 62 Mo) ; `tree.list` de la racine recalculait les tailles des 110 000 éléments
  à chaque appel (mémo tant que la base ne change pas : 360 ms → 0,3 ms ensuite) ; fenêtre Drive hors ligne qui
  redemandait toute la liste au service à chaque requête (liste gardée 10 s : dossier de 10 000 fichiers, défilement
  jusqu'au bout 28 → 2,7 s).
- Windows (`tests/perf/windows.sh`, VM, sans latence ajoutée) : synchro initiale de 114 715 fichiers fantômes
  **149 s → 52 s** (seuil 60 s) : `vfs.db` passait chaque fichier fantôme créé dans une transaction vidée sur le disque
  (`synchronous=FULL`) ; fichiers fantômes créés par dossier en un appel. `tree.list` de 10 000 fichiers 1,2 s → 0,25 s
  (une énumération du dossier au lieu d'un `stat` par enfant). Redémarrage 0,7 s. Non mesurés sous Windows : (c), (d).
- La fenêtre Drive est mesurée sur le vrai code d'interception branché sur le vrai service, pas dans la vraie
  fenêtre Electron (rendu non compté).

## 2026-12-17 — Windows : scénarios Office et écritures hors ligne de la fenêtre Drive

Objectif : essayer sous Windows ce qui ne l'avait été que sous Linux, de façon scriptée et rejouable
(`app/tests/e2e/vm-windows.mjs`, lancé par `bin/deploy-windows --checks`, qui joue maintenant tous les scénarios).
- **Vérifié dans la VM** (vraies coupures `bin/vm offline windows`, instance `winui`, application installée) : bascule
  en ligne → local **en cours d'édition** (extraction de la mémoire de l'éditeur, 5 à 6,5 s après la coupure ; retour
  en collaboratif 14 à 31 s après le réseau, sans copie) ; xlsx et pptx hors ligne puis envoi par le service ;
  « toujours en local » avec un changement du serveur pendant l'édition (retenu, copie de conflit de notre version,
  rien d'écrasé) ; récupération après plantage (application tuée, « Récupérer », envoi au retour) ; écritures hors
  ligne de la fenêtre Drive par le dossier Cloud Files (nouveau dossier, import, renommage, déplacement, corbeille ×2 ;
  au retour : mêmes identifiants, aucun doublon).
- **Défauts corrigés** : (1) `twake-vfs` ne connaissait un élément créé dans le dossier Cloud Files qu'à son parcours
  suivant : la fenêtre Drive répondait 503 « created, but unknown to the service » à chaque nouveau dossier ou import
  hors ligne → `item.info {local_path}` attend un parcours commencé après la requête (6 s au plus) ; (2) après un
  renommage hors ligne, Drive gardait l'ancien nom → `item.info {settle: true}` et réponse construite d'après ce qui
  a été fait ; (3) le bandeau de titre de l'éditeur gardait le nom de l'original quand la fenêtre continuait sur la
  copie de conflit ; (4) performances de `twake-vfs` (entrée précédente).
- **Impasses / pièges de test** : `window.close()` depuis la page n'a jamais fermé une fenêtre de l'éditeur (Chromium)
  → les tests ferment par la case ✕ (UI Automation) ; le service lancé par l'application hérite de ses poignées, dont
  le port DevTools d'une application tuée → l'application relancée prend un autre port ; Playwright ne voit pas les
  fenêtres d'une partition Electron créée après sa connexion → reconnexion. La session web de Drive (cookie de session
  de l'assistant) ne survit pas à un redémarrage de l'application si « Se souvenir de moi » n'est pas coché (S1).
- Ouvert : sous Windows, un fichier importé hors ligne n'apparaît parfois dans la liste de Drive qu'après
  rechargement (3 passages sur 6) ; une suppression n'est relevée par `twake-vfs` qu'après 3 s ; (c)/(d) de charge
  non mesurés sous Windows ; le service hérite des poignées de l'application (sans effet connu hors DevTools).
- Dernier passage (après fusion de main) : version locale 26.1217.910 installée par `bin/deploy-windows --no-publish
  --no-wizard --checks` : **140/141** (le seul échec, « éditeurs en cache », venait du test : `build.json` est indenté ;
  corrigé ensuite, non rejoué en entier). Pendant un premier passage, Windows a redémarré puis s'est éteint de
  lui-même (mises à jour de la version d'évaluation, à 09:22) : VM relancée par `bin/vm-windows up`.

## 2026-12-20 — Exploration « Twake Drive NG » sortie de ce dépôt

L'exploration UX d'une nouvelle interface web de Twake Drive (2026-12-17 → 2026-12-20 : spécification, maquette
interactive, scénarios Playwright, décisions) vit désormais dans son propre dépôt, `~/dev/twake-drive-ng`
(maquette publiée sur `https://maquette.tdrive.dev.sonadresse.com`). L'historique complet du travail fait ici est
conservé dans la branche `archive/drive-web-maquette`. Retiré de `main` à la demande de Ben : page de maquette, spécification,
entrées du journal et questions M.1-M.7. Lien avec ce projet : la fenêtre Drive de Twake Desktop NG (ADR 018) pourra
un jour accueillir cette application.

## 2026-12-22 — Moteur Office interchangeable (P29, ADR 026 proposé)

- **Fait** : refactorisation sans changement de comportement de l'éditeur Office (`app/src/office/`).
  `OfficeEngine` (`engine.ts`) découpé en cinq parties : éditeurs de la plateforme (détection du build, cache),
  serveur local imité, éditeur en ligne (configuration, observation, extraction pour la bascule), convertisseur et
  sa règle d'assortiment, page hôte. Adaptateur OnlyOffice rangé dans `engines/onlyoffice/` : il porte désormais les
  scripts `Asc` injectés dans l'éditeur en ligne, le compteur de modifications du faux serveur, la règle x2t, les
  informations de la page locale, et construit lui-même x2t et le jeu de polices. La page hôte (`web/editor.js`) est
  générique et charge le script du moteur (`editor-onlyoffice.js`, contrat `window.tdOfficeEngine`) ; les fichiers
  web du moteur sont servis sous `/local/onlyoffice/`. Registre (`registry.ts`, `engines/index.ts`) et sélection :
  réglage `engine` d'`office.json` (ou `TDESK_OFFICE_ENGINE`), sinon le moteur reconnu dans la réponse de
  `GET /office/:id/open` (retenu), sinon OnlyOffice.
- **Pourquoi** `x2t.ts`, `x2t-worker.ts` et `fonts.ts` ne bougent pas : les scripts de construction les lisent par
  chemin et la branche « notre x2t » (53e7109, non fusionnée) modifie `x2t.ts` ; `git merge-tree` : le code de cette
  branche se fusionne sans conflit avec celle-ci (conflits seulement dans `README-office.md`, `journal.md`,
  `todo.md`, déjà présents contre `main`).
- **Recherche rapide** : Euro-Office = fork d'ONLYOFFICE Docs (Nextcloud, IONOS…, juin 2026), mêmes composants ;
  ElixirOffice = suite de Gaël Duval sur des forks d'Euro-Office, application Electron et serveur Docker, en bêta.
  Rien de vérifié sur leurs `api.js`, protocole ou format interne : liste des vérifications dans l'ADR 026. Point
  clé : cozy-stack ne connaît que la clé `onlyoffice` ; un autre Document Server y arriverait sous ce nom.
- **Vérifié** : `pnpm typecheck` propre ; `pnpm test` 107/107 (97 existants + 10 nouveaux : registre, sélection,
  adaptateur) ; `bin/e2e office` (claire, tous les scénarios) **57/57**, journal de l'application :
  `office-engine {id: onlyoffice, reason: default}` puis `office-engine-detected onlyoffice`.
- **Pas fait / ouvert** : aucun deuxième moteur ; un seul moteur actif par démarrage ; pas de choix dans les
  préférences ; la CSP de `editor.html` ne cite que le schéma `oo:`.

## 2026-12-16 (nuit) — x2t compilé par nous en WebAssembly (décision B.5)

- Fait : `infra/x2t-wasm/` (image de la chaîne, `build.sh`, `versions.env`, `patches/core-wasm.patch`, `stubs/`,
  `compare.mjs`) et `bin/build x2t`. x2t **10.0.0.169** compilé depuis ONLYOFFICE/core (même build que le Document
  Server de la stack), ressource de l'appli `10.0.0.169+tdesk1` à la place du x2t 9.3.2+4 de CryptPad.
  Compilation propre (volume vide) : 23 min 30 s sur 10 cœurs ; x2t.wasm 54,6 Mo (8,1 Mo en brotli), x2t.js 113 Ko.
  Détail : `app/README-office.md` § 4 bis.
- Méthode reprise de CryptPad **v9.3.0+0**, leur dernière version construite depuis ONLYOFFICE/core (9.3.0.140) ;
  leurs versions 9.3.2 partent d'Euro-Office (CMake + vcpkg), inutilisables pour nous. Leur correctif a été
  relu fichier par fichier et réduit : une partie de leur `base.pri` était un vieux fichier 8.3 gardé par erreur de
  fusion, et leur ajout de sources à `DocxFormatLib.pro` les compilerait deux fois en 10.0.
- Impasses : (1) core 10.0 a sorti libxml2 de l'arbre (`fetch.py`) et ajouté une IPC locale (asio) à
  `kernel_network` → exclue pour wasm ; (2) OpenSSL : `./config` + `emmake make` (CryptPad) compile en fait avec
  gcc (seuls les en-têtes servaient) → `emconfigure ./Configure linux-generic32` et `CROSS_COMPILE` vidé ;
  (3) `wasm-opt -Os` : la passe `inlining-optimizing` a tourné plus d'1 h 20 sur une seule fonction sans finir
  (trouvé avec `BINARYEN_PASS_DEBUG`) → `--one-caller-inline-max-function-size=200`, l'optimisation prend 1 à
  2 min ; (4) qmake ajoute `-fPIC` aux bibliothèques statiques → retiré.
- Vérifié : `infra/x2t-wasm/compare.mjs` sur 18 documents (jeu `small`, fixtures du prototype, fichiers de test de
  core, docx avec image webp de CryptPad ; docx, xlsx, pptx, odt, odp, xls, ppt) : 17 convertis par les deux x2t,
  format interne lu par l'autre build dans les deux sens, texte identique entre les deux et à l'original ;
  `Example.docx` (formules, tests de core) échoue avec les deux (débordement de pile chez nous, accès mémoire hors
  limites chez CryptPad). `bin/e2e office` avec notre x2t : 55/55 (125 conversions docx, xlsx, pptx dans les deux sens, la plus
  longue 113 ms ; initialisation du module 0,3 s contre ~0,13 s pour celui de CryptPad). `pnpm test` : 77/77, `pnpm typecheck` propre.
- Non vérifié : Windows (x2t pas encore dans l'installateur), conversions vers PDF/images (impossibles sans moteur
  JS, comme chez CryptPad), rendu des polices (x2t ne reçoit toujours pas de polices).
- Ouvert : **publier le zip** et renseigner `X2T.url` avant de fusionner dans main (sinon `fetch-x2t` échoue en CI)
  → `docs/todo.md` ; recompiler à chaque montée de version du Document Server de production.
- Place : image `tdesk-x2t-wasm:emsdk-4.0.11` 3,4 Go, volumes `tdesk-x2t-work` 3,2 Go et `tdesk-x2t-emcache`
  0,8 Go (gardés pour les recompilations ; `docker volume rm` pour les libérer).

## 2026-12-22 — Lanceur v1 (raccourci global, sans assistant)

Demande de Ben (point d'étape § 3 « Lanceur v1 ») : maquette page 10 réalisée sans l'IA. Détail : `app/README.md`
§ « Lanceur », `docs/ux/accueil-et-assistant-ia.md` § 3 (« Ce que fait la v1 »), `core/README.md` (`search.names`).

- **Service** : nouvelle méthode `search.names {q, limit, dir?, type?}` dans `twake-sync` et `twake-vfs` (même module
  `twake_core::search`). Choix : index des noms **en mémoire**, replié (accents, casse, NFC/NFD, ligatures), partagé
  par les connexions et rafraîchi par `local_seq` ; pas de table FTS5 (trigrammes sans repli fiable des formes NFD,
  migration de schéma, base 2 fois plus grosse) ni de `LIKE` (une lecture de table par frappe, sans accents).
  Mesures : 100 000 éléments synthétiques 2,8 à 3,6 ms par requête d'un mot (premier essai naïf : 10 à 54 ms, un
  chercheur de sous-chaîne recréé par nom, et `count(*)` + `max()` dans la même requête qui empêchait l'index) ; copie
  de la base réelle du jeu `large` (115 532 lignes) 2,3 à 7,3 ms, construction 0,29 s (préchauffée par le lanceur).
- **Interface** : fenêtre sans cadre créée cachée (affichage mesuré 31 à 43 ms la première fois, 7 à 25 ms ensuite),
  un champ, préfixes `/` et `>`, classement pertinence + fréquence + récence + « même saisie, même choix »
  (historique local), complétion grise, aperçu avec état local et actions, hors ligne grisé avec la raison,
  nouveau document (modèles vierges d'ONLYOFFICE). Champ « Rechercher… » ajouté à la fenêtre principale ; pas
  d'entrée dans le menu de la barre système (ordre fixé par Ben, à lui de dire).
- **Raccourci** : Windows Ctrl Alt Espace, macOS ⌥ Espace, Linux Super Espace (réglable, conflit → suivant ou
  message). Wayland : `globalShortcut` n'est pas utilisé (sous XWayland il ne marche que si une fenêtre X11 a le
  focus) ; portail `GlobalShortcuts` par un petit programme python3-gi, sinon raccourci personnalisé GNOME créé à la
  demande (évite Super Espace, pris par « changer de source de saisie »), sinon commande `--launcher` à associer.
  `--launcher` sur l'application lancée passe la main avant toute initialisation (120 à 130 ms jusqu'au lanceur).
- **Tests** : 18 tests unitaires (`launcher.test.ts`), 5 tests Rust (+ 2 mesures ignorées), `bin/e2e launcher` :
  58 vérifications (service simulé 38, faux portail 3, faux `gsettings` 6, vrai `twake-sync` de `ui` 11 dont vraie
  coupure réseau). Captures `app/screenshots/13-lanceur-*`.
- **Non vérifié** : vrai portail (KDE, GNOME 48+), vrai GNOME (raccourci personnalisé, focus d'une fenêtre ouverte en
  arrière-plan sous Mutter), Windows (`twake-vfs` compilé seulement) et macOS ; VM non utilisées. Changement de
  raccourci quand le raccourci GNOME existe : réécrit la liaison (non rejoué en e2e).
- **Ouvert** : coût mémoire d'un moteur de rendu gardé caché (non mesuré) ; « dernier dossier ouvert » comme dossier
  par défaut des nouveaux documents faute de lire le dossier ouvert dans l'explorateur.

## 2026-12-22 — Connexion automatique des applications (P30, ADR 025) et modifications refusées (P26)

- **Connexion automatique (option A de P1, ADR 025)** : l'assistant demande la portée `*` ; cozy-stack demande alors,
  une fois, le code à 6 chiffres envoyé par e-mail, sur sa propre page dans le cadre de l'assistant (détectée :
  l'assistant affiche une explication au-dessus). Avant d'ouvrir une application sans session web dans la partition,
  ou dans le navigateur, un code de session (`POST /auth/session_code`, jeton de l'appareil) est ajouté à l'adresse ;
  une fenêtre renvoyée vers la page de connexion (session perdue) reçoit un nouveau code. Codes jamais journalisés ni
  gardés. Installations antérieures : « Autoriser… » dans Préférences › Compte (même client, la synchro continue :
  l'ancien jeton reste valable, le service reprend le nouveau à son prochain refus), proposé une fois à la première
  fenêtre d'application.
- Constaté sur la stack : le code ouvre une session (303 + cookie `sess-…`, cookie **de session**, sans durée), une
  seule fois (réutilisé : renvoi vers `/auth/login`) ; le parcours complet marche aussi sans navigateur
  (`app/tests/e2e/full-account.mjs` : inscription, mot de passe haché comme la page, code lu dans Mailpit, accord).
- **Modifications refusées (P26)** : liste dans la fenêtre principale (raison en français d'après l'erreur du service,
  « Réessayer » une ou toutes, « Annuler la modification » si `revertible`), bandeau « Voir les modifications
  refusées ». `twake-sync` gagne `ops.revert` (l'élément reprend l'état du serveur, la version locale va dans
  « Récupérés », activité `sync_reverted`, `core/src/revert.rs`) ; `twake-vfs` gagne `ops.retry` et `failed_ops` mais
  **pas** `ops.revert` (annuler suppose de modifier les fichiers Cloud Files sur le disque : non simulé, le bouton est
  masqué sous Windows).
- Tests : unitaires (codes de session, `AutoLogin`, raisons, contrat simulé) ; `bin/e2e app` (assistant avec le code
  e-mail lu dans Mailpit par un assistant côté hôte, `refused`, `reauth`, `flow`) ; `bin/e2e apps` scénario
  `autologin` ; `bin/e2e app-real` (câblage des RPC sur le vrai service).
- Impasse : provoquer un vrai refus sur l'instance `ui` par un nom refusé du serveur (retour à la ligne) : le montage
  refuse déjà ce nom (`EINVAL`), donc aucun refus possible par là ; l'annulation de chaque type est couverte par les
  tests de `twake-core`.
- Ouvert : (1) « Déconnecter cet appareil » envoie `DELETE /auth/login` sans jeton d'application : la plateforme
  refuse (401, « logout only from client-side apps »), la session web reste dans la liste des connexions du compte
  jusqu'à expiration (la partition est bien vidée) — antérieur à ce travail ; (2) une création refusée (403, 422) puis « annulée » est recréée dans
  « Récupérés » sous le même nom : si la cause est le nom, elle peut être refusée de nouveau (le bon geste est alors de
  la renommer).

## 2026-12-22 — Drives partagés : risques H1-H5, M1 et P35 corrigés (chantier P33)

Suite de l'analyse de l'ADR cozy-desktop (`analyses/adr-cozy-desktop-drives-partages.md`, état de chaque risque au
§ 6) et des décisions de Ben P33, P34, P35. Chaque risque a son scénario `EDGE-SD-NN` (`tests/core/edge.py`).

- **Données de test** : nouvelle instance `edge2` (créée avec `edge` par `bin/stack reset edge`, ou seule par
  `reset edge2`), propriétaire de drives partagés avec `edge`, **créés neufs à chaque exécution** de
  `ONLY=edge tests/core/run.sh` par `tests/core/edge_drives.py` (invitation lue dans Mailpit ; quand `edge2` connaît
  déjà l'adresse de `edge`, le courrier mène directement à l'acceptation, sans découverte) puis supprimés. Les noms
  des dossiers racines portent l'heure de l'exécution : un drive dont `edge` a été retiré n'est plus listé, donc pas
  nettoyé, et son dossier resterait en conflit de nom. Jeux `alice`, `bob`, `claire` non touchés.
- **H1** (dossier entré dans un drive sans ses fichiers) : vérifié sur la stack (le flux du drive ne donne que les
  dossiers, pour un dossier rangé par le propriétaire comme pour un passage d'un drive à l'autre) ; un dossier
  inconnu reçu d'un flux de drive est listé par la route du drive, dans la même transaction que la page.
- **H2** (ordre des flux) : suppressions des flux de drives différées (`deferred_deletes`, schéma v6) et appliquées
  après tous les flux du tour, seulement aux lignes encore attribuées au flux qui les signale ; un dossier arrivé
  par un autre flux emmène ses descendants. Décision : on ne diffère pas le flux personnel (aucun identifiant commun
  avec un drive d'un autre compte ; les drives qu'on possède sont dans ce même flux).
- **H3** (perte possible) : au retrait d'un drive, ce qui en a été sorti avant l'envoi du déplacement reste à sa
  destination comme nouvel élément (contenu en attente, sinon copie du cache) ; ce qui y avait été rangé revient à
  sa place. Un fichier sorti du drive sans contenu sur le poste ne peut pas être gardé : compté `unavailable`.
- **H4** (P34) : un flux de drive en 5xx (ou refusé mais encore listé) est sauté, le reste continue, l'état dit
  `drive_unavailable` avec le nom du drive ; seules les suppressions des autres drives du même propriétaire
  attendent. **H5** : un déplacement entre drives repris vérifie la destination avant de recommencer ; le
  planificateur ne restaure plus la source pendant ce temps (sinon : doublon). **M1** : « Projet », « Projet (2) ».
- **P35** : 403 d'un drive → opération `refused` (nouvel état, hors `pending_ops` et hors `failed_ops` : l'écran
  « modifications refusées » de l'autre chantier ne les voit pas), essai toutes les 10 min et dès que la
  découverte voit le drive redevenu inscriptible, une alerte `write_refused` par drive, RPC `drives.refused`,
  `drives.refused.send`, `drives.refused.cancel` ; conflit dans un drive en lecture seule → « Récupérés/<drive> ».
  Appli : seulement les types (`app/src/service/contract.ts`), pas d'écran (d'autres agents travaillent sur
  `app/src`).
- **Piège de test** : `FaultProxy` sait maintenant transmettre la requête puis remplacer la réponse (`forward=True`),
  pour simuler une réponse perdue après que le serveur a fait le travail (EDGE-SD-06).
- Vérifié : tests unitaires `twake-core` 88 (dont 10 nouveaux), clippy Linux et Windows (`x86_64-pc-windows-gnu`,
  `twake-core` + `twake-vfs-windows`) `-D warnings`, `cargo fmt`, `bin/test fast` ; `ONLY=edge` complet avec les
  drives : 44/46, puis `EDGE_ONLY=EDGE-SD` 9/9 après correction du test EDGE-SD-08 (il comptait les « Récupérés »
  laissés par une exécution précédente : il ne regarde plus que ce qu'il ajoute, et les supprime) ; suite
  `tests/core/run.sh` par défaut, `ONLY=drives` (27) et `ONLY=sharing` (33) sans échec. EDGE-ER-01
  échoue indépendamment de ce chantier : la stack de test (image mise à jour le 2026-12-21) accepte maintenant un nom
  de 255 octets, le 500 attendu ne vient plus (à revoir par le chantier de stabilisation des tests).
- Non fait : M3 (drives imbriqués : question de Ben toujours ouverte), M4 (mesure), M5-M6, B1-B7 ; écran de
  l'alerte P35 dans l'appli ; Windows (les drives ne sont pas branchés dans `twake-vfs-windows`).

## 2026-12-22 — Tests instables (P27), mesures Windows et suppressions (P28), trousseau de la VM Ubuntu (P13)

- **P27, quatre tests instables, cause trouvée pour chacun** (détail : `tests/catalogue.md` § 4 bis) :
  - test A.2 (`oauth.test.ts`) : le troisième faux service était arrêté par `uninstall()` avant que `/bin/sh` ait
    exécuté sa première ligne (celle qui note ses arguments). Ni ETXTBSY ni fourche de vitest : reproduit à coup sûr
    en retardant le démarrage du faux service. Chaque étape attend maintenant que le service se soit signalé ;
    `retry: 2` et pauses retirés. 10 passages + 5 de toute la suite sous charge CPU verts.
  - `apps [views]`, 200 Mo relus **vides** : vrai défaut de `twake-sync`. Le contenu d'un fichier écrit n'était
    enregistré qu'au `release` FUSE, que le noyau envoie en arrière-plan après le retour de `close()` : un autre
    processus qui l'ouvrait aussitôt lisait l'ancien contenu. Enregistrement au `flush` (synchrone avec `close()`).
    Nouvelle vérification dans le groupe `write` du cœur : ancien binaire 5/5 relus vides, nouveau 5/5 identiques.
  - `office [switch]`, « k0 → k1 → k1 » : erreur du test. Quand l'éditeur ne s'ouvre pas à temps juste après l'envoi,
    l'application redemande la configuration et reçoit la même nouvelle clé ; le test compare maintenant avec la clé
    de la session coupée.
  - EDGE-ER-01 (signalé en cours de route) : la stack reconstruite accepte les noms de 255 octets, plus de HTTP 500.
    Le refus est maintenant injecté par le `FaultProxy` d'`edge.py` (comme ER-02/03), mêmes vérifications.
  - Stabilité : 6 passages `bin/e2e office ONLY=switch,div`, 5 `bin/e2e apps` complets, 3 `EDGE_ONLY=EDGE-ER`, tous
    verts. Aucun passage n'a refait le cas « nouvelle tentative d'ouverture » de l'éditeur : la correction du test
    `[switch]` est fondée sur le journal du passage en échec du 2026-12-17.
- **P28, mesures Windows** (`tests/perf/windows.sh` étendu, `mesures-performances.md` § « Windows ») : sur `large`,
  (c) **69,9 s** (seuil 30 s), (d) **19,6 s** (seuil 2 s) ; arbre local identique au serveur après (c). Cause :
  chaque cycle de `twake-vfs` parcourt tout le dossier Cloud Files (≈ 20 s pour 115 000 éléments : ouverture de
  chaque fichier + deux lectures SQLite), y compris quand seul le serveur a changé, et ses propres écritures
  relancent un parcours. Pistes notées (parcours incrémental à partir des chemins de `ReadDirectoryChangesW`,
  identification par l'identifiant NTFS) ; **non commencées** : changement de fond du moteur, à décider.
- **P28, délai de 3 s des suppressions** : corrigé autrement que par `NOTIFY_DELETE` (qui bloque la suppression
  jusqu'à la réponse du service). Le moteur retient les chemins que `ReadDirectoryChangesW` signale supprimés ou
  sortis du dossier (corbeille de Windows comprise) ; un élément absent ainsi signalé part à la corbeille Twake au
  premier parcours, dès 300 ms. Le délai de 3 s reste pour une absence non signalée. Sur `winui` : 3,62 s → **0,49 s** ;
  les enregistrements d'éditeur restent des nouvelles versions. Sur `large`, il reste le parcours (≈ 25 s).
- **P13** : trousseau « login » de la VM Ubuntu à mot de passe vide (`tdesk-session-setup`, appliqué par
  `bin/vm rdp-setup ubuntu`, intégré à l'image par cloud-init). Deux redémarrages de la VM depuis l'intérieur : pas de
  demande de mot de passe, trousseau déverrouillé, compte de l'application lu dans le Secret Service, `twake-sync`
  actif. Fedora (oo7) garde le mot de passe de l'utilisateur (pas de demande constatée, mot de passe vide non essayé).
- Pièges : pendant qu'il se désinscrit, un dossier Cloud Files de 115 000 éléments reste plusieurs minutes
  inutilisable ; un `windows.sh` lancé juste après échoue (« accès refusé »). Une fois, le service de l'application
  installée s'est arrêté juste après son démarrage et l'application ne l'a pas relancé (cause non trouvée) :
  application relancée à la main.

## 2026-12-22 — Accueil = home web, aussi hors ligne (P37) ; lanceur (P41-P43) ; déconnexion (P47)

Décisions de Ben du point d'étape (§ 3 et § 4 P37, § 5 P41-P43, § 6 P47). Détail : `applications-pwa.md`
§ 9 sexies, `app/README.md`, note de l'ADR 025.

- **P37, Accueil** : la fenêtre de l'application `home` (titre « Accueil — domaine ») s'ouvre par « Ouvrir Twake »
  (nouvelle entrée du menu de l'icône, **avant** « Ouvrir Twake Desktop », rien d'autre déplacé) et à l'activation de
  l'application (relance sans argument, démarrage par l'utilisateur, Dock macOS). La fenêtre principale reste
  « Ouvrir Twake Desktop » et Fenêtre › Twake Desktop NG. Choix : la même `AppWindow` que les autres applications
  (pas une fenêtre à part), donc connexion par code de session (ADR 025) et liens identiques.
- **Accueil hors ligne, lecture seule** : nouveau `app/src/apps/app-offline.ts` (`KeptApp`), branché dans
  l'interception de `windows.ts` pour les applications de `KEPT_APPS` (`home` seulement). Pourquoi pas `DriveOffline` :
  la home n'a besoin que des dernières réponses (pas d'arborescence, pas d'écriture), une classe de 100 lignes suffit
  et ne touche pas au code de Drive (modifié en parallèle par un autre chantier). Le propriétaire d'une requête vers
  l'espace est maintenant déduit de son `initiatorOrigin` pour toute application (avant : Drive seulement). Jeton
  retiré des pages et des réponses JSON gardées ; `/auth`, `/realtime`, `/apps/:slug/open`, téléchargements jamais
  gardés. Écritures hors ligne → 503 « disponible au retour du réseau » + bandeau. Pas de préchargement (vue en ligne
  à chaque ouverture).
- **P41** : « Rechercher… » juste après « Ouvrir Twake Desktop » (menu Linux et menu du clic droit Windows/macOS),
  ouvre le lanceur.
- **P42** : sous GNOME, Ctrl Alt Espace par défaut (`defaultShortcut`/`shortcutCandidates` reçoivent
  `XDG_CURRENT_DESKTOP`, Préférences › Lanceur affiche le défaut de la session). GNOME Wayland sans portail : une
  notification propose de créer le raccourci GNOME à la fin de l'assistant, ou une fois au premier démarrage d'une
  installation existante (`launcherGnomeOffered`) ; clic → raccourci créé, seconde notification de confirmation.
- **P43** : rien à changer (comportement de la v1). Vérifié et ajouté à `bin/e2e launcher` : document créé dans le
  dernier dossier ouvert depuis le lanceur ; Tab part de ce dossier, ⌫ remonte, ↵ crée dans le dossier choisi.
- **P47** : cause confirmée dans cozy-stack (`AllowLogout` = jeton d'application web exigé ; le `DELETE /auth/login`
  du processus principal recevait 401). La requête part maintenant d'une page Twake de la partition, dans un monde
  isolé (fenêtre d'application ouverte, sinon fenêtre cachée de l'Accueil), jeton lu dans `data-cozy`. Le crochet de
  test `expireSession` faisait déjà ce geste dans le monde de la page : c'est ce qui a donné la piste.
- **Vérifié** (conteneur `tdesk-e2e`, `flock`) : unitaires 144/144 (dont `app-offline.test.ts`, menu, raccourci
  GNOME) ; `bin/e2e apps` complet 118/118 (nouveaux scénarios `home` : menu, activation, copies sans jeton, vraie
  coupure, rechargement et démarrage hors ligne, écriture refusée, tuile Store → « a besoin du réseau », retour du
  réseau ; `logout` : session disparue de `GET /settings/sessions`, 61 → 60) ; `bin/e2e launcher` complet 64/64 (P42
  avec le faux `gsettings`, P43) ; `bin/e2e app` complet : 124/125 au premier passage (attente du menu du clic droit
  du panneau à mettre à jour, corrigée puis `ONLY=panel` vert ; la suite `wizard` vérifie la fin de la session web de l'assistant sur `ui`,
  et le clic D-Bus « Rechercher… »). Mesures : Accueil 34 à 44 réponses gardées, 8 Mo ; déconnexion 0,6 à 0,7 s de
  plus.
- **Non vérifié** : vrai GNOME (notification de P42 et son clic : crochet de test seulement), Windows et macOS
  (activation, Dock, panneau : le pied du panneau n'a pas encore « Ouvrir Twake » ni « Rechercher… »), home de
  twake.app (vérifié avec celle de la stack de test).
- **Questions ouvertes** : libellés « Ouvrir Twake » / « Ouvrir Twake Desktop » côte à côte (renommer le second en
  « État de la synchronisation » ?) ; ajouter l'Accueil au pied du panneau Windows/macOS ; démarrage par l'utilisateur :
  Accueil (fait) plutôt que fenêtre principale ?

## 2026-12-22 — Fiches de partage en local (P6 b), refus des drives dans l'appli (P48), drive injoignable en orange (P49), changements emportés par un drive retiré (P51)

- **Découverte qui change le plan annoncé à Ben (§ 9 du point d'étape)** : `io.cozy.sharings` est un doctype
  **réservé** de cozy-stack (`model/permission/doctype.go`) : l'API de données le refuse en lecture
  (`GET /data/io.cozy.sharings/_changes`, `_all_docs`, `/:id` → 403 « reserved doctype io.cozy.sharings unreadable »,
  quel que soit le jeton ; vérifié sur la stack). Pas de flux des changements avec position gardée pour ce doctype.
  Retenu : la route **`GET /sharings/doctype/io.cozy.files?shared_docs=false`** (celle de Drive), qui donne tous les
  partages de fichiers et de drives des deux côtés, avec membres, règles et droits, et ne demande que la lecture de
  `io.cozy.files` (donc aussi pour les installations antérieures à l'ADR 025). Incrémental par comparaison des
  révisions (`meta.rev`) : rien n'est écrit si rien n'a changé. Le temps réel `io.cozy.sharings`, lui, est permis
  (avec la portée `*` ou `io.cozy.sharings`) et sert de déclencheur.
- **Miroir générique** (`twake-core/src/mirror.rs`, schéma v7 : `mirror_docs`, `mirror_state`, vue SQL `sharings`) :
  doctype + source + sélecteur (sous-ensemble de Mango). Deux sources : flux `/data/:doctype/_changes` avec `seq`
  gardée (testé contre un faux serveur ; pour les doctypes lisibles, piste « applications Twake en local ») et routes
  de liste comparées par révision (les doctypes réservés). Refus 403 : documents gardés, état `forbidden`.
- **Synchro** : la découverte des partages lit le miroir (une requête au lieu de deux, `/sharings/drives` n'est plus
  lu) ; un événement temps réel sur les partages la relance au cycle suivant. Un drive passé en **lecture seule** est
  vu sans écriture refusée (**0,2 s** mesuré, EDGE-SD-09) : écritures refusées dans le montage, modifications en
  attente retenues `refused` sans requête (P35), `drive_read_only`. `realtime::run_with` : un abonnement refusé
  (jeton de portée réduite) est abandonné au lieu de faire reconnecter en boucle (EDGE-SD-10).
- **Fenêtre Drive hors ligne** : « Partagés avec moi / par moi », `/sharings/drives` et `/sharings/:id` servis depuis
  `sharings.list` / `sharings.get` ; copie gardée en ligne en repli.
- **P48** : l'écran « Modifications refusées » montre aussi les refus d'un drive, un groupe par drive, « Envoyer
  maintenant » / « Annuler » (avec confirmation) ; en-tête orange quand il n'y a que ceux-là.
- **P49** : nouvel état `warning` du service (`warning_kind: drive_unavailable`) quand seul un drive illisible attend ;
  les modifications de ce drive ne comptent pas pour le reste ; appli : pastille et en-tête orange, « Drive partagé
  injoignable · Le reste est à jour ».
- **P51** : activité `drive_changes_dropped` (dossiers créés, renommages `de → à`) écrite avant `share_removed`
  quand un drive retiré emporte des changements faits hors ligne ; texte français dans l'appli.
- Vérifié : Rust 111 tests (dont `mirror::tests`, `sharings::tests`, `recovery::tests::read_only_drive_holds_its_pending_changes`,
  `removed_drive_names_the_dropped_folders_and_renames`), clippy sans avertissement, `twake-vfs-windows` compile
  (`x86_64-pc-windows-gnu`) ; `ONLY=edge EDGE_ONLY=EDGE-SD` : **12/12** (SD-05 mis à jour pour P49, SD-09/10/11
  nouveaux) ; appli : 145 tests unitaires, `tsc`, `bin/e2e app` **124/124** (groupe `refused` étendu : refus d'un drive
  regroupé, en-tête orange, « Annuler », « Envoyer maintenant », drive injoignable en orange ; captures
  `10-principale-refus-drive.png`, `10-principale-drive-injoignable.png`).
- `bin/e2e apps` complet : 99/100, seul échec la nouvelle vérification « Avec moi » à cause de l'avatar du membre du
  partage créé après la visite (jamais vu en ligne : 503 hors ligne, Drive montre les initiales ; affichage identique
  à l'affichage en ligne) : vérification corrigée (avatars exclus), puis `ONLY=online,views,back` : les deux
  vérifications Partages vertes ; « Par moi » hors ligne montre le dossier partagé **après** la visite (gardé par le
  service en 59 s : compte de portée réduite, relecture toutes les minutes). Les deux échecs `[back]` de ce passage
  partiel viennent de l'absence des scénarios `offline`/`writes` dont il dépend (verts dans le passage complet).
- Windows : pas de partages ni de drives dans `twake-vfs` ; à ajouter (méthodes et appels listés dans
  `core/README.md` « Miroir de doctypes »). Sans eux, la fenêtre Drive garde la dernière liste vue en ligne.
- Limites : un partage reçu pendant la coupure n'apparaît qu'au retour du réseau ; la liste des documents partagés
  (`shared_docs=true`) et les liens publics ne sont pas gardés par le service.

## 2026-12-22 — Moteur Windows revu pour les grands arbres (P52), « Annuler la modification » sous Windows (P46), surveillance du service

- **P52** (`core/crates/twake-vfs-windows`) : le moteur ne parcourt plus tout le dossier Cloud Files à chaque cycle.
  Il ne regarde que les chemins signalés par `ReadDirectoryChangesW` (tampon 1 Mio ; un dossier apparu ou déplacé est
  parcouru avec son contenu) ; le parcours complet reste au démarrage, après un débordement du tampon et toutes les
  30 min. Ce parcours liste chaque dossier en un appel (identifiants NTFS, dates, tailles) et n'ouvre une entrée que si
  son **empreinte** (identifiant NTFS, création, écriture, taille ; nouvelles colonnes `stamp`, `fid` de `vfs.db`)
  diffère de celle relevée quand elle était synchronisée. Un réveil par le serveur ne regarde plus le disque ; le moteur
  relève l'empreinte de ce qu'il écrit. Les changements distants sont appliqués de façon incrémentale (`local_seq`
  de `twake.db` > `applied_seq` gardé dans `vfs.db`), tout l'arbre au premier lancement, après resynchronisation ou
  résolution de conflit, au-delà de 3 000 nœuds et avec le parcours périodique. Avant une mise à la corbeille,
  l'identifiant NTFS de l'élément disparu est cherché (`OpenFileById`) : encore dans le dossier, c'est un déplacement.
  Un dossier illisible n'est plus pris pour vidé (avant : tout son contenu serait parti à la corbeille). Aucune
  modification de `twake-core`.
- Mesures sur `large` (115 500 éléments, VM, `tests/perf/windows.sh`) : (a) 52 → **39,6 s**, (b) **4,0 s** (l'ancienne
  mesure de 0,7 s lisait le `status.json` du lancement précédent : script corrigé), (c) 69,9 → **22,9 s** (arbre local
  identique au serveur), (d) 19,6 → **0,34 s** ; suppression locale 25 → 0,63 s. Tous les seuils tenus.
  `mesures-performances.md` § « Windows : moteur revu ».
- Trouvé en mesurant : déplacements et suppressions de dossiers par le serveur qui relisaient toute la table de
  `vfs.db` (16 s sur (c)) → index ; compte des éléments (0,5 s) au plus toutes les 30 s ; **bug** : un fichier mis à la
  corbeille sur le serveur juste après un renommage était gardé comme « modifié localement » puis renvoyé comme nouveau
  fichier (l'antivirus le relisait : état « synchronisé » perdu un instant) → supprimé aussi quand son empreinte n'a pas
  changé. `server_changes.py` évite les noms allongés par les passages précédents (refus 422 du serveur).
- **P46** : `ops.revert` dans `twake-vfs` (même code que Linux, `twake_core::revert`), `revertible` dans `ops.list` ;
  le moteur réécrit le disque (nom et place rendus, version locale abandonnée retirée puis fichier fantôme du serveur
  reposé, éléments de « Récupérés » écrits depuis le contenu de leur envoi). Nouveau scénario `revert` de
  `vm-windows.mjs` : renommage et création refusés (noms de 400 octets, acceptés par NTFS, refusés par le serveur)
  → **15/15**. Pas provoqués dans la VM : refus d'une nouvelle version, d'une restauration.
- **Service arrêté ~1 s après son lancement (P52 § 8)** : cause probable, non reproduite : `twake-vfs run` qui échoue au
  démarrage (enregistrement de la racine pendant qu'une racine de 115 000 éléments se désinscrit encore, ou deuxième
  instance) ; l'erreur n'allait que sur la sortie d'erreur, jetée par l'application. Maintenant écrite dans le journal
  du service, et l'application **surveille** le service (toutes les 10 s : il répond, ou un `twake-vfs.exe` de
  l'utilisateur tourne encore ; sinon relancé aussitôt, puis après 2 s, 4 s… 5 min au plus). Vérifié dans la VM :
  service tué, relancé par l'application en 8,7 s.
- Vérifié : `cargo fmt`, clippy `-D warnings` (Linux ; Windows GNU `twake-core` + `twake-vfs-windows` comme la CI),
  `cargo test` Linux (111), tests unitaires Windows dans la VM (`twake-vfs` 6, `twake-core` 99) ; appli : `tsc`, Vitest
  (dont 2 nouveaux sur la surveillance) ; `vm-windows.mjs` complet après fusion de `main` : **137 ok, 6 échecs**, tous
  dans `crash` : la boîte « Récupérer » ne peut pas être cliquée (`SendWait` : accès refusé) parce que la session de
  `tdesk` dans la VM est **déconnectée et verrouillée** (`query user` : « Déco », `LogonUI` actif) ; rien côté service
  (le même scénario passait le 2026-12-17). À refaire après une reconnexion RDP à la session.
- Limites : changements faits service arrêté = parcours complet du démarrage (pas de journal USN) ; première version
  de `vfs.db` sans empreintes : premier parcours ≈ 20 s sur `large`, une fois ; un chemin court (8.3) signalé par le
  système attend le parcours périodique.

## 2026-12-23 — Drives imbriqués (P50, ADR 027), « Synchronisation et activité » (P53), Accueil et « Rechercher… » dans le panneau (P54), Accueil préchargé (P56)

- **P50 — drives imbriqués, une seule représentation** (décision de Ben, ADR 027, `twake-core/src/nested.rs`) : un drive
  dont la racine est dans un autre drive dont on est membre, ou dans un dossier partagé avec nous, n'est montré qu'à
  cet endroit. Son flux n'est pas lu ; ses lignes restent celles de l'endroit englobant (une ligne par identifiant,
  un seul téléchargement) ; les écritures passent par les routes du drive englobant, que cozy-stack autorise d'après
  les droits effectifs (un drive intérieur modifiable reste modifiable dans un drive englobant en lecture seule).
  - Reconnaissance sans requête : la racine arrive par le flux d'un autre drive ; ou, pour un dossier partagé, un de
    ses dossiers a pour identifiant le `XorID` de la racine du drive (clé du partage non donnée par l'API, mais la
    seconde moitié de l'identifiant doit concorder avec la clé que donne la première : une chance sur 2^64). Vérifié
    contre la vraie stack (EDGE-SD-13). Les lignes déjà lues du drive sont alors retirées, sauf modification locale.
  - « Drives partagés » : **lien symbolique relatif** au nom du drive (Nautilus le suit ; un `.desktop` aurait demandé
    une confirmation et ne s'ouvre pas comme un dossier). Synthétisé par le montage depuis la table `drive_links`
    (schéma v8) : jamais une ligne, jamais envoyé, `EACCES` pour le supprimer ou le renommer ; RPC `drives.links`
    (lecture seule). Windows : `twake-vfs` n'a pas encore les drives partagés ; à faire alors, des raccourcis `.lnk`
    hors synchronisation (pas de lien symbolique : privilège requis ; jonction : point d'analyse étranger dans la racine
    Cloud Files), détaillé dans l'ADR 027 ; macOS : élément lien symbolique du File Provider.
  - Fin de l'imbrication (drive englobant quitté, racine sortie par le propriétaire) : le sous-arbre est **rendu** au
    drive intérieur (mêmes lignes, inodes, cache, épinglages), son flux reprend où il s'était arrêté.
  - Vérifié : `nested::tests` (9 tests unitaires : les deux ordres de lecture des flux, droits, racine sortie, drive
    englobant ou intérieur quitté, dossier partagé avec et sans modification locale, noms) ; Rust : fmt, clippy
    `-D warnings` Linux et Windows (`twake-core`, `twake-vfs-windows`), 120 tests ; **EDGE-SD-12** (26 vérifications :
    lien, un seul contenu en cache, même inode par les deux chemins, modification par le lien, déplacement vers le
    drive englobant, lien absent du serveur et non supprimable, puis drive englobant quitté : même inode, toujours
    épinglé, local == serveur) et **EDGE-SD-13** (7) ; `edge_drives.py` crée aussi un drive dans un drive et un
    dossier partagé (accepté par le formulaire d'autorisation d'`edge`) contenant un drive.
  - Suite complète `ONLY=edge` : **50/51**. Seul échec EDGE-TR-02 (1 000 fichiers) : un fichier créé à la milliseconde
    où le `mkdir` de son dossier aboutissait est resté en attente jusqu'au réveil suivant du service (Drive personnel,
    aucun drive en jeu) ; relancé seul : vert (14,5 s). Course préexistante probable, non corrigée, à surveiller.
  - Limites : au tout premier démarrage, un drive intérieur peut apparaître quelques secondes sous « Drives partagés »
    avant la lecture du flux englobant (métadonnées seulement) ; un drive dans un dossier partagé suit les droits du
    partage du dossier ; non testé : drive intérieur modifiable dans un englobant en lecture seule contre la stack
    (seulement en test unitaire), racine sortie du drive englobant par le propriétaire (seulement en test unitaire).
- **P53** : l'entrée « Ouvrir Twake Desktop » du menu de l'icône devient « **Synchronisation et activité** » (même
  place, après « Ouvrir Twake ») ; même libellé dans le menu du clic droit, le lanceur et le bouton final de
  l'assistant. Vérifié : `bin/e2e app` (132/132).
- **P54** : le panneau Windows/macOS a en bas une ligne « **Accueil** » | « **Rechercher…** » au-dessus des boutons
  Synchronisation, Préférences, Répertoires synchronisés, pause, Twake web (maquette mise à jour). Vérifié sous Linux,
  panneau forcé : textes, « Rechercher… » ouvre le lanceur, « Accueil » ouvre la fenêtre home. Pas vu sous Windows ni
  macOS.
- **P56** : l'**Accueil est préchargé en arrière-plan comme Drive** (`prefetchApps` : Drive puis Accueil ; paquet de
  la version de home depuis le registre et visite cachée, seulement quand la version change). Vérifié (`bin/e2e apps`,
  `ONLY=home`, profil vide, vraie coupure) : 8,7 s, 27 fichiers, 9,1 Mo, aucune fenêtre affichée ; second appel
  29 ms ; aucune copie avec un jeton ; démarrage hors ligne : l'Accueil s'affiche sans avoir jamais été ouvert en
  ligne, aucun fichier manquant. Non vérifié : changement de version de home, Windows, macOS, home de twake.app.
  Environ 8 Mo des 17 Mo gardés sont les fichiers du paquet stockés une seconde fois (demandés avec un numéro de
  version) : non corrigé.
- Tests de l'appli : 150 tests unitaires, `tsc` ; `bin/e2e app` 132/132 ; `bin/e2e apps` complet 125/126 (seul échec :
  « Rechercher… » du menu de l'icône, P41 : lanceur affiché puis masqué à la perte du focus 5 ms après ; vert au
  passage précédent, chemin non modifié).
- Questions pour Ben : disposition du panneau (ligne Accueil | Rechercher… au-dessus des icônes, bouton raccourci en
  « Synchronisation ») ; bouton final de l'assistant « Synchronisation et activité » ; visite cachée de l'Accueil en
  arrière-plan (9 s, 17 Mo, seulement au changement de version) ; nom du lien d'un drive imbriqué (le nom du drive,
  sans suffixe) et choix du `.lnk` pour Windows.

## 2026-12-23 — EDGE-TR-02 : fichier orphelin quand son dossier vient d'être créé sur le serveur (BUG-EDGE-8)

- **Symptôme** : EDGE-TR-02 (1 000 fichiers écrits dans un dossier neuf, puis `rm -r`) échouait en suite complète
  `ONLY=edge` (envoi « non terminé » après 300 s, `rm -r` non terminé après 120 s), vert relancé seul.
- **Cause** (journal du service du passage en échec) : 999 fichiers envoyés en 16 s, `pending=1` ensuite pour toujours,
  y compris après de nombreux réveils du service. Ce n'était donc **pas** un réveil manquant. Le fichier `f0917.txt` a
  été créé 0,7 ms après la fin du `mkdir` de son dossier : le montage (FUSE) lit l'identifiant du dossier parent,
  encore temporaire (`tmp-…`), puis écrit le fichier avec ; entre les deux, le moteur (autre connexion SQLite) a
  remplacé cet identifiant par celui du serveur et rattaché les enfants déjà présents. Le fichier gardait un parent
  qui n'existe plus : invisible dans le montage, absent du serveur, envoi différé à chaque cycle (« dossier pas encore
  créé »). La comparaison local == serveur ne le voyait pas (999 fichiers + le dossier des deux côtés) ; le `rm -r`
  non plus. Un fichier de l'utilisateur perdu de vue : gravité haute. La place de TR-02 dans la suite ne jouait que
  sur le minutage (course de l'ordre de la milliseconde).
- **Correction** (`store.rs`, `planner.rs`) : les anciens identifiants de dossiers sont gardés une heure (table
  `id_aliases`, schéma v9, écrite quand un dossier change d'identifiant : `adopt_remote`, `recreate_as_new`) ;
  création de fichier (désormais une seule transaction), de dossier, déplacement, recherche d'un enfant et listage d'un
  identifiant temporaire suivent l'identifiant actuel **dans leur transaction**. Couvre aussi `twake-vfs` (Windows),
  qui appelle les mêmes fonctions. Choix : correction dans la base plutôt que dans chaque appel du montage (le montage
  et le moteur Windows passent des identifiants lus plus tôt, partout).
- **Tests** : `store.rs::creation_with_the_former_id_of_its_folder_lands_in_the_folder` (deux connexions, comme le
  montage et le moteur) et `ops.rs::file_created_while_its_folder_is_being_created_is_uploaded` (bout à bout avec le
  faux serveur) ; les deux échouent sans la correction (ligne orpheline ; envoi `deferred` = 1). EDGE-TR-02 compte aussi
  les fichiers listés dans le montage.
- **Vérifié** : Rust fmt, clippy `-D warnings` Linux et Windows (`twake-core`, `twake-vfs-windows`), 122 tests
  `twake-core` ; EDGE-TR-02 seul 5 fois vert (envoi 14,3-16,5 s, `rm -r` 2,5-2,8 s) ; deux suites complètes `ONLY=edge`
  **51/51** (TR-02 : envoi 17,3 et 17,1 s).
- **Débit** : 1 000 petits fichiers en 14-17 s, soit 60-70 fichiers/s (4 envois en parallèle, un POST par fichier,
  ≈ 60 ms chacun sur la stack de test) : loin de la limite de 300 s du test ; pas de lenteur à corriger.
- Non vérifié : la course elle-même en conditions réelles (fenêtre trop étroite pour la reproduire à la demande dans
  le montage ; reproduite de façon déterministe par les tests unitaires) ; sous Windows, seulement compilé.

## 2026-12-23 — Icônes de fichiers de Twake Drive NG dans l'interface

Demande de Ben : les mêmes icônes de fichiers que Twake Drive NG.
- **Source** : `@linagora/twake-icons` passé de ^3.4.0 à ^3.5.0 (version de Twake Drive NG ; `pnpm install`,
  verrou mis à jour, cozy-ui suit la même version). Comme Drive NG : `getFileTypeIcon(nom, mime)` pour un fichier
  (type MIME d'abord, sinon l'extension : texte, tableur, présentation, PDF, image, vidéo, audio, archive, code,
  fichier générique), `FileTypeFolder` pour un dossier, rendus par `Icon`.
- **Une seule aide** : `app/src/renderer/fileIcon.tsx` (`fileTypeIcon`, `FileIcon` dans une case `.fi` de largeur
  fixe). Elle remplace les pastilles colorées « W / X / P / PDF / IMG » (`FileBadge`) et les dossiers `Folder`
  teintés selon l'OS (bleu, jaune sous Windows dans le lanceur).
- **Endroits** : lignes d'activité, en attente et conflits (fenêtre principale, fenêtre Activité, panneau
  Windows/macOS), liste et écran des conflits (aperçus des deux versions en 48 px), modifications refusées (un drive
  partagé refusé prend `FileTypeSharedDrive`), Préférences › Cache (plus gros fichiers), arborescence hors ligne
  (Préférences et assistant), résultats et aperçu du lanceur (fichiers, dossiers, « Nouveau document »). Les événements
  de l'application (pause, reprise…) gardent le logo Twake ; les icônes d'action (Ouvrir, Afficher dans…) ne changent pas.
- **Tailles** : 22 px dans les listes (Drive NG : 18-22), 20 px dans l'arborescence, 32 px en tête de l'aperçu du
  lanceur, 48 px dans les aperçus de conflit.
- **Hors périmètre, à noter** : icônes du système (emblèmes de Nautilus, Explorateur Windows) inchangées. Sous Linux,
  les icônes des types MIME viennent du thème d'icônes du bureau, partagé par toutes les applications : y mettre
  celles de Twake serait intrusif, à ne pas faire. Sous Windows, nos associations `.docx/.xlsx/.pptx` (NSIS, sans
  `icon`) montrent l'icône de l'application quand Twake Desktop NG est l'application par défaut : leur donner les
  icônes Texte / Tableur / Présentation de ce jeu (converties en `.ico`) aurait du sens, comme plus tard les
  `CFBundleDocumentTypes` sous macOS.

## 2026-12-23 — Dépôt prêt pour des contributeurs extérieurs

Demande de Ben : « mettre le dépôt dans un état où un tiers peut contribuer : documentation, tests, vérifications ».

- **Points d'entrée** : `README.md` refait (résumé en anglais en tête, statut, schéma d'architecture, organisation,
  démarrage rapide avec le service simulé ou un vrai compte), `CONTRIBUTING.md` (flux fork / branche / PR, style,
  pyramide de tests et `bin/test`, règle « bogue corrigé = test de non-régression », ce que vérifie la CI, ADR,
  stack de test à soi, ce qui est réservé au mainteneur), `SECURITY.md` (signalement privé par GitHub),
  `THIRD_PARTY_NOTICES.md` (x2t-wasm AGPL modifié, polices, modèles ONLYOFFICE, dépendances), modèles de tickets et
  de PR (`.github/`), `prototypes/README.md` (historique, plus maintenu), `.nvmrc` (Node 24).
- **Stack de test hors du serveur** : le domaine était codé en dur et `compose.yml` exigeait le réseau de dev-hub et
  `~/dev/twake-drive-ng`. Désormais `TDESK_STACK_DOMAIN` (défaut inchangé, retenu dans `stack.env` s'il est donné à
  `init`) pour `bin/stack`, `cozy.yml` (URL d'OnlyOffice), les jeux de données, `tests/core`, `bin/e2e` ;
  `compose.dev-hub.yml` (réseau dev-hub, montage de twake-drive-ng) ajouté seulement si le réseau existe ;
  `TDESK_STACK_COMPOSE` pour un proxy à soi (`compose.local.example.yml`). Sur ce serveur, la configuration rendue
  est identique, à une variable près (`TDESK_STACK_DOMAIN` du service `stack`) : **le prochain `bin/stack up`
  recrée le conteneur `stack`** (quelques secondes, données dans les volumes). Choix : garder les adresses publiques
  en HTTPS (comme un vrai client) plutôt qu'un mode HTTP local, qui aurait demandé de changer le produit.
- **CI** : nouvelle tâche `rust` (fmt, clippy, tests Linux : il n'y avait que le clippy Windows), `lint` passe par
  `bin/test lint` (qui couvre maintenant tous les scripts shell propres et le YAML), Node pris dans `.nvmrc`.
  `bin/test` : suite `rust-fmt`, `--locked`, image `tdesk-rust` construite si absente (clone neuf).
- **Vérifié** : clone neuf dans des conteneurs propres (node:24 et image construite depuis `infra/rust`, store pnpm
  et registre cargo par défaut, sans `~/.config/tdesk`) : `pnpm install --frozen-lockfile`, `tsc`, Vitest
  (152 tests), build, `cargo fmt --check`, clippy `-D warnings`, `cargo test` (122), shellcheck : tout vert, avant
  et après les changements. `tests/core/run.sh` en lecture seule (alice) depuis la branche : 19/19 (non-régression du
  paramétrage). `ONLY=tray,panel,prefs,conflicts bin/e2e app` depuis le clone neuf, avec un `HOME` vide (aucun
  secret) : 54/54. Recherche de secrets dans tout l'historique (gitleaks, 262 commits) : aucun. Plus gros fichier
  suivi : 470 Ko (capture).
- **Non vérifié** : une stack de test complète sur une autre machine (domaine et certificat à soi) ; les gabarits
  GitHub (rendu après publication).
- **Pour Ben** (réglages GitHub, non faits) : activer le signalement privé de vulnérabilités (désactivé aujourd'hui),
  protéger `main`, activer Dependabot ; détail dans le rapport de la session.

## 2026-12-23 — Organisation en chantiers, `main` protégée

Décision de Ben : un chantier = une session = une branche `stream/<nom>` = un worktree (`~/dev/twake-desktop-wt/<nom>`), fusion par pull request quand la CI est verte, par la session elle-même (décision A ; sécurité et chiffrement relus par Ben). Outil `bin/stream` (new, list, vm reserve/release/status, pr, merge, done) ; procédure `docs/organisation.md` ; un fichier de décisions par chantier (`docs/points/<nom>.md`, modèle `_modele.md`), `point-d-etape.md` devient l'index ; l'ancien fichier part en historique (`points/session-principale-2026-12.md`). `CLAUDE.md` mis à jour (statut, règles). Réglages GitHub (Ben, oui) : protection de `main`, signalement privé de vulnérabilités, Dependabot, suppression des branches fusionnées, étiquettes `bogue` et `demande`.

## 2026-12-23 — Spécification « applications Twake hors ligne »

À la demande de Ben (toutes les applications Twake ouvrables en fenêtres, avec du hors ligne de bout en bout pour celles de la stack Cozy) : `docs/specs/applications-hors-ligne.md`. État réel au 2026-12-23 : toutes les applications installées s'ouvrent en fenêtres connectées, mais seules Drive (lecture et écritures) et l'Accueil (lecture seule) marchent hors ligne. Proposition : réplication fidèle CouchDB des doctypes par le service (routes de réplication de cozy-stack), serveur de données local dans la couche d'interception (lecture, `_find` Mango, écritures en file, conflits), doctypes réservés et routes dédiées en copies gardées. Trois chantiers à lancer en parallèle : index plein texte, coffre chiffré, applications hors ligne.

## 2026-12-23 — Chantier « apps-hors-ligne », étape 1 : inventaire

Chantier démarré (`bin/stream new apps-hors-ligne`). Espace de test dédié `apps` ajouté à `bin/stack` (`reset apps` : Notes, Contacts, Photos, Pass, Store en plus de Drive, Paramètres, Accueil ; jeu `small`). Inventaire dans `docs/analyses/applications-hors-ligne-inventaire.md` : manifestes des 19 applications web du registre, captures du trafic réel de 8 applications (`tests/stack/apps-traffic.mjs`, jetons masqués ; synthèse `tests/stack/apps-traffic-summary.py`), essais des routes de réplication de cozy-stack avec un jeton OAuth.

- **Constats** : trois familles d'applications (données `/data` : Contacts, Photos en partie, Paramètres ; routes dédiées : Notes par `/notes` et ses steps ProseMirror, Pass par `/bitwarden`, Store par `/registry` ; coquilles de services externes : Mail, Chat, Agenda, Visio…). Contacts est le cas d'école (tout par `/data`, `_find` simples). Le serveur local devra reproduire les 404 (doctype jamais écrit) et 403 (hors manifeste) de la stack, que les applications attendent.
- **Piège de la réplication fidèle** (vérifié) : `_bulk_docs new_edits=false` est accepté et crée une branche concurrente, mais la stack ne montre jamais `_conflicts` aux applications et la gagnante est celle de la règle CouchDB : une écriture hors ligne pourrait écraser sans bruit une modification faite en ligne, et supprimer la gagnante fait revenir la perdante. D'où la recommandation (Q2) : réplication fidèle pour tirer, envoi par `PUT` avec `_rev` (409 = conflit détecté chez nous). Pas de `feed=longpoll` sur `_changes` : réveil par `/realtime` ou interrogation.
- **Dead ends** : Pass non capturé au-delà de l'accueil (activer le coffre impose de changer le mot de passe de l'espace de test) ; Banques et Mes papiers absents du registre public.
- 9 questions pour Ben dans `docs/points/apps-hors-ligne.md` (les 5 de la spécification + Notes en écriture, Pass, coquilles, métadonnées des photos).

## 2026-12-23 — Index plein texte : comparatif des moteurs, tantivy retenu (ADR 028)

Chantier `index-plein-texte` ouvert (worktree, PR #5). Prototype jetable `prototypes/index-engines/` : tantivy 0.27 contre SQLite FTS5 sur un même corpus synthétique (paragraphes des docs françaises du dépôt et anglaises de cozy-stack). À 100 000 documents (691 Mo de texte) : requêtes avec extraits p50 / p95 11 / 27 ms (tantivy) contre 35 / 59 ms (FTS5), indexation 40 contre 9 Mo/s. Impasse évitée : plier les accents **après** la racinisation (ordre naturel de la chaîne de tantivy) fait rater « electricite » tapé sans accent ; on plie avant. Le préfixe `mot*` n'est pas compris par l'analyseur de requêtes de tantivy : requête sur le dictionnaire des termes construite à la main. Taille : 26 % du texte sans le texte stocké, 61 % avec (extraits) : question Q1 à Ben. Questions Q1-Q5 dans `points/index-plein-texte.md`.

## 2026-12-23 — Index plein texte : étape 1 codée (crate `twake-index`, `search.query`, lanceur)

Crate `twake-index` (tantivy, ADR 028) : moteur, extraction des formats v1, processus fils borné, indexeur, requêtes fusionnées noms + contenu ; méthodes `search.query`, `search.status`, `search.reindex` ; réglages `index_enabled`, `index_limit_bytes` ; section « Dans le contenu » du lanceur. Détails : `core/README.md` (« Index plein texte »), spécification v0.2.

- **Décision de conception : réconciliation plutôt que crochets.** Le moteur de synchro a beaucoup de chemins qui font arriver ou partir un contenu (téléchargement, promotion après envoi, éviction, conflits, retrait de partage, rattrapage après plantage) ; plutôt que d'y ajouter des appels, l'indexeur compare à chaque passage les contenus présents à son propre état (clé = md5). Un renommage ne coûte rien (l'index ne connaît que l'identifiant), et un redémarrage reprend naturellement.
- **État à part** (`<data-dir>/index/state.db`) plutôt qu'une table du service : pas de changement de schéma de la base partagée avec le service Windows, et effacer `index/` remet tout à zéro.
- **Impasses et mesures** sur le jeu `large` : première version à 254 fichiers/s et recherche fusionnée p95 227 ms (au-delà des 150 ms). Causes : attente du processus fils par tranches de 15 ms, taille de l'index recalculée à chaque fichier, une écriture SQLite par fichier, extraits fabriqués pour 200 candidats, identifiant lu dans le texte stocké. Après correction : 556 fichiers/s, p95 81 ms. Le texte brut est lu dans l'indexeur (simple décodage, pas d'analyseur tiers) : un processus par petit fichier coûtait plus que sa lecture.
- **Reste ouvert** : isolement réseau du processus fils (seccomp / espace de noms, PR séparée relue par Ben, Q4) ; essai contre la vraie pile ; étape 2 (fenêtre Drive hors ligne, fusion avec la recherche du serveur, Windows).

## 2026-12-23 — Index plein texte : étape 1 fusionnée, passage de relais

PR #5 fusionnée (commit 3124183, CI 7/7, toutes les suites `bin/test core` vertes, `e2e-app-real` vert) ; essai contre la pile de test fait : docx, PDF et Markdown téléchargés puis retrouvés hors ligne par leur texte (0,3 à 1 ms). Impasse corrigée en CI seulement : l'état de l'indexeur était validé avant le rechargement de l'index, une recherche juste après la première indexation pouvait revenir vide ; on valide et recharge l'index d'abord, l'état ensuite. Q4 reformulée à la demande de Ben (PR #8) : le risque concret est un fichier reçu d'un tiers et piégé contre le code de lecture PDF / Office ; la coupure réseau du processus fils viendra dans une PR séparée relue par Ben.

- **Suite** (session reprise depuis le worktree) : attendre les réponses de Ben à Q1-Q5 (`points/index-plein-texte.md`, sur `main`) et les appliquer ; puis PR « coupure réseau du processus d'extraction » (Linux : espace de noms réseau vide ou filtre seccomp refusant `socket` ; Windows : job object), **non fusionnée sans relecture de Ben** ; puis étape 2 (fenêtre Drive hors ligne avec réponses locales à `/files/search`, fusion avec la recherche du serveur, intégration Windows `twake-vfs`).
- **Pas encore vérifié** : vrais gros PDF et documents Office ; le lanceur branché sur le vrai service ; Windows.

## 2026-12-23 — Index plein texte, étape 2 : recherche hors ligne dans la fenêtre Drive

Session reprise (branche `stream/index-plein-texte`). Réponses de Ben à Q1-Q5 toujours absentes : rien à appliquer, le code suit les recommandations. La PR de coupure réseau (#9) attend sa relecture.

- **Comment Drive cherche** (Drive 1.114, lu dans le paquet installé sur la pile de test, `static/js/main.*.js`) : si le drapeau `cozy.search.stack.enabled` est actif, `POST /files/search` (`FileCollection.search`) ; sinon, ou si la réponse est vide d'index (404 : désactivé pour la session ; 503 : null), il lit **tous** les documents (`GET /data/io.cozy.files/_all_docs?include_docs=true`) et cherche lui-même dans les noms. Hors ligne, cette lecture n'avait que la dernière copie vue en ligne.
- **Choix** : servir `POST /files/search` hors ligne depuis l'index de l'ordinateur (`search.query`), au format exact de cozy-stack (`docs/files.md`), et activer le drapeau dans la page servie hors ligne (attribut `data-cozy`, JSON échappé par le gabarit Go). En ligne, rien ne change. Drive 1.114 n'affiche pas `meta.highlights` : on voit le fichier, pas la phrase (Q7).
- **Impasse évitée** : `POST /files/search` était classé comme une écriture (refusée hors ligne avec le bandeau « disponible au retour du réseau ») ; ajouté aux POST de lecture. Les dossiers locaux du service (« Drives partagés ») sont retirés des résultats ; la page demande quelques résultats de plus au service pour que `links.next` reste juste.
- **Vérifié** : tests unitaires ; `bin/e2e apps` (online + offline, 29 vérifications) : coupure réelle du réseau, rechargement à froid de Drive, « presents claire » tapé dans le champ de Drive → « Compte rendu réunion 08-12.docx » en 0,4 s (capture `12-apps-21-recherche-hors-ligne.png`).
- **Suite** : fusion avec la recherche du serveur dans le lanceur (Q6 : pas d'OpenSearch sur la pile de test) ; Windows après la PR #9.

## 2026-12-23 — Index plein texte, étape 2 : fusion avec la recherche du serveur dans le lanceur

- **Où fusionner** : pas dans le service. Une connexion au service traite ses requêtes une à une (`rpc.rs`, `handle`) ; un appel au serveur de quelques secondes dans `search.query` bloquerait la recherche des noms du lanceur sur la même connexion. Le processus principal de l'application sait déjà parler à l'espace avec le jeton de l'appareil (`deviceFetch`, préchargement de Drive) : il fait `POST /files/search`, le lanceur fusionne (`shared/remote-search.ts`).
- **Règle** : les résultats locaux d'abord (instantanés, hors ligne compris) ; puis les fichiers que le serveur trouve **par leur texte** et qui ne sont ni dans les résultats par nom ni dans « Dans le contenu » ; un fichier que le service connaît garde son état local (`item.info`), le serveur apporte l'extrait. Une requête par pause de frappe (350 ms), 4 s au plus, rien hors ligne.
- **Vérifié** : tests unitaires ; `bin/e2e launcher` mock + réel (53 vérifications) avec une réponse du serveur enregistrée au format de cozy-stack (la pile de test n'a pas OpenSearch : en réel elle répond 503 et rien n'est ajouté). **Pas vérifié** : contre une vraie recherche du serveur (Q6).


## 2026-12-24 — Préparation de deux sujets pour un contributeur

À la demande de Ben (un collègue veut contribuer) : spécification `specs/interface-com-editeur.md` (ouvrir un document dans l'éditeur depuis une application locale : serveur COM sous Windows, contrat JSON-RPC commun, D-Bus et AppleScript ensuite) et guide `guides/portage-macos.md` (lot 10 : File Provider + twake-core par UniFFI, modèle Windows, ce qui reste à concevoir, CI `macos-latest`). Issues GitHub ouvertes pour les deux sujets.

## 2026-12-24 — Réservations des VM appliquées, tableau de bord des VM

Demande de Ben : des réservations fiables et un tableau de bord web des VM avec des boutons.

- **Réservations** : jusqu'ici une simple convention (un fichier par VM, que les scripts ne lisaient pas). Désormais `bin/vm`, `bin/vm-windows`, `bin/deploy-*` et les outils de test Windows refusent (code 3) une VM tenue par un autre chantier ; l'appelant est `TDESK_STREAM` ou la branche `stream/<nom>` du worktree ; les commandes du détenteur renouvellent la réservation ; 2 h sans renouvellement = périmée, reprenable. Pourquoi 2 h : un agent qui travaille lance des commandes bien plus souvent ; une session abandonnée ne bloque plus une VM toute la journée. Les fichiers à l'ancien format (écrits par les worktrees pas encore à jour) ne sont **jamais** périmés : sans date de renouvellement, les déclarer périmés aurait permis de prendre la VM d'un chantier actif (vu le jour même : le chantier `windows` a réservé la VM Windows avec l'ancien `bin/stream` pendant ce travail).
- **Session Windows** : rattachée à l'écran automatiquement avant les étapes d'interface (`tests/windows/unlock-session.sh`, `tscon` par une tâche SYSTEM) ; vérifié par une vraie déconnexion (`tsdiscon`).
- **Tableau de bord** https://vms.tdesk.dev.sonadresse.com : deux parties pour que le service web ne puisse que déposer une demande (nom d'action fixe + VM) ; un runner systemd utilisateur, sans sudo, l'exécute par les scripts du dépôt sous le nom `ben`. Choix de sécurité : pas de socket Docker ni de clé SSH dans le conteneur ; réseau Docker interne `dev-hub_trusted` partagé avec Caddy seul, parce que sur `dev-hub_default` les VM de test et les piles pourraient appeler le service directement en forgeant `Remote-User` ; actions réservées à `ben`, lecture seule pour les autres comptes du groupe `tdesk`.
- **Impasse** : QEMU ne renvoie pas l'état de la carte réseau (`info network` n'affiche rien après `set_link`) ; `bin/vm net` l'enregistre dans `~/vm/run/<vm>/link`, effacé au démarrage.
- **Pas vérifié** : déployer, arrêter / démarrer, redémarrer l'application depuis le tableau de bord (VM tenues par d'autres chantiers ou action non demandée).

## 2026-12-24 — Robustesse : BUG-FUZZ-1 (déplacement après une restauration)

Premier bogue trouvé par les tests aléatoires du chantier « robustesse » (`points/robustesse.md`) : un déplacement local d'un fichier mis à la corbeille sur le serveur partait avec une révision périmée après la restauration faite dans le même cycle, recevait 412 trois fois et restait « en conflit », l'arbre du poste différent du serveur pour de bon. Correction dans `ops.rs` (opérations relues avant préparation, essais remis à zéro par la restauration) ; test unitaire qui échoue sans la correction ; scénario EDGE-MV-10 (échoue sans la correction : 412 reçu). Vérifié : `cargo test -p twake-core` (124), EDGE-MV-* et EDGE-DL-* sur l'instance `robust`.

## 2026-12-24 — Robustesse : BUG-FUZZ-2 (lecture d'un fichier modifié sur le serveur)

Deuxième bogue des tests aléatoires (`points/robustesse.md`) : la lecture à la demande d'un fichier modifié sur le serveur depuis la dernière relève renvoyait EIO (md5 différent). Le montage relève maintenant les changements et télécharge la nouvelle version (`fs.rs`, `refreshed`). Scénario EDGE-DL-06 : EIO sans la correction, nouvelle version entière avec. Pas de test unitaire : le chemin est celui du montage FUSE.

## 2026-12-24 — Robustesse : BUG-FUZZ-3 (renommé puis supprimé, modifié ailleurs)

Troisième bogue des tests aléatoires (`points/robustesse.md`) : un fichier renommé puis supprimé sur un poste pendant que l'autre poste le modifiait revenait sous le nom local, sans opération pour l'envoyer (base différente du serveur pour de bon). Correction dans le planificateur (`planner.rs`) : la version du serveur revient avec son nom et sa place. Test unitaire et scénario EDGE-DL-07, qui échouent tous deux sans la correction.

## 2026-12-24 — Robustesse : BUG-EDGE-9 (téléchargement à la demande et erreur serveur)

Manque du catalogue comblé par le chantier « robustesse » (`points/robustesse.md`) : erreur serveur pendant un téléchargement à la demande. Nouveau scénario EDGE-ER-04 (503 injecté, puis réponse coupée à mi-chemin par le mandataire de pannes, règle `cut`). Il a montré que la lecture échouait (EIO) dès la première erreur, et qu'une réponse coupée faisait passer le montage « hors ligne » une dizaine de secondes. Correction dans `cache.rs` (deux nouveaux essais sur 5xx, 429 et réponse coupée, pas sur serveur injoignable) et `api.rs` / `error.rs` (`Error::Interrupted`). Vérifié : tests unitaires (3 nouveaux), EDGE-ER-* sur l'instance `robust` ; EDGE-ER-04 échoue sans la correction.

## 2026-12-24 — Robustesse : BUG-EDGE-10 (téléchargement interrompu par un arrêt brutal)

Chantier « robustesse » (`points/robustesse.md`) : nouveau scénario EDGE-CR-04, service tué pendant un téléchargement à la demande (débit entrant limité par `tc` police, la mise en forme « root » ne ralentit que les envois). Le lecteur ne reçoit jamais de contenu partiel, mais le fichier partiel restait dans `cache/tmp` pour toujours. Correction dans `cache.rs` : au démarrage, suppression des téléchargements dont le processus est mort (pid dans le nom). Vérifié : test unitaire, EDGE-CR-* sur l'instance `robust` ; EDGE-CR-04 échoue sans la correction.

## 2026-12-24 — Multi-compte : spécification et ADR 034 proposés

Chantier « multi-compte » ouvert (branche `stream/multi-compte`, worktree Paseo ; lien `~/dev/twake-desktop-wt/multi-compte`). But : plusieurs comptes Twake sur un même poste, chacun avec son dossier, son service, sa base, ses jetons et la connexion automatique à ses applications.

- **Constat** : le moteur ne suppose pas un compte unique (`--data-dir`, `--cache-dir`, `--token-file` existent) ; ce qui le suppose : `account save` qui efface les éléments des autres espaces dans le coffre, l'unité `twake-sync.service` unique, `config.json` (`account`), la partition `persist:twake-apps`, l'éditeur Office (un compte, un montage), le lanceur et l'extension Nautilus (socket par défaut).
- **Proposition** (ADR 034, `specs/multi-compte.md`) : un service par compte (unité modèle `twake-sync@<id>.service`), identifiant = hôte de l'espace, un élément du coffre par compte trouvé par l'attribut `instance` déjà écrit, une partition par compte, le compte d'un document = celui du dossier qui le contient ; une installation existante garde ses chemins, seule son unité change de nom. Windows décrit pour le chantier `windows`.
- **Écarté** : un service multi-comptes (réécriture de l'API et du montage, un blocage emporte tous les comptes) ; déplacer les données du compte existant ; une partition commune (la session web d'un espace partirait vers l'autre).
- Jeu `multi` dans `bin/stack` (espaces `perso` et `pro`, arbre « small »), créé. Questions Q1-Q12 dans `points/multi-compte.md` ; rien n'est codé avant les réponses.

## 2026-12-24 — Multi-compte : réponses de Ben, maquette

- Ben valide Q1-Q12 (un service par compte, chemins, dossiers, coffre, ajout et retrait, barre système, lanceur, préférences, partitions, éditeur, passage d'une installation existante) ; ADR 034 accepté. Pas de relecture de la PR du coffre : tout s'enchaîne, après validation d'une maquette.
- **Maquette** `maquette/multi-compte.html` (rubrique 11) : 7 écrans × 3 systèmes. Publiée sous `https://maquette.tdesk.dev.sonadresse.com/multi-compte/` : le worktree de la branche est monté en lecture seule dans le Caddy de dev-hub (`compose.yml`, `tdesk.caddy`, commit local de dev-hub), la maquette de `main` reste servie à la racine.
- **Barre de titre** (remarque de Ben sur Q9) : barre dessinée par l'application faisable proprement sous Windows et macOS (`titleBarOverlay`, boutons natifs gardés), pas sous Linux (fenêtre sans cadre : bordures, ombre, redimensionnement à refaire, mal intégré à GNOME / Wayland). Deux variantes dans la maquette ; recommandation : bande du compte sous la barre du système partout d'abord, barre dessinée sous Windows et macOS ensuite (Q13).
- Ajout de la maquette : une couleur par compte (Q14). Impasse évitée : pas de pastille colorée dans le menu AppIndicator ni pour les signets de Nautilus (texte et icônes génériques seulement).

## 2026-12-24 — Multi-compte : implémentation sous Linux et dans l'application

Ben a validé la maquette et Q13-Q17 : tout est implémenté d'un trait (cœur, application, fenêtres d'applications, éditeur, lanceur, Nautilus).

- **Cœur** (commit ee14ffe) : un élément du coffre par compte, choisi par `--instance` / `TWAKE_INSTANCE` ; refus sans instance quand le coffre a plusieurs comptes ; `status.instance`. `bin/test core-keyring` : 29 vérifications, dont deux montages simultanés et le rafraîchissement d'un jeton dans son seul élément.
- **Application** : `accounts.ts` (fonctions pures), un `AccountRuntime` par compte (client du service, service géré, élément du coffre, connexion automatique, applications), unité modèle `twake-sync@<id>.service` + fichier `.env` par compte, migration de `config.json` et de `twake-sync.service`.
- **Emplacement historique** (précision de la spec, § 4) : les chemins d'avant appartiennent à un seul compte ; celui d'une installation antérieure les garde, un compte ajouté les prend s'ils sont libres. Avec un seul compte, rien ne change, ni sur le disque ni à l'écran (le menu et les fenêtres restent ceux d'avant).
- **Fenêtres** : chaque fenêtre a son compte ; panneau, Activité, fenêtre principale et lanceur montrent « Tous » (listes fusionnées par le processus principal, chaque ligne avec son compte) quand il y en a plusieurs, les préférences le compte principal. Une action sans compte dans une vue « Tous » (Répertoires synchronisés, Twake web) demande le compte par un petit menu.
- **Libellé proposé** : la partie « organisation » seulement pour une adresse d'hébergeur à quatre niveaux (`bandre.linagora.twake.app` → Linagora) ; sinon le premier niveau (`perso.example.org` → Perso, et non « Example »).
- **Impasse évitée (tests)** : le nettoyage du test `flow` appelait `process.kill(0, …)` quand le fichier pid était vide (après la déconnexion), ce qui tue tout le groupe de processus, serveur X compris ; sans effet tant que `flow` était la dernière suite, fatal pour les suites ajoutées après.
- **Défaut trouvé par l'e2e** (`multiflow` après `flow`) : le retrait d'un compte effaçait sa base après la révocation et la fin de la session web (réseau, jusqu'à ~20 s) ; l'application fermée entre-temps laissait dans l'emplacement historique la base de l'ancien espace, et le service du compte suivant refusait de démarrer (« holds the data of … »). Désormais le local d'abord (service, coffre, configuration, fichiers), le réseau ensuite ; une base trouvée dans un emplacement historique libre est mise de côté (`orphaned-<date>/`), jamais effacée (elle peut contenir des envois en attente).
- **Vérifié** : tests unitaires (application 172, cœur 150) ; `bin/test core-keyring` (29) ; `bin/e2e app` complet (suites wizard, flow, multi, multiflow : 103 vérifications ; les autres suites vertes au passage précédent) ; `bin/e2e app-real` (46, dont deux vrais services perso et pro dans une même application). **Pas vérifié** : une vraie session GNOME (menu AppIndicator réel, Nautilus avec deux montages), systemd `--user` réel (les tests utilisent le mode `spawn` du conteneur ; l'unité modèle est vérifiée par les tests unitaires), Windows.
- **Windows** : l'application garde un seul compte (« Ajouter un compte » y est refusé) tant que le chantier `windows` n'a pas fait sa part (ADR 034, § Windows).

## 2026-12-24 — Robustesse : BUG-FUZZ-4 (essais comptés hors ligne)

Quatrième bogue des tests aléatoires (`points/robustesse.md`, campagne longue, graine 31) : une opération à 11 essais dès sa première erreur serveur, donc retenue 632 s. Les erreurs réseau comptaient comme des essais, et hors ligne chaque cycle réessaie. Effets : attente de plus de dix minutes après la première erreur serveur qui suit une coupure, et premier 412 après une coupure traité comme un conflit. Correction : `Store::op_net_error` (essayée, compteur inchangé). Test unitaire et EDGE-ER-05 (nouvelle règle `drop` du mandataire de pannes), tous deux en échec sans la correction. Vérifié : `bin/test lint rust-unit rust-clippy rust-fmt`, EDGE-ER-* sur l'instance `robust`.

## 2026-12-24 — Robustesse : BUG-FUZZ-5 (un élément irréconciliable bloquait toute la synchro)

Campagne longue des tests aléatoires (`points/robustesse.md`, graine 31) : un fichier avec un contenu local enregistré mais sans envoi ni fichier en attente, puis modifié sur le serveur ; le planificateur renvoyait une erreur et tout le cycle échouait, relancé 4 fois par seconde, sans fin. Correction (partielle) : `Store::plan` isole un élément irréconciliable (journalisé, compté `skipped`), les autres continuent. **Cause de l'état incohérent pas trouvée** : la course évidente (nouvel enregistrement pendant l'envoi du précédent) est bien gérée (EDGE-DL-08, ajouté au chantier, passe) ; le cas complet n'est pas reproduit à la demande (la réduction automatique est retombée sur BUG-FUZZ-4). Pas de scénario `EDGE-*` tant que la cause n'est pas connue : test unitaire seulement.

## 2026-12-24 — Robustesse : BUG-FUZZ-6 (réponse appliquée à une ligne remplacée)

Exécution courte des tests aléatoires (`points/robustesse.md`, graine 23899, perte reproduite 3 fois sur 3) : un poste déplace un fichier puis l'enregistre aussitôt par-dessus un autre (renommage par-dessus) pendant que le déplacement est en route ; la réponse du déplacement rendait à la ligne, qui portait déjà l'identité de la cible, celle du fichier déplacé, et le contenu destiné à la cible écrasait la version qu'un autre poste venait d'envoyer. Correction dans `ops.rs::apply` : une réponse n'est appliquée que si la ligne porte toujours l'identité visée. Test unitaire (deux connexions à la base, le renommage fait pendant la requête) et EDGE-MV-11 (nouvelle règle `delay` du mandataire). **Reste** : 1 échec de EDGE-MV-11 sur 7 passages avec la correction, cause pas trouvée (catalogue § 4 bis).

## 2026-12-24 — Chantier « windows » : service Windows à la parité avec Linux

Demande de Ben : amener `twake-vfs-windows` au niveau de `twake-sync` (drives partagés, éviction automatique du cache, résolution des conflits, rejeu des cas particuliers, README). Branche `stream/windows`, PR #20 ; décisions dans `points/windows.md`.

- **Drives partagés** : la découverte des partages passe dans `twake_core::discover` (PR #17, sans changement de comportement) ; sous Windows, un flux par drive, téléchargements par la route du drive, drive injoignable nommé dans l'état (`warning`), lecture seule par l'attribut « lecture seule » et les refus Cloud Files (suppression, renommage) ; ce que Cloud Files ne sait pas refuser (création, écriture forcée) part dans « Récupérés/<drive> » (Q1 en attente de Ben) ; drives imbriqués : raccourcis `.lnk` dans « Drives partagés ».
- **Éviction du cache** : les fichiers fantômes hydratés sont le cache ; le fournisseur note hydratations et fermetures (dernière utilisation), l'éviction tourne chaque minute (plafond, espace libre, ancienneté), sauf fichiers épinglés, non envoyés, gardés frais ou verrouillés par l'éditeur. Copies des contenus envoyés (`work\`) effacées quelques minutes après l'envoi confirmé.
- **Conflits** : « la mienne » échouait (« contenu de la copie de conflit absent ») car `twake-core` cherche le contenu dans sa file d'envoi ou son cache, que le service Windows n'a pas ; la copie du dossier de synchro (hydratée si besoin) lui est prêtée. Vérifié dans la VM : la mienne, la mienne après éviction, celle du serveur, garder les deux.
- **Cas particuliers** : `tests/windows/edge_win.py` charge `tests/core/edge.py` et remplace ses primitives (fichiers, service, réseau, mandataire de pannes) par des équivalents Windows pilotés par une seule connexion SSH vers un exécuteur PowerShell persistant (`winsession.py`, 14 ms par appel contre 1,6 s). Premier passage 21 réussis sur 47 ; **54 sur 54** (avec les 7 scénarios ajoutés à `edge.py` le même jour par le chantier « robustesse ») après 15 corrections du service (catalogue § 4 ter : perte côté serveur sur « renommer puis recréer sous l'ancien nom » (MV-05/06) et sur « supprimé localement pendant que le serveur change le fichier » (DL-07), fichier changé sur le serveur illisible à la demande (DL-06), écritures en cours appliquées après le serveur, erreurs 5xx sans délai croissant, fichier daté dans le futur jamais envoyé, drive retiré laissé sur le disque…). DK-01/02 et MT-02/03 sans objet sous Windows.
- **Impasses** : `[IO.Directory]::Delete` saute les fichiers fantômes (remplacé par `rd /s /q`) ; attendre « à jour » ne suffit pas sous Windows (un cycle en cours peut finir « à jour » sans un changement que le balayage suivant verra) : `item.info` avec `settle` force un balayage, et le banc en attend deux (la notification du système peut arriver après le début du premier) ; le port 8251 était pris, le tunnel prend le premier libre de 8252 à 8269.
- **Performances** : seuils (a), (c), (d) tenus ; (b) redémarrage 4,1 à 9,2 s, mais `main` mesuré dans les mêmes conditions donne 4,1 à 7,5 s : serveur chargé ce jour-là, à remesurer au calme (`environnement/mesures-performances.md`).
- **Pas fait** : multi-compte sous Windows (ADR 034 le confie à ce chantier, mais la consigne de Ben était de ne pas y toucher ici) ; collisions de casse venant du serveur ; Q1 (lecture seule) attend la réponse de Ben.

## 2026-12-23 — Index plein texte : processus d'extraction coupé du réseau (PR de sécurité, attend Ben)

Réponses de Ben à Q1-Q5 pas encore écrites : le code suit les recommandations (déjà en place) ; la PR de coupure réseau était de toute façon la suite demandée. Branche `stream/index-plein-texte-isolement` (depuis `main`), **non fusionnée sans la relecture de Ben** (sécurité). Décision : ADR 032 (029-031 sont pris par la PR « coffre-chiffre »).

- **Protocole changé** : le fils n'ouvre plus de fichier, le service lui passe le fichier en entrée standard (fichier ordinaire seulement : un tube nommé n'est plus lu, il est refusé tout de suite). C'est ce qui permet de lui retirer tout accès aux fichiers, sur Linux comme sur Windows.
- **Linux** : seccomp posé par le service avant l'`exec` (aucune socket, pas d'`io_uring`, pas de `ptrace` / `process_vm_*` / `pidfd_getfd`, aucun nouveau processus) puis Landlock sans règle appliqué par le fils. Pourquoi bloquer `ptrace` et `/proc/<pid>/mem` : `ptrace_scope` vaut 0 sur Debian (vérifié ici) et Fedora, un fils compromis aurait pu piloter le service, qui a le réseau.
- **Impasse évitée** : le premier essai du test de délai (`sh -c "sleep 30"`) a duré 30 s au lieu de 0,5 : le fils était tué mais son petit-fils gardait le tube de sortie ouvert et bloquait la lecture. D'où l'interdiction de créer des processus dans le filtre (`fork`, `vfork`, `clone` sans `CLONE_THREAD`, `clone3` → ENOSYS), l'équivalent du « un seul processus » de l'objet job Windows.
- **Windows** : AppContainer sans capacité + objet job ; essayé dans la VM (réservée puis libérée) : premier essai refusé par `CreateProcessW` (`ERROR_ENVVAR_NOT_FOUND`) avec un environnement réduit à `SystemRoot` : Windows a besoin des variables de profil (`USERPROFILE`, `LOCALAPPDATA`…) pour préparer les dossiers du conteneur. Second constat : un envoi UDP depuis le conteneur « réussit » (le paquet est jeté plus loin) : la sonde fait donc une vraie requête DNS et attend la réponse, avec un témoin côté service.
- Vérifié : sonde Linux et Windows (tout refusé, entrée standard lue, délai et mémoire), évaluateur du filtre seccomp, PDF et docx extraits dans le confinement par le vrai binaire, `bin/test fast`, `bin/test core`. CI : la sonde tourne aussi sur le runner Windows, Clippy couvre `twake-index`.
- **Pas encore** : macOS (pas d'extraction des formats compliqués tant qu'il n'y a pas d'isolement) ; branchement dans `twake-vfs` (étape 2) ; retrait du profil AppContainer à la désinstallation.

## 2026-12-23 — Index plein texte, étape 2 : Windows (`twake-vfs`)

Branche `stream/index-plein-texte-windows`, empilée sur la PR #9 (coupure réseau du fils d'extraction) : elle attend donc aussi la relecture de Ben.

- **Où sont les contenus sous Windows** : pas de cache séparé, ce sont les fantômes Cloud Files hydratés du dossier « Twake Drive ». L'indexeur ne pouvait pas lire `Store::local_contents` (le cache du montage Linux) : sa source de contenus est devenue enfichable (`indexer::Contents` : `candidates` lus dans les bases à chaque passage, `present` vérifié seulement sur les contenus à indexer). Windows : `vfs.db` (éléments en synchro, ni modifiés ni absents) joint à `twake.db` attachée en lecture seule, une seule requête.
- **Ne jamais télécharger pour indexer** : un fantôme non hydraté est sauté sans rien noter (sinon il serait marqué « vide » ou « échec » pour toujours) ; il n'est pas regardé de nouveau à chaque passage (cache des absents de 10 min) mais tout de suite après une hydratation (`provider::on_hydrated`). Et les fichiers sont ouverts avec `FILE_FLAG_OPEN_NO_RECALL` (texte brut compris) : même une course entre la vérification et l'ouverture ne déclenche pas de téléchargement. Au passage, le texte brut n'était pas ouvert en non bloquant sous Linux (un tube nommé aurait bloqué l'indexeur) : il passe par la même fonction d'ouverture, et seul un fichier ordinaire est lu.
- **API** : `search.query` / `search.status` / `search.reindex` déplacés dans `twake_index::rpc`, communs aux deux services ; chacun formate ses éléments (`search.names`).
- **Vérifié** : Clippy Linux et Windows, tests `twake-index` et `twake-sync` (dont un nouveau test du fantôme absent puis présent) ; VM Windows (réservée puis libérée), service déployé par `tests/windows/deploy-dev.sh` sur le compte de test : 198 indexés + 2 vides = les 200 fichiers hydratés, les 69 fantômes restés fantômes, `search.query` avec extraits, un fantôme ouvert indexé 1 s après, fils confiné (AppContainer + job). **Pas vérifié** : test automatique dans la VM, lanceur et fenêtre Drive de l'application sous Windows (même contrat, pas essayés). Question Q8 (modification locale indexée après son envoi).
- **Reste** : retirer le profil AppContainer à la désinstallation.

## 2026-12-24 — Index plein texte : recherche du serveur sur la pile de test, extraits dans Drive (Q6, Q7)

- **OpenSearch** ajouté à la pile (PR #16, fusionnée) : service interne, sans module de sécurité (comme la CI de cozy-stack), espace dédié `search` (`bin/stack reset search` : drapeaux `search.content.enabled` et `cozy.search.stack.enabled`, `cozy-stack search enable`). Mise en route : `bin/stack up` n'a pas recréé le conteneur de cozy-stack (son `cozy.yml` est un montage de fichier : après le `git pull`, le conteneur voyait encore l'ancien fichier) ; un `docker restart` sous le verrou a suffi. Essayé : `POST /files/search` « bêta-testeurs » → « Plan de lancement.docx » avec `meta.highlights`.
- **Extraits dans Drive** (Q7, Ben : PR à l'équipe Drive) : deux dépôts, car la liste sous la barre de recherche vient de `cozy-search` (`linagora/cozy-libs`) et la page de résultats de Drive (`linagora/twake-drive`). cozy-client garde déjà `meta` sur chaque résultat : rien à y changer. Branches sur les forks de Ben (`feat/cozy-search-content-highlights`, `feat/search-content-highlights`), PR pas encore ouvertes (Ben teste d'abord). Drive construit avec cette version de `cozy-search` et installé sur l'espace `search` seulement (`cozy-stack apps update drive file://…`). Captures : liste de la barre (ordinateur) et page de résultats (mobile), mots trouvés surlignés.
- **Application dans la VM Ubuntu** : 26.1224.741 (branche de la PR #9) installée sans publication sur le canal de test. Impasse : relancer l'application par SSH échoue sans `DISPLAY`/`XAUTHORITY` de la session (Xwayland), et un `pkill -f` sur le chemin de l'application tue aussi le shell SSH qui le porte (le motif est dans sa ligne de commande) ; `killall twake-desktop-ng` et `systemd-run --user` avec les variables de la session marchent. Index dans la VM : 11 fichiers indexés (les fichiers présents sur l'ordinateur), extraction confinée (seccomp + Landlock 4).
- **Suite (Ben : « enchaîne tous les sujets »)** : Q9 tranchée (ADR 033 : pas d'index chiffré, option « Indexer les fichiers du coffre » avec avertissement, à faire avec le chantier coffre-chiffre) ; Q10 dans `docs/todo.md`. Lanceur : l'extrait de la liste démarre juste avant le premier mot trouvé (`focusSnippet`), il n'était pas visible quand le mot était loin dans le paragraphe. Préférences › Recherche : état, pause, taille, dossiers exclus (`index_exclude`, réglage du service, appliqué par l'indexeur des deux services), reconstruction.
- **Windows** : le désinstallateur supprime le profil AppContainer `TwakeDesktopNG.Extractor` (pas lors d'une mise à jour). Scénario `search` ajouté à `vm-windows.mjs` et passé dans la VM (13/13), après négociation de la VM avec le chantier `windows` (rendue aussitôt). Premier essai : 12/13, faux échec du test, car PowerShell affiche les attributs d'un fantôme en nombre (0x401620) et non en mots ; le test lit maintenant le bit RECALL_ON_DATA_ACCESS.

## 2026-12-24 — Index plein texte : mesures sur de vrais documents, corrections

- Un agent a monté un corpus de 4 170 vrais fichiers (2,4 Go : Gutenberg, Wikipédia, arXiv, data.gouv.fr, listes Apache, fichiers de test de POI, Tika et pdf.js, conversions LibreOffice, fichiers piégés), hors du dépôt (`~/.cache/tdesk-corpus`), et l'a passé dans l'indexeur réel (processus fils isolé). Constats et chiffres : `points/index-plein-texte.md` § 6.
- Deux défauts sérieux que le jeu généré ne montrait pas : les extraits coûtaient jusqu'à 1,6 s par recherche (le texte entier de chaque résultat, jusqu'à 2 Mo, était réanalysé) ; le lecteur HTML plantait sur 8 % des pages (découpage d'une chaîne au milieu d'un caractère accentué). Corrigés, avec la lecture des xlsx (nombres jamais indexés, ordre des lignes perdu), des en-têtes et pieds de page, des modifications suivies ODF, des tirets de fin de ligne des PDF. Remesuré sur le même corpus : 158 fichiers de plus indexés, extraits 2,5 à 8 fois plus rapides ; deux classeurs devenus vides au premier essai (feuille nommée `Sheet2.xml`, textes sans cellules) : corrigés aussi.
- `FORMAT` de l'index passé à 3 pour que les index existants profitent des corrections ; prix : le texte des fichiers sortis du cache est perdu jusqu'à leur prochain téléchargement (acceptable tant que seuls des testeurs ont un index).
- Ouverts : taille de l'index (64 % du texte au lieu de 30 %, Q11), lecteur PDF (plantages sur 5 % des articles arXiv, Q12), couches de reconnaissance de texte de scanners lues vides.
- Fusion de `main` dans la branche de la PR #9 (elle était en conflit, la CI ne tournait plus) : conflits du journal et de `point-d-etape.md` seulement ; CI verte.

## 2026-12-26 — Index plein texte : Q11 et Q12 appliquées (compression, MuPDF)

- **Q11** (taille de l'index, réponse « ok » à A + B) : objectif P3 corrigé à environ 60 % du texte. Mesuré sur les textes du corpus (4 170 fichiers, 334 Mo de texte), en ne faisant varier que le stockage du texte gardé : zstd 3 → 9 : texte gardé 29 → 26 % du texte, index 62 → 60 %, temps d'indexation et d'extraits inchangés ; zstd 19 avec blocs de 1 Mo : 56 %, mais 5 fois plus lent à indexer ; blocs de 256 Ko au lieu de 64 : rien. Retenu : zstd 9, blocs de 64 Ko.
- **Q12** (lecteur PDF, « go pour le B ») : MuPDF remplace `pdf-extract` (ADR 034). Essai d'abord hors du dépôt (petit programme, conteneur sans réseau), puis dans le vrai processus isolé sur tout le corpus : 59 PDF de plus indexés, 43 échecs de moins, lecture 2,3 fois plus rapide, texte plus fidèle. Impasse évitée : sans les 14 polices standard de MuPDF (désactivées pour gagner 0,6 Mo), 150 PDF dont les polices ne sont pas incluses (iText, administrations) sortaient **vides** ; elles sont gardées. `bindgen` demande clang : ajouté aux images `tdesk-rust`, `tdesk-rust-windows`, `tdesk-build`, reconstruites sur le serveur (ajout sans effet pour les autres chantiers). Le recollage maison des mots coupés en fin de ligne est retiré (MuPDF le fait).
- `FORMAT` de l'index passé à 4.
- Fusion de `main` (multi-compte, parité Windows) dans la branche de la PR #9 : conflits dans les préférences (onglets « Comptes » et « Recherche » gardés), `twake-vfs` (`settings.set` : éviction du cache et réveil de l'index ; hydratation : suivi de l'éviction et réveil de l'index) et la documentation. Le chantier multi-compte a pris le numéro d'ADR 034 et `apps-hors-ligne` a aussi un 033 : les ADR de ce chantier sont renumérotées **033 → 035** (coffre : indexation sur option) et **034 → 036** (MuPDF) ; les entrées précédentes de ce journal gardent les anciens numéros.

## 2026-12-26 — Index plein texte : fichiers jusqu'à 100 Mo

- Ben : la limite de 50 Mo par fichier (Linux et Windows) pourrait monter à 100 Mo. Mesuré dans le processus isolé (seccomp, Landlock, 1 Gio de mémoire) : PDF de 99 Mo (fusion de PDF du corpus) lu en 0,6 s avec 318 Mo de mémoire ; docx de 94 Mo (texte et grande image) en 70 ms, 112 Mo ; xlsx de 34 Mo en 0,3 s, 237 Mo. Limite passée à 100 Mo ; le reste ne change pas (1 Gio de mémoire, 10 s, 200 Mo décompressés au plus dans un zip, 2 Mo de texte gardés). Pire cas restant : un fichier qui dépasse 1 Gio pendant la lecture est arrêté et noté « en échec », sans effet sur le service.

## 2026-12-24 — Chantier « macos » : faisabilité démontrée, conception proposée (ADR 037)

Demande de Ben : lever le doute sur le portage macOS (issue 15). Branche `stream/macos` ; décisions dans `points/macos.md`.

- **Faisabilité** : le prototype `prototypes/macos-file-provider` tourne dans le Finder (macOS 27.2.1, Apple Silicon), en lecture, en écriture, hors ligne et avec deux comptes, contre un faux serveur. Mesures et limites : son `NOTES.md`.
- **Ce que l'essai change** : macOS met l'extension au repos 5 à 8 s après la dernière demande et termine son processus environ 20 s après. Le moteur ne peut donc pas y vivre (ADR 001) : un service permanent par compte fait la synchro, l'extension relaie le Finder.
- **ADR 037** (proposé ; 035 jusqu'au 2026-12-26, numéro pris entre-temps par l'index plein texte) : service commun avec Linux sous forme de bibliothèque, superviseur démarré par macOS, socket local, corbeille du Mac reliée à la corbeille Twake, macOS 15 et suivants sur Apple Silicon. Quatre questions attendent Ben (Q1-Q4), dont les deux écarts à ses ADR 001 et 006.
- **Vocabulaire** : `GLOSSARY.md` à la racine (service, superviseur, extension, corbeille Twake, corbeille du Mac…).

## 2026-12-24 — Service commun : le moteur et l'API locale du service Linux deviennent une bibliothèque

Préparation du service macOS (lot 10, ADR 037 proposé), sans copier de code. Branche `stream/service-commun`, question pour Ben dans `points/service-commun.md`.

- **Fait** : `engine.rs`, `rpc.rs` et `search_rpc.rs` passent de `twake-sync` à la nouvelle bibliothèque `core/crates/twake-service`. Le moteur ne connaît plus le cache du noyau : il parle à une interface de deux fonctions (`Vfs`), que `KernelCache` fournit sous Linux. `item_state` est déplacé sans modification.
- **Vérifié** : `bin/test rust-unit` (159), `rust-fmt`, `rust-clippy` et `lint`. Puis les suites de bout en bout, `main` et la branche côte à côte contre un cozy-stack local (Docker sur un Mac, pas le serveur de développement) : `read`, `write`, `tree`, `conflicts`, `cache`, `sharing`, `names`, `recovery`, `editlock`, `nm`, `drives`, `keyring`, `inval`, `bigfile`, `revoke` et les 56 scénarios de `edge` réussissent des deux côtés.
- **Trois échecs passagers sur la branche, expliqués par les tests ou la machine** :
  - `cache` lit `status` juste après le montage et attend « à jour » alors que le premier cycle peut encore tourner. Quatre échecs sur les cinq premiers passages de la branche, aucun sur `main`, puis trois passages sur trois réussis des deux côtés. Une sonde lancée sur les deux versions montre la même course (`main` 7 fois sur 15, branche 5 fois sur 15).
  - `bigfile` veut trois valeurs différentes de progression ; ici les 256 Mo partaient en 2,4 s, soit deux relevés. Avec 1 Go (`SIZE_MB=1024`), 17 valeurs sur `main` et 14 sur la branche.
  - `edge` : EDGE-MV-10 cherche « 412 » dans le journal et l'a trouvé dans un nom de fichier temporaire ; EDGE-TR-02 (1 000 fichiers effacés) a échoué quand les deux versions chargeaient le même serveur, qui répondait 503. Les deux réussissent une version à la fois.
- **Pas vérifié** : les paquets, l'application (`bin/e2e app-real`) et la CI de GitHub, rien n'étant poussé.

## 2026-12-25 — Chantier « macos » : service, superviseur et extension dans le Finder

Le squelette de l'ADR 037, puis tout le dossier Twake Drive. Branches `stream/macos-squelette` et `stream/macos-trousseau` ; mode d'emploi et comportement de macOS dans `macos/README.md`.

- **Fait** : `core/crates/twake-vfs-macos` (service d'un compte, méthodes `fp.*`), `macos/Extension` et `macos/Supervisor` (Swift), `macos/Dev` (application d'essai pilotée par un socket), suites `macos-rust`, `macos-swift`, `macos-build` et job CI `macos`. Jetons dans le Trousseau « session » (branche à part, elle attend la relecture de Ben).
- **Bibliothèque commune** : le trait `Vfs` a grandi. Il dit aussi qui garde les contenus, comment libérer un fichier, sous quel nom un élément est montré, et traite les méthodes propres à un système. `twake-core` gagne `replica` (journal des changements, corbeille, numéros des noms confondus), sans effet sous Linux ni Windows.
- **Neuf défauts du moteur trouvés au passage**, qui touchent aussi Linux : modification abandonnée ou faite pendant l'envoi de la précédente, enregistrement noté mais jamais mis en file avant un arrêt, suppression envoyée avant les contenus qu'elle emporte, disque plein pris pour une mauvaise réponse du serveur… Chacun a son test. Corrections isolées sur `main` dans `stream/corrections-moteur`.
- **Durabilité** : `synchronous=FULL` sur macOS seulement, contenus reçus écrits jusqu'au disque avant de répondre. Ce qui a été répondu au Finder survit à un arrêt brutal du Mac. Coût mesuré : 1 892 à 2 141 créations par seconde avant, 1 595 à 1 966 après.
- **Impasses** : le Trousseau « data protection » est fermé sans profil de provisionnement (-34018) ; renommer un élément dans la corbeille empêche « Remettre » ; attendre une réponse de `NSFileProviderManager` à l'intérieur d'une autre bloque jusqu'au délai de garde.

## 2026-12-26 — Chantier « macos » : l'application

L'application Electron sur le Mac, son paquet, et des essais avec le paquet installé comme le ferait un utilisateur. Branche `stream/macos-app`.

- **Fait** : `MacAgent` et `MacServiceManager` (`app/src/main/service-macos.ts`), activation de l'extension dans l'assistant, barre des menus et Dock, textes propres au Mac, `bin/build macos` (`.dmg` et `.zip`, Apple Silicon).
- **« Twake Drive.app » dans l'application** : seul moyen d'afficher « Twake Drive » dans le Finder, qui prend le nom de l'application contenant l'extension.
- **Défauts que seul le paquet installé a montrés** :
  - aucun dossier sur un Mac où l'application vient d'être installée : macOS ne trouve l'extension que d'une application déjà ouverte à sa place. Mes essais le cachaient en l'enregistrant eux-mêmes ; le superviseur ouvre maintenant « Twake Drive.app » à chaque démarrage ;
  - « Ouvrir dans le Finder » gelait l'application, le temps que l'utilisateur réponde à une question de macOS. Première correction, lancer un programme de « Twake Drive.app » : plus de question, mais macOS redémarrait l'extension et coupait le téléchargement en cours. Le service ouvre maintenant lui-même les fichiers (`fp.show`, 0,1 s) ; vérifié pendant un téléchargement de 700 Mo ;
  - cette correction ne marchait que sur ce Mac. Sur un compte connecté à l'instant, avec le paquet sans l'application d'essai, macOS posait encore sa question : le droit d'entrer s'obtient en se servant de l'adresse que macOS donne pour le dossier, et seule l'application d'essai le faisait. Le superviseur le fait maintenant, et l'application d'essai ne le fait plus ;
  - ouvrir un fichier d'un dossier que personne n'a encore ouvert répondait « does not exist » : règle de macOS pour les programmes lancés par un LaunchAgent, levée par `MaterializeDatalessFiles` ;
  - la place occupée restait à 0 dans l'application, l'événement `status` n'étant envoyé que lorsque l'état changeait. Avec 100 000 fichiers épinglés, le compte coûtait 65 ms quatre fois par seconde, sous Linux aussi. Même cause pour « Dernière synchronisation il y a… » et le nombre d'éléments suivis, figés tant que l'état ne changeait pas : corrigé pour Linux et le Mac, pas pour `twake-vfs-windows`, qui a sa propre liste ;
  - reconnecter un compte retiré échouait jusqu'au redémarrage de l'application, sur tous les systèmes depuis le multi-compte ;
  - la première notification d'une application neuve n'est pas affichée : macOS pose à ce moment-là sa question d'autorisation. L'explication de la corbeille vidée passait donc pour donnée. La question est maintenant posée à la fin de l'assistant.
- **Défauts trouvés par la relecture du code**, corrigés avec un test chacun : le superviseur continuait après le retrait du dernier compte ; « Démarrage… » s'affichait jusqu'à cinq minutes pour un service arrêté ; une ouverture qui échouait ne disait rien ; la corbeille vidée pendant que l'application était fermée n'était pas expliquée.
- **Trouvé en écrivant un test manquant** : le lanceur est sourd depuis le multi-compte (PR 18), sur tous les systèmes. `broadcastState` n'envoie l'état qu'aux fenêtres de `windowViews`, où le lanceur n'est pas : il gardait l'état du chargement de sa page. Corrigé (`viewOf`), vérifié sous Linux par la suite `multi` et sur le Mac en retirant puis en reconnectant le dernier compte sans relancer l'application.
- **Vérifié** : application 217 tests, Rust sur le Mac 209 (dont 48 pour le service), Swift 49 ; Linux (conteneur) `fmt`, `clippy`, 236 tests et les suites `sharing`, `drives`, `conflicts`, `write`, `tree`, `recovery`, `names`, `editlock`, `cache`, `read`, `edge`. « Remettre » par les vrais menus du Finder, 17 vérifications sur 17. Le dossier réel, 100 sur 100. Le paquet sans l'application d'essai, installé depuis son `.dmg` : compte connecté et dossier prêt en 4 secondes, ouverture depuis l'application en 0,1 s. Les commandes du job CI `macos`, jouées dans une copie neuve du dépôt.
- **Pas vérifié** : macOS 15 et 26, un paquet notarisé, un serveur de production, la CI de GitHub (rien n'est poussé), les paquets Linux et Windows (leur configuration `electron-builder` est identique octet pour octet).

## 2026-12-24 — Robustesse : BUG-EDGE-11 (droits des dossiers de données)

Chantier « robustesse » (`points/robustesse.md`) : manque ⚠ « droits des dossiers de données » du catalogue. Nouveau domaine `SE` (sécurité) et scénario EDGE-SE-01 (service lancé avec l'umask 022 sur des dossiers neufs). Il a montré dossiers en 755 et fichiers en 644 : base, contenus en attente et cache lisibles par les autres comptes du poste. Correction dans `twake-sync` (`main.rs`, `private_dirs` : umask 077, dossiers existants fermés en 700). PR de sécurité : attend la revue de Ben (décision A). Vérifié : EDGE-SE-01 sur l'instance `robust`, échoue sans la correction. Pas vérifié : Windows (droits déjà testés par `tests/windows/deploy.sh`).

## 2026-12-26 — Robustesse : mise à jour interrompue (test Vitest)

Chantier « robustesse » (`points/robustesse.md`, Q2, option (a) retenue par Ben). `updater.test.ts` fait tourner le vrai `AppImageUpdater` d'electron-updater 6.8.11, réglé par notre code (`configureUpdater`, extrait de `startUpdater` pour être testé sans Electron : flux, jeton, canal, installation à la fermeture), contre un flux local qui exige le jeton. Vérifié : téléchargement coupé au milieu (« aborted ») ou fichier dont la somme SHA-512 ne correspond pas au flux : rien n'est installé, même quand l'appli se ferme, l'AppImage en place reste ; un bon téléchargement après un essai coupé la remplace à la fermeture, et le jeton est bien envoyé. Pas couvert : un arrêt **pendant l'installation** (electron-updater supprime l'ancienne AppImage avant de déplacer la nouvelle) ; options (b) correctif et (c) test en VM non retenues pour l'instant.

## 2026-12-26 — Robustesse : BUG-FUZZ-7 (fichier mis à la corbeille juste avant son enregistrement)

Trouvé par l'exécution courte des tests aléatoires (graine 96199, réduit à 16 actions, reproduit 3 fois sur 3) en revérifiant la branche du chantier après le rebase. Drive web met un fichier à la corbeille pendant qu'un éditeur du poste l'ouvre pour l'enregistrer : l'ouverture voit que le contenu a changé sur le serveur et met à jour, ce qui apporte aussi la corbeille ; l'écriture qui suit prend alors la révision à la corbeille comme base. Le planificateur ne regarde que les éléments dont la révision du serveur a changé depuis la base : rien à faire pour lui, donc pas de restauration ; l'envoi échoue (404), le fichier est recréé avec pour parent la corbeille, la création est refusée et replanifiée sans attente, à l'infini. Correction (`planner.rs`) : un élément à la corbeille du serveur avec une modification locale est examiné même si sa base est la révision à la corbeille, et restauré (jamais montré « dans » la corbeille en attendant) ; `recreate_as_new` met dans « Récupérés » un élément dont le seul emplacement connu est la corbeille. Pour l'enquête, `fuzz.py` gagne `FUZZ_VERBOSE=1` (journaux détaillés, bases locales copiées dans le dossier du cas). Vérifié : test unitaire et EDGE-DL-09, qui échouent tous les deux sans la correction ; rejeu du cas réduit, qui passe ; scénarios DL 8/8. Reste à voir à part : une création refusée en 404 est replanifiée sans délai (la boucle rapide n'a plus de cause connue, mais elle n'a pas de garde-fou).

## 2026-12-24 — Chantier « robustesse » : tests aléatoires et manques du catalogue

Demande de Ben : rendre la synchro très exigeante en non-régression (`points/robustesse.md`). Fait :
- **Tests aléatoires dirigés par un modèle** (`tests/core/fuzz.py`, catalogue § 2 bis) : deux services montés (deux postes) et un client API (Drive web) agissent en même temps sur le même dossier, sous un plan de pannes par service (mandataire : coupure, 5xx / 429, réponse perdue, téléchargement tronqué, lenteur ; arrêts -9). Invariants après stabilisation : arbres identiques, aucun contenu perdu (jeton unique par écriture, « vu avant d'être remplacé » comme seule excuse), pas de doublon inexpliqué, files vides, pas de panique, stabilisation bornée. Graine reproductible, réduction ddmin, rapport HTML, autotest de l'oracle. `bin/test core-fuzz` (court, dans `core`), `core-fuzz-long` (nuit).
- **Décisions** : instances dédiées `robust` / `robust2` (les tests aléatoires créent et détruisent beaucoup, pas sur `edge`) ; oracle par jetons plutôt que par comparaison à un modèle exact de l'état (les règles de conflit du moteur ont des issues légitimes multiples : copie de conflit, « Récupérés », restauration ; on vérifie ce qui ne doit jamais arriver plutôt que l'issue exacte) ; chaque bogue devient un scénario `EDGE-*` et une PR séparée avec un test unitaire.
- **Bogues trouvés** : 3 par le fuzz (BUG-FUZZ-1 à 3, PR #21, #22, #24), 3 par les scénarios des manques (BUG-EDGE-9 à 11). Les manques ⚠ du catalogue sont couverts (EDGE-CR-03/04, ER-04, OF-03/04, SD-14, SE-01, TR-03), sauf la mise à jour interrompue (question Q2).
- **Impasses** : la mise en forme `tc` sur « root » ne ralentit que les envois ; pour freiner les téléchargements il faut une police à l'entrée (`ingress`). Une vraie panne « Wi-Fi perdu » doit tout jeter dans les deux sens : sans paquets entrants jetés, la connexion reste vivante et le test ne prouve rien. `TCP_USER_TIMEOUT` et les keepalive ne se déclenchent que sur une connexion inactive ou avec des données envoyées non acquittées ; mesuré dans EDGE-OF-04 : la lecture bloquée rend la main en ≈ 37 s.
- **Pas vérifié** : Windows (chantier « windows ») ; exécution de nuit pas encore planifiée (Q1).

## 2026-12-26 — Robustesse : exécution de nuit (`bin/nightly`)

Chantier « robustesse », Q1 validée par Ben avec une condition : ne tourner que si `main` a changé. `bin/nightly` (lancé par un minuteur systemd utilisateur à 2 h, `infra/nightly/`, installé par `bin/nightly install`) met à jour le checkout principal en avance rapide, compare `origin/main` au dernier commit testé (`~/.local/state/tdesk-nightly/last-sha`) et s'arrête s'il est identique ; sinon il place un worktree détaché `~/dev/twake-desktop-wt/_nightly` sur ce commit et lance `bin/test core-fuzz-long core-soak`. Publication dans `~/tdesk-nightly/site` (servi par dev-hub sur `tests.tdesk`, derrière Authelia) : résumé, `report.html`, recettes réduites ; tout fichier où une expression régulière voit un jeton (OAuth, Bearer, JWT, clé privée) est remplacé par un avertissement. Sorties complètes, avec les jetons, gardées en privé (700, 7 dernières). Vérifié : essai à blanc avec la suite `lint` (exécution, saut quand `main` n'a pas changé, page d'index, filtre des secrets sur un faux jeton), `test/e2e.sh` de dev-hub (anonyme renvoyé vers la connexion, groupe tdesk lit la page). Pas encore : une vraie nuit (le minuteur attend que `bin/nightly` et les suites `core-fuzz-long` / `core-soak` soient sur `main`).

## 2026-12-26 — Robustesse : BUG-FUZZ-8 (dossier renommé puis supprimé, gardé pour un changement du serveur)

Trouvé par l'exécution courte des tests aléatoires (graine 99476, réduit à 56 actions, reproduit 3 fois sur 3) juste avant la fusion de la PR #28 ; Ben a validé de fusionner #28 et de corriger à part. Rejoué avec `FUZZ_VERBOSE=1` : sur le poste b, la ligne du dossier « D/Été » avait un nom local (« Ω docs ») mais aucune opération en file, et le poste se disait à jour. Le dossier avait été renommé puis supprimé avec son contenu (`rm -r`) : la suppression remplace l'opération de renommage ; un fichier dedans ayant changé sur le serveur, le planificateur annule la suppression du dossier (`untrash_ancestors`, « dossier gardé ») sans toucher au nom local, qui reste pour toujours sans rien pour l'envoyer. Correction (`planner.rs`) : en annulant une suppression locale (`untrash_ancestors`, `untrash_subtree`), un renommage ou un déplacement local sans opération `move` est abandonné ; l'élément reprend le nom et la place du serveur, comme un fichier depuis BUG-FUZZ-3. Une opération `move` encore présente (même refusée ou en échec) garde le sien. Vérifié : test unitaire et EDGE-DL-10, qui échouent tous les deux sans la correction ; rejeu du cas réduit, qui passe ; scénarios DL et MV 21/21. Piste ouverte : BUG-FUZZ-5 (contenu local enregistré sans envoi en file) est de la même famille (une valeur locale qui survit à son opération) et pourrait avoir une cause voisine.

## 2026-12-26 — Index plein texte : chantier clos

- Ben a validé la PR #9 (isolement du processus d'extraction, étape 2, préférences, MuPDF, fichiers jusqu'à 100 Mo) : fusionnée après la fusion de `main` dans la branche (conflits du journal et du catalogue seulement) et une CI verte. La partie Windows était passée par la PR #11.
- Clôture : `bin/stream merge` puis `bin/stream done`. Le worktree `~/dev/twake-desktop-wt/index-plein-texte` portait la branche `stream/index-plein-texte-isolement` (nom différent du worktree) : `bin/stream done` ne supprime que `stream/<nom>`, les branches locales `-isolement` et `-windows` (fusionnées par #9 et #11) sont supprimées à la main.
- Paseo : ce worktree a été créé par `bin/stream`, pas par Paseo. Paseo l'affiche comme espace de travail « worktree » mais ne le gère pas : son archivage automatique après fusion ne vaut que pour ses propres worktrees (`~/.paseo/worktrees/…`). Après `bin/stream done`, il faut archiver l'espace de travail Paseo à la main (ce qui archive aussi la session).
- Suites dans `todo.md` : partage et synchronisation de l'index entre appareils (prochaine exploration), 4 chantiers, 11 améliorations.

## 2026-12-26 — Chantier « windows » : Q1 décidée, chantier fermé

- **Q1** (`points/windows.md`) : une création ou une écriture forcée dans un drive en lecture seule sous Windows (ce que Cloud Files ne sait pas refuser) continue de partir dans « Récupérés/<drive> » du Drive de l'utilisateur, le fichier du drive revenant à la version du serveur. Écartés : laisser le fichier non synchronisé sur un seul poste, et effacer la version locale (Windows a déjà accepté l'écriture, ce serait une perte silencieuse). Rien à changer dans le code (comportement livré par la PR #20).
- **Carnet de dev** : la session déclarée dans l'en-tête n'est prévenue d'office que si son dossier de travail Paseo est dans le worktree du fichier ; une session lancée par Paseo dans son propre worktree (`~/.paseo/worktrees/…`) qui travaille dans `~/dev/twake-desktop-wt/<chantier>` doit être choisie à la main à la soumission.

## 2026-12-26 — Robustesse : BUG-FUZZ-9 (création renvoyée après une réponse perdue)

En reprenant BUG-FUZZ-5 : son cas réduit ne reproduit plus rien (4 rejeux, aucun élément ignoré par le planificateur : la cause de l'état incohérent reste inconnue, la protection de #30 reste en place). Le cas complet (graine 31) échoue 2 fois sur 2 sur autre chose : un même contenu dans `/Note.txt` et `/x`. Le poste b a été tué pendant que la création de « Note.txt » était en route ; le serveur l'a faite quand même, et b, sans réponse, a renommé le fichier puis l'a recréé. Le scénario de départ (renommage pendant une création retardée, sans arrêt) passe : le défaut est la réponse perdue. Sur un vrai serveur, le flux apporte d'abord le fichier créé ; le planificateur le prend pour le fichier d'un autre et renomme le local « (conflit …) » : deux copies identiques, que l'oracle tolérait comme copie de conflit. Correction (`ops.rs`, `store.rs`, `planner.rs`) : `ops.sent_at` noté avant l'envoi d'une création (schéma 10) ; au renvoi, recherche dans le dossier d'un fichier de même contenu et même taille, inconnu ou seulement arrivé par le flux, repris comme réponse (`adopt_remote` fusionne la ligne du flux) ; `fix_name_clashes` ne renomme plus une création envoyée dont le jumeau a le même contenu. Vérifié : deux tests unitaires et EDGE-ER-06, qui échouent sans la correction ; scénarios ER, MV, NM 21/21 ; le premier tour du cas complet passe. Le cas complet trouve ensuite un autre défaut (tour 3 : une écriture de Drive web retrouvée dans la corbeille), à traiter à part. Pas couvert : les dossiers (une création de dossier à la réponse perdue donne encore un dossier « (conflit …) » vide).

## 2026-12-26 — Robustesse : BUG-FUZZ-10 (fichier ajouté par le serveur dans un dossier supprimé localement)

- **Trouvé** en rejouant en entier le cas de la graine 31 après la correction de BUG-FUZZ-9 : au tour 3, un fichier créé par Drive web dans `sub/Dossier` finissait dans la corbeille, parce que le poste b avait fait `rm -r sub/Dossier` sans l'avoir vu.
- **Cause** : un `rm -r` devient une seule opération « corbeille » sur le dossier. Le planificateur ramenait déjà le dossier quand un enfant **connu** avait été modifié sur le serveur (BUG-EDGE-4, EDGE-DL-01), mais pas quand le serveur y avait ajouté un **nouvel** enfant : invisible sous un dossier supprimé, celui-ci partait à la corbeille avec lui. Ce n'est pas qu'une course : le scénario la reproduit à coup sûr avec le service en pause (le flux apporte le fichier avant l'envoi de la suppression).
- **Correction** (`planner.rs::keep_folders_for_unseen_items`) : sous Linux (`rmdir` exige un dossier vide) comme sous Windows (`trash_local_tree`), chaque enfant visible est marqué supprimé avant le dossier ; un enfant serveur encore vivant, non déplacé localement, sous un dossier supprimé localement est donc arrivé après, et les dossiers au-dessus reviennent comme pour BUG-EDGE-4.
- **Tests** : `planner.rs::rm_r_of_a_folder_keeps_a_file_the_server_added_meanwhile` et EDGE-DL-11, qui échouent sans la correction ; DL, MV et TY 26/26 ; Rust 177 tests, clippy et fmt verts.
- **Reste ouvert** : un fichier ajouté entre la lecture du flux et l'envoi de la suppression (fenêtre de quelques dixièmes de seconde) part encore à la corbeille. Fermer cette fenêtre demanderait de lister le dossier sur le serveur avant de le supprimer ; à faire si le fuzz la retrouve.
- **EDGE-MV-11** (échec intermittent vu dans la suite complète) : 10 passages sur 10 réussis quand il tourne seul, l'échec ne se reproduit pas hors de la suite. Il reste suivi par les exécutions de nuit.

## 2026-12-26 — Index plein texte : isolement de l'extraction sous macOS

- **Pourquoi maintenant** : l'ADR 032 laissait macOS sans extraction des PDF et des documents Office, faute d'isolement. Le portage macOS (issue #15) en a besoin pour la recherche dans le contenu.
- **Choix** (ADR 032, partie macOS) : le processus fils s'applique le bac à sable du système (`sandbox_init`), tout refusé, avant de lire. Mesuré avant d'écrire : le profil tout fait `kSBXProfilePureComputation` tue le processus sous macOS 27, un profil d'une ligne marche ; il laissait lire les informations des autres processus (chemin, arguments), refusées en plus ; `RLIMIT_AS` et `RLIMIT_DATA` sont refusés par macOS, la mémoire est donc surveillée par le service.
- **Code** : `sandbox/macos.rs` (nouveau) ; `sandbox/unix.rs` reprend l'attente du fils écrite pour Linux, commune aux deux ; Linux et Windows sans changement de comportement.
- **Vérifié** : la sonde sur un Mac M4 Pro sous macOS 27.2 (4 essais), avec ses témoins.
- **Reste** : brancher l'index dans le service macOS (avec le portage).

## 2026-12-27 — Portage macOS : la recherche dans le contenu

- **Fait** : le service du Mac alimente l'index plein texte et répond à `search.query`, `search.status` et `search.reindex`. Il lit les contenus dans le dossier Twake Drive, là où macOS les garde, et ne fait jamais rien télécharger (`core/README.md`, § « Index plein texte », point macOS).
- **Changé dans l'indexeur commun** : `Contents::locate`, demandé juste avant l'extraction, dit où lire le contenu, ou qu'il n'est plus là. Un lot peut durer plusieurs minutes et un fichier être libéré entre-temps : il est alors sauté, sans être noté en échec, sous Windows aussi.
- **L'ADR 037 disait « au passage, pendant le téléchargement ou l'envoi »** : corrigée. Lire dans le dossier évite une copie, et retrouve aussi ce qui avait été téléchargé avant l'index.
- **Vérifié** dans le vrai dossier du Finder (application signée, macOS 27.2.1, serveur local) : un PDF ouvert est retrouvé par un mot de son texte 11 s après sa lecture, un texte en 10 s ; un fichier jamais ouvert n'est pas téléchargé ; un fichier libéré reste retrouvé et n'est pas téléchargé de nouveau ; une nouvelle version remplace l'ancienne en 41 s (l'indexeur laisse une minute entre deux indexations du même fichier) ; un fichier écrit sur le Mac est retrouvé en 11 s.

## 2026-12-27 — Portage macOS : une suite qui essaie le vrai Finder

- **Fait** : `bin/test macos-finder` (`tests/macos/finder.py`). Elle démarre un petit serveur Twake dans Docker (`tests/macos/stack.sh`, 10 secondes), connecte un compte à elle, puis fait dans le dossier du Finder ce que ferait l'utilisateur : lire, enregistrer (dont à la façon de Word), déplacer, jeter, remettre, étiqueter, chercher. Elle change des choses chez Twake pendant ce temps, coupe le réseau, tue le service, et compare les deux côtés. 16 scénarios en 3 minutes, plus un à demander (100 000 éléments).
- **Pourquoi pas `bin/stack`** : il lui faut un nom de domaine et son certificat. Ici, tout reste en HTTP sur le Mac.
- **Trouvé dès le premier passage : un dossier plein jeté sur le Mac revenait aussitôt.** Depuis BUG-FUZZ-10, le planificateur ramène un dossier supprimé ici s'il contient un élément vivant, parce que Linux et Windows marquent chaque enfant supprimé avant le dossier. macOS, lui, supprime le dossier en un seul geste. Aucun essai unitaire ne le voyait : ceux du Mac n'appelaient pas le planificateur à la fin d'un cycle. Ils le font maintenant.
- **Correction** (`replicated_fs.rs`, `planner.rs`) : sur le Mac, ce que Twake ajoute, déplace ou modifie est noté à son arrivée (table `replica_news`, remplie par déclencheurs), et seul cela ramène le dossier, en entier. Ni nos propres envois, ni une nouvelle révision au même contenu. Rien ne change sous Linux et Windows. Écarté : marquer chaque enfant, comme eux. La corbeille du Mac montrerait alors chaque fichier à part, et jeter un gros dossier demanderait une ligne par fichier.
- **Pas couvert** : les menus du Finder (dont « Remettre »), les drives partagés, une mise à jour de l'application.

## 2026-12-27 — Moteur : ce qui change pendant qu'une requête est en route

- **Trouvé en relisant le moteur** (Linux et Windows aussi), à partir d'un échec de l'essai « Enregistrer » dans le vrai Finder : un éditeur qui écrit à côté puis renomme par-dessus l'original peut le faire pendant que la création du fichier temporaire est en route. La réponse redonnait alors au document l'identité du fichier temporaire, et sa nouvelle version ne partait jamais. Quatre cas voisins avaient la même cause (BUG-RENAME-1).
- **Règle** : la réponse d'une requête va à la ligne qui porte, à ce moment-là, l'élément pour lequel elle est partie. BUG-FUZZ-6 ne l'appliquait qu'à trois requêtes, en ignorant la réponse ; elle vaut maintenant pour toutes. Ce que plus aucune ligne ne porte part à la corbeille Twake dans le même passage de la file, avant que le flux ne le ramène.
- **Aussi** (BUG-RENAME-2) : un fichier renommé par-dessus un autre garde ce qui était attaché à la cible (« toujours disponible », favori, conflit ouvert), et dans un drive partagé le fichier laissé derrière va bien à la corbeille (schéma 11, `ops.remote_drive`).
- **Essai de BUG-FUZZ-6 adapté** : il vérifiait qu'une seule requête partait. L'élément laissé derrière part maintenant à la corbeille tout de suite, il vérifie les deux.
- **Vérifié** : dix essais unitaires échouent sans la correction et passent avec. Les suites contre un vrai serveur ont été passées le lendemain (entrée du 28 décembre).

## 2026-12-27 — Portage macOS : enregistrer en renommant par-dessus, fichier oublié, dossier verrouillé

- **Trouvé par la suite du Finder** (scénario `save`) : un éditeur qui écrit à côté puis renomme par-dessus l'original créait un nouveau document chez Twake dès que le fichier neuf avait plus d'une demi-seconde. L'ancien partait à la corbeille, avec son historique et ses partages (BUG-MAC-1). macOS demande dans ce cas de supprimer l'un puis de créer ou de renommer l'autre, sans dire que l'un remplace l'autre.
- **Règle** : une suppression directe (sans passer par la corbeille) attend 5 secondes avant de partir. Un fichier qui prend entre-temps le même nom dans le même dossier est une nouvelle version du document. Conséquence acceptée : un fichier supprimé puis créé de nouveau sous le même nom dans ce délai est aussi une nouvelle version.
- **Une suppression dit maintenant quelle version le Mac avait** : si Twake en a reçu une autre entre-temps, elle n'est plus supprimée sans avoir été vue.
- **Fichier oublié par macOS** (BUG-MAC-2) : un programme renomme un fichier, puis en écrit un autre sous l'ancien nom. macOS donne le document au fichier neuf et, s'il a déjà traité le nouveau nom de l'original, ne le regarde plus jamais : il restait sur le Mac sans arriver chez Twake. Le service le lui fait revoir en reposant sa date. Écarté : relire tout le dossier à chaque renommage.
- **Dossier que macOS laisse verrouillé** (BUG-MAC-3) : trouvé par hasard, en remplaçant l'application d'essai pendant que des fichiers arrivaient. Plus rien ne circulait, sans message. Le superviseur le voit maintenant et fait recharger l'extension.
- **Vérifié** dans le vrai dossier (application signée, macOS 27.3.1, serveur local) : l'original renommé puis remplacé 0, 0,3, 1,5 et 3 secondes plus tard, avec ou sans échange de fichiers auparavant, 15 essais sur 15 ; scénarios `save`, `word`, `delete`, `trash` et `trash_twice`.
- **Reste** : le vrai Word pour Mac n'a pas été essayé (la suite imite sa façon d'enregistrer) ; le superviseur n'a pas encore eu à débloquer un vrai dossier.

## 2026-12-27 — Portage macOS : le menu et les badges du Finder

- **Fait** : cinq entrées au clic droit (« Résoudre le conflit… », « Toujours conserver sur cet appareil » ou « Libérer de l'espace », « Ouvrir dans Twake Drive », « Partager via Twake… ») et trois badges (conflit, en attente d'envoi, toujours conservé). Détail dans [`macos/README.md`](../macos/README.md), § « Le menu et les badges du Finder ».
- **Deux entrées de plus que sous Linux et Windows** : « Ouvrir dans Twake Drive » et « Partager via Twake… » ouvrent la fenêtre Drive sur l'élément. L'architecture prévoyait la seconde pour tous les systèmes.
- **Pas de type d'adresse déclaré à macOS** : le service lance l'application en lui donnant l'adresse. Une page web ne peut donc pas s'en servir pour ouvrir nos fenêtres.
- **Après une mise à jour, macOS garde ce qu'il sait de chaque élément** : les entrées et les badges ne seraient apparus que sur les fichiers modifiés depuis. Le service redit donc, une fois, ce que contiennent les dossiers ouverts sur ce Mac. Écartés : tout redire (110 000 éléments prendraient environ 9 minutes à macOS) ; repartir d'un dossier neuf (les fichiers téléchargés seraient perdus).
- **Position refusée** (plus de 30 jours sans demande de macOS) : macOS ne relit pas tout, contrairement à ce que nous pensions, il repart de la position courante. Le même mécanisme lui redit ce qu'il montre. Limite acceptée : un fichier jamais téléchargé, supprimé ou déplacé pendant ce temps, reste montré jusqu'à ce qu'on l'ouvre.
- **Vérifié** dans le vrai Finder (application signée, macOS 27.3.1, serveur local, Drive 1.114.0) : chaque badge et chaque entrée, application ouverte ou fermée, pour un fichier et un dossier, dans le Drive personnel, un drive partagé et un fichier reçu seul ; une mise à jour : 182 éléments redits, aucun téléchargement perdu, un changement en attente envoyé ensuite.
- **Reste** : les badges utilisent des images fournies par macOS, pas encore vues sous macOS 15 et 26.

## 2026-12-27 — Worktrees des chantiers créés par Paseo (ADR 038)

- **Constat** : pour un même chantier, Paseo (isolation « worktree ») et `bin/stream new` créaient chacun leur worktree. Cela donnait deux copies, et une session déclarée dans un dossier qui travaillait dans l'autre : le Carnet de dev ne savait plus quelle session prévenir.
- **Décision de Ben (ADR 038)** : Paseo crée et retire les worktrees des sessions.
  - `paseo.json` : branches `stream/<nom>`, `bin/stream setup` à la création, `bin/stream teardown` (libère les VM) à l'archivage.
  - Nouvelles commandes `bin/stream adopt` (fichier de décisions créé à partir de la branche) et `bin/stream prune` (branches fusionnées).
  - `pr`, `merge` et `done` retrouvent le worktree par sa branche.
  - `bin/stream new` reste pour qui travaille sans Paseo.
- **Analyse du comportement de Paseo** : `~/dev/agent-workflow/docs/worktrees-paseo.md`.
- **Vérifié** :
  - `adopt` dans une copie jetable : crée le fichier avec l'identifiant de la session, sans effet à la seconde exécution ; refuse une branche qui n'est pas `stream/<nom>` ;
  - recherche du worktree par sa branche, pour les worktrees de Paseo comme pour ceux de `twake-desktop-wt` ;
  - `prune --dry-run` : ne garderait à supprimer que `stream/stream-merge-fix`, déjà fusionnée.
- **Non vérifié** : la création d'un vrai espace de travail Paseo avec ce `paseo.json` (setup, nom de branche) ; à voir au prochain chantier.

## 2026-12-27 — Documentation générale alignée sur le service Windows

Après la clôture du chantier « windows » (PR #20, #44), plusieurs documents généraux décrivaient encore l'état d'avant : `core/README.md` (« Windows n'a pas encore de partages ni de drives partagés »), `app/README.md` (`drives.refused` et `ops.revert` annoncés absents sous Windows), le dossier d'architecture (crate `cloud-filter` « à valider », rien sur la lecture seule sous Cloud Files), et les renvois de `CLAUDE.md`, `app/README.md` et `specs/multi-compte.md` au chantier `windows` pour le multi-compte, qui ira dans un chantier à part. Corrigés ; la mise à jour de la documentation générale du multi-compte (architecture, paquets Linux, parcours utilisateurs, README racine) est confiée au futur chantier multi-compte Windows.

## 2026-12-27 — Robustesse : première exécution de nuit, BUG-FUZZ-11 et deux faux positifs de l'oracle

- **La nuit a tourné** (2 h 00 à 5 h 41, sur `ad06df9`) : `core-fuzz-long` avec 11 cas, dont 5 réussis, 5 en échec réduits automatiquement et 1 erreur de l'outil ; `core-soak` : descripteurs stables, mais mémoire passée de 128 à 225 Mo en 30 min, à examiner.
- **BUG-FUZZ-11** (cas 1, 31 actions, 3 fois sur 3) : un fichier renommé sur le serveur puis mis à la corbeille pendant une modification locale était restauré, mais le poste gardait le nom provisoire affiché en attendant la restauration. Corrigé à la réponse de la restauration (`Store::drop_overrides_without_move`) ; tests `ops.rs::restore_takes_the_name_the_server_gave_before_trashing` et EDGE-DL-12, qui échouent sans la correction. Le cas 1 réduit passe 3 fois sur 3.
- **Faux positifs de l'oracle** (PR séparée) : le cas 2 (10 actions) venait du `rm -r` du modèle, qui lisait le dossier puis le relistait pour le supprimer ; un fichier arrivé entre les deux était effacé sans être compté comme vu. L'erreur de l'outil (cas 9) était un 404 sur un fichier disparu pendant la lecture des contenus.
- **BUG-FUZZ-12** (cas 0, 100 actions) : une création de dossier dans un dossier mis à la corbeille sur le serveur depuis la dernière lecture du flux échouait définitivement sur le 404 du serveur ; le dossier et son contenu étaient perdus, sur le serveur comme sur le poste. Elle attend désormais le planificateur, comme une création de fichier ; tests `ops.rs::folder_creation_in_a_folder_gone_on_the_server_waits_for_the_planner` et EDGE-DL-13, qui échouent sans la correction.
- **Cas 6 et 10** : ils passent en journée, même sans les corrections (cas 6) ; leurs échecs de la nuit dépendent du timing. Le cas 6 relève du même faux positif que le cas 2 (le flux apporte une nouvelle version entre la lecture du modèle et la suppression) ; le cas 10 (nom différent entre poste et serveur) ressemble à BUG-FUZZ-11 et passe avec sa correction. Les cas 0 et 1 sont gardés dans `~/.local/state/tdesk-robustesse/cases/`.
- **EDGE-MV-10** : sa vérification « pas de 412 dans le journal » trouvait « 412 » dans un horodatage (`…54.412638Z`) ; elle cherche maintenant un 412 dans un message.
- **Encore à analyser** : la hausse de mémoire de `core-soak` (128 à 225 Mo en 30 min).

## 2026-12-28 — Portage macOS : un fichier restauré pendant que la corbeille du Mac se vide

- **Trouvé par la suite du Finder** (scénario `trash`, un échec sur trois passages, le Mac étant chargé) : un fichier jeté, effacé de la corbeille du Mac, puis restauré aussitôt depuis le web repartait à la corbeille de Twake (BUG-MAC-4). macOS demande la suppression quelques secondes après le geste. Si la restauration arrivait avant, le service voyait un fichier à sa place et croyait à une suppression directe.
- **Règle** : la version que macOS a d'un élément dit s'il était dans la corbeille. S'il n'y est plus, la suppression est refusée et macOS le remet à sa place, comme Apple le prévoit.
- **Vérifié** dans le vrai Finder, le même geste répété dans huit dossiers en parallèle : les 7 fichiers restaurés étaient perdus avant la correction ; après, les 29 sont revenus en 0,2 à 2,2 secondes, 21 suppressions ayant été refusées.

## 2026-12-28 — Portage macOS : mises à jour pendant que des fichiers arrivent

- **But** : voir le superviseur débloquer un dossier que macOS a laissé verrouillé (BUG-MAC-3). Il n'a pas eu à le faire. L'application a été remplacée six fois pendant que des fichiers arrivaient : la base du dossier s'est verrouillée à chaque fois, macOS a redémarré lui-même son service Fichiers, et le dossier remarchait après 16 à 48 secondes. La réparation du superviseur reste pour le cas où macOS ne le fait pas, vu une fois le 27 décembre.
- **Trouvé en lisant le journal du superviseur** (BUG-MAC-5) : un service parfois non lancé, ou arrêté aussitôt, puis relancé 2 secondes plus tard. Une connexion refusée était fermée deux fois, et la seconde fermeture pouvait toucher le fichier ou la connexion d'un autre fil. Corrigé.

## 2026-12-28 — Moteur : les suites Linux de la branche du portage, contre un vrai serveur

- **Fait** : seize suites de `tests/core/` (`read`, `write`, `tree`, `conflicts`, `cache`, `sharing`, `names`, `recovery`, `editlock`, `drives`, `edge`, `nm`, `keyring`, `inval`, `bigfile` avec 256 Mo, `revoke`) passées dans Docker sur le Mac, contre un cozy-stack 1.6.78 local, en http. Aucun défaut du moteur. Trois scénarios d'`edge` ont échoué par leur propre faute.
- **EDGE-MV-11** : depuis BUG-RENAME-1, le fichier laissé derrière part à la corbeille dès la réponse à son déplacement. L'autre poste du scénario écrivait une seconde plus tard, dans un fichier déjà jeté. Le mandataire retient maintenant aussi cette suppression, et l'autre poste écrit pendant ce temps : le serveur refuse la suppression, partie avec l'ancienne révision, et la modification reste.
- **EDGE-SD-01** (un échec, le Mac étant très chargé) : après `kick`, `settle` acceptait la fin d'un cycle commencé avant, qui avait déjà lu le serveur ; les fichiers sont arrivés 1,3 seconde après la vérification. `settle` attend maintenant un cycle commencé après le dernier `kick`, pour toute la suite.
- **EDGE-CR-01** (un échec sur six passages) : le scénario lisait le nombre d'envois en attente dans `status.json`, écrit au début d'un cycle ; un fichier arrivé juste après est envoyé par ce cycle sans y être compté. Il attend maintenant que le fichier soit à l'état `syncing`, lu en direct.
- **Reste** : `bin/test core` sur le serveur, avant la fusion.

## 2026-12-28 — Robustesse : BUG-SOAK-1, la mémoire du service grimpait avec l'index plein texte

- **Constat** (`core-soak` de la nuit du 2026-12-27, Q5 de `points/robustesse.md`) : EDGE-TR-03, 30 min d'éditions en boucle, voit la mémoire du service passer de 128 à 225 Mo sans palier.
- **Diagnostic, par élimination** :
  - 10 min avec l'index : de 19 à 155 Mo ; sans l'index (`index_enabled` coupé) : 21 à 22 Mo. La synchro seule est saine.
  - Mémoire allouée seule (`RssAnon`) : de 5 à 128 Mo. Ce ne sont donc pas les fichiers de l'index projetés en mémoire.
  - Hypothèse « segments qui s'accumulent » écartée par un test isolé : 2 000 passes d'écriture, 20 segments, mémoire stable ; pas de threads perdus non plus.
  - Avec `MALLOC_ARENA_MAX=2` : plat (38 à 40 Mo). C'est la fragmentation de l'allocateur de la glibc : chaque passe de l'indexeur ouvrait une session d'écriture tantivy neuve, avec ses threads ; l'allocateur leur donnait de nouvelles zones et gardait la mémoire libérée.
- **Correction** (`twake-index/src/indexer.rs`) : une seule session d'écriture, gardée d'une passe à l'autre et abandonnée après une erreur (ses changements non validés partent avec, comme ceux de l'état). Plutôt que borner l'allocateur (`mallopt`), qui ne vaut que pour la glibc et cache la cause.
- **Test** : EDGE-TR-03 mesure désormais la mémoire allouée (`RssAnon`). 10 min : de 5 à 34 Mo avec la correction, contre 5 à 128 Mo sans.
- **Vu en route** : la nuit du 2026-12-28 est restée bloquée de 3 h 53 à 8 h 45. Le service d'un poste, tué par le plan de pannes (`kill -9`), ne pouvait pas finir de mourir : un de ses threads attendait le verrou d'une page de cache, que tenait une lecture de l'outil, laquelle attendait la réponse du service. Le montage restait ouvert et la lecture attendait indéfiniment. Débloqué en coupant la connexion FUSE (`/sys/fs/fuse/connections/<n>/abort`, qui appartient à l'utilisateur). À traiter à part : un service qui plante chez un utilisateur peut laisser le même montage coincé ; et l'outil de test doit couper la connexion après un arrêt brutal et borner sa durée totale (les réductions de cas dépassent leur budget).

## 2026-12-30 — Bande blanche sous la barre de l'éditeur Office (chantier zone-blanche-editeur-oo)

- **Constat (Ben)** : une bande blanche vide entre la barre de titre de la fenêtre d'édition et l'éditeur OnlyOffice.
- **Cause** : le bandeau d'état (`#banner`) est masqué par l'attribut `hidden`, mais la règle `#banner { display: flex }` de `editor.css` l'emporte sur la règle du navigateur `[hidden] { display: none }` : le bandeau vide gardait ses marges et sa bordure (19 px).
- **Correction** : `[hidden] { display: none !important; }` en tête de `editor.css`, valable aussi pour les fenêtres surgissantes (« À propos », mode) si on leur donne un jour un `display`.
- **Vérifié** : en Chromium headless avec la feuille de style, 19 px avant, 0 px après. Pas revu dans l'application réelle.

## 2026-12-30 — Chantier « contrib-mmaudet » : contributions macOS de Michel-Marie Maudet

- Sept PR ouvertes par Michel-Marie Maudet (contributeur extérieur, portage macOS) : #34 (ADR 037), #33, #35, #36, #42, #43, #52. Aucune CI n'avait tourné (premier contributeur, approbation du propriétaire requise) : vérifiée sans risque (`pull_request`, lecture seule, aucun secret) puis autorisée (Q7).
- Relecture du code des six PR de correction : rien de bloquant, aucune perte de données trouvée ; remarques dans `points/contrib-mmaudet.md` (« État »). #52 touche au coffre des jetons : relecture de Ben.
- Ben accepte l'ADR 037 (Q1-Q6 de `points/macos.md`) : service permanent par compte sur macOS, macOS 15 minimum sur Apple Silicon, bibliothèque commune Linux/macOS, équipe Apple LINAGORA, dossier Applications obligatoire, durcissement des jetons avant diffusion publique (`todo.md`). Reporté dans la PR #34 par un commit sur sa branche.
- « Garder ma version » (#36) : la version écartée va dans la corbeille, pas dans l'historique : l'historique de cozy-stack n'est pas plus sûr (versions étiquetées effacées par « libérer de l'espace » ou un contexte à zéro version), et toute version écartée va déjà à la corbeille (Q10).
- Nouvel espace de test `mac` (`bin/stack reset mac`) pour essayer le Mac contre un espace hébergé (Q1).
- **Suite (même jour)** : `bin/test all` sur `main` + les sept PR fusionnées localement : 18 suites vertes sur 19 ; le seul échec (`core-fuzz`, cas `17152-4`) se reproduit aussi sur `main` (2 fois sur 12) : course entre une mise à la corbeille et une modification du serveur (409 de cozy-stack, fichier listé sans contenu), notée dans `todo.md`, et l'outil de test la masquait en « erreur du banc » (corrigé). #33, #36, #42, #43 fusionnées ; #34 après mise à jour sur `main` ; #35 attend un clic de Ben (elle modifie `ci.yml` et le jeton `gh` du serveur n'a pas le droit `workflow`) ; #52 attend sa relecture (coffre des jetons).
- **Suites faites dans ce chantier** : le lanceur suit l'ordre `apps.sort` de l'espace comme Accueil (Q12) ; un drive partagé refusé (403/404) ne retient plus les suppressions des autres drives du même propriétaire, services Linux et Windows (Q11, scénario EDGE-SD-15, qui échoue sans la correction).
- **Pas vérifié** : `edge_win.py` (cas particuliers sous Windows) ne démarre plus dans la VM, y compris sur `main` avant ces PR (point ouvert dans `todo.md`) ; la CI `windows-packages` compile le code Windows.

## 2026-12-30 — Deux instances du client sur la VM Ubuntu (chantier single-instance)

- **Constat (Ben)** : deux « installations » du client sur la VM Ubuntu. En fait un seul paquet, mais deux instances depuis le 2026-12-24 (deux icônes Twake dans la barre du haut) : l'application lancée à 08:48, puis une seconde démarrée à 10:07 par le raccourci GNOME du lanceur (`--launcher`), qui aurait dû passer la main.
- **Cause, reproduite** : le verrou d'instance unique d'Electron sous Linux (ProcessSingleton de Chromium). (1) Un nouveau lancement qui ne joint pas le socket de l'instance lancée la croit morte : Chromium vérifie que le processus est « chrome » par le nom de l'exécutable, toujours faux pour `twake-desktop-ng`, et prend le verrou sans réessayer. (2) Une instance qui se termine efface les fichiers `Singleton*` du dossier de données, même ceux d'une autre instance. Une fois l'instance restante privée de verrou, chaque lancement en ajoute une. Le 2026-12-24, des relances depuis SSH (unités `tdesk-demo-app*`) ont dû produire cet enchaînement ; pas de trace plus précise.
- **Correction** (`app/src/main/instance.ts`) : sous Linux, notre propre socket dans `$XDG_RUNTIME_DIR`, publié par `link(2)` (de deux lancements simultanés, un seul publie), retiré seulement par son propriétaire, remplacé s'il ne répond plus (connexion refusée). Le second lancement transmet sa ligne de commande avant toute initialisation et avant la relance X11. Écartés : un socket abstrait (sans fichier, mais n'importe quel utilisateur du poste peut prendre le nom) ; garder le verrou d'Electron en plus (deux mécanismes).
- **Vérifié** : tests unitaires, e2e du lanceur (nouveau cas : fichiers du verrou d'Electron supprimés pendant que l'application tourne), paquet sur la VM Ubuntu (lanceur, relance simple, relance X11, reprise après `kill -9`).

## 2026-12-30 — Chantier « icones-fenetres-apps » : chaque fenêtre d'application avec l'icône de son application

- Demande de Ben : les fenêtres des applications Twake montraient toutes l'icône Twake. Désormais l'icône publiée par l'espace (`GET /apps/` → `links.icon`, SVG le plus souvent) est dessinée une fois dans une fenêtre cachée (canevas, pas de réseau ; Electron ne lit pas le SVG), gardée en PNG et .ico par compte (`icons/`, nom = empreinte de la source : hors ligne et mises à jour d'icône), posée sur la fenêtre (`app/src/main/app-icons.ts`).
- Windows : l'AppUserModelID par application existait ; il reçoit l'icône et une commande de relance `--app=<slug> [--account=<id>]` (nouvelle option, aussi transmise à une instance déjà lancée).
- Linux : impasse de l'icône de fenêtre seule (_NET_WM_ICON) sous GNOME, qui regroupe par WM_CLASS et prend l'icône de l'entrée de bureau ; et Electron n'a pas de classe par fenêtre. Solution : classe X11 propre posée par un petit script Python (libX11 par ctypes, même principe que l'aide du lanceur) + entrée de bureau cachée par application (`window-class.ts`), retirée avec le compte. Vérifié à la main puis avec le paquet sur la VM Ubuntu (GNOME 46) : GNOME relit seul une entrée neuve en quelques secondes. Wayland natif : impossible (identifiant du processus).
- Questions à Ben (`points/icones-fenetres-apps.md`) : fenêtres Office (Q1), entrées visibles ou non (Q2), macOS (Q3).
- Réponses de Ben (Q1-Q3 : ok). Q1 : les fenêtres de l'éditeur Office prennent l'icône du type de document (icônes de fichiers de Twake Drive, `@linagora/twake-icons`, rendues en SVG à la construction : pas de React dans le processus principal), sans groupe séparé ; vérifié par `bin/e2e office` (`assets,offline`). Q2 : entrées de bureau cachées, inchangé. Q3 : macOS noté dans `todo.md`.
- 2026-12-31 — Retour de Ben (« sur Ubuntu, Drive, un document et Accueil ont la même icône ») : la VM tournait une version de `main` installée après mon essai. Avec la branche, deux vrais défauts : les documents Office groupés avec Twake Desktop NG gardaient son icône dans le dock (désormais un groupe par type, `app.twake.desktop.ng.office-<ext>`, Q4), et GNOME 46 ne regarde pas toujours de nouveau une fenêtre ouverte quand son entrée de bureau apparaît (la fenêtre restait rattachée à un autre groupe par son processus) : la classe est reposée 4 s et 12 s après l'écriture d'une entrée neuve, en passant par une classe temporaire. Vérifié sur la VM Ubuntu avec des entrées neuves. Accueil a pour icône la marque Twake, publiée par l'espace (Q5). Windows : icônes vérifiées à l'écran (VM, installateur de la CI) ; vérifications automatiques gênées par une VM à court de mémoire.
- 2027-01-01 — Ben a essayé sur les VM Ubuntu et Windows : tout est bon. Q4 et Q5 appliquées (un groupe par type de document ; Accueil garde l'icône de l'espace). Branche remise à jour sur `main` (instance unique par socket, #57 : `--app` passe par le même chemin), fusion (PR #56), chantier clos.
## 2026-12-30 — Service commun : remis à jour sur `main`, avant sa PR

- **Décision de Ben** (Q4 de `points/macos.md`) : ok pour la bibliothèque `twake-service`, dans sa propre PR, avant celle du portage macOS.
- **Repris de `main`**, jusqu'à la #54 : ce qui a changé depuis le 2026-12-24 dans `engine.rs`, `rpc.rs` et `search_rpc.rs` de `twake-sync` est maintenant dans `twake-service`. Comparés à ceux de `main`, ces trois fichiers ne diffèrent que par les appels au cache du noyau, qui passent par `Vfs`, et par des commentaires.
- **Vérifié** (Linux, dans Docker sur un Mac) : `cargo test --locked`, 198 réussis et 4 ignorés ; clippy et fmt verts.
- **Visionneuse** : la ligne « Chantiers » de `docs/index.html` avait perdu deux crochets à la fusion de la #34 puis de la #54, et le script de la page ne se compilait plus. Réparé ici.
- **Pas relancé** : les suites de bout en bout (`tests/core`), l'application et les paquets.

## 2026-12-30 — Portage macOS : `main` repris, avec les PR encore ouvertes

- **Fait** : la branche du portage contient `main` jusqu'à la #54, les #35, #52, #58 et #59, et la lecture des drives partagés quatre à la fois, reprise sur la #54.
- **Drive refusé** (décision Q11 de `points/contrib-mmaudet.md`) : la règle vaut aussi pour le service du Mac, qui partage ce code. Un drive refusé ne retient plus les suppressions des autres drives du même propriétaire ; un drive en panne les retient toujours.
- **Lanceur** : l'ordre `apps.sort` de la #54 et les corrections de l'application vont ensemble.
- **Vérifié sur un Mac** : Rust, 292 tests réussis et 3 ignorés ; Swift, 56 réussis ; application, 252 réussis et 3 sautés. Aucun échec.
- **Vérifié sous Linux** (Docker, sur le même Mac) : Rust, 299 tests réussis et 4 ignorés ; clippy et fmt verts.
- **Les seize suites de `tests/core`**, contre un cozy-stack 1.6.78 local, trois voies à la fois : quinze réussissent entièrement. `edge` : 71 scénarios sur 72, dont EDGE-SD-15. EDGE-ER-02 a dépassé son délai de 30 s pendant que le serveur local était presque arrêté sous la charge. Rejoué sans autre suite en parallèle, son groupe réussit : 32 scénarios sur 32.
- **Windows** : clippy vert pour `x86_64-pc-windows-gnu`. Rien n'y a été essayé.
- **Suite du Finder**, sur l'application reconstruite : 147 vérifications sur 147, 17 scénarios, 128 s.
- **Trouvé et corrigé** (BUG-MAC-6) : sur un Mac très chargé, un document enregistré par remplacement pouvait encore partir à la corbeille Twake, le fichier neuf devenant un autre document. Aucun contenu perdu, mais l'historique et les partages restaient sur l'ancien. La réponse à la suppression avait pris plus que les 5 secondes d'attente. Le service regarde maintenant si un autre fichier est déjà à la place, et attend alors deux minutes.
  - Reproduit en prenant la base 6 s pendant la suppression, douze essais à la fois, avant et après la correction. Le nom n'a été pris après ce délai que dans une partie des essais : 4 sur 5 donnaient un autre document avant, aucun sur 6 après.
  - Tests Rust avec la correction : 293 réussis sur le Mac, 300 sous Linux, aucun échec ; clippy et fmt verts.
  - Suite du Finder avec la correction : un premier passage à 145 sur 147, parce que macOS avait suspendu pour 5 minutes les téléchargements des éléments conservés (§ 4 bis du catalogue) ; le suivant, 147 sur 147.
  - Mac chargé exprès (charge moyenne de 100) : enregistrements et suppressions rejoués, 50 vérifications sur 50, dont 15 remplacements.
  - Les seize suites de `tests/core` rejouées avec la correction : toutes réussissent, `edge` avec 72 scénarios sur 72. `bigfile` a été lancée avec un fichier de 1 Go. Avec 256 Mo, l'envoi finit en 1,5 s environ : le test, qui veut trois relevés de la progression, a échoué deux fois sur trois.
- **Premier essai d'écriture sur un serveur hébergé** : l'espace `mac` de la stack de test de Ben, les scénarios de la suite du Finder sauf les deux qui coupent le réseau, plus les délais et un fichier de 60 Mo : 152 vérifications sur 152, tout retiré ensuite. Connexion dans le navigateur, avec l'accès aux fichiers et la lecture des réglages et des applications : l'assistant demande tous les droits, donc un code envoyé par e-mail, et n'y a pas été essayé.
- **`bin/e2e` sous Linux** (Docker), contre un cozy-stack local en https : `apps` 128 vérifications sur 128, `app` 194 sur 194. Deux vérifications d'`app` lisaient l'écran ou le journal trop tôt et échouaient par moments, sur `main` aussi : la suite attend maintenant l'état voulu (§ 4 bis du catalogue).
- **Pas relancé** : les paquets.

## 2027-01-02 — Portage macOS : `main` repris jusqu'à la #60, avant la PR

- **Fait** : la branche du portage contient `main` jusqu'à la #60, avec les cinq PR fusionnées la veille (#35, #52, #58, #59, #60), et la #63, encore ouverte (attentes des essais du moteur).
- **Trouvé et corrigé** : l'astuce « clic droit, puis Toujours conserver sur cet appareil » (Préférences, arbre des dossiers) restait cachée sur le Mac, alors que le menu du Finder a cette commande depuis le 2026-12-27.
- **Cinq essais qui échouaient par moments**, surtout sur un poste très chargé, fiabilisés (§ 4 bis du catalogue) : dans `tests/core`, « poll thread saw the network back » (`read`) et « rpc status: up_to_date » (`cache`) ; dans `bin/e2e apps`, l'ouverture d'un élément de Drive par un double-clic, le bandeau « Hors ligne » et les clics dans un menu de Drive. Chacun a été rejoué dans les conditions qui le faisaient échouer : aucun échec avec les nouvelles attentes.
- **Vérifié sur un Mac** : Rust, 293 tests réussis et 3 ignorés ; Swift, 56 réussis ; application, 271 réussis et 3 sautés. Aucun échec.
- **Vérifié par la CI**, sur la copie publique de Michel-Marie ([passage du 2027-01-02](https://github.com/mmaudet/twake-desktop-ng/actions/runs/53272052903)) : les neuf tâches réussissent. Rust, 300 tests sous Linux, 293 sur macOS 15 et sur macOS 26 ; Swift, 56 sur chacun ; application, 274 sous Linux, 271 et 3 sautés sur les deux Mac. Les paquets Linux, Windows et macOS (sans certificat) sont construits. Depuis, seuls les essais d'`apps` et des documents ont changé.
- **Les seize suites de `tests/core`** (Docker, sur le même Mac), contre un cozy-stack 1.6.78 local : quatorze réussissent entièrement, `edge` avec 72 scénarios sur 72. `read` et `cache` ont eu chacune un échec, celui décrit plus haut ; rejouées une fois corrigées, elles réussissent : 23 vérifications sur 23 et 35 sur 35. `bigfile` a été lancée avec un fichier de 1 Go.
- **`bin/e2e` sous Linux** (Docker), contre un cozy-stack local en https : `apps` 130 vérifications sur 130, `app` 194 sur 194.
- **Suite du Finder**, sur l'application reconstruite : 147 vérifications sur 147, 17 scénarios, 127 s.
- **Incident** : pendant ces essais, le disque du Mac s'est rempli et Docker Desktop s'est arrêté. Rien de perdu dans le dépôt. Les essais Rust sous Linux sont depuis laissés à la CI.
