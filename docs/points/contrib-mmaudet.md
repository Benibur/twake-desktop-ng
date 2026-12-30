# Point d'étape — chantier « contrib-mmaudet »

_Fichier de décisions entre Ben et la session du chantier « contrib-mmaudet » (créé le 2026-12-30). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : `97c13acf-4fc8-4540-9b04-a29ff53e77ee`_

## Objet du chantier

- Prendre en compte les contributions de Michel-Marie Maudet (portage macOS, lot 10) et lui répondre : relire ses PR, faire tourner la CI, les fusionner, répondre aux six questions de sa PR #34 (`docs/points/macos.md` dans sa branche).
- Ses PR ouvertes : #34 (ADR 037, conception macOS), #33 (neuf corrections du moteur), #35 (quatorze corrections de l'application), #36 (« Garder ma version »), et trois qu'il n'a pas citées dans son message : #42 (premier passage d'un gros drive partagé), #43 (lanceur et applications cachées), #52 (connexion d'un compte sous Windows).
- Le code du portage lui-même (branche `stream/macos-app` de son dépôt, 110 commits, environ 21 000 lignes, dont `macos/` en Swift et `core/crates/twake-vfs-macos`) n'a pas encore de PR : il l'ouvre si Q3 est « oui ».

## État

- **2026-12-30** : aucune CI n'a tourné sur ses PR (18 exécutions « en attente d'approbation », réglage du dépôt « premiers contributeurs »). J'ai vérifié qu'on peut l'autoriser sans risque : déclencheur `pull_request` (pas `pull_request_target`), machines de GitHub, droits en lecture seule, aucun secret ; la seule modification de `ci.yml` (#35) ajoute la suite `signin` à la tâche `e2e-app`.
- Relecture des PR en cours (moteur : #33, #36, #42 ; application : #35, #43, #52) ; ses résultats viendront ici.
- Les numéros des questions Q1 à Q6 ci-dessous sont ceux de son fichier `macos.md`, pour que ta réponse se reporte telle quelle.

## Questions de Michel-Marie (PR #34, conception macOS)

- **Q3** `🟠 à répondre` — **Écarts avec les ADR 001 et 006 (bloquant pour lui).** (a) ADR 001 : le moteur sort de l'extension du Finder et passe dans un service permanent, un par compte, comme sous Linux et Windows ; l'application et l'extension lui parlent en JSON-RPC sur socket Unix (celui de Linux) ; UniFFI, XPC et le module natif Node disparaissent ; un superviseur Swift (lancé par macOS avec la session) démarre les services. (b) ADR 006 : macOS 15 minimum au lieu de 13, paquet Apple Silicon seulement (le code reste compatible Intel). Tu valides les deux ?
  - *Recommandation* : oui aux deux. (a) Son constat est conforme au fonctionnement documenté par Apple : l'extension File Provider est lancée à la demande et arrêtée quand macOS veut ; pour apprendre les changements du serveur sans processus permanent, il faudrait des notifications push d'Apple envoyées par cozy-stack, qui ne le sait pas faire. Dropbox, Google Drive et OneDrive ont tous un processus permanent à côté de leur extension. Le service permanent aligne les trois systèmes sur la même architecture (ADR 034 : un service par compte, file d'envoi, verrous Office, index) et réutilise le contrat `app/src/service/contract.ts` tel quel : moins de code propre au Mac. Ce qu'il coûte : un superviseur en Swift (le Swift était de toute façon nécessaire pour l'extension), et un socket protégé seulement par le conteneur du groupe d'applications (c'est sa Q5). L'objection de l'ADR 003 (Finder muet si le processus manque) tombe : macOS relance le superviseur, et les fichiers déjà téléchargés restent lisibles. (b) Apple ne publie plus de correctifs de sécurité que pour macOS 15, 26 et 27, et macOS 26 est le dernier système Intel : supporter 13 et 14 voudrait dire tester sur des systèmes sans correctifs. Seul point à garder en tête : des Mac Intel restent nombreux dans les administrations clientes ; un paquet universel (Intel + Apple Silicon) coûte surtout de la taille et pourra se faire sur demande, comme il le propose.
  - <u>**Réponse**</u> :
- **Q4** `🟠 à répondre` — **Une bibliothèque commune à Linux et macOS.** Le moteur, l'API locale et la recherche de `twake-sync` deviendraient une bibliothèque partagée par les services Linux et macOS, sans changement de comportement sous Linux (Windows garde son service pour l'instant). C'est ton code : il propose une PR à part, que tu (ou une session) relis avant toute fusion. D'accord sur le principe ?
  - *Recommandation* : oui, dans une PR à part avant le squelette macOS, fusionnée seulement avec `bin/test core` et `bin/test e2e` verts sur le serveur (preuve que Linux ne bouge pas). `core/crates/twake-sync/src/rpc.rs` est un point de rencontre fréquent des chantiers (`organisation.md` § 5) : la fusionner vite une fois relue, pour limiter les conflits.
  - <u>**Réponse**</u> :
- **Q2** `🟠 à répondre` — **Équipe Apple qui signe l'application.** Son identifiant entre dans le conteneur partagé application/extension et dans l'accès au Trousseau : en changer plus tard forcerait les utilisateurs à se reconnecter et resynchroniser. Il propose l'équipe Apple de LINAGORA.
  - *Recommandation* : oui, l'équipe LINAGORA (l'application est un produit Twake). À prévoir hors du code : qui, chez LINAGORA, administre ce compte Apple Developer et donne les droits (certificat Developer ID, notarisation) ; au début la signature se fait sur le Mac de Michel-Marie, plus tard dans la CI avec des secrets du dépôt (à décider le moment venu, comme pour Windows).
  - <u>**Réponse**</u> :
- **Q1** `🟠 à répondre` — **Espace Twake de test.** Un espace Twake hébergé pour essayer le Mac contre un vrai serveur ? Il dit que ce n'est plus bloquant : il a essayé Accueil, Drive, Notes et OnlyOffice sur un serveur monté chez lui.
  - *Recommandation* : oui, sans urgence : j'ajoute un jeu `mac` à `bin/stack` (comme `winui` pour Windows) dans ce chantier, et tu lui transmets le mot de passe par un canal privé. C'est notre stack de test (`*.cozy.tdesk.dev.sonadresse.com`), hors SSO, protégée par mot de passe fort, comme prévu par nos règles.
  - <u>**Réponse**</u> :
- **Q5** `🟠 à répondre` — **Qui peut demander les jetons au service.** Sur le Mac, n'importe quel programme de la session peut lancer le service et lui demander le compte avec ses secrets (`account show --secrets`) ; sous Linux et Windows, un programme lit déjà le coffre directement. On durcit le Mac ?
  - *Recommandation* : comme lui : accepté pour la première version, durcissement obligatoire avant la diffusion publique (le service vérifie la signature de l'appelant, et le paquet ferme `ELECTRON_RUN_AS_NODE` et `--inspect` par les « fuses » d'Electron, les deux ensemble). Je l'inscris dans `docs/todo.md` comme condition de diffusion ; les fuses d'Electron valent aussi pour Linux et Windows.
  - <u>**Réponse**</u> :
- **Q6** `🟠 à répondre` — **Dossier Applications obligatoire.** Ouverte depuis le `.dmg` ou les téléchargements, l'application propose seulement « Déplacer dans Applications » ou « Quitter ». D'accord ?
  - *Recommandation* : oui. C'est la pratique courante sur Mac, et nécessaire ici : macOS retient l'emplacement du superviseur et de l'extension ; inscrits depuis une image disque, ils disparaîtraient avec elle.
  - <u>**Réponse**</u> :

## Circuit des PR

- **Q7** `🟠 à répondre` — **Autoriser la CI sur ses PR.** GitHub attend un clic du propriétaire du dépôt pour chaque exécution d'un premier contributeur ; une fois une de ses PR fusionnée, ses exécutions suivantes partent seules. J'ai vérifié que c'est sans risque (voir « État »). Je l'autorise pour la dernière exécution de chacune des sept PR (avec `gh`, à ton nom) ?
  - *Recommandation* : oui, maintenant : la CI est la première chose qu'il attend, et elle est nécessaire à toute fusion.
  - <u>**Réponse**</u> :
- **Q8** `🟠 à répondre` — **Qui fusionne ses PR.** La décision A couvre la PR d'une session sur son propre chantier, pas les PR d'un contributeur extérieur.
  - *Recommandation* : je fusionne moi-même chacune de ses PR de correction quand la CI est verte, que les tests du domaine passent sur le serveur (`bin/test core` pour #33, #36, #42 ; `bin/test e2e` et `bin/e2e app` pour #35, #43, #52) et que ma relecture ne laisse rien d'important ouvert ; je te le signale et je lui réponds sur la PR. Celles qui touchent aux jetons ou à la sécurité attendent ta relecture, comme les nôtres. Ordre : #33, #36, #42 (moteur), puis #43, #52, #35 (application ; je résous le conflit d'une ligne avec #12 au moment de fusionner la seconde) ; #34 une fois tes réponses aux Q1-Q6 reportées dans son `macos.md` et l'ADR 037 passé à « accepté ». La fusion « squash » garde Michel-Marie comme auteur.
  - <u>**Réponse**</u> :
- **Q9** `🟠 à répondre` — **Comment lui répondre.** Ses questions sont dans le fichier `docs/points/macos.md` de sa PR #34, que le Carnet ne voit pas (il n'est pas sur `main`).
  - *Recommandation* : une fois tes réponses données ici, je les reporte dans son `macos.md` par un commit sur sa branche (il a autorisé les modifications des mainteneurs), et je poste sur la #34 un commentaire en français qui les résume, puis un commentaire de relecture sur chaque PR. Je te montre le texte du commentaire de la #34 avant de le publier (dans ce fichier, en nouvelle question).
  - <u>**Réponse**</u> :

## Fond des corrections

- **Q10** `🟠 à répondre` — **« Garder ma version » (#36) : où va la version écartée ?** Le défaut est réel : cozy-stack ne garde pas une version remplacée moins de 15 minutes après la précédente gardée (`fs.versioning.min_delay_between_two_versions`), donc « Garder ma version » peut effacer le travail d'un collègue alors que le dialogue promet l'historique. (a) Corbeille (fait et testé dans la PR) : copie côté serveur « Nom (version écartée AAAA-MM-JJ).ext » mise aussitôt à la corbeille ; garantie, protégée par `If-Match` ; mais la copie apparaît un instant chez les autres membres, et dans un drive partagé elle va dans la corbeille du propriétaire seulement. (b) Historique : étiqueter la version en place (`POST /files/:id/versions?Tags=…`, jamais nettoyée) ; c'est ce que promet le dialogue et l'endroit naturel pour retrouver une version, mais la route ne vérifie pas `If-Match` (course à gérer nous-mêmes), réécrit étiquettes et métadonnées, et reste à écrire.
  - *Recommandation* : fusionner (a) maintenant, qui arrête la perte de données, puis passer à (b) dans un second temps si tu préfères l'historique (c'est mon cas : un utilisateur cherche une ancienne version dans l'historique, pas dans la corbeille). Je compléterai après la relecture de code en cours.
  - <u>**Réponse**</u> :
