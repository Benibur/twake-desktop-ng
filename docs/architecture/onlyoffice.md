# Twake Desktop NG — édition Office avec OnlyOffice

_Version 0.1, 2026-12-13. Statut : **proposé**. Complète le dossier d'architecture
(`architecture.md`) pour le § 4 du cahier des charges._

**Exigence** : les fichiers docx, xlsx et pptx s'ouvrent dans un éditeur OnlyOffice intégré, en
**édition locale** hors ligne (fichier en cache) et en **édition collaborative** en ligne. La bascule
entre les deux doit être fluide, **sans perte de modifications**, y compris si le réseau change pendant
l'édition.

Légende : **[vérifié]** = constaté dans le code ou la documentation cités ; **[à vérifier]** =
hypothèse que le prototype doit confirmer.

---

## 1. En bref

| Sujet | Proposition |
|---|---|
| Édition en ligne | L'éditeur du serveur OnlyOffice de la plateforme, ouvert dans une fenêtre Twake Desktop NG avec la configuration fournie par `GET /office/:id/open` (comme l'application web Drive). |
| Édition hors ligne | **Les éditeurs web d'OnlyOffice (sdkjs + web-apps) embarqués dans Electron**, avec un **petit serveur local imité** (ouverture, verrous, sauvegarde) et le **convertisseur x2t** (docx ↔ format interne), comme le font CryptPad (dans le navigateur) et OnlyOffice Desktop Editors (en natif). |
| Bascule en ligne → local | Déclenchée quand l'éditeur en ligne perd sa connexion plus de quelques secondes. Le document est récupéré **depuis la mémoire de l'éditeur** (modifications non envoyées comprises) et rouvert dans l'éditeur local. Filet de sécurité : la dernière version enregistrée, tenue à jour par des sauvegardes forcées périodiques. |
| Retour en ligne | Si personne n'a modifié le document entre-temps : envoi comme nouvelle version (`If-Match`), puis réouverture en collaboratif. Sinon : **copie de conflit**, comme pour tout le Drive (`architecture.md` § 4.5). |
| Version des éditeurs | Alignée sur celle du serveur OnlyOffice de la plateforme (9.2.1 validée par cozy-stack aujourd'hui), pour une interface identique en ligne et hors ligne. |
| Licence | AGPLv3 avec conditions supplémentaires : mentions visibles identifiant ONLYOFFICE comme développeur d'origine, aucun droit sur la marque. |

**Constat important pour l'ergonomie** [vérifié dans sdkjs et web-apps, octobre 2026] : dès que
l'éditeur en ligne perd sa connexion, **l'édition est bloquée** pendant les tentatives de
reconnexion. Par défaut, il fait 50 tentatives espacées de 2 s, soit environ 100 s, puis passe en
**lecture seule**. La maquette (état « ② Coupure brève : continuez à écrire ») est donc à corriger :
pendant une coupure brève, on ne peut pas écrire.

---

## 2. Comment fonctionne l'édition en ligne aujourd'hui sur la plateforme

D'après `cozy-stack/docs/office.md` et `model/office/` [vérifié] :

1. **Ouverture** : l'application appelle `GET /office/:id/open`. La plateforme renvoie l'adresse du
   serveur OnlyOffice (Document Server) et une configuration **signée** (jeton JWT, secret « inbox »).
   Cette configuration contient la clé de session (`document.key`), l'adresse de téléchargement du
   fichier, l'adresse de rappel (`/office/callback`) et les droits. Pour un fichier partagé venu d'une
   autre instance, la réponse désigne l'instance propriétaire et un code de partage : l'édition
   collaborative a lieu chez elle.
2. **Édition** : le navigateur charge `api.js` depuis le Document Server, ouvre une WebSocket et édite.
   Les modifications de chaque participant passent par le Document Server.
3. **Sauvegarde** : le Document Server attend un peu après le départ du dernier participant, puis
   appelle `/office/callback` (statut 2). La plateforme télécharge le résultat et l'écrit comme
   **nouvelle version** du fichier (`uploadedBy: onlyoffice-server`). Les sauvegardes forcées (statut 6)
   suivent le même chemin.
4. **Conflits côté plateforme** : si le fichier a changé pendant la session (révision différente **et**
   contenu différent, par exemple après un envoi du client de bureau), la sauvegarde va dans une
   **copie** (« Nom (2).docx »), et les sauvegardes suivantes de la session aussi. La route
   `POST /office/keys/:key` crée une copie de conflit quand l'utilisateur choisit de continuer sur sa
   version.
5. **Sauvegarde forcée à la lecture** : quand un client télécharge un fichier qui a une session
   ouverte (`GET /files/download/:id`, sauf `HEAD`, lectures par plages au-delà de la première, et
   téléchargement par le Document Server lui-même), la plateforme **demande d'abord à OnlyOffice de
   sauvegarder**. Elle attend au plus 10 s, sans redemander pendant 3 s (`model/office/force_save.go`,
   `web/files/files.go`). Le client de bureau reçoit donc un contenu à jour.

---

## 3. Comportement d'OnlyOffice quand la connexion se perd en collaboratif

Constaté dans le code (sdkjs `common/docscoapi.js` et `common/apiBase.js`, web-apps
`apps/documenteditor/main/app/controller/Main.js`, server `Common/config/default.json`, dépôts
d'octobre 2026) [vérifié] :

| Moment | Ce que fait l'éditeur | Ce que reçoit la page hôte |
|---|---|---|
| Coupure de la WebSocket (non volontaire) | Passe en état « déconnecté » : **édition désactivée** (`disableEditing(true, 'reconnect')`), message « Connexion perdue, tentative de reconnexion ». | `onInfo` avec `connection: 'disconnected'`, puis `'reconnecting'` |
| Tentatives de reconnexion | socket.io réessaie selon les réglages envoyés par le serveur : **50 tentatives, 2 s** par défaut (`editor.reconnection`). | — |
| Reconnexion réussie | La session reprend, les modifications pas encore envoyées partent, l'édition se rouvre. | `onInfo` avec `connection: 'connected'` |
| Échec (`reconnect_failed`) ou session impossible à reprendre (document sauvegardé ou fermé entre-temps) | **Lecture seule définitive** (`setViewModeDisconnect`), événement `asc_onCoAuthoringDisconnect`. Si le document n'avait pas de modifications, il peut être rechargé ; sinon, erreur. | Erreur affichée par l'éditeur |

Conséquences :
- Le mécanisme natif ne suffit pas : hors ligne, on ne peut **pas continuer à écrire** dans l'éditeur en ligne.
- Les modifications tapées juste avant la coupure, pas encore envoyées, n'existent **que dans la
  mémoire de la page**. Des utilisateurs signalent leur perte quand la page est rechargée (forums
  OnlyOffice et Nextcloud). Il faut donc les récupérer avant toute chose.
- La page hôte est **prévenue** (`onInfo`) : Twake Desktop NG sait quand déclencher la bascule.

---

## 4. Moteur d'édition local : options

### A. OnlyOffice Desktop Editors (application séparée)
Application libre (AGPLv3) qui édite des fichiers locaux, avec x2t en natif et la récupération après
plantage. Elle sait aussi se connecter à des « clouds » : Nextcloud, ownCloud, Seafile, kDrive,
etc., via des fichiers de configuration de fournisseurs [vérifié, dépôt `desktop-apps`].
- **Pour** : mature, déjà multiplateforme, rien à développer pour l'édition locale simple (« ouvrir
  avec » sur le fichier du VFS).
- **Contre** : **installation séparée** de 266 à 406 Mo selon l'OS (version 10.0.0, novembre 2026)
  [vérifié]. Fenêtre et marque ONLYOFFICE, hors de notre application. Aucun contrôle : ni indicateur
  de mode, ni bascule, ni accès à la mémoire de l'éditeur en ligne. Un fournisseur « Twake » demanderait
  l'accord d'OnlyOffice ou une version modifiée.
- **Verdict** : **écartée comme solution principale**. Elle reste utile comme référence technique (son
  mode local repose sur sdkjs avec un hôte natif `AscDesktopEditor`) et comme « ouvrir avec » si
  l'utilisateur l'a installée.

### B. Un Document Server minimal sur le poste
Faire tourner les composants du serveur (DocService en Node.js, FileConverter avec x2t, ainsi que la
base de données, Redis et RabbitMQ dont il dépend) dans l'application.
- **Pour** : même protocole en local et en ligne, et collaboration possible.
- **Contre** : très lourd (plusieurs services, plusieurs centaines de Mo au moins) [à mesurer]. Prévu
  pour un serveur, pas pour un poste. **Pas de version macOS** du Document Server [à vérifier]. Démarrage
  lent, et des dépendances (base de données, file de messages) à faire tourner en local.
- **Verdict** : **écartée**.

### C. Les éditeurs web embarqués, avec un serveur local imité (proposée)
Embarquer dans Electron les éditeurs web d'OnlyOffice (**web-apps** pour l'interface, **sdkjs** pour le
moteur de documents) et remplacer le Document Server par un **petit serveur imité**, dans la page
ou dans le processus principal. Il ne fait que : ouvrir (conversion du docx en format interne par
x2t), donner les verrous à l'unique utilisateur, accumuler les modifications, et sauvegarder
(reconversion en docx par x2t).
- **Preuve d'existence** : **CryptPad** fait exactement cela dans le navigateur. Il réutilise les
  éditeurs web d'OnlyOffice, a « entièrement remplacé les composants serveur » et gère lui-même les
  messages du protocole (`auth`, `getLock`, `saveChanges`… dans `www/common/onlyoffice/inner.js`)
  [vérifié]. **Desktop Editors** fait de même avec un hôte natif.
