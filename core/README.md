# Cœur Rust de Twake Desktop NG (`core/`) — prototype du lot 2

Première tranche du lot 2 (« Prototype VFS Linux + synchronisation minimale ») : client de l'API
Twake, base SQLite, ingestion du flux `/files/_changes`, montage FUSE 3 en lecture (téléchargement à la
demande, cache, attribut étendu d'état) et un chemin d'écriture simple avec file d'attente hors ligne.
État au 2026-12-14 : prototype, non relu par Ben. Deuxième tranche (2026-12-14) : opérations sur
l'arborescence dans FUSE (`mkdir`, renommage/déplacement, enregistrement « atomique », suppression vers la
corbeille), moteur de synchro unique (pull + file d'opérations), signal temps réel par WebSocket, jeu `large`
(100 000 éléments) et mesures du scénario validé par Ben (voir « Mesures sur le jeu `large` »).

## Organisation

| Crate | Rôle |
|---|---|
| `crates/twake-core` (bibliothèque) | `api` (client HTTP bloquant, reqwest + rustls), `store` (SQLite WAL), `sync` (ingestion du flux de changements), `cache` (cache de contenu), `ops` (exécuteur de la file d'opérations : envoi, création de dossier, renommage/déplacement, corbeille), `realtime` (WebSocket `/realtime/`, tungstenite + rustls), `model`, `util` |
| `crates/twake-sync` (binaire) | CLI (`sync`, `ls`, `stats`, `changed-since`, `ops`, `push`, `dump`, `mount`), moteur de synchro du montage (`main.rs`, `Engine`) et système de fichiers FUSE (`fs.rs`, crate `fuser` 0.20 en Rust pur, sans libfuse : il faut seulement `fusermount3`) |

## Construire et tester

Tout se construit dans un conteneur Ubuntu 22.04 (glibc 2.35, ADR 006) ; rien n'est installé sur l'hôte.
Cache cargo dans le volume Docker `tdesk-cargo` (environ 0,5 Go), sorties dans `core/target/` (environ 2 Go, ignoré par git).

```
docker build -t tdesk-rust:22.04 infra/rust                       # une fois
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo test                                      # tests unitaires (18)
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo build --release                           # binaire core/target/release/twake-sync
tests/core/run.sh                                                  # tests d'intégration (stack de test)
```

`tests/core/run.sh` construit le binaire, crée des jetons (`bin/stack token alice|claire`), puis lance dans
l'image `tdesk-e2e:22.04` (`/dev/fuse`, `SYS_ADMIN`, `NET_ADMIN`) :
- `in-container.sh` contre **alice, en lecture seule** : synchro initiale comparée à un parcours indépendant
  du serveur (`walk_server.py`, API `GET /files/:id`), `ls -R`, lecture à la demande avec contrôle md5,
  attributs étendus, coupure réseau (`ip link set eth0 down`, puis route par défaut restaurée) ;
- `write-in-container.sh` contre **claire** : création, modification, conflit (412), création hors ligne puis
  rejeu, dans un dossier temporaire `/tdesk-core-test-<horodatage>` détruit à la fin ;
- `tree-in-container.sh` contre **claire** : `mkdir` imbriqués, renommage, déplacement de dossier,
  enregistrement « atomique » (fichier temporaire + `os.replace` sur l'original ⇒ nouvelle version du même
  fichier serveur), renommage par-dessus avec une source déjà envoyée (source mise à la corbeille), `rmdir`
  d'un dossier non vide refusé, `rm` + `rmdir` vers la corbeille Twake, puis les mêmes opérations **hors ligne**
  (`eth0` coupée) et rejeu ; enfin arbre local == parcours indépendant du serveur. Dossier
  `/tdesk-tree-test-<horodatage>` détruit, éléments mis à la corbeille purgés.

Variables : `TOKEN_FILE` / `TOKEN_FILE_CLAIRE` (réutiliser un jeton au lieu d'en créer un), `READ_ONLY=1`, `SKIP_READ=1`,
`SKIP_WRITE=1` (ne lance que les tests d'arborescence côté écriture).

Mesures sur le jeu `large` (voir plus bas) : `bin/stack reset large` (une fois, environ 25 minutes), puis
`python3 -I tests/core/bench_large.py` (environ 10 minutes ; résultats dans `tests/core/results-large.json`).
Journaux dans `/tmp/tdesk-core-test/` (contient le jeton : répertoire en 700).

## Utilisation de la CLI

```
twake-sync --token-file tok.json --data-dir D --cache-dir C sync     # synchro (initiale puis incrémentale), JSON
twake-sync --data-dir D ls -R /                                      # arborescence locale (hors ligne)
twake-sync --token-file tok.json --data-dir D --cache-dir C mount /mnt/twake [--poll 30] [--read-only] [--no-realtime]
twake-sync --data-dir D dump                                         # arbre visible en JSON (comparaison avec le serveur)
twake-sync --data-dir D ops [--all]                                  # file d'attente hors ligne
getfattr -n user.twake.state /mnt/twake/Documents/x.docx             # online | cached
```
`tok.json` est la sortie de `bin/stack token <instance>` (`instance`, `access_token`). Par défaut, la base est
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
  schéma v2 migré automatiquement). Dossier par-dessus un dossier vide : la cible va à la corbeille. `RENAME_NOREPLACE`
  respecté ; `RENAME_EXCHANGE` refusé (`EINVAL`).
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

## Limites connues (prochaines étapes)

- Seul le jeu de colonnes **distant** du modèle à trois états existe ; l'état local est écrit en place. Une
  modification distante ingérée pendant qu'un envoi est en attente remplace la taille et le md5 affichés (le
  contenu local reste dans le fichier de l'opération, rien n'est perdu, mais il n'est plus visible). Il faut les
  colonnes *base* et *local* et la copie de conflit « (conflit … ) ».
- Toujours sans colonnes *base*/*local* : un `pull` qui ingère une modification serveur d'un élément ayant une
  opération locale en attente (renommage, suppression) remplace l'état local affiché ; l'opération part ensuite avec
  l'ancienne révision et finit en 412 (`conflict`, ou suppression annulée) : **le serveur gagne, rien n'est perdu**,
  mais l'intention locale n'est pas rejouée. Les scénarios mesurés touchent des éléments disjoints.
- Une source d'enregistrement « atomique » déjà envoyée au serveur (envoi déclenché 500 ms après la fermeture) laisse
  un fichier temporaire dans la corbeille Twake. Les éditeurs font écriture + renommage en quelques millisecondes,
  donc en pratique la source est encore locale.
- `rm -r` d'un gros dossier envoie une opération `trash` par fichier puis par dossier (pas de regroupement en une
  seule mise à la corbeille du dossier).
- Pas d'invalidation du cache du noyau sur changement distant (notifications FUSE ; durée de validité 1 s), pas
  d'éviction du cache, pas d'épinglage.
- Envois entièrement lus en mémoire (petits fichiers seulement).
- Un seul flux (Drive personnel) ; les drives partagés (`/sharings/drives/:id/_changes`) restent à faire.
- Jeton fourni par fichier (pas encore d'OAuth `desktop` ni de rafraîchissement).
