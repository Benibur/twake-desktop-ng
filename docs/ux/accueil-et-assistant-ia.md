# Pistes d'UX : écran d'accueil et assistant IA

*2026-12-16. Statut : exploration, à trancher par Ben.*
*Maquettes : pages 8 et 9 de la maquette (`maquette/accueil.html`, `maquette/assistant-ia.html`). Chaque page a ses notes de conception, piste par piste.*

## 1. L'écran d'accueil

### Le problème

L'application fait deux choses très différentes :

- un **client de synchronisation** : le Drive dans l'explorateur, hors ligne, conflits ;
- un **client de toutes les applications Twake** : Mail, Agenda, Chat, Drive… chacune dans sa fenêtre.

La fenêtre principale actuelle (`app/src/renderer/views/Panel.tsx`, mode `main`) empile l'état de la synchro, quatre boutons, la grille d'applications et les onglets d'activité. C'est juste, mais austère, et les deux usages ont le même poids visuel que les réglages.

### Six pistes

Le sélecteur « État de la synchro » montre chaque piste dans quatre états : à jour, synchronisation, hors ligne, conflit.

| Piste | Idée | Pour | Contre |
|---|---|---|---|
| **A. Bureau Twake** | Reprend la home web : fond d'écran, salutation, grande recherche, icônes blanches. Dessous, deux cartes de même poids : « Twake Drive sur cet ordinateur » et « Reprendre ». Une pastille d'état de la synchro en haut à droite. | Familier ; identité Twake ; peu risqué | Moins original |
| **B. Deux portes** | Deux grandes portes illustrées pour l'OS courant : « Vos fichiers dans l'Explorateur » et « Vos applications comme des logiciels ». | Explique les deux usages mieux que tout le reste | Ne sert que les premiers jours |
| **C. Tuiles vivantes** | Chaque application est une tuile qui montre quelque chose. La tuile Drive est le client de synchro (anneau, dossiers hors ligne, derniers fichiers reçus) ; les autres montrent le prochain rendez-vous et les non-lus. | Riche ; les deux usages sont fondus | Une API par tuile ; Mail et Chat sont hors de la stack Cozy |
| **D. Ma journée** | Un fil unique qui mêle synchro et applications : « Alice a modifié X, déjà sur cet ordinateur », une mention Chat, un mail avec pièce jointe → « Enregistrer dans Drive ». | La synchro devient des événements compréhensibles | Le plus coûteux : il faut agréger les notifications de toutes les applications |
| **E. Palette éclair** | Raccourci global (Ctrl Espace) façon Spotlight ou Raycast, pour chercher dans les fichiers (avec leur état local), les applications et leurs contenus, lancer des actions, ou appeler l'assistant (Tab). | Instantané ; la recherche de fichiers marche hors ligne (index SQLite local) | Ne remplace pas un accueil |
| **F. Rail Twake** | Barre verticale flottante au bord de l'écran : les applications avec leurs non-lus, un anneau d'état de la synchro autour de l'icône Drive, et l'assistant. | Twake présent en permanence, comme Teams | Fait doublon avec la barre des tâches et le Dock ; mal vu sous GNOME (ADR 023) ; à proposer en option |

**Proposition :** A comme accueil au quotidien, B au premier lancement, E comme raccourci. C et D en évolution, F en option.

**Principes communs :**

- Nommer les usages par ce que fait l'utilisateur, pas par la technique : « vos fichiers dans l'Explorateur », pas « synchronisation ».
- L'état de la synchro est toujours visible et discret ; il ne prend de la place que quand il demande une action.
- Le fond d'écran, les raccourcis et l'ordre des applications viennent de la home web : on personnalise une seule fois pour le web et le bureau.

### Pistes orientées agents (page 8b, `maquette/accueil-agents.html`)

Demande de Ben : avec l'IA, la workplace n'est plus un portail vers des applications mais **le moyen de collaborer
avec des agents** ; les applications deviennent les outils des agents pour présenter et manipuler documents et
informations. L'unité de travail devient la **mission**, l'utilisateur **confie, arbitre et relit**.

