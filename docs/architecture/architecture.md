# Twake Desktop NG — dossier d'architecture

_Version 0.3, 2026-12-13 (décisions de Ben intégrées : nom, interface, OS, FUSE, partages). Statut : **proposé**, cœur Rust et SQLite validés._

**Périmètre de ce premier jet** : système de fichiers virtuel (VFS), synchronisation du Drive,
cache et hors ligne, base de données locale, panneau de la barre système.
**Pas encore traités** (après la relecture de la maquette) : édition OnlyOffice, applications Twake
en mode PWA (dont Drive hors ligne), mises à jour automatiques, packaging et signature (étape 3).

**Twake Desktop NG** est une nouvelle application, entièrement différente du « Twake Desktop » actuel
(cozy-desktop, client de synchronisation en copie complète, `appId io.cozy.desktop`).

Vocabulaire : **Twake** est la plateforme et la marque ; **Cozy** (cozy-stack, cozy-drive) est la
technologie sur laquelle elle repose. Le dossier emploie « Cozy » uniquement pour ces composants techniques.

---

## 1. En bref

| Brique | Choix proposé | Principale raison |
|---|---|---|
| Découpage | **Interface Electron** séparée d'un **service de synchronisation** qui tourne sans elle | Le VFS doit répondre même si la fenêtre est fermée ou plantée |
| Langage du cœur (synchro, base, client API) — **validé** | **Rust**, une seule bibliothèque partagée par les trois OS | Doit tourner dans un service permanent et dans un pilote Windows, avec peu de mémoire |
| VFS Windows | **Cloud Files API** (fichiers fantômes « à la demande », comme OneDrive) | Seule API qui donne les états natifs de l'Explorateur |
| VFS macOS | **File Provider** (extension « répliquée ») | Seule voie supportée par Apple ; macFUSE exige une extension noyau |
| VFS Linux | **FUSE 3** (crate `fuser`) monté dans `~/Twake Drive` | Standard, sans privilège, toutes les applications le voient |
| Base locale — **validé** | **SQLite** (mode WAL), avec la **sémantique de révisions de CouchDB** (`last_seq`, `_rev`, compteur de changements local) | Le mécanisme de révisions est côté serveur et on l'exploite pleinement ; PouchDB imposerait JavaScript partout, y compris derrière l'extension macOS |
| Identité des fichiers | **Identifiant serveur** (pas le chemin) | Les déplacements et renommages deviennent triviaux et sûrs |
| Modèle de synchro | **Trois états par élément** (base commune, local, distant) + **journal d'opérations** persistant | Conflits détectés sans ambiguïté, rejeu fiable après une coupure |
| Communication interface ↔ service | **JSON-RPC** sur socket local, sur les trois OS (ADR 037 pour macOS, proposé) | Simple, versionnable, testable en ligne de commande |
| Interface (fenêtres Electron) — **validé** | **React + cozy-ui + bibliothèque de styles Twake** (`@linagora/twake-css`) | Cohérence avec les applications Twake et le Twake Desktop actuel, composants existants |
| Panneau de la barre système | **Tray Electron** + fenêtre sans cadre ancrée (Win, macOS) ; **menu natif** + fenêtre « Activité » (Linux) | GNOME n'affiche que des menus natifs |

---

## 2. Vue d'ensemble

### 2.1 Schéma des composants

```mermaid
flowchart TB
  subgraph OS["Système d'exploitation"]
    Explorer["Explorateur Windows / Finder / Fichiers<br/>+ applications (Word, éditeurs…)"]
    Keychain[("Coffre de secrets<br/>(jetons OAuth)")]
  end

  subgraph UI["Interface Electron — twake-desktop (TypeScript)"]
    Tray["Icône + panneau<br/>barre système"]
    Prefs["Assistant, préférences,<br/>résolution des conflits"]
    Later["(plus tard) éditeur OnlyOffice,<br/>fenêtres PWA"]
  end

  subgraph Svc["Service twake-sync, un par compte (Rust)"]
    Core["twake-core<br/>moteur de synchro + client API"]
    VFSL["Adaptateur Linux<br/>FUSE 3"]
    VFSW["Adaptateur Windows<br/>Cloud Files API"]
    VFSM["Adaptateur macOS<br/>(ADR 037, proposé)"]
    DB[("SQLite<br/>arborescence, journal,<br/>cache, activité")]
    Blobs[("Cache de contenu<br/>(Linux)")]
  end

  subgraph Mac["macOS (Swift)"]
    Ext["Extension File Provider<br/>relaie le Finder"]
    Sup["Superviseur<br/>tient les services en marche"]
  end

  subgraph Twake["Plateforme Twake (cozy-stack)"]
    API["API fichiers REST<br/>/files, /files/_changes"]
    RT["Temps réel<br/>WebSocket /realtime"]
    Auth["OAuth 2<br/>/auth"]
  end

  Explorer <--> VFSL
  Explorer <--> VFSW
  Explorer <--> Ext
  Ext <-->|"JSON-RPC (socket local)"| VFSM
  Sup -->|lance et relance| VFSM
  Tray <-->|"JSON-RPC (socket local)"| Core
  VFSL --- Core
  VFSW --- Core
  VFSM --- Core
  Core --- DB
  Core --- Blobs
  Core -.- Keychain
  Core <-->|HTTPS| API
  Core <--> Auth
  RT -->|notifications| Core
```

### 2.2 Processus

| Processus | Rôle | Démarrage |
|---|---|---|
| **Interface Electron** (`twake-desktop`) | Icône et panneau de la barre système, assistant, préférences, résolution des conflits ; plus tard, éditeur OnlyOffice et fenêtres PWA. **Ne touche ni aux fichiers ni au réseau du Drive** : elle interroge le service. | À l'ouverture de session (réglable), ou par l'utilisateur |
| **Service de synchronisation** (`twake-sync`, un par compte : ADR 034) | Moteur de synchro, base SQLite, client API, adaptateur VFS. | À l'ouverture de session, **indépendamment de l'interface** : service `systemd --user` sur Linux, tâche de démarrage par utilisateur sur Windows, superviseur sur macOS (ADR 037, proposé) |
| **Superviseur** (macOS) | Lance et relance un service par compte, déclare les dossiers Twake Drive à macOS et lui signale les nouveautés. | Par macOS à l'ouverture de session (`SMAppService`) |
| **Extension File Provider** (macOS) | Relaie au service les demandes du Finder ; ne garde ni état ni jeton. | Par le système (`fileproviderd`), qui l'arrête quelques secondes après son dernier travail |

**Pourquoi séparer l'interface du service ?**
- Le VFS doit répondre à l'Explorateur même quand aucune fenêtre n'est ouverte. Sur Windows, si le
  « fournisseur » ne tourne pas, ouvrir un fichier fantôme échoue avec « le fournisseur cloud ne
  fonctionne pas ». Un plantage de l'interface (une page web, des Mo de JavaScript) ne doit pas bloquer
  l'accès aux fichiers.
