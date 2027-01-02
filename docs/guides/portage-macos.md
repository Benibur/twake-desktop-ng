# Guide — Développer la version macOS (lot 10)

_Version 0.3 — 2026-12-26 (0.2 : 2026-12-24, après le prototype). Pour un contributeur qui travaille sur le lot 10. La conception est dans l'ADR 037 (accepté le 2026-12-30) ; ce guide dit par où commencer, comment construire et quoi vérifier._

## 1. Ce qui est décidé

- **VFS : extension File Provider « répliquée »** (`NSFileProviderReplicatedExtension`, ADR 002). macOS gère les fichiers fantômes, le téléchargement à la demande et les états.
- **Le moteur de synchro est la bibliothèque Rust `twake-core`**, partagée par les trois OS (ADR 001, 003).
- **ADR 037 (accepté par Ben le 2026-12-30)** : un service permanent par compte fait la synchro, comme sous Linux ; un superviseur, démarré par macOS avec la session, le tient en marche ; l'extension relaie le Finder. Application et extension parlent au service par le même JSON-RPC (`app/src/service/contract.ts`, `core/README.md`), sur un socket Unix. macOS 15 et suivants, Apple Silicon.
- **Jetons** : Trousseau « session » de macOS, lus par le service seulement (ADR 015, note du 2026-12-25).
- **Panneau** : `Tray` Electron + fenêtre ancrée sous la barre des menus (mode `panel`, déjà utilisé sous Windows ; ADR 004).
- **Signature et notarisation** : Developer ID + notarisation pour toute version diffusée (ADR 011, ADR 012, lot 11).

## 2. À lire avant de commencer

- `macos/README.md` : ce que contient l'application, comment la construire, l'essayer et regarder ce qui se passe, et ce que macOS fait vraiment (Finder, corbeille, autorisations).
- `docs/environnement/paquets-macos.md` : le paquet, son installation, sa mise à jour, et ce qu'il reste à faire avant de le diffuser.
- `core/README.md` (`twake-service`, `twake-vfs-macos`) et `app/README.md` (« Particularités de macOS »).
- `prototypes/macos-file-provider/NOTES.md` : le premier essai, ses mesures et les pièges de macOS.
- `core/crates/twake-vfs-windows/README.md` : l'autre adaptateur, le plus proche pour la limite de place (les fichiers téléchargés sont gardés par le système).
- `docs/environnement/mesures-performances.md` : seuils à tenir (100 000 éléments, première synchro < 60 s, redémarrage < 5 s, 1 000 changements < 30 s, changement du serveur visible < 2 s).

Correspondances File Provider ↔ service :
- `enumerateItems` ↔ liste d'un dossier ; `enumerateChanges` ↔ ce qui a changé depuis un numéro de changement local, suppressions comprises ;
- `fetchContents` ↔ téléchargement à la demande ;
- `createItem` / `modifyItem` ↔ enregistrement local puis file d'envoi ; `deleteItem` ↔ retrait de la corbeille du Mac, jamais une suppression définitive chez Twake ;
- `NSFileProviderItemIdentifier` ↔ numéro de l'élément dans la base du service ;
- « Conserver le téléchargement » ↔ `pin` ; `evictItem` ↔ limite de place.

## 3. Étapes

1. ✅ **Bibliothèque commune** : sortir de `twake-sync` le moteur, l'API locale et la recherche, sans changement sous Linux (Q4 de `points/macos.md`).
2. ✅ **Squelette** : service, superviseur et extension, avec les points que l'ADR 037 voulait prouver.
3. ✅ **Dossier Twake Drive complet** : corbeille, drives partagés, limite de place, épinglage, conflits, plusieurs comptes.
4. ✅ **Branchement de l'application** : gestion du service (`app/src/main/service-macos.ts`), écrans propres au Mac, paquet `.dmg` et `.zip`. C'est la première version de l'ADR 037.
5. **Avant une diffusion** : notarisation et mise à jour automatique, essais sur macOS 15 et 26, question Q5 (qui peut demander les jetons).
6. **Parité** : éditeur Office et « Nouveau document » (ils doivent lire et écrire dans le dossier, voir l'ADR 037), associations de fichiers (`CFBundleDocumentTypes`), badges et actions du Finder, index plein texte.

## 4. Environnement de travail

- **Matériel** : un Mac Apple Silicon avec Xcode, macOS 15 ou plus récent. Le serveur de Ben n'a pas de Mac (ADR 011).
- **Signature** : un certificat « Apple Development » suffit sur le Mac du développeur (vérifié le 2026-12-24 avec une équipe payante ; pas essayé avec un compte gratuit). Une signature locale sans équipe fait tourner l'extension, mais sans conteneur partagé : pas de socket commun avec le service.
- **Première installation** : l'extension s'active à la main, une fois, dans Réglages › Général › Ouverture et extensions › Extensions, ligne « Twake Drive ». L'assistant ouvre cette page.
- **CI** : GitHub Actions fournit des Mac gratuits pour les dépôts publics (`macos-15`, `macos-26`, Apple Silicon) : construire et tester le moteur et l'extension **sans signature** y est possible ; les tests du Finder se font sur un vrai Mac.
- **Stack de test** : un compte sur l'instance de test de Ben (Q1 de `points/macos.md`), ou une stack à soi (`bin/stack`, `CONTRIBUTING.md` § 7).
- **Tests** : `cargo test -p twake-core -p twake-index` tourne tel quel sur macOS. Les scénarios `tests/core` (Python) visent le montage FUSE : leur équivalent passera par le dossier Twake Drive, comme `tests/windows/edge_win.py` l'a fait pour Windows.

## 5. Méthode de travail

`CONTRIBUTING.md` (fork, branche, PR, CI verte, tests, ADR, documentation en français) ; organisation des chantiers : `docs/organisation.md` (pour un contributeur externe : une branche par sujet dans son fork, une PR par étape) ; questions de conception à Ben dans `docs/points/macos.md` (modèle `docs/points/_modele.md`) ; vocabulaire : `GLOSSARY.md`.
