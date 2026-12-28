# Mesures de charge et de performances (instance `large`)

_2026-12-16, agent Claude Code ; Windows (c) et (d) le 2026-12-22 (P28), moteur Windows revu le 2026-12-22 (P52).
Non relu par Ben. Client Linux
(`twake-sync` + FUSE) ; Windows (`twake-vfs`, Cloud Files) : § « Windows » ; macOS (`twake-vfs-macos`, File Provider) :
§ « macOS », le 2026-12-26._

## En bref

Tous les seuils de Ben sont tenus avec le moteur actuel (lot 5 et suivants), 50 ms de latence ajoutée :

| Seuil (plan de réalisation, lot 2, resserré le 2026-12-14) | Mesure du 2026-12-16 | Seuil | |
|---|---|---|---|
| (a) synchro initiale de l'arborescence complète | **11,0 s** (commande `sync`, 115 346 changements) ; **11,4 s** par le service lui-même (`mount` sur une base vide, ce que fait l'application après l'assistant) | 60 s (5 min au départ) | ✅ |
| (b) redémarrage sans changement → « à jour » | **0,70 s** (3 autres redémarrages : 0,65 à 0,70 s) | 5 s | ✅ |
| (c) 1 000 changements (500 sur le poste hors ligne, 500 sur le serveur) → à jour des deux côtés | **22,4 s** (986 changements reçus, 486 opérations envoyées), arbre local identique au serveur, aucune opération mise de côté | 30 s | ✅ |
| (d) en ligne : changement du serveur visible sur le poste | **0,37 s** (médiane, max 0,42 s) ; renommage 0,44 s | 2 s | ✅ |

Windows (`twake-vfs`, VM, sans latence ajoutée, § « Windows ») après la refonte du moteur (P52, 2026-12-22) :
**tous les seuils tenus** — (a) **39,6 s** (52 s avant), (b) **4,0 s** (mesuré de l'extérieur de la VM, dont ≈ 1 s de
lancement et de relève ; parcours complet du démarrage 1,8 s dans le service), (c) **22,9 s** (69,9 s avant ; arbre
local identique au serveur), (d) **0,34 s** (19,6 s avant). Le moteur ne regarde plus que les chemins signalés par le
système, et reconnaît un élément inchangé à son identifiant NTFS et ses dates sans l'ouvrir (§ « Windows : moteur revu »).

macOS (File Provider, 2026-12-26 et 28, sans latence ajoutée, § « macOS ») : (a) **20,7 s**, (b) **0,45 s** au plus, (c) **13,8 s**, (d) **0,32 s** au plus.

Trois **points chauds** trouvés et corrigés côté Linux et fenêtre Drive (détail plus bas) :

| Point chaud | Avant | Après |
|---|---|---|
| FUSE : lecture d'un dossier de 10 000 éléments quadratique (`readdir` relisait tous les enfants à chaque tranche d'environ 100 entrées) | `ls -R` du montage (114 572 entrées) 9,0 à 12,3 s, `find` 9,3 à 10,7 s, 125 Mo de mémoire | **1,6 à 1,7 s**, **1,8 à 1,9 s**, 62 Mo |
| Fenêtre Drive hors ligne : chaque requête de Drive sur un même dossier redemandait toute la liste au service | dossier de 10 000 fichiers : ouverture ≈ 0,8 s, défilement jusqu'au bout **28 s** (280 ms par page de 100) | ouverture **0,30 s**, défilement **2,7 s** (27 ms par page) |
| `tree.list` de la racine : tailles et états hors ligne de chaque dossier de premier niveau recalculés à chaque appel (parcours des 110 000 éléments) | 360 ms à **chaque** appel (p95 610 ms) ; la fenêtre Drive en fait trois pour ouvrir la racine | 240 ms au premier appel, puis **0,3 ms** tant que rien ne change |

## Jeu de données et conditions

- Instance dédiée `large.cozy.tdesk.dev.sonadresse.com` (jeu généré, voir `core/README.md` § « Mesures sur le jeu
  `large` ») : environ 100 000 éléments (5 000 dossiers de profondeur 1 à 4, 95 000 petits fichiers). Le jeu généré a
  **au plus une cinquantaine d'éléments par dossier** : pour mesurer de gros dossiers, `tests/perf/big_folders.py`
  ajoute une fois pour toutes `/Perf gros dossiers/10000 fichiers` (10 000 petits fichiers) et
  `/Perf gros dossiers/1000 dossiers` (1 000 sous-dossiers de 3 fichiers) : 3 min 30 la première fois. Avec les
  changements laissés par les passages successifs du scénario (c), l'instance compte maintenant **114 571 éléments**
  (6 424 dossiers, 108 147 fichiers avant le (c) du 2026-12-16).
