# Conventions de test

_Créé le 2026-12-16. Inventaire des suites et matrice des risques : [catalogue.md](catalogue.md)._

Objectif (demande de Ben, 2026-12-16) : des batteries de tests **documentées**, qu'on agrandit au fil de l'eau
pour couvrir les risques de régression et explorer les cas particuliers. Ce document dit comment écrire, ranger,
marquer et lancer un test ; le catalogue dit ce qui est couvert et ce qui manque.

## 1. Lancer les tests : `bin/test`

| Commande | Contenu | Durée indicative | Prérequis |
|---|---|---|---|
| `bin/test fast` | lint (shellcheck, syntaxe Python des aides de test, JSON, YAML), `cargo test`, `cargo clippy -D warnings`, `cargo fmt --check`, typecheck + Vitest de l'appli | 3-5 min (première fois : compilation + `pnpm install`) | Docker (image `tdesk-rust:22.04`) |
| `bin/test core` | moteur de synchro contre la stack : `tests/core/run.sh` (groupes par défaut) + `names`, `recovery`, `editlock`, `nm`, `inval`, `drives`, `edge` | 15-20 min | stack lancée (`bin/stack up`), jeux `sharing` (`bin/stack reset sharing`) et instance `edge` (`bin/stack reset edge`) |
| `bin/test e2e` | `bin/e2e app`, `app-real`, `office`, `apps` | 15-20 min | image `tdesk-e2e:22.04`, instances `ui`, `claire`, `alice` |
| `bin/test all` | fast + core + e2e | 35-45 min | tout ce qui précède |
| `bin/test macos-rust macos-swift macos-build` | service, extension et superviseur macOS | 2 min (première fois : 6 min) | un Mac avec Rust et Xcode, sans Docker |
| `bin/test macos-finder` | le dossier Twake Drive dans le vrai Finder, contre un petit serveur Twake à lui | 3 min | un Mac avec Docker et l'application d'essai signée et activée ([`macos/README.md`](../../macos/README.md), § « Tester ») |
| `bin/test <suite>…` | suites nommées, par exemple `bin/test rust-unit core-edge` | | |
| `bin/test list` | liste des suites, groupe, verrou | | |

- Les suites lourdes (stack, conteneurs FUSE, coupures réseau) prennent **chacune** le verrou
  `flock /tmp/tdesk-e2e.lock` : deux sessions (Ben, agents en parallèle) font la queue au lieu de se marcher dessus.
  Le verrou est relâché entre deux suites. `TDESK_TEST_NO_LOCK=1` si l'appelant le tient déjà.
- Journaux : `$TDESK_TEST_OUT` (par défaut `/tmp/tdesk-test-<utilisateur>`, mode 700 : les sorties contiennent des
  jetons OAuth), un fichier `<suite>.log` et un dossier `<suite>.out/` par suite.
- À la fin, un **tableau récapitulatif** (suite, résultat, durée, compteurs relevés dans la sortie de la suite, journal).
  Code de sortie = nombre de suites en échec.
- Hors `all` (à lancer par leur nom) : `core-revoke` (**destructif** pour le jeu `sharing` : `bin/stack reset sharing`
  ensuite), `core-bigfile` (2 Gio), `core-keyring`, `e2e-temoin`, et les suites `macos-*` (sur un Mac).
- Pas dans `bin/test` : les suites des **VM** (`bin/deploy-vms`, `bin/deploy-windows --checks`,
  `tests/windows/run_tests.py`, `tests/demo/*`) et Nautilus (`tests/nautilus/run.sh`) : elles changent l'état des VM
  ou demandent qu'elles tournent ; voir le catalogue.

Hors du serveur du mainteneur : `bin/test fast` marche partout (Docker, Node, pnpm) ; les groupes `core` et `e2e`
demandent une stack de test à soi (`TDESK_STACK_DOMAIN`, voir `CONTRIBUTING.md` § 7). La CI lance `lint`, `rust-*`
et l'équivalent d'`app-unit`, plus l'e2e de l'interface contre le service simulé.

