# Twake Desktop NG — plan de réalisation

_Version 0.1, 2026-12-13. Statut : **proposé**, en attente de validation par Ben (étape 4)._

Ce plan découpe la réalisation en **lots**. Chaque lot est **vérifié par Claude Code** sur le serveur
(tests automatiques, captures d'écran, journaux, VM) **avant** d'être livré à Ben, qui ne valide que ce
qui demande un vrai poste ou un œil humain.

Il s'appuie sur les décisions déjà prises : ADR 001 à 013, `docs/todo.md`, et l'environnement de test
(`docs/environnement/environnement-de-test.md`).

**Principes**
- **Les risques d'abord.** Deux prototypes (lots 2 et 3) valident au plus tôt les deux points les plus
  incertains : le VFS avec la synchronisation, et OnlyOffice hors ligne avec la bascule. Ils sont
  suivis d'un **point de décision** avec Ben.
- **Linux d'abord**, parce que Claude Code peut y tester le VFS (FUSE) entièrement seul sur le serveur.
  Ensuite **Windows** (Cloud Files) dans une VM du serveur, puis **macOS** (reporté : Mac et compte Apple
  Developer à prévoir, ADR 011).
- **Un lot n'est livré que si tout est au vert.** Le rapport de livraison donne ce qui a été vérifié,
  avec des captures, et ce qui ne l'a pas été.
- **Dépôt public** `Benibur/twake-desktop-ng` (AGPLv3). On pousse à chaque lot validé.

---

## 1. Vue d'ensemble

| Lot | Objet | Taille | Validé par Ben sur |
|---|---|---|---|
| **1** | Environnement de dev et de test (stack Twake, tests autonomes, VM, CI) — **en cours** | M | Navigateur (stack), RDP (VM) |
| **2** | **Prototype 1** : VFS Linux (FUSE) + synchronisation minimale | L | VM Ubuntu (RDP) |
| **3** | **Prototype 2** : OnlyOffice local, collaboratif et bascule | L | VM Ubuntu (RDP) |
| ◆ | **Point de décision** sur les risques (go / ajustements) | — | Réunion |
| **4** | Windows : VFS Cloud Files dans une VM du serveur | L | VM Windows 11 (RDP) |
| **5** | Moteur de synchronisation complet (conflits, partages, drives partagés, cache) | L | VM Ubuntu et Windows |
| **6** | Interface Electron (React + cozy-ui) : assistant, barre système, préférences, conflits | M | VM Ubuntu et Windows, son PC |
| **7** | OnlyOffice intégré au Drive (cache, versions, indicateur de mode) | M | VM et son PC |
| **8** | Applications Twake en mode PWA, dont Drive hors ligne | M | VM et son PC |
| **9** | Paquets, mise à jour automatique, diffusion des versions de test | M | Son PC (installation et mise à jour) |
| **10** | macOS : extension File Provider (**reporté**) | L | Mac de test |
| **11** | Signature et notarisation pour la diffusion (**reporté**) | S | Son PC |

Le lot 9 peut commencer plus tôt, en partie : dès le lot 6, des paquets Linux non signés permettent à
Ben d'installer une version sur son PC.

```mermaid
flowchart LR
  L1["Lot 1<br/>Environnement<br/>de test"] --> L2["Lot 2<br/>Prototype VFS Linux<br/>+ synchro"]
  L1 --> L3["Lot 3<br/>Prototype OnlyOffice<br/>local + bascule"]
  L2 --> D{"Point de<br/>décision"}
  L3 --> D
  D --> L4["Lot 4<br/>Windows<br/>Cloud Files"]
  D --> L5["Lot 5<br/>Moteur de synchro<br/>complet"]
  L5 --> L6["Lot 6<br/>Interface Electron"]
  L4 --> L6
  L3 --> L7["Lot 7<br/>OnlyOffice<br/>intégré"]
  L6 --> L7
  L6 --> L8["Lot 8<br/>Applications PWA"]
  L6 --> L9["Lot 9<br/>Paquets et<br/>mise à jour"]
  L5 --> L10["Lot 10<br/>macOS<br/>(reporté)"]
  L9 --> L11["Lot 11<br/>Signature<br/>(reporté)"]
```

Les lots 2 et 3 sont **indépendants** et peuvent avancer en parallèle. Le lot 3 utilise des fichiers
locaux et la stack de test, sans attendre le moteur de synchro.

---

## 2. Lot 1 — Environnement de dev et de test (en cours)

**Objectif** : que chaque lot suivant puisse être vérifié par Claude Code seul.

**Sous-étapes, dans l'ordre**
1. **Stack Twake locale** (commencée en premier) : cozy-stack, CouchDB, OnlyOffice Document Server
   (JWT), Mailpit et Toxiproxy en Docker rootless sur `dev-hub_default`, publiés sous
   `*.cozy.tdesk.dev.sonadresse.com` (hors SSO, mots de passe forts ; port 6060 jamais publié).
   `bin/stack up|down|reset [small|sharing|large]|token|passwords`. Jeux de données : `small` (arborescence
   de la maquette, fichiers Office, noms difficiles), `sharing` (alice, bob, claire, dossier partagé,
   **drive partagé**), `large` (100 000 éléments).
2. **Conteneur de test graphique Linux** (Ubuntu 22.04) : Xvfb, gestionnaire de fenêtres, zone de
   notification, D-Bus, gnome-keyring, FUSE, `tc netem`, Playwright pour Electron. Validé par une
   **application Electron « témoin »** minimale : une fenêtre, une icône de barre système avec son menu,
   un montage FUSE de test, une requête vers la stack. Captures d'écran et journaux rangés par campagne.
   Variantes de l'image pour Ubuntu 24.04 et 26.04, Debian 12 et 13.
3. **VM du serveur** : QEMU/KVM en conteneurs rootless (ADR 008). Images construites automatiquement :
   **Ubuntu 24.04**, **Fedora**, puis **Windows 11 en version d'évaluation**. Disques différentiels pour
   revenir à un état propre, pilotage par SSH, agent invité et QMP (captures, coupure réseau).
4. **Affichage déporté** : RDP par tunnel SSH vers les trois VM (ADR 010), procédure d'une ligne pour Ben.
5. **Squelette de CI** (GitHub Actions, dépôt public) et organisation du dépôt : espace de travail Rust
   (`twake-core`, `twake-sync`), application Electron (React, cozy-ui, `@linagora/twake-css`), `infra/`
   (stack, conteneurs de test, VM), `bin/`. Lint et tests unitaires à chaque commit ; build Windows
   et macOS « à blanc » (sans signature).

**Ce qui est démontré** : un test de bout en bout tourne sur le serveur sans Ben, du lancement de
l'application témoin jusqu'à la capture et à l'analyse des journaux, avec coupure réseau simulée.

**Critères d'acceptation (vérifiés par Claude Code)**
- `bin/stack reset sharing` recrée les instances et les données en moins de 2 minutes ; connexion d'alice
  vérifiée par l'API ; partage et drive partagé visibles chez bob.
- L'application témoin démarre dans le conteneur ; capture de la fenêtre et du menu de la barre système ;
  montage FUSE lisible ; coupure réseau (`netem`) détectée par l'application.
- Les trois VM démarrent depuis leur image, reviennent à l'état propre en quelques secondes, et
  l'application témoin s'y installe et s'y lance par script.
- La CI passe au vert sur GitHub.

**Ce que Ben valide** : il se connecte à la stack dans son navigateur (Drive d'alice), puis à la VM
Windows 11 et à la VM Ubuntu en RDP depuis son PC (confort d'affichage).

**Dépendances** : aucune. **Risques** : installation automatique de Windows 11 en rootless (TPM émulé,
Secure Boot) ; zone de notification sous Xvfb. **Taille** : M.

---

## 3. Lot 2 — Prototype 1 : VFS Linux et synchronisation minimale

**Objectif** : valider le cœur du produit (Drive dans l'explorateur, à la demande, hors ligne) sur Linux.

**Contenu**
- `twake-core` minimal en Rust : client API (jeton fourni par `bin/stack token`), lecture de
  `/files/_changes` depuis `since=0`, base SQLite (modèle à trois états, `local_seq`, journal `ops`),
  WebSocket temps réel comme signal.
- `twake-sync` avec FUSE 3 : arborescence depuis SQLite, téléchargement à la lecture vers le cache,
  écriture locale puis envoi (`Content-MD5`, `If-Match`), création, renommage, déplacement, mise à la
  corbeille. Attribut étendu `user.twake.state`.
- File d'attente hors ligne et rejeu au retour du réseau ; copie de conflit sur modification concurrente.
- Épinglage d'un dossier (préchargement) et cache automatique simple.

**Ce qui est démontré** : arborescence navigable hors ligne, ouverture à la demande, modifications hors
ligne propagées au retour du réseau, aucun conflit qui perd des données.

**Critères d'acceptation (Claude Code)**
- Scénarios automatisés dans le conteneur, contre la stack : synchro initiale du jeu `small` ; lecture
  d'un fichier non téléchargé ; écriture, renommage et déplacement propagés au serveur ; modification
  faite sur le serveur visible localement ; **coupure réseau** : navigation, modifications hors ligne,
  rejeu ; modification concurrente (local et API) ⇒ copie de conflit et deux versions intactes.
- Mesures sur le jeu `large` (100 000 éléments), **seuils fixés par Ben** (2026-12-14) :
  - synchro initiale (arborescence complète) en **moins de 5 minutes** ;
  - après la synchro initiale, **sans aucun changement** : retour à l'état « à jour » en **moins d'une
    minute** ;
  - après la synchro initiale, **1 000 changements** (« deltas ») : tous synchronisés en **moins de
    2 minutes**.

  **Scénario validé par Ben** : point de départ, les 100 000 éléments synchronisés, application
  arrêtée ou poste hors ligne ; 1 000 changements faits pendant ce temps, moitié sur le serveur, moitié
  sur le poste (créations, petites modifications, renommages, déplacements, suppressions), **métadonnées
  seulement** (pas de contenu préchargé à télécharger) ; mesure du redémarrage ou du retour du réseau
  jusqu'à « à jour » des deux côtés.
  - Mesure complémentaire, application ouverte et en ligne : délai entre un changement fait sur le
    serveur et son apparition sur le poste, **quelques secondes** visées.
  On relève aussi la mémoire et la taille de la base.
  **Mesuré le 2026-12-14 (prototype)** : (a) 8,4 s, (b) 0,1 s, (c) 8,5 s, (d) 0,15 s — voir `docs/arbitrages.md` § D1 bis.
  **Seuils resserrés à la demande de Ben (2026-12-14)**, mesurés désormais avec une latence réseau
  simulée de 50 ms aller-retour (`tc netem` dans le conteneur de test) : (a) **< 60 s**, (b) **< 5 s**,
  (c) **< 30 s**, (d) **< 2 s**. **Mesuré le 2026-12-16** (moteur actuel, 50 ms, `tests/perf/run.sh`) : (a) 11,0 s
  (11,4 s par le service), (b) 0,70 s, (c) 22,4 s, (d) 0,37 s, plus listes, FUSE et fenêtre Drive hors ligne sur de
  gros dossiers — voir `docs/environnement/mesures-performances.md`. À ajouter plus tard : débit d'envoi d'une série de petits fichiers et
  d'un gros fichier (seuils à définir).
- Les applications standard (cp, éditeur de texte, LibreOffice en ligne de commande) lisent et écrivent
  correctement dans le montage.

**Ce que Ben valide** : dans la VM Ubuntu (RDP), parcourir `~/Twake Drive` dans Fichiers, ouvrir et
modifier des documents, couper le réseau de la VM (commande fournie), vérifier le retour.

**Dépendances** : lot 1. **Risques** : performances de FUSE, enregistrements « atomiques » des éditeurs
(fichier temporaire puis renommage). **Taille** : L.

---

## 4. Lot 3 — Prototype 2 : OnlyOffice local, collaboratif et bascule

**Objectif** : lever le risque principal de l'édition Office (ADR 007).

**Contenu**
- Fenêtre Electron qui ouvre un document de la stack en **mode collaboratif** (configuration de
  `GET /office/:id/open`, serveur OnlyOffice de la stack).
- **Éditeur local** : web-apps et sdkjs d'OnlyOffice embarqués, serveur local imité, convertisseur x2t en
  WebAssembly ; ouverture, édition et enregistrement d'un docx, d'un xlsx et d'un pptx sans réseau.
- **Récupération du document dans la mémoire de l'éditeur en ligne** pour les trois types (le point à
  démontrer, décision de Ben : pas de contournement pour l'instant).
- **Bascule** : coupure détectée (événement `onInfo`), passage en mode local après environ 10 s ; au
  retour du réseau, envoi comme nouvelle version (`If-Match`) ou copie de conflit si quelqu'un a modifié
  le document ; retour automatique en collaboratif sans divergence.
- Tout le code spécifique à OnlyOffice derrière une **interface « moteur Office »** (choix futur entre
  OnlyOffice, Euro-Office et ElixirOffice, `docs/todo.md`).

**Ce qui est démontré** : édition hors ligne fidèle et bascule sans perte, dans les deux sens.

**Critères d'acceptation (Claude Code)**
- Scénarios Playwright dans le conteneur : pour chaque type de document, édition en collaboratif
  (deux sessions, alice et bob), coupure réseau, bascule locale, modification, retour du réseau, contenu
  final vérifié (relu par l'API et converti en texte) ; cas avec modification concurrente ⇒ copie de
  conflit.
- Fidélité : aller-retour local de documents de référence sans perte visible (comparaison de captures).
- Taille embarquée et temps d'ouverture mesurés.

**Ce que Ben valide** : dans la VM Ubuntu, éditer un document à deux (avec un navigateur sur son PC),
couper le réseau de la VM, continuer à écrire, rétablir, constater le résultat.

**Dépendances** : lot 1. **Risques** : récupération en mémoire non disponible pour un type de document ;
compatibilité des versions entre l'éditeur du serveur et l'éditeur embarqué ; protocole interne non
documenté. **Taille** : L.

---

## 5. Point de décision (après les lots 2 et 3)

Bilan avec Ben : ce qui est démontré, mesures (performances, taille, fidélité), risques restants.
Décisions possibles : poursuivre tel quel, ajuster l'architecture (par exemple un enregistrement forcé
périodique si la récupération en mémoire échoue), ou réordonner les lots.

---

## 6. Lot 4 — Windows : VFS Cloud Files

**Contenu** : adaptateur Cloud Files de `twake-sync` (crate `cloud-filter`, repli sur `windows-rs`) :
racine de synchronisation, fichiers fantômes, téléchargement à la demande, « Toujours conserver » et
« Libérer de l'espace », surveillance du dossier et reconnaissance des enregistrements d'Office ; états
« en attente » et « conflit » (propriétés personnalisées, si l'identité de paquet le permet). Build
Windows par la CI, installation silencieuse dans la VM, tests de fumée pilotés par SSH.

**Critères (Claude Code)** : dans la VM Windows 11, scénarios du lot 2 rejoués (Explorateur, PowerShell,
Word si disponible dans la VM, sinon WordPad et le Bloc-notes) ; captures de l'Explorateur avec la colonne
État ; coupure réseau par QMP.

**Ce que Ben valide** : en RDP sur la VM, intégration dans l'Explorateur (volet de navigation, icônes,
menu contextuel). **Dépendances** : point de décision. **Risques** : crate expérimentale, identité de
paquet, surveillance du dossier. **Taille** : L.

---

## 7. Lot 5 — Moteur de synchronisation complet

**Contenu** : planificateur complet (§ 4.4 du dossier), fusion des opérations, dépendances et
identifiants temporaires ; toutes les règles de conflit (§ 4.5) ; **dossiers partagés et drives
partagés** (un flux par drive, routes propres, place dans l'arborescence) ; noms incompatibles entre OS,
casse, Unicode, chemins longs ; cache LRU, épinglage, rafraîchissement ; détection du réseau et
connexion limitée ; règles réservées aux clients `desktop` (antivirus).

**Critères (Claude Code)** : batterie de scénarios multi-comptes (jeu `sharing`) sur Linux et Windows,
inspirée des scénarios de cozy-desktop ; tests de rejeu après coupure et après arrêt brutal du service ;
non-régression sur le jeu `large`.

**Ce que Ben valide** : scénarios de partage à deux comptes dans les VM. **Dépendances** : point de
décision, lot 4 pour la partie Windows. **Taille** : L.

---

## 8. Lot 6 — Interface Electron

**Contenu** : application React avec cozy-ui et `@linagora/twake-css` (ADR 005) : assistant de premier
lancement (OAuth, enregistrement dynamique du client, emplacement, préchargement), icône et panneau de
la barre système (fenêtre ancrée sous Windows, menu natif et fenêtre « Activité » sous Linux),
préférences, dialogue de conflit, notifications ; API JSON-RPC du service ; extension Nautilus
(emblèmes, menu) ; détection du Twake Desktop actuel (cozy-desktop) et avertissement.

**Critères (Claude Code)** : parcours Playwright de chaque écran dans le conteneur Linux et dans la VM
Windows, captures comparées à la maquette, états du panneau provoqués (synchro, hors ligne, conflit,
erreur).

**Ce que Ben valide** : ergonomie sur un vrai bureau (VM et, si le lot 9 a commencé, son PC).
**Dépendances** : lots 4 et 5. **Taille** : M.

---

## 9. Lot 7 — OnlyOffice intégré au Drive

**Contenu** : brancher le prototype du lot 3 sur le service : ouverture depuis l'explorateur (« Ouvrir
avec Twake »), fichiers du cache, versions et `If-Match` par le moteur de synchro, indicateur de mode et
bandeaux de la maquette, ouverture directe hors ligne.

**Critères (Claude Code)** : scénarios du lot 3 rejoués depuis l'explorateur, sur Linux et Windows.
**Ce que Ben valide** : édition à deux et coupure réseau, dans une VM puis sur son PC.
**Dépendances** : lots 3 et 6. **Taille** : M.

---

## 10. Lot 8 — Applications Twake en mode PWA

**Contenu** : lanceur, une fenêtre par application, épinglage dans l'OS ; **Drive hors ligne** servi
par le service local. Prérequis : rédiger la partie PWA du dossier d'architecture (après la relecture
de la maquette), en reprenant la piste du § 9.1 (doctypes servis depuis la base locale).

**Critères (Claude Code)** : navigation et usage hors ligne de la fenêtre Drive dans le conteneur et la
VM Windows ; application en ligne seulement correctement dégradée hors ligne.
**Ce que Ben valide** : usage des applications sur son PC. **Dépendances** : lot 6. **Taille** : M.

---

## 11. Lot 9 — Paquets, mise à jour automatique, diffusion des versions de test

**Contenu** : paquets deb, rpm et AppImage (construits dans un conteneur Ubuntu 22.04) ; installateur
Windows (certificat de test pour les VM) ; canal de mise à jour automatique protégé par un jeton ; page
de téléchargement derrière dev-hub ; mise à jour automatique sur le PC de Ben et dans ses VM locales.

**Critères (Claude Code)** : installation, mise à jour d'une version N vers N+1 et désinstallation
propres dans les conteneurs Linux et la VM Windows.
**Ce que Ben valide** : installer une version sur son PC, puis recevoir la suivante sans rien faire.
**Dépendances** : lot 6 (une partie peut commencer dès le lot 2 pour les paquets Linux). **Taille** : M.

---

## 12. Lots reportés

- **Lot 10 — macOS** : extension File Provider (Swift) reliée par un socket local à un service permanent, commun
  avec Linux (ADR 037, accepté le 2026-12-30). Commencé le 2026-12-24, première version essayée sur un Mac le 2026-12-26 :
  `points/macos.md`. Prérequis : Mac et compte Apple Developer (ADR 011). Taille : L.
- **Lot 11 — Signature et notarisation** pour la diffusion hors environnement de test (ADR 012).
  Taille : S.
- **Plus tard** (`docs/todo.md`) : moteur Office au choix (OnlyOffice, Euro-Office, ElixirOffice) ;
  applications Twake servies depuis la base locale.

---

## 13 bis. Point de décision franchi (2026-12-14, soir)

Ben considère les prototypes des lots 2 et 3 concluants : on passe aux lots suivants. Cette nuit :
**lot 5** (moteur de synchro complet) et **lot 4** (VFS Windows) en parallèle, puis **lot 6** (interface
Electron). Claude Code pousse sur GitHub le travail qu'il a vérifié, une fois la CI verte ; le travail en
cours reste sur des branches. Dépôt unique : `core/` (Rust), `app/` (Electron, React, cozy-ui),
`prototypes/` (références), espace de travail pnpm à la racine. Jeu de données avec partages automatisé
(alice, bob, claire, invitations acceptées via Mailpit). Windows : certificat de test auto-signé dans la VM.

## 13. Décisions de Ben (2026-12-14)

1. **Lots 2 et 3 en parallèle** : oui.
2. **Seuils d'acceptation du prototype de synchro** (lot 2) : synchro initiale de 100 000 éléments en
   moins de 5 minutes ; ensuite, état « à jour » en moins d'1 minute sans changement, et 1 000
   changements synchronisés en moins de 2 minutes (métadonnées seulement) ; en ligne, un changement serveur visible en quelques secondes.
3. **Prototypes** : testés par Ben dans les **VM en RDP** jusqu'au lot 9 (pas de paquet sur son PC avant).
4. **macOS** (Mac et compte Apple Developer) : **à la fin**.
