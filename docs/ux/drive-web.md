# Twake Drive web : un explorateur simple par défaut, professionnel à la demande

*2026-12-17. Statut : exploration, à commenter par Ben.*
*Maquette : page 10 (`maquette/drive-web.html`), interactive : on la pilote au clavier.*

## 1. Objectif

Refaire l'interface web de Twake Drive comme un **explorateur de fichiers à deux niveaux** :

- **par défaut**, aussi simple que le Drive d'aujourd'hui : une liste, un fil d'Ariane, un bouton « Nouveau » ;
- **à la demande**, aussi puissant qu'un explorateur de bureau avancé (Dolphin, Finder en colonnes, Total
  Commander, VS Code pour la gestion des panneaux), grâce à de nombreux réglages, à la palette de commandes et au clavier.

Le même composant doit pouvoir servir dans Twake Desktop NG (fenêtre Drive en mode PWA, ADR 018), avec en plus les
états de synchronisation et le hors ligne.

## 2. Principes

1. **Dévoilement progressif.** Chaque fonction avancée existe, mais rien ne s'affiche tant qu'on ne l'a pas
   demandé. La fenêtre simple ne montre aucun bouton dont un utilisateur novice n'a pas besoin.
2. **Préréglages de disposition.** « Simple » (proche du Drive actuel), « Pro » (arborescence, deux panneaux,
   détails, barre d'état), « Accessible » (RGAA). L'utilisateur peut enregistrer sa propre disposition sous un
   nom et basculer en un clic.
3. **Tout passe par des commandes.** Chaque action est une commande nommée. On peut l'appeler depuis les menus, la
   palette (Ctrl+P), un raccourci reconfigurable ou l'assistant IA. Les raccourcis s'affichent dans les menus et
   les infobulles : on les apprend en s'en servant.
4. **Les actions portent sur la sélection, sinon sur l'élément qui a le focus.** La ligne qui a le focus (cadre)
   et la sélection (fond coloré) sont deux choses distinctes et visibles.
5. **Rien n'est perdu sans prévenir.** Annulation (Ctrl+Z) des déplacements, renommages, mises à la corbeille et
   actions de l'assistant, avec un toast « Annuler ». Une version restaurée ne remplace jamais l'actuelle : elle
   devient la nouvelle version, et l'ancienne actuelle reste dans l'historique.
6. **Accessible par construction**, pas en option ajoutée après coup (voir § 8).

## 3. Arbitrages de Ben (2026-12-17)

| Question | Décision | Configurable |
|---|---|---|
| Espace : sélection ou aperçu ? | **Espace = visionneuse** (aperçu rapide), **Ctrl+Espace = sélectionner**, Maj+Espace = sélectionner la plage | Oui, comme tout raccourci |
| Frappe au clavier : filtre ou saut au premier fichier ? | **Filtre** par défaut | Oui (réglage « Frappe au clavier » : filtrer / aller au premier élément) |
| Où vit l'état d'affichage ? | **Global** (une seule disposition, mémorisée sur l'appareil) | Par dossier et par compte : plus tard |

Conséquence de « global » : au rechargement, on retrouve la disposition des panneaux, les onglets, leurs dossiers,
les modes d'affichage, le zoom, les tris et les panneaux ouverts. L'URL (`#/…`) contient en plus le dossier de
l'onglet actif, pour qu'un lien ou un favori du navigateur rouvre le bon dossier.

## 4. Fonctions

### 4.1 Affichage
- **Cinq modes** : liste détaillée, arborescence (dossiers dépliables dans la liste), icônes, vignettes, colonnes
  (façon Finder, efficace pour descendre en profondeur).
- **Zoom** par mode (taille des lignes, icônes et vignettes), avec une valeur par défaut réglable par mode ;
  Ctrl+= / Ctrl+- / Ctrl+0.
- **Tri** par nom (naturel : « fichier 2 » avant « fichier 10 »), date, taille, type ; **dossiers en premier** ou
  tout mélangé.
- **Colonnes** configurables (taille, modifié, modifié par, propriétaire, partage, type, étiquettes) et
  réordonnables.
- **Badges** : partagé, lien public, favori, en cours d'édition par quelqu'un, étiquette de couleur.

### 4.2 Filtre et recherche
- Taper au clavier filtre **immédiatement** le dossier courant ; les caractères trouvés sont surlignés et un
  compteur affiche « 4 sur 23 ».
- Bouton « inclure les sous-dossiers » : le filtre devient une recherche dans le sous-arbre, avec le chemin de
  chaque résultat.
- Syntaxe légère : `.pdf` (extension), `*` (joker). Échap vide le filtre, un second Échap vide la sélection.
- Plus tard : recherche plein texte côté serveur avec facettes (type, date, auteur, taille, partagé), et
  **recherches enregistrées** qui se comportent comme des dossiers.

### 4.3 Navigation au clavier
Voir la table complète au § 5. Modèle retenu dans la maquette :

- Un **clic simple** sélectionne l'élément. Cette sélection est « implicite » : elle suit les flèches, comme dans
  tout explorateur.
- Dès qu'on sélectionne **explicitement** (Ctrl+Espace, Maj+Espace, Ctrl+clic, Maj+clic, cases à cocher, Ctrl+A),
  les flèches ne déplacent plus que le **focus** : on peut parcourir la liste et ajouter des éléments un par un sans
  perdre la sélection. Échap vide la sélection et revient au mode implicite.
- Entrée ouvre toujours l'élément qui a le **focus**. Les autres actions (Suppr, copier, déplacer, partager)
  portent sur la sélection.
- Réglage avancé « les flèches sélectionnent toujours » (comportement Windows strict).
- Dans le champ de filtre, ↓ passe dans la liste, et Entrée ouvre l'élément s'il est le seul résultat (sinon passe
  dans la liste).

Le menu contextuel s'ouvre avec la touche Menu ou Maj+F10 et se parcourt au clavier (flèches, → pour les
sous-menus, lettre initiale).

### 4.4 Fil d'Ariane
- Un clic sur un segment ouvre ce dossier ; le chevron d'un segment liste ses sous-dossiers, pour aller dans un
  dossier voisin sans remonter.
- Un clic dans l'espace vide ou Ctrl+L rend le chemin **modifiable** (saisie avec complétion).
- Les chemins longs se replient au milieu (« … » ouvre la partie masquée).
- On peut **déposer** des fichiers sur un segment pour les y déplacer.
- On peut copier le chemin ou un lien vers l'emplacement.
- Pour un élément partagé avec moi, le chemin commence à « Partagés avec moi › Dossier de X ».

### 4.5 Accès rapides (barre latérale)
Mon Drive (avec son arborescence en mode Pro), Récents, Favoris (les dossiers favoris sont listés directement),
Partagés avec moi, Partagés par moi, Drives d'équipe, Corbeille, espace utilisé. Ctrl+D ajoute ou retire un favori.
La barre latérale se masque avec Ctrl+B.

### 4.6 Ouvrir un fichier : visionneuse ou éditeur
- Entrée exécute l'**action par défaut du type**, réglable par type (par exemple : documents Office → éditeur,
  PDF → visionneuse). Maj+Entrée exécute l'autre action quand elle existe.