- Sur macOS, l'extension est un processus à part, lancé par le système sans l'application principale ; il
  l'arrête dès qu'elle ne travaille plus. La synchro a donc besoin d'un service qui reste en vie (ADR 037).
- Le service se teste seul, sans interface : c'est ce qui permettra à Claude Code de vérifier la synchro
  sur le serveur (étape 3).

### 2.3 Échanges

| De → vers | Canal | Contenu |
|---|---|---|
| Interface ↔ service | JSON-RPC 2.0 sur socket Unix (Linux, macOS) ou tube nommé (Windows), réservé à l'utilisateur | Requêtes (état, activité, épingler un dossier, résoudre un conflit, pause) et événements poussés (progression, changement d'état, nouveau conflit) |
| Extension macOS ↔ service | Le même JSON-RPC, sur un socket du conteneur partagé ; les contenus y sont déposés par clonage de fichiers | Lister, télécharger, créer, modifier, supprimer |
| Service ↔ Twake | HTTPS (API `/files`), WebSocket (`/realtime`) | Liste des changements, téléchargements, envois, déplacements, corbeille, versions |
| Service ↔ OS | API VFS de chaque plateforme | Création de fichiers fantômes, téléchargement à la demande, notifications de modification locale |
| Service ↔ coffre de secrets | Gestionnaire d'identifiants Windows, Trousseau macOS (jamais lu par l'extension), Secret Service sur Linux (libsecret) | Jetons OAuth (jamais en clair sur le disque) |

---

## 3. Choix techniques, brique par brique

### 3.1 Langage du cœur : Rust

**Retenu : une bibliothèque Rust (`twake-core`)** qui contient le moteur de synchro, la base SQLite
et le client de l'API Twake. Elle est utilisée par le service de chaque OS. Sur macOS, l'extension File
Provider (Swift) relaie le Finder vers ce service (ADR 037, proposé).

**Pourquoi**
- **Le même code doit tourner sur les trois OS** : dans un service d'arrière-plan permanent, qui doit rester
  sobre, et dans les rappels du pilote Cloud Files sous Windows (appelés à chaud par le système, sensibles à
  la latence).
- Les liaisons VFS existent en Rust : `fuser` (FUSE, maintenu), `cloud-filter` (Cloud Files) et
  `windows-rs` (toutes les API Windows, maintenu par Microsoft).
- Sûreté mémoire et performance pour un processus qui tourne en permanence et sert des fichiers au système.

**Écartés**
- **TypeScript dans le processus principal d'Electron** (comme cozy-desktop) : il faudrait une interface
  lancée en permanence ; les liaisons FUSE pour Node (`fuse-native`) ne sont plus maintenues, et il n'en
  existe pas de fiable pour Cloud Files.
- **Go** : bon pour un service, mais liaisons Cloud Files pauvres et intégration Swift malcommode.
- **C# / .NET** : excellent sous Windows (exemples officiels), faible ailleurs.
- **C++** : possible partout, mais plus risqué (mémoire) et plus lent à écrire.

**Ce que l'on garde de cozy-desktop** (client de synchro Cozy existant, en JavaScript, toujours maintenu) :
ses cas limites, ses tests de scénarios et sa façon d'utiliser l'API de la plateforme sont une
mine d'informations. En revanche, son moteur repose sur une **copie complète** du Drive dans un dossier
normal surveillé (pas de fichiers à la demande), et ses métadonnées sont indexées **par chemin** dans
PouchDB, ce qui rend les déplacements et les renommages délicats (voir § 4.1).

### 3.2 VFS Windows : Cloud Files API

**Retenu : la Cloud Files API** (Windows 10 1709 et suivants), celle de OneDrive, Dropbox et Nextcloud.

**Fonctionnement**
- Le dossier `C:\Users\<nom>\Twake Drive` est déclaré comme **racine de synchronisation**. Windows
  l'affiche alors dans le volet de navigation, avec la colonne **État** et les commandes « Toujours
  conserver sur cet appareil » et « Libérer de l'espace ».
- Chaque fichier du Drive y existe sous forme de **fichier fantôme** (placeholder) : un vrai fichier
  NTFS de taille annoncée, mais sans contenu. Une petite étiquette binaire y stocke l'identifiant
  serveur.
- À l'ouverture, Windows appelle le service (rappel `FETCH_DATA`), qui **diffuse** le contenu depuis
  Twake pendant que l'application attend. Le fichier devient « hydraté ».
- « Toujours conserver » correspond à l'état **épinglé** (`PINNED`), « Libérer de l'espace » à la
  **déshydratation**. Les deux peuvent venir de l'utilisateur, du service, ou de l'Assistant Stockage
  de Windows.
- **Les modifications locales ne passent pas par le service** : ce sont de vrais fichiers. Il faut
  donc surveiller le dossier (`ReadDirectoryChangesW`) et l'état « synchronisé / non synchronisé » que
  Windows tient à jour pour chaque fichier fantôme. C'est le point le plus délicat sous Windows.
- Les états « en attente d'envoi » et « en conflit » s'affichent par des **propriétés personnalisées**
  (`StorageProviderItemProperty`, icône dans la colonne État).

**Liaison Rust** : la crate `cloud-filter` (fork de `wincs`, licence MIT) couvre l'enregistrement de la
racine, les fichiers fantômes, l'hydratation, l'épinglage et les notifications. Elle se dit elle-même
**expérimentale** et signale deux bugs Windows reproduits. Plan : partir d'elle et la corriger, ou
écrire une couche fine au-dessus de `windows-rs` si elle bloque. **À valider dans le prototype Windows.**
_Mise à jour : le prototype a retenu la couche directe sur `windows-rs` (ADR 014, `core/crates/twake-vfs-windows`)._

**Ce que Cloud Files ne sait pas faire, et comment on s'en passe** (réalisé le 2026-12-24, PR #20 ; détail dans `core/crates/twake-vfs-windows/README.md`) :
- **Lecture seule** (drive partagé ou dossier en lecture seule) : Cloud Files peut refuser une suppression ou un renommage (rappels `NOTIFY_DELETE`, `NOTIFY_RENAME`), pas une création ni une écriture. Le service pose l'attribut « lecture seule » sur les fichiers (les éditeurs ouvrent en lecture seule) ; ce qui passe quand même est rangé dans « Récupérés/<drive> » du Drive de l'utilisateur et le fichier revient à la version du serveur (décision de Ben, `points/windows.md` Q1). Sous Linux, FUSE refuse sur le moment (`EACCES`).
- **Liens** : pas de liens symboliques pour un utilisateur sans privilège ; les drives montrés dans un autre drive ont un raccourci `.lnk` dans « Drives partagés » (ADR 027).
- **Cache** : le contenu est dans les fichiers fantômes hydratés ; l'éviction automatique (mêmes réglages que Linux) les déshydrate, du moins récemment utilisé au plus récent.
- **Fichier changé sur le serveur avant d'être lu** : l'hydratation repart avec la nouvelle taille (`CF_OPERATION_TYPE_RESTART_HYDRATION`).