Une suite seule, à la main (sans `bin/test`) : voir la colonne « Lancer » du catalogue. Pour le moteur :
`ONLY=<groupe> flock /tmp/tdesk-e2e.lock tests/core/run.sh /tmp/mon-dossier` (toujours un dossier de sortie à soi :
`run.sh` vide celui qu'on lui donne, et `/tmp/tdesk-core-test` est celui de tout le monde), et `CORE_TEST_NAME=<nom>`
pour un nom de conteneur unique.

## 2. Où ajouter un test

| Ce qu'on teste | Où | Exemple |
|---|---|---|
| Une règle pure (planificateur, noms, base, file d'opérations) | test unitaire Rust à côté du code (`#[cfg(test)] mod tests` du module) | `planner.rs::rename_rename_server_wins` |
| Un comportement du moteur contre le vrai serveur, un cas particulier de synchro | **`tests/core/edge.py`** (un `@scenario`) | `EDGE-MV-06` |
| Un parcours complet d'une fonction du moteur (plusieurs étapes enchaînées) | un groupe `tests/core/<nom>-in-container.sh` (+ `ONLY=<nom>`) | `conflicts-in-container.sh` |
| Un composant ou une logique de l'appli (TypeScript) | `app/tests/unit/*.test.ts` (Vitest) | `office.test.ts` |
| L'interface Electron | `app/tests/e2e/run-e2e.mjs` (service simulé) ou `app/tests/integration/real-service.mjs` (vrai service) | |
| Office, applications Twake | `app/tests/e2e/office/`, `app/tests/e2e/apps/` | |
| Windows | `tests/windows/run_tests.py` (VFS), `app/tests/e2e/vm-windows.mjs` (appli installée) | |
| macOS | ce que le service répond : `core/crates/twake-vfs-macos/src/fs/tests.rs` ; ce que l'extension et le superviseur en font : `macos/Tests/` (faux service) ; ce que macOS fait du tout : `tests/macos/finder.py` (un `@scenario`) | `the_trash` |
| Paquets, mises à jour | `tests/packaging/`, `tests/demo/` | |

Règle de choix : **le niveau le plus bas qui reproduit le problème**. Un test unitaire tourne en millisecondes à
chaque `bin/test fast` ; un scénario `edge` coûte une à quelques secondes et la stack ; un e2e plusieurs minutes.
Mais un comportement qui dépend du serveur (codes HTTP, ordre des flux, corbeille, restauration) se vérifie contre
la vraie stack : les simulations du serveur ont déjà menti (EDGE-DL-02 : cozy-stack recrée le dossier parent quand on
restaure un fichier seul).

## 3. Nommer et marquer

### Identifiants

- Scénarios de cas particuliers : **`EDGE-<DOMAINE>-<NN>`**, stable (cité dans le catalogue, les bogues, les
  commits). Domaines : `MV` déplacements et renommages, `DL` perte de données, `TY` changement de type, `NM` noms,
  `CR` plantages et redémarrages, `OF` hors ligne, `DK` disque, `MT` métadonnées et horloge, `TR` gros arbres et
  performances, `AU` authentification, `ER` erreurs du serveur, `SD` drives partagés (2026-12-22), `SE` sécurité (2026-12-24). Nouveau domaine : l'ajouter ici et au catalogue.
- Tests unitaires Rust : nom en phrase anglaise qui dit la règle (`local_delete_vs_remote_modify_redownloads`).
- Tests Vitest et e2e : intitulé en clair (`it('…')`, `check('…')`), en français pour les e2e (ce que Ben lit dans les
  rapports).
- Bogues trouvés par un test : **`BUG-<SUITE>-<n>`** (par exemple `BUG-EDGE-2`), une ligne de description, listés dans
  le catalogue (§ « Bogues à trier »).

### Étiquettes

Chaque scénario `edge` déclare :
- `risk` : le domaine de risque de la matrice du catalogue (`moves`, `data-loss`, `types`, `names`, `crash`,
  `offline`, `disk`, `meta`, `perf`, `auth`, `errors`, `drives`, `security`) ;
- `tags` : vitesse et effets (`slow` > 10 s, `net` coupe ou ralentit le réseau, `restart` arrête ou tue le service) ;
- l'OS : implicite pour `tests/core` (Linux, FUSE) ; pour une règle partagée par tous les OS, ajouter aussi un test
  unitaire dans `twake-core`.

Les autres suites indiquent leur domaine dans leur en-tête de fichier (commentaire) et dans le catalogue.

### Échec connu (« xfail »)

Un scénario qui révèle un bogue qu'on ne corrige pas tout de suite reste dans la suite, marqué
`xfail="BUG-EDGE-<n>: <ce qui se passe>"` :
- s'il échoue, il est compté **XFAIL** (pas d'échec de la suite) ;
- s'il passe, il est compté **XPASS** : le bogue est corrigé, **enlever la marque** (et mettre à jour le catalogue).

Jamais de test supprimé ou affaibli pour faire passer une suite : on marque, on documente, on trie.

## 4. Règles

1. **Chaque bogue corrigé reçoit un test de non-régression**, au niveau le plus bas qui le reproduit, cité dans le
   commit (`Regression test: EDGE-MV-06` ou le nom du test unitaire). Un bogue trouvé en manuel, dans une VM ou par
   Ben passe d'abord par un test qui échoue.
2. Chaque nouvelle fonction du moteur arrive avec ses scénarios (au moins un par ligne du tableau des règles du
   planificateur qu'elle touche) et une ligne dans le catalogue.
3. Un test **nettoie derrière lui** : dossier de test créé pour l'exécution puis détruit, corbeille vidée s'il le
   faut, aucun conteneur ni processus laissé. Les jeux partagés (`alice`, `bob`, `claire`) ne sont jamais remis à
   zéro par un test ; un test destructif a sa propre instance (`edge`) ou le dit dans son nom (`revoke`).
4. Pas de `sleep` fixe pour attendre la synchro : attendre une condition (`settle()` : état `up_to_date`, file vide,
   statut écrit après le début de l'attente) avec un délai maximal.
5. Un test qui fait diverger les deux côtés le fait de façon **déterministe** : service lancé avec
   `--poll 0 --no-realtime`, puis `pause` → changements locaux et serveur → `resume`.
6. Pas de secret dans les journaux ni dans le dépôt : jetons dans le dossier de sortie (mode 700), jamais affichés.
7. Les vérifications disent **ce qui est attendu** (« server: D restored from the trash ») : le rapport doit se lire
   sans le code.

## 5. Ajouter un scénario `edge` (pas à pas)

```python
@scenario("EDGE-MV-10", "moves", "ce que fait le scénario, en une ligne", tags=("net",))
def mv10(t):
    wf(t.p("a.txt"), "v1"); SVC.settle()          # état de départ, synchronisé
    aid = xattr(t.p("a.txt"), "id")
    SVC.pause()                                   # les deux côtés divergent
    os.rename(t.p("a.txt"), t.p("b.txt"))         # côté poste (dans le montage)
    API.patch(aid, name="c.txt")                  # côté serveur (« un autre client »)
    SVC.resume(); SVC.settle()
    t.check(API.ls(t.rpath) == ["c.txt"], "server: the server name wins")
    t.same_tree()                                 # base locale == montage == serveur
```

- `t.p(...)` chemin dans le montage, `t.r(...)` chemin sur le serveur, `t.id` identifiant du dossier du scénario.
- `SVC` : le service (`start/stop/kill9`, `pause/resume`, `settle`, `kick` = réveil sans changement, `ops`, `dump`,
  `status`, `activity`, `rpc`). `API` : le serveur vu par un autre client (`create`, `put`, `patch`, `trash`,
  `destroy`, `mkdir`, `meta`, `info`, `ls`, `tree`, `content`, `revoke_client`). `net(False/True)` coupe le réseau.
- Lancer un seul scénario : `ONLY=edge EDGE_ONLY=EDGE-MV-10 flock /tmp/tdesk-e2e.lock tests/core/run.sh /tmp/edge-moi`.
- Puis : une ligne dans le catalogue (matrice et liste des cas particuliers).
