# 037 — macOS : un service permanent par compte, une extension qui relaie le Finder

_Date : 2026-12-24, complété le 2026-12-26 avec ce que la réalisation a montré — Statut : **accepté** par Ben le 2026-12-30 (Q1 à Q6 de `points/macos.md`) ; proposé par Michel-Marie Maudet
(chantier « macos »). Portait le numéro 035 jusqu'au 2026-12-26. Amende les ADR 001 (moteur dans l'extension, XPC) et 006
(macOS 13) ; précise les ADR 002, 003, 012, 015, 020 et 034. Vocabulaire : `GLOSSARY.md` à la racine du dépôt._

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

## Décision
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
- **« Twake Drive.app »** : une seconde application, rangée dans la première (`Contents/Helpers`), contient ces trois
  programmes. Le Finder donne aux dossiers le nom de l'application qui contient l'extension : c'est ce qui affiche « Twake
  Drive » et non « Twake Desktop NG ». macOS n'accepte de déclarer un dossier que depuis elle, et ne trouve son extension que si
  elle a été ouverte une fois à sa place actuelle : le superviseur l'ouvre donc, sans rien montrer, à chaque démarrage.
- **Langages** : Swift pour le superviseur et l'extension, Rust pour le service. UniFFI et le module natif Node prévus par
  l'ADR 001 disparaissent.

**Échanges**
- Le JSON-RPC sur socket Unix de Linux, pour l'application comme pour l'extension. Le socket est dans le conteneur du groupe
  d'applications, que macOS protège des autres programmes ; son chemin reste court (104 octets au plus).
- Les contenus ne passent pas par le socket : ils sont clonés (APFS, sans copie) dans un dossier d'échange du même conteneur.
- La base, la file d'envoi et l'index sont dans ce conteneur, un dossier par compte (`accounts/<id>/`).
- **L'application n'ouvre ni ne lit elle-même les fichiers du dossier Twake Drive** : elle le demande au service (`fp.show`).
  Pour macOS, le dossier appartient à « Twake Drive.app ». Une autre application qui y touche, la nôtre comprise, déclenche une
  question à l'utilisateur, et son processus principal reste gelé jusqu'à la réponse. Le service appartient à « Twake
  Drive.app » : il ouvre un fichier en 0,1 s, sans question.

**Fichiers**
- **Envois** : le service enregistre la modification, répond aussitôt à macOS, puis envoie. L'élément reste marqué « pas
  encore envoyé » (`isUploaded = false`), ce qui interdit à macOS de le libérer. Conflits, pause et reprise sont ceux du moteur
  commun.
- **Contenus téléchargés** : macOS les garde, le service n'en garde pas de copie. L'index les lit dans le dossier Twake Drive, une
  fois téléchargés, sans jamais les faire télécharger.
- **Limite de place** : celle des Préférences, comme sous Windows. Le service choisit les fichiers les moins récemment utilisés,
  le superviseur demande à macOS de les libérer. macOS en libère aussi de lui-même. Un fichier « Toujours disponible hors
  ligne » n'est jamais libéré (`contentPolicy`, macOS 13).
- **Identifiant d'un élément** : son numéro dans la base (`ino`), car le service répond avant que le serveur ait donné le sien.
  Une base reconstruite change donc de génération, et le dossier Twake Drive est redéclaré.
- **Suppressions** : enregistrées dans la base, dans la même transaction que la ligne supprimée, pour que macOS les apprenne
  même après un redémarrage.
- **Noms** : règle de l'ADR 020 § 6 ; le service pose le suffixe, pas macOS. Dans un dossier, le premier garde son nom, les
  suivants sont montrés « rapport (2).txt ». Rien ne change chez Twake, même quand on enregistre le fichier numéroté.
- **Étiquettes du Finder et date de dernière ouverture** : gardées sur ce Mac, jamais envoyées. Apple interdit de les partager
  entre utilisateurs.

**Corbeille**
- La corbeille du Mac montre la corbeille Twake du compte. « Remettre » restaure le fichier sur le serveur.
- La vider, ou « Supprimer immédiatement », retire le fichier du Mac mais le laisse dans la corbeille Twake : le client ne
  supprime jamais définitivement (ADR 003). L'application l'explique par une notification la première fois qu'un fichier quitte
  la corbeille du Mac, car le Finder annonce l'inverse. « Supprimer immédiatement » depuis un dossier n'en déclenche pas :
  l'activité montre alors « Mis à la corbeille ».
