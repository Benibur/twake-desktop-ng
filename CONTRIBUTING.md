# Contribuer à Twake Desktop NG

_Créé le 2026-12-23._ Merci de votre intérêt. Ce guide dit comment préparer son poste, proposer une modification,
tester, et ce qui ne peut tourner que sur le serveur du mainteneur.

**Langues** : la documentation (`docs/`, README) et les discussions du projet sont en **français** ; le code, les
commentaires, les identifiants et les messages de commit sont en **anglais**. Les tickets et demandes de fusion en
anglais sont bienvenus. Les textes de l'interface sont en français et parlent de **Twake** (Twake Drive, espace
Twake) ; « Cozy » n'est que le nom de la technologie sous-jacente (cozy-stack) et n'apparaît que dans la doc technique.

## 1. Démarrage rapide

Prérequis : Linux x86-64, **Node 24** ([`.nvmrc`](.nvmrc) : `fnm use` ou `nvm use`), **pnpm 12** (version exacte dans
le champ `packageManager` ; `corepack enable pnpm` ou l'installeur de pnpm), **Docker** (Rust, tests graphiques et
stack de test tournent dans des conteneurs ; Docker sans root convient), Python 3 (aides de test), et pour la vraie
synchronisation sur le poste : **FUSE 3**. Le projet utilise **pnpm uniquement** (pas de `npm install`, pas de yarn).

```sh
pnpm install --frozen-lockfile
bin/test fast                     # tout ce que la CI vérifie hors e2e et paquets
```

Lancer l'interface avec le service simulé, ou avec un vrai compte : voir le [README](README.md#démarrage-rapide).
Organisation du code : [`app/README.md`](app/README.md), [`core/README.md`](core/README.md),
[`infra/README.md`](infra/README.md).

## 2. Proposer une modification