**Écartés**
- **ProjFS** (Projected File System, conçu pour les gros dépôts git) : pas d'états dans l'Explorateur,
  pas de « Libérer de l'espace », non prévu pour ce cas.
- **WinFsp / Dokan** (FUSE pour Windows) : pilote noyau à installer en administrateur, lecteur
  séparé, aucune intégration des états cloud.
- **Dossier synchronisé classique** : pas de fichiers à la demande, donc tout le Drive sur le disque.

### 3.3 VFS macOS : File Provider

**Retenu : une extension File Provider « répliquée »** (`NSFileProviderReplicatedExtension`), derrière laquelle
un service permanent fait la synchro (**ADR 037**, proposé : macOS 15 et suivants, Apple Silicon).

**Fonctionnement**
- Le superviseur déclare un « domaine » par compte : macOS crée un dossier dans `~/Library/CloudStorage`
  et l'affiche dans le Finder, sous **Emplacements**. L'emplacement n'est pas modifiable.
- macOS gère lui-même les fichiers fantômes, le téléchargement à la demande (icône nuage) et
  l'éviction. Il **appelle l'extension** pour tout : lister un dossier, fournir un contenu, créer,
  modifier ou supprimer un élément. Contrairement à Windows, les modifications locales arrivent donc
  par des appels explicites, avec la version de départ connue : pas de surveillance de dossier.
- Les changements distants sont signalés au système (`signalEnumerator`), qui demande ensuite la liste
  des changements à l'extension.
- **Épinglage** : propriété `contentPolicy` de chaque élément (`downloadEagerlyAndKeepDownloaded`,
  héritée par les sous-dossiers, depuis macOS 13). Le Finder ne propose rien pour la changer : c'est une
  entrée à nous, « Toujours conserver sur cet appareil ».
- Les badges « en attente d'envoi », « en conflit » et « toujours conservé » passent par des **décorations**
  déclarées par l'extension ; les entrées du menu contextuel (« Toujours conserver », « Libérer de l'espace »,
  « Ouvrir dans Twake Drive », « Partager via Twake », « Résoudre le conflit ») par des actions File Provider.
- L'extension ne fait que relayer : macOS l'arrête quelques secondes après son dernier travail, alors que
  la file d'envoi, le temps réel et les verrous demandent un processus qui reste en vie. C'est le rôle du
  service, que le superviseur tient en marche. L'extension et l'interface lui parlent par le même socket.

**Contraintes** : compte Apple Developer, signature avec droits spécifiques (*entitlements*), conteneur de
groupe d'applications partagé entre l'extension, le superviseur et le service (base SQLite, socket, échange
des contenus). L'utilisateur doit **activer l'extension** dans les Réglages Système (écran prévu dans la
maquette).

**Écartés**
- **macFUSE** : extension noyau, qui exige sur Mac Apple Silicon d'abaisser la sécurité du démarrage.
  Inacceptable pour des utilisateurs ordinaires.
- **FUSE-T** (FUSE par un serveur NFS local) : pas d'intégration au Finder (états, téléchargement à la demande).
- **FSKit** (systèmes de fichiers en espace utilisateur, macOS 15.4 et suivants) : récent, et sans
  notion de fichiers cloud.
- **Dossier synchronisé classique** : pas de fichiers à la demande.

### 3.4 VFS Linux : FUSE 3

**Retenu : un système de fichiers FUSE 3**, servi par le service `twake-sync` (crate `fuser`) et monté
dans `~/Twake Drive` (modifiable).

**Fonctionnement**
- **Toutes les opérations passent par le service** : lister, lire, écrire, renommer, supprimer. La
  détection des changements locaux est donc exacte, sans surveillance ni heuristique.
- L'arborescence vient de la base SQLite : elle reste navigable hors ligne.
- Lire un fichier non téléchargé déclenche son téléchargement dans le **cache de contenu**
  (`~/.cache/twake-desktop/`), puis la lecture continue. Hors ligne, la lecture échoue avec une erreur
  d'entrée-sortie, et l'interface affiche une notification claire.
- Les écritures vont dans un fichier de travail du cache. À la fermeture (`release`), le fichier est
  marqué « modifié », et l'envoi part après un court délai pour regrouper les enregistrements successifs.
- **États visibles par tout le monde** : le service expose l'état de chaque fichier en attribut étendu
  (`user.twake.state`, lisible par `getfattr`). L'extension Nautilus (en Python) le lit pour afficher les
  emblèmes et ajouter « Toujours conserver » / « Libérer de l'espace » au menu. Même principe plus tard
  pour Dolphin (KDE).
- Quand un fichier change sur le serveur, le service invalide le cache du noyau (notifications FUSE),
  pour que les applications relisent la nouvelle version.