- **x2t, deux variantes** :
  - **WebAssembly** : CryptPad maintient une compilation de x2t en WebAssembly
    (`cryptpad/onlyoffice-x2t-wasm`, version 9.3.2, novembre 2026, archive de 15 Mo) [vérifié]. Un seul
    binaire pour les trois OS, exécuté dans un worker. Plus lent que le natif [à mesurer].
  - **Natif** : compilé depuis le dépôt `core` d'OnlyOffice pour chaque OS. Plus rapide, mais une
    compilation C++ lourde par OS dans la CI.
  Proposition : commencer par la version WebAssembly, et passer au natif si les performances l'exigent.
- **Pour** : **une seule fenêtre**, intégrée à Twake Desktop NG (indicateur de mode, bandeaux,
  bascule). Même famille d'interface en ligne et hors ligne. Contrôle complet de la sauvegarde, de la
  récupération après plantage et du passage d'un mode à l'autre.
- **Contre** : il faut écrire et **maintenir** l'imitation d'un protocole non documenté (mais lisible
  dans le code du serveur et de CryptPad), qui peut changer d'une version d'OnlyOffice à l'autre. Taille
  embarquée : éditeurs construits, x2t et polices [à mesurer, estimation 100 à 200 Mo]. Obligations de
  la licence AGPL.
