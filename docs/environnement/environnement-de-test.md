# Twake Desktop NG — environnement de test, build et déploiement

_Version 0.1, 2026-12-13. Statut : **proposé**, en attente de validation par Ben (étape 3)._

Ce document décrit comment passer **d'un commit sur le serveur à une version testée, puis installable
sur chaque OS**, avec le moins possible d'interventions de Ben. Il s'appuie sur ce qui a été
**vérifié sur le serveur** (§ 2) et réutilise ce qui existe déjà (dev-hub, Docs4Twake).

Rappel des décisions déjà prises : Windows 11, macOS 13 et suivants, Ubuntu 22.04, 24.04 et 26.04,
Debian 12 et 13, Fedora ; FUSE obligatoire sous Linux ; cœur Rust, interface Electron en React avec
cozy-ui (ADR 001 à 006).

---

## 1. En bref

| Sujet | Proposition | Intervention de Ben |
|---|---|---|
| Stack Twake de test | cozy-stack + CouchDB + OnlyOffice Document Server en conteneurs rootless, instances `alice`, `bob`, `claire`… sous `*.cozy.tdesk.dev.sonadresse.com` (vrai certificat, joignable par le serveur, les VM et le PC de Ben) | aucune |
| Jeux de données et réinitialisation | script unique `bin/stack reset <jeu>` : recrée les instances et injecte l'arborescence, les fichiers Office, les partages et un drive partagé | aucune |
| Tests autonomes Linux | conteneur de test (Ubuntu 22.04) : Xvfb, gestionnaire de fenêtres, zone de notification, FUSE, Playwright pour Electron, perturbations réseau | aucune |
| VM Windows 11 et Linux | QEMU/KVM **dans des conteneurs Docker rootless** (accès KVM vérifié), images construites automatiquement, remise à zéro instantanée par disques différentiels | licence Windows (§ 7.3) ; accord pour environ 150 Go de disque |
| Pilotage des VM par Claude Code | SSH, agent invité QEMU, captures d'écran par QMP, coupure réseau par QMP | aucune |
| Affichage déporté | **RDP** par tunnel SSH (Windows, et Linux via GNOME Remote Desktop) ; en option, **Guacamole** dans le navigateur derrière dev-hub (Authelia) | installer un client RDP |
| Build | Linux sur le serveur ; Windows et macOS sur une CI avec machines Windows et macOS (GitHub Actions) | créer ou désigner le dépôt et la CI |
| Signature | certificats de test auto-signés pour les VM ; signature réelle pour les versions diffusées | compte Apple Developer, solution de signature Windows (coûts, § 6) |
| macOS | **Mac mini M4 loué** (Scaleway, environ 149 € HT/mois) ou acheté, piloté en SSH, avec des VM macOS jetables (`tart`) | décision et budget (§ 11) |
| Versions de test | page de téléchargement derrière dev-hub ; flux de mise à jour automatique protégé par un jeton | aucune |

**Aucune commande sudo n'est nécessaire** pour ce plan : tout tourne dans le démon Docker rootless de
`ben`. Le seul point d'attention système est l'espace disque (environ 150 Go, § 7.5).

---

## 2. Ce que permet le serveur (vérifié le 2026-12-13)

| Vérification | Résultat |
|---|---|
| Processeur | AMD Ryzen 7 3800X, 8 cœurs / 16 threads, **AMD-V** présent ; virtualisation imbriquée active (`kvm_amd nested=1`) ; machine physique (`systemd-detect-virt` : `none`) |
| Mémoire, disque | 125 Go de RAM (110 Go disponibles) ; `/` en btrfs, 296 Go libres sur 400 Go |
| `/dev/kvm` | groupe `kvm`, dont `ben` est membre. Le shell courant n'a pas le groupe, mais le démon Docker si. **Ouvert avec succès dans un conteneur rootless** lancé avec `--runtime crun --annotation run.oci.keep_original_groups=1 --device /dev/kvm` (méthode de l'ADR 002 d'AndroidBF) |
| FUSE dans un conteneur rootless | **OK** : `--device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor=unconfined`, montage `squashfuse`, lecture puis démontage par `fusermount3` |
| Perturbations réseau dans un conteneur | **OK** avec `--cap-add NET_ADMIN` : `tc netem delay 200ms 20ms loss 20%` (mesuré : 20 % de perte, ~200 ms), perte à 100 %, `ip link set eth0 down` (« Network unreachable »), puis rétablissement |
| Accès d'un conteneur aux noms publics | **OK** en IPv4 : `https://dev.sonadresse.com` répond (302) depuis un conteneur. Pas d'IPv6 dans les conteneurs |
| Copies instantanées | `cp --reflink=always` fonctionne dans `$HOME` (btrfs) |
| Outils présents sur l'hôte | `Xvfb`, `xvfb-run`, `qemu-img`, `dpkg-deb`, `fakeroot`, `socat`, `fusermount3` (setuid). **Absents** : `qemu-system-x86_64`, libvirt, `swtpm`, OVMF, Packer, `tc`, GTK 3. Ils seront fournis par des images de conteneur, pas installés sur l'hôte |
| Images déjà présentes | `cozy/cozy-stack:latest`, `couchdb:3.4`, `caddy:2`, `nginx:1.26`, `d4t-browser` (Chromium + Node) |
| Ports utilisés dans la plage de ben | 8201, 8202, 8210, 8240, 8270, 8280, 8290. Proposition : **8230-8239** pour les consoles des VM (loopback seulement) |

