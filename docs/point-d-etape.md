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
Réponse :

**P2. Publier notre x2t et le paquet de polices libres** (ex-I.1)
Une « release » GitHub du dépôt public (binaires AGPL, sources : `infra/x2t-wasm`, `infra/fonts` et étiquettes
ONLYOFFICE citées), adresses et empreintes inscrites dans l'application. Sans cela : x2t de CryptPad, et pas de
polices libres dans l'installateur Windows de la CI. Recommandation : **oui**.
Réponse :

### 2.2 Validations rapides (ma recommandation : oui partout)

| # | Sujet | Proposition | Réponse |
|---|---|---|---|
| P3 | Renommage hors ligne dans Drive (ex-H.1) | Refuser (« disponible au retour du réseau ») si Drive envoie un changement qu'on ne sait pas vérifier, plutôt que de le perdre | |
| P4 | Imports hors ligne (ex-H.2) | Pas de limite de taille (désormais écrits en flux) | |
| P5 | Retour du réseau (ex-H.3) | Drive attend jusqu'à 60 s que tout soit envoyé avant de se recharger (1,7 s en pratique) | |
| P6 | Vue « Partages » hors ligne (ex-K.1 Drive) | Dernière liste vue en ligne | |
| P7 | Préchargement de Drive (ex-K.2 Drive) | Paquet de Drive (~28 Mo, registre des applications) + visite cachée, seulement quand Drive change de version | |
| P8 | Vignettes hors ligne (ex-K.3 Drive) | Icône du type pour les PDF et vidéos jamais vus en ligne | |
| P9 | Base locale v4 (ex-K.4 Drive) | Relecture complète des flux une fois à la migration (quelques minutes pour 100 000 éléments) | |
| P10 | Erreur serveur persistante (ex-L.1) | Au bout de 24 h, « refusée par le serveur » (visible, « Réessayer ») | |
| P11 | Modifications refusées (ex-L.2) | Écran avec la liste et un bouton « Réessayer » | |
| P12 | Échange de deux noms (ex-L.3) | Nom temporaire `…twake-swap-<n>…` visible une fraction de seconde | |
| P13 | VM Ubuntu : trousseau | Elle redemande le mot de passe du trousseau « login » à chaque redémarrage : lui donner un mot de passe vide (VM de test seulement) | |

### 2.3 Spécification « Index local plein texte » (`specs/index-plein-texte.md`)

| # | Question | Recommandation | Réponse |
|---|---|---|---|
| P14 | Garder le texte indexé d'un fichier sorti du cache (retrouvé, réseau nécessaire pour l'ouvrir) | oui, avec plafond | |
| P15 | Indexer tout le cache (pas seulement épinglés / en attente) | oui | |
| P16 | Recherche du système GNOME dès la v1 | non, étape 3 | |
| P17 | Fichiers du coffre : index chiffré plutôt qu'exclu | chiffré | |
| P18 | OCR en option téléchargeable | oui, plus tard | |

### 2.4 Spécification « Chiffrement de bout en bout, coffre personnel » (`specs/chiffrement-e2e-perso.md`)

| # | Question | Recommandation | Réponse |
|---|---|---|---|
| P19 | Unité chiffrée : dossier « coffre » plutôt que tout le Drive | coffre | |
| P20 | Noms chiffrés | oui | |
| P21 | Format age (déchiffrable sans notre application) | oui | |
| P22 | Verrouillage automatique par défaut, option « rester déverrouillé sur ce poste » | oui | |
| P23 | Clé de secours obligatoire à la création | oui | |
| P24 | Enveloppe de la clé aussi dans le gestionnaire de mots de passe Twake | plus tard | |
| P25 | Préparer le format pour un futur partage (sans l'activer) | oui | |

### 2.5 Prochaines étapes que je propose (dis lesquelles lancer)

| # | Chantier | Réponse |
|---|---|---|
| P26 | Écran des modifications refusées avec « Réessayer » (si P11 ok) | |
| P27 | Fiabiliser les 3 tests instables listés au catalogue (§ 4 bis) | |
| P28 | Mesures Windows manquantes (1 000 changements, délai d'apparition) + délai de 3 s des suppressions sous Windows | |
| P29 | Moteur Office interchangeable (OnlyOffice isolé derrière une interface ; Euro-Office / ElixirOffice plus tard) | |
| P30 | Connexion automatique des applications (si P1 = A) | |
| P31 | Passage de l'application à notre x2t et à nos polices (si P2 = oui) | |
| P32 | Idées et risques retenus de l'analyse cozy-desktop (§ 2.6) | |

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

| # | Question | Recommandation | Réponse |
|---|---|---|---|
| P33 | Lancer un chantier « drives partagés : risques H1-H5 et moyens », avec les scénarios EDGE-SD (il faut un second compte propriétaire dans l'instance de test `edge`) | oui, en priorité (H3 est une perte de données possible) | |
| P34 | Un drive injoignable : tout bloquer (leur choix) ou continuer les autres et **reporter seulement les suppressions**, en nommant le drive en cause dans l'état | continuer et reporter les suppressions | |
| P35 | Drive passé en lecture seule avec des modifications en attente : comme eux (pas de copie de conflit dans le drive, réessai toutes les 10 min, une alerte par drive « Envoyer maintenant / Annuler »), mais notre version locale va dans « Récupérés » (ADR 021) plutôt qu'à la corbeille | oui | |
| P36 | Partager plus tard nos constats avec l'équipe cozy-desktop (dans le cadre des contributions que tu veux préparer) | oui, plus tard, avec toi | |

### 2.7 Pistes d'UX (venues de l'autre discussion ; détail : `ux/accueil-et-assistant-ia.md`, maquette pages 8 et 9)

| # | Question | Proposition | Réponse |
|---|---|---|---|
| P37 | Écran d'accueil (six pistes, ex-K.1 UX) | A « Bureau Twake » (reprend la home web) au quotidien, B « Deux portes » au premier lancement, E « Palette éclair » (Ctrl Espace) en raccourci ; C et D plus tard, F en option | |
| P38 | Assistant IA, périmètre v1 (douze pistes, ex-K.2 UX) | 1 (panneau ancré), 3 (cartes d'action, modèle des « chat actions » de cozy-stack), 4 (brouillon dans l'application), 12 (autonomie, planchers, journal) ; conséquence : donner aux fenêtres d'applications un pont de type WebMCP (`navigator.modelContext`) | |
| P39 | Applications hors stack Cozy (Mail, Chat, Agenda), ex-K.3 UX | demander à leurs équipes de déclarer des outils (WebMCP) ; sinon, cartes d'action et pilotage de la page seulement | |
| P40 | Accueil orienté agents (page 8b, six pistes, ex-K.4 UX) | K « Dossiers qui travaillent » comme colonne vertébrale, avec J « Parapheur » et G « Missions » comme vues de l'accueil, I « La Une » en option ; remplace A à terme ? | |