1. Pour un changement important (nouvelle fonction, changement d'architecture), ouvrez d'abord un **ticket** pour en
   discuter ; les décisions structurantes passent par un ADR (§ 6).
2. **Forkez** le dépôt, créez une **branche** depuis `main` (`fix/<sujet>`, `feat/<sujet>`, `docs/<sujet>`).
3. Des **commits petits et cohérents**, message en anglais à l'impératif, préfixé par la zone touchée comme dans
   l'historique (`Core: …`, `App: …`, `Tests: …`, `Docs: …`, `CI: …`), avec le pourquoi dans le corps si ce n'est
   pas évident. Si un assistant de code a contribué, une ligne `Co-Authored-By:` est bienvenue (facultatif).
4. Avant de pousser : `bin/test fast` vert. Si vous touchez au moteur, à l'interface réelle ou à l'éditeur, dites
   dans la demande de fusion quelles suites lourdes vous avez lancées (§ 4) ou que vous n'avez pas pu les lancer.
5. Ouvrez une **demande de fusion** (pull request) vers `main` en remplissant le modèle. La CI doit être verte ; le
   mainteneur relance au besoin les suites qui demandent la stack de test.
6. Mettez à jour la documentation touchée (README du dossier, catalogue des tests, ADR) dans la même demande.

Ne jamais committer de secret (jeton, mot de passe, `.env`, clé) : les secrets de test vivent dans
`~/.config/tdesk/` (hors dépôt) et les sorties de test (qui contiennent des jetons) dans `/tmp`, en mode 700.

## 3. Style de code

| Langage | Règle | Vérifié par |
|---|---|---|
| Rust (édition 2024) | `rustfmt` (réglages par défaut), `cargo clippy -D warnings` sans avertissement | `bin/test rust-fmt rust-clippy`, CI `rust` (Linux) et `windows-packages` (clippy Windows) |
| Swift (`macos/`) | compile avec Swift 5 pour macOS 15, sans dépendance ; ne contient que ce qui parle à macOS, le reste est en Rust (ADR 037) | `bin/test macos-swift macos-build`, CI `macos` |
| TypeScript | `tsc` strict sans erreur ; React + cozy-ui pour l'interface (ADR 005) | `bin/test app-unit`, CI `app` |
| Shell | `bash`, `set -euo pipefail`, `shellcheck -S warning` sans avertissement | `bin/test lint`, CI `lint` |
| Python (aides de test) | bibliothèque standard seulement, lancé avec `python3 -I` | `bin/test lint` (syntaxe) |
| JSON, YAML | valides | `bin/test lint` |

Commentaires en anglais, courts, qui disent le **pourquoi** ; un en-tête de fichier qui dit à quoi sert le script et
comment le lancer. Nouvelle dépendance : licence compatible avec l'AGPLv3 (à vérifier, ADR 013), et le dire dans la
demande de fusion.

## 4. Tests

Conventions complètes : [`docs/tests/conventions.md`](docs/tests/conventions.md) ; inventaire et matrice des
risques : [`docs/tests/catalogue.md`](docs/tests/catalogue.md).

**Pyramide** : beaucoup de tests unitaires rapides (Rust à côté du code, Vitest pour l'appli), des scénarios contre
une vraie stack Twake pour tout ce qui dépend du serveur (`tests/core`, scénarios `EDGE-*`), quelques parcours de bout
en bout dans un conteneur graphique (`bin/e2e`), et des vérifications dans des VM (réservées au mainteneur).

| Commande | Contenu | Il faut |
|---|---|---|
| `bin/test fast` | lint, `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test`, `tsc` + Vitest | Docker, Node, pnpm |
| `bin/test core` | moteur de synchronisation contre la stack (`tests/core/run.sh`, groupes et `edge`) | une stack de test (§ 7), FUSE dans Docker |
| `bin/test e2e` | `bin/e2e app`, `app-real`, `office`, `apps` | stack de test, image `tdesk-e2e` |
| `bin/test all` | les trois | tout ce qui précède |
| `bin/test macos-rust macos-swift macos-build` | service, extension et superviseur macOS (à part, jamais dans `all`) | un Mac, Rust, Xcode ; pas de certificat |
| `bin/test list` | les suites, leur groupe, ce qu'il leur faut | |

Sans stack : `bin/test fast` et `ONLY=tray,panel,prefs,conflicts bin/e2e app` (interface contre le service simulé,
comme la CI) ; `ONLY=mock,portal,gnome bin/e2e launcher` (lanceur, service simulé).

Règles qui comptent le plus :
- **Chaque bogue corrigé reçoit un test de non-régression**, au niveau le plus bas qui le reproduit, cité dans le
  commit (`Regression test: EDGE-MV-06` ou le nom du test unitaire). Le test doit échouer sans la correction.
- Pas de test supprimé ou affaibli pour faire passer une suite : un bogue connu non corrigé est marqué `xfail` et
  listé dans le catalogue.
- Un test nettoie derrière lui et n'attend pas par des `sleep` fixes.

## 5. Ce que vérifie la CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml), à chaque demande de fusion et sur `main` :

| Tâche | Vérifie | En local |
|---|---|---|
| `lint` | shellcheck, syntaxe Python, JSON, YAML | `bin/test lint` |
| `rust` | rustfmt, clippy `-D warnings`, tests unitaires (Linux, conteneur `tdesk-rust:22.04`) | `bin/test rust-fmt rust-clippy rust-unit` |
| `app` | `pnpm install --frozen-lockfile`, `tsc`, Vitest, build de l'appli | `bin/test app-unit` |
| `e2e-app` | interface Electron contre le service simulé (menu par D-Bus, panneau, préférences, conflits) | `ONLY=tray,panel,prefs,conflicts bin/e2e app` |
| `e2e-temoin` | autotest du conteneur graphique (sonde la stack publique du mainteneur) | `bin/e2e temoin` |
| `linux-packages` | paquets deb, rpm, AppImage (sans jeton de mise à jour) | `bin/build image && bin/build linux --no-token` |
| `windows-packages` | clippy Windows, `twake-vfs.exe`, installateur NSIS non signé | (runner Windows seulement) |
| `macos` | service, extension et superviseur sur macOS 15 et 26, Vitest, paquet complet (dmg, zip) construit sans certificat ; **ne bloque pas** tant que le portage est en cours | `bin/test macos-rust macos-swift macos-build`, `SIGN_ID=- TEAM=UNSIGNED bin/build macos`, sur un Mac ([`macos/README.md`](macos/README.md)) |

Ne tournent pas en CI (pas de stack ni de VM sur les runners) : `bin/test core`, les suites e2e qui parlent au
serveur (`wizard`, `flow`, `app-real`, `office`, `apps`), les VM. Le mainteneur les lance sur son serveur.

## 6. Documentation et décisions

- `docs/architecture/` (dossier d'architecture), `docs/environnement/` (test, build, paquets), `docs/tests/`,
  `docs/specs/`, `docs/plan/`, `docs/decisions/` (ADR), `docs/journal.md` (journal daté : décisions, impasses,
  questions ouvertes). Chaque dossier de code a son README.
- **Ajouter un ADR** : prochain numéro libre, `docs/decisions/NNN-titre-court-en-kebab.md`, en français, avec un
  titre `# NNN — Titre`, une ligne `_Date : AAAA-MM-JJ — Statut : proposé_`, puis `## Contexte`, `## Options` (si
  utile), `## Décision`, `## Conséquences`. Un ADR remplacé n'est pas effacé : son statut dit lequel le remplace.
- Tout nouveau document s'ajoute à la liste `DOCS` de la visionneuse [`docs/index.html`](docs/index.html)
  (`python3 -m http.server` dans `docs/` pour la consulter en local).
- Les schémas sont en Mermaid dans le Markdown.

## 7. Stack de test sur votre machine

La stack de test (`infra/stack/`, `bin/stack`) réunit cozy-stack, CouchDB, OnlyOffice Document Server, Mailpit et OpenSearch (recherche du serveur),
avec des instances (`alice`, `bob`, `claire`, `ui`, `edge`…) et des jeux de données. Sur le serveur du mainteneur,
elles sont servies en HTTPS sous `*.cozy.tdesk.dev.sonadresse.com` par un proxy partagé (dev-hub, ADR 009). Les
tests passent par ces adresses publiques, comme un vrai client : il faut donc **un nom de domaine et un certificat**.
**Cette configuration n'a été vérifiée que sur le serveur du mainteneur** : signalez ce qui coince.

Il vous faut :
- un suffixe de domaine dont tous les sous-domaines résolvent vers votre machine, y compris depuis les conteneurs
  (par exemple `*.cozy.example.org`) ; les instances utilisent des sous-domaines plats (`alice.…`, `alice-drive.…`) ;
- un proxy inverse (Caddy, nginx, Traefik…) avec un **certificat reconnu par les magasins de certificats habituels**
  (les conteneurs de test n'ont pas d'autorité à vous) : un certificat générique Let's Encrypt obtenu par défi DNS est
  le plus simple. Il envoie `*.<domaine>` vers cozy-stack (port 8080) et `onlyoffice.<domaine>` vers OnlyOffice
  (port 80, WebSocket autorisé) ;
- Docker avec `/dev/fuse` et les capacités `SYS_ADMIN` / `NET_ADMIN` dans les conteneurs (tests FUSE, coupures
  réseau) ; environ 10 Go de disque pour les images.

```sh
export TDESK_STACK_DOMAIN=cozy.example.org                     # retenu dans ~/.config/tdesk/stack.env par init
export TDESK_STACK_COMPOSE=infra/stack/compose.local.example.yml   # publie la stack sur 127.0.0.1:8080 / 8081
bin/stack init                    # secrets et mots de passe dans ~/.config/tdesk/stack.env (mode 600)
bin/stack up                      # puis configurez votre proxy vers 127.0.0.1:8080 et :8081
bin/stack reset sharing           # instances alice, bob, claire + jeu « small » et partages
bin/stack reset ui && bin/stack reset edge
bin/test core                     # puis bin/test e2e
```

`bin/stack domain` affiche le suffixe utilisé ; `TDESK_STACK_DOMAIN` est transmis aux jeux de données et aux tests
(`tests/core`, `bin/e2e`). `TDESK_STACK_COMPOSE` accepte plusieurs fichiers séparés par `:` (par exemple un service
Caddy à vous). Ne publiez jamais le port d'administration de cozy-stack (6060), ni ces ports sur une interface
publique : les instances de test ont des mots de passe forts, mais restent des instances de test.

## 8. Ce qui est réservé au mainteneur

Ces éléments dépendent du serveur du mainteneur ou de secrets qui ne sortent pas de chez lui ; un contributeur n'en
a pas besoin :

| Élément | Où | Remarque |
|---|---|---|
| VM Ubuntu, Fedora, Windows 11 (QEMU/KVM en conteneurs) | `bin/vm`, `bin/vm-windows`, `bin/deploy-vms`, `bin/deploy-windows`, `infra/vm/`, `tests/windows/`, `tests/demo/` | KVM, images, ports 82xx en local |
| Publication des versions de test | `bin/publish`, `infra/build/builds-site.py`, `tests/packaging/check-feed.sh` | sites `builds.` et `updates.tdesk.dev.sonadresse.com` |
| Flux de mise à jour et son jeton | `bin/build` (sans `--no-token`), `~/.config/tdesk/` | jamais dans le dépôt ni la CI (ADR 017) ; vos paquets se construisent avec `--no-token` |
| Adresses publiques (doc, maquette, Mailpit, écrans des VM) | `*.tdesk.dev.sonadresse.com`, derrière Authelia | `docs/acces-et-outils.md` est l'aide-mémoire du mainteneur |
| Réseau `dev-hub_default`, montage de `twake-drive-ng` | `infra/stack/compose.dev-hub.yml` | ajouté automatiquement par `bin/stack` seulement s'il existe |
| Instances `win`, `winui`, `large` et mesures associées | `bin/stack reset win|winui|large`, `tests/core/bench_large.py`, `tests/perf/` | utilisables chez vous, mais pensées pour les VM et les mesures du serveur |
| Boutons « comptes de test » de l'assistant | `app/src/renderer/views/Wizard.tsx` (masqués) | pointent vers les instances du mainteneur |
| Autotest `e2e-temoin` de la CI | `tests/e2e/temoin/main.cjs` | sonde `alice` du serveur du mainteneur (`TDESK_PROBE_URL` pour une autre) |
| Captures de la stack (`tests/stack/smoke.mjs`) | `~/.local/share/mk-shot` | outil de capture local au serveur |

## 9. Sécurité

Ne signalez **pas** une faille dans un ticket public : suivez [SECURITY.md](SECURITY.md) (signalement privé par
GitHub).

## 10. Licence

Le projet est sous [GNU AGPLv3](LICENSE) (AGPL-3.0-or-later, ADR 013). En proposant une contribution, vous acceptez
qu'elle soit publiée sous cette licence. Les composants tiers livrés avec l'application sont listés dans
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) : tout nouvel élément tiers livré (binaire, police, modèle, image)
doit y être ajouté avec sa licence et sa provenance.