| Piste | Idée | Ce qui existe déjà / ce qu'il faut |
|---|---|---|
| **G. Missions** | Tableau des missions : à cadrer (l'agent pose une question), en cours (ce qu'il fait, avec quels outils), à relire (des documents), terminées (y compris récurrentes). Une entrée unique « Que faut-il faire avancer ? ». | Exécution de tâches longues côté agent ; doctype « mission » à créer |
| **H. Mon équipe, humains et agents** | Les agents présentés comme des collègues : rôle, périmètre, état, autonomie. On confie en **glissant un fichier, même depuis l'explorateur**, sur un agent. « Recruter un agent » remplace le Store. | Assistants cozy-stack (nom, `prompt`, dossier) ; glisser-déposer natif d'Electron |
| **I. La Une** | Un journal du matin écrit par l'assistant : titre, données vivantes (graphique du tableur), ce que les agents ont fait cette nuit (annulable), décisions en attente, version audio. | RAG + agrégation des activités |
| **J. Le parapheur** | Si les agents font, l'humain décide : file de ce qui attend un accord, avec aperçu, « pourquoi » (sources), « ce qui se passera », Approuver / Corriger / Refuser au clavier. Risques explicites (envoi externe, partage). | Chat actions de la stack (`x-user-written` signale l'adresse lue dans un mail) |
| **K. Dossiers qui travaillent** | Un dossier du Drive reçoit un agent ; ce qu'on y dépose, **même depuis l'explorateur**, est lu, rangé, transformé en tâches ; les résultats reviennent en fichiers sur l'ordinateur. Consignes = fichier `Consignes.md` du dossier. | Assistant cozy-stack avec dossier comme base de connaissance (indexé par le RAG) ; manque l'exécution sur événement et les actions |
| **L. Vues générées** | Une question fabrique un écran avec des blocs empruntés aux applications (cellules du tableur, fil de mails, agenda), chacun ouvrable dans son application ; une vue utile s'épingle et reste à jour. | Composants exposés par les applications (MCP Apps ou déclarations WebMCP) |

