# Twake Desktop NG

> **English summary.** Twake Desktop NG is a desktop client (Linux, Windows; macOS in progress) for the
> [Twake Workplace](https://twake.app) platform (built on [Cozy](https://github.com/linagora/cozy-stack)): the whole
> Twake Drive in the OS file explorer (virtual file system, on-demand download, offline cache, sync with conflict
> handling), OnlyOffice editing (collaborative online, local offline), and Twake apps in their own windows. Sync
> service in Rust (`core/`), UI in Electron + React (`app/`). Work in progress, not released. Licence: AGPLv3.
> **Documentation and discussions are in French**; code, comments and commit messages are in English, and issues
> or pull requests in English are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) ("Démarrage rapide").

Application de bureau (Linux, Windows ; macOS en cours) pour la plateforme **Twake** :
- tout **Twake Drive** dans l'explorateur de fichiers du système, avec téléchargement à la demande,
  disponibilité hors ligne et synchronisation sans perte (VFS natif par plateforme) ;
- édition des documents Office avec **OnlyOffice**, en collaboratif en ligne et en local hors ligne,
  avec une bascule fluide entre les deux ;
- les **applications Twake** dans des fenêtres dédiées (mode PWA), dont Drive utilisable hors ligne.

_Twake Desktop NG est une nouvelle application, distincte du « Twake Desktop » actuel
([cozy-desktop](https://github.com/cozy-labs/cozy-desktop))._

## Statut

**Prototype avancé, pas de version publique.** Les lots 1 à 9 du
[plan de réalisation](docs/plan/plan-de-realisation.md) ont une première version : moteur de synchronisation (Linux
FUSE, Windows Cloud Files), interface Electron, éditeur Office intégré, applications en fenêtres, paquets Linux et
installateur Windows de test. Le lot 10, macOS, a une première version : Twake Drive dans le Finder, sans l'éditeur
Office ([`macos/`](macos/README.md)). La signature et la diffusion publique sont reportées. Les documents au statut
« proposé » ne sont pas encore validés par le responsable du projet ; le [journal](docs/journal.md) dit où on en est.

## Architecture en un schéma

```mermaid
flowchart LR
  subgraph poste["Poste de l'utilisateur"]
    ui["Interface Electron + React<br/>(app/) : assistant, barre système,<br/>préférences, conflits, lanceur"]
    office["Éditeur OnlyOffice intégré<br/>en ligne / hors ligne (x2t-wasm)"]
    apps["Applications Twake<br/>en fenêtres (Drive hors ligne)"]
    sync["Service twake-sync (Rust, core/)<br/>moteur de synchro, SQLite, cache"]
    vfs["VFS du système<br/>FUSE 3 (Linux) · Cloud Files (Windows)<br/>File Provider (macOS)"]
    explorer["Explorateur de fichiers"]
  end
  stack["Espace Twake<br/>(cozy-stack : fichiers, temps réel,<br/>OAuth, OnlyOffice)"]
  ui <-- "JSON-RPC 2.0<br/>socket Unix / tube nommé" --> sync
  office <--> sync
  apps <--> sync
  explorer <--> vfs <--> sync
  sync <-- "HTTPS + WebSocket" --> stack
  office <-- "en ligne" --> stack
  apps <--> stack
```

Détails : [dossier d'architecture](docs/architecture/architecture.md),
[OnlyOffice](docs/architecture/onlyoffice.md), [applications PWA](docs/architecture/applications-pwa.md),
[décisions (ADR)](docs/decisions/).

## Organisation du dépôt

| Dossier | Contenu |
|---|---|
| [`core/`](core/README.md) | Cœur Rust : `twake-core` (client de l'API, base SQLite, planificateur, montage FUSE), `twake-service` (moteur et API locale), `twake-sync` (service et CLI Linux), `twake-vfs-windows` (Cloud Files), `twake-vfs-macos` (service macOS) |
| [`macos/`](macos/README.md) | Extension File Provider et superviseur (Swift), application d'essai |
| [`app/`](app/README.md) | Interface Electron 45 + React + cozy-ui, service simulé pour le développement, éditeur Office ([README-office](app/README-office.md)) |
| [`tests/`](docs/tests/catalogue.md) | Tests d'intégration du moteur contre une stack (`tests/core`), e2e (`tests/e2e`), VM, paquets, mesures |
| [`infra/`](infra/README.md) | Images Docker (build Rust, conteneur de test graphique, paquets, x2t, polices), stack Twake de test, jeux de données, VM |
| [`bin/`](bin/) | Scripts : `test`, `e2e`, `stack`, `build` ; réservés au mainteneur : `vm`, `vm-windows`, `deploy-*`, `publish` |
| [`docs/`](docs/) | Documentation (en français), ADR, journal ; lisible aussi avec la visionneuse `docs/index.html` |
| [`maquette/`](maquette/) | Maquette HTML statique des écrans (ouvrir `maquette/index.html`) |
| [`prototypes/`](prototypes/README.md) | Prototypes historiques (lot 3), gardés pour référence, plus maintenus |

## Démarrage rapide

Prérequis : Linux x86-64 (le développement se fait sous Debian/Ubuntu), **Node 24** (version dans
[`.nvmrc`](.nvmrc), par exemple avec fnm ou nvm), **pnpm 12** (`packageManager` du `package.json`, par corepack),
**Docker** (le Rust se compile et les tests tournent dans des conteneurs : rien d'autre à installer), et pour lancer
la vraie synchronisation sur votre poste : **FUSE 3** (`fuse3`) et glibc 2.35 ou plus récente.

```sh
pnpm install --frozen-lockfile       # espace de travail pnpm : app/, tests/e2e/
bin/test fast                        # lint, Rust (fmt, clippy, tests), appli (tsc, Vitest) ; ~5 min la 1re fois
```

### L'interface avec le service simulé (aucun compte Twake nécessaire)

```sh
cd app
node node_modules/electron/install.js            # binaire Electron (une fois)
pnpm build
pnpm start -- --service=mock:conflict            # scénarios : up_to_date, syncing, offline, conflict, error, paused
```

Tests de bout en bout de l'interface contre le service simulé, dans le conteneur graphique (Xvfb, D-Bus) :

```sh
bin/e2e build                                     # image tdesk-e2e:22.04 (une fois)
ONLY=tray,panel,prefs,conflicts bin/e2e app       # comme la CI ; captures dans app/screenshots/
```

### Avec un vrai espace Twake

```sh
docker build -t tdesk-rust:22.04 infra/rust
docker run --rm -v "$PWD:/repo" -w /repo/core tdesk-rust:22.04 cargo build --release -p twake-sync
cd app && pnpm build && pnpm start -- --sync-bin=../core/target/release/twake-sync
```

L'assistant demande l'adresse de votre espace (par exemple `prenom.twake.app`, ou votre propre cozy-stack), ouvre
l'autorisation OAuth, puis monte le Drive dans `~/Twake Drive`. **Attention** : c'est un prototype ; utilisez un
compte de test, pas des données auxquelles vous tenez. Les suites `bin/test core` et la plupart de `bin/test e2e`
demandent une stack de test à vous : voir [CONTRIBUTING.md](CONTRIBUTING.md#stack-de-test-sur-votre-machine).

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) : contribuer, tests, CI, ce qui est réservé au mainteneur.
- [Conventions de test](docs/tests/conventions.md) et [catalogue des tests](docs/tests/catalogue.md).
- [Environnement de test, build et déploiement](docs/environnement/environnement-de-test.md).
- [Décisions d'architecture (ADR)](docs/decisions/), [journal du projet](docs/journal.md).
- Sécurité : [SECURITY.md](SECURITY.md). Composants tiers : [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Licence

[GNU AGPLv3](LICENSE) (ADR 013). Les composants tiers livrés avec l'application (convertisseur ONLYOFFICE x2t,
polices libres, modèles de documents vides) sont listés dans [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
« Twake » et « ONLYOFFICE » sont des marques de leurs détenteurs ; ce projet n'en revendique aucun droit.
