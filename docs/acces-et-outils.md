# Accès et outils (aide-mémoire)

_Mise à jour : 2026-12-24. Aide-mémoire **du mainteneur** (serveur, VM, sites derrière Authelia) ; pour contribuer
ailleurs, voir `CONTRIBUTING.md`. Le dépôt est public : **aucun mot de passe ici**, seulement la commande qui
l'affiche, à lancer sur le serveur dans `~/dev/twake-desktop` (ou à demander à Claude). Les secrets sont
dans `~/.config/tdesk/` (hors dépôt)._

## Sites web (derrière Authelia, TOTP, sauf mention)

| Adresse | Contenu |
|---|---|
| https://dev.sonadresse.com | Page d'accueil de tous les services |
| https://vms.tdesk.dev.sonadresse.com | **Tableau de bord des VM** : état, réservations, captures, boutons d'action |
| https://docs.tdesk.dev.sonadresse.com | Cette documentation |
| https://maquette.tdesk.dev.sonadresse.com | Maquette (`?os=win\|mac\|linux`) |
| https://builds.tdesk.dev.sonadresse.com | Paquets de test (deb, rpm, AppImage, installateur Windows) |
| https://mail.tdesk.dev.sonadresse.com | Mailpit : courriels envoyés par la stack de test (invitations, codes) |
| https://ubuntu.tdesk.dev.sonadresse.com | Écran de la VM Ubuntu 24.04 dans le navigateur |
| https://fedora.tdesk.dev.sonadresse.com | Écran de la VM Fedora |
| https://windows.tdesk.dev.sonadresse.com | Écran de la VM Windows 11 |
| https://`<instance>`.cozy.tdesk.dev.sonadresse.com | Espaces Twake de test, **hors SSO** (mot de passe de l'instance) |
| https://updates.tdesk.dev.sonadresse.com | Flux de mise à jour, lu par l'application seulement (jeton) |

## Espaces Twake de test (stack `bin/stack`)

| Instance | Usage |
|---|---|
| `alice`, `bob`, `claire` | Synchro, partages et drives partagés (jeux `small`, `sharing`) ; `claire` : tests Office |
| `ui` | Application dans la VM Ubuntu (parcours utilisateurs) et tests de l'interface |
| `winui` | Application installée dans la VM Windows |
| `mac` | Portage macOS (Michel-Marie Maudet, contributeur extérieur) : l'application Mac contre un espace hébergé ; Notes et Store installés, jeu `small` ; mot de passe transmis par Ben en privé |
| `perso`, `pro` | Chantier multi-compte : deux comptes sur un même poste (`bin/stack reset multi`) |
| `win` | Tests du VFS Windows |
| `large` | Mesures, 100 000 éléments |
| `edge` | Cas particuliers de synchro (`ONLY=edge tests/core/run.sh`), vide, réservée à cette suite |
| `apps` | Chantier « apps-hors-ligne » : Notes, Contacts, Photos, Pass, Store installés, jeu `small` |

- Adresses et mots de passe : `bin/stack passwords`.
- État, journaux : `bin/stack ps`, `bin/stack logs [stack|couchdb|onlyoffice|mailpit]`.
- Remise à zéro : `bin/stack reset [small|sharing|large|ui|win|winui|mac|edge|apps|search|multi]` (détruit les données de ces instances).

## Machines virtuelles

| VM | Écran web | SSH (serveur) | RDP (serveur) | Identifiant |
|---|---|---|---|---|
| Ubuntu 24.04 | ubuntu.tdesk… | `bin/vm ssh ubuntu` (port 8230) | 8231 | `tdesk` |
| Fedora 45 | fedora.tdesk… | `bin/vm ssh fedora` (8232) | 8233 | `tdesk` |
| Windows 11 (évaluation) | windows.tdesk… | `bin/vm-windows ssh` (8236) | 8234 | `tdesk` |

### Tableau de bord des VM