Conséquence importante : **GTK 3 n'est pas installé sur l'hôte**, donc Electron ne peut pas y tourner
directement. Tous les tests graphiques Linux se feront dans un conteneur, ce qui est de toute façon
préférable (reproductible, une image par distribution).

---

## 3. Vue d'ensemble : d'un commit à une version installable

```mermaid
flowchart LR
  Commit["Commit<br/>(serveur)"] --> Unit["Tests unitaires<br/>Rust + TypeScript"]
  Unit --> Integ["Tests d'intégration<br/>service ↔ stack de test"]
  Integ --> E2E["Tests de bout en bout Linux<br/>conteneur Xvfb + FUSE + Playwright"]
  E2E --> BuildL["Build Linux<br/>deb, rpm, AppImage"]
  Commit --> CI["CI Windows et macOS<br/>build + signature"]
  BuildL --> Pub["Dépôt des versions<br/>builds.tdesk (dev-hub)"]
  CI --> Pub
  Pub --> VMs["Déploiement dans les VM<br/>Windows 11, Ubuntu, Fedora…"]
  VMs --> Smoke["Tests de fumée<br/>captures, journaux, analyse par Claude Code"]
  Smoke --> Ben["Livraison à Ben<br/>VM (RDP) ou son PC (mise à jour auto)"]
  Pub --> Mac["Mac de test<br/>(tests de fumée macOS)"]
  Mac --> Ben
```

Claude Code ne livre une version à Ben que si toute la chaîne est au vert. Le rapport de livraison
contient les captures d'écran et les points vérifiés.

---

## 4. Stack Twake locale

### 4.1 Composition
Un projet Docker Compose `tdesk-stack`, rootless, dans `infra/stack/` du dépôt (même organisation que
`~/dev/Docs4Twake/infra/platform`, dont on reprend la configuration de cozy-stack) :

| Service | Image | Rôle |
|---|---|---|
| `couchdb` | `couchdb:3.4` | Base de la plateforme |
| `stack` | `cozy/cozy-stack:latest` (version épinglée par digest) | Plateforme Twake (API, applications web Drive, Paramètres, Accueil…) |
| `onlyoffice` | `onlyoffice/documentserver` (version épinglée) | Édition collaborative, JWT activé (secret partagé avec cozy-stack : `office.default.onlyoffice_inbox_secret` et `outbox_secret`) |
| `mail` | Mailpit | Capture les e-mails de la plateforme (invitations de partage, liens) pour les tests |
| `toxiproxy` | `ghcr.io/shopify/toxiproxy` | Pannes réseau fines entre le client et la stack (§ 5.5) |

Les conteneurs rejoignent le réseau `dev-hub_default`. Le Caddy de dev-hub route :
- `*.cozy.tdesk.dev.sonadresse.com` → `stack:8080`, **hors SSO** (mots de passe forts, ADR 001 de dev-hub) ;
- `onlyoffice.cozy.tdesk.dev.sonadresse.com` → `onlyoffice:80`, hors SSO, protégé par JWT.

Le port d'administration de cozy-stack (6060) n'est **jamais** publié : les scripts l'utilisent par
`docker compose exec stack cozy-stack …`.

### 4.2 Noms et accès
- cozy-stack en sous-domaines « plats » : instance `alice.cozy.tdesk.dev.sonadresse.com`,
  applications `alice-drive.cozy.tdesk…`, `alice-settings.cozy.tdesk…`. Tout est couvert par le
  certificat wildcard `*.cozy.tdesk.dev.sonadresse.com`, déjà émis.
- **Même adresse partout** : depuis les tests sur le serveur, les conteneurs, les VM (accès IPv4 au
  nom public vérifié depuis un conteneur), et le PC de Ben. Aucun tunnel ni autorité de certification
  locale à installer : c'est un vrai certificat Let's Encrypt.
- **Ailleurs que sur ce serveur** (contributeurs, 2026-12-23) : le suffixe se change par `TDESK_STACK_DOMAIN`
  (défaut `cozy.tdesk.dev.sonadresse.com`) ; le réseau de dev-hub et le montage de `twake-drive-ng` sont dans
  `infra/stack/compose.dev-hub.yml`, ajouté seulement si le réseau existe ; il faut alors son propre proxy TLS
  (`infra/stack/compose.local.example.yml`, `CONTRIBUTING.md` § 7).

### 4.3 Instances et jeux de données
`bin/stack` (script du dépôt) :

| Commande | Effet |
|---|---|
| `bin/stack up` / `down` | Démarre ou arrête la stack |
| `bin/stack reset [jeu]` | Supprime les instances de test, les recrée (`cozy-stack instances add … --apps drive,settings,home,store,notes --passphrase <aléatoire>`) et injecte le jeu de données |
| `bin/stack token <instance>` | Crée un client OAuth et un jeton (`cozy-stack instances client-oauth` / `token-oauth`) pour les tests automatiques, sans passer par l'écran de connexion |
| `bin/stack passwords` | Affiche les mots de passe des instances (stockés dans `~/.config/tdesk/stack.env`, hors dépôt) |

Jeux de données (dans `infra/datasets/`, versionnés) :
- **`small`** : environ 50 éléments. Arborescence de la maquette (Administratif, Documents, Projets/Lancement 2027…), fichiers docx, xlsx et pptx générés par script, un PDF, des images, des noms à accents, un nom interdit sous Windows (`a:b.txt`) et un chemin long.
- **`sharing`** : `small` plus trois comptes (`alice`, `bob`, `claire`), un dossier partagé d'`alice` vers `bob` (lecture-écriture) et vers `claire` (lecture seule), et un **drive partagé** (v1). Les invitations sont acceptées automatiquement en lisant Mailpit.
- **`large`** : 100 000 éléments générés, pour les mesures de performance (base locale, extension macOS).

