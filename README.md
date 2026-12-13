# Twake Desktop NG

Application de bureau (Linux, macOS, Windows) pour la plateforme **Twake** :
- tout **Twake Drive** dans l'explorateur de fichiers du système, avec téléchargement à la demande,
  disponibilité hors ligne et synchronisation sans perte (VFS natif par plateforme) ;
- édition des documents Office avec **OnlyOffice**, en local hors ligne et en collaboratif en ligne,
  avec une bascule fluide entre les deux ;
- les **applications Twake** dans des fenêtres dédiées (mode PWA).

> **Statut : phase de conception.** Il n'y a pas encore de code applicatif. Le dépôt contient la
> maquette des interfaces, le dossier d'architecture, l'environnement de test et les décisions
> (ADR). Les documents au statut « proposé » ne sont pas encore validés.

_Twake Desktop NG est une nouvelle application, distincte du « Twake Desktop » actuel
([cozy-desktop](https://github.com/cozy-labs/cozy-desktop))._

## Contenu

| Dossier | Contenu |
|---|---|
| [`maquette/`](maquette/) | Maquette HTML statique des écrans (Windows, macOS, Linux) : ouvrir `maquette/index.html` dans un navigateur |
| [`docs/architecture/`](docs/architecture/) | Dossier d'architecture : [général](docs/architecture/architecture.md), [OnlyOffice](docs/architecture/onlyoffice.md) |
| [`docs/environnement/`](docs/environnement/) | [Environnement de test, build et déploiement](docs/environnement/environnement-de-test.md) |
| [`docs/decisions/`](docs/decisions/) | Décisions d'architecture (ADR) |
| [`docs/journal.md`](docs/journal.md) | Journal du projet : décisions, impasses, questions ouvertes |
| [`docs/todo.md`](docs/todo.md) | Points prévus pour plus tard |

## Choix principaux

- Service de synchronisation séparé de l'interface, **cœur en Rust** partagé par les trois OS (ADR 001).
- VFS : **Cloud Files API** (Windows), **File Provider** (macOS), **FUSE 3** (Linux) (ADR 002).
- Base locale **SQLite** avec la sémantique de révisions de CouchDB (ADR 003).
- Interface **Electron + React + cozy-ui** (ADR 005).
- OS supportés : Windows 11, macOS 13 et suivants, Ubuntu 22.04 / 24.04 / 26.04, Debian 12 / 13, Fedora (ADR 006).

La documentation est en français.

## Licence

[GNU AGPLv3](LICENSE).
