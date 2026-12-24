# Infrastructure de test (Twake Desktop NG)

## Stack Twake de test (`infra/stack/`)
cozy-stack + CouchDB + serveur OnlyOffice + Mailpit + OpenSearch (recherche de fichiers du serveur, réseau interne seulement), en Docker rootless. Sur le serveur du mainteneur, publiés par
[dev-hub](https://dev.sonadresse.com) (`compose.dev-hub.yml`, ajouté par `bin/stack` quand le réseau
`dev-hub_default` existe) :

| Adresse | Rôle | Accès |
|---|---|---|
| `https://alice.cozy.tdesk.dev.sonadresse.com` (et `bob`, `claire`) | instances de test, applications en sous-domaines plats (`alice-drive…`) | hors SSO, mots de passe forts |
| `https://onlyoffice.cozy.tdesk.dev.sonadresse.com` | serveur OnlyOffice | hors SSO, protégé par JWT |
| `https://mail.tdesk.dev.sonadresse.com` | Mailpit (e-mails de la plateforme) | derrière Authelia |

```
bin/stack init              # une fois : secrets dans ~/.config/tdesk/stack.env (hors dépôt)
bin/stack up | down | ps | logs [service]
bin/stack reset [small]     # recrée alice, bob, claire et charge le jeu de données
bin/stack reset win         # instance dédiée win (VM Windows, lot 4) avec le jeu small ; les autres intactes
bin/stack reset ui          # instance dédiée ui (tests de l'interface, lot 6 : assistant OAuth) avec le jeu small
bin/stack reset search      # instance dédiée search : recherche du serveur activée (noms et texte des fichiers), jeu small
bin/stack passwords         # adresses et mots de passe des instances
bin/stack token alice       # client OAuth + jeton pour les tests automatiques (JSON)
bin/stack account ui        # compte complet (secret du client, jeton de rafraîchissement) au format du coffre
bin/stack cli <args…>       # cozy-stack <args…> dans le conteneur (le port admin 6060 n'est jamais publié)
node tests/stack/smoke.mjs <file-id> <dossier>   # connexion, Drive, ouverture d'un docx dans OnlyOffice
bin/stack domain            # suffixe des instances (TDESK_STACK_DOMAIN)
```

Ailleurs que sur ce serveur (2026-12-23) : `TDESK_STACK_DOMAIN=<suffixe>` (retenu dans `stack.env` par `init`)
change le domaine des instances, de l'URL d'OnlyOffice (`cozy.yml`), des jeux de données et des tests ;
`TDESK_STACK_COMPOSE=<fichier>[:<fichier>…]` ajoute des fichiers Compose (exemple : `compose.local.example.yml`,
qui publie la stack sur la boucle locale pour un proxy TLS à soi) ; `TDESK_STACK_DEVHUB=0|1` force l'ajout de
`compose.dev-hub.yml`. Prérequis (nom de domaine générique, certificat reconnu) : `CONTRIBUTING.md` § 7.