- Espace ouvre l'aperçu rapide (visionneuse) ; dedans, ← et → passent au fichier précédent ou suivant, et
  « Ouvrir dans l'éditeur » est toujours visible.
- Menu « Ouvrir avec » : visionneuse, éditeur (Twake Docs/OnlyOffice), télécharger.
- Les dossiers peuvent aussi s'ouvrir dans un nouvel onglet ou dans l'autre panneau.

### 4.7 Panneaux et onglets
- Chaque **groupe** de panneaux a ses onglets. Un onglet de fichiers garde son dossier, son mode d'affichage, son tri et son
  filtre.
- On **glisse un onglet** sur le bord d'un groupe (haut, bas, gauche, droite) pour créer un panneau, ou en son centre
  pour l'empiler. Les séparateurs se redimensionnent à la souris.
- Les panneaux « Détails », « Aperçu » et « Assistant » sont des onglets comme les autres : on peut les placer où
  l'on veut. En mode Simple, la barre d'onglets se masque s'il n'y a qu'un onglet.
- Commandes de type « commander » : copier ou déplacer vers l'autre panneau, aligner l'autre panneau sur celui-ci.
- Plus tard : comparer deux dossiers.

### 4.8 Panneau Détails : métadonnées, versions, activité, partage
Il suit l'élément qui a le focus dans le dernier panneau de fichiers actif.
- **Infos** : aperçu, type, taille, dates, propriétaire, emplacement (cliquable), étiquettes, partage.
- **Versions** : voir § 4.10.
- **Activité** : qui a fait quoi sur l'élément.
- **Partage** : membres et droits, lien public et son expiration.

