# Point d'étape — chantier « macos »

_Fichier de décisions entre Ben et la session du chantier « macos » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (statuts, une section datée par passage, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : aucune, le chantier est mené par un contributeur extérieur (Michel-Marie Maudet)._

## 1. Objet du chantier

- Livrer la version macOS (lot 10, issue 15) : Twake Drive dans le Finder par une extension File Provider, un service de synchro commun avec Linux, l'application Electron et son paquet. Conception : `decisions/035-macos-service-permanent-extension-relais.md` (proposée).
- Ordre prévu : lever le doute de faisabilité, écrire l'ADR de conception, puis le squelette, le branchement de l'application et la parité avec Linux et Windows.

## 2. Ce qui a été fait

### 2026-12-26 — Première version, telle que l'ADR 035 la définit

- **Où** : branche `stream/macos-app`, pas encore fusionnée. Mode d'emploi dans son `macos/README.md`.
- **Ce qui marche**, dans l'application empaquetée et installée sur un Mac (macOS 27.2.1, Apple Silicon) contre un vrai cozy-stack local : assistant et connexion, activation de l'extension, dossier « Twake Drive » dans le Finder, plusieurs comptes, corbeille avec « Remettre », téléchargement à la demande, « Toujours disponible hors ligne » depuis les Préférences, limite de place, conflits, drives partagés, panneau, préférences, lanceur, jetons dans le Trousseau. Le `.dmg` et le `.zip` se construisent par `bin/build macos`.
- **Ce qui a été éprouvé pour de vrai** : arrêt brutal du service et du superviseur, disque plein, jeton refusé, réseau coupé, compte retiré avec un envoi en attente puis reconnecté, application mise à jour, déplacée, jetée puis remise, activité en arrière-plan interdite.
- **Ce qui n'est pas vérifié** : macOS 15 et 26, un paquet notarisé, Intel, un serveur Twake de production, le démarrage caché à l'ouverture de session.
- **Ce qui manque** : éditeur Office, « Nouveau document », contenu des fichiers dans la fenêtre Drive hors ligne, badges et actions du Finder, index plein texte, mise à jour automatique.
- **Ajouté au Mac sans que l'ADR le demande** : hors du dossier Applications, l'application propose de s'y déplacer ou de quitter (Q6). Les fenêtres des applications Twake s'ouvrent déjà, avec les menus du Mac, mais n'ont pas pu être essayées faute d'applications sur le serveur local.
- **Limites connues et acceptées** : une application déplacée doit être rouverte une fois ; pendant la première synchro d'un compte, l'application dit « Démarrage… » cinq minutes au plus, puis « Service arrêté » même si elle dure encore ; un retrait de compte qui dépasse 30 secondes se termine sans message ; « Supprimer immédiatement » depuis un dossier n'est pas expliqué.
- **Changé pour tous les systèmes** : neuf corrections du moteur, toutes avec un test qui échoue sans elles, dans une branche à part (`stream/corrections-moteur`). La place occupée, l'heure de la dernière synchronisation et le nombre d'éléments sont envoyés à l'application dès qu'ils changent (ils restaient faux jusqu'à l'événement suivant ; pas corrigé dans le service Windows). Dans l'application : reconnecter un compte retiré sans la relancer, ne plus compter deux fois les contenus épinglés, oublier les fichiers récents d'un compte retiré.
- **À reprendre sans attendre le Mac** : depuis la PR 18, le lanceur ne reçoit plus l'état de l'application, sous Linux et Windows aussi. Il garde celui du chargement de sa page : service arrêté ou revenu, compte ajouté ou retiré, il ne le voit pas avant un redémarrage. Corrigé dans la branche, avec un test (`3025a0d`).

### 2026-12-24 — Faisabilité et conception

- **Faisabilité démontrée** (2026-12-24) : un prototype jetable (`prototypes/macos-file-provider`) tourne dans le Finder d'un Mac Apple Silicon, sous macOS 27.2.1, en lecture, en écriture, hors ligne et avec deux comptes. Mesures et mode d'emploi : `prototypes/macos-file-provider/NOTES.md`.
- **Limite de ce premier essai** : tout s'est fait contre un faux serveur local.
- **Conception écrite** (2026-12-24) : ADR 035 (proposé), après quatre séries de questions tranchées par Michel-Marie. L'extension s'arrête quelques secondes après sa dernière activité : un service permanent par compte fait donc la synchro, comme sous Linux et Windows, et l'extension relaie le Finder. Vocabulaire commun : `GLOSSARY.md` à la racine.

## 3. Questions pour Ben

- **Q1** `🟠 à répondre` — Un espace Twake de test pour le Mac, afin de passer d'un cozy-stack local à un vrai serveur ? La fenêtre « Accueil » et la fenêtre Drive, qui ont besoin d'applications installées sur l'espace, n'ont pas pu être essayées sans lui.
  - *Recommandation* : un espace à part sur ton instance de test (par exemple `mac`), comme `winui` pour Windows, pour ne gêner aucun autre chantier.
  - <u>**Réponse**</u> :
- **Q2** `🟠 à répondre` — Quelle équipe Apple signe l'application ? Son identifiant entre dans le conteneur partagé entre l'application et l'extension et dans l'accès au Trousseau : en changer plus tard obligerait les utilisateurs à se reconnecter et à resynchroniser.
  - *Recommandation* : l'équipe Linagora (choix de Michel-Marie, le 2026-12-24).
  - <u>**Réponse**</u> :
- **Q3** `🟠 à répondre` — L'ADR 035 s'écarte de deux décisions que tu as acceptées. (a) ADR 001 : le moteur ne vit plus dans l'extension mais dans un service permanent, parce que macOS arrête l'extension quelques secondes après son dernier travail. (b) ADR 006 : macOS 15 et suivants au lieu de 13, sur Apple Silicon seulement, parce qu'Apple ne corrige plus que macOS 15, 26 et 27. Tu valides les deux ?
  - *Recommandation* : oui aux deux (choix de Michel-Marie, le 2026-12-24). Le code reste compatible Intel, un paquet Intel se décidera sur demande d'un client.
  - <u>**Réponse**</u> :
- **Q4** `🟠 à répondre` — Pour ne pas écrire deux fois le service, le moteur, l'API locale et la recherche de `twake-sync` deviendraient une bibliothèque commune à Linux et macOS, sans changement de comportement sous Linux. C'est ton code : tu relis cette PR avant toute fusion. D'accord sur le principe ?
  - *Recommandation* : oui, dans une PR à part, avant le squelette macOS.
  - <u>**Réponse**</u> :
- **Q5** `🟠 à répondre` — Sur le Mac, les jetons sont dans le Trousseau, que macOS n'ouvre qu'à notre service signé (note de l'ADR 015). Mais n'importe quel programme de la session peut lancer ce service et lui demander le compte (`account show --secrets`), dont la portée est tout l'espace. Linux et Windows en sont au même point : là, un programme lit le coffre directement. On durcit le Mac ?
  - *Recommandation* : accepter pour la première version, puis durcir avant la diffusion publique. Le service vérifierait que le programme qui l'appelle est signé par la même équipe, et le paquet fermerait les options d'Electron qui permettent d'exécuter un script sous notre signature (`ELECTRON_RUN_AS_NODE`, `--inspect`) : l'un sans l'autre ne protège de rien.
  - <u>**Réponse**</u> :
- **Q6** `🟠 à répondre` — Ouverte depuis le `.dmg` ou les téléchargements, l'application affiche « Installer Twake Desktop NG dans le dossier Applications ? », avec « Déplacer dans Applications » et « Quitter », rien d'autre. D'accord ?
  - *Recommandation* : oui. macOS retient l'endroit d'où il lance le superviseur et l'extension : inscrits depuis une image disque, ils disparaîtraient avec elle et le dossier Twake Drive ne répondrait plus.
  - <u>**Réponse**</u> :
