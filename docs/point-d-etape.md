# Point d'étape — 2026-12-17

_Fichier de travail entre Ben et Claude (session principale « twake-desktop »). Partie 1 : ce qui a été fait depuis
le 2026-12-15. Partie 2 : ce que j'attends de toi, **à remplir point par point** sur les lignes « Réponse : »
(« ok » valide ma recommandation). **C'est le seul fichier où répondre** : il reprend toutes les questions encore ouvertes, y compris les pistes
d'UX de l'autre discussion (§ 2.7). `questions-en-attente.md` n'est plus qu'un historique._

## 1. Ce qui a été fait (tout est dans `main`, poussé, CI verte sur ses 6 tâches)

**Application et synchro**
- Points décidés le 2026-12-15 : « Quitter (la synchronisation continue) », relance sans redémarrer le service, dates
  locales des copies de conflit, « Partages reçus » et raccourcis « .url » masqués, nom de l'appareil, notification
  de déplacement vers le drive d'une autre instance, docx/xlsx/pptx associés à l'application sous Windows.
- **Synchro fiabilisée** : une batterie de 37 cas limites (`tests/core/edge.py`) a trouvé 7 bugs, **tous corrigés**
  avec leur test : erreurs serveur (500, 503, 429) réessayées et visibles au lieu d'être perdues en silence,
  déplacements croisés, échange de deux noms, dossier restauré en double, `rm -r` d'un dossier dont un fichier a
  changé sur le serveur, bit exécutable, transaction SQLite « database is locked », « disque plein ».
- **Tenue de charge** (100 000 éléments) : seuils tenus sous Linux (première synchro 11 s, redémarrage 0,7 s, 1 000
  changements 22 s, changement visible en 0,4 s) ; Windows : première synchro 52 s (seuil 60 s), redémarrage 0,7 s.
  Méthode et script : `environnement/mesures-performances.md`.

**Éditeur Office**
- Verrou d'édition dans le service, documents édités récemment tenus à jour dans le cache, retour du réseau avec
  conflit : la fenêtre reste sur ta version (bandeau « Modifié par … »), mode « toujours en local ».
- **Windows au niveau de Linux** : bascule en pleine édition, xlsx/pptx hors ligne, reprise après plantage, copies
  de conflit (x2t manquait dans l'installateur : corrigé).
- **x2t compilé par nous** depuis les sources officielles (10.0.0.169, `bin/build x2t`) et **polices libres**
  (Liberation, Carlito, Caladea…, `bin/build fonts`, construction reproductible) : la publication attend ta
  réponse (P2).

**Applications Twake (PWA)**
- Une fenêtre par application, lanceur de toutes les applications installées, session web de l'assistant gardée.
- **Drive hors ligne** : lecture, puis **écritures** (créer, importer, renommer, déplacer, corbeille — envoyées par le
  service au retour), Récents et Favoris depuis le service, premier démarrage hors ligne (préchargement), gros
  fichiers en flux, vignettes ; Linux et Windows. Rapports d'erreur bloqués, bannière d'installation masquée.

**Tests, outils, documentation**
- Catalogue des tests et matrice des risques (`tests/catalogue.md`), conventions et commande unique `bin/test`.
- Nouveaux numéros de version `aa.MMjj.HHmm` (ex. 26.1217.910).
- VM : coupure de la seule plateforme Twake en gardant l'accès (`bin/vm offline <vm> on|off`), presse-papiers dans
  la visionneuse web (panneau noVNC), icône de barre système sous Fedora ; page « Accès et outils ».
- Spécifications des deux prochains chantiers : `specs/index-plein-texte.md`, `specs/chiffrement-e2e-perso.md`.
- En cours : analyse de l'ADR de l'équipe cozy-desktop sur les drives partagés (PR cozy-labs/cozy-desktop#2535),
  dans `analyses/adr-cozy-desktop-drives-partages.md` (§ 2.6 ci-dessous quand elle sera prête).

**État des VM** : Ubuntu 0.1.2612160036 (paquet ; ancienne numérotation), Windows 26.1217.910 (connectée à `winui`), Fedora à jour du
2026-12-15 ; toutes allumées, réseau rétabli.

## 2. Ce que j'attends de toi

### 2.1 Décisions qui bloquent un chantier

**P1. Ouvrir les applications Twake sans se reconnecter** (choix de sécurité ; ex-J.1)
Aujourd'hui : les fenêtres d'applications utilisent la session web de l'assistant ; elle ne survit à un redémarrage
que si « Se souvenir de moi » a été coché sur la page de connexion ; le navigateur garde sa propre session.
Option A : l'assistant demande la portée complète (`*`), confirmée **une fois** par un code à 6 chiffres reçu par
e-mail (mécanisme existant de cozy-stack, rien à changer côté serveur) ; ensuite chaque application s'ouvre déjà
connectée, dans nos fenêtres **et dans le navigateur**, par un code de session à usage unique. Contrepartie : le
jeton gardé dans le trousseau du système donne accès à tout l'espace (comme l'application mobile Twake).
Option B : rester ainsi, et rendre la session de nos fenêtres persistante même sans « Se souvenir de moi ».
Recommandation : **A**.
- <u>**Réponse**</u> : A

**P2. Publier notre x2t et le paquet de polices libres** (ex-I.1)
Une « release » GitHub du dépôt public (binaires AGPL, sources : `infra/x2t-wasm`, `infra/fonts` et étiquettes
ONLYOFFICE citées), adresses et empreintes inscrites dans l'application. Sans cela : x2t de CryptPad, et pas de
polices libres dans l'installateur Windows de la CI. Recommandation : **oui**.
- <u>**Réponse**</u> : précise moi où tu fais cette publication

### 2.2 Validations rapides (ma recommandation : oui partout)

- **P3** — Renommage hors ligne dans Drive (ex-H.1)
  - *Proposition* : Refuser (« disponible au retour du réseau ») si Drive envoie un changement qu'on ne sait pas vérifier, plutôt que de le perdre
  - <u>**Réponse**</u> : j'ai peut être mal compris ta question : tu propose d'empecher de modifier le filesystem local si pas de réseau ? si c'est la question, la réponse est forcément que non : il faut pouvoir modifier le VFS local meme s'il n'y a pas de réseau et pousser les modification côté serveur quand le réseau revient. Etait ce la question ? si oui pourquoi voulais tu empecher cette mise à jour ?
- **P4** — Imports hors ligne (ex-H.2)
  - *Proposition* : Pas de limite de taille (désormais écrits en flux)
  - <u>**Réponse**</u> : ok
- **P5** — Retour du réseau (ex-H.3)
  - *Proposition* : Drive attend jusqu'à 60 s que tout soit envoyé avant de se recharger (1,7 s en pratique)
  - <u>**Réponse**</u> : ok
- **P6** — Vue « Partages » hors ligne (ex-K.1 Drive)
  - *Proposition* : Dernière liste vue en ligne
  - <u>**Réponse**</u> : précise la question
- **P7** — Préchargement de Drive (ex-K.2 Drive)
  - *Proposition* : Paquet de Drive (~28 Mo, registre des applications) + visite cachée, seulement quand Drive change de version
  - <u>**Réponse**</u> : ok
- **P8** — Vignettes hors ligne (ex-K.3 Drive)
  - *Proposition* : Icône du type pour les PDF et vidéos jamais vus en ligne
  - <u>**Réponse**</u> : précise la question
- **P9** — Base locale v4 (ex-K.4 Drive)
  - *Proposition* : Relecture complète des flux une fois à la migration (quelques minutes pour 100 000 éléments)
  - <u>**Réponse**</u> : précise la question
- **P10** — Erreur serveur persistante (ex-L.1)
  - *Proposition* : Au bout de 24 h, « refusée par le serveur » (visible, « Réessayer »)
  - <u>**Réponse**</u> : précise
- **P11** — Modifications refusées (ex-L.2)
  - *Proposition* : Écran avec la liste et un bouton « Réessayer »
  - <u>**Réponse**</u> : ok
- **P12** — Échange de deux noms (ex-L.3)
  - *Proposition* : Nom temporaire `…twake-swap-<n>…` visible une fraction de seconde
  - <u>**Réponse**</u> : ok
- **P13** — VM Ubuntu : trousseau
  - *Proposition* : Elle redemande le mot de passe du trousseau « login » à chaque redémarrage : lui donner un mot de passe vide (VM de test seulement)
  - <u>**Réponse**</u> : ok

### 2.3 Spécification « Index local plein texte » (`specs/index-plein-texte.md`)

- **P14** — Garder le texte indexé d'un fichier sorti du cache (retrouvé, réseau nécessaire pour l'ouvrir)
  - *Recommandation* : oui, avec plafond
  - <u>**Réponse**</u> : 