- Un fichier supprimé sans passer par la corbeille du Mac attend 5 secondes avant de partir dans celle de Twake, deux minutes
  si un autre a déjà pris sa place sur le disque. Beaucoup d'éditeurs enregistrent en remplaçant le fichier, et macOS demande
  alors de supprimer l'un puis de créer l'autre : celui qui prend le même nom entre-temps devient une nouvelle version du
  document, avec son historique et ses partages. Conséquence acceptée : un fichier supprimé ainsi, puis créé de nouveau sous
  le même nom dans ce délai, en est une aussi.
- Drive partagé : le serveur annonce la mise à la corbeille aux autres membres comme une suppression. La corbeille du Mac ne
  montre donc que ce qui a été supprimé depuis ce Mac.

**Départs**
- **Compte retiré** : l'application efface les jetons et la fiche du compte ; le superviseur arrête le service, retire le dossier
  du Finder, puis efface la base. macOS laisse ce qui n'était pas envoyé dans un dossier daté ; l'application dit où il est.
- **Application jetée** : les dossiers quittent le Finder et tout s'arrête en 6 secondes environ. Les données des comptes et les
  jetons restent : une application remise à sa place retrouve tout, modifications non envoyées comprises.

**Systèmes et livraison**
- **macOS 15 et suivants, Apple Silicon.** Apple ne corrige plus que macOS 15, 26 et 27, et macOS 26 est le dernier pour Intel.
  Le code reste compatible Intel ; un paquet Intel se décidera sur demande d'un client.
- **Activation obligatoire** de l'extension dans les Réglages, sans mode de repli, comme FUSE sous Linux (ADR 006).
- **Dossier Applications obligatoire** (Q6 de `points/macos.md`) : ouverte d'ailleurs (image disque, téléchargements), l'application
  propose de s'y déplacer ou de quitter. macOS retient l'endroit d'où il lance le superviseur et l'extension : inscrits depuis une
  image disque, ils disparaîtraient avec elle.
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
- **Les identifiants de signature du service et du superviseur ne changent plus** : le premier ouvre le Trousseau, macOS ne lance
  le second que s'il est signé comme à l'inscription de l'agent. Passer du certificat de développement au Developer ID
  demandera de réinscrire l'agent ; l'application le fait seule (12 s).
- **Une application déplacée mais pas rouverte n'a plus de dossier Twake Drive** : macOS cherche l'extension à l'ancien endroit.
  L'ouvrir une fois suffit.
- **Chaque ouverture de « Twake Drive.app » fait redémarrer l'extension**, ce qui coupe un téléchargement en cours. Le
  superviseur ne la fait donc qu'à son démarrage : ouverture de session, mise à jour.
- **L'éditeur Office devra lire et écrire dans le dossier.** Deux voies : par le service, comme l'ouverture, ou avec
  l'autorisation que macOS demande à l'utilisateur. À trancher à cette étape.

## Prouvé par la réalisation (macOS 27.2.1, Apple Silicon, signature de développement)
- **Le dialogue par le socket** : application et extension signées, deux comptes à la fois, un changement du serveur montré dans
  le dossier en 0,2 s.
- **La corbeille du Mac** : supprimer, remettre (par les menus du Finder, 17 vérifications sur 17) et vider. Rien n'est effacé
  chez Twake.
- **La date de dernière ouverture** : macOS la donne 0,3 s après une ouverture dans le Finder. Un programme qui lit le fichier ne
  la change pas.
- **Le nom « Twake Drive »** dans le Finder et dans les Réglages.
- **L'application jetée, remise, remplacée ou déplacée** : le dossier part ou revient comme décrit plus haut.

**Pas encore vérifié** : le dossier Twake Drive sous macOS 15 et 26 (le code s'y construit et ses tests y passent, sur les
machines de GitHub), un paquet notarisé (mise en quarantaine, « Déplacer dans Applications »), Intel, un serveur Twake de
production (les essais visent un cozy-stack local).