## Jeux de données (`infra/datasets/`)
- `small` : l'arborescence de la maquette (Projets/Lancement 2027 avec docx, xlsx, pptx, pdf, images)
  et des cas limites (accents, nom interdit sous Windows, fichier vide, chemin de plus de 260
  caractères). Généré par `generate-small.py` (voir l'en-tête du script), chargé par `small/load.sh`.
- `large` : 100 000 éléments (5 000 dossiers, 95 000 petits fichiers aux noms variés), générés par
  `large/generate.py`, sur une instance dédiée `large.cozy.tdesk…` : `bin/stack reset large` (environ
  22 min, ne touche pas alice, bob ni claire). Mesures : `tests/core/bench_large.py`.
- À venir : `sharing` (dossier partagé et drive partagé entre alice, bob et claire, lot 5).

## Conteneur de test graphique (`infra/e2e/`, `tests/e2e/`)
Image `tdesk-e2e:22.04` (Ubuntu 22.04, la plus ancienne supportée) : Xvfb, openbox, session D-Bus,
observateur StatusNotifierItem minimal (`sni-watcher.py`, pour que l'icône de barre système puisse
s'enregistrer et être vérifiée), gnome-keyring, FUSE 3, iproute2, bibliothèques d'Electron, Node 24.
Lancé avec `/dev/fuse`, `SYS_ADMIN` et `NET_ADMIN` dans le Docker rootless (aucun sudo).

```
bin/e2e build               # construit l'image
bin/e2e temoin [dossier]    # auto-test avec l'application Electron « témoin » (rapport + captures + journaux)
bin/e2e app [dossier]       # interface Electron (app/) : assistant OAuth (instance ui), menu D-Bus, panneau,
                            # préférences, conflits (service simulé) ; captures copiées dans app/screenshots/
bin/e2e app-real [dossier]  # interface + client contre le vrai twake-sync (compilé depuis core/), instance ui
bin/e2e shell               # shell dans le conteneur, session graphique démarrée
```
Dépendances : espace de travail pnpm à la racine (`app/`, `tests/e2e/`), monté entier dans `/repo`. Electron 45
n'a plus de script d'installation : `bin/e2e` lance `node_modules/electron/install.js` si le binaire manque.
Instance dédiée aux tests de l'interface : `bin/stack reset ui` (jeu `small`, ne touche pas les autres).

## Nautilus 46 en conteneur (`infra/nautilus/`, `tests/nautilus/`)
Image `tdesk-nautilus:24.04` (Ubuntu 24.04 : Nautilus 46, `python3-nautilus`, Xvfb, xdotool) : l'extension
Nautilus de l'application contre un vrai montage `twake-sync` de l'instance `ui`, sans toucher la VM partagée.
`tests/nautilus/run.sh` (emblèmes en grille et en liste, menu « Toujours conserver » / « Libérer de l'espace »,
captures dans `/tmp/tdesk-nautilus`). Nautilus tourne en X11 (`GDK_BACKEND=x11`) avec `GSK_RENDERER=cairo`
(sans GL, la fenêtre reste noire).

## VM de test (`infra/vm/`, `bin/vm`, `bin/vm-windows`)
QEMU/KVM dans des conteneurs Docker rootless (`--runtime crun --annotation run.oci.keep_original_groups=1
--device /dev/kvm`, comme AndroidBF). Données dans `~/vm/` (hors dépôt) ; mots de passe et clé SSH dans
`~/.config/tdesk/` (`bin/vm init`).

| VM | Base | Ports (127.0.0.1) | Construction |
|---|---|---|---|
| `ubuntu` | Ubuntu 24.04 (image cloud officielle) + bureau GNOME minimal, en français | SSH 8230, RDP 8231 | `bin/vm build ubuntu` (cloud-init, quelques minutes) |
| `fedora` | Fedora 45 (image cloud officielle) + Fedora Workstation | SSH 8232, RDP 8233 | `bin/vm build fedora` |
| `windows` | Windows 11 Entreprise **évaluation** (90 jours), en français, via `dockur/windows` | RDP 8234, visionneuse web 8235, SSH 8236 | `bin/vm-windows up` (téléchargement chez Microsoft + installation sans intervention, environ 1 h) |

```
bin/vm start ubuntu          # démarre sur un disque différentiel neuf (état propre) ; resume = garder l'état
bin/vm ssh ubuntu [cmd]      # SSH par clé (utilisateur tdesk)
bin/vm screenshot ubuntu f.png   # capture de l'écran (QMP)
bin/vm net ubuntu down|up    # débranche / rebranche la carte réseau (coupure vue par l'OS invité)
bin/vm stop ubuntu ; bin/vm status ; bin/vm rdp
bin/vm-windows up | stop | status | logs | ssh [cmd] | rdp
tests/windows/winps '<PowerShell>'        # PowerShell dans la VM Windows par SSH (script encodé, UTF-8)
tests/windows/shot.sh f.png [dossier]     # capture du bureau de tdesk (tâche planifiée dans sa session)
tests/windows/net.sh down|up              # coupure réseau de la VM Windows (iptables dans son conteneur)
```
Windows : compilation croisée depuis Linux dans `infra/rust-windows` (cible GNU, sans MSVC) ; adaptateur
Cloud Files et ses tests : `core/crates/twake-vfs-windows/README.md`.
- Images de base immuables (`~/vm/base/<vm>.qcow2`), disques différentiels jetables (`~/vm/disks/`) :
  remise à zéro instantanée. Copie sur écriture btrfs désactivée sur `~/vm/disks` et `~/vm/windows`.
- **RDP** : GNOME Remote Desktop en mode « connexion à distance » (système) sur les VM Linux ; RDP natif
  de Windows. Depuis le PC de Ben : tunnel SSH, puis client RDP vers `localhost` (voir `bin/vm rdp`).
  Identifiants : `bin/vm rdp-password` et `bin/vm user-password` (utilisateur `tdesk`).

## Démo des prototypes dans la VM Ubuntu (`tests/demo/install-ubuntu.sh`)
Installe dans la VM Ubuntu (déjà démarrée) : `twake-sync` en service utilisateur, qui monte le Drive
d'alice dans `~/Twake Drive` (signet dans Fichiers), et l'éditeur OnlyOffice local (prototype) comme
application par défaut des docx, xlsx et pptx. Ctrl+S écrit `<nom>-saved.<ext>` à côté du document,
donc envoyé sur Twake. Ne pas faire `bin/vm start ubuntu` ensuite (repart d'un disque neuf) :
utiliser `bin/vm resume ubuntu`.

Lot 6 (intégration) : `tests/demo/install-ubuntu-app.sh` installe l'application Electron (« Twake Desktop NG »
dans les applications), `twake-sync` dans `~/.local/bin` et l'extension Nautilus, et retire le service de démo à
fichier de jeton ; l'assistant de l'application configure ensuite le compte et le service. `tests/demo/vm-flow.sh`
remet à zéro, lance l'application avec un port DevTools et pilote l'assistant depuis l'hôte
(`app/tests/e2e/vm-wizard.mjs`, tunnel SSH sur 127.0.0.1:8245, OAuth réel contre `ui`), puis vérifie coffre,
service, montage et état « à jour ».
## Paquets Linux, versions de test, mise à jour automatique (`infra/build/`, lot 9)
Détail : `docs/environnement/paquets-linux.md`, ADR 017.
```
bin/build linux [--version X.Y.Z] [--no-token]   # deb, rpm, AppImage dans .tdesk-out/packages/<version>/ (conteneur tdesk-build:22.04)
bin/publish linux <version>                      # page https://builds.tdesk… (Authelia) + canal « test » de https://updates.tdesk… (jeton)
bin/publish list | index | report <version>
bin/deploy-vms [--version N] [--update-to M]     # VM ubuntu + fedora (déjà démarrées : bin/vm resume) : installation, tests, captures, mise à jour
tests/packaging/check-feed.sh                    # règles d'accès du flux par la chaîne publique
~/dev/dev-hub/bin/dh updates-token status|rotate|drop-prev|revoke   # jetons du flux (~/.config/dev-hub/tdesk-updates.env)
```
Fichiers publiés dans `~/tdesk-builds/` (hors dépôt) : `site/` (page) et `updates/<canal>/` (flux), montés en
lecture seule dans le Caddy de dev-hub.