**Limites connues**
- Il faut `fusermount3` sur le système, donc pas de Flatpak (son bac à sable n'autorise pas FUSE) :
  on distribuera en paquets deb et rpm, et en AppImage. **Pas de mode de repli** (décision du
  2026-12-13) : FUSE est une dépendance déclarée, et l'application explique le problème s'il manque.
- Les applications qui surveillent un dossier avec inotify ne voient pas les changements distants en
  direct (limite de FUSE).
- L'affichage des emblèmes par les versions récentes de Nautilus (45 et suivantes) est **à vérifier** :
  l'API existe toujours (`add_emblem`), mais son rendu a varié selon les versions.

**Écartés**
- **Dossier synchronisé classique** (approche de cozy-desktop) : pas de fichiers à la demande, et la
  surveillance de dossier sous Linux est une source de bugs connue (détection des déplacements).
- **Module GVfs** : seules les applications GNOME le voient vraiment ; les autres passent par un pont FUSE lent.
- **Module noyau** : hors de question.

### 3.5 Base locale : SQLite, avec la sémantique de révisions de CouchDB

_Section revue le 2026-12-13 à la suite de la question de Ben (« pourquoi pas une base de type
CouchDB, dont le mécanisme de révisions donne facilement les documents modifiés depuis la dernière
synchro ? »), après lecture du code de cozy-desktop et de cozy-stack._

#### Ce que font cozy-desktop et la plateforme aujourd'hui (constaté dans le code)

- **Côté serveur**, le mécanisme de révisions de CouchDB est bien la base de tout : chaque document
  `io.cozy.files` a un `_rev`, et le flux `GET /files/_changes?since=<seq>` donne tout ce qui a changé
  depuis la dernière position connue. **Ce mécanisme ne dépend pas de la base locale** : n'importe quel
  client qui garde `last_seq` et le `_rev` de chaque élément en profite.
- **cozy-desktop** stocke ses métadonnées dans **PouchDB** (LevelDB), mais **ne réplique pas** avec le
  serveur au sens CouchDB. Son observateur distant lit `GET /files/_changes` (position `remoteSeq`
  gardée dans PouchDB), puis son composant `Merge` réécrit les documents à sa façon dans PouchDB. Son
  composant `Sync` consomme ensuite **le flux de changements local de PouchDB** (position `localSeq`) :
  c'est sa file d'opérations. Les documents locaux sont **indexés par chemin** (`_id` construit à
  partir du chemin normalisé selon l'OS, `core/metadata.js`), avec des vues `byPath` et `byRemoteId`.
  Des compteurs `sides: {target, local, remote}` indiquent quel côté est en retard. C'est l'équivalent
  du modèle à trois états proposé ici.
- **La plateforme sait répliquer `io.cozy.files` en lecture** vers PouchDB : routes
  `/data/io.cozy.files/_changes`, `_bulk_get`, `_revs_diff` et `_local` (`web/data/replication.go`).
  Les applications mobiles Twake s'en servent pour leur base hors ligne (`docs/decisions.md`,
  2026-12-01). **L'écriture est interdite** par cette voie : `POST /data/io.cozy.files/` renvoie 403
  « reserved » (test `VFSDoctype`). Tout envoi passe par l'API `/files` (contenu, md5, `If-Match`).

#### Ce qu'on garde de CouchDB, quelle que soit la base

1. La position `last_seq` de chaque flux (Drive personnel, et un flux par drive partagé :
   `/sharings/drives/:id/_changes`), et le `_rev` serveur de chaque élément : c'est ce qui permet de
   ne récupérer que les changements, et ce que le serveur vérifie avec `If-Match`.
2. **Un compteur de changements local** (`local_seq`, croissant), mis à jour à chaque écriture d'un
   élément, comme le `update_seq` de PouchDB. « Qu'est-ce qui a changé localement depuis X ? » est
   une simple requête indexée. Le planificateur, le panneau et l'API locale (ci-dessous) s'en servent.
3. Des écritures **transactionnelles** et un journal d'opérations rejouable.

#### Options comparées

| | **A. SQLite + sémantique CouchDB** (proposé) | **B. PouchDB, en reprenant le moteur de cozy-desktop** |
|---|---|---|
| Changements serveur depuis la dernière synchro | `last_seq` + `_rev` (identique) | `remoteSeq` + `_rev` (identique) |
| Changements locaux depuis X | colonne `local_seq` indexée | flux de changements local de PouchDB |
| Langage imposé | aucun (Rust proposé) | **JavaScript** : il n'existe pas de PouchDB en Rust, Swift ou Go |
| macOS | service Rust permanent, tenu en marche par macOS (ADR 037, proposé) | processus Node permanent, plus lourd en mémoire, sans quoi le Finder ne peut plus ouvrir de fichier |
| Requêtes d'arborescence (sous-arbre épinglé, plus gros fichiers du cache, LRU) | SQL indexé | Mango ou vues ; filtrage en mémoire au-delà des index (cf. `docs/pouchdb-quirks.md` de cozy-stack) |
| Identité | identifiant serveur (clé primaire) | chemin normalisé (un déplacement = supprimer + recréer le document local) |
| Reprise de l'existant | cas limites et scénarios de cozy-desktop à porter | code existant réutilisable en partie, éprouvé |
| Drive hors ligne (fenêtre PWA) | via une API locale compatible CouchDB servie par le service (voir plus bas) | réplication PouchDB possible, mais base distincte de celle du moteur |

**Proposition : rester sur l'option A.** Le mécanisme de révisions qui fait la force de CouchDB est
du côté serveur, et on l'exploite pleinement. Côté poste, la question est surtout celle du langage
du cœur (§ 3.1). PouchDB imposerait JavaScript et un processus Node permanent derrière l'extension
macOS. Il garderait aussi l'indexation par chemin, que cozy-desktop paie en complexité (renommages,
casse, normalisation).

**Ce que l'option B a pour elle**, et qui mérite ta décision : la réutilisation d'un moteur éprouvé
contre la vraie plateforme, et les compétences JavaScript de l'équipe Twake. Si tu préfères B, le reste
du dossier change surtout pour macOS (extension mince) et pour le langage.

#### Piste à valider pour la partie PWA : une API locale compatible CouchDB
Pour que l'application web Drive fonctionne hors ligne (§ 5 du cahier des charges), le service pourra
exposer en local, en **lecture seule**, le sous-ensemble du protocole de réplication que
la plateforme expose déjà (`_changes`, `_all_docs`, `_bulk_get`, `_revs_diff`, `_local`), à partir de
SQLite (`local_seq` jouant le rôle de séquence). cozy-client (`cozy-pouch-link`) pourrait alors
répliquer depuis le poste comme il le fait depuis le serveur. À étudier avec la partie PWA.

#### Schéma (esquisse)

| Table | Contenu |
|---|---|
| `nodes` | Un élément par ligne, clé = **identifiant serveur** (ou identifiant temporaire tant qu'il n'est pas envoyé). Trois jeux de colonnes : **distant** (parent, nom, `_rev`, md5, taille, date, `seq` du flux), **local** (dernier état vu sur le poste), **base** (dernier état synchronisé). Plus : `local_seq`, état de synchro, épinglé, hydraté, conflit, identifiant du drive (personnel ou partagé). |
| `ops` | Journal des opérations à exécuter (envoi, téléchargement, déplacement, corbeille…), avec dépendances, tentatives et dernière erreur. **C'est la file d'attente hors ligne.** |
| `cache` | Contenus présents sur le poste : révision, taille, dernier accès (éviction), épinglé. |
| `feeds` | Une ligne par flux de changements (Drive personnel, chaque drive partagé) avec son `last_seq`. |
| `conflicts` | Conflits ouverts : les deux versions, leur type, la date. |
| `activity` | Activité récente pour le panneau (tampon circulaire, environ 500 entrées). |
| `settings` | Préférences de synchro. |
| `mirror_docs`, `mirror_state` | (2026-12-22, P6 b) Documents d'autres doctypes gardés en local par le **miroir générique** (`core/crates/twake-core/src/mirror.rs`) : document entier, révision, position dans la source. Premier doctype : `io.cozy.sharings` (fiches de partage : membres, règles, droits), lu par la route `/sharings/doctype/io.cozy.files` car l'API de données refuse ce doctype réservé ; vue SQL `sharings`. |

Contrainte d'unicité sur (parent, nom normalisé). La normalisation suit les règles de l'OS du poste :
NFC, insensible à la casse sur Windows et macOS. Elle permet de détecter un conflit de nom avant de
toucher au disque. SQLite fonctionne en mode WAL (lectures concurrentes), avec un fichier par compte ;
sur macOS, il est placé dans le conteneur du groupe d'applications, où seul le service l'ouvre (ADR 037, proposé).

### 3.6 Client de l'API Twake

**Retenu** : client Rust (`reqwest` pour HTTPS, `tokio-tungstenite` pour la WebSocket).

- **Connexion** : OAuth 2 avec enregistrement dynamique du client (`/auth/register`, type « desktop »),
  jetons de rafraîchissement conservés dans le coffre de secrets de l'OS. Le client apparaît dans la
  liste des appareils du compte, d'où l'utilisateur peut le révoquer.
- **Client de type `desktop`** (`client_kind`) : la plateforme réserve des comportements à ces
  clients, décidés en décembre 2026 (`docs/decisions.md` de cozy-stack) : flux filtrés par
  l'antivirus, et l'auteur d'un envoi bloqué garde ses propres changements pour éviter des 412 sans
  fin. Twake Desktop doit s'enregistrer comme tel et respecter ces règles, comme cozy-desktop.
