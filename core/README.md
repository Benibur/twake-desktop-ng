# Cœur Rust de Twake Desktop NG (`core/`) — prototype du lot 2

Première tranche du lot 2 (« Prototype VFS Linux + synchronisation minimale ») : client de l'API
Twake, base SQLite, ingestion du flux `/files/_changes`, montage FUSE 3 en lecture (téléchargement à la
demande, cache, attribut étendu d'état) et un chemin d'écriture simple avec file d'attente hors ligne.
État au 2026-12-14 : prototype, non relu par Ben.

## Organisation

| Crate | Rôle |
|---|---|
| `crates/twake-core` (bibliothèque) | `api` (client HTTP bloquant, reqwest + rustls), `store` (SQLite WAL), `sync` (ingestion du flux de changements), `cache` (cache de contenu), `ops` (exécuteur de la file d'opérations), `model`, `util` |
| `crates/twake-sync` (binaire) | CLI (`sync`, `ls`, `stats`, `changed-since`, `ops`, `push`, `mount`) et système de fichiers FUSE (`fs.rs`, crate `fuser` 0.20 en Rust pur, sans libfuse : il faut seulement `fusermount3`) |

## Construire et tester

Tout se construit dans un conteneur Ubuntu 22.04 (glibc 2.35, ADR 006) ; rien n'est installé sur l'hôte.
Cache cargo dans le volume Docker `tdesk-cargo` (environ 0,5 Go), sorties dans `core/target/` (environ 2 Go, ignoré par git).

```
docker build -t tdesk-rust:22.04 infra/rust                       # une fois
docker run --rm -v "$PWD:/repo" -v tdesk-cargo:/usr/local/cargo/registry -w /repo/core \
  tdesk-rust:22.04 cargo test                                      # tests unitaires (15)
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
  rejeu, dans un dossier temporaire `/tdesk-core-test-<horodatage>` détruit à la fin.

Variables : `TOKEN_FILE` / `TOKEN_FILE_CLAIRE` (réutiliser un jeton au lieu d'en créer un), `READ_ONLY=1`, `SKIP_READ=1`.
Journaux dans `/tmp/tdesk-core-test/` (contient le jeton : répertoire en 700).

## Utilisation de la CLI

```
twake-sync --token-file tok.json --data-dir D --cache-dir C sync     # synchro (initiale puis incrémentale), JSON
twake-sync --data-dir D ls -R /                                      # arborescence locale (hors ligne)
twake-sync --token-file tok.json --data-dir D --cache-dir C mount /mnt/twake [--poll 30] [--read-only]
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
une à deux minutes, sous le seuil de 5 minutes, **à confirmer avec le jeu `large`**.

## Limites connues (prochaines étapes)

- Seul le jeu de colonnes **distant** du modèle à trois états existe ; l'état local est écrit en place. Une
  modification distante ingérée pendant qu'un envoi est en attente remplace la taille et le md5 affichés (le
  contenu local reste dans le fichier de l'opération, rien n'est perdu, mais il n'est plus visible). Il faut les
  colonnes *base* et *local* et la copie de conflit « (conflit … ) ».
- Pas encore de `mkdir`, `unlink`, `rmdir`, `rename` (ENOTSUP), donc pas d'enregistrement « atomique » des
  éditeurs (fichier temporaire puis renommage).
- Pas d'invalidation du cache du noyau sur changement distant (notifications FUSE), pas de WebSocket temps réel, pas
  d'éviction du cache, pas d'épinglage.
- Envois entièrement lus en mémoire (petits fichiers seulement).
- Un seul flux (Drive personnel) ; les drives partagés (`/sharings/drives/:id/_changes`) restent à faire.
- Jeton fourni par fichier (pas encore d'OAuth `desktop` ni de rafraîchissement).
