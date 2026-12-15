# 017 — Paquets Linux et canal de mise à jour « test » protégé par jeton

_Date : 2026-12-15 — Statut : proposé (lot 9, partie Linux). Précise l'ADR 012 (§ 10 de l'environnement de test). — **Accepté par Ben le 2026-12-15.**_

## Contexte
Il faut des paquets Linux reproductibles (deb, rpm, AppImage, ADR 006) contenant l'interface Electron et le
service `twake-sync`, une page de téléchargement pour Ben et les testeurs, et un flux de mise à jour
automatique lu par l'application installée. La page peut passer par Authelia (navigateur) ; le flux, non :
c'est l'application qui le lit, sans session SSO.

## Décision proposée
- **Identité** : `appId` `app.twake.desktop.ng` (domaine `twake.app` de Linagora à l'envers), nom de paquet et
  exécutable `twake-desktop-ng`, nom affiché « Twake Desktop NG ». Distinct de cozy-desktop
  (« Twake Desktop », `io.cozy.desktop`) : les deux s'installent côte à côte.
- **Build** : `bin/build linux`, dans le conteneur `tdesk-build:22.04` (Ubuntu 22.04, glibc 2.35), sur une copie
  de l'arbre de travail ; electron-builder 26 (deb, rpm, AppImage), Electron déjà téléchargé réutilisé
  (`electronDist`), aucun `node_modules` dans le paquet (tout est empaqueté par esbuild et Vite). AppImage avec
  le runtime statique de type 2 (`toolsets.appimage: 1.0.3`) : monte avec `fusermount3`, pas besoin de
  `libfuse2` (absent d'Ubuntu 24.04).
- **Version** : `0.1.<aaMMjjHHmm UTC>` par défaut (toujours croissante, donc bien ordonnée par dpkg, rpm et
  electron-updater ; le commit est dans `build-info.json`). Pas de suffixe de préversion : le canal est
  désigné explicitement, pas déduit du numéro.
- **Service** : `twake-sync` dans `resources/bin/`, lien `/usr/bin/twake-sync` (deb/rpm) ; unité
  `systemd --user` générique `/usr/lib/systemd/user/twake-sync.service` (aussi dans `resources/systemd/` pour
  l'AppImage), **non activée par le paquet** : l'application l'active après l'assistant. Réglages par un fichier
  d'environnement facultatif (`~/.config/twake-desktop-ng/twake-sync.env` : `TWAKE_MOUNT`, `TWAKE_TOKEN_FILE`…)
  ou un *drop-in* ; la transmission du jeton (trousseau) relève d'une autre branche. Dépendance `fuse3`.
- **Page de téléchargement** `https://builds.tdesk.dev.sonadresse.com` : site statique (`~/tdesk-builds/site`,
  généré par `bin/publish`), derrière Authelia (groupe `tdesk`), comme les autres services du projet.
- **Flux de mise à jour** `https://updates.tdesk.dev.sonadresse.com/<canal>/` (`~/tdesk-builds/updates`), fournisseur
  `generic` d'electron-updater, fichier `<canal>-linux.yml`. **Hors SSO, protégé par un jeton porteur** :
  - **refus par défaut** : Caddy ne sert un fichier que si l'en-tête est exactement
    `Authorization: Bearer <jeton courant>` ou `<jeton précédent>` ; toute autre requête (sans jeton, jeton faux,
    vide, en paramètre d'URL, dans un autre en-tête) reçoit le **même 404** qu'un nom inconnu ; un jeton absent
    ou de moins de 32 caractères ne correspond à rien (fichier de jetons manquant = flux fermé) ;
  - **jetons hors dépôt** : `~/.config/dev-hub/tdesk-updates.env` (600), lu par Caddy en variables
    d'environnement ; 43 caractères aléatoires (`secrets.token_urlsafe(32)`, 256 bits) ; jamais affichés
    (`bin/dh updates-token status` ne montre qu'une empreinte) ; Caddy masque `Authorization` dans ses journaux ;
  - **côté application** (`app/src/main/updater.ts`) : jeton lu, dans l'ordre, dans `TDESK_UPDATE_TOKEN`,
    `<userData>/update-token` (fichier 600, pour un poste configuré à la main), puis `resources/update.json`,
    **embarqué à la construction sur le serveur** (jamais en CI : le dépôt est public). Sans jeton, le module
    reste éteint. Le jeton embarqué ne donne accès qu'à ce que la page de téléchargement (Authelia) donne déjà :
    les mêmes paquets ;
  - **rotation** : `bin/dh updates-token rotate` (nouveau jeton courant, l'ancien reste accepté), publier une
    version (elle embarque le nouveau jeton), laisser les postes se mettre à jour, puis
    `bin/dh updates-token drop-prev`. **Révocation d'urgence** : `bin/dh updates-token revoke` (les postes
    installés ne se mettent plus à jour : réinstallation depuis la page) ;
  - publication **atomique** : installateurs copiés (liens physiques) avant le remplacement du `.yml` ;
    intégrité vérifiée par electron-updater (SHA-512 du `.yml`) ; HTTPS de bout en bout (certificat réel).
- **Mise à jour par type de paquet** : l'AppImage se remplace elle-même (téléchargement en arrière-plan,
  installation à la fermeture ou au clic sur la notification) ; deb et rpm : electron-updater télécharge le
  paquet et l'installe au clic sur la notification (`pkexec`, mot de passe administrateur), sinon installation
  manuelle depuis la page (`apt install ./…deb`, `dnf install ./…rpm`). Un dépôt apt/dnf viendra plus tard.

## Options écartées
- **Flux derrière Authelia** : impossible sans navigateur (TOTP, cookies de session).
- **Authentification HTTP Basic** : équivalente, mais un jeton porteur est ce que propose electron-updater
  (`requestHeaders`) et se compare simplement dans Caddy ; Basic resservira pour un futur dépôt apt/dnf.
- **Un jeton par poste** : meilleure révocation fine, mais il faut un service d'émission et une liste à tenir ;
  disproportionné pour quelques testeurs. Le jeton unique du canal suffit tant que le flux ne donne que des
  paquets déjà diffusés aux mêmes personnes.
- **URL secrète sans en-tête** : finit dans les journaux, l'historique, les captures.
- **Jeton seulement dans un fichier à déposer à la main** : chaque installation demanderait une étape de plus
  à Ben et aux testeurs ; gardé comme option (`update-token`), pas comme défaut.

## Conséquences
- Toute personne ayant accès à la page de téléchargement peut extraire le jeton d'un paquet : c'est accepté (elle a
  déjà les paquets) ; en cas de fuite, `revoke`.
- Les paquets de la CI (publique) n'embarquent pas de jeton et ne se mettent pas à jour seuls.
- Windows et macOS suivront le même flux (`<canal>.yml`, `<canal>-mac.yml`) quand leurs builds signés existeront.