- **Changements distants** : `GET /files/_changes?since=<last_seq>&include_docs=true&include_file_path=true`.
  Au premier lancement, `since=0` ramène toute l'arborescence par pages. La WebSocket `/realtime`
  (abonnement à `io.cozy.files`) sert de **signal** pour interroger le flux plus tôt. Elle n'est jamais
  la source de vérité, car une connexion peut perdre des messages. S'y ajoutent une interrogation
  périodique et une interrogation au retour du réseau.
- **Envois** : création `POST /files/:dir-id?Type=file&Name=…`, mise à jour `PUT /files/:id`, toujours
  avec `Content-MD5` (le serveur vérifie l'intégrité, 412 en cas d'écart) et `If-Match: <révision>` (412
  si quelqu'un a modifié le fichier entre-temps, d'où la détection de conflit côté serveur).
- **Drives partagés** : un flux de changements par drive (`GET /sharings/drives/:id/_changes`, même
  format que `/files/_changes`), chacun avec sa position `last_seq`. Un drive situé dans un autre drive ou dans
  un dossier partagé avec nous n'est montré qu'à cet endroit (son flux n'est pas lu), avec un lien local dans
  « Drives partagés » (ADR 027, P50).
- **Déplacements et renommages** : `PATCH /files/:id` (`name`, `dir_id`) avec `If-Match`. Les
  déplacements vers ou depuis un **drive partagé** passent par `POST /sharings/drives/move` (422 sinon).
- **Suppressions** : toujours vers la **corbeille** du Drive (`DELETE /files/:id`), jamais de
  suppression définitive par le client.
- **Versions** : la plateforme conserve d'anciennes versions (`old_versions`, restauration par
  `POST /files/revert/:id/:version-id`), mais pas toutes : par défaut, 20 au plus par fichier, et pas une version
  remplacée moins de 15 minutes après la dernière gardée. Les résolutions de conflit ne s'appuient donc pas dessus :
  la version écartée va à la corbeille (§ 4.5).

---

## 4. Stratégie de synchronisation

### 4.1 Principes

1. **L'identité d'un élément, c'est son identifiant serveur**, pas son chemin. Un renommage ou un
   déplacement ne change que les colonnes `parent` et `nom`. cozy-desktop indexe par chemin, et une
   bonne partie de sa complexité (et de ses bugs historiques) vient de là.
2. **Trois états par élément** : *base* (dernier état synchronisé), *local*, *distant*. Comparer
   local à base dit ce qui a changé sur le poste, comparer distant à base ce qui a changé sur le
   serveur. Si les deux ont changé, c'est un conflit potentiel, sans heuristique de date.
3. **Planifier, puis exécuter.** Un planificateur compare les états et produit des opérations dans le
   journal `ops`. Un exécuteur les applique une à une. Chaque opération est **idempotente** et
   enregistrée avant d'être exécutée : après un plantage ou une coupure, on reprend là où on en était.
4. **Ne jamais perdre de données.** Pas de suppression définitive. Toute version écartée reste
   récupérable (corbeille de Twake Drive). Un fichier modifié localement et
   pas encore envoyé n'est jamais écrasé ni libéré.

### 4.2 Changements distants

- Lecture du flux `_changes` depuis `last_seq`, application à l'état *distant*, puis planification.
- Déclencheurs : événement temps réel, minuteur (toutes les 30 à 60 s), retour du réseau, réveil du poste.
- Un fichier distant modifié et non présent localement : seules ses métadonnées changent (taille,
  date du fichier fantôme), aucun téléchargement.
- Un fichier distant modifié et présent localement : s'il est épinglé ou en cache, on télécharge la
  nouvelle version (le cahier des charges demande de rafraîchir les fichiers conservés). S'il est en
  cours d'édition locale, c'est un conflit (§ 4.5).