L'injection passe par l'API de la plateforme (comme un client), plus `cozy-stack files import` pour les
gros volumes.

### 4.4 Réinitialisation rapide
- **Recréation** (par défaut) : supprimer puis recréer les instances et réinjecter `small`. Objectif :
  moins d'une minute. Comme on part de zéro, l'état est garanti propre.
- **Instantané** (pour `large`) : stack arrêtée, copie instantanée des volumes CouchDB et fichiers par
  `cp --reflink=always` (btrfs, vérifié), restauration en quelques secondes.
- Chaque campagne de test commence par un `reset`. Les tests d'intégration peuvent aussi créer leur
  propre instance jetable (`test-<id>.cozy.tdesk…`) pour tourner en parallèle.

---

## 5. Tests autonomes de l'application sur le serveur

### 5.1 Pyramide de tests

| Niveau | Quoi | Où | Quand |
|---|---|---|---|
| Unitaires | Rust (`cargo test`) : planificateur, règles de conflit, normalisation des noms, base SQLite. TypeScript (Vitest) : composants de l'interface | conteneur de build | à chaque commit |
| Intégration | Service `twake-sync` (sans interface) contre la vraie stack : synchro initiale, envois, conflits, file hors ligne, drives partagés. Scénarios inspirés de ceux de cozy-desktop | conteneur + stack | à chaque commit |
| Bout en bout Linux | Application complète sous Xvfb : assistant, préférences, panneau d'activité, montage FUSE, opérations sur fichiers avec de vrais outils, perturbations réseau | conteneur graphique | à chaque commit sur la branche principale |
| Fumée dans les VM | Installation silencieuse et scénario court sur Windows 11 et chaque Linux (bureau GNOME réel) | VM | chaque version candidate, chaque nuit |
| Manuel | Ressenti, intégration au bureau réel, macOS | Ben | chaque version livrée |

### 5.2 Le conteneur de test graphique (Linux)
Image `tdesk-e2e` (une variante par distribution supportée, base **Ubuntu 22.04** par défaut) :
- `Xvfb` (écran virtuel 1920×1080), un gestionnaire de fenêtres léger, une session D-Bus et une zone
  de notification StatusNotifierItem (panneau XFCE ou `snixembed`), pour que l'icône de barre système existe ;
- `gnome-keyring` (Secret Service, pour les jetons OAuth) et `libnotify` (notifications) ;
- FUSE 3 (`--device /dev/fuse --cap-add SYS_ADMIN`, vérifié) et `iproute2` avec `tc`
  (`--cap-add NET_ADMIN`, vérifié) ;
- Node, Playwright, LibreOffice en mode headless (pour reproduire les enregistrements « atomiques » des
  suites bureautiques) ;
- en option, `x11vnc` + noVNC, publié derrière dev-hub (`e2e.tdesk.dev.sonadresse.com`, Authelia),
  pour que Ben regarde un test en direct.

**Pilotage de l'interface** : Playwright pour Electron (`_electron.launch`) ouvre l'application,
clique, remplit les formulaires et lit le DOM des fenêtres (assistant, préférences, conflits). Le
**menu natif** de la barre système (Linux) n'est pas dans le DOM : il est testé par D-Bus (`dbusmenu`)
et par capture d'écran.

### 5.3 Captures d'écran et journaux, pour que Claude Code diagnostique seul
- **Captures** : Playwright (`page.screenshot`) pour les fenêtres, `import -window root` pour l'écran
  complet (menus, notifications). Chaque échec de test garde la capture, la trace Playwright (DOM,
  réseau, console) et une vidéo courte.
- **Journaux** : le service et l'interface écrivent des journaux structurés (JSON, une ligne par
  événement, identifiant de corrélation par opération) dans un dossier connu. Les tests les joignent au
  rapport. Un mode « diagnostic » ajoute les requêtes HTTP.
- **Commande de diagnostic** `twake-sync diag` : état de la base, file d'opérations, conflits, états
  VFS. Elle sert aussi dans les VM (§ 8).
- **Rapport** : un fichier Markdown par campagne (résultats, captures, extraits de journaux), lu par
  Claude Code et joint à la livraison. Il peut aussi être publié derrière dev-hub (`reports.tdesk…`).

### 5.4 Tests du VFS Linux (FUSE)
Prérequis vérifiés : `/dev/fuse` accessible, `fusermount3` setuid sur l'hôte, montage FUSE fonctionnel
dans un conteneur rootless. Les tests :
- montage, listage hors ligne (stack coupée), lecture qui déclenche un téléchargement, écriture suivie
  d'un envoi, renommage et déplacement (y compris d'un dossier non téléchargé), suppression (vers la corbeille) ;
- **vrais outils** : `cp`, `mv`, `rsync`, `git clone` dans le Drive, enregistrement par LibreOffice
  (fichier temporaire puis renommage), éditeur qui écrit en place ;
- attributs étendus `user.twake.state` (`getfattr`) pour chaque état ;
- mêmes scénarios sur chaque image de distribution (22.04, 24.04, 26.04, Debian 12 et 13, Fedora).
- Ce que le conteneur ne couvre pas : les **emblèmes de Nautilus** et l'**icône sous GNOME Shell**.
  Ils sont vérifiés dans les VM Linux (§ 8).

