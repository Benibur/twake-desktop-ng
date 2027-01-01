# Spécification — Ouvrir un document dans l'éditeur de Twake Desktop NG depuis une application locale (COM et équivalents)

_Version 0.1 — 2026-12-24 — Statut : proposé, à reprendre par le contributeur qui s'en charge (chantier « interface-com »). Ce document dit **le besoin et le cadre** ; les choix d'implémentation sont à proposer par une PR (ADR si décision structurante)._

## 1. Besoin

Permettre à une **application locale** (logiciel métier, GED, client de messagerie, script, macro Office…) d'**ouvrir un document dans l'éditeur bureautique de Twake Desktop NG** (aujourd'hui OnlyOffice, demain Euro-Office ou ElixirOffice : ADR 026), et d'en suivre la vie (enregistré, fermé), sans passer par l'association de fichiers ni la ligne de commande.

Cas d'usage :
- ouvrir un fichier local (`C:\…\rapport.docx`) ou un fichier du dossier Twake Drive ;
- ouvrir un document Twake par son **identifiant** (même s'il n'est pas sur le poste) ;
- créer un nouveau document (vide ou à partir d'un modèle) à un emplacement donné ;
- être prévenu quand le document est **enregistré** ou **fermé** (pour qu'un logiciel métier reprenne la main) ;
- en option : ouvrir en lecture seule, ou en mode « toujours local ».

## 2. Ce qui existe déjà (à réutiliser)

- **Ouverture par fichier** : `twake-desktop-ng.exe "<chemin>"` ou `--open-file=<chemin>` ; une seule instance de l'application (Windows : `app.requestSingleInstanceLock` ; Linux : notre socket, `app/src/main/instance.ts`, ADR 039 ; dans les deux cas `onSecondInstance` dans `app/src/main/main.ts`, analyse dans `app/src/main/system.ts` `filesToOpen`) ; associations docx/xlsx/pptx par l'installateur (`app/electron-builder.config.cjs`, `app/packaging/windows/installer.nsh`).
- **Éditeur** : `app/src/office/` (`index.ts` = `OfficeManager`, `session.ts` = une fenêtre d'édition, règles « un seul envoyeur » ADR 016, verrou d'édition, journal anti-plantage) ; moteur interchangeable derrière l'interface `OfficeEngine` (`engine.ts`, `registry.ts`, ADR 026). Documentation : `app/README-office.md`.
- **Résolution d'un fichier du Drive** : `item.info` du service (`core/README.md`, JSON-RPC sur tube nommé `\\.\pipe\twake-vfs-<user>` sous Windows, socket Unix sous Linux).

## 3. Proposition

- **Windows : un serveur COM « hors processus »** (LocalServer32) enregistré **par utilisateur** (HKCU\Software\Classes, sans droits administrateur, comme le reste de l'installation : ADR 024), ProgID `TwakeDesktopNG.Editor`, avec une interface **automation (IDispatch)** utilisable depuis VBA, PowerShell, .NET, C++ :
  - `OpenFile(path, options) → documentId`, `OpenTwakeFile(fileId, options) → documentId`, `NewDocument(folderPath, kind, name, template) → documentId`, `Close(documentId)`, `IsOpen(documentId)`, `Version()` ;
  - événements (points de connexion COM) `DocumentSaved(documentId, path)`, `DocumentClosed(documentId)` ;
  - à étudier : serveur COM **dans le processus Electron** (module natif) ou **petit exécutable relais** (Rust `windows-rs`, comme `twake-vfs`) qui transmet à l'application par un **canal local** (tube nommé) — le relais est probablement plus simple et plus robuste (Electron ne gère pas l'activation COM).
- **Un contrat commun indépendant de l'OS** : la même API exposée aussi en **JSON-RPC local** par l'application (`office.open`, `office.new`, `office.close`, `office.subscribe`), sur laquelle s'appuient le relais COM sous Windows, **D-Bus** sous Linux (`app.twake.Desktop.Editor`) et **AppleScript / URL `twake-desktop-ng://`** sous macOS (plus tard).
- **Sécurité** : le canal n'accepte que l'utilisateur courant (ACL du tube, mode 600 du socket) ; seules les actions listées ; aucun jeton exposé ; une ouverture par identifiant Twake passe par le compte connecté de l'application.

## 4. Ce qu'on attend du chantier

- Une PR avec : l'ADR de la conception retenue (relais ou module natif, contrat JSON-RPC), le code, l'enregistrement et le désenregistrement par l'installateur NSIS, des **tests** (unitaires du contrat ; scénario dans la VM Windows ou en CI Windows : un script PowerShell ou VBS qui crée l'objet COM, ouvre un docx, reçoit `DocumentSaved` et `DocumentClosed`), la documentation en français (`app/README-office.md`, guide d'usage pour les intégrateurs avec exemples PowerShell et VBA).
- Hors périmètre v1 : édition pilotée (insérer du texte, macros), impression, conversion.

## 5. Questions ouvertes (à proposer à Ben dans `docs/points/interface-com.md`)

- Relais natif ou serveur COM dans Electron ?
- Faut-il exposer aussi la **conversion** (x2t local : docx ↔ pdf…) par la même interface ?
- Nom et GUID définitifs (CLSID, IID) : à générer une fois et figer.
