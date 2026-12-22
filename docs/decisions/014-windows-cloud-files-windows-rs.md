# 014 — Windows : Cloud Files par `windows-rs`, compilation croisée GNU, sans identité de paquet

_Date : 2026-12-14 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (prototype du lot 4, `core/crates/twake-vfs-windows`)_

## Contexte
L'ADR 002 retient la Cloud Files API avec la crate `cloud-filter` (expérimentale), repli sur `windows-rs`.
Il fallait aussi un binaire Windows sans accepter la licence des outils MSVC au nom de Ben, et savoir ce qui
exige une identité de paquet (MSIX).

## Décision proposée
- **Liaison directe `windows-rs` 0.62** (Win32 `cldapi` + WinRT `Windows.Storage.Provider`), sans
  `cloud-filter` : une douzaine d'appels suffisent (enregistrement, connexion, création / conversion / mise à
  jour de fichiers fantômes, état synchronisé, épinglage, (dés)hydratation, transfert de données), et on garde
  la main sur les détails qui comptent (identité, drapeaux, ACL des poignées). Couche fine dans `cf.rs`.
- **Compilation croisée depuis Linux, cible `x86_64-pc-windows-gnu`** (mingw-w64, image
  `infra/rust-windows`) : aucune licence Microsoft, binaire autonome. MSVC n'a pas été nécessaire.
- **Enregistrement par `StorageProviderSyncRootManager`** (WinRT) dans un processus non empaqueté : volet de
  navigation, colonne Statut, menu « Toujours conserver / Libérer de l'espace » et états personnalisés
  (`StorageProviderItemProperty`) fonctionnent sans identité de paquet (Windows 11 build 26300).
- **Identité du fichier fantôme = `ino` SQLite** (stable, survit aux renommages et à l'adoption de
  l'identifiant serveur) ; base locale propre à l'adaptateur (`vfs.db`) pour la comparaison à deux sens, sans
  toucher au schéma de `twake-core`.

## Options écartées
- `cloud-filter` : expérimentale, API plus large que le besoin, deux bugs Windows signalés par ses auteurs ;
  rien ne manquait à `windows-rs`.
- Cible MSVC (`xwin` ou VM de build) : demande d'accepter la licence des outils Microsoft ; inutile ici.
- MSIX clairsemé dès le prototype : rien de testé ne l'a exigé (voir le README de la crate pour ce qui
  pourrait l'exiger : fenêtre d'état de l'Explorateur, commandes propres au fournisseur).

## Conséquences
- La CI Windows peut tourner sur Linux (conteneur), la signature Authenticode reste à faire (lot 11).
- À revoir si la chaîne GNU pose problème (débogage, antivirus, dépendances C) : la cible MSVC reste possible.

## Note du 2026-12-22 (P52, moteur Windows revu)
Le choix « identité du fichier fantôme = `ino` SQLite » reste ; il est complété par l'**identifiant de fichier NTFS** :
non comme clé (l'identité Cloud Files la reste), mais dans une **empreinte** (identifiant NTFS, dates de création et
d'écriture, taille) relevée quand l'entrée est vue synchronisée. Un parcours liste les dossiers
(`FileIdBothDirectoryInfo`) et n'ouvre que les entrées dont l'empreinte a changé ; avant de mettre à la corbeille un
élément disparu, son identifiant NTFS est cherché (`OpenFileById`) pour reconnaître un déplacement non signalé. Le
moteur ne regarde plus que les chemins signalés par `ReadDirectoryChangesW` (parcours complet au démarrage, après un
débordement, toutes les 30 min) et applique les changements distants de façon incrémentale. Le journal USN n'a pas
été retenu : il demande l'ouverture du volume (droits d'administrateur pour `FSCTL_QUERY_USN_JOURNAL` sur le volume
système dans le cas général) et ne dit rien de plus que les notifications pour un service qui tourne ; il resterait
utile pour les changements faits service arrêté (aujourd'hui : parcours complet du démarrage, 1,8 s sur 115 000
éléments). Mesures : `docs/environnement/mesures-performances.md` § « Windows : moteur revu ».