- **Verdict** : **proposée**.

### D. Autres pistes écartées
- **Euro-Office** (fork d'OnlyOffice mené par Nextcloud et IONOS, première version en 2026) : même
  code de départ, mais un **litige de licence** public avec OnlyOffice est en cours. La plateforme
  Twake utilise OnlyOffice. À suivre, pas à adopter maintenant.
- **LibreOffice / Collabora en local** : autre moteur que celui de la plateforme. Le rendu et la
  fidélité aux formats différeraient entre hors ligne et en ligne, et l'aller-retour risquerait de
  dégrader les documents.
- **Laisser faire les applications installées** (Word, LibreOffice) : le VFS le permet de toute façon,
  et rien ne l'empêche. Mais ce n'est pas « un éditeur OnlyOffice intégré » avec bascule, comme le demande
  le cahier des charges.

---

## 5. La bascule proposée

### 5.1 États

```mermaid
stateDiagram-v2
  [*] --> Collaboratif: ouverture en ligne
  [*] --> Local: ouverture hors ligne (copie en cache)
  Collaboratif --> Reconnexion: perte de la WebSocket
  Reconnexion --> Collaboratif: retour en moins de ~10 s
  Reconnexion --> Local: toujours coupé après ~10 s (bascule)
  Local --> Envoi: retour du réseau
  Envoi --> Collaboratif: personne n'a modifié entre-temps
  Envoi --> Divergence: modifié par d'autres pendant l'absence
  Divergence --> Collaboratif: l'utilisateur ouvre la version collaborative
  Divergence --> Local: l'utilisateur reste sur sa copie
```

### 5.2 En ligne → local

1. **Détection** : `onInfo` signale `disconnected` ; le service de synchronisation confirme la perte du
   réseau (sonde vers l'instance).
2. **Délai de grâce** (environ 10 s, réglable) : si la reconnexion d'OnlyOffice réussit, rien ne change.
3. **Récupération du document depuis la mémoire de l'éditeur en ligne** : Electron peut exécuter du
   code dans le cadre de l'éditeur, même s'il vient d'une autre origine (processus principal,
   `webFrameMain.executeJavaScript`). On y appelle la fonction de sdkjs qui sérialise le document
   courant, modifications non envoyées comprises (format interne), puis x2t local le convertit en docx.
   **[à vérifier]** : la fonction exacte de sérialisation pour les trois types de documents
   (`asc_nativeGetFile` existe pour le tableur), et la capacité du x2t embarqué à lire le format
   interne produit par la version du serveur.
4. **Filet de sécurité** si l'étape 3 échoue : on rouvre la **dernière version enregistrée**, présente
   dans le cache. Pour qu'elle soit récente, le service télécharge le fichier toutes les N minutes
   pendant l'édition en ligne : la plateforme force alors OnlyOffice à sauvegarder (§ 2, point 5). La
   perte possible est bornée à N minutes, et l'utilisateur est **prévenu clairement**. Inconvénient : chaque
   sauvegarde forcée crée une version dans l'historique. N est à régler (5 min proposées).
5. **Réouverture dans l'éditeur local**, dans la même fenêtre, à la même position si possible
   [à vérifier : restauration du curseur]. Bandeau « Vous êtes passé en mode local » (maquette, état ③).
   Le fichier est marqué « en édition locale » dans la base du service.

### 5.3 Local → en ligne

```mermaid
sequenceDiagram
  participant U as Utilisateur
  participant E as Fenêtre éditeur (Electron)
  participant S as Service de synchro (Rust)
  participant P as Plateforme Twake
  participant D as Serveur OnlyOffice
  S->>S: retour du réseau détecté
  S->>E: proposer le retour en collaboratif
  E->>E: sauvegarde locale (x2t vers docx)
  E->>S: version locale prête (révision de départ R0)
  S->>P: GET /files/:id (révision et md5 actuels)
  alt révision = R0 (personne n'a modifié)
    S->>P: PUT /files/:id avec If-Match R0
    P-->>S: 200, nouvelle révision R1
    S->>E: rouvrir en ligne
    E->>P: GET /office/:id/open
    E->>D: nouvelle session collaborative
  else modifié par d'autres
    S->>P: POST copie de conflit "Nom (conflit Ben date).docx"
    S->>E: bandeau « divergence » (maquette ④bis)
    U->>E: comparer, rester sur sa copie ou ouvrir la version collaborative
  end
```

- **Pas de perte, par construction** : la version locale est toujours envoyée, soit comme nouvelle
  version, soit comme copie de conflit. Même règle que le reste du Drive (`architecture.md` § 4.5).
- **Session encore ouverte chez d'autres** : si des collègues éditent toujours le document en ligne,
  envoyer notre version comme nouvelle version ferait partir leur prochaine sauvegarde dans une copie
  « (2) » côté plateforme (§ 2, point 4). Pour l'éviter, le service télécharge d'abord le fichier, ce
  qui force leur sauvegarde ; si la révision a changé, on passe par la copie de conflit. Il reste une
  course entre ces deux étapes, mais sans perte possible : au pire, deux copies.
- **Retour automatique ou sur confirmation** : la maquette le montre automatique quand il n'y a pas de
  divergence. À confirmer (question 3).

### 5.4 Ouverture directement hors ligne
Le fichier en cache s'ouvre dans l'éditeur local (maquette, « Ouvert hors ligne »). Au retour du
réseau, on suit la même procédure qu'au § 5.3. Un fichier jamais téléchargé ne peut pas s'ouvrir hors
ligne (VFS, `architecture.md` § 5.4).

---

## 6. Intégration avec le service de synchronisation

_Mis à jour le 2026-12-15 (décisions B.3, B.4, F.1 à F.3 de Ben ; réalisé dans `twake-sync` et `app/src/office`)._

- **Identifier un fichier** : l'éditeur demande au service `item.info {local_path}` → `{id, rev, state, …}` (Linux
  et Windows) ; les attributs étendus `user.twake.*` ne servent plus que de repli (service ancien ou injoignable).