Idées non dessinées : table de projet (canevas partagé humains + agents), machine à remonter le temps d'un projet,
mode réunion (l'agent écoute la visio et alimente le parapheur).

**Proposition :** K comme colonne vertébrale (c'est là que la synchro et les agents se rejoignent, et la stack a
déjà l'essentiel), J et G comme vues de l'accueil, I en option ; H et L plus tard.

## 2. L'assistant IA en panneau latéral

### Ce qu'on a regardé (décembre 2026)

Recherche sur les produits actuels :

- **Microsoft :**
  - Copilot dans Edge. L'aperçu « Browse with Copilot » est fini et a été repris par Copilot Cowork.
  - Copilot Vision « Highlights » : il montre où cliquer, sans cliquer lui-même.
  - Copilot Actions de Windows : l'agent travaille sous un compte séparé, sur un bureau séparé.
  - Agent Mode de Word, Excel et PowerPoint.
  - Brouillon directement dans la fenêtre de rédaction d'Outlook.
- **Google :**
  - Gemini dans Chrome, avec l'« auto browse ». Le plan se valide par « Start task ». Des boutons « Take over task » / « Give back task » font passer la main. Une barre « Check your task » prévient quand il faut l'utilisateur. Un second modèle, le « critique d'alignement », peut refuser une action ; il ne voit que la description de l'action, pas le contenu de la page.
  - Gemini dans Gmail : l'AI Inbox.
- **Anthropic :**
  - Claude in Chrome. Trois modes : Manual, Auto, Skip. Le plan se valide. Certaines actions demandent toujours, d'autres ne se font jamais, en particulier suivre une consigne lue dans une page. Un halo entoure la page pilotée.
  - Claude Code desktop : mode plan, et revue des différences ligne par ligne avec commentaires.
- **OpenAI :** Atlas, panneau « Ask ChatGPT » et mode agent. Atlas est aujourd'hui déprécié.
- **Autres navigateurs :**
  - Perplexity Comet : fenêtre teintée pendant que l'agent travaille. Cible principale des injections de consignes publiées par Brave.
  - Dia : on cite des onglets avec @ ; des « Skills ».
  - Opera Neon : des « Cards ».
  - Brave Leo : un profil de navigation isolé.
- **Apple Intelligence :** les Writing Tools, sur toute sélection de texte. Les « View Annotations » de la WWDC26 : une application déclare ce qu'il y a à l'écran.
- **Notion, Slack, Linear, Figma, Cursor :**
  - Notion : tout ce que fait l'agent s'annule.
  - Slack : on valide des actions par lot.
  - Linear : l'agent a des états explicites, et l'humain reste responsable.
  - Cursor : quand l'éditeur a retiré la revue modification par modification, les utilisateurs ont protesté.
- **Guides de conception :**
  - les 18 recommandations HAX de Microsoft ;
  - Smashing Magazine, février 2026 : Intent Preview, Autonomy Dial, Action Audit & Undo, avec des métriques.

**Protocoles :** **WebMCP**, du groupe communautaire WebML du W3C, permet à une page de déclarer des outils pour un agent (`navigator.modelContext`). Chrome le teste en essai d'origine de M149 à M156, et l'API change encore. Il y a aussi MCP et les App Intents d'Apple.

**Côté Twake :** cozy-stack a déjà des **« chat actions »** (`docs/ai.md`). Le client déclare ses outils et la stack les donne au modèle. La stack **n'exécute jamais rien** : le client montre l'action à l'utilisateur, qui la valide. Les paramètres `x-user-written` ne gardent que des mots écrits par l'utilisateur. Par exemple, un destinataire trouvé dans un mail piégé ne peut pas être ajouté.

### Douze pistes

Toutes sont dessinées dans `assistant-ia.html`. Le violet marque ce qui vient de l'assistant.

**Converser**

1. **Copilote ancré.**
   - Le socle : un bouton « Assistant » dans la barre de titre de chaque fenêtre (et Ctrl J), qui ouvre un panneau de 360 px.
   - Le contexte est visible : l'encadré « L'assistant voit » liste des puces qu'on peut retirer, et @ ajoute une fenêtre ou un fichier.
   - Deux modes : Demander / Agir.
   - Les réponses ont leurs sources, puis des suggestions d'actions.
2. **Demander ici.**
   - Sur une sélection, une mini-barre d'actions apparaît, et le résultat s'affiche sur place, comme avec les Writing Tools d'Apple.
   - Exemple : une date dans un mail devient un événement prêt à ajouter.
   - On fait le même geste dans l'explorateur, par clic droit.

**Agir**

3. **Cartes d'action.**
   - L'assistant propose une carte aux champs modifiables, et l'utilisateur la valide.
   - Des actions répétitives se valident par lot, avec des cases à cocher.
   - C'est le modèle des chat actions de la stack.
4. **Brouillon dans l'application.**
   - L'assistant écrit dans l'outil de l'application : la fenêtre de rédaction de Mail, une note.
   - Le texte reste marqué « rédigé par l'assistant ».
   - Le geste irréversible (Envoyer) reste toujours à l'utilisateur.
5. **Revue des changements.**
   - Dans un document, chaque modification arrive en suivi des modifications, avec Garder / Refuser et sa source.
   - On peut commenter une modification pour que l'assistant la refasse.
   - On ne retire jamais la revue une par une (la leçon de Cursor).
6. **Plan à valider.**
   - Pour une tâche en plusieurs étapes, l'assistant montre son plan : l'effet de chaque étape (lecture, annulable, demande d'accord) et ce qu'il ne touchera pas.
   - Trois sorties : Lancer / Modifier le plan / Je le fais moi-même.
   - Pas de plan pour une action simple et annulable.
7. **Main visible.**
   - Quand l'assistant agit, on le voit : un cadre violet autour de la fenêtre, un curseur fantôme nommé, les lignes touchées surlignées, la mention « piloté par l'assistant » dans la barre de titre.
   - Une barre flottante donne Pause et « Prendre la main » (Échap). Tout geste de l'utilisateur met l'assistant en pause.
8. **Coach.**
   - L'assistant n'agit pas : il éclaire l'élément à cliquer et explique.
   - Aucun risque, et l'utilisateur apprend l'application.
   - « Le faire pour moi » passe en mode action.

**Au-delà d'une fenêtre**

9. **Chef d'orchestre.**
   - Ce que seul un client de bureau peut faire : un assistant pour toutes les fenêtres.
   - Il ouvre les applications, les dispose côte à côte pour la tâche et agit dans chacune.
   - Les étapes sont étiquetées par application.
10. **Délégation.**
    - Les tâches longues tournent en arrière-plan.
    - Un panneau « Tâches de l'assistant » dans la barre système montre trois états : en cours, attend votre accord, terminé à relire.
    - Une notification n'arrive que quand il faut l'utilisateur.
11. **Recettes.**
    - L'utilisateur fait la tâche une fois en mode enregistrement, et l'assistant en tire une recette paramétrée.
    - La recette se déclenche à la demande, sur un événement ou à heure fixe, et peut se partager à l'équipe.
12. **Confiance et journal.**
    - Un curseur d'autonomie par application : Lire / Proposer / Agir avec accord / Agir seul (seul seulement pour ce qui s'annule).
    - Des planchers fixes : **demande toujours** (envoyer, partager hors de l'espace, changer des droits, supprimer définitivement) et **ne fait jamais** (taper un mot de passe, payer, suivre une consigne lue dans un contenu).
    - Un journal où chaque action s'annule tant que c'est possible.

### Comment l'assistant pilote une application

Trois niveaux, du plus fiable au moins fiable :

1. **Outils déclarés par l'application**, sous la forme de WebMCP : par exemple `drive.move` ou `mail.createDraft`.
   - Twake Desktop NG fournit l'API dans ses fenêtres d'application, par un preload, en attendant les navigateurs.
   - Attention : aujourd'hui ces fenêtres n'ont **aucun pont** (ADR 018). C'est un changement d'architecture à décider.
2. **Chat actions de cozy-stack** : le modèle passe par la stack (openRAG), et le client montre puis exécute.
3. **Pilotage de la page**, en secours : l'arbre d'accessibilité, plus des clics et des frappes simulés par `webContents`.
   - C'est lent et fragile.
   - Seulement pour les applications sans outils, et toujours avec la piste 7.

### Risques

- **Injection de consignes** par un mail, un document partagé ou un message de Chat. C'est le risque n° 1 dans une suite collaborative.
  - Tout contenu lu est non fiable.
  - Les actions qui font sortir des données (envoyer, partager) demandent toujours.
  - Les paramètres `x-user-written` protègent les destinataires.
- L'assistant reste sur le domaine de l'instance, et ne voit jamais de mot de passe.
- Trop de confirmations, et l'utilisateur valide sans lire. Il faut régler par niveau de risque et mesurer les annulations.
- Hors ligne, il n'y a pas de modèle (il est côté serveur), donc pas d'assistant ; un petit modèle local viendra peut-être plus tard.
- Les standards bougent : l'API WebMCP a changé entre l'aperçu et l'explainer. Il faut la garder derrière notre propre adaptateur.

### Proposition

- **v1 :** les pistes 1 (socle), 3 (cartes d'action, déjà dans la stack), 4 (brouillon dans l'application) et 12 (confiance et journal).
- **Ensuite :** les pistes 2, 5, 6, 7 et 8.
- **En exploration :** les pistes 9, 10 et 11.

## 3. Le lanceur (raccourci global)

*Maquette : page 10, `maquette/lanceur.html`, onze états.* Développe la piste E de l'accueil.

Un raccourci de l'OS (Alt Espace sous Windows, ⌥ Espace sous macOS, Super Espace sous Linux, réglable) ouvre un champ
unique, au-dessus de l'application en cours, qui complète au fil de la frappe.

- **Sans préfixe**, tout est cherché et classé ensemble (fréquence + récence + pertinence), avec un meilleur résultat,
  une complétion grise acceptée par Tab, et toujours « Demander à l'assistant » en dernière ligne.
- **Préfixes** qui deviennent des jetons combinables : `/` dossiers (parcours de l'arborescence au clavier, Tab pour
  entrer, ⌫ pour remonter), `#` tags (champ `tags` des fichiers), `@` personnes (fiche réunissant Contacts, Chat,
  Agenda, fichiers partagés), `>` applications et commandes (nouveau document dans le dossier courant, pause de la
  synchro…), `?` assistant. Exemple : `#urgent @Paul devis`.
- **Aperçu** à droite : état local du fichier (sur cet ordinateur, en ligne seulement, conflit…), emplacement,
  personnes, tags, actions avec raccourcis ; → ouvre toutes les actions d'un résultat (menu contextuel de
  l'explorateur, de Drive et de l'assistant réunis).
- **Une phrase devient une action** : « envoie le budget à paul avant le point » donne une carte d'action prête
  (destinataire écrit par l'utilisateur, lien plutôt que pièce jointe), envoyée seulement avec Ctrl ↵.
- **Question à l'assistant** : la réponse s'affiche dans le lanceur, avec sources et suites ; Ctrl ↵ continue dans le
  panneau de l'assistant.
- **Sur une sélection** : appelé avec des fichiers sélectionnés dans l'explorateur, il propose actions de fichiers et
  de l'assistant (renommer d'après le contenu, comparer, ranger).
- **Hors ligne** : arborescence, tags et contacts viennent de la base locale ; ce qui est en ligne seulement est
  grisé avec la raison ; l'assistant et la recherche dans les applications sont indisponibles, sur une ligne.

Points techniques : fenêtre préchargée et cachée (affichage < 100 ms) ; raccourci global par `globalShortcut`
d'Electron (Windows, macOS, X11), par le portail `GlobalShortcuts` de xdg-desktop-portal sous Wayland, sinon par
un raccourci GNOME qui lance `twake-desktop --launcher` ; Alt Espace est déjà pris sous Windows (menu de fenêtre,
PowerToys Run), d'où une détection de conflit ; recherche serveur des fichiers partagés et du contenu selon l'ADR 008
de cozy-stack (en cours).

### Ce que fait la v1 (2026-12-22, sans assistant)

Réalisé dans l'application (détail : `app/README.md` § « Lanceur ») ; captures `app/screenshots/13-lanceur-*`.

- **Ouverture** : raccourci global (Windows Ctrl Alt Espace, macOS ⌥ Espace, Linux Super Espace, réglable dans
  Préférences › Lanceur, conflit détecté → raccourci suivant ou message), `twake-desktop-ng --launcher`, champ
  « Rechercher… » de la fenêtre principale. Fenêtre préchargée et cachée : 31 à 43 ms à la première ouverture, 7 à
  25 ms ensuite (mesuré dans le conteneur de test). Échap ou clic ailleurs la ferment.
- **Résultats** : dossiers et fichiers (nom, recherche locale du service `search.names` : 2 à 7 ms sur 115 000
  éléments, hors ligne compris, sans accents ni casse), applications Twake, commandes (pause / reprise, préférences,
  dossier Twake Drive, activité, nouveau document texte / tableur / présentation, conflits). Classement pertinence +
  fréquence + récence + « même saisie, même choix » ; meilleur résultat, complétion grise acceptée par Tab.
- **Préfixes** : `/` (parcours au clavier, Tab entre, ⌫ remonte) et `>` (applications et commandes) ; `#`, `@`, `?`
  répondent « bientôt ».
- **Aperçu** : emplacement, état local, taille, date, « Toujours disponible hors ligne » (Ctrl D), actions avec leurs
  raccourcis (↵ ouvrir — éditeur Twake pour docx/xlsx/pptx —, Ctrl ↵ afficher dans l'explorateur ou ouvrir dans
  Twake Drive, ⇧ ↵ afficher dans Twake Drive).
- **Hors ligne** : ce qui est en ligne seulement est grisé avec « réseau nécessaire » ; applications autres que
  Drive « a besoin du réseau ».
- **Wayland** : portail `GlobalShortcuts` s'il existe (KDE, GNOME 48+) ; sinon, sous GNOME, l'application propose de
  créer le raccourci personnalisé qui lance `--launcher` (en évitant Super Espace, pris par « changer de source de
  saisie ») ; sinon la commande à associer est affichée. Portail et GNOME vérifiés avec des doubles seulement.
- **Pas encore** : contexte de l'explorateur (dossier ouvert, sélection), tags, personnes, recherche dans le contenu,
  phrase → action, assistant ; toutes les actions d'un résultat (→) ; entrée dans le menu de la barre système.

## Questions pour Ben

- **K.1 Accueil.** A + B (premier lancement) + E (raccourci) comme cible ? C et D plus tard, F en option ?
- **K.2 Assistant.**
  - D'accord sur le périmètre v1 (pistes 1, 3, 4 et 12) ?
  - D'accord pour donner un pont WebMCP aux fenêtres d'applications ? Cela revient sur « aucun pont » de l'ADR 018.
- **K.4 Accueil orienté agents.** K (dossiers qui travaillent) + J (parapheur) + G (missions) comme cible, à la place ou à la suite de A ?
- **K.3 Applications hors stack (Mail, Chat, Agenda).** Faut-il demander à leurs équipes de déclarer des outils ? Sans cela, chez elles, il ne reste que les cartes d'action et le pilotage de page.
- **K.5 Lanceur.** Raccourci par défaut sous Windows (Alt Espace, en conflit avec le menu de fenêtre et PowerToys Run, ou Ctrl Alt Espace) ? Recherche dans le contenu des fichiers en v1 ou plus tard ?
