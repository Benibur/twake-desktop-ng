# Questions et points à valider (liste tenue à jour)

> **Mode d'emploi (2026-12-18).** Les questions H, I.1, J.1, K.1-K.4 « Drive hors ligne » et L sont **reprises dans
> `point-d-etape.md`** (P1 à P36) : réponds-y **là-bas seulement**. Ici, il reste à répondre aux pistes d'UX de
> l'autre discussion : **K.1-K.5 « UX »** (accueil, assistant IA, applications hors stack, accueil orienté agents,
> lanceur) et **M.1-M.7** (Drive web). Écris ta réponse directement sous chaque point (« Réponse : … »).


_Mise à jour : 2026-12-15, après les retours de Ben. Pour chaque point : ma recommandation entre
parenthèses ; répondre « ok » la valide. Les développements reprennent quand tout est répondu._

## Tranché par Ben le 2026-12-15 (second passage)

- **PWA** : 1.1 cookie de session web gardé dans la session partagée des fenêtres d'applications (ok) ;
  1.2 fenêtre Drive **en lecture seule hors ligne** dans un premier temps (ok) ; 1.3 ADR 018 acceptée.
- **Synchro** : 2.1 gzip, 2.2 heure locale, 2.3 et 2.4 masquer, 2.5 réseau interne Docker, 2.7 cache noyau 5 s :
  ok. 2.6 et 2.8 : sous réserve des explications ci-dessous.
- **Compte** : 3.1 à 3.4 ok (ADR 023 acceptée).
- **Paquets, Windows** : 5.1 à 5.8 ok (ADR 024 acceptée).
- **6.1 API des sessions OnlyOffice** : ne pas l'adresser à l'équipe cozy-stack ; on la développera ensemble et
  on proposera une contribution.
- **6.2 Déplacement vers le drive partagé d'une autre instance** : pas de signalement, mais une **contribution** :
  lors du déplacement dans Drive web, une fenêtre de dialogue prévient que les membres du partage auront accès au
  document et propose de transmettre ou non l'historique du document.

## Tranché par Ben le 2026-12-15 (troisième passage)

A.1, A.2, B.1 à B.5, C.1 à C.3, D.1 (page publique sans mots de passe) et E : **oui**. ADR 002, 004, 007 à 010,
012, 014, 018 à 024 passées en « accepté », 011 en « reporté » ; décisions A1 à A8 acceptées.

## Tranché par Ben le 2026-12-15 (quatrième passage)

F.1 (éditeur qui envoie lui-même : seulement après une bascule, document sans fichier dans le dossier Twake Drive
du poste), F.2 (retour avec vrai conflit : la fenêtre reste sur notre version, la copie de conflit rouverte en
collaboratif, bandeau « ouvrir sa version ») et F.3 (préférence « Édition collaborative » désactivable gardée) :
**oui**.

**Plus aucun point en suspens au 2026-12-15.** Les développements reprennent.

## Nouvelles questions (chantiers du 2026-12-15 au soir) — **toutes acceptées par Ben le 2026-12-15**

- **G.1 Documents édités récemment gardés à jour** dans le cache pendant **7 jours** (et non évincés pendant ce
  temps). (oui)