### 5.5 Simulation des coupures et des dégradations réseau
Trois outils complémentaires, tous sans sudo :

| Outil | Usage | Vérifié |
|---|---|---|
| `tc netem` dans le conteneur de test | latence, gigue, perte, débit limité, perte totale | oui (§ 2) |
| `ip link set eth0 down/up` dans le conteneur | coupure franche, retour du réseau | oui |
| Toxiproxy entre le client et la stack | pannes au niveau TCP : délai, coupure en plein téléchargement, réponse partielle, réinitialisation | non (image standard) |
| Dans les VM : `set_link` par QMP | carte réseau débranchée ou rebranchée, vue par l'OS invité comme une vraie coupure | à vérifier au lot 1 |

Scénarios types : modification hors ligne puis retour du réseau ; conflit (Ben hors ligne et Alice
modifie par l'API) ; coupure pendant un envoi de 200 Mo ; réseau lent (2 Mbit/s, 300 ms) pendant le
préchargement ; perte de 30 s pendant une édition OnlyOffice (bascule en mode local), puis retour.

---

## 6. Build multi-plateforme et signature

### 6.1 Où se construit quoi

| Cible | Où | Outils | Remarque |
|---|---|---|---|
| Linux x64 (deb, rpm, AppImage) | **sur le serveur**, conteneur Ubuntu 22.04 | `cargo`, `electron-builder` | base la plus ancienne (glibc 2.35), donc compatible avec toutes les distributions supportées |
| Linux arm64 | plus tard, CI | | non demandé en v1 |
| Windows 11 x64 (installateur, paquet MSIX « clairsemé ») | **CI avec machine Windows** ; possible aussi dans la VM Windows du serveur pour itérer | `cargo` (MSVC), `electron-builder`, outils du SDK Windows | le paquet clairsemé et l'extension de l'Explorateur demandent les outils Windows ; la compilation croisée depuis Linux (`cargo-xwin`) peut servir aux tests rapides du service seul |
| macOS (Apple Silicon et Intel, binaire universel) | **CI avec machine macOS**, ou le Mac de test (§ 11) | Xcode (extension File Provider en Swift), `cargo`, `electron-builder`, `codesign`, `notarytool` | impossible sur Linux : Xcode et la signature Apple n'existent que sur macOS |

**CI proposée : GitHub Actions** (le compte `Benibur` est déjà connecté) : machines Windows et macOS
hébergées, artefacts récupérés par le serveur, qui les publie et les déploie dans les VM. Pour un dépôt
privé, les minutes macOS sont facturées (multiplicateur sur le quota). Un exécuteur auto-hébergé sur le
Mac de test supprime ce coût. Alternative : la forge GitLab de Linagora, si c'est la règle pour les
projets de l'entreprise (question ouverte).

### 6.2 Signature et notarisation

| OS | Versions de test (VM, Claude Code) | Versions diffusées (Ben, testeurs, utilisateurs) | Prérequis |
|---|---|---|---|
| **Windows** | certificat **auto-signé**, installé automatiquement comme certificat de confiance dans les VM (suffit aussi pour le paquet MSIX clairsemé) | signature reconnue : **Azure Artifact Signing** (ex-Trusted Signing, abonnement mensuel, signature dans le cloud, utilisable depuis Linux avec `jsign`) ou certificat OV d'une autorité, sur clé matérielle ou HSM en ligne (obligatoire depuis 2023) | entité juridique (Linagora) vérifiée ; l'identité du certificat doit correspondre à celle déclarée dans le paquet MSIX |
| **macOS** | certificat « Apple Development » de l'équipe : il suffit pour l'extension File Provider sur le Mac du développeur, sans Xcode ouvert (vérifié le 2026-12-24) ; une signature locale sans équipe la fait tourner aussi, mais sans conteneur partagé avec le service | Developer ID + **notarisation** (`notarytool`) + agrafage | **Apple Developer Program** (99 USD/an), compte d'organisation (numéro D-U-N-S de Linagora) ou individuel ; certificat Developer ID Application ; profils incluant le groupe d'applications et File Provider ; clé d'API App Store Connect pour la CI |
| **Linux** | aucune | signature GPG des dépôts apt/rpm (quand il y en aura) ; AppImage signable | une clé GPG du projet |

Les secrets de signature restent dans la CI (secrets chiffrés) ou dans `$HOME`, jamais dans `/opt`,
`/srv` ou le dépôt.

---

## 7. Infrastructure de VM sur le serveur

### 7.1 Hyperviseur : QEMU/KVM dans des conteneurs rootless
**Proposé** : chaque VM est un processus **QEMU/KVM** qui tourne dans un conteneur Docker rootless
(image `tdesk-qemu` : Debian, `qemu-system-x86`, `swtpm`, `ovmf`, `passt`), lancé avec
`--runtime crun --annotation run.oci.keep_original_groups=1 --device /dev/kvm` (**accès KVM vérifié**).
Les scripts du dépôt (`bin/vm`) pilotent QEMU par son socket de contrôle **QMP** : démarrage, arrêt,
capture d'écran (`screendump`), carte réseau débranchée ou rebranchée (`set_link`).

**Pourquoi** : aucune installation système, rien de partagé avec d'autres utilisateurs, tout est
reproductible (images de conteneur et scripts versionnés), et c'est la méthode déjà éprouvée sur ce
serveur pour l'émulateur Android (AndroidBF).

**Écartés**
- **libvirt système** (`virt-manager`, `virsh`) : outillage standard, mais paquets et démon à
  installer par sudo, et partagé entre utilisateurs. `qemu:///session` (libvirt sans root) demanderait
  aussi l'installation des paquets.
- **Proxmox** : c'est une distribution complète, incompatible avec ce serveur Debian partagé.
- **VirtualBox, VMware** : modules noyau, sudo, moins scriptables.
- **dockur/windows** (Windows dans Docker, installation automatique) : excellent pour démarrer vite,
  mais le support du mode rootless n'est pas documenté et la maîtrise des instantanés est moindre. À
  garder comme accélérateur pour créer la première image Windows, si l'installation automatique maison
  bloque.

### 7.2 Prérequis matériels (satisfaits)
Virtualisation matérielle AMD-V, `/dev/kvm` utilisable (§ 2), machine physique : **pas besoin de
virtualisation imbriquée** (disponible malgré tout). Ressources prévues : Windows 11 (4 vCPU, 8 Go,
disque de 64 Go alloué à la demande), chaque Linux (2 à 4 vCPU, 4 Go). Trois VM allumées en même
temps, plus la stack (environ 6 Go avec OnlyOffice), plus les conteneurs de test : moins de 30 Go de RAM.

### 7.3 Images de base reproductibles
- **Windows 11** : installation sans intervention à partir de l'ISO officielle, avec un fichier
  `autounattend.xml` versionné. Il prévoit UEFI + Secure Boot (OVMF), une puce TPM 2.0 émulée
  (`swtpm`), les pilotes virtio, un compte de test en ouverture de session automatique, le serveur
  OpenSSH, l'agent invité QEMU et le certificat de test de confiance. La construction est pilotée par
  **Packer** (constructeur QEMU), exécuté dans le conteneur `tdesk-qemu`, ou à défaut par un script.
  **Licence** : Windows 11 Entreprise en **version d'évaluation** (90 jours, gratuite pour tester) ;
  l'image est reconstruite automatiquement chaque trimestre. Ou une licence Linagora (abonnement Visual
  Studio ou licence en volume). **Question pour Ben.**