- **P15** — Indexer tout le cache (pas seulement épinglés / en attente)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : 
- **P16** — Recherche du système GNOME dès la v1
  - *Recommandation* : non, étape 3
  - <u>**Réponse**</u> : 
- **P17** — Fichiers du coffre : index chiffré plutôt qu'exclu
  - *Recommandation* : chiffré
  - <u>**Réponse**</u> : 
- **P18** — OCR en option téléchargeable
  - *Recommandation* : oui, plus tard
  - <u>**Réponse**</u> : 

### 2.4 Spécification « Chiffrement de bout en bout, coffre personnel » (`specs/chiffrement-e2e-perso.md`)

- **P19** — Unité chiffrée : dossier « coffre » plutôt que tout le Drive
  - *Recommandation* : coffre
  - <u>**Réponse**</u> : l'utilisateur choisi les répertoires qu'il veut chiffrer. La difficulté est d'organiser le partage des clés et leur révocation. Pour l'instant on va faire un chiffrage uniquement pour l'utilisateur et on verra plus tard à faire quelque chose ressemblant au partage pour bitwarden
- **P20** — Noms chiffrés
  - *Recommandation* : oui
  - <u>**Réponse**</u> : oui
- **P21** — Format age (déchiffrable sans notre application)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : oui
- **P22** — Verrouillage automatique par défaut, option « rester déverrouillé sur ce poste »
  - *Recommandation* : oui
  - <u>**Réponse**</u> : oui
- **P23** — Clé de secours obligatoire à la création
  - *Recommandation* : oui
  - <u>**Réponse**</u> : on verra plus tard à gérer proprement les clés
- **P24** — Enveloppe de la clé aussi dans le gestionnaire de mots de passe Twake
  - *Recommandation* : plus tard
  - <u>**Réponse**</u> : ok
