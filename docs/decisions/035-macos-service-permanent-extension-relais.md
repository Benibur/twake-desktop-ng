# 035 — macOS : un service permanent par compte, une extension qui relaie le Finder

_Date : 2026-12-24 — Statut : **proposé** par Michel-Marie Maudet (chantier « macos », `points/macos.md`), à valider par
Ben. Amende les ADR 001 (moteur dans l'extension, XPC) et 006 (macOS 13) ; précise les ADR 002, 003, 012, 015, 020 et 034.
Vocabulaire : `GLOSSARY.md` à la racine du dépôt._

## Contexte
L'ADR 001 embarque `twake-core` dans l'extension File Provider et fait parler l'application à l'extension par XPC. Un
prototype dans le Finder (`prototypes/macos-file-provider/NOTES.md`) a levé le doute de faisabilité. Il a aussi montré que :
- macOS met l'extension au repos 5 à 8 s après la dernière demande et termine son processus environ 20 s après : plus rien
  n'écoute alors le serveur, n'envoie les modifications ni ne tient le verrou de l'éditeur Office (ADR 016) ;
- macOS peut lancer plusieurs processus de l'extension pour un même compte : ils écriraient dans la même base ;
- les suppressions apprises par un processus arrêté trop tôt ne sont jamais transmises au Finder.

Depuis, Linux et Windows ont un service par compte (ADR 034) qui porte la file d'envoi, le temps réel, les conflits, les
verrous et l'index (ADR 028). Tous supposent un processus qui reste en vie.

## Options
1. **Moteur dans l'extension** (ADR 001), plus un programme qui écoute le serveur et la réveille.
2. **Service permanent**, comme sous Linux et Windows ; l'extension ne fait que relayer.
3. **Moteur dans l'application Electron** : le Finder ne peut plus ouvrir un fichier dès que l'application est quittée.

## Décision proposée
Option 2.

```mermaid
flowchart LR
  Finder <--> macOS["macOS (fileproviderd)"] <--> Ext["Extension (Swift)"]
  Ext <-->|"JSON-RPC, socket local"| Svc["Service, un par compte (Rust)"]
  App["Application (Electron)"] <-->|"JSON-RPC, socket local"| Svc
  Sup["Superviseur (Swift)"] -->|"lance et relance"| Svc
  Sup -->|"« du nouveau », libérer un fichier"| macOS
  Svc <--> Twake["Serveur Twake"]
```

**Programmes**
- **Service** : un processus par compte (ADR 034). Seul à ouvrir la base, à parler au serveur et à lire les jetons.
- **Superviseur** : un seul, démarré avec la session par macOS (`SMAppService`, agent de lancement placé dans l'application)
  et relancé s'il tombe. Il lance et relance un service par compte, déclare les dossiers Twake Drive et porte tous les
  appels à `NSFileProviderManager`. La liste des agents est figée dans l'application signée : d'où un superviseur plutôt
  qu'un agent par compte. Si l'utilisateur interdit l'activité en arrière-plan, l'application le lance elle-même et les
  services tournent tant qu'elle est ouverte.
- **Extension** : en Swift, sans état et sans jeton. Elle traduit chaque demande de macOS en une requête au service.
- **Langages** : Swift pour le superviseur et l'extension, Rust pour le service. UniFFI et le module natif Node prévus par
  l'ADR 001 disparaissent.

**Échanges**
- Le JSON-RPC sur socket Unix de Linux, pour l'application comme pour l'extension. Le socket est dans le conteneur du groupe
  d'applications, que macOS protège des autres programmes ; son chemin reste court (104 octets au plus).
- Les contenus ne passent pas par le socket : ils sont clonés (APFS, sans copie) dans un dossier d'échange du même conteneur.
- La base, la file d'envoi et l'index sont dans ce conteneur, un dossier par compte (`accounts/<id>/`).

**Fichiers**
- **Envois** : le service enregistre la modification, répond aussitôt à macOS, puis envoie. L'élément reste marqué « pas
  encore envoyé » (`isUploaded = false`), ce qui interdit à macOS de le libérer. Conflits, pause et reprise sont ceux du moteur
  commun.
- **Contenus téléchargés** : macOS les garde, le service n'en garde pas de copie. L'index lit le texte au passage, pendant le
  téléchargement ou l'envoi.
- **Limite de place** : celle des Préférences, comme sous Windows. Le service choisit les fichiers les moins récemment utilisés,
  le superviseur demande à macOS de les libérer. macOS en libère aussi de lui-même. Un fichier « Toujours disponible hors
  ligne » n'est jamais libéré (`contentPolicy`, macOS 13).
- **Identifiant d'un élément** : son numéro dans la base (`ino`), car le service répond avant que le serveur ait donné le sien.
  Une base reconstruite change donc de génération, et le dossier Twake Drive est redéclaré.
- **Suppressions** : enregistrées dans la base, dans la même transaction que la ligne supprimée, pour que macOS les apprenne
  même après un redémarrage.
- **Noms** : règle de l'ADR 020 § 6 ; le service pose le suffixe, pas macOS.
- **Étiquettes du Finder et date de dernière ouverture** : gardées sur ce Mac, jamais envoyées. Apple interdit de les partager
  entre utilisateurs.

**Corbeille**
- La corbeille du Mac montre la corbeille Twake du compte. « Remettre » restaure le fichier sur le serveur.
- La vider, ou « Supprimer immédiatement », retire le fichier du Mac mais le laisse dans la corbeille Twake : le client ne
  supprime jamais définitivement (ADR 003). L'application l'explique la première fois, car le Finder annonce l'inverse.
- Drive partagé : le serveur annonce la mise à la corbeille aux autres membres comme une suppression. La corbeille du Mac ne
  montre donc que ce qui a été supprimé depuis ce Mac.

**Systèmes et livraison**
- **macOS 15 et suivants, Apple Silicon.** Apple ne corrige plus que macOS 15, 26 et 27, et macOS 26 est le dernier pour Intel.
  Le code reste compatible Intel ; un paquet Intel se décidera sur demande d'un client.
- **Activation obligatoire** de l'extension dans les Réglages, sans mode de repli, comme FUSE sous Linux (ADR 006).
- **Code commun** : le moteur, l'API locale et la recherche du service Linux deviennent une bibliothèque, utilisée par Linux et
  macOS. Windows pourra la reprendre plus tard.
- **Première version** : Twake Drive dans le Finder, plusieurs comptes, corbeille, panneau et préférences. L'éditeur Office et les
  applications Twake ensuite.
- **Signature** : équipe Linagora (Q2 de `points/macos.md`), sur le Mac de Michel-Marie au début ; la CI construit et teste sans
  signer.
- **Tests** : CI GitHub sur macOS 15 et 26 ; Finder sur un Mac (macOS 27) et dans une machine virtuelle macOS 15.

## Options écartées
- **Moteur dans l'extension** : deux processus écrivains, un moteur relancé à chaque réveil, et une deuxième façon de tenir la
  file d'envoi, les verrous et l'index.
- **XPC** : il ne servait qu'à joindre l'extension depuis l'application. Le socket évite un module natif pour Electron et un
  pont pour Rust. XPC contrôlerait la signature de l'appelant ; ici, c'est la protection du conteneur qui en tient lieu.
- **Laisser macOS tenir la file d'envoi** (répondre seulement quand le serveur a le fichier) : la progression s'affiche dans le
  Finder, mais la pause, les conflits et le verrou de l'éditeur seraient à refaire pour le Mac.
- **Un agent de lancement par compte** dans `~/Library/LaunchAgents` : ces fichiers restent si l'application est jetée.
- **Une extension mince derrière un processus Node** (écartée par l'ADR 003 avec PouchDB) : l'objection était que le Finder ne
  peut plus rien ouvrir si ce processus manque. Ici macOS le démarre et le relance, et les fichiers déjà téléchargés restent
  lisibles sans lui.

## Conséquences
- Sans service, un fichier non téléchargé ne s'ouvre pas : l'extension répond « serveur injoignable » et macOS réessaie.
- Un troisième langage entre dans le dépôt (Swift), limité au superviseur et à l'extension.
- Développer l'extension demande un certificat Apple : sans équipe, pas de conteneur partagé, donc pas de socket commun.
- Pendant que macOS enregistre un très gros dossier (environ 140 éléments par seconde dans l'essai), les changements du serveur
  attendent : le seuil « visible en moins de 2 s » ne tient pas à ce moment-là.
- L'architecture (§ 2, 3.1, 3.3, 7) et le guide de portage suivent déjà cette décision ; la description de l'issue 15 reste à
  mettre à jour.

## À prouver dans le squelette
- Le dialogue entre l'extension et le service par le socket, application signée.
- La corbeille du Mac : supprimer, remettre, vider.
- La date de dernière ouverture : macOS la donne-t-il, et assez vite pour la limite de place ?
- Le nom « Twake Drive » dans le Finder, différent de celui de l'application.
- Ce qui reste sur le Mac quand on jette l'application.