- **Verrou d'édition** (`edit.begin` / `edit.end`) : pris par l'éditeur **avant de lire** un fichier du dossier
  Twake Drive qu'il va éditer en local (ouverture hors ligne, préférence « toujours en local », récupération après
  plantage). Tant qu'il tient, le service **ne remplace pas le contenu local** par une version du serveur : la
  révision distante est notée (`held_rev`) et appliquée à la fin du verrou. Le verrou ne survit pas à l'éditeur :
  c'est un bail de 60 s renouvelé toutes les 20 s, lié en plus à la connexion JSON-RPC de l'application (application
  fermée ou plantée → verrou levé aussitôt). Pas de verrou après une bascule en ligne → local : le document vit
  alors dans le journal de l'éditeur, et le service doit pouvoir rapatrier la sauvegarde finale de notre session.
- **Changement du serveur pendant l'édition locale** : à l'enregistrement suivant (écrit dans le dossier Twake
  Drive), le service applique la version retenue et son planificateur fait la **copie de conflit de notre
  version** ; l'original garde la version du serveur, rien n'est écrasé. L'éditeur continue alors sur notre version
  (la copie), avec le bandeau « Modifié par … pendant que vous l'éditiez : ouvrir sa version ».
- **Sauvegardes locales** : l'éditeur écrit le fichier dans le dossier Twake Drive (chaque Ctrl+S, à la fermeture),
  le **service** l'envoie avec `If-Match` sur la révision de départ (un seul envoyeur, ADR 016). L'éditeur n'envoie
  lui-même (`PUT If-Match`) que dans un cas : **après une bascule** en ligne → local d'un document qui n'a pas de
  fichier synchronisé sur ce poste (F.1) ; un tel document ne s'ouvre jamais hors ligne.