- **P25** — Préparer le format pour un futur partage (sans l'activer)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok, mais c'est un sujet délicat, une étude solide d'architecture et de sécurité sera nécessaire

### 2.5 Prochaines étapes que je propose (dis lesquelles lancer)

- **P26** — Écran des modifications refusées avec « Réessayer » (si P11 ok)
  - <u>**Réponse**</u> : ok
- **P27** — Fiabiliser les 3 tests instables listés au catalogue (§ 4 bis)
  - <u>**Réponse**</u> : ok
- **P28** — Mesures Windows manquantes (1 000 changements, délai d'apparition) + délai de 3 s des suppressions sous Windows
  - <u>**Réponse**</u> : ok
- **P29** — Moteur Office interchangeable (OnlyOffice isolé derrière une interface ; Euro-Office / ElixirOffice plus tard)
  - <u>**Réponse**</u> : ok
- **P30** — Connexion automatique des applications (si P1 = A)
  - <u>**Réponse**</u> : ok
- **P31** — Passage de l'application à notre x2t et à nos polices (si P2 = oui)
  - <u>**Réponse**</u> : ok
- **P32** — Idées et risques retenus de l'analyse cozy-desktop (§ 2.6)
  - <u>**Réponse**</u> : ok

### 2.6 Analyse de l'ADR cozy-desktop sur les drives partagés

Document complet : `analyses/adr-cozy-desktop-drives-partages.md` (comparaison point par point, 12 scénarios de test
proposés EDGE-SD-01 à 12). Leur ADR (PR cozy-labs/cozy-desktop#2535, pas encore de code) a repéré des risques que
notre moteur **ne couvre pas encore** (vérifié dans notre code, pas encore par des tests) :

- **H1 — dossiers vides chez les membres** : quand un dossier est déplacé dans un drive, le flux du drive envoie les
  dossiers mais pas les fichiers (côté cozy-stack) ; il faut relister le dossier par la route du drive, comme eux.
- **H2 — déplacement entre deux drives du même propriétaire** : selon l'ordre de lecture des flux, l'élément est
  supprimé puis recréé (cache, épinglage perdus). Correction : appliquer créations et mises à jour de tous les flux
  avant les suppressions.
- **H3 — perte possible** : un fichier en cache déplacé hors ligne hors d'un drive, puis drive retiré avant l'envoi :
  le fichier disparaît sans passer par « Récupérés ».
- **H4 — un drive injoignable bloque toute la synchro** (Drive personnel compris), sans dire lequel.
- **H5 — déplacement entre instances interrompu** : la reprise crée un doublon.
- Moyens : deux drives de même nom (le second inaccessible sous Linux), drive passé en lecture seule avec des
  modifications en attente, drives imbriqués, coût de N flux pour une organisation.

Là où notre conception est en avance (à partager plus tard avec leur équipe si tu le souhaites) : retrait d'un drive
seulement sur deux signaux, identité par identifiant serveur, pas de nouvelle permission OAuth, écriture bloquée au
niveau du système de fichiers dans un drive en lecture seule, et le 422 de la stack sur un `PATCH` qui traverse la
frontière d'un drive possédé (leur ADR ne le traite pas).

- **P33** — Lancer un chantier « drives partagés : risques H1-H5 et moyens », avec les scénarios EDGE-SD (il faut un second compte propriétaire dans l'instance de test `edge`)
  - *Recommandation* : oui, en priorité (H3 est une perte de données possible)
  - <u>**Réponse**</u> : ok
- **P34** — Un drive injoignable : tout bloquer (leur choix) ou continuer les autres et **reporter seulement les suppressions**, en nommant le drive en cause dans l'état
  - *Recommandation* : continuer et reporter les suppressions
  - <u>**Réponse**</u> : ok
- **P35** — Drive passé en lecture seule avec des modifications en attente : comme eux (pas de copie de conflit dans le drive, réessai toutes les 10 min, une alerte par drive « Envoyer maintenant / Annuler »), mais notre version locale va dans « Récupérés » (ADR 021) plutôt qu'à la corbeille
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok
- **P36** — Partager plus tard nos constats avec l'équipe cozy-desktop (dans le cadre des contributions que tu veux préparer)
  - *Recommandation* : oui, plus tard, avec toi
  - <u>**Réponse**</u> : ok

### 2.7 Pistes d'UX (venues de l'autre discussion ; détail : `ux/accueil-et-assistant-ia.md`, maquette pages 8 et 9)

- **P37** — Écran d'accueil (six pistes, ex-K.1 UX)
  - *Proposition* : A « Bureau Twake » (reprend la home web) au quotidien, B « Deux portes » au premier lancement, E « Palette éclair » (Ctrl Espace) en raccourci ; C et D plus tard, F en option
  - <u>**Réponse**</u> : il faut pour l'instant reprendre la home web fournie par la stack, jouable ?
- **P38** — Assistant IA, périmètre v1 (douze pistes, ex-K.2 UX)
  - *Proposition* : 1 (panneau ancré), 3 (cartes d'action, modèle des « chat actions » de cozy-stack), 4 (brouillon dans l'application), 12 (autonomie, planchers, journal) ; conséquence : donner aux fenêtres d'applications un pont de type WebMCP (`navigator.modelContext`)
  - <u>**Réponse**</u> : non, on reporte l'ia à plus tard
- **P39** — Applications hors stack Cozy (Mail, Chat, Agenda), ex-K.3 UX
  - *Proposition* : demander à leurs équipes de déclarer des outils (WebMCP) ; sinon, cartes d'action et pilotage de la page seulement
  - <u>**Réponse**</u> : plus tard
- **P40** — Accueil orienté agents (page 8b, six pistes, ex-K.4 UX)
  - *Proposition* : K « Dossiers qui travaillent » comme colonne vertébrale, avec J « Parapheur » et G « Missions » comme vues de l'accueil, I « La Une » en option ; remplace A à terme ?
  - <u>**Réponse**</u> : plus tard

par contre implémenter une première version du lanceur serait pertinent.
## 3. Précisions demandées et suites (2026-12-22)

_Tes réponses sont prises en compte. Lancé le 2026-12-22 : drives partagés (P33-P35), connexion automatique (P30),
écran des modifications refusées (P26), lanceur v1, moteur Office interchangeable (P29), tests instables (P27),
mesures Windows (P28), trousseau de la VM Ubuntu (P13). L'IA, les applications hors stack et l'accueil orienté
agents sont reportés (P38-P40). Spécification du chiffrement mise à jour (P19, P23, P25)._

**P2 — Où serait faite la publication ?** Sur GitHub, dans le dépôt public du projet, onglet « Releases » :
`https://github.com/Benibur/twake-desktop-ng/releases`, deux publications marquées « pre-release » :
`x2t-10.0.0.169-tdesk1` (fichier `x2t.zip`, 20 Mo) et `fonts-1-oo10.0.0.169` (`twake-fonts.zip`, 16 Mo), chacune avec
son empreinte sha512, sa notice de licence et l'adresse des sources (`infra/x2t-wasm`, `infra/fonts`). La CI GitHub et
`bin/build` les téléchargent et vérifient l'empreinte. Autres possibilités : `builds.tdesk` (derrière Authelia : la CI
ne peut pas y accéder) ou `updates.tdesk` (jeton : il faudrait le donner à la CI comme secret GitHub).
- <u>**Réponse**</u> : ok

**P3 — Renommage hors ligne.** Non, rien à voir avec le dossier Twake Drive ni l'explorateur : là, tout reste
modifiable hors ligne et part au retour du réseau. La question ne concerne que la **fenêtre Drive (web) hors ligne** :
quand on y renomme un fichier, Drive envoie tout le document (tous ses attributs). Nous appliquons le nouveau nom et
le dossier via le dossier Twake Drive. Si la même requête changeait en plus un autre attribut que nous ne savons pas
appliquer hors ligne (ex. favori), je propose de refuser cette requête-là (message « disponible au retour du réseau »)
plutôt que d'appliquer le nom et de perdre l'autre changement sans le dire. Cas jamais observé.
- <u>**Réponse**</u> : ha, oui, l'app drive ouverte dans un browser (et non en tant qu'app du desktop) ne peut pas modifier les fichiers en mode hors ligne.

**P6 — Vue « Partages » de la fenêtre Drive hors ligne.** Hors ligne, les listes « Partagés avec moi » / « Partagés
par moi » de Drive viennent de la dernière réponse vue en ligne, car le service ne connaît pas les membres ni les
droits des partages. Conséquence : un partage reçu pendant qu'on est hors ligne n'y apparaît qu'au retour du réseau
(les fichiers, eux, sont bien dans le dossier Twake Drive). Alternative : fabriquer une liste partielle depuis le
service (sans membres ni droits). Recommandation : dernière liste vue en ligne.
- <u>**Réponse**</u> : je commence à comprendre, mais que veux tu dire par "le service ne connaît pas les membres ni les droits des partages." reformule moi l'ensemble de la question.

**P8 — Vignettes dans la fenêtre Drive hors ligne.** En mode grille, Drive affiche des aperçus. Hors ligne : les
aperçus vus en ligne restent ; pour une image présente sur le poste, l'aperçu est fabriqué sur place ; pour un PDF ou
une vidéo jamais vus en ligne, on affiche l'icône de son type (fabriquer l'aperçu demanderait un moteur PDF et vidéo
dans l'application). Recommandation : l'icône suffit.
- <u>**Réponse**</u> : l'icone suffit

**P9 — Mise à jour de la base locale.** À l'installation de cette version, la base locale du service gagne de
nouvelles informations (favoris, références). Pour les remplir, le service relit **une fois** tout l'historique des
changements du serveur (métadonnées seulement, aucun contenu retéléchargé), en tâche de fond : quelques minutes pour
100 000 éléments, synchro normale pendant ce temps. Alternative : remplir au fil des changements (les favoris
anciens n'apparaîtraient hors ligne qu'après avoir été touchés). Recommandation : relecture unique.
- <u>**Réponse**</u> : relecture unique en effet

**P10 — Erreur serveur qui ne cesse pas.** Exemple réel : un nom de fichier trop long pour le stockage du serveur
fait répondre « erreur 500 » à chaque essai. Aujourd'hui le service réessaie indéfiniment (toutes les 10 min au
plus) et affiche « Serveur Twake indisponible », ce qui est faux pour tout le reste. Proposition : au bout de 24 h
d'échecs sur **une même modification**, la classer « refusée par le serveur » : elle apparaît dans la liste des
modifications refusées (P26) avec « Réessayer », les autres modifications continuent, l'état redevient normal.
- <u>**Réponse**</u> : Ok pour ta proposition. 

**P14-P18 (index plein texte)** : non remplies. « ok » valide les cinq recommandations du § 2.3.
- <u>**Réponse**</u> : ok, peux tu me dire quelle moteur d'indexation tu comptes utiliser ? est ce un index qui serait partageable avec un autre terminal, par ex u mobile, pour qu'il puisse faire une recherche plein texte sans avoir eu à calculer l'index ? est il possible de synchroniser efficacement des index ? ou de les mirorrer ?

**P37 — Reprendre la home web de la stack : jouable ?** Oui : la home est une application Twake installée sur
l'espace (`home`), comme Drive ; elle s'ouvre déjà dans sa fenêtre depuis le lanceur d'applications. Proposition :
en faire l'**accueil** de Twake Desktop NG — « Ouvrir Twake » (menu de l'icône) et un clic sur l'application dans la
barre des tâches / le dock ouvrent la fenêtre « Accueil » (home web) ; la fenêtre actuelle (état de la synchro,
activité, préférences) reste accessible depuis le menu de l'icône. Hors ligne, la home n'a pas de mode hors ligne :
message « disponible au retour du réseau » avec un accès à la fenêtre Drive.
- <u>**Réponse**</u> : ok, mais pour le hors ligne, en quoi en a t elle besoin puisque tu peux intercepter toutes ces requêtes vers le serveur et y répondre avec des données locales. 

