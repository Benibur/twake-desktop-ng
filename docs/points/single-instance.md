# Point d'étape — chantier « single-instance »

_Fichier de décisions entre Ben et la session du chantier « single-instance » (créé le 2026-12-30). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : `3518b01c-2baf-41dd-8fd1-afdd75c95c0c`_

## Objet du chantier

- Empêcher que le client desktop tourne en deux exemplaires (vu sur la VM Ubuntu le 2026-12-30 : deux instances depuis le 2026-12-24, deux icônes Twake dans la barre du haut). Sous Linux, le verrou d'instance unique d'Electron est remplacé par le nôtre (`app/src/main/instance.ts`).

## État

- Cause, reproduite sur la VM : le verrou d'Electron sous Linux (ProcessSingleton de Chromium) a deux défauts. (1) Un nouveau lancement qui n'arrive pas à joindre le socket de l'instance lancée ne la reconnaît pas comme le même programme (Chromium compare le nom de l'exécutable à « chrome ») et prend le verrou aussitôt. (2) Une instance qui se termine efface les fichiers du verrou, même s'ils appartiennent à une autre instance. Après ça, l'instance restante n'a plus de verrou et chaque lancement en démarre une nouvelle. Le 2026-12-24, des relances de l'application faites depuis SSH (`tdesk-demo-app*`) ont dû produire cet enchaînement ; le raccourci GNOME du lanceur (`--launcher`) a ensuite démarré la seconde instance.
- Correctif : un socket Unix par dossier de données dans `$XDG_RUNTIME_DIR` (privé à l'utilisateur, vidé à la déconnexion). L'instance lancée l'écoute ; un nouveau lancement lui transmet sa ligne de commande (lanceur, fichiers à ouvrir, Accueil) puis se termine, avant la relance X11. Seul le propriétaire retire le socket (comparaison d'inode) ; un socket orphelin (plantage) est détecté et remplacé. Windows et macOS gardent le verrou d'Electron.
- Vérifié : 10 tests unitaires (`app/tests/unit/instance.test.ts`), `bin/test fast` vert, e2e du lanceur avec 3 nouvelles vérifications (verrou Electron supprimé, relance `--hidden`) ; paquet 26.1230.916 installé sur la VM Ubuntu : un seul exemplaire après plusieurs `--launcher` et lancements simples, avec et sans relance X11, et reprise après `kill -9`.
- Vu en route, sans lien : deux vérifications de la partie « mock » de l'e2e du lanceur échouent aussi sur `main` (« Hors ligne : en ligne seulement grisé », puis délai dépassé), notées dans `docs/todo.md`.
- PR #57 : Q1 acceptée le 2027-01-01 (ADR 039), fusionnée.
- La VM Ubuntu a maintenant le paquet 26.1230.916 de cette branche (au lieu de 26.1230.725 installé ce matin).

## Approche

- **Q1** `🟢 appliquée` — **Notre verrou à la place de celui d'Electron sous Linux.** Le défaut est dans Electron (Chromium), qu'on ne peut pas corriger nous-mêmes. Options : (a) garder le verrou d'Electron et accepter les doublons après une relance malheureuse ; (b) le remplacer sous Linux par notre socket (fait dans la PR) ; (c) ajouter notre socket en plus du verrou d'Electron, ce qui fait deux mécanismes à garder cohérents.
  - *Recommandation* : (b), déjà testée sur la VM. J'attends ta réponse pour fusionner la PR, puisque c'est un choix d'architecture.
  - <u>**Réponse**</u> : ok, go
  - _Appliquée le 2027-01-01 : ADR 039, PR #57 fusionnée._