- **Retour du réseau avec un vrai conflit** (F.2) : notre version devient la copie de conflit « Nom (conflit
  <Nom> AAAA-MM-JJ).docx » (date locale), l'original garde la version du serveur ; la fenêtre **reste sur notre
  version** : la copie, rouverte en collaboratif, avec le bandeau « Modifié par <nom> pendant votre absence :
  ouvrir sa version » (ouvre l'original dans sa propre fenêtre).
- **Édition en ligne** : les sauvegardes faites par la plateforme (`uploadedBy: onlyoffice-server`)
  arrivent par le flux de changements. Un document modifié récemment dans l'éditeur et dont le contenu est dans le
  cache est marqué **« garder à jour »** (`cache.keep_fresh`, 7 jours) : le service télécharge aussitôt chaque
  nouvelle version dans le cache (au lieu de garder une copie périmée qui serait évincée) et ne l'évince pas
  pendant ce temps ; les autres fichiers suivent les règles normales du cache. Le md5 évite toute boucle : on ne
  renvoie pas ce qu'on vient de recevoir.
- **Même fichier ouvert ailleurs sur le poste** (par exemple dans Word via le VFS) : le service le
  détecte (descripteurs ouverts sous Linux, verrous Windows) et prévient l'utilisateur. On ne bloque
  rien.
- **Récupération après plantage** : l'éditeur local journalise ses modifications (comme Desktop Editors,
  `LocalFileGetOpenChangesCount`). Au redémarrage, Twake Desktop NG propose de récupérer le document.
- **Fichiers partagés** : pour un fichier venu d'une autre instance ou d'un drive partagé, l'ouverture en
  ligne passe par l'instance propriétaire (§ 2, point 1). La bascule et le retour suivent les mêmes règles.

---

## 7. Licence, marque et taille

