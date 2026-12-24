# 034 — Plusieurs comptes Twake : un service, un dossier, une partition et un élément du coffre par compte

_Date : 2026-12-24 — Statut : **accepté par Ben le 2026-12-24** (Q1 à Q12 de `points/multi-compte.md` ; barre des fenêtres d'applications : Q13 ouverte). Précise les ADR 015, 018, 024 et 025. Spécification : `specs/multi-compte.md`._

## Contexte
Ben veut brancher plusieurs comptes Twake sur un même poste (personnel et professionnel, plusieurs espaces). Jusqu'ici
tout suppose un compte : un élément du coffre (et `account save` efface ceux des autres espaces, ADR 015), une unité
`twake-sync.service`, une base, un dossier, une partition `persist:twake-apps` (ADR 018, 025). Le binaire du service,
lui, est déjà paramétré par ses dossiers de données et de cache et par la source de son compte.

## Décision proposée
- **Un processus de service par compte** (Linux : `twake-sync`, Windows : `twake-vfs.exe`), chacun avec ses dossiers
  de données et de cache, son API locale (socket ou tube), son dossier Twake Drive et son compte dans le coffre.
  L'interface reste une seule application qui parle à tous les services.
- **Identifiant du compte** = hôte de l'espace en minuscules (`ben.twake.app`). Données dans
  `~/.local/share/twake-desktop/accounts/<id>/`, cache dans `~/.cache/twake-desktop/accounts/<id>/`. Le compte d'une
  installation antérieure garde ses chemins actuels (aucune donnée déplacée).
- **Coffre** : un élément par compte, même schéma. Linux : trouvé par l'attribut `instance` (déjà présent) ; Windows :
  `twake-desktop-ng/account/<id>` (le `twake-desktop-ng/account` d'une installation antérieure reste à son compte).
  Option `--instance` / `TWAKE_INSTANCE` du service et de `account …` ; `save` ne touche plus aux autres comptes ;
  sans `--instance` et avec plusieurs comptes, le service refuse au lieu de choisir.
- **Linux** : unité modèle `twake-sync@<id>.service` (fichier d'environnement par compte) ; une installation antérieure
  passe de `twake-sync.service` à `twake-sync@<id>.service` au premier démarrage, sans autre changement.
- **Fenêtres d'applications** : une partition par compte (`persist:twake-apps` conservée pour le compte existant,
  `persist:twake-apps-<id>` pour les autres) ; codes de session (ADR 025) faits avec le jeton du compte de la fenêtre.
- **Éditeur Office** : le compte d'un document est celui du dossier Twake Drive qui le contient.
- **Identité visible** : un libellé et une couleur par compte, partout où il faut distinguer les comptes (maquette `multi-compte.html`, Q14).

## Windows (à réaliser par le chantier `windows`, qui possède `twake-vfs-windows` et la VM)
Ce que le service Windows devra faire pour suivre ce modèle (rien n'est changé ici dans `twake-vfs-windows`) :
- **Arguments** : accepter `--instance <url>` (compte du Gestionnaire d'identifiants `twake-desktop-ng/account/<id>`,
  repli sur `twake-desktop-ng/account` si son `UserName` est cette instance), `--data-dir` et `--root` par compte ;
  `account save|show|delete|refresh` avec `--instance` n'agissent que sur l'identifiant de ce compte.
- **Racine Cloud Files par compte** : identifiant de racine `TwakeDesktopNG!<SID>!<id>` (celui d'une installation
  antérieure inchangé), nom affiché « Twake Drive - <libellé> », une entrée par compte dans le volet de navigation de
  l'Explorateur ; enregistrement et désenregistrement par compte (`--root` et `--instance`), sans toucher aux autres.
- **Une instance par compte** : mutex nommé `TwakeDesktopNG.Sync.<SID>.<id>` (au lieu d'un par session) ; tube
  `\\.\pipe\twake-desktop-ng.<SID>.<id>.<pid>` créé avec `FILE_FLAG_FIRST_PIPE_INSTANCE`, nom écrit dans
  `%LOCALAPPDATA%\TwakeDesktop\accounts\<id>\twake-sync.pipe` (lisible par l'utilisateur seul) ; le compte antérieur
  garde `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe`.
- **Démarrage** : une valeur `Run` par compte (`TwakeDesktopNG.Sync.<id>`), écrite et supprimée par l'interface ; la
  valeur `TwakeDesktopNG.Sync` d'une installation antérieure est remplacée par celle de son compte au premier démarrage.
- **Installateur** : avant de remplacer les fichiers, arrêter **tous** les `twake-vfs.exe` de l'utilisateur (déjà le
  cas : par nom d'image) ; la désinstallation supprime toutes les valeurs `TwakeDesktopNG.Sync*` et désenregistre toutes
  les racines `TwakeDesktopNG!<SID>!*`.
- **`status`** : renvoyer `instance` et `root` pour que l'interface vérifie qu'elle parle au bon service.

## Options écartées
- **Un service multi-comptes** (un processus, plusieurs moteurs) : réécriture de `main.rs`, `rpc.rs` (un compte par
  méthode), du temps réel et du montage ; un blocage FUSE ou un plantage emporterait tous les comptes ; aucun gain
  mesurable pour quelques comptes (environ 30 Mo par service au repos).
- **Déplacer les données du compte existant** sous `accounts/<id>/` : risque de perte pendant une mise à jour, sans
  bénéfice visible.
- **Une partition commune** à tous les comptes : la session web d'un espace serait envoyée à l'autre (même domaine
  parent `twake.app`), connexion au mauvais compte.
- **Un identifiant aléatoire** de compte : illisible dans les unités, les dossiers et les journaux ; l'hôte est unique
  sur le poste.

## Conséquences
- Un processus, une socket, un montage FUSE et une connexion temps réel par compte.
- Les vues agrègent : icône de la barre système (état le plus important), activité fusionnée étiquetée, lanceur qui
  interroge tous les services.
- L'extension Nautilus trouve la socket d'un dossier dans `~/.local/share/twake-desktop/mounts.json`.
- Le paquet Linux livre l'unité modèle ; `twake-sync.service` reste livrée une version de plus.