- Client dans le conteneur `tdesk-e2e:22.04` (FUSE, `NET_ADMIN`), binaire `twake-sync` en mode release compilé
  depuis `core/` ; serveur atteint par le réseau Docker interne (Caddy de dev-hub en HTTP, puis cozy-stack), **50 ms
  ajoutées à chaque aller-retour** (`tc qdisc netem delay 50ms` sur `eth0` du conteneur, ping 50 à 100 ms).
- Machine : serveur partagé, AMD Ryzen 7 3800X (16 fils), client, stack et CouchDB sur le même hôte, avec d'autres
  agents au travail (charge moyenne 6 à 8 pendant les mesures : les écarts de 10 à 20 % d'un passage à l'autre en
  viennent). Le cache de pages du noyau de l'hôte n'est pas vidé (pas de droits root) : « à froid » veut dire
  « montage neuf » (caches FUSE du noyau vides, base SQLite probablement en mémoire de l'hôte).

## Méthode (rejouable)

```
tests/perf/run.sh [dossier]          # ≈ 8 min ; défaut /tmp/tdesk-perf
```

Le script vérifie que l'instance `large` existe (sinon `bin/stack reset large`, 22 min, seulement si elle manque),
ajoute les gros dossiers s'ils manquent, puis lance `tests/core/bench_large.py <dossier> --rtt-ms 50 --internal` sous
`flock /tmp/tdesk-e2e.lock` (les gros passages e2e du serveur sont sérialisés) et écrit `results.json` et
`report.md` (tableau en français, `tests/perf/report.py`) ; `results.json` est aussi copié dans
`tests/core/results-large.json`. Le scénario (c) fait 500 changements sur l'instance à chaque passage (elle reste
utilisable). Étapes :

| Étape | Ce qui est mesuré |
|---|---|
| (a) | `twake-sync sync` sur une base vide : durée, pages, temps HTTP / SQLite, mémoire maximale ; arbre local comparé élément par élément à un parcours indépendant du serveur |
| (a2) | le **service** (`twake-sync mount`) sur une base vide jusqu'à l'état « à jour » (`status.json`) : durée, mémoire à « à jour » et 5 s après |
| (b) | service arrêté puis relancé sans changement → « à jour » ; `find` du montage juste après |
| (e) | API locale (`tests/perf/rpc_bench.py`, dans le conteneur, une connexion JSON-RPC persistante comme l'application) : `tree.list {id, files: true}` (fenêtre Drive) et `tree.list {id}` (arbre de l'application) sur la racine, les 3 dossiers qui ont le plus d'enfants et celui qui a le plus de sous-dossiers : premier appel puis 20 appels (p50, p95, max) ; `item.info {id}` sur 200 fichiers au hasard ; fenêtre Drive hors ligne (ci-dessous) ; parcours FUSE : `ls -R`, `ls -lR`, `find`, `find -size +1k` du montage entier, à froid (montage neuf) et à chaud ; trois redémarrages ; mémoire du service |
| (c) | réseau coupé, 500 changements dans le montage ; service arrêté, 500 changements sur le serveur par l'API ; réseau rétabli, redémarrage → « à jour » des deux côtés ; comparaison complète avec le serveur |
| (d) | en ligne, délai entre un changement fait sur le serveur et son apparition dans la base et le montage (20 créations, 20 renommages), avec le WebSocket puis en scrutation seule |

**Fenêtre Drive hors ligne : ce qui est mesuré exactement.** Pas la vraie fenêtre Electron avec la page Drive (trop
lourd à piloter contre `large` dans le conteneur) : `tests/perf/drive-listing.ts` appelle **le vrai code de
l'interception** (`app/src/apps/drive-offline.ts`, `mango.ts`, `cache.ts`, empaqueté par l'esbuild de l'application
et lancé par node sur l'hôte) branché sur **le vrai service** (son socket JSON-RPC), avec les requêtes que Drive
envoie pour une vue de dossier : `GET /files/:id` (document du dossier, 100 premiers enfants inclus), puis les deux
requêtes Mango (dossiers, puis fichiers, `limit: 100`), puis une requête par page de 100 fichiers en faisant défiler
jusqu'au bout. L'ouverture est mesurée avec une interception neuve à chaque essai (5 essais, médiane). Ne sont donc
pas comptés : le rendu de la page Drive, le passage par `protocol.handle` d'Electron, la sérialisation vers le
moteur de rendu.

## Résultats détaillés (2026-12-16, après corrections)