- **Licence** [vérifié, `sdkjs/LICENSE`, octobre 2026] : AGPLv3 avec des **conditions supplémentaires**
  (section 7) :
  - conserver les mentions de droit d'auteur et d'origine ;
  - signaler les modifications, avec leurs dates, en indiquant que la version est fondée sur ONLYOFFICE ;
  - **afficher dans l'interface** des mentions bien visibles, qui identifient ONLYOFFICE comme
    développeur d'origine et donnent accès à la licence ;
  - **aucun droit sur la marque** ni sur les logos ONLYOFFICE (politique de marque d'OnlyOffice) ;
  - contenus non logiciels (icônes, illustrations) sous CC BY-SA 4.0.

  OnlyOffice fait respecter ces conditions : il conteste publiquement le fork Euro-Office (mars 2026).
- **Conséquences pour Twake Desktop NG** :
  - publier les sources des éditeurs embarqués et de nos modifications ;
  - prévoir un écran « À propos de l'éditeur » avec les mentions ;
  - ne pas utiliser le nom ONLYOFFICE comme marque de notre produit ;
  - vérifier que la licence de Twake Desktop NG est compatible avec l'AGPL (question 1).
- **Taille** : Desktop Editors pèse de 266 à 406 Mo selon l'OS (Chromium compris). L'option C ajoute à
  Electron les éditeurs construits, x2t (15 Mo compressés en WebAssembly) et des polices
  [à mesurer, estimation 100 à 200 Mo].

---

## 8. Risques

| Risque | Impact | Comment le lever |
|---|---|---|
| Récupérer le document depuis la mémoire de l'éditeur en ligne ne marche pas, ou pas pour les trois types | Perte des dernières minutes en cas de coupure (bornée par les sauvegardes forcées) | Prototype dédié (§ 9) ; filet de sécurité du § 5.2 |
| Écart de versions entre l'éditeur du serveur et l'éditeur embarqué | Format interne illisible par le x2t local ; interfaces différentes | Aligner les versions ; passer par le docx quand c'est possible ; tester chaque montée de version du serveur |
| Imitation du protocole cassée par une nouvelle version d'OnlyOffice | Éditeur local inutilisable | Suivre le code de CryptPad ; tests automatiques d'ouverture et de sauvegarde à chaque montée de version |
| Fidélité et performances de x2t en WebAssembly (gros classeurs, présentations lourdes) | Lenteur, défauts de conversion | Jeu de documents de test, mesures ; passage au natif si besoin |
| Sauvegardes forcées périodiques | Historique des versions encombré | Régler N ; regrouper les versions côté plateforme (à discuter avec l'équipe) |
| Licence (mentions, compatibilité AGPL) | Blocage juridique de la distribution | Validation juridique Linagora avant la première diffusion |
| Réglages de reconnexion du serveur de production différents des valeurs par défaut | Délais de bascule différents | Lire les réglages reçus à la connexion (`settings.reconnection`) et s'y adapter |

## 9. Ce que le premier prototype doit prouver

Sur Linux, avec la stack de test du serveur (Document Server compris), testé seul par Claude Code :

1. **Éditeur local** : web-apps et sdkjs embarqués dans Electron, avec un serveur imité minimal.
   Ouvrir un docx, un xlsx et un pptx, les modifier, les sauvegarder ; vérifier que le résultat se rouvre
   à l'identique.
2. **x2t en WebAssembly** : fidélité sur un jeu de documents de test, temps de conversion, mémoire.
3. **Éditeur en ligne** dans une fenêtre Electron via `GET /office/:id/open` avec le jeton OAuth du
   client de bureau [à vérifier : permissions nécessaires], et réception des événements `onInfo`
   pendant une coupure réseau simulée.
4. **Récupération depuis la mémoire** de l'éditeur en ligne, puis conversion par le x2t local et
   réouverture locale, sans perte des modifications non envoyées.
5. **Retour en ligne** : envoi avec `If-Match`, copie de conflit quand un autre compte a modifié le
   document, et comportement quand sa session est encore ouverte.

## 9 bis. Résultats des prototypes (2026-12-14)

- Hors ligne sans Document Server : docx, xlsx, pptx ouverts, édités, enregistrés (37/37,
  `prototypes/onlyoffice-local/`).
- Bascule réelle contre le Document Server 10.0.0 : **vérifiée** (83/83). La récupération du document
  dans la mémoire de l'éditeur en ligne fonctionne pour les trois types, y compris le texte non acquitté.
- Comportement réel de l'éditeur en ligne : coupure détectée en environ 15 ms, édition bloquée aussitôt ;
  pas de lecture seule pendant 130 s de coupure, mais erreur -102 et lecture seule au retour sans bascule.
- Nouveau point ouvert : la sauvegarde finale de la session par le Document Server arrive 20 à 45 s après
  la coupure ; voir `docs/arbitrages.md` § D2 bis.

## 9 ter. Piste : prendre l'éditeur chez la plateforme connectée (idée de Ben, 2026-12-14)

Le serveur OnlyOffice de l'instance sert déjà les éditeurs web au navigateur : `api.js`, `web-apps`,
`sdkjs`, et les polices (`/fonts`), sous l'adresse donnée par `GET /office/:id/open`. Twake Desktop NG
peut donc les **télécharger depuis la plateforme à laquelle il est connecté**, une fois en ligne, et
les mettre en cache pour le mode local.

- **Bonne version, automatiquement** : celle du serveur de l'instance (le prototype a montré que les
  fichiers sont identiques octet pour octet entre le serveur et la copie locale de même version).
- **Bon moteur** : si l'instance utilise Euro-Office ou ElixirOffice (forks qui gardent la même
  organisation `web-apps` / `sdkjs`), c'est leur éditeur qui est récupéré. C'est la base naturelle du
  « moteur au choix » prévu plus tard.