**Lanceur v1** (ta demande ; maquette page 10, `ux/accueil-et-assistant-ia.md` § 3). Périmètre proposé, **sans IA**
(P38 reporté) : raccourci global, champ unique qui complète au fil de la frappe ; résultats : dossiers et fichiers
(base locale, donc aussi hors ligne ; état local de chaque fichier), applications Twake, commandes (pause de la
synchro, préférences, nouveau document dans un dossier) ; préfixes `/` (parcours des dossiers) et `>` (applications
et commandes) ; aperçu à droite (emplacement, état, actions). Plus tard : `#` tags, `@` personnes, recherche dans le
contenu (après l'index plein texte), assistant.
- **Raccourci par défaut sous Windows** : Alt Espace est déjà pris (menu de fenêtre, PowerToys Run). Proposition :
  **Ctrl Alt Espace** sous Windows, Super Espace sous Linux (réglable, avec détection de conflit).
- <u>**Réponse**</u> : ok


## 4. Réponses à tes questions du 2026-12-22 (second passage)

**P2 — fait.** Publiées le 2026-12-22 (pré-versions) :
`https://github.com/Benibur/twake-desktop-ng/releases/tag/x2t-v10.0.0.169%2Btdesk1` et
`https://github.com/Benibur/twake-desktop-ng/releases/tag/fonts-v1%2Boo10.0.0.169`. Téléchargement vérifié (empreintes
sha512 identiques). L'application utilise désormais notre x2t ; l'installateur Windows de la CI embarque les polices
libres.

**P3 — précision.** Pas tout à fait : dans un **navigateur ordinaire**, Drive ne marche pas du tout hors ligne (rien à
faire de notre côté). Dans la **fenêtre Drive de Twake Desktop NG**, les écritures hors ligne **marchent** (créer,
importer, renommer, déplacer, corbeille), et le dossier Twake Drive aussi. La question ne portait que sur un cas rare
de cette fenêtre (une requête qui change le nom **et** un autre attribut). Je considère ta réponse comme un « ok » ;
dis-moi si tu vois les choses autrement.

**P6 — reformulation.** Un « partage » sur Twake, ce n'est pas seulement des fichiers : c'est aussi une fiche
(`io.cozy.sharings`) qui dit **qui** partage **quoi** avec **qui**, et avec quels droits (lecture ou écriture). Le
service de synchro ne copie aujourd'hui que les **fichiers** (`io.cozy.files`) : il sait qu'un dossier vient d'un
partage, mais pas la liste des partages, leurs membres ni leurs droits. Or les vues « Partagés avec moi » et
« Partagés par moi » de Drive sont construites à partir de ces fiches. Hors ligne, deux possibilités :
- (a) montrer la **dernière liste vue en ligne** (gardée par la fenêtre Drive) : simple, mais un partage reçu
  pendant la coupure n'y apparaît qu'au retour du réseau ;
- (b) faire **copier aussi les fiches de partage par le service** (elles sont petites ; avec la connexion
  automatique P1 = A, le jeton de l'appareil a le droit de les lire) : les vues sont alors justes hors ligne,
  membres et droits compris.
Nouvelle recommandation : **(b)**, maintenant que P1 = A le permet ; (a) reste le repli.
- <u>**Réponse**</u> : b : peux tu me dire comment tu récupères les doctypes tel que les `io.cozy.sharings` en local ? comment les synchronises tu ?

**P14-P18 — ok, noté.** Tes questions sur le moteur :
- **Moteur** : **tantivy** (bibliothèque Rust du type Lucene, intégrée au service, sans serveur à part), avec un
  comparatif rapide avec SQLite FTS5 en début de chantier.
- **Partager l'index avec un autre terminal (mobile)** : techniquement possible (un index tantivy est fait de
  « segments » immuables qu'on peut copier et fusionner ; on pourrait les déposer, chiffrés, dans un dossier caché du
  Drive), mais je le déconseille en v1 :
  - chaque poste n'indexe que **ce qu'il a téléchargé** : l'index d'un poste ne couvre pas tout le Drive ; un index
    complet obligerait un poste à tout télécharger ;
  - l'index **contient le texte** des documents : le déposer sur le serveur revient à y mettre leur contenu
    (inacceptable pour le coffre chiffré, sauf index chiffré, et alors seuls nos clients peuvent le lire) ;
  - le format dépend de la version de tantivy : le mobile devrait embarquer le même moteur ;
  - en ligne, le mobile a déjà la **recherche plein texte du serveur** (cozy-stack, si elle est activée).
- **Synchroniser ou mettre en miroir des index** : oui en principe (copie des nouveaux segments, fusion), c'est
  efficace en volume ; mais il faut gérer les suppressions, les versions du moteur et le chiffrement. À étudier comme
  étape ultérieure (« index partagé chiffré entre mes appareils ») si le besoin mobile hors ligne se confirme.
Recommandation : v1 locale à chaque poste ; étude du partage plus tard. Réponse : Ok pour le moment, mais note bien que l'objectif est que tous les index ne puissent se calculer que côté client et que le serveur n'en voit passer que des versions chiffrées, l'objectif étant de progressivement basculer sur une architecture totalement chiffrée en end to end. 

**P37 — la home hors ligne.** Tu as raison : la même interception que pour Drive peut répondre aux requêtes de la
home avec des données locales. Pour la home, ce sont surtout des listes (applications, connecteurs, réglages,
actualités) : il suffit de **garder les dernières réponses vues en ligne** et de les resservir, en lecture seule
(ce que fait déjà la fenêtre Drive pour ses vues). Ce qui ne peut pas marcher hors ligne (installer une application,
lancer un connecteur) affiche « disponible au retour du réseau ». Recommandation : home utilisable hors ligne en
lecture seule, de cette façon.
- <u>**Réponse**</u> : ok

## 5. Lanceur v1 : livré (2026-12-22), quatre questions

Fait : raccourci global, champ unique (fichiers et dossiers aussi hors ligne, applications, commandes, préfixes `/`
et `>`), aperçu, préférences ; affichage en 7 à 43 ms ; recherche des noms en 2 à 12 ms sur 115 000 éléments.
Vérifié sous Linux (X11 simulé, doubles du portail Wayland et de GNOME) ; Windows et macOS non essayés.

- **P41** — Ajouter « Rechercher… » au menu de l'icône (juste après « Ouvrir Twake Desktop NG ») : utile sous Wayland sans raccourci
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok
- **P42** — GNOME sous Wayland (pas de raccourci global possible sans le portail, absent de GNOME 46) : proposer de créer le raccourci GNOME **dès la fin de l'assistant** (une notification), et prendre Ctrl Alt Espace par défaut sous GNOME (Super Espace y change la source de saisie)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok
- **P43** — « Nouveau document » : créé dans le dernier dossier ouvert depuis le lanceur, ou dans un dossier choisi par Tab (en attendant de savoir lire le dossier ouvert dans l'explorateur)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok
- **P44** — Fenêtre du lanceur gardée prête en mémoire (un moteur de rendu, environ 50 à 80 Mo, à mesurer) pour s'afficher en moins de 100 ms
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok

## 6. Connexion automatique et modifications refusées : livrés (2026-12-22), trois questions

Fait : l'assistant demande les droits complets (code à 6 chiffres reçu par e-mail, une fois) ; chaque application
s'ouvre déjà connectée, dans nos fenêtres et dans le navigateur, par un code à usage unique (le jeton de l'appareil ne
quitte jamais le trousseau ni le processus principal) ; les anciennes installations peuvent s'autoriser depuis
Préférences › Compte ; liste des modifications refusées avec « Réessayer » et « Annuler la modification » (contenu
local mis dans « Récupérés »). ADR 025.

- **P45** — La page de cozy-stack qui demande le code s'intitule « Application non certifiée » : la garder telle quelle pour l'instant, et proposer plus tard à la plateforme une formulation adaptée aux applications de bureau (dans nos contributions)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : reformule
- **P46** — « Annuler la modification » aussi sous Windows (demande un vrai travail dans le service Windows)
  - *Recommandation* : plus tard
  - <u>**Réponse**</u> : précise
- **P47** — Bug existant : « Déconnecter cet appareil » ne ferme pas la session web côté serveur (cozy-stack exige un jeton d'application). Correction sans toucher au serveur : la faire depuis une page Twake ouverte en arrière-plan dans notre fenêtre, qui détient ce jeton
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok

## 7. Drives partagés : risques H1-H5 corrigés (2026-12-22), quatre questions

Fait, chacun avec son scénario de test (EDGE-SD, 9/9) : plus de perte quand un drive est retiré après un déplacement
hors ligne (H3), fichiers des dossiers entrés dans un drive (H1), déplacements entre drives sans suppression puis
recréation (H2), un drive injoignable ne bloque plus les autres et il est nommé (H4, ta décision P34), déplacement
entre instances interrompu sans doublon (H5), deux drives de même nom (« Projet » et « Projet (2) »), drive passé en
lecture seule : modifications gardées, réessayées toutes les 10 min et dès que les droits reviennent, une alerte par
drive, notre version dans « Récupérés » (ta décision P35).

- **P48** — Afficher les modifications refusées par un drive en lecture seule (« Envoyer maintenant / Annuler ») dans le même écran que les autres modifications refusées
  - *Recommandation* : oui
  - <u>**Réponse**</u> : oui
- **P49** — Un drive injoignable alors que tout le reste est synchronisé : état « avertissement » (orange) plutôt qu'« erreur » (rouge)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : oui
- **P50** — Drives imbriqués (un drive à l'intérieur d'un autre) : une seule représentation, à l'intérieur du drive englobant (comme cozy-desktop), plutôt que deux
  - *Recommandation* : une seule
  - <u>**Réponse**</u> : 2 représentation serait un pb ? les binaires en cache ne seraient là qu'une fois non ? c'est l'avantage du vfs non ?
- **P51** — Dossiers créés et renommages faits hors ligne dans un drive retiré ensuite : les contenus vont déjà dans « Récupérés » ; le dire aussi dans l'activité
  - *Recommandation* : oui
  - <u>**Réponse**</u> : oui

## 8. Tests fiabilisés, mesures Windows (2026-12-22), une décision

Fait : les quatre tests instables ont chacun une cause trouvée et corrigée (dont **un vrai bug du service sous Linux** :
un fichier écrit puis relu aussitôt après sa fermeture pouvait paraître vide ; corrigé et testé) ; suppressions sous
Windows prises en compte en 0,5 s au lieu de 3,6 s ; trousseau de la VM Ubuntu sans mot de passe (P13).

Mesures Windows sur l'espace de 100 000 éléments : **seuils non tenus** — 1 000 changements en 70 s (seuil 30 s),
changement du serveur visible en 20 s environ (seuil 2 s). Linux tient les seuils (22 s et 0,4 s). Cause trouvée : à
chaque cycle, le service Windows reparcourt tout le dossier synchronisé (environ 20 s à cette taille), même quand
seul le serveur a changé.

- **P52** — Revoir le moteur du service Windows : ne parcourir que les dossiers signalés par les notifications du système, reconnaître les fichiers par leur identifiant NTFS au lieu de les ouvrir un par un (changement de fond du moteur Windows)
  - *Recommandation* : oui, prochain chantier Windows
  - <u>**Réponse**</u> : ok


## 9. Suites de tes réponses du 2026-12-22 (troisième passage)

_Tous les tableaux de ce fichier sont désormais des listes. Lancé ce jour : **fiches de partage en local** (P6 b) avec
P48, P49 et P51 ; **accueil = home web**, aussi hors ligne (P37), retouches du **lanceur** (P41-P43) et correction de
la **déconnexion** (P47) ; **refonte du moteur Windows** (P52). Ton objectif d'architecture **entièrement chiffrée de
bout en bout** (index calculés seulement sur le poste, le serveur n'en voit que des versions chiffrées) est noté dans
les deux spécifications._

- **P6 (b) — Comment le service récupère et synchronise les `io.cozy.sharings` ?**
  - **Lecture initiale** : `GET /data/io.cozy.sharings/_all_docs?include_docs=true` (ou la route de cozy-stack
    `/sharings/…` qui liste les partages avec leurs membres), permise par le jeton à droits complets (P1 = A).
  - **Mises à jour** : le **flux des changements** de ce doctype (`GET /data/io.cozy.sharings/_changes?since=<seq>`),
    exactement comme pour les fichiers : on garde la dernière position (`seq`) et on ne relit que ce qui a changé ;
    plus la connexion **temps réel** (WebSocket `/realtime`, déjà utilisée pour les fichiers) qui signale un
    changement et déclenche la lecture.
  - **Stockage** : une table de la base SQLite locale (identifiant, révision, document JSON, plus quelques colonnes
    utiles : propriétaire, membres, droits, dossier racine), mise à jour au fil du flux.
  - **Usage** : les vues « Partagés avec moi / par moi » de la fenêtre Drive hors ligne, et la détection d'un droit qui
    passe en lecture seule (P35) sans attendre un refus d'écriture.
  - C'est le **même mécanisme générique** que celui qu'on pourra réutiliser pour d'autres doctypes (piste « applications
    Twake servies depuis la base locale », `todo.md`).
  - <u>**Réponse**</u> : _(rien à faire si ça te va : le chantier est lancé)_ : ok

- **P45 — reformulation.**
  - Pour obtenir les droits complets (P1 = A), cozy-stack affiche **sa propre page** (on ne peut pas la modifier sans
    toucher au serveur), qui demande le code à 6 chiffres reçu par e-mail. Son titre actuel est **« Application non
    certifiée »**, ce qui peut inquiéter l'utilisateur alors que c'est notre application officielle.
  - Ce qu'on fait déjà : notre assistant affiche **au-dessus** de cette page une phrase d'explication (« Pour ouvrir vos
    applications sans vous reconnecter, saisissez le code reçu par e-mail »).
  - *Proposition* : garder cette page telle quelle pour l'instant, et proposer plus tard, dans nos contributions à
    cozy-stack, un titre adapté (par ex. « Confirmer cet appareil »), ou que Twake Desktop NG soit « certifié » par la
    plateforme comme l'application mobile (alors plus de code e-mail).
  - <u>**Réponse**</u> : ok (mais comment fait l'app mobile ? l'utilisateur passe par une telle page ?)

- **P46 — précision.**
  - Dans l'écran des **modifications refusées**, le bouton « Annuler la modification » remet l'élément dans l'état du
    serveur (et garde notre version dans « Récupérés »). Il marche sous **Linux**.
  - Sous **Windows**, le service utilise l'API Cloud Files : annuler veut dire réécrire proprement le fichier
    « fantôme » sur le disque (contenu, nom, place), ce qui n'est pas encore codé ; le bouton y est donc **masqué**
    (seul « Réessayer » apparaît).
  - *Proposition* : le faire **plus tard**, avec la refonte du moteur Windows (P52), qui touche les mêmes parties.
  - <u>**Réponse**</u> : ok

- **P50 — deux représentations d'un drive imbriqué : un problème ?**
  - Tu as raison sur un point : sous **Linux**, le contenu en cache est rangé par identifiant, il ne serait stocké
    **qu'une fois** même montré à deux endroits.
  - Mais deux représentations posent d'autres problèmes :
    - **Windows** : chaque fichier fantôme a **son propre contenu** sur le disque ; deux représentations = deux
      téléchargements et **double place** (pas de lien partagé entre fantômes) ;
    - **un même fichier à deux chemins** : un logiciel qui l'ouvre par un chemin et un autre par le second, une
      modification faite d'un côté doit apparaître instantanément de l'autre (cache du noyau à invalider aux deux
      endroits) ; risques de doublons dans les sauvegardes et les recherches de l'utilisateur ;
    - **déplacements ambigus** : déplacer l'élément sous un chemin le fait aussi « bouger » sous l'autre ;
    - c'est aussi le choix de cozy-desktop, et celui de l'interface web de Drive.
  - *Recommandation* : **une seule représentation** (dans le drive englobant), avec dans « Drives partagés » un
    raccourci vers ce dossier si l'utilisateur veut le retrouver à cet endroit.
  - <u>**Réponse**</u> : ok

## 10. Accueil, lanceur, déconnexion : livrés (2026-12-22), quatre questions

_Fait : « Ouvrir Twake » (menu de l'icône, avant « Ouvrir Twake Desktop ») et le lancement de l'application ouvrent
l'**Accueil** (home web, déjà connectée) ; **hors ligne**, l'Accueil montre en lecture seule ce qui a été vu en ligne,
les actions qui demandent le réseau l'expliquent ; « Rechercher… » ouvre le lanceur ; sous GNOME Wayland, une
notification propose de créer le raccourci (Ctrl Alt Espace) ; « Déconnecter cet appareil » ferme bien la session web
sur le serveur (vérifié)._

- **P53** — Deux entrées voisines « Ouvrir Twake » et « Ouvrir Twake Desktop » : renommer la seconde ?
  - *Proposition* : « **Synchronisation et activité** » (c'est ce que montre cette fenêtre)
  - <u>**Réponse**</u> : ok
- **P54** — Panneau de l'icône sous **Windows et macOS** : ajouter « Accueil » et « Rechercher… » en bas du panneau (ils ne sont que dans son menu du clic droit)
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok
- **P55** — Quand l'utilisateur **lance lui-même** l'application, ouvrir l'Accueil (et non plus la fenêtre de synchronisation)
  - *Recommandation* : oui (déjà fait ainsi)
  - <u>**Réponse**</u> : ok
- **P56** — **Précharger l'Accueil** en arrière-plan (comme Drive), pour qu'il s'ouvre hors ligne même s'il n'a jamais été ouvert en ligne sur ce poste
  - *Recommandation* : oui
  - <u>**Réponse**</u> : ok

## 11. Fiches de partage en local, état orange, refus par drive : livrés (2026-12-22), deux questions

_Fait : le service garde les partages (membres, droits) dans sa base ; les vues « Partagés avec moi / par moi » de la
fenêtre Drive sont justes hors ligne ; un drive passé en lecture seule est repéré en 0,2 s, avant toute écriture
refusée ; refus par drive dans l'écran des modifications refusées (« Envoyer maintenant / Annuler ») ; état **orange**
quand seul un drive est injoignable ; pertes de dossiers créés et de renommages signalées dans l'activité. Le
mécanisme est générique (« miroir de doctypes ») et resservira pour d'autres données._

- **P57** — **Le mécanisme diffère de celui que je t'avais décrit** (§ 9, P6) : cozy-stack interdit de lire
  `io.cozy.sharings` par l'API de données (doctype réservé, réponse 403 quel que soit le jeton), donc **pas de flux des
  changements** pour ce type.
  - *Ce qui est fait à la place* : le service lit la liste des partages par la route que Drive utilise lui-même
    (`/sharings/doctype/io.cozy.files`), ne met à jour que ce qui a changé (comparaison des révisions), et relit dès
    qu'un événement **temps réel** signale un changement (sinon toutes les minutes pour les anciennes installations).
  - Le flux des changements avec position gardée existe dans le mécanisme générique, pour les types de données
    lisibles.
  - *Recommandation* : accepter
  - <u>**Réponse**</u> : ok
- **P58** — **Avatars des membres** d'un partage hors ligne : aujourd'hui, pour un membre jamais vu en ligne, Drive
  affiche ses initiales. Les garder aussi hors ligne (copie vue en ligne, ou fournis par le service) ?
  - *Recommandation* : les initiales suffisent pour l'instant
  - <u>**Réponse**</u> : ok

## 12. Réponse à ta question sur P45, et suites (2026-12-22)

- **Comment fait l'application mobile ?** Elle ne passe pas par cette page, sauf exception :
  - elle se fait **certifier** comme application officielle (« flagship ») par le magasin d'applications : Android
    fournit une attestation **Play Integrity**, iOS une attestation **App Attest**, que cozy-stack vérifie
    (`POST /auth/clients/:id/attestation`, doc `flagship.md` de cozy-stack) ; l'application certifiée obtient les
    droits complets **sans code e-mail** ;
  - si cette certification échoue (téléphone modifié, pas de services Google…), elle retombe sur la **certification
    manuelle** : le même code à 6 chiffres envoyé par e-mail que nous utilisons.
  - Un ordinateur de bureau n'a pas d'équivalent de ces attestations : d'où le code e-mail. Une évolution possible,
    à proposer plus tard à la plateforme : certifier l'application de bureau par sa **signature de code** (Windows,
    macOS) ou par une autre preuve, ou lui donner une page et un titre adaptés.
- **Lancé ce jour** : drives imbriqués en une seule représentation (P50), renommage « Synchronisation et activité »
  (P53), Accueil et « Rechercher… » dans le panneau Windows/macOS (P54), préchargement de l'Accueil (P56) ; « Annuler
  la modification » sous Windows (P46) confié au chantier de refonte du moteur Windows en cours.

## 13. Drives imbriqués, menu, panneau, Accueil préchargé : livrés (2026-12-23), quatre questions

_Fait : un drive placé dans un autre (ou dans un dossier partagé avec toi) n'apparaît qu'**une fois**, dans le
dossier qui le contient, avec un **lien** dans « Drives partagés » (un seul téléchargement, ADR 027) ; l'entrée du
menu s'appelle « Synchronisation et activité » ; « Accueil » et « Rechercher… » en bas du panneau Windows/macOS ;
l'Accueil est préchargé et s'ouvre hors ligne même jamais ouvert en ligne. Toutes les questions précédentes sont
réglées._

- **P59** — Panneau Windows/macOS : une ligne « Accueil | Rechercher… » au-dessus de la rangée d'icônes, où le premier
  bouton devient « **Synchronisation** » (raccourci de « Synchronisation et activité »). Ça te va ? (vu seulement en
  simulation sous Linux)
  - *Recommandation* : oui
  - <u>**Réponse**</u> :
- **P60** — Le dernier bouton de l'assistant devient lui aussi « Synchronisation et activité ».
  - *Recommandation* : oui
  - <u>**Réponse**</u> :
- **P61** — Préchargement de l'Accueil : une visite cachée d'environ 9 s et 17 Mo gardés, seulement quand l'Accueil
  change de version.
  - *Recommandation* : oui
  - <u>**Réponse**</u> :
- **P62** — Le lien vers un drive imbriqué porte le **nom du drive**, sans suffixe ; sous Windows ce sera un
  raccourci `.lnk` (un lien symbolique demanderait des droits d'administrateur).
  - *Recommandation* : oui
  - <u>**Réponse**</u> :