- https://vms.tdesk.dev.sonadresse.com (lien sur la page d'accueil du hub). Pour chaque VM : conteneur en marche ou non, SSH, plateforme Twake coupée ou non, carte réseau, version installée de Twake Desktop NG, application et service lancés, session Windows, réservation (qui, depuis, dernier renouvellement, périmée), capture récente et lien vers l'écran web, dernières actions avec leur journal.
- Boutons : réserver pour moi / libérer / forcer la libération ; couper Twake / rétablir ; débrancher / rebrancher la carte réseau ; déverrouiller la session Windows ; redémarrer l'application ; déployer la dernière version (Linux : dernier paquet construit ; Windows : dernière CI verte de `main`, sans assistant) ; démarrer en gardant l'état / arrêter ; capture. Les actions longues ou destructrices demandent confirmation ; sur une VM réservée par un chantier : « réservée par X depuis … : forcer ? » (forcer = agir une fois sans lui prendre la réservation).
- Toi seul peux agir (les autres comptes du groupe `tdesk` le voient en lecture seule). Conception, sécurité, installation : `infra/vm-dashboard/README.md` ; `bin/vm-dashboard status` sur le serveur.

### Réservations (rappel, détail dans `organisation.md` § 3)

- Une VM réservée par un chantier est refusée aux autres par tous les scripts (`bin/vm`, `bin/vm-windows`, `bin/deploy-*`, tests Windows) ; l'appelant est `TDESK_STREAM`, ou le chantier du worktree. 2 h sans renouvellement = réservation périmée, reprenable. `bin/stream vm status` ou le tableau de bord disent qui tient quoi.
- **Ton RDP et les chantiers** : sous Linux, le RDP partage le bureau de la session `tdesk` (ce que tu fais se voit et peut gêner un test d'interface en cours, mais rien ne casse). Sous **Windows**, ouvrir une connexion RDP **détache la session de l'écran de la VM** ; à la fermeture elle reste déconnectée puis verrouillée et les tests d'interface d'un chantier échouent. Les scripts de test la rattachent désormais d'eux-mêmes (`tests/windows/unlock-session.sh`, appelé par `bin/deploy-windows`, `tests/windows/deploy-dev.sh`, `run_tests.py`) ; sinon, bouton « Déverrouiller la session » du tableau de bord ou `bin/vm-windows unlock`. Avant une longue session RDP sur une VM, la réserver pour toi.

### Connexion

- Mot de passe de session des VM : `bin/vm user-password` ; mot de passe RDP des VM Linux :
  `bin/vm rdp-password`.
- RDP depuis ton PC : le plus simple est **Remmina avec son tunnel SSH intégré**, sans tunnel à ouvrir à la main.
  Onglet « Tunnel SSH » : activer, serveur personnalisé `<serveur>:22`, utilisateur `ben`, authentification par agent
  SSH ou clé publique. Onglet « Basique » : serveur `127.0.0.1:8231` (Ubuntu), `127.0.0.1:8233` (Fedora) ou
  `127.0.0.1:8234` (Windows), adresse résolue côté serveur ; utilisateur `tdesk`. Autre possibilité : tunnel manuel
  (`ssh -N -L 3391:127.0.0.1:8231 ben@<serveur>`, puis client RDP sur `localhost:3391`). Remmina ne lit pas
  `~/.ssh/config` : mettre la vraie adresse du serveur. `bin/vm rdp` et `bin/vm-windows rdp` affichent le mode d'emploi.
- VM Linux : le RDP montre **directement le bureau de la session automatique `tdesk`** (partage de bureau GNOME),
  le même que celui des tests de fumée, sans écran de connexion. Ce que tu fais en RDP se voit aussi sur l'écran web.
  Vérification depuis le serveur : `bin/vm rdp-check <vm>` (FreeRDP, captures) ; réappliquer la configuration sur une
  VM en marche : `bin/vm rdp-setup <vm>`.
- **Presse-papiers de l'écran web** (Ubuntu, Fedora) : ouvrir le volet de noVNC (la petite poignée sur le bord
  gauche de l'écran), bouton **Presse-papiers**. Ce que tu colles dans la zone de texte arrive dans le
  presse-papiers de la VM (Ctrl+V dans une application) ; ce que tu copies dans la VM apparaît dans la zone, à
  recopier sur ton PC. Texte seulement (accents compris), pas d'images ni de fichiers ; le contenu venu du
  navigateur n'existe dans la VM que tant que l'écran web est ouvert. Mécanisme : `qemu-vdagent` (QEMU) et
  `spice-vdagent` (VM).
- Ubuntu : le trousseau « login » a un **mot de passe vide** (VM de test seulement, P13 du 2026-12-22) : plus de
  demande de mot de passe du trousseau au redémarrage ; le compte de Twake Desktop NG y reste lisible.
- Fedora : extension GNOME **AppIndicator** installée et activée (icône de Twake Desktop NG dans la barre du
  haut, comme sous Ubuntu).
- Démarrer / arrêter : `bin/vm resume <vm>` (garde l'état), `bin/vm start <vm>` (état neuf), `bin/vm stop <vm>`,
  `bin/vm status` ; Windows : `bin/vm-windows up|stop|status`.
- **Simuler une coupure en gardant l'accès à la VM** : `bin/vm offline <vm> on|off` (`ubuntu`, `fedora`,
  `windows`). Une règle de pare-feu dans la VM bloque seulement la plateforme Twake (les adresses de ce serveur) :
  l'écran web, SSH et RDP continuent de marcher. L'application voit une connexion « sans accès à Twake » (comme un
  Wi-Fi d'hôtel), pas une carte réseau débranchée. Tu peux me demander de le faire depuis Paseo.
- **Débrancher la carte réseau** (coupure totale, détectée tout de suite par le système) : `bin/vm net <vm> down|up`
  (Ubuntu, Fedora). SSH et RDP sont coupés aussi, mais **l'écran web reste utilisable** (il ne passe pas par le
  réseau de la VM).
- **Session Windows déconnectée et verrouillée** (après une connexion RDP fermée : les tests d'interface échouent,
  « accès refusé ») : la rattacher à l'écran de la VM sans mot de passe, par une tâche SYSTEM qui lance
  `tscon <id> /dest:console` : `bin/vm-windows unlock` (état seul : `bin/vm-windows session`), ou le bouton du tableau
  de bord. Fait automatiquement avant les étapes d'interface des scripts de test Windows.
- Installer la dernière version de l'application : `bin/deploy-vms` (Linux), `bin/deploy-windows`.

## Construire, tester, publier

- Paquets Linux : `bin/build linux` ; publication sur le canal de test : `bin/publish linux` (Windows : construit
  par la CI GitHub, publié par `bin/publish windows` ; pour essayer une branche non poussée : `bin/build windows`, puis
  `bin/deploy-windows --version <v> --no-publish [--checks]`). Numéro de version : `aa.MMjj.HHmm` en UTC sans zéros de
  tête (`26.1216.2202`), affiché par `bin/build version`.
- Polices libres de l'éditeur Office hors ligne : `bin/build fonts` (construit au besoin par `bin/build linux|windows`) ;
  x2t : `bin/build x2t`.
- Tests : **`bin/test fast | core | e2e | all | <suite>`** (tableau récapitulatif à la fin ; `bin/test list`), ou une
  suite seule : `pnpm --filter twake-desktop-ng-app test` (interface), `bin/e2e app | app-real | office | temoin`,
  `tests/core/run.sh` (moteur de synchro, `ONLY=<groupe>`, `ONLY=edge` : cas particuliers). Catalogue et matrice des
  risques : `docs/tests/catalogue.md` ; conventions : `docs/tests/conventions.md`.
- CI : https://github.com/Benibur/twake-desktop-ng/actions (7 tâches, détail dans `CONTRIBUTING.md` § 5).

## Comptes du hub (Authelia)

Dans `~/dev/dev-hub` : `bin/dh user-add …`, `bin/dh users`, `bin/dh notifications` (dernier message : lien de
réinitialisation, code TOTP). Voir le README de dev-hub.
