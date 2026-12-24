# Adaptateur Windows Cloud Files (`twake-vfs`) — prototype du lot 4

Binaire `twake-vfs.exe` : le Twake Drive dans l'Explorateur Windows (racine de synchronisation, fichiers
fantômes, téléchargement à l'ouverture, « Toujours conserver sur cet appareil », « Libérer de l'espace »,
modifications locales renvoyées au serveur, états personnalisés). Il réutilise `twake-core` tel quel
(client API, SQLite, flux de changements, file d'opérations) ; seule retouche de `twake-core` :
`tcp_user_timeout` n'existe que sous Linux dans reqwest (protégé par `cfg`).
État au 2026-12-14 : prototype vérifié dans la VM Windows 11 (build 26300), non relu par Ben.

## Construire (depuis Linux, sans MSVC)

Compilation croisée avec la cible GNU (`x86_64-pc-windows-gnu`, mingw-w64) : aucune licence Microsoft à
accepter, binaire autonome (seulement des DLL système : `cldapi.dll`, `combase.dll`…), 16 Mo.

```
docker build -t tdesk-rust-windows:1 infra/rust-windows
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust-windows:1 cargo build --release --target x86_64-pc-windows-gnu -p twake-vfs-windows
# -> core/target/x86_64-pc-windows-gnu/release/twake-vfs.exe
```
Sous Linux, la crate compile un binaire vide (tout est derrière `cfg(windows)`) : `cargo test` et
`cargo clippy` du dépôt ne changent pas. Liaison Cloud Files : `windows-rs` 0.62 directement (Win32
`cldapi` + WinRT `Windows.Storage.Provider`), pas la crate `cloud-filter` (voir ADR 014).

## Installer et lancer dans la VM

```
bin/stack reset win                                  # instance dédiée win.cozy.tdesk…, jeu small
bin/stack token win > ~/.config/tdesk/win-token.json # (répertoire en 700)
tests/windows/deploy.sh                              # construit, copie, crée la tâche planifiée TwakeVfs
tests/windows/winps 'Start-ScheduledTask TwakeVfs'   # lance le service dans la session de tdesk
python3 -I tests/windows/run_tests.py                # scénarios (environ 5 min), captures
```
- Données : `%LOCALAPPDATA%\TwakeDesktop` (ACL limitée à tdesk et SYSTEM) : `token.json`, `twake.db`
  (base de `twake-core`), `vfs.db` (base locale de l'adaptateur), `work\` (contenus envoyés),
  `status.json`, `twake-vfs.log`.
- Le service tourne dans la **session interactive** de tdesk (tâche planifiée « Interactive », non élevée,
  `conhost --headless` : pas de fenêtre). Une session SSH n'a pas de bureau : les captures et les actions de
  l'Explorateur passent par des tâches planifiées (`tests/windows/shot.sh`, `tests/windows/insession.sh`).
- CLI : `twake-vfs run | register | unregister | roots | sync | dump | ops [--all] | state <chemin> |
  status | set-custom-state <chemin> [texte]` (options `--root`, `--data-dir`, `--token-file`, `--log-file`).

## Dans le produit (lot 9, ADR 024)

Installé par l'installateur Windows (`resources\bin\twake-vfs.exe`, voir `docs/environnement/paquets-windows.md`) :
- lancé par l'application puis, à chaque ouverture de session, par la clé Run de l'utilisateur :
  `conhost.exe --headless twake-vfs.exe --root "<Twake Drive>" --log-file <journal> run` ; une seule instance par
  session (mutex nommé) ; tant que l'application tourne, elle le **surveille** (toutes les 10 s) et le relance s'il
  n'y a plus de `twake-vfs.exe` de l'utilisateur (aussitôt, puis après 2 s, 4 s… 5 min au plus s'il s'arrête encore) ;
  une erreur fatale de `run` est écrite dans le journal ; compte lu dans le Gestionnaire d'identifiants (attendu 60 s au plus : `--wait-account`),
  jamais de `token.json` ;
- **API locale** : le contrat JSON-RPC de `twake-sync` (`core/README.md`) sur un tube nommé réservé à l'utilisateur
  (`src/win/pipe.rs`, `src/win/rpc.rs`), plus `item.info` ; `twake-vfs rpc status`,
  `twake-vfs rpc item.info "{\"local_path\":\"C:\\Users\\tdesk\\Twake Drive\\a.docx\"}"` ;
- **parité avec `twake-sync` pour l'application** (2026-12-15, nuit) : `item.info` et `tree.list` donnent aussi
  `dir_id, rev, md5, mime, mtime` (et `item.info` : `pinned`, `available` = contenu sur le poste, `edit_lock`,
  `held_rev`, `keep_fresh_until`) pour la fenêtre Drive hors ligne ; **verrou d'édition** `edit.begin` / `edit.end`
  de l'éditeur Office (même code que Linux : `twake_core::editlock`, bail, levé quand la connexion au tube se ferme,
  changement du serveur retenu par `Store::set_edit_locked` / `release_held`) ; **`cache.keep_fresh`** (la nouvelle
  version du serveur d'un document marqué est hydratée aussitôt, `cache.evict` retire la marque) ;
- **planificateur de `twake-core` après chaque `pull`** (mêmes règles que `twake-sync`) : un conflit de contenu
  donne la copie de conflit « Nom (conflit <nom> <date locale>).ext » de notre version ; sur le disque, le fichier
  qui la contient reçoit l'identité de la copie et son nom (`Engine::place_conflict_copies`), puis l'original revient
  en fichier fantôme de la version du serveur. Les envois refusés (412) sont replanifiés au lieu d'être mis de côté ;
- **lire ses propres écritures** (2026-12-16, fenêtre Drive hors ligne) : les modifications du dossier Cloud Files
  sont de simples opérations NTFS que le moteur relève à son parcours suivant (pas au moment même comme FUSE) ;
  `item.info {local_path}` d'un élément présent sur le disque mais pas encore dans la base attend un parcours commencé
  après la requête (6 s au plus, `Shared::wait_fresh_scan`), et `item.info {…, settle: true}` attend ce parcours dans
  tous les cas (renommage, déplacement) ;
- performances (2026-12-16, `tests/perf/windows.sh`, `docs/environnement/mesures-performances.md`) : `vfs.db` en
  `synchronous=NORMAL`, fichiers fantômes d'un dossier créés en un appel `CfCreatePlaceholders`, `tree.list` qui lit
  les attributs des enfants en une énumération du dossier : synchro initiale de 114 715 éléments en 52 s ; après la
  refonte du moteur (2026-12-22, P52, voir « Conception ») : (a) 39,6 s, (b) redémarrage 4,0 s, (c) 1 000 changements
  22,9 s, (d) changement du serveur sur le disque 0,34 s, sur l'instance `large` (115 000 éléments) ;
- **« Annuler la modification »** (`ops.revert {id}`, P46, 2026-12-22) : comme `twake-sync` (`twake_core::revert` :
  élément revenu à l'état du serveur, contenu local dans « Récupérés ») ; le moteur réécrit le disque à son application
  suivante (fichier fantôme renommé/déplacé en retour ; version locale abandonnée = fichier retiré puis fichier fantôme
  du serveur reposé ; éléments de « Récupérés » écrits depuis le contenu de leur envoi). `ops.list` dit `revertible`.
  Vérifié dans la VM (renommage et création refusés : noms de 400 octets) ; nouvelle version et restauration refusées
  non provoquées dans la VM ;
- `twake-vfs account save | show [--secrets] | delete | refresh` : ce que lance l'application ;
- pause (`pause`, `resume`) : les modifications locales restent en file, rien ne part ni n'arrive ;
- la base refuse un autre espace Twake que le sien (`meta.instance`, comme `twake-sync`) ;
- icône du volet de navigation : celle de l'application installée.

Essayer l'arbre de travail sans installateur : `tests/windows/deploy-dev.sh` (remplace `app.asar`, `x2t\` et
`twake-vfs.exe` de l'application installée, puis la relance) ; vérifications `app/tests/e2e/vm-windows.mjs`
(voir `docs/environnement/paquets-windows.md`).

Le prototype du lot 4 (tâche planifiée `TwakeVfs`, `token.json`, instance `win`, `tests/windows/deploy.sh`) reste
utilisable pour `run_tests.py` ; `bin/deploy-windows` le retire avant d'installer le produit.

## Conception

- **Racine de synchronisation** : `C:\Users\tdesk\Twake Drive`, enregistrée par
  `StorageProviderSyncRootManager::Register` (WinRT) **sans identité de paquet**. Identifiant
  `TwakeDesktopNG!<SID>!<instance>`. Effets : entrée « Twake Drive » dans le volet de navigation, colonne
  **Statut**, commandes « Toujours conserver sur cet appareil » / « Libérer de l'espace » dans le menu
  contextuel. Hydratation `Full`, peuplement `AlwaysFull` (on crée toute l'arborescence nous-mêmes, pas de
  rappel `FETCH_PLACEHOLDERS`), déshydratation automatique autorisée (Assistant Stockage). `RecycleBinUri` =
  corbeille Twake (web).
- **Fichiers fantômes** : créés depuis l'arbre SQLite (`CfCreatePlaceholders`, taille et date du serveur,
  marqués « synchronisés »). L'**identité** stockée dans le fichier fantôme est l'`ino` SQLite du nœud : elle
  ne change jamais (y compris quand un élément créé localement reçoit son identifiant serveur) et survit aux
  renommages et déplacements.
- **Hydratation** (`FETCH_DATA`) : le rappel télécharge le fichier en flux (`Client::download` de
  `twake-core`) et le transmet par blocs de 1 Mio (`CfExecute` / `TRANSFER_DATA`), avec progression ; md5
  vérifié à la fin. Hors ligne : `STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE` (l'application reçoit « le fournisseur
  de synchronisation du cloud n'a pas pu effectuer l'opération en raison de l'indisponibilité du réseau ») ;
  après un échec réseau, les lectures suivantes échouent tout de suite pendant 10 s.
- **Base locale `vfs.db`** (table `items` : `ino`, chemin relatif, md5 et révision de la dernière synchro,
  « en attente de confirmation ») : c'est la **base** de la comparaison à deux sens. Sans elle, un nœud qu'on
  n'a pas pu poser sur le disque (nom interdit sous Windows) passerait pour « supprimé localement ». Elle est
  séparée de `twake.db` pour ne pas toucher au schéma de `twake-core`.
- **Modifications locales** (ce sont de vrais fichiers NTFS, elles ne passent pas par le service) :
  `ReadDirectoryChangesW` sur toute la racine (tampon de 1 Mio) donne les **chemins changés** (regroupés 500 ms) ;
  le moteur ne regarde **que ces entrées** (P52, 2026-12-22 ; avant : tout le dossier à chaque signal) :
  - un nom notifié est lu seul (`FindFirstFileEx`, puis ouverture pour l'identité Cloud Files) ; plus de 16 noms
    notifiés dans un même dossier : le dossier est listé une fois ; un dossier apparu ou déplacé est parcouru
    avec son contenu (ses entrées ne sont pas notifiées) ; un dossier parent inconnu est regardé à sa place ;
  - le **parcours complet** n'a lieu qu'au démarrage, après des notifications perdues (tampon débordé, surveillance
    rouverte) et toutes les 30 min (filet de sécurité). Il liste chaque dossier en un appel
    (`GetFileInformationByHandleEx(FileIdBothDirectoryInfo)` : noms, attributs, dates, tailles, **identifiants
    NTFS**) et n'ouvre une entrée que si son **empreinte** (identifiant NTFS, date de création, date d'écriture,
    taille ; colonnes `stamp`, `fid` de `vfs.db`) diffère de celle relevée quand elle était synchronisée à cet
    endroit ;
  - le moteur relève lui-même l'empreinte de ce qu'il écrit (fichiers fantômes créés, mis à jour, remis
    « synchronisés ») : leurs notifications coûtent un regard sur ces entrées, jamais un parcours ;
  - un réveil par le serveur seul (WebSocket, minuterie) ne regarde pas le disque ;
  - un dossier illisible n'est jamais pris pour vidé (rien de ce qu'il contient ne part à la corbeille) ;
  - l'API locale qui attend « ses propres écritures » (`item.info` `settle` ou d'un chemin tout juste créé)
    signale elle-même le chemin au moteur.

  Ce qu'un regard sur une entrée trouve, en comparant à `vfs.db` :
  - fichier fantôme trouvé à un autre chemin (son identité le désigne) ⇒ renommage/déplacement (`PATCH`) ;
  - fichier fantôme « non synchronisé » (Windows retire l'état dès qu'on écrit) ⇒ contenu modifié ⇒ envoi
    (`PUT` avec `Content-MD5` et `If-Match` = révision de base) ;
  - fichier ordinaire là où la base a un élément ⇒ **enregistrement « atomique »** ⇒ nouvelle version de cet
    élément (même identifiant serveur) ; deux motifs vérifiés : temporaire renommé par-dessus (`MoveFileEx`
    REPLACE_EXISTING) et motif Word (original renommé en `~WRL….tmp`, temporaire renommé à sa place, ancien
    supprimé) ; un fichier fantôme renommé par-dessus un autre passe par `Store::replace_target` ;
  - fichier ou dossier ordinaire ailleurs ⇒ création (`POST`), puis conversion en fichier fantôme
    (`CfConvertToPlaceholder`) ;
  - élément de la base absent **depuis plus de 3 s** (300 ms si le système l'a signalé supprimé) ⇒ suppression ⇒
    corbeille Twake (un dossier supprimé avec son contenu = une seule mise à la corbeille). Le délai évite de
    prendre un enregistrement « atomique » en cours pour une suppression. Avant de mettre à la corbeille, son
    identifiant NTFS est cherché (`OpenFileById`) : encore dans le dossier sous un autre nom (notification perdue),
    c'est un déplacement, regardé là ; dans la Corbeille de Windows ou introuvable, c'est une suppression.
  - Noms ignorés : `~$*`, `.~lock.*`, `*.tmp`, `*~`, `desktop.ini`, `Thumbs.db`, `.DS_Store`. Fichier écrit il
    y a moins d'1 s : repris au parcours suivant (copie en cours).
  - Une fois l'opération confirmée par le serveur, le fichier est remis « synchronisé » (`CfSetInSyncState`),
    après vérification que son contenu n'a pas encore changé.
  - Choix : l'identité du fichier fantôme remplace l'identifiant de fichier NTFS prévu au § 4.3 (même
    propriété — conservée par un renommage —, mais lue directement, sans table de correspondance).
- **Modifications distantes** (après chaque `pull`) : seuls les nœuds de `twake.db` écrits depuis la dernière
  application (`local_seq` > `applied_seq`, gardé dans `vfs.db`), les lignes supprimées par le flux et les nœuds à
  reprendre (création, déplacement ou mise à jour qui a échoué) sont comparés à `vfs.db` ; un dossier apparu est
  rempli en largeur (fichiers fantômes d'un dossier en un appel). Tout l'arbre est comparé au premier lancement,
  après une resynchronisation ou une résolution de conflit par l'application, au-delà de 3 000 nœuds changés, et
  avec le parcours complet périodique. Pour chaque nœud : création de
  fichiers fantômes, renommage/déplacement sur le disque, contenu changé ⇒ `CfUpdatePlaceholder` (nouvelle
  taille, déshydratation, puis réhydratation si le fichier est épinglé), suppression ⇒ fichier fantôme
  supprimé. Un fichier modifié localement n'est jamais écrasé ni supprimé (il redevient un nouvel élément ou
  finit en conflit).
- **Épinglage** : l'Explorateur ne fait que poser l'attribut (`FILE_ATTRIBUTE_PINNED` /
  `FILE_ATTRIBUTE_UNPINNED`) ; c'est le service qui hydrate (`CfHydratePlaceholder`) ou libère
  (`CfDehydratePlaceholder`). Vérifié avec les vraies commandes du menu contextuel (verbes de l'Explorateur
  invoqués dans la session de l'utilisateur) et avec `attrib +P` / `attrib -P +U`.
- **États personnalisés** (`StorageProviderItemProperties::SetAsync`, définition déclarée à
  l'enregistrement) : « En attente d'envoi » (flèches) et « Conflit » (triangle), en plus des états natifs.
  **Fonctionnent sans identité de paquet** sur ce build (voir capture 06).
- **Moteur** : un seul fil, un cycle à la fois : regard sur les chemins notifiés (ou parcours complet) → `pull` →
  application des changements distants → file d'opérations → (`pull` + application tant qu'on a envoyé quelque
  chose) → confirmations. `status.json` donne aussi `last_scan` (`kind` : `full` ou `paths`, `entries`, `ms`).
  Réveillé par le dossier surveillé, le WebSocket temps réel, ou la minuterie (30 s ; 5 s hors ligne ; 1 s si
  un fichier était occupé). `status.json` : `state` (`up_to_date`, `pending`, `offline`), `pending_ops`,
  `dirty_items`, `parked_ops`, `started_at`…

## Cas particuliers (2026-12-24)

`tests/windows/edge_win.py` rejoue les scénarios `EDGE-*` de `tests/core/edge.py` contre ce service, dans la VM, avec un service de test à côté de l'application installée (comptes `winedge` / `winedge2`) : 47 réussis sur 47 applicables (DK-01/02, MT-02/03 sans objet sous Windows). Détail, bogues trouvés et corrigés : `docs/tests/catalogue.md` § 2 bis et § 4 ter.

## Résultats (2026-12-14, VM Windows 11 Entreprise évaluation, build 26300, instance `win`, jeu `small`)

`tests/windows/run_tests.py` : chaque scénario est vérifié contre l'API du serveur (parcours indépendant
`GET /files/:id`) ; résultats dans `tests/windows/results.json`, captures dans `screenshots/`.

| Scénario | Résultat |
|---|---|
| Arbre initial | 47 éléments locaux = 48 du serveur moins `a:b interdit sous Windows.txt` (laissé en ligne seulement, journalisé) ; chemins jusqu'à 367 caractères ; base locale = serveur |
| Hydratation à l'ouverture | pptx, pdf, png, nom accentué/japonais, fichier au bout du chemin long : md5 identique au serveur, état « disponible sur cet appareil » ; 8 à 250 ms par fichier côté service (journal) |
| Toujours conserver / Libérer de l'espace | hydraté en 0,7 à 2 s, coche pleine ; libéré en 0,7 à 2 s (0 octet sur le disque, nuage) |
| Modifications locales | `mkdir` imbriqués, créations, ajout en fin de fichier, renommages, déplacements de fichiers et de dossiers, enregistrement atomique, motif Word, suppressions (fichier, dossier non vide) : visibles sur le serveur en 0,7 à 1,8 s (4 s pour les suppressions, délai de grâce compris) ; identifiants serveur conservés (renommage, déplacement, enregistrements atomiques = nouvelle révision) ; arbre local = serveur |
| Modifications distantes | création, nouveau contenu (fichier hydraté : relu avec le nouveau md5), renommage + déplacement, corbeille : visibles en 0,7 à 2 s (WebSocket) |
| Hors ligne puis rejeu | coupure réseau de la VM : première lecture d'un fichier non téléchargé refusée proprement en environ 20 s (délai de connexion sur les deux adresses IPv4/IPv6), suivantes en moins d'1 s (temps SSH compris) ; fichier épinglé lisible ; navigation complète ; 5 opérations locales en file (« non synchronisé » + « En attente d'envoi ») ; rejeu après retour du réseau en 1,6 à 30 s ; arbre local = serveur |
| Conflit | modification locale hors ligne + modification serveur : opération mise de côté (412), contenu local conservé, version serveur conservée, icône « Conflit » |
| Corbeille Windows | suppression vers la Corbeille ⇒ corbeille Twake en 3,6 s ; Windows ne garde pas de copie d'un fichier fantôme dans la Corbeille locale (constaté) |

Captures (`screenshots/`) : 01 racine et volet de navigation, 02 hydratation, 03 épinglé / libéré,
04 hors ligne avec opérations en attente, 05 retour en ligne, 06 conflit, 07 menu contextuel.

## Identité de paquet

Rien de ce qui précède n'en a eu besoin (enregistrement, volet de navigation, colonne Statut, menu
contextuel natif, états personnalisés). Pas essayé, et qui pourrait l'exiger : la fenêtre d'état de
l'Explorateur (`StorageProviderStatusUISource`, Windows 11 22H2+), les commandes de menu propres au fournisseur
(`IExplorerCommand` déclarées par le paquet), les miniatures fournies par le service et « Afficher en ligne »
(`StorageProviderUriSource`). Le paquet MSIX clairsemé signé d'un certificat de test n'a donc pas été créé.

## Limites connues

- Modifications faites **service arrêté** : trouvées par le parcours complet du démarrage (pas de lecture du
  journal USN). Une première version de `vfs.db` sans empreintes (mise à jour depuis une version d'avant le
  2026-12-22) ouvre chaque entrée une fois à ce premier parcours (≈ 20 s sur 115 000 éléments), plus ensuite.
- `ReadDirectoryChangesW` peut donner un nom court (8.3) quand un programme passe par lui : ce changement attend
  alors le parcours complet suivant (30 min au plus).
- Conflits : copie de conflit du planificateur depuis le 2026-12-15 (voir plus haut) ; une opération refusée
  deux fois de suite reste mise de côté (`parked_ops`, état « Conflit ») et n'est jamais purgée. Résolution par
  l'application (`conflicts.resolve`) : code de `twake-core` ; « garder les deux », « la mienne » et « celle du
  serveur » vérifiés dans la VM (2026-12-24), y compris « la mienne » quand la copie de conflit n'est plus sur le
  poste (elle est relue depuis son fichier, hydraté au besoin).
- Tests unitaires : `cargo test --no-run --target x86_64-pc-windows-gnu -p twake-core -p twake-vfs-windows`, puis
  les exécutables copiés et lancés dans la VM (62 + 2 tests, 2026-12-15) ; pas de wine sur le serveur.
- Hors ligne, chaque cycle attend le délai de connexion de `twake-core` (8 s par adresse) : les changements
  locaux faits hors ligne sont mis en file avec quelques secondes de retard, et le rejeu peut attendre la fin
  d'un cycle en cours (jusqu'à 30 s mesurées).
- Éviction automatique (2026-12-24) : les fichiers fantômes hydratés les moins récemment utilisés sont
  déshydratés au-delà de `cache_limit_bytes` ou sous `min_free_bytes` (réglages de `twake-core`), et ceux non
  ouverts depuis `evict_after_days` ; jamais les fichiers épinglés (« Toujours conserver sur cet appareil »), ni
  ceux en cours d'envoi, d'édition ou marqués « garder à jour ». La « dernière utilisation » vient de nos
  hydratations et des fermetures de fichier signalées par Cloud Files (`NOTIFY_FILE_CLOSE_COMPLETION`) : une
  lecture par un programme qui garde le fichier ouvert compte à sa fermeture. Les copies des contenus envoyés
  (`work\`) partent quelques minutes après l'envoi confirmé, sauf celles des éléments épinglés.
- États personnalisés : posés et retirés pendant que le service tourne ; ceux d'une session précédente ne sont
  pas nettoyés au démarrage.
- Pilotage d'un vrai éditeur graphique non automatisé : l'ouverture d'un fichier fantôme par le Bloc-notes
  l'hydrate (vérifié), mais la frappe clavier simulée n'est pas fiable (restauration des onglets du nouveau
  Bloc-notes) ; les enregistrements d'éditeurs sont reproduits par script (motifs atomique et Word). Pas de
  Word dans la VM ; WordPad n'existe plus sous Windows 11 24H2+.
- PowerShell 5.1 ne gère pas les chemins de plus de 260 caractères sans préfixe `\\?\` (les tests
  l'utilisent) ; l'Explorateur et le service, si.
- Un seul compte par session Windows (le multi-compte n'est pas fait). Le compte est lu dans le Gestionnaire
  d'identifiants (produit) ; `--token-file` ne sert qu'au prototype et aux tests (`tests/windows/svc.sh`).
- Drives partagés (2026-12-24, ADR 019, 021, 027) : un flux par drive, « Drives partagés » à la racine, drives
  imbriqués montrés à leur place avec un raccourci `.lnk` dans « Drives partagés » (l'Explorateur le suit, pas le
  système de fichiers : pas de lien symbolique, qui demande un privilège). Lecture seule : Cloud Files ne sait pas
  refuser une création ni une écriture, seulement une suppression ou un renommage (refusés). Les fichiers d'un
  drive en lecture seule portent l'attribut lecture seule ; ce qui y est créé ou modifié quand même part dans
  « Récupérés/<drive> » et le fichier revient à la version du serveur.