- **Linux** (Ubuntu 22.04, 24.04 et 26.04 desktop, Fedora Workstation, Debian 12 et 13 GNOME) :
  installation automatique (`autoinstall` pour Ubuntu, kickstart pour Fedora, preseed pour Debian),
  session GNOME ouverte automatiquement, extension AppIndicator selon la distribution, serveur SSH,
  agent invité, GNOME Remote Desktop (RDP) activé.
- Les définitions (Packer, fichiers d'installation, scripts post-installation) sont dans `infra/vm/`
  du dépôt. Une image se reconstruit d'une seule commande : `bin/vm build win11`.

### 7.4 Instantanés : revenir à un état propre avant chaque test
- L'image de base (`base/win11.qcow2`) n'est **jamais modifiée**. Chaque campagne crée un **disque
  différentiel** (`qemu-img create -b base/win11.qcow2 -F qcow2 run/win11.qcow2`, outil présent sur
  l'hôte), supprimé ensuite. Remise à zéro **instantanée**, sans copier 30 Go.
- Des états intermédiaires nommés sont possibles (« application installée et connectée ») : un second
  niveau de disque différentiel.

### 7.5 Disque
**Décision de Ben (2026-12-13)** : VM du serveur réduites à **Windows 11, Ubuntu 24.04 et Fedora** (vrai
bureau : emblèmes, zone de notification, RDP). Les autres distributions (Ubuntu 22.04 et 26.04, Debian 12
et 13) sont testées **en conteneur**. ISO supprimées après la construction des images. Budget : **60 à
70 Go**. Sur le PC de Ben, les installations de test (directes ou dans ses propres VM) suivent le **canal
de mise à jour automatique** (§ 10), sans que Claude Code ait besoin d'y accéder.

Estimation initiale (avant réduction) : image Windows environ 30 Go, cinq images Linux environ 12 Go chacune, ISO environ 15 Go,
image OnlyOffice environ 4 Go, divers environ 20 Go : **environ 130 à 150 Go** dans
`~/vm/` et le stockage Docker de `ben`. Il reste 296 Go sur `/`. Conformément à `/opt/AGENTS.md`,
**Ben doit donner son accord** avant ces écritures (plus de 20 Go). On peut commencer par Windows 11 et
Ubuntu 24.04 seulement (environ 60 Go).

### 7.6 Accès des VM à la stack
Réseau QEMU en mode utilisateur (`passt`) dans le conteneur : la VM sort par l'hôte et joint
`*.cozy.tdesk.dev.sonadresse.com` par son adresse publique, comme n'importe quel poste. Aucune règle
réseau spéciale, aucun DNS local. La dégradation du réseau d'une VM se fait par `tc netem` sur
l'interface du conteneur (vérifié dans un conteneur, § 2), la coupure par QMP `set_link`.

### 7.7 Ports
Seules les consoles des VM sont publiées, sur la boucle locale : `127.0.0.1:8230` (RDP Windows 11),
`8231` (RDP Ubuntu 24.04), `8232` (Ubuntu 22.04), `8233` (Ubuntu 26.04), `8234` (Fedora), `8235`
(Debian), et SSH des VM sur `8236-8239` si nécessaire. Le reste passe par le réseau `dev-hub_default`.

---

## 8. Déploiement automatique et tests de fumée dans les VM

`bin/vm smoke <vm> <version>` (lancé par Claude Code, par la CI après chaque build, ou chaque nuit) :
1. crée un disque différentiel neuf et démarre la VM ; attend l'agent invité et SSH ;
2. copie l'installateur ; **installation silencieuse** : Windows par l'installateur en mode silencieux
   (ou `Add-AppxPackage` pour le paquet MSIX), Linux par `apt install ./…deb` ou `dnf install ./…rpm` ;
3. configure un compte de test : jeton obtenu par `bin/stack token`, déposé dans le fichier de
   configuration de test. L'écran de connexion OAuth est testé à part, dans les tests de bout en bout ;
4. lance l'application dans la session ouverte et déroule le scénario court :
   - le Drive apparaît (Windows : racine de synchronisation enregistrée, entrée du volet de navigation ;
     Linux : montage FUSE, signet) ;
   - ouverture d'un fichier « en ligne seulement », qui se télécharge ;
   - création d'un fichier, retrouvé sur la stack par l'API ;
   - modification par l'API, propagée au poste ;
   - coupure par QMP, modification locale, état « en attente », retour du réseau, envoi ;
   - conflit provoqué, copie de conflit présente ;
5. vérifie les états avec `twake-sync diag` (états Cloud Files sous Windows, `getfattr` sous Linux),
   par SSH et PowerShell ;
6. **captures d'écran par QMP** (`screendump`) aux moments clés : Explorateur ou Nautilus avec les
   icônes d'état, panneau de la barre système, notification de conflit ;
7. rapatrie les journaux du service et de l'interface, le journal d'événements Windows (filtré) ou
   `journalctl --user`, puis éteint la VM et supprime le disque différentiel ;
8. produit un rapport Markdown (étapes, captures, extraits de journaux). **Claude Code l'analyse**,
   corrige et recommence jusqu'au vert, puis le joint à la livraison.

Pour les vérifications visuelles fines (icônes de l'Explorateur, emblèmes de Nautilus), Claude Code
lit les captures. Une version de test peut aussi exposer le port de débogage Electron dans la VM
(boucle locale de la VM, tunnel SSH), pour piloter l'interface avec Playwright comme sous Linux.

---

## 9. Affichage déporté vers le PC de Ben

| | **RDP par tunnel SSH** (recommandé) | **Guacamole derrière dev-hub** (option) | SPICE |
|---|---|---|---|
| Windows 11 | serveur RDP natif de Windows | via RDP | possible |
| Linux | **GNOME Remote Desktop** (RDP natif de GNOME) | via RDP ou VNC | natif à QEMU |
| Client sur le PC | Connexion Bureau à distance (Windows), Remmina (Linux), Windows App (macOS) | **un navigateur** (PC, téléphone) | `remote-viewer` |
| Sécurité | tunnel SSH (`ssh -L 3389:127.0.0.1:8230 ben@serveur`), rien d'exposé | Authelia (SSO + TOTP), puis Guacamole ; aucun port ouvert | tunnel SSH |
| Presse-papiers | oui | oui (texte) | oui |
| Fichiers | lecteur partagé RDP (le disque du PC visible dans la VM) | envoi et téléchargement par le navigateur | dossier partagé |
| Latence | très bonne (serveur OVH à Gravelines, quelques ms à 20 ms depuis la France) | bonne, un peu moins fluide | bonne |
| Résolution | ajustée à la fenêtre | ajustée | ajustée |

**Proposition** : RDP partout, par tunnel SSH, pour le confort ; Guacamole en complément pour un accès
de dépannage depuis n'importe quel navigateur. Guacamole se branche derrière dev-hub, Authelia lui
transmettant l'identité. Le RDP de chaque VM n'écoute que sur la boucle locale du serveur.

> **Mis en place (2026-12-16)** : à la place de Guacamole, l'écran web des VM Linux est **noVNC** sur le VNC de
> QEMU, derrière dev-hub (`ubuntu.tdesk…`, `fedora.tdesk…`). **Presse-papiers texte dans les deux sens** :
> périphérique `qemu-vdagent` (clipboard=on) de QEMU + `spice-vdagent` dans la VM, panneau « Presse-papiers » de
> noVNC (voir `acces-et-outils.md`). Fedora a l'extension GNOME AppIndicator (icône de barre système).

Exemple pour Ben : `ssh -L 3389:127.0.0.1:8230 ben@<serveur>`, puis connexion RDP à `localhost:3389`
avec le compte de test (identifiants dans `~/.config/tdesk/vm.env`, lisibles par Ben).

> **2026-12-17** : les VM Linux sont en **partage de bureau** GNOME (le RDP montre la session automatique `tdesk`),
> pas en connexion à distance, qui ne marchait pas avec la session automatique (complément de l'ADR 010). Côté
> PC, Remmina peut ouvrir le tunnel SSH lui-même (voir `acces-et-outils.md`).

---

## 10. Distribution des versions de test et mise à jour automatique

> **Mise en œuvre Linux (lot 9, 2026-12-15)** : `bin/build linux`, `bin/publish`, `bin/deploy-vms`, flux à jeton
> en place ; voir [Paquets Linux et mises à jour](paquets-linux.md) et l'ADR 017.

- **Page de téléchargement** : `https://builds.tdesk.dev.sonadresse.com` (derrière dev-hub, Authelia),
  avec la liste des versions, leurs notes, les installateurs par OS et le rapport de tests associé.
- **Mise à jour automatique** : `electron-updater` (electron-builder), avec un flux servi par le Caddy
  de dev-hub sur `https://updates.tdesk.dev.sonadresse.com/<canal>/`. Ce flux est lu par l'application,
  pas par un navigateur : il ne peut pas passer par Authelia. Il est donc **hors SSO mais protégé par
  un jeton** envoyé en en-tête (option `requestHeaders` d'electron-updater ; Caddy refuse sans le bon
  jeton). Canaux : `test` (chaque version validée par Claude Code) et, plus tard, `stable`.
- Le service `twake-sync` est livré dans l'application et mis à jour avec elle (arrêt, remplacement,
  redémarrage du service).
- Contraintes par OS :
  - Windows : la mise à jour vérifie la signature de l'éditeur. Avec un certificat auto-signé, il faut
    l'installer sur la machine (fait automatiquement dans les VM) ;
  - macOS : la mise à jour exige une application signée Developer ID ;
  - Linux : l'AppImage se met à jour elle-même ; les paquets deb et rpm passeront par un dépôt apt/dnf
    plus tard.
- **PC de Ben** : il installe une fois depuis la page de téléchargement, puis reçoit les mises à jour du
  canal `test`. **La stack de test est joignable directement depuis son PC** (vrai certificat), sans
  tunnel.

---

## 11. macOS

**Contrainte** : la licence d'Apple n'autorise la virtualisation de macOS que **sur du matériel
Apple** (au plus deux VM par machine). Pas de VM macOS sur le serveur Linux.

| Option | Coût | Pour | Contre |
|---|---|---|---|
| **Mac mini M4 loué** (Scaleway) | environ 149 € HT/mois (0,22 €/h, minimum 24 h) | rien à acheter, en France, accès SSH et partage d'écran | coût récurrent ; machine distante |
| **Mac mini M4 acheté**, au bureau ou chez Ben | environ 700 € une fois | le moins cher sur un an, puissant | à brancher et à rendre joignable (tunnel SSH sortant vers le serveur) |
| **Mac personnel de Ben** | 0 € | aucun | tests seulement quand Ben est disponible ; pas d'automatisation |
| Machines macOS de la CI (GitHub) | gratuites (dépôt public) | parfait pour **construire et tester** le moteur | pas d'interface graphique persistante pour tester le Finder |
| **Mac de Michel-Marie** (depuis le 2026-12-24) | 0 € | Apple Silicon, macOS 27 ; machine virtuelle macOS 15 prévue (Parallels) | poste de travail : tests du Finder quand il est disponible |

**Proposition** : **Mac mini M4 loué** pour démarrer (à requalifier en achat si le projet dure),
utilisé comme :
- exécuteur de CI auto-hébergé (build, signature, notarisation) ;
- **machine de test pilotée par Claude Code** en SSH, avec **`tart`** pour des VM macOS jetables
  (instantanés, deux VM au plus) : installation, scénario de fumée, `screencapture`, `log show`, état
  de l'extension (`pluginkit`, `fileproviderctl`) ;
- poste de test de Ben, par Partage d'écran (VNC) dans un tunnel SSH.

Limite : l'activation de l'extension File Provider et certaines autorisations de macOS demandent un
clic dans les Réglages Système. On peut le faire une fois dans l'image de base de la VM `tart`, mais
ce n'est pas garanti : **à vérifier**.

---

## 12. Qui teste quoi

| OS | Claude Code, seul | Ben |
|---|---|---|
| **Linux** | Tests unitaires et d'intégration ; bout en bout dans les conteneurs (FUSE, assistant, préférences, panneau, réseau dégradé) pour chaque distribution ; fumée dans les VM GNOME (emblèmes, icône, notifications par captures) | Ressenti sur un vrai bureau (son PC si Linux, ou une VM en RDP) ; une distribution de son choix par version livrée |
| **Windows 11** | Fumée dans la VM : installation, Explorateur (volet, états, « Toujours conserver »), synchro, hors ligne, conflit, captures, journaux ; tests du service compilé | Validation sur un vrai poste ou dans la VM en RDP : Explorateur, Office réel (Word, Excel), notifications, SmartScreen avec une version signée |
| **macOS** | Si un Mac de test existe : build, signature, notarisation, fumée dans une VM `tart` | Activation de l'extension dans les Réglages, Finder, ressenti ; sans Mac de test, **tous** les tests macOS lui reviennent |
| **Tous** | Stack, jeux de données, versions, rapports | Validation finale de chaque livraison, OnlyOffice en conditions réelles, tests à plusieurs personnes |

---

## 13. Procédure de test manuel (Ben, environ 15 minutes par OS)

Préparation : `bin/stack reset sharing` (Claude Code le fait avant chaque livraison) ; identifiants de
`alice` et `bob` sur la page de la version.

1. **Installer** la version (page de téléchargement, ou mise à jour automatique) ; vérifier qu'aucun
   avertissement inattendu n'apparaît (SmartScreen, Gatekeeper).
2. **Se connecter** avec `alice` (`alice.cozy.tdesk.dev.sonadresse.com`), accepter les choix par défaut.
3. **Explorateur / Finder / Fichiers** : le Drive apparaît, avec les icônes d'état. Ouvrir un fichier
   « en ligne seulement » : il se télécharge.
4. **Toujours conserver** un dossier (clic droit) : l'icône pleine apparaît, son contenu se télécharge.
5. **Créer, renommer, supprimer** un fichier ; vérifier dans le navigateur (Twake Drive d'`alice`).
6. **Hors ligne** (couper le Wi-Fi ou débrancher le câble ; en VM, `bin/vm net off`) : naviguer, modifier
   un fichier conservé (état « en attente »), ouvrir un fichier non téléchargé (message clair).
7. **Conflit** : pendant la coupure, modifier le même fichier dans le navigateur de `bob` ; rétablir le
   réseau ; une copie de conflit et une notification apparaissent ; résoudre.
8. **Barre système** : états, activité récente, pause et reprise.
9. **Préférences** : préchargement, limite du cache, libération de l'espace.
10. **OnlyOffice** (quand il existera) : ouvrir un docx en collaboratif avec `bob`, couper le réseau,
    continuer en local, rétablir.
11. Noter les remarques dans la page de la version (ou les dicter à Claude Code).

---

## 14. Ce qui demande Ben

**Commandes sudo** : aucune n'est nécessaire pour ce plan. Si un jour l'hôte doit fournir un outil,
la commande sera donnée en une seule ligne.

**Décisions, comptes et coûts**
| Sujet | Besoin | Coût indicatif |
|---|---|---|
| Disque | accord pour environ 150 Go (ou 60 Go pour commencer : Windows 11 + Ubuntu 24.04) | 0 |
| Licence Windows 11 | évaluation 90 jours renouvelée, ou licence Linagora | 0 ou licence existante |
| Dépôt et CI | GitHub (`Benibur` ou organisation Linagora ?) ou GitLab de Linagora ; dépôt public ou privé | minutes macOS si dépôt privé |
| Signature Windows | Azure Artifact Signing (au nom de Linagora) ou certificat OV | abonnement mensuel, ou environ 200 à 400 € par an (à confirmer) |
| Apple Developer Program | compte d'organisation Linagora (D-U-N-S) ou individuel | 99 USD par an |
| Mac de test | location Scaleway Mac mini M4 ou achat | environ 149 € HT par mois, ou environ 700 € |
| Client RDP sur le PC de Ben | Connexion Bureau à distance, Remmina ou Windows App | 0 |

---

## 15. Risques, questions ouvertes, points non vérifiés

**Non vérifié à ce stade** (à faire au lot 1)
- Installation automatique de Windows 11 dans QEMU rootless (TPM `swtpm`, Secure Boot OVMF) et
  performance graphique en RDP.
- `set_link` par QMP vu comme une vraie coupure par Windows et par NetworkManager.
- Zone de notification StatusNotifierItem fonctionnelle sous Xvfb, et menu testable par D-Bus.
- GNOME Remote Desktop en mode « ouverture de session automatique » dans une VM, sans écran physique.
- Toxiproxy entre le service et la stack (image standard, non essayée ici).
- Activation de l'extension File Provider dans une VM `tart` préparée à l'avance.
- Tarifs exacts : Azure Artifact Signing, minutes macOS de GitHub.

**Questions ouvertes pour Ben**
1. Forge et CI : GitHub (quel compte ou organisation) ou GitLab de Linagora ? Dépôt public ou privé ?
2. Licence Windows : évaluation ou licence Linagora ?
3. macOS : location, achat, ou ton propre Mac ?
4. Signature : passe-t-on par les comptes de Linagora (Apple, Microsoft) dès les versions de test ?
5. Disque : accord pour environ 150 Go, ou démarrage à environ 60 Go ?

**Risques**
- Les **versions d'évaluation de Windows** expirent : la reconstruction trimestrielle doit être fiable
  (testée par la CI).
- Les **mises à jour de cozy-stack** peuvent changer des comportements : on épingle la version de
  l'image, et une montée de version est une décision explicite, testée par toute la chaîne.
- **Une seule machine** porte la stack, les VM et les tests : surveiller la RAM et le disque, et limiter
  les campagnes parallèles.

## Sources
- Constats sur le serveur : commandes du 2026-12-13 (`lscpu`, `/dev/kvm`, conteneurs de test FUSE,
  `tc netem` et KVM, `cp --reflink`).
- ADR 002 d'AndroidBF (KVM dans Docker rootless avec `crun`) : `~/dev/AndroidBF/docs/decisions/002-crun-groupe-kvm.md`
- Plateforme de Docs4Twake (cozy-stack en Compose) : `~/dev/Docs4Twake/infra/platform/compose.yml`
- cozy-stack : `docs/docker.md` (OnlyOffice), `docs/office.md`, `docs/cli/cozy-stack_instances_add.md`,
  `docs/cli/cozy-stack_files_import.md`, `cozy.example.yaml` (section `office`)
- dockur/windows : <https://github.com/dockur/windows>
- Playwright pour Electron : <https://playwright.dev/docs/api/class-electron>
- Packer, constructeur QEMU : <https://developer.hashicorp.com/packer/integrations/hashicorp/qemu>
- Toxiproxy : <https://github.com/Shopify/toxiproxy>
- electron-builder, mise à jour automatique : <https://www.electron.build/auto-update>
- Azure Artifact Signing, tarifs : <https://azure.microsoft.com/fr-fr/pricing/details/artifact-signing/>
- jsign (signature Authenticode depuis Linux) : <https://ebourg.github.io/jsign/>
- Notarisation Apple : <https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution>
- Scaleway Apple silicon (tarifs) : <https://www.scaleway.com/fr/tarifs/apple-silicon/>
- tart (VM macOS sur Apple Silicon) : <https://tart.run>
- Guacamole, authentification par en-tête : <https://guacamole.apache.org/doc/gug/header-auth.html>
- cargo-xwin : <https://github.com/rust-cross/cargo-xwin>
