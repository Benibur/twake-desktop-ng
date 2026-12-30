# Point d'étape — chantier « macos »

_Fichier de décisions entre Ben et la session du chantier « macos » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : aucune, le chantier est mené par un contributeur extérieur (Michel-Marie Maudet)._

## Réponses de Ben

- **2026-12-30** : Ben a répondu « ok » aux six questions (Q1 à Q6), dans le fichier de décisions de son chantier de relecture (`points/contrib-mmaudet.md`, Q1 à Q6) ; reportées ici par sa session. L'ADR 037 passe à « accepté ». Q1 : l'espace `mac` est créé sur la stack de test de Ben (https://mac.cozy.tdesk.dev.sonadresse.com, jeu `small`, Notes et Store installés, `bin/stack reset mac`), mot de passe transmis par Ben en privé. Q5 : le durcissement est inscrit dans `todo.md` comme condition de la diffusion publique.

## Objet du chantier

- Livrer la version macOS (lot 10, issue 15) : Twake Drive dans le Finder par une extension File Provider, un service de synchro commun avec Linux, l'application Electron et son paquet. Conception : `decisions/037-macos-service-permanent-extension-relais.md` (acceptée le 2026-12-30).
- Ordre prévu : lever le doute de faisabilité, écrire l'ADR de conception, puis le squelette, le branchement de l'application et la parité avec Linux et Windows.

## État

- **Où en est le chantier** (2026-12-26) : la faisabilité est démontrée par un prototype jetable (`prototypes/macos-file-provider/NOTES.md`), la conception est écrite (ADR 037, accepté le 2026-12-30 ; vocabulaire dans `GLOSSARY.md`), et une première version la suit dans la branche `stream/macos-app`, pas encore fusionnée. Son code viendra dans une PR brouillon une fois Q3 tranchée. Mode d'emploi dans son `macos/README.md`.
- **Ce qui marche**, dans l'application empaquetée et installée sur un Mac (macOS 27.2.1, Apple Silicon) contre un vrai cozy-stack local : assistant et connexion, activation de l'extension, dossier « Twake Drive » dans le Finder, plusieurs comptes, corbeille avec « Remettre », téléchargement à la demande, « Toujours disponible hors ligne » depuis les Préférences, limite de place, conflits, drives partagés, panneau, préférences, lanceur, jetons dans le Trousseau. Le `.dmg` et le `.zip` se construisent par `bin/build macos`.
- **Fenêtres des applications Twake**, essayées le 26 décembre sur un serveur monté sur le même Mac, en https, avec les versions publiées d'Accueil, Drive, Notes et Paramètres, et avec OnlyOffice : connexion automatique, aperçu, import et téléchargement, deux comptes, menus et Dock du Mac, coupure du réseau et démarrage hors ligne ; document, tableur et présentation créés, modifiés et enregistrés, document téléchargé en PDF. Non essayés : l'impression jusqu'au papier, le copier-coller entre applications, une modification à plusieurs en même temps.
- **Ce qui a été éprouvé pour de vrai** : arrêt brutal du service et du superviseur, disque plein, jeton refusé, réseau coupé, compte retiré avec un envoi en attente puis reconnecté, application mise à jour, déplacée, jetée puis remise, activité en arrière-plan interdite.
- **Ce qui n'est pas vérifié** : le dossier Twake Drive sous macOS 15 et 26 (le code s'y construit et ses tests y passent, sur les machines de GitHub), un paquet notarisé, Intel, un serveur Twake de production, le démarrage caché à l'ouverture de session.
- **Ce qui manque** : éditeur Office, « Nouveau document », contenu des fichiers dans la fenêtre Drive hors ligne, badges et actions du Finder, index plein texte, mise à jour automatique.
- **Ajouté au Mac sans que l'ADR le demande** : hors du dossier Applications, l'application propose de s'y déplacer ou de quitter (Q6). Les fenêtres des applications Twake s'ouvrent déjà, avec les menus du Mac ; un document ouvert depuis Drive s'y modifie avec OnlyOffice en ligne, faute d'éditeur local.
- **Limites connues et acceptées** : une application déplacée doit être rouverte une fois ; pendant la première synchro d'un compte, l'application dit « Démarrage… » cinq minutes au plus, puis « Service arrêté » même si elle dure encore ; un retrait de compte qui dépasse 30 secondes se termine sans message ; « Supprimer immédiatement » depuis un dossier n'est pas expliqué.
- **Corrigé pour tous les systèmes, à fusionner sans attendre le Mac** : neuf défauts du moteur (PR 33) ; quatorze de l'application (PR 35), dont le lanceur qui ne recevait plus l'état de l'application depuis la PR 18 ; « Garder ma version », qui pouvait effacer la version d'un collègue (PR 36) ; un gros drive partagé dont la première lecture n'aboutissait pas (PR 42) ; le lanceur qui montrait des applications que l'espace cache (PR 43).
- **Corrigé dans la branche du portage seulement**, avec la bibliothèque commune (Q4) : la place occupée, l'heure de la dernière synchronisation et le nombre d'éléments sont envoyés à l'application dès qu'ils changent (ils restaient faux jusqu'à l'événement suivant ; pas corrigé dans le service Windows).