- _Précisé le 2026-12-22 (drives partagés, `analyses/adr-cozy-desktop-drives-partages.md` § 6)_ : un tour lit
  **tous** les flux (Drive personnel, puis chaque drive) avant d'appliquer les **suppressions** signalées par les flux
  de drives (un flux de drive signale comme supprimé tout ce qui sort du drive, y compris un élément passé dans un
  autre drive du même propriétaire, qui garde son identifiant) : la ligne, son inode, son cache et son épinglage
  suivent l'élément quel que soit l'ordre de lecture. Un dossier qui arrive par un autre flux emmène ses
  descendants ; un dossier inconnu reçu d'un flux de drive est **listé** par la route du drive (le flux n'en donne
  pas les fichiers). Un drive illisible (5xx, ou refusé alors qu'il est encore listé) n'arrête plus le reste : il
  est nommé dans l'état (`drive_unavailable`) et seules les suppressions des autres drives du même propriétaire
  attendent (décision P34).
- _Précisé le 2026-12-26 (durée d'un tour)_ : le flux du Drive personnel est lu d'abord, seul : ce qui en est sorti pour un drive est alors déjà dans le flux de ce drive. Les flux des drives sont ensuite demandés **quatre à la fois** et appliqués l'un après l'autre (`twake_core::sync::Drives`) : un par un, un tour sans aucun changement dure un aller-retour par drive. Mesuré avec 21 drives et 140 ms de délai par demande (moyenne de quatre tours) : 3,9 s un par un, 1,3 s quatre à la fois. D'un drive refusé au tour précédent, seule la racine est demandée, jusqu'à ce qu'elle réponde : sinon sa page suivante (jusqu'à 5 000 changements) serait redemandée à chaque tour. Le dossier reçu par un partage n'est demandé au serveur que la première fois : son identifiant ne change pas.

### 4.3 Changements locaux

| OS | Comment on les détecte |
|---|---|
| Linux (FUSE) | Chaque opération passe par le service : création, écriture puis fermeture, renommage, suppression. |
| macOS (File Provider) | Appels `createItem`, `modifyItem` et `deleteItem` de macOS, avec la version de départ. |
| Windows (Cloud Files) | Surveillance du dossier plus état « synchronisé / non » de chaque fichier fantôme. Les déplacements sont reconnus grâce à l'identifiant de fichier NTFS, qui survit au renommage. |

**Enregistrements « atomiques »** : Word, LibreOffice et beaucoup d'éditeurs enregistrent en écrivant
un fichier temporaire, puis en le renommant par-dessus l'original. Le service doit reconnaître ce
motif et le traiter comme **une nouvelle version du même fichier**. Sinon, il verrait une suppression
plus une création, et l'historique des versions serait perdu. Les fichiers temporaires connus
(`~$*`, `.~lock.*#`, `*.tmp`, `.DS_Store`, `Thumbs.db`…) sont ignorés.

### 4.4 Règles du planificateur

| Côté poste (local / base) | Côté serveur (distant / base) | Action |
|---|---|---|
| modifié | inchangé | envoyer |
| inchangé | modifié | appliquer localement (métadonnées, et contenu si présent) |
| modifié | modifié, **même md5** | rien à transférer, mettre à jour la base |
| contenu modifié | contenu modifié | **conflit de contenu** (§ 4.5) |
| modifié | supprimé (corbeille) | **restaurer** avec la version locale |
| supprimé | modifié | **retélécharger** (la version distante n'est pas perdue) |
| renommé ou déplacé | renommé ou déplacé autrement | le nom du serveur l'emporte ; le nom local est proposé à l'utilisateur |
| créé | créé avec le même nom (autre fichier) | suffixe de conflit sur la version locale |
| déplacé dans un dossier | dossier supprimé | restaurer le dossier parent |
| dossier supprimé (`rm -r`) | un fichier dedans modifié | le fichier **et ses dossiers** reviennent, à leur place ; les autres éléments supprimés le restent (_2026-12-16_, BUG-EDGE-4) |
| A déplacé dans B | B déplacé dans A (cycle) | l'arborescence du serveur l'emporte : le déplacement local est annulé, signalé (`move_cancelled`) ; rien ne disparaît (_2026-12-16_, BUG-EDGE-3) |
| modifié | dossier parent et fichier mis à la corbeille | seul le dossier le plus haut est restauré (il ramène son contenu), puis la modification part (_2026-12-16_, BUG-EDGE-6) |

### 4.5 Conflits : rien n'est perdu

Dès qu'un conflit de contenu est détecté :
1. La version locale est renommée `Nom (conflit <prénom> AAAA-MM-JJ).ext` et **envoyée tout de suite**
   comme un nouveau fichier, dans le même dossier.
2. La version du serveur garde le nom d'origine et est téléchargée.
3. Le conflit est enregistré (table `conflicts`), signalé dans le panneau, et une notification est envoyée.

La résolution (maquette, écran 5) ne fait que **ranger** :
- **Conserver les deux** : on enlève simplement le marquage « conflit ».
- **Garder ma version** : la copie de conflit est envoyée comme nouvelle version du fichier d'origine, puis
  mise à la corbeille. _Précisé le 2026-12-26_ : avant cet envoi, la version du serveur qu'il remplace est
  **mise de côté** : copiée par le serveur lui-même (`POST /files/:id/copy`, rien n'est téléchargé) sous le nom
  `Nom (version écartée AAAA-MM-JJ).ext`, et cette copie va aussitôt à la corbeille. L'historique ne la garderait
  pas toujours (§ 3.6). Tant que ce n'est pas fait (réseau, droits, quota), l'envoi ne part pas.
- **Garder la version du serveur** : la copie de conflit va à la corbeille (restaurable 30 jours).

Dans un drive partagé, c'est la corbeille du compte à qui appartient le drive.

Le serveur confirme lui-même les conflits : un `If-Match` périmé renvoie 412. L'exécuteur remet alors
l'opération au planificateur, qui la traite comme un conflit potentiel.

### 4.6 File d'attente hors ligne

- Les opérations restent dans `ops` tant qu'elles n'ont pas réussi, avec leurs **dépendances** : un
  fichier créé dans un dossier lui-même créé hors ligne attend que le dossier ait reçu son identifiant
  serveur. Les identifiants temporaires sont alors remplacés partout.
- Les opérations successives sur un même élément sont **fusionnées** (trois enregistrements donnent
  un seul envoi ; créer puis supprimer, aucune opération).
- Erreurs : réseau → attente du retour du réseau ; 412 → replanification (conflit possible) ; 409 (nom
  déjà pris) → suffixe ; 413 (quota) → erreur signalée à l'utilisateur, l'opération reste en attente ;
  403 → droits insuffisants (dossier partagé en lecture seule), signalé. Nouvelles tentatives avec
  délai croissant.
- _Précisé le 2026-12-16 (BUG-EDGE-5)_ : **erreurs transitoires du serveur** (5xx, 429, 408) → l'opération
  reste en attente, retenue avec un délai croissant (2 s, 4 s, 8 s… plafonné à 10 min, plus 25 % d'aléa ; un
  `Retry-After` du serveur l'emporte, plafonné à 1 h), sans bloquer les autres ; première erreur inscrite dans
  l'activité (`sync_retry`) ; l'état n'est **jamais « à jour »** pendant l'attente (`error`, `error_kind:
  server_unavailable`, `retry_at`). Même règle pour un cycle entier (flux des changements en 5xx) : nouvel essai
  seul, avec le même délai. Les erreurs qui ne peuvent pas réussir en réessayant (4xx autres que 409, 412, 413)
  mettent l'opération en `failed`, inscrite dans l'activité (`sync_error`) et comptée dans l'état
  (`failed_ops`) ; `ops.retry` la relance. Dans tous les cas le contenu local reste lisible dans le montage
  (il est lu depuis le dossier « en attente d'envoi ») et un nouvel enregistrement relance l'envoi.
- _Précisé le 2026-12-16_ : **ordre des opérations dépendantes**. Un déplacement dont le nom de destination est
  encore tenu sur le serveur par un élément lui-même en partance attend celui-ci ; une chaîne qui se referme
  (noms échangés par un nom temporaire : a→t, b→a, t→b) est cassée en passant d'abord un des éléments par un nom
  temporaire (`a.twake-swap-<n>.txt`), sans conflit (BUG-EDGE-2). Une restauration attend celle d'un dossier
  parent lui aussi à la corbeille (BUG-EDGE-6). Les dossiers créés le sont avant leur contenu (déjà le cas).
- _Précisé le 2026-12-22 (P35)_ : un **403 dans un drive partagé** (droits passés en lecture seule, par exemple)
  ne met plus l'opération en `failed` : elle est gardée (`refused`, contenu lisible), réessayée toutes les 10 min
  et tout de suite quand le drive redevient inscriptible, avec **une** alerte par drive (`write_refused`) et deux
  actions : « Envoyer maintenant » (`drives.refused.send`) et « Annuler » (`drives.refused.cancel` : contenus dans
  « Récupérés/<drive> », éléments revenus à la version du serveur). Dans un drive en lecture seule, un conflit de
  contenu ne fait pas de copie de conflit (elle serait refusée) : la version du serveur reste, la nôtre va dans
  « Récupérés/<drive> » (ADR 021). Un déplacement entre drives repris après une réponse perdue vérifie d'abord la
  destination (pas de doublon).
- L'état « en attente d'envoi » de l'Explorateur et du panneau vient directement de cette file.

### 4.7 Cas particuliers à traiter

- **Noms de fichiers incompatibles** entre OS : Windows interdit `: * ? " < > |`, les points et espaces
  finaux et les noms réservés (`CON`, `NUL`…). Il faudra une correspondance réversible ou un
  avertissement (cozy-desktop a déjà une liste de ces cas).
- **Renommage qui ne change que la casse** sur Windows et macOS (systèmes insensibles à la casse).
- **Normalisation Unicode** (NFC / NFD) sur macOS.
- **Chemins longs** sous Windows (plus de 260 caractères).
- **Gros fichiers** : la reprise d'un envoi interrompu n'apparaît pas dans la documentation de l'API.
  _À vérifier_ ; sinon, un envoi coupé repart de zéro.
- **Dossiers partagés et drives partagés** : droits en lecture seule, règles de déplacement propres
  (`/sharings/drives/move`).
- **Liens symboliques** : ignorés. **Bit exécutable** : conservé (champ `executable`), dans les deux sens
  (`chmod +x` / `-x` envoyé depuis le 2026-12-16, BUG-EDGE-1).
- _2026-12-15_ : traités côté cœur et Linux, voir les ADR 019 (déplacements entre drives par
  `/sharings/drives/move`), 020 (politique des noms entre systèmes), 021 (« Récupérés » après un plantage ou un
  partage retiré) et 022 (invalidation du cache du noyau) ; envois en flux et connexion limitée dans
  `core/README.md` (« Comblement des manques »).

---

## 5. Cache et hors ligne

### 5.1 Où est stocké le contenu

| OS | Contenu des fichiers téléchargés | Qui peut le libérer |
|---|---|---|
| Windows | Dans le fichier fantôme lui-même (fichier NTFS hydraté) | Le service, l'utilisateur (« Libérer de l'espace »), l'Assistant Stockage |
| macOS | Stockage géré par macOS | Le service (`evictItem`), l'utilisateur, macOS si le disque manque d'espace |
| Linux | Cache de contenu du service (`~/.cache/twake-desktop/`), indexé par identifiant et révision | Le service, l'utilisateur |

### 5.2 Correspondance des états

| État (maquette) | Windows | macOS | Linux |
|---|---|---|---|
| En ligne seulement | fichier fantôme non hydraté (nuage natif) | non téléchargé (nuage natif) | `user.twake.state=online` + emblème |
| En cache | hydraté, non épinglé (coche vide native) | téléchargé | `cached` |
| Toujours disponible | épinglé (coche pleine native) | `contentPolicy` « conserver » ; décoration sur l'élément choisi, pas sur ce qu'il contient | `pinned` |
| En attente d'envoi | « non synchronisé » + propriété personnalisée | décoration | `pending` |
| Synchronisation en cours | flèches natives pendant le transfert | progression native | `syncing` |
| En conflit | propriété personnalisée (icône) | décoration | `conflict` |

### 5.3 Préchargement et cache automatique

- **Préchargé** (épinglé) : drapeau sur un dossier ou un fichier, hérité par les enfants. Un
  téléchargeur d'arrière-plan récupère tout ce qui manque et suit les nouvelles versions. Jamais libéré
  automatiquement.
- **Cache automatique** : tout fichier ouvert reste présent. Au-delà de la limite choisie (10 Go par
  défaut) ou sous le seuil d'espace libre, les fichiers les moins récemment ouverts sont libérés.
- **Jamais libérés**, quel que soit le réglage : les fichiers en attente d'envoi ou en conflit. Leur
  contenu est gardé dans un **dossier séparé « en attente d'envoi »**, que le nettoyage du cache ne
  touche jamais ; il rejoint le cache une fois envoyé (décision de Ben, 2026-12-14). Sur macOS, qui tient
  lui-même les contenus, les deux fichiers d'un conflit restent téléchargés jusqu'à sa résolution ; la
  copie, un fichier nouveau pour lui, y arrive dans la minute, même si le conflit est réglé avant.
- **Suppression d'un dossier** (`rm -r`, corbeille de l'explorateur) : une seule mise à la corbeille du
  dossier côté Twake, restaurable d'un bloc, et non une opération par fichier (décision de Ben).
- **Hors ligne**, lire un fichier non téléchargé renvoie `EIO`, avec une notification explicite.
- Les commandes de l'OS (« Toujours conserver », « Libérer de l'espace ») et les préférences de l'application
  pilotent le **même état** dans la base.

### 5.4 Détection du réseau

- Événements réseau de l'OS, plus une **sonde** vers l'instance Twake : un Wi-Fi « connecté » sans
  accès réel compte comme hors ligne.
- Connexion limitée (détectée par Windows, macOS et NetworkManager) : on envoie, mais on ne précharge
  pas (réglable).
- Hors ligne, ouvrir un fichier « en ligne seulement » échoue proprement : erreur « réseau
  indisponible » de Cloud Files sous Windows, `serverUnreachable` de File Provider sous macOS, erreur
  d'entrée-sortie sous Linux. Le service envoie en même temps une notification explicite.

---

## 6. Panneau de la barre système

**Retenu : l'icône de barre système d'Electron (`Tray`)**, avec deux comportements selon l'OS.

| OS | Clic sur l'icône | Contenu |
|---|---|---|
| Windows | Ouvre une **fenêtre sans cadre** ancrée au-dessus de l'icône (position calculée à partir de `tray.getBounds()`), qui se ferme quand elle perd le focus | Panneau riche de la maquette : état, activité récente, file d'attente, conflits, accès rapides |
| macOS | Même chose, ancrée sous l'icône de la barre des menus | Idem ; icône « template » (noir et blanc, suit le thème) |
| Linux | **Menu natif** seulement | État, activité récente (sous-menu), « Afficher l'activité » (petite fenêtre), pause, préférences, quitter |

**Pourquoi un comportement à part sous Linux** : les environnements de bureau Linux affichent les icônes
par le protocole StatusNotifierItem (AppIndicator). La documentation d'Electron indique que **le clic
n'y est pas fiable** et qu'une icône sans menu contextuel n'est pas affichée. Il faut donc toujours un
menu, qui ne peut contenir que du texte.

**Autres contraintes**
- **GNOME « pur »** (Fedora par exemple) n'affiche aucune icône sans l'extension AppIndicator (présente
  par défaut sur Ubuntu). Si aucune zone de notification n'est détectée, l'application ouvre sa fenêtre
  d'activité au démarrage et s'appuie sur les notifications.
- **Windows 11** range les nouvelles icônes dans le menu de débordement. L'assistant de premier
  lancement explique comment l'épingler, car on ne peut pas le faire par programme.
- Certaines versions d'Electron ont eu des régressions sur l'icône Linux (Wayland) : à surveiller dans
  les tests.
- **Données** : le panneau s'abonne aux événements du service (JSON-RPC) et ne calcule rien lui-même.
  Si le service ne répond pas, il affiche « Service arrêté » avec un bouton pour le relancer.

**Écarté** : une icône native écrite en Rust par OS (crate `tray-icon`). Ce serait du code en double
pour un gain faible ; le comportement d'Electron suffit.

---

## 7. Risques, limites et questions ouvertes

### 7.1 Risques (à lever par les prototypes)

| Risque | Impact | Comment le lever |
|---|---|---|
| Liaison Rust Cloud Files **expérimentale** | Retard sous Windows | Prototype Windows dès le lot 2 ; plan B : couche directe sur `windows-rs` (_levé : plan B retenu, ADR 014_) |
| Fonctions Windows qui exigent une **identité de paquet** (propriétés personnalisées, entrée de premier niveau dans le menu contextuel de Windows 11) | Pas d'icônes « en attente » ou « conflit », menu moins visible | Paquet MSIX « clairsemé » signé ; à vérifier au prototype (lien avec la signature, étape 3) |
| **Surveillance du dossier** sous Windows (déplacements, enregistrements atomiques d'Office) | Mauvaise détection, donc fausses suppressions ou pertes d'historique | Scénarios de test automatisés dans la VM Windows (Word, Excel, Explorateur) |
| **Service macOS absent** (arrière-plan interdit par l'utilisateur, plantage) | Un fichier non téléchargé ne s'ouvre plus | L'application lance les services tant qu'elle est ouverte ; le superviseur les relance (ADR 037, proposé) |
| **Limites de mémoire** de l'extension macOS | Extension tuée par macOS sur un gros Drive | Le moteur est dans le service, l'extension ne fait que relayer ; mesures sur un jeu de données de 100 000 éléments |
| **Emblèmes Nautilus** récents incertains | États invisibles sous GNOME | Test sur Ubuntu 24.04 et Fedora ; repli : états dans le panneau et la fenêtre Drive |
| **Pas de reprise d'envoi** dans l'API (à confirmer) | Gros fichiers sur réseau instable | Vérifier dans cozy-stack ; sinon, demander l'évolution côté plateforme |
| **Drives partagés et partages** (dans la v1) : flux et règles propres | Erreurs 422 et 403 mal gérées, arborescence incohérente | Jeu de données de test avec partages et drives partagés entre plusieurs comptes (étape 3) |

### 7.2 Limites assumées

- Linux : pas de Flatpak (FUSE), pas de mise à jour en direct pour les applications qui surveillent
  le dossier avec inotify.
- macOS : emplacement du Drive imposé, activation manuelle de l'extension.
- Un seul compte Twake par poste en v1 (question ouverte dans la maquette).
- Windows 10 non supporté.

### 7.3 Décisions de Ben (2026-12-13)

1. **Nom et positionnement** : **Twake Desktop NG**, nouvelle version entièrement différente du
   Twake Desktop actuel (cozy-desktop). Réutiliser les bibliothèques de styles Twake et **cozy-ui**
   (ADR 005). Cohabitation possible avec l'ancien client sur un même poste : à détecter et à
   signaler (double synchronisation du même Drive).
2. **OS supportés** : Windows 11 ; macOS 13 et suivants (l'ADR 037 propose 15) ; Linux : Ubuntu 22.04, 24.04 et
   26.04 LTS, Debian 12 et 13, Fedora courante (ADR 006).
3. **Linux sans FUSE** : option A, FUSE obligatoire, pas de mode de repli.
4. **Partages en v1** : dossiers « Partagés avec moi » **et drives partagés** (un flux de changements
   par drive, routes propres, place dans l'arborescence à définir).

## 8. Suite

- **OnlyOffice** (local et collaboratif, bascule) : document séparé `onlyoffice.md` et ADR 007 (proposé).
- **Applications PWA** (dont Drive hors ligne servi par le service local) : document séparé
  `applications-pwa.md` et ADR 018 (proposé, 2026-12-15) : fenêtres dans une partition commune, session web
  gardée par l'assistant, Drive hors ligne par interception de ses requêtes (option C).
- **Environnement de test, build et déploiement** (étape 3) : `../environnement/environnement-de-test.md`
  et ADR 008 à 012 (proposé).
- Le **premier prototype** (étape 4) visera d'abord **Linux / FUSE** : c'est le seul VFS que Claude Code
  peut tester entièrement seul sur le serveur. Viendra ensuite **Windows / Cloud Files** dans une VM
  du serveur. macOS dépend d'un Mac et d'un compte Apple Developer (étape 3).

## 9. Pistes mises de côté (pour plus tard)

### 9.1 Une base locale servie aux applications web Twake
_Idée validée sur le principe par Ben le 2026-12-13, à reprendre quand on traitera les applications
en local (PWA)._

Avoir **tous les doctypes en local** (pas seulement `io.cozy.files`) et les **servir aux applications
web Twake depuis cette base locale**, au lieu du CouchDB du serveur. Le service imiterait la partie
de la plateforme utilisée par cozy-client : le protocole de réplication en lecture (`_changes`,
`_all_docs`, `_bulk_get`, `_revs_diff`, `_local`), et l'interception des appels d'écriture, mis en
file d'attente hors ligne. Les applications verraient alors exactement l'état du poste, modifications
hors ligne comprises.

Points à étudier le moment venu :
- le mode hors ligne de cozy-client (PouchLink) dans les versions web des applications ;
- les doctypes nécessaires à chaque application et leurs permissions ;
- l'écriture : quels doctypes la plateforme accepte par `/data`, résolution des conflits de révision ;
- le transport sans port réseau (interception des requêtes par Electron) ;
- l'alternative : intercepter tous les appels HTTP des fenêtres et y répondre depuis SQLite.

_Repris le 2026-12-15 dans `applications-pwa.md` § 4 : Twake Drive web n'a pas PouchLink, donc la réplication
locale (option B) n'a pas de client ; l'interception des appels (option C) est proposée pour Drive (ADR 018),
la réplication locale reste une piste pour les applications qui répliquent déjà avec PouchLink._

_Premier pas le 2026-12-22 (P6 b) : un **miroir générique** de doctypes dans le service (`mirror.rs` : doctype, source,
sélecteur ; flux `/data/:doctype/_changes` avec position gardée, ou routes de liste comparées par révision pour les
doctypes que l'API de données refuse, comme `io.cozy.sharings`), temps réel comme signal. Les fiches de partage y sont
gardées et servies à la fenêtre Drive hors ligne (`applications-pwa.md` § 9 quinquies). Les autres doctypes pourront
suivre le même chemin. Attention : plusieurs doctypes utiles sont réservés par cozy-stack (illisibles par `/data`,
`model/permission/doctype.go`) ; il faut alors une route dédiée._

## Sources principales

- API fichiers de cozy-stack : <https://docs.cozy.io/en/cozy-stack/files/>
- Temps réel de cozy-stack : <https://docs.cozy.io/en/cozy-stack/realtime/>
- Crate `cloud-filter` (Cloud Files en Rust) : <https://github.com/ho-229/wincs>
- `StorageProviderItemProperty` (propriétés personnalisées Windows) : <https://learn.microsoft.com/en-us/uwp/api/windows.storage.provider.storageprovideritemproperty>
- File Provider, `NSFileProviderContentPolicy` : <https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy>
- Icône de barre système d'Electron (limites Linux) : <https://github.com/electron/electron/blob/main/docs/api/tray.md>
- cozy-desktop (client de synchro existant) : <https://github.com/cozy-labs/cozy-desktop> (lu : `core/pouch`, `core/sync`, `core/metadata.js`, `core/remote/watcher`)
- cozy-stack (code et documentation) : <https://github.com/linagora/cozy-stack> (lu : `web/data/replication.go`, `docs/decisions.md`, `docs/shared-drives.md`, `docs/pouchdb-quirks.md`, `docs/archives/replication.md`)
