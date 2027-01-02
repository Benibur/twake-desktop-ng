# Cœur Rust de Twake Desktop NG (`core/`) — prototype du lot 2

Première tranche du lot 2 (« Prototype VFS Linux + synchronisation minimale ») : client de l'API
Twake, base SQLite, ingestion du flux `/files/_changes`, montage FUSE 3 en lecture (téléchargement à la
demande, cache, attribut étendu d'état) et un chemin d'écriture simple avec file d'attente hors ligne.
État au 2026-12-14 : prototype, non relu par Ben. Deuxième tranche (2026-12-14) : opérations sur
l'arborescence dans FUSE (`mkdir`, renommage/déplacement, enregistrement « atomique », suppression vers la
corbeille), moteur de synchro unique (pull + file d'opérations), signal temps réel par WebSocket, jeu `large`
(100 000 éléments) et mesures du scénario validé par Ben (voir « Mesures sur le jeu `large` »).

**Lot 5 (2026-12-14/15, « moteur de synchronisation complet », branche de travail, non relu par Ben)** : modèle
à trois états (colonnes *base* et *local*), planificateur et règles de conflit, dossier « en attente d'envoi »,
`rm -r` en une seule mise à la corbeille, détection rapide du réseau (rtnetlink, NetworkManager), envois
parallèles, cache LRU et épinglage, API locale JSON-RPC, dossiers partagés et drives partagés, mesures avec
50 ms de latence. Voir « Lot 5 : moteur de synchronisation » et « API locale du service ».

**Comblement des manques (2026-12-15, branche de travail, non relu par Ben)** : déplacements entre Drive
personnel et drives partagés (ADR 019), invalidation du cache du noyau (ADR 022), noms entre systèmes (ADR 020),
rapprochement après plantage et partages retirés (ADR 021), connexion limitée, envois en flux (2 Go avec 19 Mo de
RSS), progression en octets, réglages du service, auteur et `deleted_remote` dans les conflits. Voir « Comblement
des manques ».

## Organisation

| Crate | Rôle |
|---|---|
| `crates/twake-core` (bibliothèque) | `mirror` (miroir générique d'un doctype du serveur, schéma v7), `sharings` (partages gardés en local), `api` (client HTTP bloquant, reqwest + rustls ; Drive personnel et drives partagés ; envois en flux), `store` (SQLite WAL, modèle à trois états, file d'opérations, conflits, activité, réglages, partages), `planner` (règles du planificateur et des conflits), `sync` (ingestion des flux de changements), `cache` (cache de contenu, promotion depuis le dossier « en attente d'envoi », éviction LRU, espace libre, ancienneté), `ops` (exécuteur de la file : envois en parallèle, création de dossier, renommage/déplacement, déplacement entre drives, corbeille, restauration), `drives` (zones et déplacements entre drives), `nested` (drives imbriqués : une seule représentation, liens de « Drives partagés », P50), `replicated_fs` (pour un système qui garde sa propre copie de l'arborescence, macOS, ADR 037 : journal des changements, corbeille, numéro des noms que ce système confond ; sans effet ailleurs), `names` (noms entre systèmes), `recovery` (rapprochement après plantage, partages retirés, « Récupérés »), `revert` (annulation d'une modification refusée par le serveur, `ops.revert`), `settings` (réglages du service), `transfer` (progression, limites de débit), `netwatch` (détection du réseau : rtnetlink, NetworkManager, connexion limitée), `realtime` (WebSocket `/realtime/`, tungstenite + rustls), `model`, `util` |
| `crates/twake-index` (bibliothèque, ADR 028) | index local plein texte des fichiers présents sur le poste : moteur tantivy (`engine`), extraction du texte des formats v1 (`extract`), exécution de l'extraction dans un processus fils confiné, sans réseau ni fichiers (`sandbox`, ADR 032), indexeur en tâche de fond (`indexer`, état dans `state`), requêtes fusionnées noms + contenu (`search`) |
| `crates/twake-service` (bibliothèque) | le service d'un compte, sans son système de fichiers virtuel : moteur de synchro (`engine.rs`), place occupée (`kept.rs`) et API locale JSON-RPC (`rpc.rs`, `search_rpc.rs`). Le système de fichiers s'y branche par le trait `Vfs` (`vfs.rs`) : FUSE sous Linux, File Provider sous macOS (chantier `macos`) |
| `crates/twake-sync` (binaire) | CLI (`sync`, `ls`, `stats`, `changed-since`, `ops`, `push`, `dump`, `mount`, `pin`, `unpin`, `conflicts`, `rpc`), système de fichiers FUSE (`fs.rs`, crate `fuser` 0.20 en Rust pur, sans libfuse : il faut seulement `fusermount3`) et invalidation du cache du noyau (`kcache.rs`) |
| `crates/twake-vfs-macos` (binaire) | le service d'un compte sous macOS, lancé par le superviseur : ce que l'extension File Provider et le superviseur lui demandent (`fs.rs`, méthodes `fp.*`), les éléments tels qu'ils les reçoivent (`item.rs`), les noms qui restent sur le Mac (`names.rs`), l'ouverture d'un fichier dans le Finder pour l'application (`open.rs`, `fp.show`). Partie Swift et mode d'emploi : [`macos/README.md`](../macos/README.md) |

## Construire et tester

Tout se construit dans un conteneur Ubuntu 22.04 (glibc 2.35, ADR 006) ; rien n'est installé sur l'hôte.
Cache cargo dans le volume Docker `tdesk-cargo` (environ 0,5 Go), sorties dans `core/target/` (environ 2 Go, ignoré par git).

```
docker build -t tdesk-rust:22.04 infra/rust                       # une fois
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo test                                      # tests unitaires
docker run --rm -v "$PWD:/repo" -w /repo/core tdesk-rust:22.04 cargo fmt --all -- --check   # format (CI)
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo build --release                           # binaire core/target/release/twake-sync
tests/core/run.sh                                                  # tests d'intégration (stack de test)
```

`tests/core/run.sh` construit le binaire, crée des jetons (`bin/stack token alice|claire`), puis lance dans
l'image `tdesk-e2e:22.04` (`/dev/fuse`, `SYS_ADMIN`, `NET_ADMIN`) :
- `in-container.sh` contre **alice, en lecture seule** : synchro initiale comparée à un parcours indépendant
  du serveur (`walk_server.py`, API `GET /files/:id`), `ls -R`, lecture à la demande avec contrôle md5,
  attributs étendus, coupure réseau (`ip link set eth0 down`, puis route par défaut restaurée) ;
- `write-in-container.sh` contre **claire** : création, modification, conflit (copie de conflit), création
  hors ligne puis rejeu, dans un dossier temporaire `/tdesk-core-test-<horodatage>` détruit à la fin ;
- `tree-in-container.sh` contre **claire** : `mkdir` imbriqués, renommage, déplacement de dossier,
  enregistrement « atomique » (fichier temporaire + `os.replace` sur l'original ⇒ nouvelle version du même
  fichier serveur), renommage par-dessus avec une source déjà envoyée (source mise à la corbeille), `rmdir`
  d'un dossier non vide refusé, `rm` + `rmdir` vers la corbeille Twake, puis les mêmes opérations **hors ligne**
  (`eth0` coupée) et rejeu ; enfin arbre local == parcours indépendant du serveur. Dossier
  `/tdesk-tree-test-<horodatage>` détruit, éléments mis à la corbeille purgés.
- Lot 5, `conflicts-in-container.sh` contre **claire** (montage sans temps réel ni scrutation, pour que les deux
  côtés divergent vraiment) : dossier « en attente d'envoi », conflit de contenu (copie de conflit, état
  `conflict`, résolutions `mine`, `server` et `keep_both` par l'API), modifié localement / mis à la corbeille sur
  le serveur, supprimé localement / modifié sur le serveur, renommé des deux côtés, même nom créé des deux
  côtés, supprimé définitivement sur le serveur, `rm -r` (une seule requête, restauration d'un bloc), arbre local
  == serveur (40 vérifications) ;
- Lot 5, `cache-in-container.sh` contre **claire** : épinglage (téléchargement sans lecture, héritage,
  rafraîchissement), hors ligne (état, `EIO` immédiat, événement `offline_read`), contenu en attente jamais
  évincé, éviction LRU avec une limite de 100 ko, pause/reprise, `subscribe`, erreurs JSON-RPC (35) ;
- Lot 5, `sharing-in-container.sh` (jeu `sharing`, sauté s'il est absent) : claire membre en lecture seule
  (lecture, `EACCES` partout ailleurs), bob en écriture dans le drive partagé (vérifications côté alice), changement
  d'alice vu par bob, dossier partagé répliqué, déplacement Drive personnel → drive partagé (31) ;
- Lot 5, `nm-in-container.sh` (lancé à part : `ONLY=nm`) : NetworkManager simulé sur un bus D-Bus privé, lien
  réseau resté actif : hors ligne détecté par D-Bus seul.
- Lot 6, `keyring-in-container.sh` (`ONLY=keyring`, instance **ui**, compte de `bin/stack account ui`) : compte
  enregistré dans gnome-keyring (relu par un client D-Bus indépendant : attributs du schéma), montage sans
  `--token-file`, jeton d'accès corrompu → rafraîchi et réécrit dans le coffre, effacement, refus de démarrer
  sans compte (15 vérifications).

- 2026-12-15, comblement des manques (lancés à part, `ONLY=<nom>`) : `drives` (jeu `sharing`, bob et alice :
  déplacements entre Drive personnel et drives partagés, entre deux drives, dossier, hors ligne, remplacement,
  côté propriétaire ; 27), `inval` (claire : délai d'un changement serveur à travers le cache du noyau, trois
  modes ; 4), `names` (claire : NFC/NFD, casse, noms Windows ; 16), `recovery` (claire : arrêt brutal pendant des
  écritures, envoi dont le contenu a disparu ; 14), `bigfile` (claire : envoi en flux de 2 Gio, RSS, progression ;
  `SIZE_MB`, dossier de sortie sur disque, pas `/tmp` en tmpfs ; 9), `revoke` (bob : drive retiré avec des
  modifications non envoyées ; **destructif**, `bin/stack reset sharing` ensuite ; 9) ; `nm` vérifie aussi la
  connexion limitée (16), `conflicts` l'auteur, `deleted_remote` et l'événement `conflicts`.
  `CORE_TEST_NAME=<nom>` : nom du conteneur (plusieurs lancements en parallèle).

Variables : `TOKEN_FILE` / `TOKEN_FILE_CLAIRE` (réutiliser un jeton au lieu d'en créer un), `READ_ONLY=1`, `SKIP_READ=1`,
`SKIP_WRITE=1` (ne lance que les tests d'arborescence côté écriture), `SKIP_TREE=1`, `SKIP_LOT5=1`, `ONLY=<nom>`
(lance seulement `tests/core/<nom>-in-container.sh`, contre claire).

Mesures sur le jeu `large` (voir plus bas) : `bin/stack reset large` (une fois, environ 25 minutes), puis
`python3 -I tests/core/bench_large.py` (environ 10 minutes ; résultats dans `tests/core/results-large.json`).
Journaux dans `/tmp/tdesk-core-test/` (contient le jeton : répertoire en 700).

## Utilisation de la CLI

```
twake-sync --token-file tok.json --data-dir D --cache-dir C sync     # synchro (initiale puis incrémentale), JSON
twake-sync --data-dir D ls -R /                                      # arborescence locale (hors ligne)
twake-sync --token-file tok.json --data-dir D --cache-dir C sync --all-feeds   # + partages et drives partagés
twake-sync --token-file tok.json --data-dir D --cache-dir C mount /mnt/twake [--poll 30] [--read-only] [--no-realtime]
           [--parallel 4] [--no-netwatch] [--ttl 5] [--no-kernel-inval]
twake-sync --data-dir D dump                                         # arbre visible en JSON (comparaison avec le serveur)
twake-sync --data-dir D ops [--all]                                  # file d'attente hors ligne
twake-sync --data-dir D pin /mnt/twake/Projets                       # « toujours disponible » (chemin du montage ou du Drive)
twake-sync --data-dir D unpin /mnt/twake/Projets
twake-sync --data-dir D conflicts [--resolve ID mine|server|keep_both]
twake-sync --data-dir D rpc status | rpc activity '{"limit":5}' | rpc subscribe --follow
getfattr -n user.twake.state /mnt/twake/Documents/x.docx             # online | cached | pinned | pending | syncing | conflict
```
`tok.json` est la sortie de `bin/stack token <instance>` (`instance`, `access_token`) ou de `bin/stack account <instance>` ;
sans `--token-file`, le compte est lu dans le coffre du système (voir « Compte et jetons »). Par défaut, la base est
dans `~/.local/share/twake-desktop/twake.db` et le cache dans `~/.cache/twake-desktop/`.

## Choix de conception

- **Identité = identifiant serveur** (ADR 003). `nodes.id` est la clé ; `ino` (INTEGER AUTOINCREMENT, jamais
  réutilisé) sert de numéro d'inode FUSE et survit aux renommages, déplacements et au passage d'un
  identifiant temporaire (`tmp-…`, fichier créé localement) à l'identifiant serveur. La racine a toujours l'inode 1.
- **Une page du flux = une transaction** qui applique les changements et avance `feeds.last_seq` : après un
  plantage, on rejoue la page entière ou rien. Un changement de même `_rev` ne fait rien (pas d'incrément de `local_seq`).
- **`local_seq`** : compteur dans `meta`, incrémenté à chaque écriture d'un nœud (ingestion, écriture locale,
  adoption après envoi) ; `changed-since N` est une requête indexée.
- **Corbeille** : les éléments à la corbeille restent en base (`trashed = 1`) mais ne sont pas visibles ; le dossier
  `.cozy_trash` est masqué ; les enfants d'un dossier mis à la corbeille deviennent inaccessibles depuis la racine
  (aucune réécriture en cascade). Les suppressions définitives (`deleted`) effacent la ligne et le contenu en cache.
- **Cache de contenu** : `<cache>/<id>/<rev>`, téléchargé dans `tmp/`, md5 vérifié (format base64 du serveur),
  puis renommé. Le contenu reste **valide tant que le md5 ne change pas** : un renommage (nouvelle révision,
  même contenu) ne provoque pas de nouveau téléchargement.
- **Lecture** : `lookup`, `getattr` et `readdir` ne lisent que SQLite (navigation hors ligne). Le téléchargement a lieu
  au premier `read` (pas à l'`open`, pour que les explorateurs qui ouvrent des fichiers sans les lire ne déclenchent
  rien). Fichier vide : rien à télécharger, état `cached`. FUSE multithread (4 fils) : un téléchargement ne bloque
  pas la navigation ; un verrou par identifiant évite les téléchargements en double.
- **Hors ligne** : lecture d'un fichier non téléchargé → `EIO` (comme prévu dans l'architecture, § 3.4) et message
  clair dans le journal. Un **indice « hors ligne »** partagé (posé par un échec réseau, effacé par le fil de
  synchro quand le serveur répond à nouveau) fait échouer immédiatement les lectures suivantes au lieu de retenter
  le réseau ; il expire au bout de 10 s.
- **Délais réseau** : la résolution DNS a son propre délai (4 s) car `connect_timeout` ne la couvre pas ;
  `TCP_USER_TIMEOUT` de 8 s, car une connexion gardée ouverte (keep-alive) dont le réseau a disparu restait
  bloquée environ 30 s.
- **Écriture (cas simples)** : création, ouverture en écriture, `write`, troncature vont dans un fichier de travail ;
  à la fermeture (`release`), le contenu est enregistré (md5, taille, `local_seq`) et un envoi est mis en file dans
  `ops`. Deux enregistrements successifs fusionnent en une seule opération qui **garde la révision de base
  d'origine**. Le fil `ops` envoie avec `Content-MD5` et `If-Match: <révision de base>` (création :
  `POST /files/:dir-id`). En cas de 412, l'opération est mise de côté (`conflict`), le contenu local est conservé
  et la version du serveur n'est pas écrasée. Réseau absent : l'opération reste en attente et est rejouée.
- **Opérations sur l'arborescence** : `mkdir`, `rename` et `unlink`/`rmdir` modifient SQLite tout de suite
  (visible aussitôt, hors ligne compris) et mettent une opération en file : `mkdir` (`POST /files/:dir-id?Type=directory`),
  `move` (`PATCH /files/:id` avec `name` et `dir_id`), `trash` (`DELETE /files/:id`, corbeille Twake, jamais de
  suppression définitive). Toutes avec `If-Match`. Une opération lit le nom et le parent **courants** du nœud au
  moment de l'envoi : deux renommages successifs donnent un seul `PATCH` ; un élément créé localement et pas encore
  envoyé n'a besoin d'aucune opération de renommage (sa création porte le nom final) et sa suppression l'efface
  simplement. Quand un dossier créé localement reçoit son identifiant serveur, ses enfants le suivent
  (`parent_id` réécrit) ; les opérations en attente sont envoyées dans l'ordre de la file, donc le dossier part avant
  son contenu. Quand une de nos opérations change la révision d'un élément, les autres opérations en attente sur cet
  élément sont « rebasées » sur la nouvelle révision (sinon faux 412).
- **Enregistrement « atomique »** (éditeurs : écriture dans un fichier temporaire puis `rename` par-dessus
  l'original) : traité comme une **nouvelle version du fichier cible** (`PUT` sur son identifiant, `If-Match` de sa
  révision), pas comme un nouveau fichier. La ligne SQLite de la source garde son inode (le noyau associe désormais
  le nom à cet inode) et prend l'identité serveur de la cible ; la ligne de la cible disparaît. Si la source était
  déjà connue du serveur, elle est mise à la corbeille (opération `trash` par identifiant, colonne `ops.remote_id`,
  schéma v2 migré automatiquement). Ce qui est attaché à la cible suit : « toujours disponible », favori, conflit
  ouvert (un conflit entre ces deux fichiers est résolu par le renommage). Dossier par-dessus un dossier vide : la
  cible va à la corbeille. `RENAME_NOREPLACE` respecté ; `RENAME_EXCHANGE` refusé (`EINVAL`).
- **Changement fait pendant qu'une requête est en route** : la réponse va à la ligne qui porte, à ce moment-là,
  l'élément pour lequel la requête est partie, et ce qui a changé depuis reste à envoyer. Quand plus aucune ligne ne le
  porte (fichier neuf renommé par-dessus un autre, élément supprimé pendant sa création), ce que la requête a laissé sur
  le serveur part à la corbeille Twake dans le même passage de la file, avant que le flux ne le montre ici. Dans un
  drive partagé, l'opération `trash` retient le drive de cet élément (colonne `ops.remote_drive`, schéma v11).
- **Suppression refusée par le serveur** (412 : modifié entre-temps ailleurs) : la version du serveur l'emporte,
  rien n'est perdu, la suppression locale est annulée (l'élément réapparaît). Renommage ou envoi en 412 / 409 :
  opération mise de côté (`conflict`), comme pour les envois.
- **Moteur de synchro** (montage) : un seul fil fait `pull` puis exécute la file, et recommence tant qu'il a envoyé
  quelque chose (pour ingérer nos propres échos). Il est réveillé par FUSE (changement local, regroupé 500 ms), par le
  WebSocket temps réel (regroupé 100 ms) ou par la minuterie (`--poll`, 30 s ; 5 s hors ligne). « À jour » = un cycle
  sans erreur réseau qui laisse la file vide : écrit dans `<data-dir>/status.json`
  (`state`, `pending_ops`, `since_start_s`, `pulled`, `pushed`, `realtime`), utilisé par les tests et les mesures. Au
  démarrage, le premier cycle a lieu tout de suite.
- **Temps réel** : WebSocket `wss://<instance>/realtime/` (`AUTH` avec le jeton OAuth, `SUBSCRIBE io.cozy.files`),
  utilisé **comme signal seulement** : un événement déclenche un `pull` du flux de changements, qui reste la seule
  source de vérité (un événement perdu ou une coupure coûtent au plus un intervalle de scrutation, jamais un
  changement manqué). Après chaque (re)connexion, un `pull` rattrape ce qui s'est passé entre-temps. Ping toutes les
  25 s (nginx ferme une connexion inactive au bout de 60 s), reconnexion avec attente exponentielle plafonnée à 60 s.
  `--no-realtime` : scrutation seule.
- **Flux sans `include_file_path`** : les dossiers portent toujours leur `path` (suffisant pour reconnaître la
  corbeille), les fichiers sont placés par `dir_id` ; calculer le chemin de chaque fichier coûte au serveur une
  recherche du dossier parent par fichier.
- **Signaux** : SIGINT et SIGTERM sont bloqués avant la création de tout fil ; un fil dédié les attend et démonte
  (`fusermount3 -u -z`). `AutoUnmount` n'est pas utilisé : il exige fusermount3 3.15 ou `allow_other`
  (Ubuntu 22.04 a la 3.10).

## Lot 5 : moteur de synchronisation

### Modèle à trois états (schéma v3, migré automatiquement)

- Colonnes **distantes** = les colonnes d'origine de `nodes` (`parent_id`, `name`, `size`, `md5`, `rev`, `mtime`,
  `trashed`) : dernier état vu dans le flux (ou renvoyé par nos requêtes).
- Colonnes **locales** `l_parent_id`, `l_name`, `l_size`, `l_md5`, `l_mtime`, `l_trashed` : surcharges locales,
  **NULL quand l'état local égale l'état distant** (cas courant : un arbre propre de 100 000 éléments ne coûte rien
  de plus).
- Colonnes **base** `b_rev`, `b_parent_id`, `b_name`, `b_md5` : dernier état synchronisé, photographié au moment où
  l'état local diverge pour la première fois ; NULL pour un élément propre. `If-Match` = révision de base.
- État **visible** (ce que montre le montage) = `coalesce(local, distant)`, avec un index d'expression
  `(coalesce(l_parent_id, parent_id), coalesce(l_name, name))` ; index partiel sur les éléments « sales »
  (`b_rev IS NOT NULL`) : le planificateur ne parcourt que ceux-là.
- L'ingestion n'écrit que les colonnes distantes ; une suppression définitive d'un élément qui a des changements
  locaux le garde (marqué « disparu ») pour que le planificateur le restaure. Une réponse du serveur à nos
  requêtes (`adopt_remote`) efface les surcharges devenues égales à l'état distant et fixe la nouvelle base.
- Éléments créés localement (`tmp-…`) : pas d'état distant ; leurs colonnes simples portent l'état local jusqu'à
  l'attribution de l'identifiant serveur (renommage/suppression pendant l'envoi conservés et rejoués).
- **Schéma v4 (2026-12-16, lot 8)** : table `file_meta (id, favorite, refs)`, creuse (une ligne seulement pour un
  favori ou un élément qui a des références), remplie depuis le flux, qui demande en plus `cozyMetadata.favorite`
  (champ imbriqué : la stack l'accepte dans `fields`) et `referenced_by`. Elle sert à la fenêtre Drive hors ligne
  (favoris, partages, `referenced_by`), pas à la synchronisation. Migration : à l'ouverture d'une base v3, les flux
  sont relus une fois depuis le début (`last_seq = 0`, comme `resync`) pour la remplir ; une ligne disparaît avec
  son élément (déclencheur).

### Planificateur (`planner.rs`, après chaque `pull`, sur les éléments sales dont la révision distante a changé)

| Local (local / base) | Serveur (distant / base) | Action |
|---|---|---|
| contenu modifié | contenu modifié, même md5 | rien à envoyer, nouvelle base |
| contenu modifié | contenu modifié | **copie de conflit** « Nom (conflit <nom public> AAAA-MM-JJ).ext » (date UTC) créée dans le même dossier et **envoyée tout de suite** (nouvel élément, l'envoi en attente lui est transféré) ; la version du serveur garde le nom d'origine ; conflit enregistré (`conflicts`), événement `conflict`, état `conflict` sur les deux fichiers |
| modifié (contenu, nom, opération en attente) | à la corbeille | **restauration** (`POST /files/trash/:id`, l'élément reste visible à sa place en attendant), puis envoi de la modification avec la révision restaurée ; si le serveur l'a supprimé définitivement (404) : recréé comme nouvel élément avec le contenu local |
| supprimé | modifié | suppression locale annulée : la version du serveur revient (téléchargée à la demande, ou tout de suite si épinglée) ; événement `redownload` |
| renommé ou déplacé | renommé ou déplacé | le nom du serveur l'emporte ; le nom local est proposé dans l'événement `rename_conflict` |
| autres combinaisons | | aucun chevauchement : opérations en attente « rebasées » sur la nouvelle révision |
| créé ou renommé | même nom pris par un élément du serveur | suffixe de conflit sur l'élément local (aussi sur une réponse 409) ; événement `name_clash` |
| élément local dans un dossier | dossier mis à la corbeille | le dossier est restauré |

Nom public : `GET /settings/instance` (une fois, gardé dans `meta`). Un 412 à l'exécution remet l'opération au
planificateur (au `pull` suivant) ; après trois 412 de suite, elle est mise de côté (`conflict`). **Rien n'est
perdu** : les versions écartées restent dans la corbeille Twake ; une suppression locale d'un fichier modifié
envoie d'abord la modification puis met à la corbeille.

Résolution (API `conflicts.resolve`, CLI `conflicts --resolve`) : `keep_both` enlève la marque ; `mine` envoie le
contenu de la copie comme nouvelle version du fichier d'origine, puis met la copie à la corbeille ; `server` met la
copie à la corbeille (restaurable). Une copie pas encore envoyée (hors ligne) est envoyée puis mise à la corbeille :
jamais supprimée sans trace.

La version du serveur que `mine` remplace est mise à la corbeille elle aussi (2026-12-26) : l'historique des versions
ne la garderait pas toujours (par défaut, cozy-stack ne garde pas une version remplacée moins de 15 minutes après la
dernière gardée). L'opération d'envoi porte une marque (`ops.remote_id` = nom de la copie, « Nom (version écartée
AAAA-MM-JJ).ext ») ; à l'exécution, elle devient trois requêtes : `POST /files/:id/copy`, `DELETE` de la copie, puis
l'envoi avec son `If-Match`. Coupure ou 5xx : réessayé, sans refaire une copie déjà faite. 403, 413 ou autre refus de
la copie : l'envoi ne part pas, il a le sort qu'il aurait eu avec la même réponse. 404 (fichier à la corbeille ou
supprimé entre-temps) : l'envoi part et le constate.

### Dossier « en attente d'envoi » (`<data-dir>/pending/`)

Fichiers de travail des écritures, envois en file et copies de conflit y vivent ; il n'est **jamais évincé**. Après
l'envoi, le fichier est **déplacé dans le cache** (`<cache>/<id>/<rev>`, copie si autre système de fichiers) : il
devient le contenu serveur de cette révision. Le cache ne contient donc que des contenus serveur. Lecture :
contenu local en attente s'il existe, sinon cache valide (md5 distant), sinon téléchargement.

### `rm -r` = une seule mise à la corbeille

Le noyau envoie `unlink` des fichiers puis `rmdir` des dossiers, de bas en haut. Chaque suppression masque
l'élément tout de suite et met en file un `trash` **retenu** 1,5 s (`ops.not_before`) ; chaque nouvelle
suppression repousse toutes les suppressions retenues (fin de rafale). Quand le `rmdir` d'un dossier arrive, les
`trash` de ses descendants supprimés localement sont supprimés de la file : un seul `DELETE /files/:id` du dossier
part, restaurable d'un bloc. Mesuré : `rm -r` de 16 entrées → 1 requête (contre 16).

### Détection du réseau (`netwatch.rs`)

- **rtnetlink** (toujours, y compris en conteneur, sans privilège) : socket `NETLINK_ROUTE` abonnée aux
  événements de lien, d'adresse et de route ; à chaque rafale, relecture des routes par défaut
  (`/proc/net/route`, `/proc/net/ipv6_route`, interface active, route non « reject »). Plus de route ⇒ **hors ligne
  immédiatement** : les lectures de fichiers non téléchargés échouent en `EIO` sans tenter le réseau, le moteur ne
  tente plus rien (état `offline`). Retour d'une route ⇒ le moteur sonde le serveur (un `pull`).
- **NetworkManager** quand il est présent : `gdbus monitor --system` sur `org.freedesktop.NetworkManager`
  (`StateChanged`) et lecture initiale de `State` ; état < 60 (`CONNECTED_SITE`) ⇒ hors ligne. Pas de
  bibliothèque D-Bus ajoutée (gdbus est présent sur les bureaux GNOME ; sinon ce canal est simplement inactif).
- Mesuré : première lecture d'un fichier non téléchargé après `ip link set eth0 down` : **`EIO` en 3 ms**
  (contre 8,2 s au lot 2) ; retour du réseau vu en 0,5 s. Un Wi-Fi « connecté » sans accès réel reste détecté par
  l'échec de la sonde (indice de 10 s comme avant).
- Lecture refusée hors ligne : événement JSON `offline_read` dans le journal d'activité (`{"path", "id", "size",
  "message"}`), consommé par l'interface (notification).

### Envois parallèles

L'exécuteur prépare chaque opération (lecture SQLite), exécute les requêtes HTTP **par lots de 4 en parallèle**
(`--parallel`), puis applique les réponses dans l'ordre de la file. Seules les opérations sur des fichiers (envoi,
renommage/déplacement, corbeille) sont parallélisées, jamais deux opérations du même élément dans un lot ; les
opérations sur des dossiers et les restaurations sont des barrières (dossier créé avant son contenu, mis à la
corbeille après que son contenu en est sorti). Un 409 dans un lot (deux renommages qui se croisent) est rejoué
seul ensuite.

### Cache et épinglage

- Limite de taille (réglage `cache_limit_bytes`, **10 Go** par défaut) ; éviction des contenus les moins récemment
  lus après chaque téléchargement et à chaque cycle. Jamais évincés : contenus épinglés (y compris par un
  ancêtre) et contenus en attente d'envoi (hors du cache par construction).
- Épinglage (`pin`/`unpin`, API ou CLI ; colonne `nodes.pinned`) hérité par les enfants : le moteur télécharge
  tout ce qui manque ou a changé sous les racines épinglées (4 à la fois), y compris les nouveaux fichiers et les
  nouvelles versions venues du serveur.
- `user.twake.state`, par priorité : `conflict` > `syncing` (requête en cours) > `pending` (modification locale ou
  opération en attente) > `pinned` (épinglé et présent) > `cached` > `online`. Dossiers : `pinned` ou `online`.

### Dossiers partagés et drives partagés

- Découverte (au premier cycle puis toutes les 60 s) : `GET /sharings/doctype/io.cozy.files` (partages
  synchronisés dont on est destinataire ; dossier local retrouvé par les références du partage) et
  `GET /sharings/drives` (drives partagés). Membre en **lecture seule** (`read_only`, ou aucune règle `sync`) ⇒
  **`EACCES`** sur toute modification dans le montage : pour un partage synchronisé, le serveur n'interdit pas
  l'écriture (elle ne serait simplement jamais propagée), c'est donc au client de refuser.
- Drive partagé : **un flux par drive** (`GET /sharings/drives/:id/_changes`, position propre dans `feeds`,
  `nodes.feed = drive:<id>`), toutes les opérations par les routes `/sharings/drives/:id/…` (téléchargement,
  envoi, `mkdir`, `PATCH`, corbeille, restauration). Le flux ne contient pas la racine du drive : elle est créée
  localement sous le dossier local **« Drives partagés »** (identifiant `local.shared-drives-dir`, jamais envoyé,
  non modifiable). Le flux d'un drive signale chaque changement du propriétaire hors du drive comme une
  suppression : seules les lignes du même flux sont concernées.
- Déplacement entre le Drive personnel et un drive partagé, ou entre deux drives : `POST /sharings/drives/move`
  (ADR 019, voir « Comblement des manques »). Les drives qu'on possède sont enregistrés (`owned_drive`) : un
  déplacement à travers leur frontière passe aussi par cette route (un `PATCH` reçoit 422).
- **Fiches de partage gardées en local (P6 b, 2026-12-22)** : la découverte lit les partages dans la base locale,
  rafraîchie juste avant par le **miroir** `io.cozy.sharings` (voir « Miroir de doctypes ») ; une seule requête
  (`GET /sharings/doctype/io.cozy.files?shared_docs=false`) au lieu de deux (`/sharings/drives` n'est plus lu : ses
  drives sont ceux de la liste qui ont `drive` et `active`). Un événement temps réel sur `io.cozy.sharings` (droits
  changés, nouveau partage, retrait) fait relire les partages au cycle suivant, sans attendre la minute. Un drive qui
  **passe en lecture seule** est vu là, avant tout refus d'écriture : ses modifications en attente (hors suppressions)
  passent aussitôt à l'état `refused` (dernière erreur « read-only: … », aucune requête envoyée), une alerte
  `write_refused` et une entrée `drive_read_only` ; un dossier partagé dont nos droits changent donne `share_read_only`
  / `share_writable`.
- **Drives imbriqués (P50, ADR 027, 2026-12-23, `nested.rs`)** : un drive dont la racine est dans un autre drive
  dont on est membre, ou dans un dossier partagé avec nous, n'est montré **qu'une fois**, à cet endroit ; son flux
  n'est pas lu (`feeds_to_pull`, `pull_feed`), ses lignes restent celles de l'endroit englobant (un seul
  téléchargement), les écritures passent par les routes du drive englobant (droits effectifs : un drive intérieur
  modifiable reste modifiable dans un drive englobant en lecture seule, `is_read_only`). Reconnaissance sans
  requête : la ligne de sa racine vient du flux d'un autre drive ; ou un dossier du partage a pour identifiant le
  `XorID` de la racine (`xor_related`, contrôle sur 64 bits) — les lignes déjà lues du drive sont alors retirées si
  aucune n'a de modification locale. « Drives partagés » reçoit un **lien symbolique relatif** au nom du drive (table
  `drive_links`, schéma v8, recalculée après chaque lecture : `refresh_drive_links`) : synthétisé par le montage
  (inode = celui de la cible avec le bit 60), jamais une ligne, jamais envoyé, `EACCES` pour le supprimer ou le
  renommer. Quitter le drive englobant, ou sa racine sortie par le propriétaire : le sous-arbre est **rendu** au
  drive intérieur (mêmes lignes, inodes, cache, épinglages ; `nested::hand_over`), son flux reprend. RPC
  `drives.links`. Tests : `nested::tests` (9), **EDGE-SD-12**, **EDGE-SD-13**.
- Jeu `sharing` : `bin/stack reset sharing` (jeu `small`, puis alice partage « Projet partagé » et le drive
  « Drive Équipe » avec bob en écriture et claire en lecture seule ; invitations lues dans Mailpit et acceptées
  sans navigateur : `infra/datasets/sharing/setup.py`).

### Miroir de doctypes (`mirror.rs`, `sharings.rs`, schéma v7, 2026-12-22)

Composant générique qui garde dans la base locale les documents d'un doctype du serveur (première utilisation :
`io.cozy.sharings`, P6 b ; ensuite la piste « applications Twake servies depuis la base locale », `docs/todo.md`).
Un miroir = `MirrorSpec { doctype, source, selector }` :

- **source `Changes`** : flux des changements de l'API de données (`GET /data/:doctype/_changes?since=<seq>
  &include_docs=true&limit=1000`), incrémental depuis la position gardée (`mirror_state.seq`), pages jusqu'à
  `pending = 0`, documents `_design/` ignorés, suppression = ligne effacée. C'est le mécanisme des fichiers, pour tout
  doctype lisible par `/data`.
- **source `Listing`** : routes JSON:API lues entières (`links.next` suivi) et comparées aux révisions gardées
  (`meta.rev`) : seuls les documents nouveaux ou changés sont écrits, ceux qui ne sont plus listés sont effacés.
  **Nécessaire pour `io.cozy.sharings`** : cozy-stack le classe parmi les doctypes réservés, illisibles par l'API
  de données (`model/permission/doctype.go`, `CheckReadable`) : `GET /data/io.cozy.sharings/_changes` répond
  **403 « reserved doctype io.cozy.sharings unreadable »** quel que soit le jeton (vérifié sur la stack de test), de même
  `_all_docs` et `GET /data/io.cozy.sharings/:id`. La route `GET /sharings/doctype/io.cozy.files?shared_docs=false`
  donne **tous** les partages qui portent sur des fichiers (côté propriétaire et destinataire, dossiers, fichiers et
  drives, actifs ou non), avec membres, règles et droits ; elle ne demande que `io.cozy.files` en lecture (donc
  aussi les installations antérieures à l'ADR 025). C'est aussi la requête de Drive. Quelques kilooctets, une requête.
- **selector** : sous-ensemble de Mango (`champ` à valeur, `$eq`, `$ne`, `$exists`, `$in`, `$nin`, `$gt`, `$lt`,
  `$and`, `$or`) ; un document qui ne correspond pas n'est pas gardé (effacé s'il cesse de correspondre). Aucun pour
  les partages.
- **Stockage** : `mirror_docs (doctype, id, rev, doc, updated_at)` (document entier, tel que la source le donne :
  objet JSON:API d'une route de liste, document CouchDB d'un flux) et `mirror_state (doctype, seq, synced_at, status,
  error)`. Une **vue SQL `sharings`** donne les colonnes utiles des partages (`sharing_id, rev, description, owner,
  drive, active, root_id, app_slug, members, rules`, par `json_extract`). Une lecture = une transaction.
- **Temps réel** : signal seulement, comme pour les fichiers. `realtime::run_with` s'abonne aussi aux doctypes
  miroirs (`Signal::Doc`) ; le moteur relit alors les partages au cycle suivant (et à chaque reconnexion, pour ce qui
  a pu être manqué). Un jeton qui n'a pas le droit de les suivre (installation antérieure à l'ADR 025, portée
  `io.cozy.files`) : la stack répond `forbidden` à cet abonnement, il est **abandonné** (journal « not allowed to watch
  it ») et la connexion reste ouverte pour les fichiers (avant, toute erreur faisait reconnecter) ; les partages sont
  alors relus toutes les minutes comme avant. Le jeton à portée `*` (ADR 025) peut s'abonner.
- **Refus** (403 sur la source) : les documents gardés restent, `status = forbidden`, l'appelant garde son
  comportement d'avant (la découverte des partages échoue comme avant : rien n'est retiré sur un refus).
- Vérifié : tests unitaires `mirror::tests` (liste comparée par révision, refus, flux incrémental filtré, sélecteur),
  `sharings::tests`, `realtime::tests::refused_subscription_is_recognized`, `recovery::tests::read_only_drive_holds_its_pending_changes`
  ; contre la stack : EDGE-SD-09 (droits vus par le temps réel), EDGE-SD-10 (jeton sans `io.cozy.sharings`).

**Windows (`twake-vfs`)** (depuis le 2026-12-24, PR #20) : mêmes partages et drives partagés que Linux. Découverte par `twake_core::discover` (au démarrage, toutes les minutes, au retour du réseau, sur `Signal::Doc`), temps réel par `realtime::run_with(&instance, &[mirror::SHARINGS], …)`, un flux par drive, état `warning` (P49) et `drive_changes_dropped` (P51) ; il expose `sharings.list`, `sharings.get`, `mirror.status`, `drives.refused[.send|.cancel]` et `drives.links`. Différences propres à Cloud Files (lecture seule par l'attribut du fichier, écritures forcées rangées dans « Récupérés », raccourcis `.lnk` pour les drives imbriqués) : `crates/twake-vfs-windows/README.md`.

## API locale du service (JSON-RPC 2.0)

Pour l'interface Electron (lot 6). Socket Unix `<data-dir>/twake-sync.sock` (par défaut
`~/.local/share/twake-desktop/twake-sync.sock`), **mode 600**, créé par `mount`, supprimé au démontage. Un objet
JSON par ligne dans chaque sens ; une connexion peut enchaîner les requêtes. Client minimal :
`twake-sync rpc <méthode> ['<params JSON>'] [--follow]`.

| Méthode | Paramètres | Résultat |
|---|---|---|
| `status` | — | `{state, pending_ops, conflicts, offline, paused, cache_bytes, cache_files, cache_limit_bytes, pinned_roots, pinned_files, since_start_s, last_cycle_s, pulled, pushed, fetched, planner, realtime, at, error?}` ; `state` ∈ `up_to_date`, `syncing`, `offline`, `paused`, `error`, `warning` (et `starting`) ; **`warning`**
(2026-12-22, P49) : tout est synchronisé sauf un drive partagé illisible pour le moment (`warning_kind:
drive_unavailable`, `warning` = message en anglais, `drives_unavailable` le nomme ; les modifications qui attendent ce
drive ne comptent pas pour le reste) ; avant, c'était `error` / `error_kind: drive_unavailable`. Depuis l'intégration du lot 6 : `transfer {items, uploads, downloads, done_bytes, total_bytes, eta_s?}` (absent au repos ; les envois progressent octet par octet depuis le 2026-12-15), `last_sync_at`, `offline_since` (hors ligne seulement), `quota {used_bytes, total_bytes}` (portée `io.cozy.settings`, `GET /settings/disk-usage`, relu toutes les 60 s), `items`, `pinned_bytes`, `db_bytes`, `paused_until`, `error_kind` (`auth_expired`, `disk_full`, `service`, `server_unavailable` depuis le 2026-12-16 : erreur 5xx / 429, nouvel essai à `retry_at`), `failed_ops` (modifications refusées pour de bon, 2026-12-16) ; depuis le 2026-12-15 : `metered` (connexion limitée), `prefetch_suspended`, `kernel_cache {known_inodes, notifications}` |
| `activity` | `{limit?: 50 (≤ 500), after_id?}` | entrées `{id, at, kind, data}`, les plus récentes d'abord (ou à partir de `after_id`, dans l'ordre) |
| `ops.list` | `{all?: false}` | opérations en attente (avec `all` : aussi mises de côté) `{id, kind, ino, base_rev, size, state, attempts, last_error, not_before, item_path, progress_bytes?, revertible, …}` (`progress_bytes` : octets déjà envoyés de l'envoi en cours ; `revertible` (2026-12-22) : `ops.revert` possible, c'est-à-dire opération `failed` d'un type connu, hors création dans « Récupérés ») |
| `ops.retry` | `{id?}` | remet en file les opérations `failed` (toutes, ou `id`) ; `{retried}` (2026-12-16) |
| `ops.revert` | `{id}` | (2026-12-22, `twake-sync`) **annule la modification locale** d'une opération `failed` : l'élément revient à l'état du serveur, l'opération quitte la file, et un contenu local qui serait perdu part dans « Récupérés » (rien n'est perdu, ADR 021). Résultat `{reverted: id, recovered_path, kind}` (`recovered_path` : chemin dans le Drive de ce qui a été mis dans « Récupérés », ou `null`). Erreurs : `-32004` opération inconnue ; `-32000` (message en anglais) si elle n'est pas `failed` ou ne peut pas être annulée ; `-32602` sans `id`. Entrée d'activité `sync_reverted {path, kind, recovered_path}`. Par type : envoi d'un **nouveau fichier** → le fichier part dans « Récupérés » sous « nom (récupéré AAAA-MM-JJ).ext » (même contenu, création relancée là, Drive personnel) ; **nouvelle version** → le contenu local est envoyé comme nouveau fichier dans « Récupérés », l'élément reprend la version du serveur ; **`mkdir`** → le dossier et tout ce qui a été créé dedans partent dans « Récupérés » sous « nom (récupéré AAAA-MM-JJ) » (leurs créations suivent ; les éléments du serveur déplacés dedans reviennent à leur place) ; **`move`** (renommage, déplacement, aussi entre drives) → nom et dossier du serveur (un élément local qui a pris ce nom entre-temps reçoit un suffixe de conflit du planificateur) ; **`trash`** → l'élément revient, avec le contenu supprimé avec lui (`rm -r`) ; mise à la corbeille d'un élément remplacé par un renommage par-dessus (plus de ligne locale) : abandonnée et flux relus depuis le début (comme `resync`) pour le faire réapparaître ; **`restore`** → la suppression du serveur l'emporte, l'élément (et son sous-arbre) retourne à la corbeille, contenus non envoyés dans « Récupérés » (« Récupérés/<dossier> » pour un dossier), autres modifications locales abandonnées, conflits ouverts fermés ; **`meta`** → bit exécutable du serveur. Non annulables (`revertible: false`) : création dans « Récupérés » lui-même, restauration de « Récupérés », type inconnu : les relancer (`ops.retry`) |
| `conflicts.list` | `{all?: false}` | `{id, kind, orig_name, copy_name, orig_path, copy_path, copy_uploaded, created_at, state, resolution, modified_by, local: {modified_at, size}, remote: {modified_at, size, trashed, modified_by}, shared_drive: {owner} \| null}` (`local` = la copie de conflit, faite du contenu de cet appareil ; `remote` = la version du serveur ; `kind` ∈ `content`, `name`, `deleted_remote` ; `modified_by` : auteur d'après le serveur, `null` s'il ne le dit pas, voir plus bas ; `shared_drive` : le fichier est dans le drive partagé de quelqu'un d'autre, la version écartée va dans la corbeille de ce propriétaire) |
| `conflicts.resolve` | `{id, choice: "keep_both" \| "mine" \| "server"}` | `{resolved: id}` ; pour `deleted_remote` : `keep_both`/`mine` gardent l'élément restauré, `server` le remet à la corbeille (la version locale dans son historique) |
| `pin`, `unpin` | `{id}` ou `{path}` (chemin dans le Drive) | `{id, path, pinned}` |
| `pause`, `resume` | `pause {duration_s?}` | `{paused, paused_until}` (en pause : ni `pull` ni envoi ; le montage reste utilisable ; avec `duration_s`, reprise automatique) |
| `settings.get` | — | `{cache_limit_bytes, min_free_bytes, evict_after_days, upload_limit_bps, download_limit_bps, prefetch_on_metered, index_enabled, index_limit_bytes, index_exclude}` (défauts : 10 Go, 1 Go, 0 = jamais, 0 = illimité, 0, `false`, `true`, 2 Gio, `[]` : identifiants de dossiers dont les fichiers ne sont pas indexés) ; mêmes réglages sous Windows (`twake-vfs`, rien n'y est évincé) |
| `settings.set` | sous-ensemble de ces champs | les réglages + `{evicted_files, evicted_bytes}` (éviction immédiate) ; clé inconnue ou mauvais type : `-32602`, rien n'est écrit |
| `tree.list` | `{path \| id, files?: false}` | enfants d'un dossier (dossiers seulement, sauf `files`) : `{id, path, name, type, size, files, pinned, pinned_by_parent, partially_pinned, offline_state: none \| downloading \| up_to_date, progress?, has_children}` ; `size` = total des fichiers du sous-arbre ; depuis le lot 8 aussi `dir_id, rev, md5, mime, mtime` (secondes Unix) : la fenêtre Drive hors ligne en fait des documents `io.cozy.files` |
| `files.query` | `{view: "recent" \| "favorites" \| "referenced", limit?: 50 (≤ 1000), offset?: 0, ref_type?}` | (2026-12-16, lot 8) les vues de Twake Drive qui ne sont pas un dossier, pour la fenêtre Drive hors ligne : `recent` = fichiers du Drive personnel, les plus récemment modifiés d'abord (date du serveur, ou de la modification locale) ; `favorites` = favoris ; `referenced` = éléments qui ont des références (`ref_type` : d'un seul type, par exemple `io.cozy.sharings` pour les partages). Seulement les éléments visibles du Drive personnel (ni corbeille, ni drives partagés, ni dossiers locaux). Entrées : `{id, path, name, type, size, dir_id, rev, md5, mime, mtime, pinned, available, favorite, referenced_by}`. `tree.list` et `item.info` donnent aussi `favorite` et `referenced_by` (`[{type, id}]`). **À ajouter à `twake-vfs`** (Windows) : sans elle (`-32601`), la fenêtre Drive garde la dernière réponse vue en ligne pour ces vues |
| `search.names` | `{q, limit?: 50 (≤ 500), dir?, type?: "file" \| "directory"}` | (2026-12-22, lanceur) recherche par **nom** dans toute l'arborescence visible (hors corbeille et éléments cachés du montage), **hors ligne compris**, sans tenir compte des accents, de la casse ni de la forme Unicode (NFC/NFD) : `{items: [{id, path, local_path, name, type, size, mime, mtime, dir_id, state, pinned, available, score, favorite?, referenced_by?}], total, indexed, took_ms}`, meilleurs d'abord. `score` (0 à 1000) : nom exact (ou sans extension) 1000, début du nom 900, début d'un mot 750, ailleurs 600, tous les mots 400+, certains mots dans le nom d'un dossier parent 250+ ; moins un peu pour les noms longs et les éléments profonds. `dir` : seulement les enfants de ce dossier (parcours `/` du lanceur ; `q` vide : dossiers d'abord puis par nom ; `-32004` si inconnu). Même méthode dans `twake-vfs` (Windows), même index (`twake_core::search`) |
| `search.query` | `{q, limit?: 50 (≤ 200), type?, dir?, classes?, after?, before?, drive?, snippet_chars?: 160, snippet_from?: 0}` | (2026-12-23, ADR 028) **noms** de toute l'arborescence (comme `search.names`) et **textes** des fichiers présents sur le poste, fusionnés : mots racinisés (français ou anglais), sans accents ni casse, `"expression exacte"`, préfixe du dernier mot tant que la saisie ne finit pas par une espace. `{items: [… comme search.names, + score, match: "name" \| "content" \| "both", snippet?: [{text, hl}]], name_total, content_hits, index: {documents, queued, paused} \| null, took_ms}`. Classement : score du nom (0 à 1000) ; contenu seul 100 à 500 selon le score BM25 rapporté au meilleur ; nom et contenu : score du nom + 50. `dir` : sous ce dossier, à toute profondeur ; `classes` : `pdf`, `text`, `spreadsheet`, `slides`, `mail`, `image`, `video`, `audio`, `other` ; `after` / `before` : date de modification ; `drive` : `personal` ou `drive:<id>`. Un fichier sorti du cache reste trouvé (P14) avec `available: false`. `snippet_from` : extraits à partir de ce rang seulement (la fenêtre Drive qui pagine n'en demande que pour sa page) |
| `search.status` | — | `{available, documents, queued, current, paused: null \| "battery" \| "disabled" \| "limit", size_bytes, limit_bytes, last_round_at, last_error, counts: {indexed, empty, too_big, failed, text_bytes}, failures: [{id, error}]}` |
| `search.reindex` | `{id}` ou `{all: true}` | oublie ce qui a été fait (un fichier ou tout) et réindexe au passage suivant : `{started: true}` |
| `sharings.list` | `{filter?: "all" \| "by_me" \| "with_me" \| "drives"}` | (2026-12-22, P6 b) partages gardés en local (miroir `io.cozy.sharings`) : `{sharings: [objets JSON:API tels que les liste `GET /sharings/doctype/io.cozy.files?shared_docs=false`], synced_at, status}` ; `by_me` : `owner`, `with_me` : les autres, `drives` : drives actifs (comme `GET /sharings/drives`). `synced_at` : dernière lecture réussie (`null` : jamais), `status` ∈ `ok`, `forbidden`, `error`, `never`. Lu hors ligne par la fenêtre Drive. `-32602` filtre inconnu |
| `sharings.get` | `{id}` | `{sharing}` (objet JSON:API) ; `-32004` inconnu |
| `mirror.status` | — | état de chaque miroir : `[{doctype, seq, synced_at, status, error, docs}]` |
| `drives.links` | — | (2026-12-23, P50, ADR 027) liens de « Drives partagés » vers les drives montrés dans un autre drive ou dans un dossier partagé (lecture seule) : `[{sharing_id, name, path, target_id, target_path, enclosure}]` ; `path` = chemin du lien (`/Drives partagés/<nom>`), `target_path` = chemin du dossier montré (`null` tant qu'il n'est pas visible), `enclosure` = `drive:<id>` ou `folder:<id>`. Sous Linux, le montage les montre en liens symboliques ; **à reprendre dans `twake-vfs`** (Windows) quand il aura les drives partagés : raccourcis `.lnk` posés par le service, hors synchronisation (ADR 027) |
| `cache.list` | `{limit?: 20}` | plus gros fichiers en cache : `{id, path, size, last_open_at, pinned}` |
| `cache.evict` | `{path \| id}` ou `{all: true}` | `{evicted_files, evicted_bytes}` : « Libérer de l'espace » (retire l'épinglage de l'élément puis ses contenus en cache ; refusé, `-32000`, si un dossier parent est épinglé) ; `all` : tout le cache non épinglé. Les contenus en attente d'envoi ne sont jamais dans le cache |
| `resync` | — | `{started: true}` : tous les flux sont relus depuis le début au cycle suivant |
| `item.info` | `{path \| local_path \| id}` | `{id, rev, path, local_path, name, type, size, md5, state, dir_id, mime, mtime, pinned, available, edit_lock, held_rev, keep_fresh_until}` (`available` : contenu lisible hors ligne, utilisé par la fenêtre Drive du lot 8), `state` ∈ `online`, `cached`, `pinned`, `pending`, `syncing`, `conflict` (valeurs de l'attribut `user.twake.state`) ; `local_path` (chemin dans le dossier Twake Drive, avec les noms locaux) : `-32004` hors du dossier. `twake-sync` (depuis le 2026-12-15) ajoute `edit_lock {since, until}` ou `null`, `held_rev` (révision du serveur retenue par le verrou) et `keep_fresh_until`. Windows (`twake-vfs`) : `local_path` est résolu par l'identité du fichier fantôme |
| `edit.begin` | `{id \| path \| local_path, lease_s?: 60 (≤ 600)}` | `{id, rev, locked: true, since, until, lease_s}` — **verrou d'édition** de l'éditeur Office (ADR 016, `twake-sync`) : tant qu'il tient, un changement du serveur sur ce fichier n'est pas appliqué (le dossier Twake Drive garde la version ouverte dans l'éditeur ; la révision est notée dans `held_changes`). Bail renouvelé en rappelant `edit.begin` ; le verrou tombe à la fin du bail ou dès que la **connexion** qui l'a pris se ferme (éditeur arrêté ou planté). Si le fichier reçoit une modification locale (enregistrement de l'éditeur), le changement retenu est appliqué aussitôt : le planificateur fait la copie de conflit de notre version, l'original prend la version du serveur (rien n'est écrasé) |
| `edit.end` | `{id \| path \| local_path}` | `{id, released, held_rev}` : fin du verrou ; le changement retenu est appliqué au cycle suivant |
| `cache.keep_fresh` | `{id \| path \| local_path, duration_s?: 7 jours (≤ 90 j, 0 = retirer)}` | `{id, until}` : document modifié récemment dans l'éditeur ; ses nouvelles versions (sauvegardes du Document Server) sont téléchargées dans le cache aussitôt, et son contenu n'est pas évincé, jusqu'à `until`. `cache.evict` retire la marque |
| `item.info` (Windows) | `{path \| local_path \| id}` | `twake-vfs` : mêmes champs que `twake-sync` (depuis le 2026-12-15, nuit), `available` = fichier fantôme hydraté ou fichier local ; `local_path` est résolu par l'identité du fichier fantôme. `edit.begin`, `edit.end`, `cache.keep_fresh` : mêmes contrats (verrou levé à la fermeture de la connexion au tube ; « garder à jour » = hydratation aussitôt de la nouvelle version) |

**macOS (`twake-vfs-macos serve`, ADR 037)** : même contrat sur un socket Unix du dossier du groupe d'applications, avec en plus les méthodes `fp.*` de l'extension File Provider et du superviseur, décrites en tête de `crates/twake-vfs-macos/src/fs.rs`. Différences :
- `status` donne en plus `pid` et `folder` : `{path, enabled, error}`, ce que le superviseur sait du dossier Twake Drive (`null` tant qu'il ne l'a pas dit). C'est macOS qui choisit `path`, et l'utilisateur qui autorise le dossier dans les Réglages (`enabled`). Un changement déclenche un événement `status`.
- `local_path` suit les noms du Finder, numéros compris, et vaut `null` tant que le dossier n'est pas autorisé.
- macOS garde les contenus. `cache.list`, `cache_bytes`, `tree.list` et `item.info` les comptent quand même : le service note ce qu'il donne à macOS, et le superviseur lui en apporte la liste complète toutes les dix minutes.
- `cache.evict` répond avec ce qui sera libéré, puis le superviseur demande à macOS de le faire ; un fichier ouvert reste. `settings.set` répond donc toujours `evicted_files: 0`.
- `pin` ne marque que l'élément lui-même : macOS l'applique à ce que le dossier contient.

**Windows (`twake-vfs run`, ADR 024)** : même contrat sur un **tube nommé** réservé à l'utilisateur (SID et SYSTEM ;
clients distants refusés), `\\.\pipe\twake-desktop-ng.<SID>.<pid>` créé avec `FILE_FLAG_FIRST_PIPE_INSTANCE`, nom
publié dans `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe` (les clients le lisent là). Différences : « toujours
conserver » est l'état d'épinglage du fichier fantôme (`pin`, `unpin`, `cache.evict` le posent, le moteur télécharge
ou libère) ; `tree.list` et `cache.list` lisent les attributs des fichiers ; `settings.set` garde `cache_limit_bytes`
sans l'appliquer (Windows gère l'espace des fichiers non épinglés) ; `status` donne en plus `pid`, `exe`, `root`,
`version`, `parked_ops` (envois refusés deux fois par le serveur ; les conflits de contenu donnent une copie de conflit, comme sous Linux).
Modifications refusées (2026-12-22) : `failed_ops` dans `status` et `ops.retry {id?}` comme sous Linux ; **pas
d'`ops.revert`** (`-32601`) : sous Windows, annuler une modification locale veut dire aussi changer les fichiers sur le
disque (fichiers fantômes, noms, contenus), que le moteur verrait sinon comme de nouvelles modifications locales ;
`ops.list` donne `revertible: false`. Client :
`twake-vfs rpc <méthode> ['<params JSON>'] [--follow]`. Compte : `twake-vfs account save | show [--secrets] |
delete | refresh` (même code que `twake-sync`, `twake_core::secrets::account_command`).
| `subscribe` | `{after_id?}` | `{subscribed: true}`, puis des notifications `{"method": "event", "params": …}` jusqu'à la déconnexion |

Événements de `subscribe` : `{"type": "activity", "entry": {id, at, kind, data}}` pour chaque nouvelle entrée du
journal, et `{"type": "status", "status": {…}}` à chaque changement d'état, de file, de conflits, de pause ou de
réseau. Le journal d'activité (table `activity`, 500 dernières entrées) est la source : rien n'est perdu entre
deux lectures. Types d'entrées : `offline_read`, `offline`, `online`, `conflict`, `conflict_resolved`,
`rename_conflict`, `name_clash`, `restore`, `redownload`, `forbidden` (403, lecture seule), `quota_exceeded` (413),
`pin`, `unpin`, `pause`, `resume`, `pinned_downloaded` ; depuis l'intégration du lot 6 : `uploaded` (`size`, `new`),
`created` (dossier), `renamed`, `trashed` (modification locale arrivée sur le serveur), `downloaded` (nouvelle version
d'un fichier épinglé, donc modifié sur le serveur), `evicted` (`files`, `bytes`), `resync`. Un changement de `transfer`
ou d'`error_kind` déclenche aussi un événement `status`, de même (service Linux et macOS) qu'un changement de l'espace
occupé : `cache_bytes` et `cache_files` (tout ce qui est gardé ici, épinglé compris), `pinned_bytes`, `pinned_files`,
`pinned_roots`, et que chaque cycle terminé (`last_sync_at`, `items`). Depuis le 2026-12-15 : `renamed` et `moved` portent `from`
(ancien chemin), `moved` aussi `from_drive`, `to_drive`, `same_id` (déplacement entre drives), `downloaded` porte `by` ;
nouveaux types `name_warning` (`name`, `reasons` : `windows`, `case`, `clashes_with`), `recovered`, `upload_lost`,
`share_removed` (`name`, `kind`, `recovered`), `prefetch_suspended` / `prefetch_resumed`, `conflict` avec
`kind: deleted_remote` ; depuis le 2026-12-16 : `sync_retry`, `sync_error` (modification refusée pour de bon) ; depuis
le 2026-12-22 : `sync_reverted` (`path`, `kind`, `recovered_path` : modification refusée annulée, `ops.revert`) ;
drives partagés (H4, P35) : `drive_unavailable`, `drive_available`, `write_refused` (`path` `null` quand le drive est vu en
lecture seule avant tout envoi), `drive_writable`, `refused_cancelled`, `moved_out_kept` ; depuis le 2026-12-22 (P6 b,
P51) : `drive_read_only` (`drive`, `sharing_id`, `held` : modifications retenues), `share_read_only` /
`share_writable` (`name` : dossier partagé), `drive_changes_dropped` (`drive`, `folders` : chemins des dossiers créés
ici, `renames` : `[{path, from}]`, `recovered`, `recovered_in` : un drive retiré a emporté des dossiers créés et des
renommages faits sur cet appareil et pas encore envoyés ; écrite juste avant `share_removed`). Événement `{"type": "conflicts", "conflicts": [...]}` (même contenu que `conflicts.list`)
quand la liste des conflits ouverts change (nouveau, résolu, auteur trouvé).

## Compte et jetons (coffre du système, ADR 015)

Le compte OAuth de l'appareil est **un seul élément du coffre du système**, écrit par l'assistant de l'interface et
lu par le service (qui y réécrit les jetons rafraîchis). Schéma (JSON, UTF-8) :
`{version: 1, instance, client_id, client_secret, registration_access_token, access_token, refresh_token, scope, updated_at}`.

| Plateforme | Emplacement |
|---|---|
| Linux | Secret Service (gnome-keyring, KWallet, KeePassXC), collection par défaut ; attributs `application=twake-desktop-ng`, `kind=oauth-account`, `xdg:schema=org.twake.DesktopNG.Account`, `instance` ; libellé « Twake Desktop NG — <instance> » ; secret `text/plain` = le JSON. Lisible avec `secret-tool lookup application twake-desktop-ng kind oauth-account`. Jamais la collection « session » (en mémoire) : sans collection par défaut, `save` demande sa création (fenêtre de gnome-keyring) |
| Windows | Gestionnaire d'identifiants, identifiant générique `twake-desktop-ng/account` (`UserName` = instance, blob = le JSON, 2 560 octets au plus ; un compte réel fait environ 1,6 ko). `twake-vfs` le lit quand `<data-dir>\token.json` n'existe pas. Compilé pour `x86_64-pc-windows-gnu`, **pas encore essayé dans la VM** |
| macOS | Trousseau « session », un mot de passe d'application par compte : service (« Emplacement ») `twake-desktop-ng/account`, compte = `<id>`, libellé « Twake Desktop NG — <id> », secret = le JSON. `--instance` est toujours nécessaire. macOS ne le donne à lire qu'au programme qui l'a créé, reconnu à sa signature (identifiant et équipe Apple, quelle que soit la version). Un autre programme peut l'effacer ou l'écraser (le compte devient alors illisible) : `account save` le rétablit. `serve` n'ouvre jamais de fenêtre du Trousseau : compte illisible ou Trousseau verrouillé, il s'arrête et le superviseur le relance |
| Tests | fichier JSON (`--token-file`, `TWAKE_TOKEN_FILE`) ; la sortie de `bin/stack token` (`instance`, `access_token`) est acceptée, `bin/stack account <instance>` donne un compte complet (secret du client, jeton de rafraîchissement) |

```
twake-sync account save < compte.json      # ce que fait l'interface après son assistant
twake-sync account show [--secrets]        # sans secret par défaut ; code 3 s'il n'y a pas de compte
twake-sync account refresh                 # renouvelle le jeton d'accès maintenant
twake-sync account delete
twake-sync mount ~/Twake\ Drive            # sans --token-file : compte lu dans le coffre (attendu 60 s au plus, --wait-account)
```

macOS : mêmes commandes avec `twake-vfs-macos --instance <adresse de l'espace> account …`, et `serve` au lieu de `mount`.

**Plusieurs comptes (ADR 034)** : un élément par compte, distingué par son attribut `instance` (Windows : identifiant
`twake-desktop-ng/account/<id>`, `<id>` = hôte de l'espace en minuscules, `:port` → `_port` ; l'ancien
`twake-desktop-ng/account` reste celui de son compte). `--instance <adresse de l'espace>` (ou `TWAKE_INSTANCE`) limite
`account …` et `mount` à ce compte ; `save` ne remplace que l'élément du même espace ; sans `--instance`, un coffre
qui contient plusieurs comptes est refusé (« several accounts… ») au lieu d'en choisir un. Un service par compte, chacun
avec ses `--data-dir` et `--cache-dir` ; `status` renvoie `instance`.

```
twake-sync --instance https://ben.twake.app --data-dir ~/.local/share/twake-desktop/accounts/ben.twake.app \
  --cache-dir ~/.cache/twake-desktop/accounts/ben.twake.app mount ~/Twake\ Drive\ -\ Perso
```

Rafraîchissement (`twake-core::api`) : sur un 401, ou un 400 « Expired token » / « Invalid JWT token » (réponses de
cozy-stack), le client relit d'abord le coffre (l'interface a pu enregistrer une nouvelle autorisation), sinon
`POST /auth/access_token` (`grant_type=refresh_token`), réécrit le compte et rejoue la requête une fois. Un seul
rafraîchissement à la fois ; le WebSocket se reconnecte avec le jeton courant. Refus : erreur `Auth`, état `error`,
`error_kind: auth_expired`. Le montage refuse une base d'une autre instance (`meta.instance`).

Erreurs : codes JSON-RPC standard (`-32700` analyse, `-32600` requête invalide, `-32601` méthode inconnue,
`-32602` paramètres), `-32000` erreur du service, `-32003` hors ligne, `-32004` élément ou conflit introuvable.

```
$ twake-sync --data-dir D rpc status
{"id":1,"jsonrpc":"2.0","result":{"state":"up_to_date","pending_ops":0,"conflicts":0,"offline":false,…}}
$ twake-sync --data-dir D rpc conflicts.resolve '{"id": 3, "choice": "mine"}'
{"id":1,"jsonrpc":"2.0","result":{"resolved":3}}
```

## Résultats (2026-12-14, jeu `small`)

- Synchro initiale d'alice : 42 changements (17 dossiers et 22 fichiers visibles, 178 047 octets, plus la racine, la
  corbeille et un fichier à la corbeille) en **0,054 s** (une page, HTTP 0,054 s, SQLite 0,0005 s) ; synchro
  incrémentale sans changement : 0,05 s. Les comptes, chemins, types et tailles sont identiques au parcours indépendant.
- Lecture à la demande : docx de 36 Ko en 0,046 s (premier accès), 0,002 s depuis le cache ; md5 identique au serveur.
- Hors ligne : `find` sur les 39 entrées en 0,007 s ; première lecture d'un fichier non téléchargé : `EIO` en 8,2 s
  (délai TCP) ; lectures suivantes : `EIO` en 0,002 s ; fichier en cache lisible ; rejeu 2 s après le retour du réseau.
- Ingestion synthétique sans réseau (`twake-sync bench-ingest --count 100000`) : 100 000 éléments en 1,8 s
  (génération JSON comprise ; analyse 0,18 s), base de 30 Mo, comptage de l'arbre en 0,11 s.
- Coût par requête `_changes` : environ 7 ms (page de 1 : 43 requêtes en 0,31 s).

**Extrapolation prudente pour 100 000 éléments** : côté client, quelques secondes au plus. Le temps dépendra
surtout du serveur (`_changes` avec `include_docs` et `include_file_path`, qui calcule le chemin de chaque
fichier), qu'on ne peut pas mesurer avec 42 documents. Une estimation grossière (1 ms par document au plus) donne
une à deux minutes, sous le seuil de 5 minutes, **à confirmer avec le jeu `large`**. (Confirmé depuis : 8,4 s, voir ci-dessous.)

## Mesures sur le jeu `large` (2026-12-14)

**Jeu** : instance dédiée `large.cozy.tdesk.dev.sonadresse.com` (alice, bob et claire ne sont pas touchés),
100 000 éléments = 5 000 dossiers (profondeur 1 à 4) + 95 000 petits fichiers (0 à 20 Ko, 4,5 Ko en moyenne,
430 Mo au total), noms variés (accents, 日本語, Ελληνικά, кириллица, espaces, apostrophes, parenthèses, quelques
émojis). Arbre généré par `infra/datasets/large/generate.py` (déterministe, bibliothèque standard, 14 s, 584 Mo sur
le disque, ignoré par git), importé par `bin/stack reset large` → `infra/datasets/large/load.sh`
(`cozy-stack files import` depuis `/datasets/large/tree`, une importation par dossier de premier niveau, 6 en
parallèle) : **22 minutes**. Côté serveur, environ 520 Mo (volume `stack-data`) + 220 Mo (CouchDB).

**Conditions** : client dans le conteneur `tdesk-e2e:22.04`, serveur atteint par son adresse publique (nginx +
Caddy + TLS) sur le même hôte (16 cœurs partagés, pas de latence réseau réelle) ; `tests/core/bench_large.py`,
résultats complets dans `tests/core/results-large.json`.

| Scénario (seuils de Ben) | Mesure | Seuil | |
|---|---|---|---|
| (a) synchro initiale, 100 003 changements (`twake-sync sync`) | **8,4 s** (51 pages de 2 000 ; HTTP 7,8 s, SQLite 0,4 s ; processus : 0,9 s CPU utilisateur, 0,4 s système, 21 Mo de RSS maximal) | 5 min | ✅ |
| (b) client arrêté, rien changé, redémarrage (`mount`) → « à jour » | **0,10 s** (une requête ; 12 Mo de RSS) ; `twake-sync sync` sans changement : 0,26 s | 1 min | ✅ |
| (c) 1 000 changements de métadonnées (500 locaux hors ligne + 500 serveur client arrêté), redémarrage → à jour dans les deux sens | **8,5 s** (989 changements ingérés, 489 opérations envoyées ; 16 Mo de RSS) ; arbres local et serveur **identiques** (5 106 dossiers, 95 036 fichiers, comparaison complète) | 2 min | ✅ |
| (d) délai changement serveur → visible dans la base et dans le montage, en ligne | **0,15 s** (médiane sur 20 créations et 20 renommages, maximum 0,17 s) avec WebSocket ; 4,6 à 5 s en scrutation seule toutes les 5 s | quelques secondes | ✅ |

Détails :
- **Vérification** : après (a) et après (c), l'arbre local (`twake-sync dump`) est comparé élément par élément
  (chemin, type, identifiant, taille, md5) au parcours indépendant du serveur (`walk_server.py`, `GET /files/:id`) :
  0 différence. Aucune opération mise de côté (`conflict`/`failed`) après (c).
- **Base SQLite** : 47,6 Mo après la synchro initiale (environ 480 octets par élément) ; 54 Mo avec le WAL après (c).
- **Montage** : `find` sur les 100 002 entrées du montage en 1,3 s (tout depuis SQLite) ; RSS du processus de
  montage 12 à 16 Mo, 11-12 fils.
- **Serveur pendant (a)** : CouchDB environ 100 % d'un cœur (pointe 135 %), cozy-stack 60 %. Une page de
  10 000 changements coûte 0,7 à 1,1 s, une page de 2 000 environ 0,16 s ; avec `include_file_path` 0,26 s
  (+60 %), d'où son abandon. Pendant (c) : CouchDB jusqu'à 570 % (déplacements de dossiers, mises à la corbeille).
- **(c), détail** : local (dans `Projets`, `Clients`, `Comptabilité`, réseau coupé, montage actif) : 60 `mkdir`,
  100 créations, 60 petites modifications (réécriture `O_TRUNC`, sans téléchargement), 100 renommages de fichiers,
  61 déplacements de fichiers, 20 renommages et 10 déplacements de dossiers, 5 `rmdir`, 84 suppressions ⇒ 489
  opérations en file (un élément créé puis déplacé localement n'en produit qu'une), en 0,56 s. Puis client arrêté ;
  serveur (dans `Marketing`, `Juridique`, `Développement`, par l'API) : 50 dossiers, 100 créations, 75
  modifications, 100 renommages, 65 déplacements de fichiers, 20 renommages et 10 déplacements de dossiers, 80 mises
  à la corbeille, en 9,7 s (15 à 31 ms par requête). Réseau rétabli, redémarrage : un premier cycle `pull` (989
  changements, dont les dossiers renommés et leurs descendants), file (489 requêtes séquentielles, environ 17 ms
  chacune), `pull` des échos.
- **(d), choix** : WebSocket `/realtime/` comme signal + `pull` du flux (voir « Temps réel »). Le délai mesuré
  (0,15 s) vient surtout du regroupement de 100 ms ; le `pull` incrémental lui-même prend environ 7 ms. En
  scrutation seule, le délai est en moyenne la moitié de l'intervalle (ici 4,6 à 5 s, car le rythme des essais se
  cale sur celui de la scrutation) ; avec 30 s par défaut, ce serait 15 s en moyenne, d'où le WebSocket.
- **Limites des mesures** : serveur local sans latence réseau (sur Internet, compter environ un aller-retour de plus
  par page et par opération : la file de (c), séquentielle, prendrait environ 489 × RTT, soit 25 s avec 50 ms de RTT ;
  envois en parallèle possibles plus tard) ; métadonnées seulement, comme prévu dans le scénario.

## Mesures avec 50 ms de latence (lot 5, 2026-12-14, seuils resserrés par Ben)

> **Mise à jour 2026-12-16** : nouvelles mesures avec le moteur actuel, gros dossiers, API locale, FUSE et fenêtre
> Drive hors ligne, trois points chauds corrigés : `docs/environnement/mesures-performances.md`, script
> `tests/perf/run.sh`. Le tableau ci-dessous est l'état du 2026-12-14.

**Conditions** : jeu `large` (100 000 éléments ; l'instance gardait l'état laissé par le (c) du lot 2, les
scripts de (c) étiquettent désormais leurs noms par exécution), client dans `tdesk-e2e:22.04`, **50 ms ajoutées à
chaque aller-retour** par `tc qdisc replace dev eth0 root netem delay 50ms` sur le conteneur du client (sortie
seulement : requêtes et accusés de réception retardés de 50 ms, soit +50 ms de RTT ; levé pendant le parcours de
contrôle du serveur, qui n'est pas mesuré). Le client passe par le **réseau Docker interne** (Caddy de dev-hub en
HTTP, puis cozy-stack ; TCP du noyau de bout en bout) :
`python3 -I tests/core/bench_large.py <dossier> --rtt-ms 50 --internal` (environ 6 minutes). Résultats complets
dans `tests/core/results-large.json` (champ `network` : méthode, chemin).

| Scénario | Mesure | Seuil | |
|---|---|---|---|
| (a) synchro initiale, 100 338 changements | **9,8 s** (21 pages de 5 000 ; HTTP 8,7 s, SQLite 0,8 s ; 25 Mo de RSS) ; arbre local == parcours indépendant (5 106 dossiers, 95 036 fichiers) | 60 s | ✅ |
| (b) redémarrage sans changement → à jour | **0,40 s** (découverte des partages et `pull` compris ; 14 Mo de RSS) ; `find` sur 100 143 entrées du montage : 2,6 s | 5 s | ✅ |
| (c) 1 000 changements (500 locaux hors ligne + 500 serveur client arrêté) → à jour dans les deux sens | **21,3 s** (989 changements ingérés, 489 opérations envoyées, 4 en parallèle) ; arbres identiques (5 211 dossiers, 95 072 fichiers), aucune opération mise de côté | 30 s | ✅ |
| (d) changement serveur → visible dans la base / le montage, en ligne | **0,31 s / 0,28 s** (médianes sur 20 créations et 20 renommages, maximum 0,33 s) ; scrutation seule (5 s) : 4,5 à 5,1 s | 2 s | ✅ |

Ce qui a compté :
- **Pages plus grosses et plus légères** : `fields` (seulement les champs utilisés : pages 40 % plus petites),
  pages de 5 000 changements (une page de 2 000 coûte 0,53 s avec 50 ms de RTT, une de 10 000, 1,09 s). Le client
  accepte gzip, mais les mandataires de la stack de test ne compressent pas.
- **Envois parallèles** (4) pour (c) : 489 opérations, dont 95 sur des dossiers (barrières, une à une).
- **Colonnes générées indexées** pour l'état visible : SQLite n'utilise pas un index d'expression dans une
  jointure ; sans elles, les CTE récursives (statistiques, épinglage, `rm -r`) parcouraient toute la table à chaque
  niveau (36 s pour 100 000 éléments, 0,11 s avec).

**Par l'adresse publique** (comme au lot 2 : conteneur → relais réseau de Docker rootless → nginx et TLS de
l'hôte → Caddy → cozy-stack), la même latence de 50 ms plafonne le débit vers 1,2 Mo/s : Docker rootless relaie le
TCP du conteneur en espace utilisateur (slirp4netns/RootlessKit) avec une petite fenêtre (une page de 2 000
changements : 1,9 s par ce chemin, 0,56 s par le réseau interne). C'est un artefact de la machine de test : un vrai
client à 50 ms profite de l'ajustement automatique des fenêtres TCP du noyau. Mesuré quand même : (a) **58,5 s**
(21 pages ; avant `fields` et les pages de 5 000 : 85,6 s), donc sous le seuil même par ce chemin.

## Comblement des manques (2026-12-15)

### Déplacements entre drives (ADR 019)
`rename(2)` à travers une frontière de drive (Drive personnel ↔ drive partagé, drive ↔ drive) est un déplacement
local ordinaire (même inode, hors ligne compris) ; à l'envoi, l'exécuteur compare la zone du parent distant et du
parent visible et passe par `POST /sharings/drives/move` (`drives.rs`). Même instance (propriétaire, ou deux drives
du même propriétaire) : même identifiant. Entre instances : le serveur copie puis détruit la source, la ligne prend
le **nouvel identifiant** (cache conservé) ; un dossier attend que ses descendants n'aient plus d'opération, puis
leurs lignes reviennent par le flux du drive de destination. Remplacement par-dessus un élément d'un autre drive :
`EXDEV`. Une suppression retenue (`rm -r`) est libérée dès qu'un nouvel élément prend son nom (plus de 409 ni de
suffixe pour `rm a; echo > a` ou `mv -f`).

### Cache du noyau (ADR 022)
Après chaque cycle, `inval_entry` / `inval_inode` pour ce qui a changé hors du noyau (lignes dont `local_seq` a avancé,
lignes supprimées par le flux), limité aux inodes que le noyau connaît (`lookup`/`forget` suivis). Durée de validité
5 s (`--ttl`), `--no-kernel-inval` pour comparer. Mesuré (`ONLY=inval`, 20 essais, temps réel, claire) :

| Changement serveur (fichier déjà regardé) | Notifications, TTL 5 s | Sans, TTL 5 s | Avant (sans, TTL 1 s) | Base locale |
|---|---|---|---|---|
| nouvelle taille (`stat`) | **0,14 s** (max 0,15) | 5,0 s | 1,0 s | 0,13 s |
| renommage (ancien nom disparu) | **0,14 s** (max 0,17) | 5,0 s | 1,0 s | 0,13 s |
| mise à la corbeille | **0,14 s** (max 0,18) | 5,0 s | 1,0 s | 0,13 s |

### Noms (ADR 020, `names.rs`)
Noms envoyés en NFC ; noms du serveur montrés tels quels, recherche de repli par équivalence canonique ; casse
respectée (deux fichiers), avertissement `name_warning` pour les paires de casse et les noms invalides sous Windows ;
noms impossibles sous Linux (`/`, NUL, `.`, `..`, plus de 255 octets) montrés sous un nom de substitution, nom du
serveur conservé.

### Recherche par nom (`search.rs`, 2026-12-22, lanceur)

`search.names` sert le lanceur de l'interface (une requête par frappe). SQLite ne sait pas comparer sans les accents
et un `LIKE '%x%'` relit toute la table à chaque frappe : les noms sont gardés **en mémoire**, repliés une fois (NFD,
marques combinantes retirées, minuscules, `œ æ ß ø ł đ` développés, apostrophes typographiques), avec le parent de
chaque ligne. Une requête = un parcours des noms repliés (`memchr::memmem`, chercheurs construits une fois par
requête), puis un contrôle de visibilité des seuls résultats (ancêtres parcourus en mémoire : rien dans la corbeille,
rien de caché par le montage). Les mots absents du nom peuvent être dans le nom d'un dossier parent (« lancement
budget »), avec un mémo par dossier.

- **Index partagé** par toutes les connexions du processus, **rafraîchi incrémentalement** avant chaque requête : les
  lignes écrites depuis le dernier rafraîchissement (`local_seq`, augmenté par toute écriture d'un élément) sont
  repliées de nouveau ; une suppression (moins de lignes qu'indexées) le reconstruit. Pas de changement de schéma :
  la base reste lisible par les versions précédentes.
- **Mesures** (`cargo test --release -p twake-core search::tests::bench_100k -- --ignored --nocapture`, 100 000
  éléments synthétiques, conteneur `tdesk-rust:22.04`, serveur partagé de 16 cœurs) : construction 0,25 s (première
  requête, ou préchauffage par le lanceur à son démarrage) ; puis 2,8 à 3,6 ms par requête d'un mot (« b », « bud »,
  « budget », « zzz »), 9 à 12 ms à deux mots ; renommage pris en compte en 5 ms (incrémental). **Base réelle du jeu
  `large`** (copie de la base synchronisée par `tests/core/bench_large.py`, 115 532 lignes, `bench_db` avec
  `TWAKE_SEARCH_DB=`) : construction 0,29 s ; 2,3 à 2,9 ms par requête d'un mot (« fac », « facture », « ete »,
  « 日本 »), 7,3 ms pour « rapport 2024 », 7,3 ms pour « a » (68 316 résultats). Mémoire estimée (non mesurée) : environ 80 octets par élément
  (8 à 10 Mo pour 100 000).
- **Windows** (`twake-vfs`) : même méthode, même index (`twake_core::search` lit la même base) ; `state`, `pinned`,
  `available` viennent des attributs des fichiers fantômes comme pour `item.info`. Compilé
  (`cargo check --target x86_64-pc-windows-gnu`), **pas encore essayé dans la VM Windows**.

### Index plein texte (`twake-index`, ADR 028, 2026-12-23)

Spécification : `docs/specs/index-plein-texte.md`. Retrouver un fichier par son **contenu**, hors ligne, parmi tous ceux dont le contenu est sur le poste.

- **Index** : `<data-dir>/index/` (mode 700) ; `tantivy/` (un document par fichier, clé = identifiant serveur, texte dans le champ de sa langue détectée, `fr` ou `en` ; accents pliés **avant** la racinisation ; texte stocké compressé zstd pour les extraits, aussi après la sortie du cache, P14) et `state.db` (SQLite : md5 indexé, résultat, essais, taille du texte). Le fichier `FORMAT` change avec le schéma ou l'analyse : l'index est alors effacé et reconstruit. Effacer `index/` remet tout à zéro.
- **Pas de crochet dans le moteur** : à chaque passage (15 s, ou réveil par `settings.set` / `search.reindex`), l'indexeur compare les contenus présents (`Store::local_contents` : envoi en attente de la version visible, sinon cache de la version distante quand il n'y a pas de modification locale) à son état, clé = md5. Nouveau ou modifié : extrait et indexé (une modification moins d'une minute après la précédente indexation attend, F3) ; fichier disparu de la base : retiré ; renommage, déplacement : rien à faire (noms et chemins lus dans la base à la requête) ; corbeille et éléments cachés : filtrés à la requête (index des noms en mémoire) ; sorti du cache : gardé. Au-delà du plafond (`index_limit_bytes`, 2 Gio), les plus anciens des fichiers sortis du cache sont retirés.
- **Extraction** (`extract/`) : texte brut et code (BOM, UTF-8, sinon Windows-1252 ; binaire ignoré), HTML et XML (sans `script`/`style`, entités), PDF (couche texte, MuPDF dans le processus isolé, page par page, ADR 036), docx (avec en-têtes, pieds de page, notes, commentaires ; une zone de texte une seule fois), xlsx (feuilles ligne par ligne, valeur de chaque cellule : textes partagés, nombres, textes en ligne, résultats de formule), pptx (avec SmartArt et notes) et odt/ods/odp (sans les modifications suivies ni le numéro des notes ; en-têtes et pieds de page de `styles.xml`) ; XML du zip : au plus 20 000 entrées et 200 Mo décompressés ; document Office protégé par mot de passe (conteneur OLE) : échec nommé. PDF : mots coupés en fin de ligne recollés (par MuPDF) ; PDF protégé par un mot de passe : échec nommé. HTML : un `>` dans un attribut entre guillemets ne ferme pas la balise. Fichier vide : « vide » sans extraction. RTF, courriel (en-têtes et parties texte, sans les pièces jointes). Plafonds : 100 Mo de fichier (un PDF de 99 Mo : 0,6 s et 318 Mo de mémoire dans le processus isolé), 2 Mo de texte (tronqué au-delà). Autres formats (images…) : non lus.
- **Isolement** (S2, ADR 032) : sauf le texte brut (simple décodage, lu dans l'indexeur pour ne pas payer un processus par petit fichier), l'extraction tourne dans un **processus fils** (`twake-sync extract <format> <limites>`, sous-commande cachée) qui **n'ouvre aucun fichier** : le service ouvre le fichier (ordinaire seulement, taille vérifiée) et le lui passe en entrée standard. Linux : limites (mémoire 1 Gio, temps processeur, aucune écriture `RLIMIT_FSIZE` 0, 32 descripteurs, pas de core, priorité minimale, tué avec le service, délai de 10 s), puis filtre **seccomp** posé avant l'`exec` (aucune socket, pas d'`io_uring`, pas de `ptrace` / `process_vm_*` / `pidfd_getfd`, aucun nouveau processus ; s'il ne peut être posé, pas d'extraction), puis **Landlock** sans règle appliqué par le fils (aucun fichier, TCP refusé ; pris s'il existe). Windows (`sandbox/windows.rs`) : **AppContainer** sans capacité (ni réseau ni fichiers de l'utilisateur) dans un **objet job** (mémoire, temps, un seul processus, tué avec le service). macOS (`sandbox/macos.rs`) : le fils se limite puis s'applique le **bac à sable du système** (`sandbox_init`, tout refusé) avant de lire ; sa mémoire est surveillée par le service, macOS n'ayant pas de limite pour elle. Autres systèmes : pas d'extraction des formats compliqués. `search.status` → `sandbox` dit ce qui confine le fils. Un fichier qui échoue est mis de côté jusqu'à ce que son contenu change (`search.status` → `failures`) ; un bac à sable qui ne démarre pas arrête le passage sans rien marquer (réessayé au suivant). Vérifié par une sonde (`twake-index/tests/sandbox.rs`) sur Linux, dans la VM Windows et sur un Mac.
- **Basse priorité** (P2) : un seul fil d'indexation, classe d'E/S « idle », pause sous 20 % de batterie en décharge, ou si `index_enabled` est faux ; reprise après redémarrage (état persistant, rien n'est réextrait).
- **Dossiers exclus** (`index_exclude`, Préférences › Recherche, 2026-12-24) : les fichiers sous ces dossiers (à toute profondeur, déplacements locaux compris : `Store::file_ids_under`) ne sont pas indexés, et ceux qui l'étaient sont retirés de l'index au passage suivant ; réinclure un dossier les indexe de nouveau. Les dossiers sont désignés par leur identifiant (un renommage ne change rien).
- **Requêtes** (`search.query`) : 200 meilleurs candidats du contenu (identifiants lus dans une colonne rapide, sans décompresser le texte) fusionnés avec les noms, filtrés (visibilité, dossier, type, date, drive), classés ; extraits fabriqués pour les seuls résultats renvoyés, en cherchant le premier mot trouvé par fenêtres de 64 Ko (au lieu d'analyser tout le texte, jusqu'à 2 Mo, de chaque résultat).
- **Mesures** (`cargo test --release -p twake-sync --test fulltext bench_large -- --ignored --nocapture` avec `TDESK_LARGE_TREE=` l'arborescence du jeu `large` ; 95 000 fichiers, 440 Mo de texte ; serveur partagé de 16 cœurs, conteneur `tdesk-rust:22.04`) : indexation complète en 162 s (556 fichiers/s, dont 13 400 HTML/XML/SVG passés par le processus fils, environ 2 ms chacun) ; index 68,6 Mo = 16 % du texte (texte généré, répétitif : à remesurer sur de vrais documents) ; recherche fusionnée noms + contenu, 50 résultats avec extraits : p50 11 ms, p95 81 ms (exigence P1 : 150 ms) ; contenu seul p50 29 ms, p95 58 ms. Binaire `twake-sync` en mode release : 17,7 → 29,5 Mo. **Vrais documents** (2026-12-24, corpus de 4 170 fichiers et 2,4 Go hors du dépôt, `docs/points/index-plein-texte.md` § 6) : 12 fichiers/s (les PDF prennent 90 % du temps d'extraction ; environ 5 ms de lancement du processus fils par fichier), index = 64 % du texte extrait, 60 % avec zstd 9 pour le texte gardé (Q11 ; zstd 19 : 56 % mais indexation 5 fois plus lente), 10 extraits en 26 ms (p50) et 42 ms (p95) après la recherche par fenêtres (avant : 64 et 344 ms), mémoire de l'indexeur 90 à 130 Mo (pic 324 Mo), processus fils 38 Mo en médiane.
- **Windows** (`twake-vfs`, `win/index.rs`) : la source des contenus est enfichable (`indexer::Contents` ; Linux : `CacheContents`). Sous Windows : fichiers de `vfs.db` en synchro (ni modifiés ni absents) dont le md5 est celui de la base (`twake.db` attachée en lecture seule, une requête) ; avant l'extraction, le fantôme doit être hydraté (attributs seulement) ; sinon il est sauté, rien n'est noté, et il est regardé de nouveau après une hydratation (`provider::on_hydrated` → `Handle::recheck_absent`) ou au bout de 10 min. Fichiers ouverts avec `FILE_FLAG_OPEN_NO_RECALL` (aussi pour le texte brut) : l'indexeur ne télécharge jamais rien. Le fils d'extraction est `twake-vfs extract` (AppContainer + job). `search.query` / `search.status` / `search.reindex` : code commun `twake_index::rpc`, chaque service formate ses éléments. Vérifié dans la VM : 200 fichiers hydratés sur 269 → 198 indexés + 2 vides, les 69 fantômes restés fantômes ; un fantôme ouvert est indexé 1 s après.
- **macOS** (`twake-vfs-macos`, `src/contents.rs`) : les contenus sont lus là où macOS les garde, dans le dossier Twake Drive, et les envois en attente là où le service les garde. Un fichier libéré par macOS (`SF_DATALESS`) est sauté sans rien noter ; le fil d'indexation refuse d'avance tout téléchargement (`setiopolicy_np`), la fiche du superviseur l'autorisant pour le reste du service. Comme une application peut enregistrer pendant ce temps, le contenu est comparé à la version connue juste avant l'extraction (`Contents::locate`), sinon il attend le passage suivant. L'indexeur est prévenu quand le superviseur apporte la liste des fichiers gardés (`fp.evictable`), une dizaine de secondes après un téléchargement. Batterie faible : l'avertissement de macOS. Le fils d'extraction est `twake-vfs-macos extract`.

### Rien n'est perdu (ADR 021, `recovery.rs`)
Au démarrage du montage, le dossier « en attente d'envoi » est rapproché de la file (nouveau fichier jamais fermé :
gardé en place ; fichier existant modifié jamais fermé : « Récupérés » ; inchangé : supprimé ; envoi sans contenu :
retiré, `upload_lost`). Drive partagé retiré (absent de la liste **et** refusé par son flux en 403/404 : les deux signaux sont exigés) : envois
non faits dans « Récupérés/<drive> », puis lignes, flux et cache supprimés, `share_removed`. La découverte des
partages a lieu aussi au retour du réseau. Modification refusée pour de bon puis annulée par l'utilisateur
(`ops.revert`, `revert.rs`, 2026-12-22) : le contenu local qui serait perdu part dans « Récupérés » (voir l'API).

### Connexion limitée, envois en flux, réglages
- NetworkManager `Metered` (lu au départ, suivi par `PropertiesChanged`) : oui/probablement oui ⇒ plus de
  préchargement des éléments épinglés (`prefetch_suspended`, activité), les envois et les ouvertures continuent ;
  réglage `prefetch_on_metered`.
- Envois **en flux** depuis le dossier « en attente d'envoi » (md5 vérifié en flux, corps `Body::sized`, rejoué
  avec un corps rouvert après un rafraîchissement du jeton, délai de requête de 24 h pour les transferts) ;
  progression en octets (`ops.list.progress_bytes`, `status.transfer`) ; limites de débit globales par sens (seau à
  jetons). Mesuré (`ONLY=bigfile`, claire, adresse publique) : **2 Gio envoyés en 44 s (46 Mio/s), RSS maximal du
  service 18,6 Mo** (avant : le fichier entier en mémoire, deux fois), md5 identique, contenu promu dans le cache
  sans copie.
- Réglages du service (`settings.rs`) : `min_free_bytes` (éviction sous le seuil d'espace libre du système de
  fichiers du cache), `evict_after_days`, `upload_limit_bps`, `download_limit_bps`, `prefetch_on_metered`.
- Conflits : `modified_by` (d'après `cozyMetadata.uploadedBy` : nom du client OAuth, ou application, sinon instance
  d'envoi rapportée au membre du partage ; souvent inconnu, le serveur ne note pas la personne), `deleted_remote`
  (modifié ici, supprimé sur le serveur : restauré, et proposé à l'utilisateur), événement `conflicts`.

## Limites connues (prochaines étapes)

- Déplacement entre instances : nouvel identifiant, historique perdu (limite de cozy-stack) ; contenus en cache
  d'un dossier déplacé vers une autre instance retéléchargés à la demande.
- Noms : suffixe local pour les paires de casse et les noms invalides à faire dans le VFS Windows (il laisse
  aujourd'hui ces éléments en ligne seulement) ; fait sous macOS (`replicated_fs.rs`, « rapport (2).txt ») ; noms de plus de 255 octets et `/` non testés de
  bout en bout (la stack de test, en stockage disque, les refuse).
- `modified_by` : le serveur ne garde pas l'auteur d'un envoi dans un drive partagé ; reste souvent `null`.
- Pas de reprise d'un envoi interrompu (l'API n'en propose pas) : un envoi coupé repart de zéro.
- Une source d'enregistrement « atomique » déjà envoyée au serveur laisse un fichier temporaire dans la corbeille
  Twake (en pratique, les éditeurs renomment en quelques millisecondes).
- Partages : la racine locale d'un partage synchronisé est retrouvée par ses références (une requête par partage
  toutes les 60 s). La liste des documents partagés (`shared_docs=true`) n'est pas gardée.
- Conflits : la date du nom de la copie est en UTC ; « garder ma version » d'une copie déjà évincée du cache
  demande le réseau (téléchargement).
- Règles réservées aux clients `desktop` (antivirus) : le client n'est pas encore enregistré comme tel.
- Compte dans le coffre du système et rafraîchissement : faits (voir « Compte et jetons ») ; Windows non essayé dans
  la VM ; un seul compte par session.

