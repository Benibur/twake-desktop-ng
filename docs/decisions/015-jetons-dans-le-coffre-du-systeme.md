# 015 — Jetons OAuth : un seul compte dans le coffre du système, partagé par l'interface et le service

_Date : 2026-12-15 — Statut : proposé (intégration du lot 6, branche de travail) — **Accepté par Ben le 2026-12-15.**_

## Contexte
L'assistant de l'interface (Electron) obtient les jetons OAuth ; le service `twake-sync` les lisait dans un
fichier (`--token-file`). Il fallait les transmettre au service sans fichier en clair, les rafraîchir (jeton
d'accès Twake : 7 jours) et ne garder qu'un format (architecture § 2.3 : « jamais en clair sur le disque »).

## Décision proposée (option A)
- **Le compte vit dans le coffre du système**, un seul élément, un seul schéma JSON (`instance`, `client_id`,
  `client_secret`, `registration_access_token`, `access_token`, `refresh_token`, `scope`, `updated_at`) :
  - Linux : Secret Service (gnome-keyring, KWallet, KeePassXC), collection par défaut, attributs
    `application=twake-desktop-ng`, `kind=oauth-account`, `xdg:schema=org.twake.DesktopNG.Account` ;
  - Windows : Gestionnaire d'identifiants, identifiant générique `twake-desktop-ng/account` (compilé pour
    `x86_64-pc-windows-gnu`, pas encore essayé dans la VM) ;
  - fichier JSON (`--token-file`) pour les tests et les outils.
- **Une seule implémentation**, en Rust (`twake-core::secrets`) : l'interface écrit et lit le compte par
  `twake-sync account save | show --secrets | delete` (processus fils, JSON sur l'entrée standard). Plus de
  fichier chiffré par `safeStorage` côté interface.
- **Le service rafraîchit** : sur un 401 (ou un 400 « Expired token » / « Invalid JWT token » de
  cozy-stack), `refresh_token` → nouveau jeton réécrit dans le coffre ; si l'interface a enregistré un autre
  jeton entre-temps (nouvelle autorisation), il est repris sans rafraîchir. Refus du serveur → état `error`,
  `error_kind: auth_expired` → bandeau « Reconnecter… » dans l'interface.

## Options écartées
- **B, méthode `account.set` sur le socket** : le service devrait conserver les jetons lui-même (donc un
  coffre quand même) et ne pourrait pas démarrer avant l'interface (session sans interface ouverte).
- **Coffre écrit par l'interface en TypeScript** (D-Bus Secret Service, Credential Manager par module natif) :
  deux implémentations du même schéma, un module natif de plus sous Windows.
- **Lire le blob `safeStorage` d'Electron depuis Rust** : format interne de Chromium (clé dans le trousseau,
  AES), fragile d'une version à l'autre.

## Conséquences
- Le service démarre sans l'interface (unité `systemd --user` activée par l'application), tant que le
  coffre est déverrouillé : à l'ouverture d'une session par mot de passe, gnome-keyring l'est.
- Sans trousseau « login » (connexion automatique), aucune collection par défaut : `account save` demande sa
  création (fenêtre de gnome-keyring). Le service n'utilise jamais la collection « session » (en mémoire).
- Un seul compte par session utilisateur (multi-comptes : à revoir avec la question ouverte de la maquette).

## Note du 2026-12-22 (ADR 025)
- La portée du jeton passe à `*` (connexion automatique des applications Twake par codes de session, ADR 025) :
  le compte du coffre donne désormais accès à tout l'espace. Le schéma ne change pas (`scope` vaut `*`).
- Réautorisation d'une installation antérieure : même client, nouveaux jetons écrits par `account save` ; le service
  reprend le jeton du coffre à son prochain refus (règle ci-dessus), l'ancien jeton reste valable entre-temps.
- Le jeton ne sort toujours pas du processus principal : les pages et le navigateur ne reçoivent qu'un code de session
  à usage unique.

## Note du 2026-12-25 (macOS, ADR 037)
- **Coffre** : Trousseau « session », un élément par compte, même schéma JSON, écrit et lu par `twake-vfs-macos account …` (même code, `twake-core::secrets`). L'extension du Finder et le superviseur n'y touchent pas.
- **Pourquoi pas le Trousseau « protection des données »** (celui des applications iOS) : il exige un droit que seul un profil de provisionnement Apple donne. Sans lui, macOS refuse (-34018, essayé). Un groupe d'accès partagé n'apporterait rien ici : un seul programme lit le compte.
- **Ce que macOS garantit** (essayé avec un service signé) : un autre programme ne peut pas lire l'élément. Il peut l'écraser ou l'effacer, sans fenêtre ; le service le signale alors, et se reconnecter répare.
- **Ce que macOS ne garantit pas** : tout programme de la session peut lancer notre service signé et lui demander le compte (`account show --secrets`). Même niveau que Linux et Windows aujourd'hui ; le durcissement est une condition de la diffusion publique, sur les trois systèmes (`points/macos.md` Q5, `todo.md`).
