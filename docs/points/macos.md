# Point d'étape — chantier « macos »

_Fichier de décisions entre Ben et la session du chantier « macos » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : aucune, le chantier est mené par un contributeur extérieur (Michel-Marie Maudet)._

## Réponses de Ben

- **2026-12-30** : Ben a répondu « ok » aux six questions (Q1 à Q6), dans le fichier de décisions de son chantier de relecture (`points/contrib-mmaudet.md`, Q1 à Q6) ; reportées ici par sa session. L'ADR 037 passe à « accepté ». Q1 : l'espace `mac` est créé sur la stack de test de Ben (https://mac.cozy.tdesk.dev.sonadresse.com, jeu `small`, Notes et Store installés, `bin/stack reset mac`), mot de passe transmis par Ben en privé. Q5 : le durcissement est inscrit dans `todo.md` comme condition de la diffusion publique.

## Objet du chantier

- Livrer la version macOS (lot 10, issue 15) : Twake Drive dans le Finder par une extension File Provider, un service de synchro commun avec Linux, l'application Electron et son paquet. Conception : `decisions/037-macos-service-permanent-extension-relais.md` (acceptée le 2026-12-30).
- Ordre prévu : lever le doute de faisabilité, écrire l'ADR de conception, puis le squelette, le branchement de l'application et la parité avec Linux et Windows.

## État

- **Où en est le chantier** (2027-01-02) : la faisabilité est démontrée par un prototype jetable (`prototypes/macos-file-provider/NOTES.md`), la conception est écrite (ADR 037, accepté le 2026-12-30 ; vocabulaire dans `GLOSSARY.md`), et une première version la suit, pas encore fusionnée. La bibliothèque commune (Q4) l'est depuis le 2027-01-01 (PR 58). Mode d'emploi dans `macos/README.md`.
- **Ce qui marche**, dans l'application empaquetée et installée sur un Mac (macOS 27.2.1, Apple Silicon) contre un vrai cozy-stack local : assistant et connexion, activation de l'extension, dossier « Twake Drive » dans le Finder, plusieurs comptes, corbeille avec « Remettre », téléchargement à la demande, « Toujours disponible hors ligne » depuis les Préférences, limite de place, conflits, drives partagés, panneau, préférences, lanceur, recherche dans le contenu, menu et badges du Finder, jetons dans le Trousseau. Le `.dmg` et le `.zip` se construisent par `bin/build macos`.
- **Fenêtres des applications Twake**, essayées le 26 décembre sur un serveur monté sur le même Mac, en https, avec les versions publiées d'Accueil, Drive, Notes et Paramètres, et avec OnlyOffice : connexion automatique, aperçu, import et téléchargement, deux comptes, menus et Dock du Mac, coupure du réseau et démarrage hors ligne ; document, tableur et présentation créés, modifiés et enregistrés, document téléchargé en PDF. Non essayés : l'impression jusqu'au papier, le copier-coller entre applications, une modification à plusieurs en même temps.
- **Ce qui a été éprouvé pour de vrai** : arrêt brutal du service et du superviseur, disque plein, jeton refusé, réseau coupé, compte retiré avec un envoi en attente puis reconnecté, application mise à jour, déplacée, jetée puis remise, activité en arrière-plan interdite.
- **Essais du dossier dans le Finder**, à relancer d'une commande sur un Mac (`bin/test macos-finder`, environ 3 minutes) : 147 vérifications, dont enregistrer à la façon de Word et de vim, corbeille, conflit, coupure du réseau et du serveur, recherche. Ils ne tournent pas sur GitHub : macOS demande à l'utilisateur d'activer l'extension.
- **Gros Drive** (110 000 éléments, 26 et 28 décembre, serveur sur le même Mac) : première synchro 20,7 s (seuil 60 s), redémarrage 0,45 s au plus (seuil 5 s), changement du serveur visible en 0,32 s au plus (seuil 2 s), 1 000 changements faits des deux côtés réglés en 13,8 s (seuil 30 s ; 31 à 34 s avant la correction du moteur). Détail : `environnement/mesures-performances.md`, § « macOS ».
- **Serveur hébergé** : essayé en écriture le 30 décembre, sur l'espace `mac` de la stack de test de Ben (Q1). Tous les scénarios de `bin/test macos-finder`, sauf les deux qui coupent le réseau, plus les délais et un fichier de 60 Mo : 152 vérifications sur 152. Un changement du serveur arrive dans le Finder en 0,5 à 1,5 s, un changement du Mac arrive sur le serveur en 0,8 à 1,1 s. L'essai a tout retiré derrière lui. Avant cela, essayé une fois en lecture seule (connexion, dossier, préchargement, lanceur).
- **Ce qui n'est pas vérifié** : le dossier Twake Drive sous macOS 15 et 26 (le code s'y construit et ses tests y passent, sur les machines de GitHub), un paquet notarisé, Intel, l'assistant de connexion avec tous ses droits sur un serveur hébergé (l'essai ci-dessus s'est connecté dans le navigateur, avec l'accès aux fichiers et la lecture des réglages et des applications, donc sans le code envoyé par e-mail), le démarrage caché à l'ouverture de session.
- **Ce qui manque** : éditeur Office, « Nouveau document », contenu des fichiers dans la fenêtre Drive hors ligne, mise à jour automatique.
- **Ajouté au Mac sans que l'ADR le demande** : hors du dossier Applications, l'application propose de s'y déplacer ou de quitter (Q6). Les fenêtres des applications Twake s'ouvrent déjà, avec les menus du Mac ; un document ouvert depuis Drive s'y modifie avec OnlyOffice en ligne, faute d'éditeur local.
- **Limites connues et acceptées** : une application déplacée doit être rouverte une fois ; pendant la première synchro d'un compte, l'application dit « Démarrage… » cinq minutes au plus, puis « Service arrêté » même si elle dure encore ; un retrait de compte qui dépasse 30 secondes se termine sans message ; « Supprimer immédiatement » depuis un dossier n'est pas expliqué.
- **Corrigé pour tous les systèmes, dans des PR à part** : neuf défauts du moteur (PR 33, fusionnée) ; « Garder ma version », qui pouvait effacer la version d'un collègue (PR 36, fusionnée) ; un gros drive partagé dont la première lecture n'aboutissait pas (PR 42, fusionnée) ; le lanceur qui montrait des applications que l'espace cache (PR 43, fusionnée) ; quatorze défauts de l'application (PR 35, fusionnée), dont le lanceur qui ne recevait plus l'état de l'application depuis la PR 18 ; la suite de la relecture des PR 33, 36 et 42 (PR 59, fusionnée) ; les drives partagés lus quatre à la fois (PR 60, fusionnée) ; deux essais du moteur qui échouaient par moments (PR 63, ouverte) ; la version du serveur écrasée quand un fichier est modifié puis supprimé ici pendant qu'un autre le modifie chez Twake (PR 64, ouverte, pas encore dans cette branche).
- **Corrigé dans la branche du portage, pour tous les systèmes** : un document enregistré par renommage pendant qu'une requête sur le même fichier est en route pouvait ne jamais envoyer sa nouvelle version, ou perdre son favori et son « toujours disponible » (BUG-RENAME-1 et 2, catalogue des tests, § 4).
- **Corrigé dans la branche du portage seulement**, avec la bibliothèque commune (Q4) : ce qui change chez Twake apparaît dans le dossier avant la fin de l'envoi de nos propres changements, sous Linux comme sur le Mac (Windows le faisait déjà) ; la place occupée, l'heure de la dernière synchronisation et le nombre d'éléments sont envoyés à l'application dès qu'ils changent (ils restaient faux jusqu'à l'événement suivant ; pas corrigé dans le service Windows).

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
- **Q1** `🔵 répondue` — **Espace Twake de test.** Un espace Twake de test pour le Mac, afin de passer d'un cozy-stack local à un vrai serveur ? Tout a été essayé contre des serveurs montés sur ce Mac ; un espace hébergé ne l'a été qu'en lecture.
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