- **Polices** : ~~téléchargées depuis le serveur de l'utilisateur au lieu d'être livrées avec
  l'application~~. **Révisé le 2026-12-16** : copier sur le poste les polices Microsoft du Document Server reste une
  redistribution ; l'application livre son propre **jeu de polices libres** (équivalents métriques Liberation,
  Carlito, Caladea, plus DejaVu, Noto, etc.) avec son index régénéré par `allfontsgen`, et ne prend plus aucune
  police sur le serveur (`app/README-office.md` § 3 bis).
- **Limites** : le convertisseur x2t du serveur est un binaire natif, non téléchargeable ; il faut une
  version WebAssembly **assortie** à chaque version d'éditeur (à livrer ou à télécharger depuis nos
  propres versions) ; le premier passage en mode local suppose un premier téléchargement en ligne
  (environ 190 Mo compressés) ; à vérifier pour Euro-Office et ElixirOffice.

## 9 quater. Réalisation dans l'application (lot 7, 2026-12-15)

L'éditeur est passé du prototype à l'application (`app/src/office/`, détail dans `app/README-office.md`) :
interface « moteur Office » (OnlyOffice n'est qu'un adaptateur), éditeurs et polices **téléchargés depuis le
serveur OnlyOffice de la plateforme** et mis en cache par version (§ 9 ter vérifié : build 10.0.0-169 de la stack,
2 123 fichiers, 307 Mo dont 243 polices ; aucune police livrée par l'application — depuis le 2026-12-16, polices
libres livrées et plus aucune prise sur le serveur, voir § 9 ter), x2t-wasm seule ressource livrée
(règle d'assortiment : mêmes versions de format interne, vérifiées à chaque extraction), x2t dans un
`utilityProcess`, bascule avec délai de grâce de 3 s, retour automatique, journal anti-plantage. Les fichiers
s'ouvrent depuis le dossier Twake Drive (FUSE) ; **un seul envoyeur par document** (ADR 016) : le Document Server
en ligne, le service de synchronisation pour les modifications locales (écrites dans le dossier Twake Drive),
l'éditeur seulement après une bascule, pour un document sans fichier synchronisé sur le poste. Avec le service :
`item.info`, verrou d'édition et « garder à jour » (§ 6). Vérifié de bout en bout avec le vrai `twake-sync` et une
vraie coupure réseau (`bin/e2e office`).

## 10. Décisions de Ben et questions restantes (2026-12-13)

1. **Licence** : Twake Desktop NG est publié sous **AGPLv3** (ADR 013).
2. **Choix du moteur Office, plus tard** : l'utilisateur ou l'administrateur pourra choisir entre
   **OnlyOffice**, **Euro-Office** (fork européen, IONOS et Nextcloud) et **ElixirOffice** (suite
   récente bâtie sur des composants d'Euro-Office, AGPLv3). Conséquence dès maintenant : le serveur
   local imité, le convertisseur et l'intégration à la fenêtre d'édition sont écrits derrière une
   **interface « moteur Office »**, sans dépendance à OnlyOffice en dehors de l'adaptateur. Inscrit dans
   `docs/todo.md`. **Fait le 2026-12-22** (P29, ADR 026 proposé) : interface en cinq parties (éditeurs de la
   plateforme, serveur local imité, éditeur en ligne et bascule, convertisseur, page hôte), adaptateur OnlyOffice
   rangé dans `app/src/office/engines/onlyoffice/`, registre des moteurs ; moteur choisi d'après ce que sert la
   plateforme, avec un réglage qui le force ; comportement inchangé (`app/README-office.md` § 2 bis). Pour
   Euro-Office (fork d'ONLYOFFICE Docs, mêmes composants) et ElixirOffice (forks des composants d'Euro-Office,
   application de bureau et serveur Docker, bêta), la liste de ce qu'un adaptateur doit fournir et ce qui reste à
   vérifier sont dans l'ADR 026 ; point clé : cozy-stack ne connaît que la clé `onlyoffice`, un Document Server
   d'un autre moteur y arriverait sous ce nom (reconnaissance par `api.js`).
3. **Retour en collaboratif** : **automatique** quand il n'y a pas de divergence (comme la maquette).
4. **Perte en cas d'échec de la récupération** : Ben pense que la récupération du document dans le
   client (mémoire de l'éditeur en ligne) est faisable. Le point est noté, **sans contournement pour
   l'instant** : pas d'enregistrement forcé périodique. Le prototype devra le démontrer pour les trois
   types de documents.
5. **Réglages de reconnexion** du serveur OnlyOffice de production : **rien à faire pour l'instant**
   (sur la stack de test, on les règle librement).
6. (2026-12-14) **API des sessions OnlyOffice** côté plateforme : vrai besoin, **projet indépendant**
   (`docs/specs/api-sessions-onlyoffice.md`). **Délai de grâce** de la bascule : 3 s. **Logo
   ONLYOFFICE** affiché dans l'éditeur local, sans avis juridique nécessaire. **Version des éditeurs**
   alignée sur la production, idéalement récupérée depuis la plateforme connectée (§ 9 ter).

## Sources

- cozy-stack : `docs/office.md`, `docs/config.md` (OnlyOffice Docs 9.2.1 validé), `model/office/callback.go`,
  `model/office/force_save.go`, `web/files/files.go` — <https://github.com/linagora/cozy-stack>
- sdkjs (`common/docscoapi.js`, `common/apiBase.js`, `word/Local/api.js`, `LICENSE`) — <https://github.com/ONLYOFFICE/sdkjs>
- web-apps (`apps/documenteditor/main/app/controller/Main.js`) — <https://github.com/ONLYOFFICE/web-apps>
- server (`Common/config/default.json`, `DocService/sources/DocsCoServer.js`) — <https://github.com/ONLYOFFICE/server>
- Desktop Editors (fournisseurs de cloud, versions) — <https://github.com/ONLYOFFICE/desktop-apps>, <https://github.com/ONLYOFFICE/DesktopEditors/releases>
- Dépannage de l'API OnlyOffice (« Connection is lost ») — <https://api.onlyoffice.com/editors/troubleshooting>
- Retours d'utilisateurs sur les pertes après coupure — <https://community.onlyoffice.com/t/loosing-data-while-saving-a-cloud-based-document-when-internet-connection-is-lost/17110>, <https://help.nextcloud.com/t/onlyoffice-document-editor-web-doesnt-resume-auto-save-after-being-offline/187039>
- CryptPad : x2t en WebAssembly <https://github.com/cryptpad/onlyoffice-x2t-wasm>, intégration <https://github.com/cryptpad/cryptpad/tree/main/www/common/onlyoffice>, annonce <https://blog.cryptpad.org/2021/10/21/Announcing-new-apps/>
- Euro-Office et litige de licence — <https://onlyoffice.com/blog/2026/03/onlyoffice-flags-license-violations-in-euro-office-project-by-nextcloud-and-ionos>, <https://heise.de/-11322160>