## Conception

- **Q3** `🔵 répondue` — **Écarts avec les ADR 001 et 006.** L'ADR 037 s'écarte de deux décisions que tu as acceptées. (a) ADR 001 : le moteur ne vit plus dans l'extension mais dans un service permanent, parce que macOS arrête l'extension quelques secondes après son dernier travail. (b) ADR 006 : macOS 15 et suivants au lieu de 13, sur Apple Silicon seulement, parce qu'Apple ne corrige plus que macOS 15, 26 et 27. Tu valides les deux ?
  - *Recommandation* : oui aux deux (choix de Michel-Marie, le 2026-12-24). Le code reste compatible Intel, un paquet Intel se décidera sur demande d'un client.
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30)
- **Q4** `🔵 répondue` — **Une bibliothèque commune à Linux et macOS.** Pour ne pas écrire deux fois le service, le moteur, l'API locale et la recherche de `twake-sync` deviendraient une bibliothèque commune à Linux et macOS, sans changement de comportement sous Linux. C'est ton code : tu relis cette PR avant toute fusion. D'accord sur le principe ?
  - *Recommandation* : oui, dans une PR à part, avant le squelette macOS.
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30)

## Signature et serveur d'essai

- **Q2** `🔵 répondue` — **Équipe Apple.** Quelle équipe Apple signe l'application ? Son identifiant entre dans le conteneur partagé entre l'application et l'extension et dans l'accès au Trousseau : en changer plus tard obligerait les utilisateurs à se reconnecter et à resynchroniser.
  - *Recommandation* : l'équipe Linagora (choix de Michel-Marie, le 2026-12-24).
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30)
- **Q1** `🔵 répondue` — **Espace Twake de test.** Un espace Twake de test pour le Mac, afin de passer d'un cozy-stack local à un vrai serveur ? Tout a été essayé contre des serveurs montés sur ce Mac, jamais contre un espace hébergé.
  - *Recommandation* : un espace à part sur ton instance de test (par exemple `mac`), comme `winui` pour Windows, pour ne gêner aucun autre chantier.
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30)

## Sécurité

- **Q5** `🔵 répondue` — **Qui peut demander les jetons.** Sur le Mac, les jetons sont dans le Trousseau, que macOS n'ouvre qu'à notre service signé (note de l'ADR 015). Mais n'importe quel programme de la session peut lancer ce service et lui demander le compte (`account show --secrets`), dont la portée est tout l'espace. Linux et Windows en sont au même point : là, un programme lit le coffre directement. On durcit le Mac ?
  - *Recommandation* : accepter pour la première version, puis durcir avant la diffusion publique. Le service vérifierait que le programme qui l'appelle est signé par la même équipe, et le paquet fermerait les options d'Electron qui permettent d'exécuter un script sous notre signature (`ELECTRON_RUN_AS_NODE`, `--inspect`) : l'un sans l'autre ne protège de rien.
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30)

## Installation

- **Q6** `🔵 répondue` — **Dossier Applications obligatoire.** Ouverte depuis le `.dmg` ou les téléchargements, l'application affiche « Installer Twake Desktop NG dans le dossier Applications ? », avec « Déplacer dans Applications » et « Quitter », rien d'autre. D'accord ?
  - *Recommandation* : oui. macOS retient l'endroit d'où il lance le superviseur et l'extension : inscrits depuis une image disque, ils disparaîtraient avec elle et le dossier Twake Drive ne répondrait plus.
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30)