- **G.2 Bandeau en mode « toujours en local »** : « Modifié par … pendant que vous l'éditiez : ouvrir sa
  version » (« pendant votre absence » reste réservé au retour d'une coupure). (oui)
- **G.3 « Partages reçus » masqué** : les partages reçus apparaissent **à la racine** du dossier Twake Drive (un
  nom déjà pris à la racine laisse l'élément dans le dossier, qui réapparaît alors). (oui)
- **G.4 Pour information (Windows)** : l'installateur fait de Twake Desktop NG l'application par défaut pour
  docx, xlsx et pptx **si l'utilisateur n'en a jamais choisi une** ; un choix explicite dans Windows reste
  prioritaire. (ok)
- **G.5 Bannière « Installez Twake Drive pour ordinateur »** affichée par Drive web dans notre fenêtre Drive : la
  masquer (petite règle de style injectée). (masquer)
- **G.6 Boutons « Créer » / « Importer » de Drive hors ligne** : les laisser (l'action est refusée et notre bandeau
  explique « disponible au retour du réseau ») jusqu'aux écritures hors ligne, plutôt que les masquer par une
  règle de style. (les laisser)
- **G.7 Statistiques Matomo** (chargées par Drive seulement si l'espace les active) : les laisser passer, c'est le
  réglage de l'espace (contrairement aux rapports d'erreur, bloqués à ta demande). (laisser passer)

## Nouvelles questions (écritures hors ligne dans la fenêtre Drive, nuit du 2026-12-16)

- **H.1 Renommage hors ligne refusé par prudence** si Drive envoie, avec le nouveau nom, un attribut qu'on ne
  peut pas comparer (jamais observé ; Drive envoie le document entier à chaque renommage). Mieux vaut refuser
  (« disponible au retour du réseau ») que perdre silencieusement un changement. (oui)
- **H.2 Taille des imports hors ligne** : aujourd'hui le fichier importé est gardé entier en mémoire avant d'être
  écrit dans le dossier Twake Drive. Proposition : l'écrire au fil de l'eau (pas de limite de taille) ; en
  attendant, refuser au-delà de 200 Mo avec « disponible au retour du réseau ». (oui)
- **H.3 Retour du réseau** : la fenêtre Drive attend jusqu'à 60 s que le service ait tout envoyé avant de se
  recharger (en pratique 1,7 s dans les tests). (oui)

## Nouvelle question (x2t compilé par nous, nuit du 2026-12-16)

- **I.1 Publier notre x2t.** x2t 10.0.0.169 est compilé depuis les sources officielles d'ONLYOFFICE (`bin/build x2t`,
  23 min, versions épinglées, `infra/x2t-wasm/`) et passe tous les tests Office (55/55, 125 conversions). Pour que la
  CI et les paquets l'utilisent, le fichier `x2t.zip` (20 Mo) doit être téléchargeable : proposition, une **« release »
  GitHub** du dépôt public `Benibur/twake-desktop-ng` (binaire AGPL, sources = `infra/x2t-wasm` + étiquettes ONLYOFFICE
  citées), adresse et empreinte sha512 inscrites dans `app/scripts/fetch-x2t.mjs`. Tant que ce n'est pas fait,
  l'application garde le x2t de CryptPad. (oui, release GitHub)
  **Même question pour le paquet de polices libres** (`twake-fonts.zip`, 16 Mo, `bin/build fonts`, 2026-12-16) : tant
  qu'il n'est pas publié, l'installateur Windows de la CI n'a pas les polices libres et l'éditeur hors ligne reprend
  celles du serveur OnlyOffice (les paquets Linux construits sur le serveur les ont). (oui, même release GitHub)

## Nouvelle question (connexion automatique des applications, 2026-12-16)

- **J.1 Ouvrir les applications Twake sans se reconnecter, dans nos fenêtres et dans le navigateur.** Sans rien
  changer au serveur, cozy-stack sait fabriquer un « code de session » à usage unique (`POST /auth/session_code`)
  qu'on ajoute à l'adresse d'une application (`?session_code=…`) : la fenêtre **ou le navigateur** s'ouvre déjà
  connecté. C'est ce que fait l'application mobile Twake. Condition côté serveur (existante) : le jeton de
  l'appareil doit avoir **tous les droits** (portée `*`), ce que cozy-stack n'accorde à une application non
  certifiée qu'après une **confirmation par un code à 6 chiffres envoyé par e-mail**, une seule fois, à la
  connexion dans l'assistant.
  - Option A (proposée) : l'assistant demande la portée `*` (code e-mail une fois), puis Twake Desktop NG ouvre
    chaque application, dans ses fenêtres comme dans le navigateur, avec un code de session neuf. Conséquence :
    le jeton gardé dans le trousseau du système donne accès à tout l'espace (comme l'application mobile), au lieu
    des seuls fichiers.
  - Option B : rester comme aujourd'hui : fenêtres d'applications connectées par la session de l'assistant
    (installations neuves ; une connexion à faire une fois sur les installations antérieures au lot 8) ; dans le
    navigateur, la session propre du navigateur.
  (A, avec le code e-mail une seule fois — à confirmer par toi car c'est un choix de sécurité)

## Nouvelles questions (pistes d'UX : accueil et assistant IA, 2026-12-16)

Détail : `docs/ux/accueil-et-assistant-ia.md`, maquette pages 8 et 9.
- **K.1 Écran d'accueil.** Six pistes. Proposé : A « Bureau Twake » (reprend la home web) au quotidien, B « Deux
  portes » au premier lancement, E « Palette éclair » (Ctrl Espace) en raccourci ; C et D plus tard, F en option.
- **K.2 Assistant IA, périmètre v1.** Douze pistes. Proposé pour la v1 : 1 (panneau ancré), 3 (cartes d'action,
  modèle des chat actions de cozy-stack), 4 (brouillon dans l'application), 12 (autonomie, planchers, journal).
  Conséquence à accepter : donner aux fenêtres d'applications un pont de type WebMCP (`navigator.modelContext`),
  alors qu'elles n'en ont aucun aujourd'hui (ADR 018).
- **K.3 Applications hors stack Cozy (Mail, Chat, Agenda).** Demander à leurs équipes de déclarer des outils
  (WebMCP) ? Sinon, chez elles : cartes d'action et pilotage de la page seulement.

## Nouvelles questions (Drive hors ligne plus complet, 2026-12-16)

- **K.1 Vue « Partages » hors ligne** : garder la dernière liste vue en ligne (le service ne connaît pas les membres
  ni les droits des partages), plutôt qu'une liste fabriquée et incomplète. (garder la copie)
- **K.2 Préchargement de Drive pour le premier démarrage hors ligne** : téléchargement du paquet de Drive
  (`apps-registry.cozycloud.cc`, environ 28 Mo) puis visite cachée de Drive (environ 15 s), seulement quand la version
  de Drive change. (oui)
- **K.3 Vignettes des PDF et vidéos jamais vus en ligne** : icône du type de fichier (les images PNG/JPEG ont une
  vignette faite sur le poste). (oui)
- **K.4 Mise à jour de la base locale (v4)** : les flux sont relus une fois depuis le début à la migration (quelques
  minutes pour 100 000 éléments), pour connaître favoris et références. (oui)

## Nouvelles questions (corrections des bugs de synchro, 2026-12-16)

- **L.1 Erreur serveur qui ne cesse pas** (5xx, 429) : la modification reste en attente et est réessayée indéfiniment
  (au plus toutes les 10 min), état « Serveur Twake indisponible ». Proposition : au bout de **24 h**, la classer
  « refusée par le serveur » (visible, avec « Réessayer »). (oui, 24 h)
- **L.2 Écran des modifications refusées** : l'application affiche leur nombre ; ajouter la liste avec un bouton
  « Réessayer » (le service sait déjà le faire). (oui)
- **L.3 Échange de deux noms** (a↔b) : le service passe par un nom temporaire `nom.twake-swap-<n>.ext`, visible une
  fraction de seconde par les autres appareils. (oui)
- **K.4 Accueil orienté agents** (page 8b). Six pistes où l'on collabore avec des agents. Proposé : K « Dossiers qui
  travaillent » (un dossier du Drive reçoit un agent, nourri même depuis l'explorateur) comme colonne vertébrale,
  avec J « Parapheur » et G « Missions » comme vues de l'accueil ; I « La Une » en option. Remplace A à terme ?

## Nouvelles questions (Twake Drive web : explorateur simple et pro, 2026-12-17)

Voir `docs/ux/drive-web.md` § 10 et la maquette interactive (page 10, `maquette/drive-web.html`).

- **M.1 Modèle focus / sélection** : un clic simple sélectionne et la sélection suit les flèches ; dès qu'on
  sélectionne explicitement (Ctrl+Espace, Ctrl+clic, cases), les flèches ne déplacent plus que le focus. Entrée
  ouvre l'élément qui a le focus. Ce modèle mixte convient-il ?
- **M.2 Panneaux en mode Simple** : Détails, Aperçu et Assistant sont des onglets déplaçables comme les dossiers.
  Les laisser libres en mode Simple, ou les verrouiller à droite ?
- **M.3 Raccourcis par défaut selon la plateforme** : Ctrl+Espace est pris sous macOS (source de saisie), Ctrl+Maj+P
  et Ctrl+Maj+N sous Firefox (fenêtre privée). Défauts différents par plateforme, ou un seul jeu qui évite ces touches ?
- **M.4 Versions nommées protégées de la purge** : la stack sait nommer (attribut `tags`), consulter, restaurer et
  supprimer une version, mais purge les anciennes selon sa politique de rétention. À ajouter côté cozy-stack ?
- **M.5 Corbeille par drive** (maquette) ou corbeille unifiée de tous les drives avec une colonne « drive » ?
- **K.5 Lanceur** (page 10). Raccourci global qui ouvre un champ unique : dossiers, fichiers, tags, personnes,
  applications, commandes, assistant ; préfixes / # @ > ? combinables. À trancher : raccourci par défaut sous Windows
  (Alt Espace, déjà pris par le menu de fenêtre et PowerToys Run, ou Ctrl Alt Espace) ; recherche dans le contenu
  des fichiers en v1 ou plus tard.
- **M.6 Glisser sans touche entre deux drives** (ou vers un dossier partagé) : déplacer avec confirmation de l'effet
  sur les accès (maquette), ou copier par défaut comme le Finder entre deux volumes ?
- **M.7 Ouverture automatique des dossiers survolés** pendant un glisser : délai de 0,9 s, réglage pour la
  désactiver ?