### 4.9 Corbeille
- Colonnes : nom, emplacement d'origine, date de suppression, supprimé par (drives d'équipe), purge dans N jours.
- Filtre et tri comme ailleurs ; restauration vers l'emplacement d'origine (le dossier parent est recréé s'il
  n'existe plus, ce qui est signalé) ou vers un autre dossier ; suppression définitive avec confirmation ; « Vider la
  corbeille ».
- Une corbeille par drive (Mon Drive, chaque drive d'équipe), choisie en haut de la vue.
- Lien vers les versions : beaucoup de « je cherche dans la corbeille » sont en fait des « je veux la version
  d'hier ».

### 4.10 Versions d'un fichier
- La liste est triée de la plus récente à la plus ancienne. La **version actuelle** est marquée. Les versions
  **nommées** sont mises en avant (« Envoyée au client », « Validée par la direction ») ; les versions automatiques
  sont groupées par jour.
- **Consulter une version** l'ouvre dans la visionneuse avec un cadre et un bandeau d'une autre couleur :
  « Version du 12 déc. à 14:03, consultation seule : ce n'est pas la version actuelle ». Le bandeau propose
  Restaurer, Comparer avec l'actuelle et Revenir à l'actuelle. Il n'y a aucune ambiguïté : rien n'est restauré tant qu'on
  n'a pas cliqué sur « Restaurer cette version ».
- **Restaurer** crée une nouvelle version actuelle (l'ancienne actuelle reste dans l'historique), avec un toast
  « Annuler ».
- **Nommer**, **télécharger**, **supprimer** une version (avec confirmation ; la version actuelle ne se supprime pas).
- **Comparer** : deux versions côte à côte, avec les différences surlignées (texte ; pour Office, via l'éditeur).

### 4.11 Assistant IA
- Il s'ouvre avec **Ctrl+I** ou le bouton « Assistant ». C'est par défaut une barre latérale pleine hauteur à droite, et
  c'est un panneau comme les autres (on peut le déplacer).
- Il connaît son **contexte** : le dossier courant et la sélection, affichés en tête (« 3 éléments sélectionnés dans
  Administratif/Factures »).
- Domaines : **classer** (proposer une arborescence, ranger un dossier en vrac), **nommer** (appliquer une
  convention, renommer par lot), **partager** (qui a accès à quoi, liens publics expirés, partager avec une
  équipe), **trouver** (doublons, gros fichiers, « le devis envoyé à Dupont en mars »), **résumer** un fichier ou
  un dossier.
- L'assistant **propose, l'utilisateur valide** : chaque action est une carte avec un aperçu de son effet (avant →
  après) et des cases à cocher. On peut Appliquer, Modifier ou Annuler. Une fois appliquée, l'action est annulable et
  les éléments touchés sont marqués dans la liste. Même grammaire que les « cartes d'action » de l'assistant (page 9).
- Depuis la palette, `?` suivi d'une question envoie la question à l'assistant.

### 4.12 Palette de commandes (Ctrl+P) et panneau de configuration (Ctrl+Maj+P)
- **Palette** : toutes les commandes, avec recherche floue et raccourci affiché. Certaines prennent un argument
  (« Nouveau dossier : nom », « Filtrer : motif », « Trier par : … »). Préfixes : `/` pour aller à un dossier,
  `?` pour demander à l'assistant. Les commandes récentes s'affichent en premier.
- **Configuration** : un seul panneau avec un **champ de filtre** en tête, qui ne montre que les réglages
  correspondant au texte tapé (libellé, description, catégorie). Le panneau a deux niveaux, **Essentiels** et **Tous
  les réglages** : les réglages avancés sont masqués tant qu'on n'a pas basculé, mais une recherche les montre
  toujours, avec un badge « avancé ». Chaque réglage modifié porte un point et un bouton « rétablir ».
- **Aide des raccourcis (?)** : liste filtrable de toutes les commandes et de leurs raccourcis. Pour en changer
  un, on clique dessus puis on tape la nouvelle combinaison. Les conflits sont signalés, et on peut rétablir un
  raccourci ou tous.

### 4.13 Glisser-déposer et presse-papiers

**Dans le Drive**
- On glisse un ou plusieurs éléments (la sélection, ou l'élément saisi s'il n'en fait pas partie) vers :
  - un dossier de la liste, des icônes ou des colonnes ;
  - un segment du fil d'Ariane ;
  - un emplacement de la barre latérale (dossier, favori, drive d'équipe) ;
  - le fond d'un autre panneau.
- Sans touche, l'élément est **déplacé**. Avec Ctrl (ou Alt), il est **copié**.
- Une **étiquette suit le pointeur** : « Déplacer vers Factures · Ctrl : copier », ou en rouge « Déjà dans ce
  dossier » ou « Impossible de déposer ici ».
- **Dossiers à ouverture automatique** : survoler un dossier pendant 0,9 s l'ouvre dans ce panneau (avec une animation qui
  annonce l'ouverture). Survoler un onglet l'active. Survoler un dossier de l'arborescence latérale le déplie. On peut
  ainsi descendre loin dans l'arborescence sans lâcher.
- Pour être fiable, un clic ne doit jamais décaler la liste. La barre d'actions de la sélection est donc
  **flottante**, en bas du panneau, et non insérée au-dessus de la liste. Le problème a été trouvé dans la
  maquette : la ligne glissée n'était plus celle qu'on avait saisie.
- Équivalents sans souris pour chaque glisser :
  - Couper puis Coller ;
  - « Déplacer vers… » ou « Copier vers… » (palette, avec choix du dossier) ;
  - F5 ou F6 vers l'autre panneau.

**Avec le reste de l'ordinateur**
- **Déposer des fichiers ou des dossiers depuis le bureau** sur un dossier, le fil d'Ariane, la barre latérale
  ou le fond de la liste : c'est un téléversement, et les dossiers sont lus avec leur arborescence.
- **Glisser un fichier du Drive vers le bureau** le télécharge (Chrome et Edge, format `DownloadURL` ; ailleurs, on
  utilise le menu « Télécharger »). Glisser vers une autre application (mail, chat) y dépose le **lien**.
- Déposer en dehors de la zone du Drive est sans effet : le navigateur ne quitte pas la page.

**Presse-papiers**
- Ctrl+C et Ctrl+X remplissent le presse-papiers du Drive, mais aussi celui du système :
  - le **lien** de chaque élément est copié, pour le coller dans un mail ou un chat ;
  - un format interne permet de coller dans un **autre onglet** du Drive.
- Une barre **« Coller ici »** apparaît dans tout dossier où l'on peut écrire, tant que le presse-papiers est plein. On voit
  ainsi ce qu'on va coller, et on peut le faire sans raccourci. Après un « couper », le presse-papiers se vide une fois
  les éléments déplacés.
- Ctrl+V colle le presse-papiers du Drive. Si le presse-papiers du système contient des **fichiers ou une image**
  (une capture d'écran), ils sont téléversés (« Image collée 2026-12-17 09.39.png »). Du texte seul devient un
  fichier « Texte collé.txt ».
- Coller dans le dossier d'origine crée une copie « nom (2) ».

**Ce qui se passe au dépôt ou au collage**
- **Conflit de noms** : un dialogue liste les éléments concernés et propose Remplacer, Garder les deux (« nom (2) »)
  ou Ignorer ceux-ci, pour tous les conflits. « Remplacer » met l'élément existant **dans la corbeille** : rien n'est
  perdu.
- **Changement d'accès** : un déplacement qui change qui voit les éléments demande confirmation, avec l'effet en
  clair et la proposition « Copier plutôt ». Cas couverts :
  - vers un drive d'équipe : « les membres de Équipe Produit y auront accès » ;
  - vers un dossier partagé : « partagé avec Alice : elle y aura accès » ;
  - hors d'un dossier partagé : « Alice n'y aura plus accès ».

  C'est aussi la règle de l'ADR 019 côté application de bureau.
- Tout dépôt, collage ou téléversement est **annulable** (toast « Annuler », Ctrl+Z).

## 5. Raccourcis par défaut

| Action | Raccourci |
|---|---|
| Déplacer le focus | ↑ ↓ (← → dans les grilles), Début, Fin, Pg. préc., Pg. suiv. |
| Aperçu rapide (visionneuse) | Espace |
| Sélectionner / désélectionner l'élément | Ctrl+Espace |
| Sélectionner la plage depuis l'ancre | Maj+Espace (ou Maj+↑↓) |
| Tout sélectionner / tout désélectionner | Ctrl+A / Échap |
| Ouvrir (action par défaut) / l'autre mode | Entrée / Maj+Entrée |
| Menu contextuel | Menu, Maj+F10 |
| Dossier parent / précédent / suivant | Retour arrière ou Alt+↑ / Alt+← / Alt+→ |
| Déplier / replier (arborescence) | → / ← |
| Filtrer | taper directement, ou Ctrl+F ; Échap pour vider |
| Modifier le chemin | Ctrl+L |
| Renommer | F2 |
| Corbeille / supprimer définitivement | Suppr / Maj+Suppr |
| Copier, couper, coller / annuler | Ctrl+C, Ctrl+X, Ctrl+V / Ctrl+Z |
| Nouveau dossier | Ctrl+Maj+N* ou Alt+N |
| Favori | Ctrl+D |
| Palette de commandes | Ctrl+P |
| Configuration | Ctrl+Maj+P* |
| Raccourcis (aide et modification) | ? |
| Assistant IA | Ctrl+I |
| Détails / Versions / Aperçu (panneau) | Alt+Entrée / Ctrl+H / Alt+P |
| Barre latérale | Ctrl+B |
| Diviser à droite / en bas | Ctrl+\ ou Alt+Maj+V / Ctrl+Alt+\ ou Alt+Maj+H** |
| Panneau suivant / précédent | Alt+Maj+→ / Alt+Maj+← |
| Nouvel onglet / fermer l'onglet / onglet n | Alt+T / Alt+W / Alt+1…9 |
| Copier / déplacer vers l'autre panneau | F5 / F6 |
| Mode d'affichage liste, arbre, icônes, vignettes, colonnes | Ctrl+1 … Ctrl+5 |
| Zoom | Ctrl+= / Ctrl+- / Ctrl+0 |

\* **Limites du navigateur** : Ctrl+N, Ctrl+T, Ctrl+W et Ctrl+Tab sont réservés par Chrome et Firefox et ne peuvent pas
être captés. C'est pour cela que les onglets passent par Alt. Firefox réserve aussi Ctrl+Maj+N et Ctrl+Maj+P
(fenêtre privée) : il faudra d'autres raccourcis par défaut sous Firefox. Sous macOS, Ctrl devient ⌘, et
Ctrl+Espace change la source de saisie par défaut : il faudra un autre défaut (⌘+Espace est pris par Spotlight ;
proposition : ⌥+Espace). Dans Twake Desktop NG (Electron), aucune de ces limites n'existe.

\*\* Sur un clavier AZERTY, `\` demande AltGr (vu comme Ctrl+Alt sous Windows) : d'où les raccourcis de secours
Alt+Maj+V et Alt+Maj+H.

## 6. Configuration : essentiels et avancés

| Catégorie | Essentiels | Avancés |
|---|---|---|
| Affichage | Disposition (Simple / Pro / Accessible / personnalisées), mode par défaut, dossiers en premier, zoom par défaut | Zoom par mode, colonnes visibles, masquer la barre d'onglets s'il n'y en a qu'un, barre d'état, densité, extensions visibles, tri naturel |
| Navigation | Frappe au clavier : filtrer ou aller au premier élément | Les flèches sélectionnent, simple ou double clic pour ouvrir, filtre récursif par défaut, sensibilité à la casse, ouvrir les dossiers dans un nouvel onglet avec le clic du milieu |
| Ouverture | Action par défaut par type (visionneuse / éditeur) | Aperçu au survol, lecture automatique des vidéos |
| Panneaux | Détails visible, aperçu visible | Arborescence dans la barre latérale, panneaux qui suivent le focus, synchroniser les deux panneaux |
| Corbeille et versions | Confirmation avant suppression définitive | Délai de conservation affiché, versions automatiques groupées par jour |
| Assistant | Activer l'assistant | Position par défaut, demander confirmation pour chaque action, laisser l'assistant lire le contenu des fichiers |
| Accessibilité | Mode accessible | Contraste renforcé, animations réduites, cases à cocher toujours visibles, libellés texte sur les icônes, annonces du lecteur d'écran détaillées |
| Raccourcis | (ouvre l'aide des raccourcis) | Profil de raccourcis (Twake, Windows, Finder, Total Commander) |

## 7. Mémorisation de l'état

Tout l'état d'affichage est enregistré à chaque changement (stockage local du navigateur, une clé par compte),
puis relu au chargement : disposition des panneaux, onglets, dossiers, modes, zoom, tris, filtres, panneaux,
réglages, raccourcis personnalisés. La sélection et le focus sont aussi restaurés s'ils existent encore. Le
dossier de l'onglet actif est aussi dans l'URL. Plus tard : synchroniser l'état avec le compte (doctype de
réglages), et un état par dossier (« ce dossier de photos s'ouvre toujours en vignettes »).

## 8. Accessibilité (RGAA)

Le mode accessible n'est pas une autre interface : c'est la même, avec des réglages plus exigeants. Toutes les
dispositions doivent rester conformes.

- **Sémantique** : liste et arborescence en `role="treegrid"` / `grid` avec `aria-rowcount`, `aria-selected`,
  `aria-expanded`, `aria-level` ; focus géré par `aria-activedescendant` ; barre latérale en `tree` ; menus en
  `menu`/`menuitem` ; dialogues en `dialog` modal avec focus piégé et retour du focus.
- **Annonces** (`aria-live`) : résultat du filtre (« 4 éléments sur 23 »), sélection (« 3 sélectionnés »), fin des
  actions (« 2 éléments mis à la corbeille, Ctrl+Z pour annuler »), changement de dossier.
- **Liens d'évitement**, ordre de tabulation logique (barre latérale → fil d'Ariane → outils → liste → panneaux),
  F6 entre zones (si non pris par « déplacer »).
- **Mode accessible** : focus très visible (3 px, contraste ≥ 3:1), contraste du texte ≥ 4,5:1, cases à cocher
  toujours visibles (on peut sélectionner sans raccourci), libellés texte sur les boutons, aucune action réservée
  au survol ou au glisser-déposer (chaque glisser a son équivalent au menu et au clavier), animations réduites,
  cibles de 44 px, texte agrandi jusqu'à 200 % sans perte.
- La maquette peut **afficher les annonces du lecteur d'écran** en clair, pour les relire sans lecteur.

## 9. Maquette (page 10)

Une seule maquette, **complète et interactive** plutôt qu'une série d'étapes : Ben itère plus vite sur une version
complète qu'il commente d'un coup. Les options orthogonales sont des réglages ou des dispositions que l'on bascule
dans la maquette elle-même (Simple / Pro / Accessible, flèches qui sélectionnent ou non, frappe = filtre ou saut,
position de l'assistant…). Données fictives, aucune connexion à une stack.

Ce qui est simulé : tout le § 4 sauf la recherche serveur, la comparaison de dossiers et les étiquettes éditables.
L'assistant suit trois scénarios écrits à l'avance (renommer des factures, ranger un dossier en vrac, auditer les
partages) ; une question libre reçoit une réponse générique.

## 10. Questions ouvertes

- **M.1** Le modèle mixte (clic simple = sélection qui suit les flèches ; sélection explicite = les flèches ne
  déplacent plus que le focus) te convient-il ? Sinon, deux modèles purs sont possibles : focus seul (Total
  Commander, lecteur d'écran) ou sélection qui suit toujours les flèches (Windows).
- **M.2** Les panneaux Détails, Aperçu et Assistant sont des onglets déplaçables comme les dossiers (choix de la
  maquette). Est-ce trop libre pour le mode Simple ? On pourrait les verrouiller à droite dans ce mode.
- **M.3** Raccourcis par défaut sous macOS (Ctrl+Espace) et sous Firefox (Ctrl+Maj+P) : défauts différents par
  plateforme, ou un seul jeu de raccourcis qui évite les touches réservées ?
- **M.4** Versions : cozy-stack sait déjà presque tout faire. Il télécharge une version
  (`GET /files/download/:file-id/:version-id`), restaure (`POST /files/revert/…`), supprime
  (`DELETE /files/:file-id/:version-id`) et étiquette une version (`PATCH`, attribut `tags`), ce qui permet de la
  nommer. En revanche, les anciennes versions sont purgées selon une politique de rétention (nombre, âge). Faut-il
  qu'une version **nommée** soit protégée de la purge ? Il faudrait l'ajouter côté cozy-stack.
- **M.5** Corbeille par drive ou corbeille unifiée qui regroupe tous les drives (avec une colonne « drive ») ?
- **M.6** Glisser **sans touche** entre deux drives (ou vers un dossier partagé) : déplacer avec confirmation (choix
  de la maquette, comme dans un explorateur) ou copier par défaut (comme le Finder entre deux volumes) ?
- **M.7** Ouverture automatique des dossiers survolés pendant un glisser : 0,9 s convient-il, et faut-il pouvoir la
  désactiver ?
