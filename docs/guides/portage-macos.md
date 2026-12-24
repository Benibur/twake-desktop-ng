# Guide — Développer la version macOS (lot 10)

_Version 0.1 — 2026-12-24. Pour un contributeur qui prend le lot 10 en autonomie. Ce guide rassemble ce qui existe, ce qui est décidé et ce qui reste à concevoir ; les décisions nouvelles se proposent par une PR (ADR)._

## 1. Ce qui est décidé

- **VFS : extension File Provider « répliquée »** (`NSFileProviderReplicatedExtension`), **macOS 13 et suivants** (ADR 002, ADR 006 ; détails : `architecture/architecture.md` § 3.3). macOS gère les fichiers fantômes, le téléchargement à la demande et les états ; l'extension, lancée par le système, fait le travail de synchro.
- **Le moteur de synchro est la bibliothèque Rust `twake-core`** (`core/crates/twake-core`), partagée par les trois OS (ADR 001, 003) ; sur macOS elle est **embarquée dans l'extension** (Swift) par des liaisons générées avec **UniFFI** (`architecture.md` § 2, « pourquoi Rust »).
- **Interface** : la même application Electron (`app/`), qui parle au service par le **contrat JSON-RPC** (`app/src/service/contract.ts`, méthodes listées dans `core/README.md`) ; sur macOS le transport prévu est **XPC** (service exposé par l'extension) via un petit module natif Node ; `app/src/service/transport.ts` est déjà prévu pour un autre transport (un socket Unix local reste possible si l'extension en ouvre un : à trancher).
- **Jetons** : Trousseau macOS, groupe d'accès partagé entre l'application et l'extension (ADR 015).
- **Panneau** : `Tray` Electron + fenêtre ancrée sous la barre des menus (mode `panel`, déjà utilisé sous Windows ; ADR 004).
- **Signature et notarisation** : Developer ID + notarisation obligatoires pour une extension (ADR 011, ADR 012, lot 11).

## 2. Modèle à suivre : le portage Windows

Le service Windows (`core/crates/twake-vfs-windows`) est l'exemple le plus proche : un **adaptateur** au-dessus de `twake-core`, qui traduit les événements du système (Cloud Files) en opérations du moteur et expose le même contrat JSON-RPC. À lire avant de commencer :
- `core/crates/twake-vfs-windows/README.md` (architecture, états, limites, tests dans la VM) ;
- `docs/decisions/014-*.md` (Cloud Files par `windows-rs`), `024-*.md` (service, installateur, mise à jour) ;
- `docs/environnement/mesures-performances.md` (seuils à tenir : 100 000 éléments, première synchro < 60 s, redémarrage < 5 s, 1 000 changements < 30 s, changement du serveur visible < 2 s) ;
- ce que l'adaptateur doit exposer pour l'application : `status`, `activity`, `tree.list`, `item.info`, `edit.begin/end`, `cache.keep_fresh`, `ops.retry/revert`, `conflicts.*`, `pin/unpin`, `search.*`… (`core/README.md`).

Correspondances File Provider ↔ moteur : `enumerateItems` / `enumerateChanges` ↔ `tree.list` et le flux de changements de `twake-core` ; `fetchContents` ↔ téléchargement à la demande ; `createItem` / `modifyItem` / `deleteItem` ↔ opérations locales du moteur (file d'opérations, révisions, conflits : `twake-core/src/ops.rs`, `planner.rs`) ; `NSFileProviderItemIdentifier` ↔ identifiant serveur (ADR 003) ; « Toujours conserver » ↔ `pin` ; éviction ↔ `cache.evict`.

## 3. Ce qui reste à concevoir (premières PR attendues)

1. **ADR « macOS : File Provider + twake-core par UniFFI »** : découpage des crates (une crate `twake-ffi` exposant l'API du moteur en UniFFI), cycle de vie (l'extension peut être arrêtée à tout moment par macOS : où tourne la boucle de synchro, comment réveiller le domaine — `NSFileProviderManager.signalEnumerator`), transport application ↔ extension (XPC ou socket), emplacement de la base SQLite (conteneur de groupe d'application).
2. **Squelette** : projet Xcode (application hôte + extension), construction de `twake-core` pour `aarch64-apple-darwin` et `x86_64-apple-darwin` (bibliothèque statique, `cargo` + `lipo`), un domaine qui énumère un dossier et télécharge à la demande.
3. **Branchement de l'application** : `app/src/main` — gestion du service macOS (équivalent de `service.ts` / `service-windows.ts`), transport, paquet `.dmg` / `.app` avec l'extension embarquée (electron-builder `mac`), associations de fichiers (`CFBundleDocumentTypes`).
4. **Parité** : éditeur Office (déjà multiplateforme, à vérifier), applications Twake, lanceur (raccourci ⌥ Espace par défaut, déjà prévu), Office x2t et polices (ressources déjà multiplateformes).

## 4. Environnement de travail

- **Matériel** : un Mac (Apple Silicon conseillé) avec Xcode ; macOS 13+. Le serveur de Ben n'a pas de Mac (ADR 011 : location ou achat reporté).
- **CI** : GitHub Actions fournit des exécuteurs **`macos-latest`** gratuits pour les dépôts publics : construire et tester `twake-core` + l'extension sur macOS dans la CI est possible **sans signature** ; à ajouter à `.github/workflows/ci.yml` comme nouvelle tâche (non bloquante au début).
- **Compte Apple Developer** : nécessaire pour signer l'extension et la tester hors du poste du développeur ; à voir avec Ben (ADR 011). En développement local, la signature « Sign to Run Locally » suffit pour une extension de test.
- **Stack de test** : un espace Twake pour tester. Options : un compte sur l'instance de test de Ben (lui demander), ou une stack à soi (`bin/stack`, domaine réglable par `TDESK_STACK_DOMAIN` : `CONTRIBUTING.md` § 7).
- **Tests** : les tests unitaires de `twake-core` (`cargo test`) tournent tels quels sur macOS ; les scénarios de synchro `tests/core` (Python) visent le service Linux par le montage FUSE : prévoir leur équivalent par l'API File Provider (ou par le dossier `~/Library/CloudStorage/…`), comme on l'a fait pour Windows (`app/tests/e2e/vm-windows.mjs`).

## 5. Méthode de travail

`CONTRIBUTING.md` (fork, branche, PR, CI verte, tests, ADR, documentation en français) ; organisation des chantiers : `docs/organisation.md` (pour un contributeur externe : une branche par sujet dans son fork, une PR par étape) ; questions de conception à Ben dans `docs/points/macos.md` (modèle `docs/points/_modele.md`).