| Mesure | Résultat |
|---|---|
| (a) `sync` | 11,0 s ; 115 346 changements en 24 pages, HTTP 10,0 s, SQLite 0,8 s ; 26 Mo de mémoire maximale ; arbre identique au serveur |
| (a2) service, base vide → « à jour » | 11,4 s ; 35 Mo (0,9 s de processeur) |
| (b) redémarrage → « à jour » | 0,70 s, 20 Mo ; `find` juste après : 1,8 s pour 114 572 entrées |
| `tree.list` racine (14 dossiers) | 1er appel 237 ms (tailles des 110 000 éléments), ensuite p50 0,26 ms, p95 0,36 ms |
| `tree.list` `/Perf gros dossiers/10000 fichiers` | avec fichiers : 1er 187 ms, p50 170 ms, p95 174 ms (réponse de 3,9 Mo) ; dossiers seuls : p50 3,7 ms |
| `tree.list` `/Perf gros dossiers/1000 dossiers` | 1er 31 ms, p50 17 ms |
| `tree.list` dossier ordinaire (48 éléments) | 1er 3,1 ms, p50 0,8 ms |
| `item.info` | p50 0,17 ms, p95 0,22 ms |
| Fenêtre Drive, ouverture du dossier de 10 000 fichiers | 295 ms (dont 228 ms d'appel au service, JSON compris) |
| Fenêtre Drive, défilement jusqu'au bout | 100 pages en 2,7 s (27 ms par page : tri Mango des 10 000 documents à chaque page) |
| Fenêtre Drive, racine | 1,5 ms (service déjà au courant des tailles) |
| FUSE `ls -R` montage entier (114 572 entrées) | à froid 1,72 s, à chaud 1,59 s |
| FUSE `find` | à froid 1,90 s, à chaud 1,78 s |
| FUSE `ls -lR` / `find -size +1k` (un `stat` par entrée) | 8,9 s / 6,7 s (60 à 80 µs par entrée : aller-retour FUSE + requête SQLite) |
| Mémoire du service | 20 Mo au repos après redémarrage ; 35 Mo après la synchro initiale ; 52 à 64 Mo après les parcours complets (pic 92 Mo pendant les `tree.list` de 10 000 fichiers) |
| Base SQLite | 72 Mo (dont 14 Mo de WAL) pour 114 571 éléments |
| (c) | 22,4 s ; arbre identique ; 21 Mo |
| (d) | création 0,37 s, renommage 0,44 s (médianes) ; en scrutation seule (5 s) : 4,8 à 5,4 s |

## Corrections faites (2026-12-16)

1. **FUSE, lecture de dossier** (`core/crates/twake-sync/src/fs.rs`) : `opendir` donne un descripteur, la liste du
   dossier est prise au premier `readdir` (décalage 0, donc aussi après un `rewinddir`) et servie par tranches depuis
   cette copie, libérée par `releasedir`. Avant, chaque tranche (≈ 100 entrées) relisait tous les enfants dans
   SQLite : 100 lectures de 10 000 lignes pour un dossier de 10 000 éléments. Effet secondaire voulu : une lecture de
   dossier en cours voit une liste cohérente même si le dossier change pendant ce temps (comme un système de fichiers
   local).
2. **`tree.list`** (`twake-core/src/views.rs`, `store.rs`, `twake-service/src/rpc.rs`) :
   - les agrégats d'un sous-arbre (`subtree_stats` : taille, nombre de fichiers, disponibles, épinglés) sont gardés
     en mémoire **tant que la base ne change pas** : `PRAGMA data_version` (écritures des autres connexions : moteur,
     FUSE) et `total_changes()` (écritures de cette connexion) inchangés. Le parcours récursif emporte les colonnes
     utiles (plus de seconde lecture de chaque ligne par identifiant : −30 %). Profite aussi à `twake-vfs` (Windows),
     qui appelle la même fonction ;
   - « dossiers seulement » ne lit plus les fichiers (`child_dirs`) : 78 → 4 ms sur un dossier de 10 000 fichiers ;
   - disponibilité des fichiers d'un dossier en une requête (`cached_md5_of_children`) au lieu d'une par fichier ;
   - tri des enfants sur la colonne indexée (`vis_name`) : plus d'arbre de tri temporaire (−20 % sur 10 000 lignes).
3. **Fenêtre Drive hors ligne** (`app/src/apps/drive-offline.ts`) : la liste d'un dossier est gardée 10 s pour les
   requêtes que Drive enchaîne (document du dossier, dossiers, pages de fichiers), vidée à chaque écriture de la
   fenêtre. Un changement fait entre-temps dans le gestionnaire de fichiers apparaît après ce délai.

Vérifié : `cargo fmt`, `cargo clippy -D warnings` (Linux, et cible Windows GNU comme la CI), `cargo test` (67 tests
de `twake-core`, dont un nouveau : le mémo suit les écritures d'une autre connexion), tests d'intégration FUSE
`ONLY=tree|inval|names|conflicts|cache tests/core/run.sh`, `pnpm test` (84, dont un nouveau sur le cache des listes),
`pnpm typecheck`, puis le passage complet ci-dessus.

## Windows (`twake-vfs`, VM Windows 11, 2026-12-16)

```
tests/perf/windows.sh [dossier]      # ≈ 2 min ; défaut /tmp/tdesk-perf-windows (results.json)
```

Le script arrête l'application installée et son service (un seul `twake-vfs` par session), lance le
`twake-vfs.exe` **installé** sur l'instance `large` avec son propre dossier de données
(`%LOCALAPPDATA%\TwakeDesktop-perf`, jeton de `large`, droits réservés à l'utilisateur) et sa propre racine de
synchronisation (`C:\Users\tdesk\Twake Large`), dans la session interactive (tâche planifiée, `conhost --headless`,
comme la clé Run), mesure, puis **retire tout** (racine désinscrite, dossiers supprimés) et relance l'application.
Pas de latence ajoutée (la VM joint la stack par son NAT, sur le même serveur) ; VM de 4 processeurs virtuels.
Mesures : (a) base vide → « à jour » avec la file vide (`status.json`), c'est-à-dire l'arbre **et tous les fichiers
fantômes créés sur le disque** ; (b) redémarrage sans changement ; API locale par **une** connexion au tube nommé
(comme l'application, script PowerShell) : premier appel, puis p50/p95 ; parcours du dossier Cloud Files
(`Get-ChildItem -Recurse`, `Directory.EnumerateFileSystemEntries`), fichiers fantômes seulement (rien n'est
téléchargé) ; mémoire (`WorkingSet64`, `PeakWorkingSet64`).

| Mesure | Avant corrections | Après | Seuil |
|---|---|---|---|
| (a) synchro initiale : 115 681 changements, **114 715 fichiers fantômes** | 149 s | **52 s** (arbre 11,5 s, fichiers fantômes 40 s) | 60 s |
| (b) redémarrage sans changement → « à jour » | 0,7 s | **0,7 s** | 5 s |
| `tree.list` racine | 1er 593 ms, puis p50 1,7 ms | 1er 591 ms, puis p50 0,8 ms | |
| `tree.list` 10 000 fichiers (avec fichiers) | p50 **1 204 ms** | p50 **252 ms**, p95 320 ms (3,9 Mo) | |
| `tree.list` 10 000 fichiers (dossiers seulement) | 7 ms | 14 ms | |
| `tree.list` 1 000 dossiers | p50 67 ms | p50 25 ms | |
| `item.info` | p50 0,4 ms | p50 0,4 ms | |
| `Get-ChildItem -Recurse` du dossier (114 715 entrées) | 5,0 s | 4,7 à 4,8 s (`EnumerateFileSystemEntries` : 1,3 s) | |
| `Get-ChildItem` du dossier de 10 000 fichiers | 0,31 s | 0,28 s | |
| Mémoire du service | 39 Mo après (a), pic 93 Mo | 46 Mo après (a) (pic 80 Mo), 48 Mo après les parcours (pic 108 Mo pendant les `tree.list` de 10 000 fichiers), 40 Mo après redémarrage | |
| Bases | `twake.db` 55 Mo | 55 Mo | |

Points chauds corrigés (`core/crates/twake-vfs-windows`) :
1. `vfs.db` (base locale de l'adaptateur) était en `synchronous=FULL` : chaque fichier fantôme créé faisait une
   transaction **vidée sur le disque** (≈ 1,2 ms dans la VM) ; passée en `NORMAL` comme `twake.db` (journal WAL : sûr
   en cas de plantage du processus). 149 → 65 s.
2. Fichiers fantômes d'un dossier créés en **un seul appel** `CfCreatePlaceholders` (au lieu d'un par élément), et
   noms déjà présents lus une fois par dossier (au lieu d'un `stat` par élément). 65 → 52 s.
3. `tree.list` : attributs des enfants (épinglé, disponible) lus en **une** énumération du dossier au lieu d'une
   recherche dans `vfs.db` et d'un `stat` par enfant ; « dossiers seulement » ne lit plus les fichiers. 10 000
   fichiers : 1,2 s → 0,25 s.

### Windows : (c) 1 000 changements, (d) délai d'un changement du serveur, suppressions (2026-12-22, P28)

```
tests/perf/windows.sh [dossier]      # ≈ 25 min avec (c) et (d) ; SKIP_C=1 / SKIP_D=1, D_TRIALS / D_DELETES
```

Mêmes scénarios que sous Linux (`tests/core/bench_large.py`), dans la VM, toujours sur `large` (≈ 115 000 éléments),
service installé (version de la branche, déployée par `tests/windows/deploy-dev.sh`), sans latence ajoutée :

- **(d)** (`tests/perf/windows-latency.ps1`, exécuté dans la VM : même horloge pour le changement et son
  observation) : un fichier créé par l'API dans `/Archives`, durée jusqu'à son fichier fantôme sur le disque ; renommé
  par l'API, durée jusqu'au nouveau nom ; mis à la corbeille par l'API, durée jusqu'à sa disparition. Puis
  **suppression locale** (`Remove-Item`, corbeille de Windows comme la touche Suppr de l'Explorateur, un dossier de
  3 fichiers) jusqu'à « dans la corbeille Twake » côté serveur ; et deux **enregistrements d'éditeur** qui ne doivent
  pas devenir des suppressions (« supprimer l'original, renommer le temporaire » et celui de Word).
- **(c)** service en marche et **hors ligne** (`bin/vm offline windows on`), 500 changements locaux dans le dossier
  (`tests/perf/windows-local-changes.ps1`, portage de `local_changes.py` : 60 dossiers, 100 créations, 60
  modifications de fichiers rendus disponibles avant la coupure, 100 renommages, 61 déplacements, 20 + 10 dossiers
  renommés / déplacés, 5 dossiers supprimés, 84 suppressions), attente que deux cycles de suite finissent avec la même
  file (**526 opérations**) ; service arrêté ; 500 changements serveur (`server_changes.py`) ; réseau rétabli,
  redémarrage → « à jour » avec la file vide ; puis **arbre local complet comparé à un parcours du serveur**.

| Mesure | Windows | Linux (2026-12-16, 50 ms ajoutées) | Seuil |
|---|---|---|---|
| (c) 1 000 changements → à jour des deux côtés | **69,9 s** (1 106 changements reçus, 569 envoyés) ; arbre local **identique** au serveur (115 000 entrées, 0 écart) ; aucune opération mise de côté ; mémoire 45 Mo (pic 80 Mo) | 22,4 s | 30 s ❌ |
| (d) création sur le serveur → sur le disque | **19,6 s** (médiane, 8 essais, 17,0 à 20,0 s) | 0,37 s | 2 s ❌ |
| (d) renommage sur le serveur → sur le disque | **22,3 s** (22,0 à 22,9 s) | 0,44 s | |
| (d) mise à la corbeille sur le serveur → disparu du disque | **24,2 s** (23,8 à 24,8 s) | | |
| suppression locale → corbeille Twake, `large` | **25,1 s** (`Remove-Item`), **24,7 s** (corbeille de Windows), dossier 24,7 s | immédiat (FUSE) | |
| suppression locale → corbeille Twake, `winui` (267 éléments) | **0,49 s** (20 essais, 0,45 à 0,59 s) ; dossier 0,46 s. **Avant : 3,62 s** (10 essais, 3,59 à 3,73 s) | | |

(a) et (b) refaits au passage : 48 à 54 s, 0,7 s (inchangés).

**Cause des mauvais chiffres sur `large`** : le moteur Windows ne reçoit pas les changements locaux du système (ils ne
passent pas par lui, ce sont des opérations NTFS) ; il les trouve en **comparant tout le disque à sa base** au début de
**chaque** cycle (`Engine::scan`). Sur `large`, ce parcours prend ≈ 20 s : pour chaque entrée, ouverture du fichier
pour lire son identité Cloud Files (`CfGetPlaceholderInfo`) et deux lectures SQLite. Un changement du serveur attend
donc la fin d'un parcours avant d'être appliqué ; puis les fichiers fantômes créés par le moteur lui-même (et leur
lecture par l'antivirus, qui les rapatrie) déclenchent le signal local, donc **un nouveau parcours** de 20 s que le
changement suivant attend à son tour. Le journal du service montre des cycles de 19,6 à 22 s pour **un** changement.
(c) n'est « que » 2,3 fois plus lent que le seuil parce qu'il paie peu de parcours. Sur un petit dossier (`winui`), le
parcours est négligeable et tout est rapide.

Pistes (faites le 2026-12-22, P52 : § « Windows : moteur revu ») : (1) parcours **incrémental** : ne parcourir que les dossiers que
`ReadDirectoryChangesW` a signalés (il donne les chemins), le parcours complet restant périodique et au démarrage ;
(2) ne pas parcourir le disque quand seul le serveur a réveillé le moteur ; (3) ignorer le signal local causé par les
propres écritures du moteur (fichiers fantômes créés, renommés, marqués synchronisés) ; (4) éviter l'ouverture de
chaque fichier : retrouver l'élément par l'identifiant NTFS du fichier (donné par l'énumération du dossier) et ne lire
l'identité Cloud Files que des entrées nouvelles ou modifiées. (1) suffirait pour (d) ; (1) + (4) pour (c).

**Délai de 3 s des suppressions (corrigé)** : un élément absent du disque n'était mis à la corbeille Twake qu'après
3 s (en secondes entières) et plusieurs parcours espacés d'1 s (≈ 3,6 s en tout), pour ne pas prendre un
enregistrement d'éditeur (original renommé ou supprimé, temporaire renommé à sa place) pour une suppression.
Désormais le moteur garde les chemins que `ReadDirectoryChangesW` signale **supprimés** (`FILE_ACTION_REMOVED` :
supprimé, ou sorti du dossier, ce qui couvre la corbeille de Windows) ; un élément absent dont le chemin (ou un dossier
parent) a été signalé est mis à la corbeille au premier parcours, dès que le signal a 300 ms (le temps qu'un éditeur
remette un fichier à sa place, ce qui fait alors une nouvelle version). Le délai de 3 s reste pour une absence non
signalée. Les notifications Cloud Files (`NOTIFY_DELETE`) n'ont pas été retenues : elles bloquent la suppression
jusqu'à la réponse du service, et ne disent rien de plus que le signal du système pour ce besoin. Vérifié : les deux
enregistrements d'éditeur restent des nouvelles versions du même fichier (même identifiant, contenu à jour, pas mis à
la corbeille), sur `winui` (3 passages) et sur `large` (même identifiant, pas de mise à la corbeille). Sur `large`,
la suppression attend encore un parcours complet (≈ 25 s ; avant : au moins deux, non mesuré).

Toujours non mesuré sous Windows : latence réseau ajoutée, fenêtre Drive (même code d'interception que sous Linux).

### Windows : moteur revu (2026-12-22, P52)

```
tests/perf/windows.sh [dossier]      # ≈ 7 min avec (c) et (d) (25 min avant)
```

Même méthode et mêmes scénarios que ci-dessus (VM Windows 11, 4 processeurs virtuels, `large`, ≈ 115 500 éléments,
sans latence ajoutée, service de la branche déployé par `tests/windows/deploy-dev.sh`). Deux corrections du script :
(b) attendait « à jour » dans le `status.json` **du lancement précédent** (lu aussitôt : les 0,7 s d'avant ne
comptaient pas le premier cycle ; le fichier est maintenant supprimé avant le lancement) ; `server_changes.py` laisse de
côté les noms déjà allongés par les passages précédents (graine fixe : les mêmes éléments étaient renommés à chaque
passage, jusqu'au refus du serveur, 422).

| Mesure | Avant (2026-12-22, P28) | Après (P52) | Seuil |
|---|---|---|---|
| (a) synchro initiale → « à jour » (arbre + 115 000 fichiers fantômes) | 52 s | **39,6 s** (4 passages : 39,5 à 39,6 s) ; arbre 11,3 s, fichiers fantômes 26,4 s ; mémoire 45 Mo (pic 82 Mo) | 60 s ✅ |
| (b) redémarrage sans changement → « à jour » | 0,7 s (mal mesuré, voir plus haut) | **4,0 s** vu de l'extérieur (3 derniers passages ; 5,8 s au premier, avant la lecture de la base locale en une requête) ; dans le service : enregistrement 0,4 s, parcours complet **1,8 s** (115 443 entrées, aucune ouverte) | 5 s ✅ |
| (c) 1 000 changements → à jour des deux côtés | 69,9 s | **22,9 s** (987 changements reçus, 487 envoyés) ; arbre local **identique** au serveur (115 586 entrées, 0 écart) ; aucune opération mise de côté ; mémoire 49 Mo (pic 170 Mo) | 30 s ✅ |
| (d) création sur le serveur → sur le disque | 19,6 s | **0,34 s** (médiane, 8 essais, 0,25 à 0,38 s) | 2 s ✅ |
| (d) renommage sur le serveur → sur le disque | 22,3 s | **0,67 s** (0,28 à 0,69 s) | |
| (d) mise à la corbeille sur le serveur → disparu du disque | 24,2 s | **0,67 s** (0,67 à 0,70 s) | |
| suppression locale → corbeille Twake, `large` | 25,1 s (`Remove-Item`), 24,7 s (corbeille de Windows), dossier 24,7 s | **0,63 s**, **0,63 s**, dossier **0,65 s** | |
| enregistrements d'éditeur (« supprimer puis renommer », Word) | nouvelles versions | nouvelles versions (même identifiant, contenu à jour, pas à la corbeille) | |
| `tree.list` 10 000 fichiers ; `item.info` | p50 252 ms ; 0,4 ms | p50 236 ms ; 0,6 ms | |

Ce qui a changé dans le moteur (`core/crates/twake-vfs-windows`, README § « Conception ») :
1. **Regarder seulement ce que le système signale** : les chemins de `ReadDirectoryChangesW` (tampon porté à 1 Mio) sont
   la liste de travail du parcours ; un dossier apparu ou déplacé est parcouru avec son contenu ; plus de 4 noms
   signalés dans un dossier : il est listé une fois. Le parcours complet ne reste qu'au démarrage, après un
   débordement du tampon (notifications perdues) et toutes les 30 min (filet de sécurité). Un réveil par le serveur
   ne regarde plus le disque.
2. **Reconnaître sans ouvrir** : le parcours complet liste chaque dossier en un appel
   (`GetFileInformationByHandleEx(FileIdBothDirectoryInfo)` : identifiant NTFS, dates, taille) et compare une empreinte
   (identifiant NTFS, création, dernière écriture, taille) à celle relevée quand l'entrée était synchronisée
   (`vfs.db`, colonnes `stamp`, `fid`) ; seule une entrée différente est ouverte (identité Cloud Files, état
   synchronisé). Base locale lue en une requête pour tout le parcours.
3. **Ses propres écritures** : le moteur relève l'empreinte de ce qu'il crée, met à jour ou remet « synchronisé » :
   leurs notifications ne coûtent qu'un regard sur ces entrées.
4. **Changements distants appliqués de façon incrémentale** : seuls les nœuds de `twake.db` écrits depuis la dernière
   application (`local_seq`), au lieu de comparer tout l'arbre (≈ 115 000 lectures) à chaque cycle.
5. Points chauds trouvés en mesurant : un déplacement ou une suppression de dossier par le serveur relisait toute la
   table de `vfs.db` (65 ms et 40 ms par élément : 16 s sur (c)) → plage de l'index ; le compte des éléments pour
   l'interface (≈ 0,5 s sur 115 000 éléments) n'est plus refait qu'une fois toutes les 30 s au plus.

Décomposition de (c) dans le journal du service : redémarrage → parcours complet 4,9 s (405 entrées rouvertes : celles
changées hors ligne), puis un cycle de 21,2 s (pull de 987 changements, planificateur, application, envoi de 487
opérations). (d) : le changement arrive par le WebSocket, le cycle qui suit ne regarde pas le disque.

Bug trouvé en mesurant (corrigé) : un fichier supprimé sur le serveur **juste après un renommage** était parfois
gardé comme « modifié localement » puis renvoyé comme nouveau fichier (l'antivirus le relisait après le renommage, et
son état « synchronisé » disparaissait un instant pendant cette lecture). Il est maintenant supprimé s'il est
synchronisé **ou** si son empreinte n'a pas changé depuis qu'il l'était.

Mise à jour depuis une version antérieure : la base locale n'a pas encore d'empreintes ; le premier parcours complet
ouvre chaque entrée une fois (≈ 20 s sur `large`), les suivants non.

### Windows : contrôle après le chantier « windows » (2026-12-24)

Drives partagés, éviction du cache et corrections des cas particuliers ajoutés au moteur : mêmes mesures (`tests/perf/windows.sh`, service de la branche déployé par `tests/windows/deploy-dev.sh`), et, pour faire la part de l'environnement, le service de `main` mesuré **dans les mêmes conditions** juste avant ou après (exécutable échangé dans l'application installée). Le serveur était plus chargé que le 2026-12-22 (charge ≈ 6 à 10 : deux autres VM actives) ; le script garde maintenant le journal du service de (a) et (b) (`a-service.log`, `b-service.log`).

- (a) synchro initiale : branche **52,3 à 55,8 s** (5 passages, un à 64,8 s sous forte charge), `main` **50,4 à 52,2 s** (4 passages) ; seuil 60 s ✅. Les deux sont plus lents que le 2026-12-22 (39,6 s) : arbre lu en 13 s (11,3 s), fichiers fantômes en 36 s (26,4 s), à code égal.
- (b) redémarrage : branche 4,1 à 9,2 s, `main` 4,1 à 7,5 s dans les mêmes conditions (parcours complet du démarrage 5,0 s contre 3,7 s, 1,8 s le 2026-12-22) ; seuil 5 s tenu par moments seulement, **par les deux versions** : écart dans le bruit du jour, à remesurer serveur calme.
- (c) 1 000 changements : **28,2 s** (30,1 s sous forte charge), arbre local identique au serveur (0 écart) ; seuil 30 s ✅.
- (d) création sur le serveur → disque **0,39 s** (médiane), renommage 0,71 s, corbeille 0,74 s ; suppression locale → corbeille Twake 0,63 à 0,72 s ; enregistrements d'éditeur toujours des nouvelles versions ; seuil 2 s ✅.

## macOS (`twake-vfs-macos`, File Provider, 2026-12-26)

Première série, faite à la main dans le vrai dossier du Finder. L'application est le paquet signé, sur un Mac Apple M4 Pro (14 cœurs, 24 Go, macOS 27.2.1). Le serveur est un cozy-stack 1.6.78 sur le même Mac, **sans latence ajoutée**. L'espace contient le jeu `large` (100 000 éléments) et un dossier de 10 000 fichiers. Les changements « du serveur » passent par l'API, comme ceux d'un autre appareil. Ceux du poste, et ce qui y est visible, passent par l'application d'essai (`macos/Dev`, `--serve`), qui lit et écrit dans le dossier. Le Mac servait à autre chose pendant les mesures.

- (a) première synchro, du clic sur « Autoriser » à « à jour » : **20,7 s** pour 110 002 éléments ; mémoire la plus haute 44 Mo pour le service, 19 Mo pour l'extension ; seuil 60 s ✅. macOS ne connaît alors que la racine : il découvre un dossier quand on l'ouvre.
- (b) service arrêté puis relancé sans changement : à jour **0,23 à 0,45 s** après son lancement (4 essais) ; seuil 5 s ✅.
- (c) 1 000 changements, 500 dans le dossier pendant une pause et 500 sur le serveur (50 dossiers, 200 fichiers créés, 150 renommés, 100 supprimés de chaque côté) : tout envoyé **13,8 s** après la reprise ; seuil 30 s ✅. Les premiers changements du serveur sont visibles à 2,7 s, tous à 6,8 s ; contenu identique des deux côtés, vérifié à 15,6 s (0 écart, 0 conflit, 0 opération en échec). Mesuré une fois, le 2026-12-28 (macOS 27.3.1, processeur libre aux deux tiers). Le 2026-12-26, avant la correction ci-dessous et sur un Mac occupé : 31,2 et 33,6 s.
- (d) fichier créé sur le serveur, visible dans le dossier : **0,27 à 0,32 s** (3 essais) ; seuil 2 s ✅.
- Dossier de 10 000 fichiers : **15,6 s** à la première ouverture, 0,21 s ensuite. macOS enregistre alors les entrées une par une, et un changement du serveur attend qu'il ait fini : 67 s juste après cette ouverture.
- 1 000 fichiers créés par un autre appareil en 34,8 s : tous visibles 11,6 s après le dernier.
- `fileproviderd`, le programme de macOS qui tient le dossier : 84 % d'un cœur au plus fort de l'ouverture du gros dossier, puis environ 2 %.

Point chaud corrigé (`twake-service/src/engine.rs`, donc sous Linux aussi) : le moteur lisait les changements du serveur dès le début du cycle, mais ne les annonçait au dossier qu'après avoir envoyé tous les nôtres. Dans (c), rien de ce qui venait du serveur n'apparaissait avant la fin de l'envoi (16,1 s), et tout n'était visible qu'à 26,0 s. Il l'annonce maintenant avant d'envoyer, comme Windows : vérifié dans le Finder, les changements du serveur arrivent pendant l'envoi. Les durées de ce passage ne comptent pas, la machine compilait autre chose (charge de 150 à 180 pour 14 cœurs).

## Pas mesuré, limites

- **macOS** : latence réseau ajoutée ; fenêtre Drive hors ligne et `tree.list` ; copie et suppression en nombre dans le Finder ; (a), (b) et (d) sur un Mac au repos. Les scripts de cette série ne sont pas dans le dépôt.
- **Windows** : latence réseau ajoutée (Linux : 50 ms) ; les mesures Windows sont sans latence. Le redémarrage (b)
  après des changements faits service arrêté n'est pas mesuré (parcours complet du démarrage : 4,9 s avec 405 entrées
  à rouvrir en (c)).
- Le rendu de la page Drive et le trajet Electron de l'interception (voir la méthode).
- La vraie latence d'Internet (ici 50 ms simulées sur un serveur local) et un serveur chargé par d'autres
  utilisateurs ; les contenus (le scénario est « métadonnées seulement », comme décidé) ; le débit d'envoi de
  nombreux petits fichiers ou d'un gros fichier (seuils à définir).
- `ls -lR` (un `stat` par entrée) reste à 60-80 µs par entrée ; `READDIRPLUS` (attributs renvoyés avec la liste)
  pourrait le diviser, non tenté.
- Réponse `tree.list` d'un dossier de 10 000 fichiers : 170 ms, surtout la construction et l'envoi de 3,9 Mo de JSON ;
  le premier appel sur la racine (240 ms) reste à payer une fois après chaque changement de la base pendant une
  synchro active.
