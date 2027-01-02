# Twake Desktop NG — applications Twake en mode PWA, dont Drive hors ligne

_Version 0.4, 2026-12-22 (Windows vérifié le 2026-12-16, § 9 ter ; troisième étape, § 9 quinquies ; Accueil hors ligne et déconnexion, § 9 sexies). Statut : **accepté** (ADR 018) ; étapes 1 à 3 du lot 8 réalisées (§ 9 ter, § 9 quater, § 9 quinquies). Complète le dossier
d'architecture (`architecture.md` § 8 et § 9.1) pour le § 5 du cahier des charges. ADR associé : 018._

**Exigence** : toutes les applications Twake s'ouvrent dans des fenêtres de type « PWA » (une fenêtre par
application, comme une application installée) ; **Twake Drive fonctionne hors ligne** à partir de
l'arborescence et du cache locaux du service de synchronisation. Maquette : `maquette/applications.html`
(lanceur, Drive en ligne et hors ligne, application qui a besoin du réseau).

Légende : **[vérifié]** = constaté dans le code cité ou par une expérience décrite au § 7 ; **[à vérifier]** =
hypothèse que le prototype doit confirmer.

---

## 1. En bref

| Sujet | Proposition |
|---|---|
| Fenêtres | Une `BrowserWindow` par application, sur l'adresse web de l'application (`https://ben-drive.twake.app/`), sans barre d'adresse, avec Précédent, Recharger, un menu et le domaine dans le titre. Rien de Twake Desktop NG n'est exposé au contenu web (pas d'IPC). |
| Session | **Une partition persistante unique** (`persist:twake-apps`) pour toutes les applications Twake, distincte des fenêtres de Twake Desktop NG, de l'éditeur Office et de l'assistant. |
| Connexion | (2026-12-22, ADR 025 : **codes de session** fabriqués avec le jeton de l'appareil de portée `*`, voir § 3.3 ; ce qui suit reste le repli) **Garder la session web ouverte pendant l'assistant** : la page de connexion de l'étape OAuth est chargée dans la partition des applications (aujourd'hui en mémoire) ; le cookie de session, valable tant qu'il sert au moins une fois tous les 30 jours, ouvre ensuite toutes les applications sans second login. Les applications gardent leur **propre jeton** (injecté par la plateforme dans leur page) ; le jeton OAuth de l'appareil ne leur est jamais donné. |
| Liens | Lien vers une autre application Twake de l'espace → sa fenêtre ; pages de connexion de l'espace → même fenêtre ; tout le reste → navigateur par défaut. Les *intents* (iframes d'autres applications) fonctionnent tels quels. |
| Lanceur | Liste des applications installées (`GET /apps/`, déjà autorisé au jeton de l'appareil), icônes mises en cache ; épinglage dans l'OS (raccourci Windows, `.desktop` Linux, Dock macOS à vérifier). |
| Drive hors ligne | **Option C : la fenêtre Drive charge l'application web Twake Drive inchangée, et Twake Desktop NG intercepte ses requêtes (`protocol.handle('https')` sur sa partition)** : en ligne, tout passe au serveur ; hors ligne, les réponses viennent du service de synchronisation (SQLite, cache de contenu) et d'un cache des dernières réponses. **Vérifié en Electron 45, sans aucun réseau : Drive inchangé affiche son arborescence à partir de réponses locales.** |
| Écritures hors ligne dans Drive | Traduites en opérations sur le **montage** (créer, renommer, déplacer, mettre à la corbeille, envoyer) : elles entrent dans la même file d'attente que l'Explorateur, et c'est le service qui les envoie (même principe que l'ADR 016 : un seul envoyeur). Deuxième étape du lot 8, après la lecture seule. |
| Accueil (2026-12-22, P37) | L'application **home** de l'espace est l'**Accueil** de Twake Desktop NG (« Ouvrir Twake », activation de l'application) ; **hors ligne en lecture seule** : dernières réponses vues en ligne resservies, écritures refusées « disponible au retour du réseau » (§ 9 sexies). |
| Autres applications | En ligne seulement en v1 ; hors ligne, page « Cette application a besoin du réseau » et rechargement automatique au retour du réseau. |
| Sécurité | Aucun port TCP : l'interception se fait dans le processus principal, qui parle au service par le socket local existant (mode 600). Réponses locales servies seulement aux origines des applications de l'espace, et seulement pour les doctypes que leur manifeste autorise. |

**Constats qui orientent le choix** :
- L'application web Drive **n'a aucun mode hors ligne** : pas de PouchDB, pas de *service worker* ; son
  client cozy-client n'a qu'un `StackLink` qui refuse toute requête quand `navigator.onLine` est faux
  [vérifié, § 2.4]. L'option A (PouchLink) suppose donc de modifier Twake Drive.
- L'option B (point de réplication CouchDB local, piste du § 9.1) n'a **pas de client** dans Drive : elle
  ne sert que si PouchLink y est ajouté, et reste une piste pour plus tard (autres applications).
- Drive fonctionne entièrement sur des requêtes HTTP qu'on peut **intercepter et servir localement**,
  sans le modifier [vérifié, § 7].

---

## 2. Ce que fait la plateforme aujourd'hui (constaté)

Sources : cozy-stack `7812b1a` (13 décembre 2026), Twake Drive `e9a9f834e` (version 1.110.0 du dépôt ;
**1.113.0 installée sur la stack de test**, utilisée pour les expériences), cozy-client `a65df48`.

### 2.1 Sous-domaines et session

- Chaque application a son sous-domaine. Sur les espaces Twake (et sur la stack de test), les sous-domaines
  sont **« plats »** : `ben-drive.twake.app`, `ben-photos.twake.app` [vérifié : `infra/stack/cozy.yml`,
  `subdomains: flat` ; `capabilities.flat_subdomains: true` dans la page de Drive].
- Le cookie de session (`sess-<identifiant de l'instance>`) est posé sur le **domaine parent** en mode plat
  (`.twake.app`), `HttpOnly`, `Secure`, `SameSite=Lax` [vérifié : `model/session/session.go`, `CookieDomain` ;
  observé sur la stack de test : domaine `.cozy.tdesk.dev.sonadresse.com`].
- Une session « longue » (case « Se souvenir de moi », **cochée par défaut** sur la page de connexion) a un
  cookie de 10 ans, mais la plateforme **supprime la session après 30 jours sans utilisation**
  (`SessionMaxAge`, comparé à `LastSeen`) [vérifié : `model/session/session.go`].
- Sans session, ouvrir une application redirige vers `https://<espace>/auth/login?redirect=…` [vérifié].
- **Code de session** (`POST /auth/session_code`) : l'application mobile Twake (« flagship ») échange son jeton
  contre un code à usage unique, valable une minute, à mettre dans l'adresse d'une application
  (`?session_code=…`) pour ouvrir une session sans redemander le mot de passe. **Réservé aux jetons de
  permission maximale (portée `*`) d'un client certifié « flagship »** (ou aux échanges OIDC configurés)
  [vérifié : `web/auth/flagship.go`, `AuthorizeSessionCodeToken` ; `web/middlewares/permissions.go`,
  `GetForOauth`]. Expérience : le jeton de l'appareil (portée `io.cozy.files`) reçoit **401** ; un jeton de
  portée `*` d'un client non certifié aussi (refusé comme jeton invalide). Certifier un client se fait par
  attestation de l'application mobile, ou par un **code envoyé par e-mail** que l'utilisateur recopie
  (`renderConfirmFlagship`).

### 2.2 Jeton des applications

- La plateforme sert la page de l'application et y **injecte un jeton propre à l'application** (permissions
  du manifeste) dans `data-cozy` (avec `domain`, `locale`, `flags`, `capabilities`…) [vérifié :
  `src/targets/browser/index.ejs:35` de Drive ; clés observées : `app, capabilities, domain, flags, isLoggedIn,
  locale, subdomain, token, tracking`]. Ce jeton vaut 24 h ; l'application le relit en rechargeant sa page.
- Ce n'est pas de l'OAuth : le jeton de l'appareil (client OAuth « desktop », portée
  `io.cozy.files io.cozy.settings:GET io.cozy.apps:GET`) ne peut pas le remplacer (portée différente, pas de
  `/apps/:slug/open`, réservé lui aussi à la permission maximale [vérifié : 403]).
- Un jeton d'application obtenu par la CLI fonctionne **sans cookie** pour `GET /files/…` et
  `/data/io.cozy.files/_changes` [vérifié], malgré ce que dit `docs/auth.md` (« The cookies are needed for a
  token to be valid ») ; sans importance pour la suite.

### 2.3 Ce que l'application web Drive appelle

Mesuré dans Chromium (Playwright) sur l'instance `ui` : démarrage sur « Mon Drive », ouverture du dossier
« Documents », aperçu d'un PDF [vérifié, § 7].

| Moment | Requêtes (hors scripts, styles, polices) |
|---|---|
| Démarrage | `GET /` (page de l'application, sur `ui-drive.…`) ; `GET /settings/instance`, `/settings/context`, `/settings/disk-usage`, `/settings/clients` ; `GET /apps/` ; `GET /sharings/doctype/io.cozy.files?shared_docs`, `/sharings/drives`, `/permissions/doctype/io.cozy.files/shared-by-link` ; `GET /files/io.cozy.files.root-dir`, `/files/metadata?Path=` ; `GET /data/io.cozy.files/_all_docs?include_docs&keys`, `/data/io.cozy.files/_design_docs`, `POST /data/io.cozy.files/_index` ; `GET /data/io.cozy.files.settings/_normal_docs`, `/data/io.cozy.banners/_all_docs` ; **WebSocket `wss://…/realtime/`** ; environ 15 `POST /files/_find` |
| Ouvrir un dossier | 2 `POST /files/_find` (dossiers puis fichiers du dossier), `GET /files/:id`, `GET /data/io.cozy.files/_all_docs?keys` |
| Aperçu d'un PDF | `GET /files/:id`, `GET /files/:id/thumbnails/…/tiny`, `POST /files/downloads?Id=&Filename=`, puis `GET /files/downloads/<secret>/<nom>` ; `GET /public/avatar` |
| En continu | `POST https://errors.cozycloud.cc/api/…/envelope/` (rapports d'erreurs Sentry, **hors de la plateforme de l'utilisateur**) |

Requêtes `_find` observées (sélecteurs Mango) : égalité sur `dir_id` et `type`, `name: {$gt: null}`,
`_id: {$nin: [corbeille]}`, tri `dir_id, type, name`, `limit: 100` ; `referenced_by: {$elemMatch: …}` ;
favoris (`cozyMetadata.favorite`, `path` avec `$regex`, `trashed` avec `$or`/`$exists`, `driveId: {$exists:
false}`) ; `cozyMetadata.createdByApp`. La recherche lit `GET /data/io.cozy.files/_all_docs?include_docs`
d'un bloc puis filtre en mémoire (`src/modules/search/components/helpers.js:95-101`). Les écritures passent
par les routes `/files` : `POST /files/:dir-id?Name=&Type=file|directory`, `PATCH /files/:id`,
`DELETE /files/:id`, `POST /files/trash/:id` (`cozy-stack-client/src/FileCollection.js`). Les drives partagés
utilisent les mêmes routes sous `/sharings/drives/:id/`.

Documents tels que Drive les reçoit : attributs `cozyMetadata`, `referenced_by`, `path`, `created_at`, etc.,
environ 900 octets par document en JSON:API. **Le service n'en garde aujourd'hui qu'une partie** (`fields` du
flux : `_id,_rev,_deleted,type,name,dir_id,size,md5sum,mime,trashed,executable,updated_at,path`,
`core/crates/twake-core/src/api.rs`).

### 2.4 Hors ligne dans Drive aujourd'hui

- Client : `new StackLink({ platform: { isOnline: () => navigator.onLine } })`, plus un `DataProxyLink`
  seulement si le drapeau `dataproxy.queries.enabled` est actif (`src/targets/browser/setupAppContext.js:13-38`)
  [vérifié]. Quand `isOnline()` est faux, `StackLink` passe la requête au lien suivant ; sans lien suivant,
  cozy-client lève « No link could handle operation » (`links/StackLink.js:106-111`) [vérifié, et observé :
  § 7, essai 3].
- **Pas de PouchLink** : `cozy-pouch-link` figure dans `package.json` mais n'est importé nulle part dans
  `src/` ; pas de `WebFlagshipLink` ; pas de *service worker* ni de Workbox ; un `manifest.json` de PWA
  (`display: standalone`) existe [vérifié ; aucun *service worker* enregistré dans le navigateur].
- Seul comportement hors ligne : `useBrowserOffline()` (cozy-ui) désactive « Créer », le bouton flottant et la
  création de raccourcis, avec un message (`src/modules/drive/AddMenu/AddMenuProvider.jsx`) [vérifié ;
  observé : « Créer » grisé après coupure, liste déjà affichée conservée en mémoire, rechargement →
  page d'erreur de Chromium].
- L'application mobile Twake ne sert pas Drive autrement : elle charge le même `build/index.html` ; seule
  l'interface change selon `isFlagshipApp()` [vérifié].

### 2.5 Réplication et écriture par `/data`

- Les routes de réplication (`_changes`, `_bulk_get`, `_revs_diff`, `_local`, `_all_docs`) existent pour tous
  les doctypes, dont `io.cozy.files` en lecture [vérifié : `web/data/replication.go` ; `_changes` et
  `_all_docs` répondent 200 au jeton de l'appareil].
- **Écrire `io.cozy.files` par `/data` est interdit** : `POST /data/io.cozy.files/` et `_bulk_docs` →
  403 « reserved doctype io.cozy.files unwritable » [vérifié, `permission.CheckWritable`]. Toute écriture de
  fichier passe par `/files`.
- PouchLink (cozy-client) réplique depuis `https://<espace>/data/<doctype>` (première fois par
  `_all_docs`, ensuite `replicate.from` toutes les 30 s), **métadonnées seulement**. Il ne sait traiter
  localement que la création, la modification et la suppression de documents ; tout le reste (envoi de
  fichier, déplacement…) part au lien suivant, donc échoue hors ligne (`CozyPouchLink.js:505-512`,
  `740-760`) [vérifié dans le code].
- Télécharger le code d'une application (`GET /apps/:slug/download`) est autorisé au jeton de l'appareil
  (`io.cozy.apps:GET`) : redirection vers l'archive du registre [vérifié : 303].

---

## 3. Fenêtres d'applications

### 3.1 Une fenêtre par application

- `BrowserWindow` sur `https://<espace>-<slug>.<domaine>/`, une seule par application (la rouvrir la met au
  premier plan). Barre de titre de Twake Desktop NG : Précédent, Recharger, menu (« Ouvrir dans le
  navigateur », « Copier l'adresse »), **domaine affiché** (sécurité, maquette).
- Le bandeau « Hors ligne » de la maquette est une **vue séparée** (`WebContentsView` de Twake Desktop NG,
  au-dessus de la vue web), jamais une injection dans la page.
- Préférences web : `sandbox: true`, `contextIsolation: true`, pas de `nodeIntegration`, **aucun pont IPC**.
  Le seul script préchargé est celui de l'option C (§ 5.4), sans accès à Electron depuis la page.
- Identité dans l'OS (chantier « icones-fenetres-apps », 2026-12-30) : chaque fenêtre montre **l'icône de son
  application** (icône publiée par l'espace, dessinée en PNG et .ico par `app/src/main/app-icons.ts`, gardée pour le
  hors ligne). Windows : `AppUserModelID` distinct par application (`app.twake.desktop.ng[.<compte>].drive`), groupe
  et icône propres dans la barre des tâches, commande de relance `twake-desktop-ng --app=drive [--account=<id>]`
  (application épinglée). Linux (X11, donc aussi XWayland, ADR 023) : GNOME et KDE regroupent par classe X11 et
  prennent l'icône de l'entrée de bureau correspondante ; chaque fenêtre reçoit sa propre classe (même identifiant,
  posée par `window-class.py`, libX11 par ctypes, Electron n'ayant pas de classe par fenêtre) et une entrée cachée
  `~/.local/share/applications/<classe>.desktop` (nom, icône, commande `--app`), retirée avec le compte. Wayland natif :
  rien (identifiant d'application du processus). Fenêtres de l'éditeur Office : icône du type de document (icônes de
  fichiers de Twake Drive), groupées avec Twake Desktop NG. macOS : une seule icône dans le Dock (celle de l'application), les
  applications dans le menu « Fenêtre ».

### 3.2 Partition

| Partition | Contenu | Pourquoi séparée |
|---|---|---|
| `persist:twake-apps` (nouvelle) | toutes les applications Twake de l'espace | le cookie de session est commun à tous les sous-domaines ; les *intents* et liens entre applications doivent le voir |
| par défaut | fenêtres de Twake Desktop NG (assistant, panneau, préférences) | elles ont le pont `window.twake` ; aucun contenu web distant |
| `persist:twake-office` (existante) | éditeur Office local et en ligne | protocole propre, déjà en place (lot 7) |

L'interception de l'option C n'est installée **que sur `persist:twake-apps`**.

### 3.3 Connexion sans second login : options

| | Principe | Pour | Contre |
|---|---|---|---|
| **S1. Garder la session web de l'assistant** (proposé) | La vue intégrée de l'étape OAuth de l'assistant charge la page de connexion dans `persist:twake-apps` au lieu d'une session en mémoire. La connexion faite pour autoriser l'appareil laisse le cookie de session ; toutes les fenêtres d'applications s'ouvrent connectées. | Aucun changement côté plateforme ; marche avec mot de passe, 2FA et OIDC (la page de connexion est la vraie) ; c'est le fonctionnement normal d'un navigateur | Session supprimée après 30 jours sans ouvrir d'application : l'application affiche alors la page de connexion de l'espace (dans sa fenêtre) ; une session de plus dans la liste des connexions de l'utilisateur |
| S2. Code de session à partir du jeton de l'appareil | Comme l'application mobile : `POST /auth/session_code`, puis `?session_code=` dans l'adresse | Jamais de page de connexion | Exige un jeton de **portée maximale** d'un client **certifié** : certification par code e-mail, et un jeton qui peut tout faire stocké sur le poste. Refusé aujourd'hui [vérifié : 401] |
| S3. Connexion séparée dans la première fenêtre | Rien de spécial | Simple | Second login : contraire à la maquette |

**Mise à jour du 2026-12-22 : Ben a choisi la connexion automatique (point d'étape P1 = option A, ADR 025).** S2 est
réalisé sans changement côté serveur : l'assistant demande la portée `*`, confirmée une fois par le code à 6 chiffres
reçu par e-mail (le client devient « certifié ») ; un code de session est fabriqué avec le jeton de l'appareil avant
d'ouvrir une application sans session web dans la partition, ou dans le navigateur, et quand une fenêtre est renvoyée
vers la page de connexion (session perdue). S1 reste en place (la page de connexion de l'assistant est toujours dans la
partition) et sert de repli aux installations antérieures tant qu'elles n'ont pas été réautorisées (Préférences ›
Compte). Vérifié (`bin/e2e app`, `bin/e2e apps`, scénario `autologin`) : Drive s'ouvre sans page de connexion depuis une
partition vide, après un redémarrage, après une session terminée côté serveur ; le code donné au navigateur ouvre une
session une seule fois ; aucun code dans les journaux.

Texte d'origine — **Proposé : S1.** Conséquences : « Déconnecter cet appareil » supprime aussi la session web
(`DELETE /auth/login` avec le cookie) et vide la partition (`clearStorageData`) ; si la session a expiré, la
fenêtre montre la page de connexion de l'espace, et la connexion faite là profite à toutes les fenêtres.
**Évolution à proposer à la plateforme** (comme l'API des sessions OnlyOffice) : autoriser un client
`desktop` à obtenir un code de session sans portée maximale. Changement de comportement de l'assistant :
aujourd'hui, `app/README.md` dit explicitement que le cookie de connexion n'est **pas** gardé ; à valider par
Ben (question 1).

### 3.4 Liens, navigation, téléchargements, *intents*

Règles appliquées par `will-navigate` et `setWindowOpenHandler` de chaque fenêtre d'application :

| Cible | Comportement |
|---|---|
| `https://<espace>-<slug>.<domaine>/…` (une application de l'espace) | même application : navigation dans la fenêtre ; autre application : ouvre (ou met au premier plan) sa fenêtre à cette adresse |
| `https://<espace>/auth/…`, `/oidc/…` et le fournisseur d'identité vers lequel l'espace redirige | dans la même fenêtre (connexion, consentement), puis retour à l'application |
| liens publics de l'espace (`/public`, `?sharecode=`) | fenêtre de l'application concernée |
| tout le reste (`http`, `https`, `mailto:`…) | navigateur ou application par défaut (`shell.openExternal`) ; jamais de navigation de la fenêtre vers un domaine étranger |
| `window.open` vers l'espace | nouvelle fenêtre de l'application, sans `opener` |

- **Intents** : l'application qui lance un *intent* (`POST /intents`) ouvre l'application de service dans une
  **iframe** et lui parle par `postMessage` (`docs/intents.md`). Même partition, même site (`twake.app`) :
  le cookie `SameSite=Lax` part, rien à faire de spécial **[à vérifier]** (par exemple choisir un fichier du Drive depuis une autre application).
- **Téléchargements** (`will-download`) : boîte « Enregistrer sous » de l'OS. Pour un fichier du Drive, le menu
  peut proposer « Ouvrir depuis Twake Drive sur cet ordinateur » (chemin dans le montage, `shell.openPath`).
- **Ouvrir un document Office** depuis Drive (`#/onlyoffice/:id`) : la fenêtre ouvre l'éditeur Office de
  Twake Desktop NG (lot 7), qui sait basculer hors ligne, au lieu de la page OnlyOffice de Drive **[à
  vérifier]** : détection de la route dans `will-navigate` / changement d'adresse de la page.
- **Rapports d'erreurs** de Drive vers `errors.cozycloud.cc` : laissés passer en ligne (comportement du
  navigateur), abandonnés hors ligne.

### 3.5 Lanceur

- Données : `GET /apps/` (nom, slug, `links.related` = adresse, état) et `GET /apps/:slug/icon`, avec le jeton
  de l'appareil (portée `io.cozy.apps:GET` déjà demandée) [vérifié : 200]. Icônes et liste gardées en cache
  pour l'afficher hors ligne ; applications sans prise en charge hors ligne marquées « Nécessite le réseau ».
- Clic : fenêtre de l'application ; clic droit (maquette) : « Ouvrir dans une fenêtre », « Ouvrir dans le
  navigateur », épingler, « Ouvrir au démarrage ».
- Épingler : Windows, raccourci du menu Démarrer vers `twake-desktop-ng --app=drive` avec l'`AppUserModelID`
  de l'application ; Linux, fichier `.desktop` dans `~/.local/share/applications/` (`Exec=twake-desktop-ng
  --app=drive`) ; macOS, à étudier avec la stratégie macOS (ADR 011 : petit bundle `.app` par application ou
  rien en v1).
- Applications Twake **hors de la plateforme** (Mail, Chat, Visio) : question ouverte de la maquette, reprise
  au § 10.

### 3.6 Applications sans mode hors ligne

Quand le chargement principal échoue faute de réseau (`did-fail-load`, ou service signalant `offline`), la
fenêtre affiche une page locale de Twake Desktop NG : « <Application> a besoin du réseau », Réessayer, « Ouvrir
Drive (disponible hors ligne) », et se **recharge seule** au retour du réseau (événement `status` du service).
Si l'espace répond, mais pas cette application (son adresse, son certificat…), la page dit « <Application> ne répond
pas » : les autres fenêtres restent en ligne, et celle-ci se recharge seule quand l'application répond.
Une application déjà chargée qui perd le réseau garde sa page ; ses requêtes échouent comme dans un navigateur.

---

## 4. Drive hors ligne : options comparées

### A. PouchLink de cozy-client, répliqué depuis le serveur

Ajouter à Drive un `CozyPouchLink` (doctype `io.cozy.files`, stratégie `fromRemote`) devant le `StackLink`,
comme le font les applications mobiles pour d'autres doctypes.

- **Suppose de modifier Twake Drive** (création du client dans `setupAppContext.js`) et d'y embarquer
  PouchDB : aujourd'hui rien de cela n'est dans la version web [vérifié]. Une version « desktop » de Drive à
  maintenir, ou une contribution en amont.
- Une **seconde copie** des métadonnées du Drive (IndexedDB de la fenêtre) à côté de SQLite, répliquée
  séparément depuis le serveur (premier passage par `_all_docs` : 100 000 documents) ; deux vues du Drive
  qui peuvent diverger (la fenêtre ne voit pas les modifications faites dans l'Explorateur hors ligne).
- Contenus non couverts ; **écritures de fichiers non couvertes** (PouchLink les passe au `StackLink`) ;
  `/files/_find` reste à traduire par pouchdb-find (index partiels).
- **Écartée** pour Drive.

### B. Point de réplication CouchDB local servi par le service (piste du § 9.1)

Le service expose en lecture `_changes`, `_all_docs`, `_bulk_get`, `_revs_diff`, `_local` à partir de SQLite
(`local_seq` comme séquence), et PouchLink réplique depuis le poste.

- **Pas de client** : Drive n'a pas PouchLink. B n'a de sens qu'avec A (Drive modifié), et garde ses
  défauts (deux copies, écritures et contenus non couverts).
- Exige de servir des **documents complets** avec un historique de révisions plausible (`_revs_diff`,
  `_bulk_get` avec `revs`) alors que SQLite ne garde que la dernière révision.
- Garde son intérêt pour plus tard : pour une application qui réplique déjà des doctypes avec PouchLink, ou
  pour « tous les doctypes en local » (§ 9.1). **Reportée.**

### C. Intercepter les requêtes de la fenêtre et y répondre localement (proposée)

La partition `persist:twake-apps` intercepte `https://` (`session.protocol.handle('https', …)`, Electron 25+).
Pour chaque requête : en ligne, elle part au serveur telle quelle (`session.fetch(req,
{bypassCustomProtocolHandlers: true})`) ; hors ligne, la réponse est construite à partir du service.

- **Drive inchangé** : il continue de parler « à la plateforme ». Vérifié en Electron 45 dans un conteneur
  **sans aucun réseau** : la page de Drive, ses scripts, et ses requêtes à l'API servis par le gestionnaire ;
  Drive affiche « Mon Drive » ; aucune erreur à part des réglages manquants dans la table d'essai (§ 7).
- **Une seule vérité** : la fenêtre voit exactement l'état du poste (SQLite), modifications de l'Explorateur
  et opérations en attente comprises ; les écritures entrent dans la même file.
- Prix : imiter le **sous-ensemble de l'API que Drive utilise** (tableau du § 2.3), dont un évaluateur Mango
  pour les sélecteurs observés ; garder les documents complets ; forcer `navigator.onLine` à vrai dans la
  page (sans quoi cozy-client refuse tout avant même d'envoyer une requête, § 7, essai 3) ; suivre les
  nouvelles versions de Drive (tests de contrat).
- Les WebSocket (`wss://…/realtime/`) ne passent **pas** par `protocol.handle('https')` (vues seulement par
  `webRequest`) [vérifié] : en ligne elles vont au serveur, hors ligne elles échouent, et Drive le supporte.

### D. Autres pistes

| Piste | Verdict |
|---|---|
| **D1. Rejouer les dernières réponses** (cache HTTP de la fenêtre, à la manière d'un *service worker*) | Utile comme **première étape de C** (coquille de l'application, réglages, partages) ; seul, il affiche un état périmé et ne connaît que les dossiers déjà ouverts. |
| **D2. Une fenêtre Drive à nous** (React, sur `tree.list` du service) pour le hors ligne | Robuste et simple, mais ce n'est pas l'application Drive (ce que demandent le cahier des charges et la maquette). Plan de repli si C échoue. |
| **D3. *Service worker* injecté dans l'origine de Drive** | Il ne peut pas lire SQLite ni le cache du service ; il faudrait de toute façon un canal vers le service. Plus complexe que C, aucun gain. |
| **D4. `WebFlagshipLink` / pont de l'application mobile** | Drive ne l'utilise pas en version web [vérifié] ; il faudrait le modifier, comme A. |
| **D5. Mode hors ligne dans Twake Drive en amont** | À proposer à l'équipe Twake Drive à long terme (par exemple un lien « desktop » qui parle à Twake Desktop NG) ; C n'en dépend pas. |

### Synthèse

| Critère | A. PouchLink | B. Réplication locale | **C. Interception** | D2. Fenêtre à nous |
|---|---|---|---|---|
| Modifier Twake Drive | oui | oui (A requis) | **non** | non (pas Drive) |
| Même état que l'Explorateur | non (2ᵉ copie) | oui (lecture) | **oui** | oui |
| Écritures hors ligne | métadonnées seulement, pas les fichiers | non | **oui, par la file du service** | oui |
| Contenus et aperçus | non | non | **oui (cache du service)** | oui |
| Coût principal | version de Drive à maintenir | serveur CouchDB partiel en Rust + A | imiter ~25 routes et un sous-ensemble de Mango | refaire l'interface de Drive |
| Risque principal | divergence des deux copies | complexité du protocole | évolutions de Drive | écart avec l'application web |

---

## 5. Proposition : option C en détail

### 5.1 Schéma

```mermaid
flowchart LR
  subgraph Win["Fenêtre Drive (partition persist:twake-apps)"]
    Drive["Application web Twake Drive<br/>(inchangée, navigator.onLine forcé)"]
  end
  subgraph Main["Processus principal Electron"]
    H["Gestionnaire https<br/>(protocol.handle)"]
    R["Routes imitées<br/>/files, /data/io.cozy.files, /settings…"]
    C[("Cache des dernières réponses<br/>coquille + réglages")]
  end
  subgraph Svc["Service twake-sync"]
    DB[("SQLite<br/>documents complets")]
    Cache[("Cache de contenu")]
    Q["File d'opérations"]
    M["Montage<br/>(FUSE / Cloud Files / File Provider)"]
  end
  Twake["Plateforme Twake"]
  Drive -->|"fetch / XHR"| H
  H -->|"en ligne : tel quel"| Twake
  H -->|"hors ligne"| R
  R --> C
  R -->|"JSON-RPC (socket 600)"| DB
  R -->|"lecture du contenu"| Cache
  R -->|"écritures : opérations sur le montage"| M
  M --> Q
  Q -->|"au retour du réseau"| Twake
  Drive -.->|"wss /realtime (non intercepté)"| Twake
```

### 5.2 Données : des documents complets dans SQLite

- Le flux `_changes` du service demande aujourd'hui une liste de champs réduite (§ 2.3). Pour répondre comme
  la plateforme, le service garde **le document complet** de chaque élément (colonne JSON, mise à jour à
  l'ingestion), et l'expose tel quel. Coût estimé : environ 900 octets par élément, soit 90 Mo pour 100 000
  éléments, et des pages de flux plus lourdes (le passage à `fields` les avait rendues environ 40 % plus
  petites ; synchro initiale du jeu `large` mesurée à 9,8 s avec 50 ms de latence) **[à mesurer]**. Option :
  ne garder le document complet que lorsque la fenêtre Drive a été ouverte au moins une fois.
- Les modifications locales (colonnes `l_*`) sont **appliquées** au document servi (nom, parent, taille,
  md5, corbeille) : la fenêtre voit l'état visible du poste ; les éléments créés hors ligne ont leur
  identifiant temporaire `tmp-…`.
- Drives partagés : documents du flux de chaque drive, servis sous `/sharings/drives/:id/…`.

### 5.3 Routes servies hors ligne

| Route | Réponse locale |
|---|---|
| `GET /` de `<espace>-drive` et ressources statiques | dernière version reçue en ligne (cache de la coquille, gardé par version de Drive) ; le jeton de la page est **remplacé** par une valeur factice avant d'écrire la page sur le disque |
| `POST /files/_find` (et `/sharings/drives/:id/_find`) | service : `files.find {selector, sort, limit, skip}` ; sous-ensemble de Mango (égalité, `$gt`, `$nin`, `$in`, `$exists`, `$or`, `$elemMatch`, `$regex` limité au motif de la corbeille), traduit en SQL pour les formes fréquentes (`dir_id` + `type`), filtré en mémoire sinon ; opérateur inconnu → réponse d'erreur « hors ligne » |
| `GET /files/:id`, `GET /files/metadata?Path=`, `POST /files/_all_docs`, `GET /data/io.cozy.files/_all_docs` | service : `files.get` par identifiant(s) ou chemin, `files.all` (recherche) |
| `GET /data/io.cozy.files/_design_docs`, `POST /data/io.cozy.files/_index` | réponses fixes (index « existants ») |
| `POST /files/search` (2026-12-23, ADR 028, étape 2 de l'index plein texte) | service : `search.query` (noms de toute l'arborescence et texte des fichiers présents sur l'appareil) au format de la plateforme (JSON:API, `meta.highlights` d'un résultat trouvé par son texte, plages en unités UTF-16, `links.next` avec un curseur opaque) ; sans index (service Windows pour l'instant) → 503, Drive cherche alors à sa façon. Pour que Drive 1.114 l'appelle, la page servie hors ligne active le drapeau `cozy.search.stack.enabled` dans son attribut `data-cozy` (en ligne : rien de changé) |
| `POST /files/downloads?Id=`, `GET /files/downloads/<secret>/<nom>`, `GET /files/download/:id` | contenu du cache ou du dossier « en attente d'envoi » (`item.content_path` du service), avec `Content-Type` et plages ; contenu absent → 503 et notification « Ce fichier n'est pas disponible hors ligne » (même événement `offline_read` que l'Explorateur) |
| `GET /files/:id/thumbnails/…` | vignettes déjà vues (cache des réponses) ; sinon 404 (Drive affiche l'icône du type) |
| `/settings/*`, `/apps/`, `/sharings/…`, `/permissions/…`, `io.cozy.files.settings`, `io.cozy.banners` | dernière réponse reçue en ligne (cache des réponses) |
| écritures `/files` | § 5.5 |
| tout le reste | 503 « hors ligne » (Drive affiche son message d'erreur habituel) |

Les réponses suivent le format de la plateforme (JSON:API pour `/files`, CouchDB pour `/data`), vérifié par
des **tests de contrat** : un enregistrement du trafic réel de la version de Drive déployée, rejoué contre
les réponses locales (mêmes clés, mêmes types).

### 5.4 Passage en ligne / hors ligne

- Un script préchargé force `navigator.onLine` à vrai dans le monde de la page
  (`contextBridge.executeInMainWorld`, Electron 45) [vérifié : nécessaire et suffisant pour que cozy-client
  envoie ses requêtes]. Conséquence : Drive ne grise plus « Créer » hors ligne ; c'est voulu quand les
  écritures hors ligne sont en place (§ 5.5) ; avant, les écritures répondent 503 et le bandeau explique.
- L'état « hors ligne » vient du **service** (`status.offline`, détection rapide du lot 5), pas de Chromium. En
  ligne, le gestionnaire laisse tout passer et **alimente le cache des réponses** (coquille, réglages,
  vignettes). Hors ligne, il répond localement ; une requête partie au serveur qui échoue pour cause de
  réseau est rejouée localement.
- **Retour du réseau** : bandeau « Connexion rétablie », puis **rechargement de la page Drive** dès qu'aucune
  action n'est en cours (nouveau jeton d'application, temps réel, identifiants définitifs des éléments créés
  hors ligne). Proposé : rechargement automatique après l'envoi de la file (question 4).

### 5.5 Écritures hors ligne : par la file du service

Chaque écriture de la fenêtre Drive devient **une opération sur le montage**, comme si l'utilisateur l'avait
faite dans l'Explorateur. Le service la range dans sa file (`ops`), avec fusion, dépendances, identifiants
temporaires et règles de conflit (`architecture.md` § 4.6, `core/README.md`) ; c'est lui qui l'envoie (même
principe que l'ADR 016 : un seul envoyeur).

| Requête de Drive | Opération |
|---|---|
| `POST /files/:dir-id?Type=directory&Name=` | `mkdir` dans le dossier |
| `POST /files/:dir-id?Type=file&Name=` (corps = contenu) | écriture du fichier dans le montage (dossier « en attente d'envoi ») |
| `PUT /files/:id` (nouvelle version) | réécriture du fichier |
| `PATCH /files/:id` (`name`, `dir_id`) | renommage / déplacement |
| `DELETE /files/:id` | mise à la corbeille Twake (comme `rm`) |
| `POST /files/trash/:id`, suppression définitive, partages, liens publics | refusés hors ligne (503) |

La réponse est le document de l'élément tel que le service le voit après l'opération (méthode `item.info` par
chemin, proposée par l'ADR 016), avec son identifiant `tmp-…` s'il est nouveau. Passer par le montage plutôt
que par de nouvelles méthodes d'écriture garde **un seul chemin d'écriture** sur les trois OS ; sur macOS,
le montage File Provider l'accepte aussi **[à vérifier]**. Les droits suivent ceux du montage (dossier partagé
en lecture seule → `EACCES` → 403).

### 5.6 Écarts avec la maquette

- La colonne « Disponibilité » et l'entrée « Disponibles hors ligne » de la maquette **n'existent pas dans
  Drive** : sans modifier Drive, on ne peut pas les ajouter proprement (une injection dans la page serait
  fragile). Les états restent visibles dans l'Explorateur et le panneau. Options : contribution à Twake Drive
  (afficher un attribut fourni par Twake Desktop NG), ou retirer ces éléments de la maquette (question 3).
- « Partages (en ligne) » grisé : Drive ne grise rien de lui-même ; hors ligne, il affiche la dernière liste
  connue ou son message d'erreur.
- Le bandeau « Hors ligne » est bien faisable (vue de Twake Desktop NG au-dessus de la page).

---

## 6. Sécurité

- **Aucun port TCP** : les réponses locales sont produites dans le processus principal ; il parle au service
  par le socket local existant (Unix, mode 600 ; tube nommé sous Windows). Rien n'écoute sur le réseau,
  même `127.0.0.1`.
- **Portée de l'interception** : seulement la partition `persist:twake-apps`, et seulement pour les hôtes de
  l'espace connecté (`<espace>` et `<espace>-<slug>`). Les autres requêtes ne sont jamais servies
  localement.
- **Permissions par application** : l'application à l'origine d'une requête est connue par
  `request.initiatorOrigin` (fixé par Electron, non falsifiable par la page). Une réponse locale n'est servie
  que si le **manifeste de cette application** (lu en ligne par `GET /apps/:slug`, gardé en cache) autorise le
  doctype et le verbe (Drive : `io.cozy.files` en entier). En v1, seule Drive a des réponses locales.
- **Jetons** : le jeton OAuth de l'appareil reste dans le coffre du système (ADR 015), jamais exposé aux pages ;
  le jeton d'application de la page mise en cache est remplacé avant l'écriture sur le disque.
- **Données sur le disque** : le cache des réponses (réglages, liste des partages, vignettes) contient des
  données personnelles, comme SQLite : dans le dossier de données de l'utilisateur (700), effacé à la
  déconnexion avec la partition.
- **Pas d'IPC dans les pages** : la page ne peut rien demander à Twake Desktop NG ; le script préchargé ne fait
  que redéfinir `navigator.onLine`.
- **Navigation** fermée aux domaines étrangers (§ 3.4) ; `window.open` sans `opener`.
- Les rapports d'erreurs de Drive vers `errors.cozycloud.cc` existent déjà dans le navigateur ; on ne les
  ajoute pas, on ne les retire pas en ligne (question 6).

---

## 7. Expériences menées (2026-12-15)

Scripts jetables, hors du dépôt (`/tmp/tdesk-pwa-exp/`), contre l'instance `ui` de la stack de test (lecture
seule, plus des clients OAuth de test et une session de connexion) :

1. **Jetons et code de session** (Python) : jeton de l'appareil → `POST /auth/session_code` **401** ; jeton de
   portée `*` d'un client non certifié → 401 ; `_changes` et `_all_docs` de `io.cozy.files` par `/data` → 200 ;
   `_local/<inconnu>` → 404 (document absent, route présente) ; jeton d'application sans cookie → 200 en lecture, `POST /data/io.cozy.files/` et
   `_bulk_docs` → **403 « reserved doctype io.cozy.files unwritable »** ; `GET /apps/drive/download` → 303 vers
   le registre ; `GET /apps/drive/open` → 403.
2. **Drive dans Chromium** (Playwright) : connexion par la page de l'espace (case « Se souvenir de moi » cochée
   par défaut), cookie `sess-…` sur le domaine parent (`SameSite=Lax`, `HttpOnly`), aucun *service worker*,
   relevé des requêtes (§ 2.3), coupure : « Créer » grisé, liste conservée, rechargement → page d'erreur de
   Chromium. Puis **rejeu sans réseau** de toutes les requêtes depuis une table locale (réponses enregistrées) :
   Drive démarre, affiche « Mon Drive » et ouvre le dossier « Documents » (deux fichiers), **0 erreur de page** ;
   requêtes absentes de la table : `/files/metadata`, `io.cozy.banners`, `io.cozy.files.settings`, Sentry.
3. **Drive dans Electron 45.7.0** (conteneur `tdesk-e2e`, `--network none`), `session.protocol.handle('https')`
   sur une partition persistante, réponses tirées de la même table : la page, ses scripts et les appels à l'API
   passent par le gestionnaire (`initiatorOrigin` = origine de Drive). **Sans préchargement**, Drive reste vide :
   `navigator.onLine` est faux, cozy-client lève « No link could handle operation » pour chaque requête.
   **Avec** `navigator.onLine` forcé à vrai (`contextBridge.executeInMainWorld`) : « Mon Drive » s'affiche
   avec ses cinq dossiers. La WebSocket `/realtime/` n'apparaît que dans `webRequest`, pas dans le gestionnaire.

Ce qui n'a pas été vérifié : le passage en ligne → hors ligne dans une même fenêtre Electron (bascule du
gestionnaire), les écritures, les aperçus servis depuis le cache du service, Windows et macOS, les *intents*,
la connexion S1 dans l'assistant réel.

---

## 8. Risques

| Risque | Impact | Comment le lever |
|---|---|---|
| **Évolutions de Twake Drive** (nouvelles routes, nouveaux sélecteurs) | Fenêtre hors ligne cassée après une mise à jour de la plateforme | Tests de contrat sur le trafic enregistré de la version déployée, relancés à chaque nouvelle version de Drive (registre) ; route inconnue → 503 propre, jamais de page blanche ; version de Drive notée dans la coquille en cache |
| Sémantique Mango incomplète | Liste vide ou fausse hors ligne | Limiter aux sélecteurs observés, comparer réponse locale et serveur sur le jeu `small` et `large` en ligne (même requête, mêmes identifiants) |
| `navigator.onLine` forcé | Drive croit pouvoir tout faire hors ligne | Écritures servies par la file (§ 5.5) ; le reste en 503 avec bandeau explicite |
| Identifiants temporaires dans la page après le retour du réseau | Actions sur un élément « disparu » | Rechargement de la page après l'envoi de la file (§ 5.4) |
| Taille des documents complets dans SQLite | Base et synchro initiale plus lourdes | Mesure sur le jeu `large` ; option « documents complets seulement si Drive a été ouvert » |
| Session web expirée (30 jours sans usage) | Page de connexion dans une fenêtre | Comportement normal du web ; évolution plateforme proposée (§ 3.3) |
| `protocol.handle('https')` et performances (téléchargements volumineux en ligne) | Lenteur en ligne | En ligne, ne pas intercepter du tout (installer le gestionnaire seulement hors ligne) **[à mesurer]** |
| Regroupement des fenêtres par application dans l'OS (Linux, macOS) | Une seule icône pour toutes les applications | Accepté en v1 ; étude avec l'épinglage |

---

## 9. Plan de prototype (lot 8) et critères d'acceptation

| Étape | Contenu | Vérification (Claude Code) |
|---|---|---|
| 8.1 Fenêtres et lanceur | Partition `persist:twake-apps`, fenêtres par application, barre de titre, règles de navigation, lanceur (`/apps/`), assistant qui garde la session (S1), déconnexion qui la supprime | `bin/e2e` contre `ui` : après l'assistant, Drive s'ouvre **sans page de connexion**, aussi après redémarrage de l'application ; lien vers Réglages → fenêtre Réglages ; lien externe → `shell.openExternal` (simulé), aucune navigation hors de l'espace ; après « Déconnecter cet appareil », Drive redemande la connexion |
| 8.2 Applications hors ligne en lecture seule par le cache (D1) | Gestionnaire `https`, `navigator.onLine` forcé, cache de la coquille et des réponses, page « a besoin du réseau » pour les autres applications | Conteneur coupé du réseau : Drive démarre à froid (après une session en ligne) en moins de 3 s et montre les dossiers déjà vus ; Réglages affiche la page « a besoin du réseau » et se recharge au retour |
| 8.3 Drive depuis le service | Documents complets dans SQLite, méthodes `files.find/get/all`, contenus et aperçus depuis le cache, tests de contrat | Hors ligne : **tous** les dossiers du jeu `small` affichés comme `twake-sync dump` (noms, tailles, dates) ; le plus gros dossier du jeu `large` en moins de 500 ms ; aperçu d'un PDF et d'une image en cache ; fichier non disponible → message et événement `offline_read` ; 0 erreur de page non prévue |
| 8.4 Écritures hors ligne | Écritures traduites en opérations sur le montage, réponses `item.info`, rechargement au retour | Hors ligne dans la fenêtre : nouveau dossier, envoi d'un fichier, renommage, déplacement, corbeille → visibles aussitôt dans le montage et dans `ops.list` ; au retour : file vide, arbre local == serveur (`walk_server.py`), page rechargée sans identifiant `tmp-` |
| 8.5 Windows | Même suite dans la VM Windows (Cloud Files) | Mêmes critères qu'en 8.3 et 8.4 |

Critères transverses : aucun port TCP ouvert par l'application (`ss -ltnp`) ; une requête vers l'API locale
depuis une autre origine (page externe ouverte pour le test dans la même partition) n'obtient jamais de
réponse locale ; la partition des applications et le cache sont vides après la déconnexion ; aucune
réponse locale pour une application dont le manifeste n'autorise pas le doctype.

**Ce que Ben valide** : utiliser Drive dans sa fenêtre sur son PC, en ligne puis Wi-Fi coupé (navigation,
aperçu d'un fichier épinglé, création d'un dossier, renommage), et voir les modifications arriver au retour.

---

## 9 bis. Décisions de Ben (2026-12-15)

Fenêtre par application et liens entre applications : ok. Interception des requêtes de la fenêtre Drive :
ok sur le principe. **Lanceur** : toutes les applications installées sur l'espace. **Pas de colonne
« Disponibilité »** : Drive web est utilisé sans modification. **Retour du réseau** : rechargement
automatique de la fenêtre Drive, avec une information visible. **Rapports d'erreur** vers
`errors.cozycloud.cc` : **bloqués** dans nos fenêtres (le sujet des journaux d'erreur viendra plus tard).
**Documents Office** ouverts depuis Drive : toujours dans l'éditeur de Twake Desktop NG, avec association
des extensions docx, xlsx et pptx. Restent ouvertes : session web partagée, écritures hors ligne dans
la fenêtre Drive (voir `docs/questions-en-attente.md`).

## 9 ter. Lot 8, première étape : ce qui est fait (2026-12-15)

Code : `app/src/apps/` (`hosts.ts` adresses et règles de navigation, `mango.ts` sous-ensemble de Mango,
`cache.ts` copies des réponses, `drive-offline.ts` réponses hors ligne, `windows.ts` fenêtres et interception,
`preload.ts`), branché dans `app/src/main/main.ts`. Service : `tree.list` donne aussi `dir_id, rev, md5, mime,
mtime`, et `twake-sync` répond à `item.info {id | path}` (`core/crates/twake-service/src/rpc.rs`). Vérification :
`bin/e2e apps` (instance `alice`, vrai `twake-sync`, vraie coupure du réseau), `pnpm --filter twake-desktop-ng-app
test` (tests `tests/unit/apps.test.ts`), suite `wizard` de `bin/e2e app`. Captures : `app/screenshots/12-apps-*`.

| Point | Réalisation |
|---|---|
| Session web partagée (1.1) | La page de connexion de l'assistant est chargée dans `persist:twake-apps`, la partition des fenêtres d'applications : le cookie `sess-…` (persistant, domaine parent, `HttpOnly`) ouvre Drive, Paramètres… sans seconde connexion, aussi après redémarrage. Le jeton OAuth de l'appareil reste dans le coffre (ADR 015), jamais dans une page. Session expirée ou absente : la page de connexion de l'espace s'affiche dans la fenêtre de l'application, et la connexion faite là sert à toutes. « Déconnecter cet appareil » : `DELETE /auth/login`, partition vidée (`clearStorageData`), copies effacées. |
| Lanceur | Toutes les applications installées (`GET /apps/`, sauf `onboarding`, application technique de premier lancement, et celles que l'espace cache de son Accueil web : réglages `apps.hidden` et `apps.hidden-in-home` de `GET /settings/flags`, lus à chaque nouvelle liste ; illisibles, on garde ce qu'ils cachaient la dernière fois), dans l'ordre que l'espace donne à son Accueil web (réglage `apps.sort` : ses applications d'abord, dans cet ordre, comme cozy-bar), puis Drive en premier, « Accueil » (application `home`) en dernier, les autres par nom (Ben, 2026-12-30 : même ordre qu'Accueil) ; liste gardée dans `<userData>/apps.json` pour l'affichage hors ligne et pour le nom des fenêtres, applications cachées comprises (un lien peut les ouvrir). |
| Fenêtres | Une `BaseWindow` par application, page web dans une `WebContentsView` (bac à sable, isolation, aucun pont, aucune IPC) ; titre « Twake Drive — alice-drive.… » (domaine toujours visible) ; menu natif Navigation (Précédent, Suivant, Recharger, Accueil) et Fenêtre (Ouvrir dans le navigateur, Copier l'adresse, Twake Desktop NG). Icône de l'application sur sa fenêtre ; Windows : `AppUserModelID` par application ; Linux : classe X11 et entrée de bureau cachée par application (§ 3.1). |
| Liens | Même application → même fenêtre ; autre application de l'espace (navigation ou `window.open`) → sa fenêtre, ouverte ou mise au premier plan ; pages de l'espace (connexion, consentement) → même fenêtre ; page étrangère atteinte par une redirection de l'espace (OIDC) → ses propres navigations restent dans la fenêtre ; tout le reste (`http`, `https`, `mailto:`, `tel:`) → `shell.openExternal`. |
| Interception | `protocol.handle('https')` sur la partition, dans le processus principal, sans port ni certificat. En ligne, chaque requête part au réseau par la pile de la partition (`net.request`, cookies de la session) ; **`ses.fetch` ne convient pas** : il suit lui-même les redirections (la page garde la première adresse : la page de connexion s'affichait sous l'adresse de Drive) et, avec `redirect: 'manual'`, échoue (« Redirect was cancelled », Electron 45). Les redirections sont rendues à Chromium (statut 3xx + `Location`). Réponses locales et copies : seulement pour la fenêtre Drive (hôte de Drive, ou requêtes vers l'espace dont `initiatorOrigin` est Drive). WebSocket `/realtime/` non interceptée. |
| Copies gardées en ligne | Coquille de Drive (page sans le jeton de l'application, remplacé par `offline`), scripts et styles (et, en arrière-plan, les fichiers que ces scripts nomment : lecteur PDF), `/settings`, `/apps`, `/sharings`, `/permissions`, `/data`, vignettes, réponses de `_find` ; documents `io.cozy.files` vus (`docs.json`). Dans `<userData>/apps-cache/drive/` (700, fichiers 600), une seule instance à la fois. |
| Hors ligne (lecture seule) | État donné par le service (`status.offline`, détection rapide du lot 5), ou une requête vers l'espace qui échoue avant qu'il ne le voie. `navigator.onLine` forcé à vrai dans Drive (script préchargé, rien d'exposé). `POST /files/_find` avec `dir_id` : enfants du dossier par `tree.list`, filtrés et triés par le sous-ensemble de Mango (égalité, `$gt`, `$nin`, `$in`, `$exists`, `$or`, `$and`, `$not`, `$regex`, `$elemMatch`…), documents complétés par la dernière version vue en ligne quand la révision est la même ; autres `_find` (favoris, récents) : dernière réponse en ligne, sinon liste vide. `GET /files/:id`, `/files/metadata`, `/data/io.cozy.files/_all_docs?keys` : `item.info`. Téléchargement et aperçu : `POST /files/downloads` → lien local → contenu lu dans le montage si `available` (sinon 503 et bandeau « … n'est pas disponible hors ligne »). Le reste : copie gardée, sinon 503 (ou liste CouchDB vide pour `/data`). Préflights CORS répondus localement. |
| Écritures hors ligne | **Étape 1** (remplacé par la deuxième étape, § 9 quater) : refusées ; toute requête qui écrit (`POST /files/:dir`, `PATCH`, `PUT`, `DELETE`, corbeille, partages…) reçoit un 503 JSON:API « Hors ligne : action disponible au retour du réseau. », et le **bandeau de Twake Desktop NG** passe en rouge 8 s : « Hors ligne : créer, renommer, déplacer, supprimer et envoyer seront disponibles au retour du réseau. » Drive web est inchangé (« Créer » reste actif puisque `navigator.onLine` est vrai). |
| Bandeau | Vue de Twake Desktop NG au-dessus de la page (40 px, la page est décalée, jamais d'injection) : hors ligne (orange), action refusée ou fichier absent (rouge, 8 s), « Connexion rétablie : Twake Drive se met à jour… » puis « … est à jour » (vert, 5 s). |
| Retour du réseau | Les fenêtres qui ont montré du contenu local (Drive) ou la page « a besoin du réseau » sont **rechargées automatiquement** 1,5 s après l'information. |
| Autres applications hors ligne | Page locale « <Application> a besoin du réseau » (Réessayer, « Ouvrir Twake Drive (disponible hors ligne) », simples liens : aucune IPC), rechargement au retour. |
| Rapports d'erreurs | Toute requête vers `errors.cozycloud.cc` reçoit 204 sans quitter le poste, en ligne comme hors ligne (décision de Ben). |
| Documents Office | Les routes de Drive qui ouvrent un docx, xlsx ou pptx sont arrêtées (retour arrière) : `#/onlyoffice/<id>` (éditeur web, drapeau Office de l'espace actif) et `#/…/file/<id>` (visionneuse, drapeau inactif, cas de la stack de test) ; le document s'ouvre dans l'éditeur de Twake Desktop NG (lot 7), par le montage si le service le connaît (`item.info` → chemin), sinon par son identifiant. Les autres formats (odt…) et les autres fichiers restent dans Drive. |

### Mesures (`bin/e2e apps`, conteneur `tdesk-e2e`, instance `alice`, jeu `small` + partages, 2026-12-15)

| Mesure | Valeur |
|---|---|
| Vérifications | 34/34 (lanceur, en ligne, hors ligne, retour du réseau) ; tests unitaires `apps.test.ts` : 13 |
| Connexion dans la fenêtre (page de l'espace → Drive) | 1,9 s |
| Racine de Drive affichée en ligne, à travers l'interception | 0,5 s |
| Coupure réelle → état hors ligne (service) | 0,2 s |
| Rechargement à froid hors ligne → racine affichée depuis le service | 0,4 s (8 dossiers) |
| Retour du réseau → bandeau « Connexion rétablie » | 0,2 à 0,3 s, rechargement 1,5 s après |
| Copies gardées après une courte session en ligne | 53 réponses, 6,9 Mo (dont 1,3 Mo pour le lecteur PDF, préchargé) ; 11 documents |
| Réponses locales d'une session hors ligne (rechargement, dossier, aperçu PDF, création refusée) | 45, dont 2 en 503 voulus (écriture refusée) et 1 avatar absent |

### Limites constatées dans Drive web hors ligne

- **« Créer », « Importer », renommer… restent actifs** (`navigator.onLine` forcé) : à l'étape 1, l'action part, reçoit
  le 503 ; Drive garde par exemple le champ du nouveau dossier en rouge (sans texte lisible) et c'est le bandeau de
  Twake Desktop NG qui explique. Le message de Drive lui-même n'est pas maîtrisé (Drive web inchangé). Depuis la
  deuxième étape, ces actions sont faites hors ligne (§ 9 quater).
- **Fichiers chargés à la première utilisation d'une fonction** : le lecteur PDF de Drive charge son « worker »
  (`static/resource/….mjs`) au premier aperçu ; jamais utilisé en ligne, il manquait hors ligne (aperçu vide).
  Corrigé en préchargeant les fichiers que les scripts de Drive nomment explicitement ; une fonction dont les
  fichiers sont nommés autrement (table de morceaux du bundler) peut encore manquer hors ligne.
- **Récents, Partages, favoris, recherche** : dernière réponse vue en ligne (état ancien), sinon liste vide ; seule
  la navigation par dossiers vient du service. Les drives partagés (`/sharings/drives/:id/…`) : copies seulement.
  (Depuis la troisième étape, § 9 quinquies : Récents et Favoris viennent du service ; la recherche, non.)
- **Vignettes** : seulement celles déjà vues en ligne ; sinon l'icône du type. (Depuis la troisième étape : faites
  sur l'appareil pour les images PNG/JPEG disponibles hors ligne.)
- **Bannière « Installez Twake Drive pour ordinateur »** affichée par Drive dans notre fenêtre : masquée depuis la deuxième étape (G.5, § 9 quater).
- Contenus servis entiers (pas de requêtes partielles `Range`) : un gros fichier vidéo est lu en mémoire. (Corrigé à
  la troisième étape : flux et `Range`.)
- Fichier non disponible sur l'appareil : 503 et bandeau « … n'est pas disponible hors ligne » ; l'aperçu de Drive
  montre son erreur.
- Premier démarrage hors ligne sans avoir jamais ouvert Drive en ligne : page « Twake Drive a besoin du réseau ».
  (Corrigé à la troisième étape : préchargement en arrière-plan, si une session web existe.)
- Le passage par l'interception concerne toute la partition (toutes les applications) : coût en ligne non mesuré
  sur de gros téléchargements (risque déjà noté au § 8).

### Non vérifié

Connexion OIDC (pages étrangères atteintes par redirection) ; *intents* entre applications ; Windows : identité
`AppUserModelID` (regroupement dans la barre des tâches) ; macOS ; épinglage des applications dans l'OS ; ouverture
d'un document Office **hors ligne** depuis Drive (vérifiée en ligne : éditeur de Twake Desktop NG, magasin
« montage ») ; jeu `large`.

### Windows (2026-12-16)

Le code de `app/src/apps/` est le même ; il manquait au service Windows (`twake-vfs`) les champs que la fenêtre Drive
lit : `tree.list` donne maintenant `dir_id, rev, md5, mime, mtime`, et `item.info` aussi `pinned` et `available`
(fichier fantôme hydraté ou fichier local). Sans `available`, un fichier non téléchargé était lu dans le dossier
Twake Drive, ce qui demande à Windows de l'hydrater : hors ligne, environ 20 s d'attente avant l'échec ; c'est
désormais un 503 immédiat. Vérifié dans la VM Windows 11 (`bin/deploy-windows --checks`, `app/tests/e2e/vm-windows.mjs`,
instance `winui`, après l'assistant réel, vraie coupure `bin/vm offline windows`) : lanceur (`GET /apps`), fenêtre
Drive **sans seconde connexion** (session web de l'assistant), hors ligne : dossier de test et racine listés depuis le
service, métadonnées par `item.info` (`dir_id`), contenu d'un fichier épinglé lu dans le dossier Twake Drive, fichier
non disponible refusé tout de suite (503), écriture refusée (503), rechargement automatique au retour du réseau.
Captures `w03-drive-en-ligne.png`, `w04-drive-hors-ligne.png` du rapport. Une installation dont l'assistant date
d'avant le lot 8 n'a pas de session web : la fenêtre Drive montre la page de connexion de l'espace (comportement
prévu, la connexion faite là sert ensuite à toutes les applications).

### Questions pour Ben (nouvelles)

1. La bannière de Drive « Installez Twake Drive pour ordinateur » apparaît dans la fenêtre Drive de Twake Desktop
   NG : la masquer (feuille de style ajoutée par nous, donc une petite modification de l'affichage de Drive) ou la
   laisser ?
2. Hors ligne, faut-il **cacher** « Créer » et « Importer » plutôt que laisser Drive les proposer puis refuser
   (cela demande une injection de style dans la page) ? Proposé : laisser jusqu'aux écritures hors ligne (étape
   suivante), le bandeau explique.
3. Les analyses d'audience (`matomo.cozycloud.cc`, si le suivi est activé sur l'espace) : laissées passer ; les bloquer
   comme les rapports d'erreurs ?

(Réponses de Ben : G.5 masquer, G.6 laisser les boutons, G.7 laisser passer ; voir `questions-en-attente.md`.)

## 9 quater. Lot 8, deuxième étape : écritures hors ligne dans la fenêtre Drive (2026-12-16)

Décidé par Ben le 2026-12-15 : hors ligne, dans la fenêtre Drive (Drive web inchangé), créer un dossier, importer
un fichier, renommer, déplacer et mettre à la corbeille ; les opérations sont faites sur le poste par le service et
envoyées par lui au retour du réseau, jamais par l'interception (un seul envoyeur, ADR 016).

### Choix : par le montage, pas par de nouvelles méthodes JSON-RPC

Chaque écriture de Drive devient une **opération de fichiers dans le dossier Twake Drive** (le montage), exactement
comme la même action faite dans l'Explorateur ou Nautilus : `mkdir`, `rename`, `rm` / `rm -r`, écriture d'un fichier.
C'est ce que prévoyait le § 5.5, et c'est le plus propre :

- **un seul chemin pour les modifications locales** : FUSE écrit dans SQLite tout de suite (visible aussitôt par
  `tree.list` / `item.info`, donc par la fenêtre), met l'opération en file, donne l'identifiant temporaire `tmp-…`,
  regroupe un `rm -r` en une seule mise à la corbeille, refuse (`EACCES`) les dossiers partagés en lecture seule,
  applique les règles de conflit au retour du réseau. Rien de cela n'est réécrit ;
- **aucune nouvelle méthode dans `twake-sync`** à maintenir, ni dans `twake-vfs` (Windows) : sous Windows, les mêmes
  opérations sur le dossier Cloud Files passent par le même code du service (non essayé) ;
- l'envoi reste celui du moteur (fusion, dépendances, `If-Match`, adoption des identifiants serveur).

Inconvénients acceptés : le contenu d'un envoi transite par le montage (une copie de plus) ; FUSE enregistre le
fichier à sa fermeture, de façon asynchrone, donc la réponse donne la taille et le md5 **calculés sur les octets
écrits** ; un nom invalide sur le poste (ADR 020, Windows surtout) ne peut pas être créé hors ligne ; « ne jamais
remplacer » au renommage est vérifié par `lstat` avant `rename` (Node n'a pas `RENAME_NOREPLACE`) ; un envoi est
gardé entier en mémoire le temps de l'écrire (écrit en flux depuis la troisième étape, § 9 quinquies).

### Ce qui est fait (code : `app/src/apps/drive-offline.ts`, `windows.ts`)

| Requête de Drive (observée) | Opération dans le dossier Twake Drive | Réponse |
|---|---|---|
| `POST /files/:dir?Type=directory&Name=` (« Créer » → « Dossier ») | `mkdir` | 201, document JSON:API avec l'identifiant `tmp-…` donné par le service |
| `POST /files/:dir?Type=file&Name=…` (« Importer », corps = contenu) | écriture exclusive du fichier | 201 (`size`, `md5sum`, `mime`, `class` du contenu écrit) ; nom pris → 409, comme la plateforme |
| `PUT /files/:id` (« Remplacer » de Drive après un 409 à l'import) | réécriture du fichier (nouvelle version, même identifiant) | 200 |
| `PATCH /files/:id` avec `name` et/ou `dir_id` (« Renommer », « Déplacer vers… ») | `rename` (jamais par-dessus un autre élément : 409) | 200, même identifiant |
| `DELETE /files/:id` (« Supprimer », confirmation de Drive) | `rm` / `rm -r` → corbeille Twake | 200, document `trashed`, `dir_id` = corbeille, `restore_path` |
| `POST /files/_all_docs` (lecture, cozy-client `getAll`, demandé par Drive après un renommage) | — | documents du service (sans elle, Drive cessait de répondre) |

- Drive envoie **le document entier** dans un `PATCH` (cozy-client `save`, document normalisé). Seuls `name` et
  `dir_id` sont appliqués ; si un autre attribut diffère du document servi (favori, étiquettes, métadonnées…), la
  requête est **refusée** (503 « disponible au retour du réseau ») plutôt que perdue en silence.
- Erreurs du montage traduites comme la plateforme : `EEXIST` → 409, `EACCES` → 403 (partage en lecture seule),
  `ENOENT` → 404, nom ou destination invalide → 422, disque plein → 413 ; `If-Match` périmé → 412. Chemins hors du
  dossier Twake Drive refusés.
- Restent **refusés hors ligne** (503 + bandeau rouge « cette action sera disponible au retour du réseau ») :
  partages et liens, favoris et autres attributs, restauration et suppression définitive (corbeille), copie,
  `POST /files/upload/metadata`, téléchargement par le serveur (`SourceURL`), drives partagés (`/sharings/drives/…`).
- Bandeau bleu 5 s après chaque écriture : « Hors ligne : « Nom » créé / ajouté / renommé / déplacé / mis à la
  corbeille sur cet ordinateur, envoyé au retour du réseau. » ; bandeau orange au repos : « … Vos modifications seront
  envoyées au retour du réseau. »
- Une écriture partie au serveur qui échoue pour cause de réseau (avant que la coupure soit vue) n'est **pas**
  rejouée localement (elle a pu arriver au serveur : pas de doublon) ; Drive affiche son erreur, l'action peut être
  refaite, hors ligne cette fois.
- **Retour du réseau** : si la fenêtre a écrit hors ligne, le bandeau dit « envoi des modifications faites hors
  ligne, puis Twake Drive se met à jour… » et la page n'est rechargée qu'une fois la file du service vide
  (`status.pending_ops = 0`, au plus 60 s) : la page rechargée montre les éléments avec leurs identifiants serveur,
  sans élément manquant un instant.
- **G.5** : la bannière « Installez Twake Drive pour ordinateur » est masquée dans notre fenêtre Drive, en ligne et
  hors ligne, par une règle de style (`webContents.insertCSS`, sélecteur sur l'alerte qui contient le lien de
  téléchargement, conteneur `banners-…` de Drive). **G.6** : les boutons de Drive sont laissés tels quels.

### Vérification (`bin/e2e apps`, instance `alice`, vrai `twake-sync`, vraie coupure réseau, 2026-12-16)

Scénario `writes` (dans un dossier `/E2E-hors-ligne-<horodatage>` créé pour l'essai puis supprimé), uniquement par
l'interface de Drive (clics réels ; l'import passe par le champ fichier « Importer » de Drive) : nouveau dossier,
import d'un fichier, renommage, « Déplacer vers… » dans un sous-dossier, suppression d'un fichier puis d'un dossier
non vide. Résultats : **59/59** (toutes les suites : `launcher`, `online`, `offline`, `writes`, `back`).

| Mesure | Valeur |
|---|---|
| Six écritures hors ligne par l'interface (clics compris) | 16 s ; file du service : 6 opérations (`mkdir`, `upload`, `move` ×2, `trash` ×2) |
| Rechargement à froid hors ligne après les écritures | nouvel état affiché depuis le service |
| Retour du réseau → file vide | moins de 1,5 s (file déjà vide au moment du contrôle) ; rechargement 1,7 s après le retour |
| Serveur après le retour | exactement le nouvel état, **mêmes identifiants** pour l'élément renommé, déplacé et les deux mis à la corbeille ; un seul exemplaire du dossier et du fichier créés (identifiants `tmp-…` adoptés), contenu identique (md5) |
| Page rechargée | le nouveau dossier s'ouvre sous son identifiant serveur (aucun `tmp-`) |

Tests unitaires (`apps.test.ts`) : écritures sur un vrai dossier temporaire (création, import, 409, `PUT`,
renommage/déplacement, document entier de cozy-client, favori refusé, corbeille d'un dossier, erreurs, chemins
hors du dossier).

### Limites constatées dans Drive web

- Drive envoie le document entier dans un `PATCH` : impossible de distinguer « renommer » d'une modification
  d'un autre attribut sans comparer au document servi (fait) ; un document servi incomplet (élément jamais vu en
  ligne) peut faire refuser un renommage pour un attribut que Drive a ajouté lui-même (non observé).
- Après un renommage, Drive relit les éléments par `POST /files/_all_docs` ; sans réponse locale, l'interface se
  figeait (menus inopérants) : route ajoutée. D'autres lectures rares peuvent manquer (réponse 503 → message de Drive).
- Les éléments créés hors ligne gardent leur identifiant `tmp-…` dans la page jusqu'au rechargement du retour du
  réseau ; un lien copié entre-temps ne sera plus valable.
- Les fichiers `.txt` apparaissent avec l'icône « document texte » (classe `text`, comme sur la plateforme).

### Windows (2026-12-16, soir)

Même scénario dans la VM Windows 11 (`ONLY=writes app/tests/e2e/vm-windows.mjs`, instance `winui`, application
installée, vraie coupure `bin/vm offline windows`), par l'interface de Drive (vrais clics par le port DevTools) :
nouveau dossier, import, renommage, « Déplacer vers… », suppression d'un fichier puis d'un dossier non vide. Résultat
**30/30** après deux corrections :

| Défaut constaté | Cause | Correction |
|---|---|---|
| « Créer » → « Dossier » et « Importer » hors ligne : erreur 503 « created, but unknown to the service » | sous Windows les écritures dans le dossier Cloud Files sont de simples opérations NTFS, que `twake-vfs` relève à son **parcours suivant** (signal `ReadDirectoryChangesW` regroupé 500 ms, fichier écrit depuis moins d'1 s laissé au parcours d'après) ; FUSE les enregistre au moment même | `item.info {local_path}` d'un élément présent sur le disque mais pas encore dans la base attend un parcours **commencé après la requête** (6 s au plus, `Shared::wait_fresh_scan`) |
| Après « Renommer » hors ligne, Drive gardait l'ancien nom | la réponse au `PATCH` était faite d'après `item.info`, encore à l'ancien nom | `item.info {…, settle: true}` (attend le parcours suivant ; ignoré par `twake-sync`) et la réponse décrit ce qui a été fait (nom, dossier, chemin) |

Mesures : six écritures par l'interface en 44 à 58 s (clics et attentes du test compris) ; file du service :
`mkdir, upload, move ×2, trash ×2` ; au retour du réseau, file vide puis rechargement de Drive en ≈ 3 s ; serveur
exactement dans le nouvel état, **mêmes identifiants** pour le renommé, le déplacé et les deux mis à la corbeille, un
seul exemplaire des éléments créés (identifiants `tmp-…` adoptés), contenu identique (md5), dossier Cloud Files
identique au serveur ; le nouveau dossier s'ouvre sous son identifiant serveur. Limite propre à Windows : une
suppression n'est enregistrée par `twake-vfs` qu'après 3 s d'absence (délai qui évite de prendre l'enregistrement
« atomique » d'un éditeur pour une suppression) : pendant ce temps, une relecture du dossier par Drive montrerait
encore l'élément (non observé dans le scénario).

Note : la session web de la fenêtre Drive est celle de l'assistant, un cookie de session sauf si « Se souvenir de
moi » est coché (question S1) ; après un redémarrage de l'application, Drive redemande le mot de passe. Le test se
reconnecte alors en cochant « Se souvenir de moi ».

### Non vérifié

macOS ; conflits
réels au retour (même nom créé des deux côtés, élément modifié sur le serveur pendant la coupure : règles du moteur,
vérifiées par `tests/core`, pas depuis la fenêtre Drive) ; « Remplacer » de Drive après un 409 à l'import (couvert
par les tests unitaires seulement) ; dossier partagé en lecture seule depuis la fenêtre (403 couvert par les tests
unitaires) ; gros fichiers (envoi gardé en mémoire ; vérifié à la troisième étape, § 9 quinquies).

## 9 quinquies. Lot 8, troisième étape : Drive hors ligne plus complet (2026-12-16)

But : que la fenêtre Drive hors ligne ne dépende plus de « la dernière réponse vue en ligne » pour ses vues
principales, qu'elle s'ouvre hors ligne sans visite préalable, et qu'elle tienne les gros fichiers. Linux d'abord ;
la conception reste celle du § 5 (le service décrit, la fenêtre traduit), donc valable pour `twake-vfs` (Windows) dès
qu'il donne les mêmes champs (voir « Pour `twake-vfs` »).

### Ce que Drive demande (observé, Drive 1.113 puis 1.114 sur la stack de test)

| Vue | Requête de Drive |
|---|---|
| Récents | `POST /files/_find` `{updated_at: {$gt: null}, type: "file", trashed: false, dir_id: {$nin: [corbeille]}}`, tri `updated_at` décroissant, 50 par page ; puis la même avec `limit: 1` |
| Favoris | `POST /files/_find` `{name: {$gt: null}, "cozyMetadata.favorite": true, path: {$or: [absent, hors corbeille]}, trashed: {$or: [absent, false]}, driveId: absent}`, tri par nom |
| Partages | `GET /sharings/doctype/io.cozy.files?shared_docs=false` (les partages et leurs règles), `GET /permissions/doctype/io.cozy.files/shared-by-link`, `GET /sharings/drives`, puis les éléments par `GET /data/io.cozy.files/_all_docs?keys=[…]` |
| Dossier « Téléchargements » | `POST /files/_find` `{dir_id: racine, type: "directory", referenced_by: {$elemMatch: {type: "io.cozy.apps", id: "io.cozy.apps/downloads"}}}` |

(cozy-client fusionne le filtre partiel de l'index dans le sélecteur : le sous-ensemble de Mango l'évalue tel quel.)

### Ce qui est fait

| Point | Réalisation |
|---|---|
| Récents, Favoris, `referenced_by` | Le service garde désormais, depuis le flux des changements, `cozyMetadata.favorite` et `referenced_by` (champs ajoutés à `fields` ; table creuse `file_meta`, schéma v4, voir `core/README.md`). Nouvelle méthode **`files.query {view: recent \| favorites \| referenced, limit, offset, ref_type}`** ; `tree.list` et `item.info` donnent aussi `favorite` et `referenced_by`. La fenêtre reconnaît la vue d'un `_find` sans `dir_id` (`viewOfQuery` : champ `cozyMetadata.favorite` → favoris, `referenced_by` → références, tri ou filtre `updated_at` sur des fichiers → récents), demande les candidats au service (récents : `skip + limit + 1`, dans l'ordre de la requête ; favoris et références : tous, au plus 1 000) puis applique la requête elle-même (filtres, tri, page) avec le même sous-ensemble de Mango. Les documents servis portent le favori et les références du service (plus frais que la dernière réponse en ligne). Sans réponse du service (non connecté, ou service sans `files.query`) : dernière réponse en ligne, sinon liste vide, comme avant. |
| Partages | _(Remplacé le 2026-12-22 : la liste vient désormais des partages gardés par le service, voir « Partages gardés par le service (P6 b) » ci-dessous.)_ La liste des partages (`/sharings/doctype/io.cozy.files` : membres, règles, propriétaire) reste la **copie gardée en ligne** (préchargée, voir ligne suivante) ; les éléments partagés viennent du service (`_all_docs` → `item.info`, avec `referenced_by`). Pas de liste de partages fabriquée hors ligne : le service ne connaît ni les membres ni les droits des partages dont l'utilisateur est propriétaire. |
| Premier démarrage hors ligne | **Préchargement en arrière-plan** (`prefetch.ts`, `AppWindows.prefetchDrive`, depuis P56 `prefetchApp` : Drive puis l'Accueil, § 9 sexies), en ligne : 20 s après le démarrage, 5 s après la connexion de l'assistant, 30 s après un retour du réseau, toutes les 6 h. 1) `GET /apps/drive` (jeton de l'appareil, portée `io.cozy.apps:GET` déjà demandée) donne la version ; si elle est celle notée dans `apps-cache/drive/prefetch.json`, rien d'autre (une requête, environ 30 ms). 2) Sinon, le **paquet** de cette version : `GET /apps/drive/download/<version>` → redirection vers l'archive du registre (adresse publique, aucun jeton envoyé là), lue en mémoire (au plus 64 Mo compressés), décompressée ; seuls les fichiers servis par l'hôte de Drive et chargés par la page sont gardés (`static/`, `assets/`, `favicons/` ; pas les modèles de page, services, licences, cartes de sources), au plus 64 Mo, scripts et styles d'abord. Drive 1.114 : 268 fichiers, 28 Mo (tous les morceaux du bundler, lecteur PDF, `pdfium.wasm`, polices). 3) Si la page n'est pas gardée ou si la version a changé (et que la fenêtre Drive n'est pas ouverte) : une **visite cachée** de Drive (fenêtre invisible de la même partition, donc même session web et même interception) charge la page rendue par la plateforme et ses premières réponses, puis Récents, Partages, Favoris et la racine. 4) Les fichiers de l'ancienne version sont retirés une fois la nouvelle page gardée (pas avant : l'ancienne page en a encore besoin). Les fichiers du paquet sont servis même quand la page les demande avec une chaîne de version (`?2cc21b99…` sur les styles). |
| Téléchargements, aperçus | Contenus **en flux** depuis le montage (`fileSource` : `fs.createReadStream`, jamais lus entiers en mémoire), avec **`Range`** (une plage `bytes=a-b`, `a-`, `-n` → 206 et `Content-Range` ; plage impossible → 416 ; plusieurs plages → contenu entier) et `HEAD`. En ligne, l'interception ne copie plus les contenus de fichiers (`/files/download…`, réponses non JSON sous `/files/`) : ils passent au navigateur sans être gardés en mémoire. |
| Imports hors ligne (H.2) | Le corps de `POST /files/:dir?Type=file` et `PUT /files/:id` est lu **en flux** et écrit dans le dossier Twake Drive (taille et md5 calculés au passage) : plus de copie entière dans la fenêtre, **plus de limite de taille**. Un fichier nouveau dont le corps est plus court que `Content-Length` (page fermée pendant l'envoi) est supprimé, jamais laissé à moitié écrit. Limite d'Electron constatée : un corps fait d'un *Blob en mémoire* (fabriqué par la page) est d'abord chargé entier par Electron (`protocol.handle`) ; un **fichier de l'ordinateur** (sélecteur « Importer », glisser-déposer) arrive bien en flux (mesuré ci-dessous). |
| Vignettes | Celles du serveur gardées en ligne pour la même révision (comme avant, mais un lien n'est donné que si sa copie a été gardée : sans elle, Drive afficherait une image cassée au lieu de l'icône du type) ; sinon, pour une image PNG ou JPEG **disponible sur l'appareil** (moins de 50 Mo), des liens `…/thumbnails/local-<rev>/<format>` sont donnés au document et la vignette est faite à la demande depuis le montage (`nativeImage`, largeur 96 / 640 / 1280 / 1920 px selon le format, JPEG). Image non disponible ou autre type (PDF, vidéo) : pas de lien, Drive montre l'icône du type. Choix : pas de vignettes PDF/vidéo locales (il faudrait un moteur de rendu), pas de vignettes générées à l'avance. |

### Pour `twake-vfs` (Windows, à faire par le chantier Windows)

- `files.query` (même contrat ; sans elle, `-32601` et la fenêtre garde le comportement d'avant pour Récents et
  Favoris) ; `favorite` et `referenced_by` dans `tree.list` et `item.info` (absents : la fenêtre garde ceux de la
  dernière réponse en ligne). Le moteur commun (`twake-core`) stocke déjà ces champs (schéma v4, `Store::files_view`,
  `Store::file_meta`) : `twake-vfs` n'a qu'à les exposer.
- Contenus, `Range`, imports en flux et vignettes passent par le chemin local du fichier (`local_path`) : rien à
  ajouter si le fichier est hydraté (`available`).

### Vérification (`bin/e2e apps`, instance `alice`, vrai `twake-sync`, vraie coupure réseau, 2026-12-16)

Scénarios `views` (dossier `/E2E-vues-<horodatage>`, créé pour l'essai puis supprimé définitivement) et `cold` ;
toutes les suites : **86/86** (`launcher`, `online`, `views`, `offline`, `writes`, `back`, `cold`).

| Vérification | Résultat |
|---|---|
| Récents hors ligne (rechargement à froid) | fichier créé sur le serveur **après** la visite en ligne affiché en tête : la liste vient du service |
| Favoris hors ligne | fichier mis en favori sur le serveur après la visite en ligne : affiché (service, `cozyMetadata.favorite` du flux) |
| Partages (« Avec moi », « Par moi ») | même affichage qu'en ligne ; réponses locales 200 |
| Dossier vide, noms très longs (≈ 200 octets) et non ASCII | affichés, aucune erreur |
| Vignette d'une image jamais vue en ligne | faite sur l'appareil (`drive-offline-thumbnail`) ; aucune vignette vide dans Récents hors ligne |
| 200 Mo, `Range: bytes=100000000-100000015` | 206, bons octets |
| 200 Mo lus en entier par la page | flux, 0,3 à 0,9 s ; mémoire du processus principal : +60 Mo au plus |
| Import de 200 Mo par « Importer » (fichier de l'ordinateur) | écrit en flux dans le montage (md5 identique), mémoire : +50 Mo au plus ; arrivé sur le serveur au retour (md5) |
| Fichier supprimé définitivement sur le serveur pendant la coupure (par un autre appareil, assistant côté hôte) | encore ouvert depuis l'appareil hors ligne ; au retour, oublié par le service et absent de Drive |
| Premier démarrage hors ligne (copies effacées, session web gardée) | préchargement : 268 fichiers, 28 Mo, visite cachée, 16 s (copies : 324 réponses, 33,5 Mo) ; deuxième appel : 31 ms, rien de retéléchargé ; hors ligne : racine, Récents, aperçu PDF (lecteur jamais chargé en ligne, pris dans le paquet), aucun fichier de Drive manquant |

Tests unitaires (`apps.test.ts`) : vues (Mango sur les candidats du service, pages), favori et références, plages,
vignettes, import en flux (8 Mo, corps coupé, nom long, fichier vide), lecture du paquet (tar, noms longs GNU, borne),
copies sans chaîne de version, retrait d'une ancienne version. Rust : `views::tests::drive_window_views`, migration v3
→ v4 (flux relus).

### Limites

- Drive garde ses listes en mémoire tant que la page vit : après une coupure, une vue déjà affichée en ligne reste
  celle de la page jusqu'au rechargement (premier démarrage hors ligne, ou rechargement) ; les vues jamais ouvertes
  dans la page viennent du service.
- Partages : liste des partages = copie gardée (au plus aussi vieille que le dernier préchargement ou la dernière
  visite en ligne) ; un partage reçu depuis n'apparaît pas hors ligne (ses éléments sont pourtant dans le dossier
  Twake Drive). _Levé le 2026-12-22 (P6 b) : voir ci-dessous._
- Recherche, drives partagés (`/sharings/drives/:id/…`), dossiers Nextcloud : comme avant (copie, sinon vide).
- Préchargement : il faut une session web (assistant fait depuis le lot 8) ; sans elle, les fichiers du paquet sont
  gardés mais pas la page, et Drive affiche « a besoin du réseau » au premier démarrage hors ligne. Le changement de
  version n'a été vu qu'une fois, de façon fortuite (Drive 1.113 → 1.114 sur la stack entre deux essais) ; le retrait
  des fichiers de l'ancienne version est couvert par les tests unitaires.
- Imports : un Blob fabriqué en mémoire par la page (pas un fichier de l'ordinateur) est chargé entier par Electron.
- Vignettes locales : PNG et JPEG seulement.

### Non vérifié

Windows (`twake-vfs` sans `files.query` : repli vérifié seulement par les tests unitaires) ; macOS ; vidéo lue par
`<video>` (plages vérifiées par `fetch`) ; jeu `large` (100 000 éléments : coût de `files.query recent`, qui parcourt
les fichiers par date) ; relecture des flux après migration v4 sur une vraie base existante.

### Questions pour Ben (nouvelles)

1. **Partages hors ligne** : la liste des partages reste la dernière copie (préchargée ou vue en ligne). Fabriquer
   hors ligne une liste à partir du service (partages reçus connus ; pour ceux dont on est propriétaire, ni membres ni
   droits) ? Proposé : non, la copie suffit.
2. **Préchargement** : d'accord pour la visite cachée de Drive en arrière-plan (environ 15 s, seulement quand la
   version de Drive change ou que rien n'est gardé) et pour le téléchargement du paquet de Drive depuis l'adresse que
   donne la plateforme (le registre `apps-registry.cozycloud.cc` pour une application du registre) ?
3. **Vignettes** des PDF et vidéos hors ligne : laissées à l'icône du type (sauf celles vues en ligne) ? Proposé : oui.
4. **Migration v4 du service** : relecture complète des flux une fois à la mise à jour (quelques minutes pour
   100 000 éléments, synchronisation normale pendant ce temps) : acceptable ?

## 9 sexies. Accueil = application home, hors ligne en lecture seule (P37) ; déconnexion (P47) (2026-12-22)

Décisions de Ben (point d'étape § 3, § 4, § 6) : reprendre la home web fournie par la plateforme comme accueil,
utilisable hors ligne en lecture seule par la même interception que Drive ; « Déconnecter cet appareil » doit aussi
fermer la session web côté serveur, sans changement de la plateforme.

### Accueil (code : `app/src/apps/app-offline.ts`, `windows.ts` (`KEPT_APPS`), `app/src/main/main.ts` (`openHome`))

- **Ouverture** : la fenêtre « Accueil » est la fenêtre de l'application `home` (même fenêtre que depuis le lanceur
  d'applications, même partition, ouverte connectée par un code de session, ADR 025). Elle s'ouvre par **« Ouvrir
  Twake »** (menu de l'icône, ajouté avant l'entrée de la fenêtre principale, renommée depuis « Synchronisation et activité » (P53), sans rien déplacer ; aussi
  « Accueil » en bas du panneau Windows/macOS, P54) et par l'**activation** de
  l'application : relance sans argument (liste des applications, raccourci), démarrage par l'utilisateur (pas
  l'entrée de démarrage de session `--hidden`), clic sur l'icône du Dock (macOS). La fenêtre principale (état de la
  synchronisation, activité, préférences) reste dans le menu de l'icône (« Synchronisation et activité ») et dans le menu
  Fenêtre › Twake Desktop NG de chaque fenêtre d'application. Sans compte : l'assistant.
- **Copies gardées en ligne** (`<userData>/apps-cache/home/`, mode 700, une copie par espace) : la page et les
  fichiers de l'application (toutes les routes sans extension partagent la page `/`), et les **lectures** qu'elle fait
  à l'espace (GET, et POST qui ne font que lire : `_find`, `_all_docs`… ; clé = méthode, adresse, corps). Jamais :
  `/auth`, `/realtime`, `/oidc`, `/apps/:slug/open`, `/konnectors/:slug/open`, téléchargements de fichiers, réponses
  autres que 200. Le **jeton d'application** est retiré des pages (`data-cozy`, comme pour Drive) et de toute réponse
  JSON qui en contiendrait un (`"token": "…"` → `offline`). Vérifié : aucun fichier gardé ne contient le jeton de la
  page (`bin/e2e apps`, `ONLY=home`).
- **Hors ligne** (même détection que Drive : état `offline` du service ou requête échouée) : les lectures sont
  servies par ces copies ; une lecture jamais vue en ligne reçoit une réponse vide pour l'API `/data` (« rien
  encore ») ou un 503 ; **chaque écriture** (installer une application, lancer un connecteur, changer un réglage,
  supprimer…) reçoit un 503 « Hors ligne : action disponible au retour du réseau. » et le bandeau de Twake Desktop NG
  affiche « Hors ligne : cette action sera disponible au retour du réseau. » (8 s). Rien n'est mis en file ni envoyé
  plus tard. Bandeau permanent : « Hors ligne : Accueil affiche les dernières informations vues en ligne, en lecture
  seule. Il se mettra à jour au retour du réseau. » `navigator.onLine` est forcé à vrai dans la page (même petit
  préchargement que Drive, rien d'exposé). Les tuiles des applications ouvrent leurs fenêtres comme en ligne (Drive
  fonctionne hors ligne, les autres affichent « a besoin du réseau »).
- **Jamais ouvert en ligne** sur l'ordinateur : depuis le 2026-12-22 (P56), l'Accueil est **préchargé en arrière-plan
  comme Drive** (voir « Préchargement de l'Accueil » ci-dessous) ; il ne reste la page « Accueil a besoin du réseau »
  (avec « Ouvrir Twake Drive ») que si ce préchargement n'a jamais pu se faire (aucune connexion depuis l'installation,
  ou pas de session web).
- **Retour du réseau** : comme Drive, bandeau « Connexion rétablie : Accueil se met à jour… », rechargement
  automatique (nouveau jeton, état du serveur), puis « Accueil est à jour ».

Mesures (`bin/e2e apps`, `ONLY=home`, instance `alice`, home de la stack de test, vraie coupure réseau) : 34 à 44 réponses
gardées, 8,0 Mo (dont les polices et le script de l'application) ; hors ligne, rechargement : 26 réponses locales,
2 non disponibles (`POST /files/downloads` et `GET /files/metadata` : probablement le fond d'écran personnalisé, absent sur alice [à vérifier],
donc pas de réponse 200 en ligne à garder) ; même affichage qu'en ligne (nom, applications Drive, Notes, Settings, Store,
« Ajouter ») ; démarrage de l'application hors ligne : l'Accueil s'ouvre depuis les copies. Captures
`app/screenshots/12-apps-16` à `19`.

**Limites** : les informations sont celles de la dernière ouverture en ligne (une application installée depuis un
autre appareil n'apparaît qu'au retour du réseau) ; les actualités, connecteurs ou réglages jamais affichés en ligne
sont vides hors ligne ; les WebSockets (temps réel) ne sont pas servis hors ligne (la page n'en a pas besoin pour
s'afficher) ; vérifié avec la home de la stack de test (Twake Workplace), pas avec celle de twake.app.

### Préchargement de l'Accueil (P56, 2026-12-22)

Décision de Ben (point d'étape § 10, P56) : l'Accueil doit s'ouvrir hors ligne même s'il n'a jamais été ouvert en
ligne sur ce poste. Même mécanisme que Drive (§ 9 quinquies, « Premier démarrage hors ligne »), rendu générique
(`AppWindows.prefetchApp(slug)`, liste `PREFETCHED_APPS` = `drive` puis les applications de `KEPT_APPS`, donc `home`) :

- **Quand** : `prefetchApps` enchaîne Drive puis l'Accueil, jamais deux visites cachées à la fois, aux mêmes moments
  que Drive (20 s après le démarrage, 5 s après la connexion de l'assistant, 30 s après un retour du réseau, toutes
  les 6 h).
- **Version** : `GET /apps/home` (jeton de l'appareil, portée `io.cozy.apps:GET` déjà demandée) ; si elle est celle
  notée dans `apps-cache/home/prefetch.json`, rien d'autre (une requête).
- **Paquet** : sinon `GET /apps/home/download/<version>` → archive du registre (home 1.96.0 sur la stack de test :
  8,4 Mo compressés, 73 fichiers) ; seuls `static/`, `assets/` et `favicon.ico` sont gardés (pas `index.html`,
  `intents/`, `services/`), dans les copies de l'Accueil (`apps-cache/home/`, même `ResponseCache`, mode 700).
- **Visite cachée** de l'Accueil (fenêtre invisible de la même partition, ouverte connectée par un code de session,
  ADR 025), si la page n'est pas gardée ou si la version a changé et que la fenêtre Accueil n'est pas ouverte : la page
  rendue par la plateforme (jeton retiré, comme toujours) et ce qu'elle lit au démarrage (applications, réglages,
  contexte…), 8 s. Pas de navigation dans l'Accueil (pas de vues à parcourir comme pour Drive).
- **Ancienne version** : ses fichiers retirés une fois la nouvelle page gardée (comme Drive).

Vérification (`bin/e2e apps`, `ONLY=home`, instance `alice`, profil vide, vraie coupure réseau, 2026-12-22) :
préchargement en 8,7 s (home 1.96.0 : 27 fichiers du paquet, 9,1 Mo, visite cachée `ok`), aucune fenêtre affichée ;
deuxième appel : 29 ms, rien de retéléchargé ni revisité ; copies : 60 réponses, 17,1 Mo (polices et scripts comptés
deux fois au plus : celles du paquet et celles demandées par la page avec une chaîne de version), **aucune avec un
jeton** ; puis coupure, application redémarrée hors ligne, « Ouvrir Twake » : l'Accueil s'affiche (Alice, Drive,
Notes, Settings, Store, « Ajouter »), 39 réponses locales, **aucun fichier de home manquant** ; restent non
disponibles `POST /files/downloads` et `GET /files/metadata` (comme après une visite en ligne, voir plus haut).
Capture `app/screenshots/12-apps-20-accueil-precharge-hors-ligne.png`. Test unitaire : `app-offline.test.ts`
(« Home prefetch (P56) »).

**Non vérifié** : changement de version de home (retrait des anciens fichiers : même code que Drive, couvert par
les tests unitaires de Drive) ; Windows, macOS ; home de twake.app.

### Déconnexion : fin de la session web sur le serveur (P47)

cozy-stack n'accepte `DELETE /auth/login` qu'avec le **jeton d'application** d'une page Twake (`AllowLogout` =
`HasWebAppToken`, « The user can logout only from client-side apps », `web/auth/auth.go`) : la requête faite
jusqu'ici par le processus principal avec le seul cookie recevait un 401, la session restait dans la liste des
connexions du compte. Désormais (`AppWindows.endWebSession`) :
1. s'il n'y a pas de cookie de session dans la partition : rien à faire (`no session`) ; hors ligne : `skipped` ;
2. une page Twake chargée dans la partition est choisie : une fenêtre d'application ouverte (servie en ligne), sinon
   une **fenêtre cachée de l'Accueil** (même partition ; une redirection vers la page de connexion est bloquée :
   session déjà finie, et aucun code de session n'est utilisé) ;
3. dans cette page, dans un **monde isolé** (rien d'exposé à la page, la page ne voit rien), le jeton est lu dans
   `data-cozy` (ou `data-cozy-token` des applications plus anciennes), puis `fetch(DELETE /auth/login,
   Authorization: Bearer <jeton>, credentials: include)` part de la page : le jeton ne quitte pas la page, n'est pas
   journalisé (journal `apps-signout` : `ended`, `no session`, `HTTP <code>`, `timeout`) ;
4. puis, comme avant, fenêtres fermées, partition et copies effacées.

Vérifié (`bin/e2e apps`, `ONLY=logout`, alice) : session ouverte par un code dans la partition, identifiant lu par
`GET /settings/sessions/current`, présent dans `GET /settings/sessions` ; aucune fenêtre ouverte ; « Déconnecter cet
appareil » → `ended` en 0,6 s, la session a disparu de la liste (54 → 53), partition vide, aucun jeton dans les
journaux. La suite `wizard` de `bin/e2e app` le vérifie aussi pour la session de la page de connexion de l'assistant
(instance `ui`).

### Partages gardés par le service (P6 b, 2026-12-22)

Décision de Ben (point d'étape P6, réponse b) : le service garde aussi les **fiches de partage**
(`io.cozy.sharings` : qui partage quoi avec qui, avec quels droits), pour que « Partagés avec moi / par moi » soient
justes hors ligne, membres et droits compris.

| Point | Réalisation |
|---|---|
| Lecture | Le doctype `io.cozy.sharings` est **réservé** par cozy-stack : l'API de données le refuse (`/data/io.cozy.sharings/_changes`, `_all_docs`, `/:id` → 403 « reserved doctype », quel que soit le jeton ; vérifié sur la stack). La route `GET /sharings/doctype/io.cozy.files?shared_docs=false` (celle de Drive) donne tous les partages de fichiers et de drives, des deux côtés, avec membres, règles et droits ; elle ne demande que la lecture de `io.cozy.files`. Le service la lit au démarrage, toutes les minutes, au retour du réseau et **dès qu'un événement temps réel `io.cozy.sharings`** arrive (droits changés, nouveau partage, retrait) ; il compare les révisions (`meta.rev`) et n'écrit que ce qui a changé. |
| Composant | **Miroir générique** de doctypes dans `twake-core` (`mirror.rs` : doctype, source, sélecteur ; table `mirror_docs`, état `mirror_state`, schéma v7). Deux sources : flux des changements de l'API de données avec position gardée (les doctypes lisibles par `/data`, pour la suite : `todo.md` « Applications Twake en local ») et routes de liste comparées par révision (les doctypes réservés comme les partages). Voir `core/README.md` « Miroir de doctypes ». |
| API du service | `sharings.list {filter: all \| by_me \| with_me \| drives}` (objets JSON:API tels que le serveur les liste, `synced_at`, `status`), `sharings.get {id}`, `mirror.status`. |
| Fenêtre Drive hors ligne | `GET /sharings/doctype/io.cozy.files` (sans les documents partagés, comme Drive la demande), `GET /sharings/drives` et `GET /sharings/:id` sont servis depuis le service (`drive-offline.ts`, journal `drive-offline-sharings`) ; les éléments partagés viennent comme avant de `item.info` (avec `referenced_by`), donc les badges de partage des éléments suivent. Le service ne sait pas répondre (jamais lu, ou service sans ces méthodes : `twake-vfs`) : la copie gardée en ligne, comme avant. Avec `shared_docs=true` (pas demandé par Drive 1.114), la copie gardée passe d'abord (le service ne garde pas la liste des documents partagés). |
| Synchro (P35) | La découverte des partages lit le miroir : une requête au lieu de deux (`/sharings/drives` n'est plus appelé). Un drive qui passe en **lecture seule** est vu sans attendre un refus d'écriture : nouvelles écritures refusées dans le dossier Twake Drive (`EACCES`), modifications en attente retenues (état `refused`, « Envoyer maintenant / Annuler ») sans requête vouée au 403. |
| Comptes antérieurs à l'ADR 025 | Jeton de portée réduite (`io.cozy.files`…) : la liste reste lisible ; seul l'abonnement temps réel aux partages est refusé par la stack, il est abandonné sans couper celui des fichiers ; les partages sont relus toutes les minutes. |

Vérifié : `bin/e2e apps` (scénario `views`) : un dossier partagé par alice **après** la visite en ligne apparaît dans
« Par moi » hors ligne (avant : absent jusqu'au retour du réseau) ; « Avec moi » identique à l'affichage en ligne.
Tests unitaires `apps.test.ts` (routes de partage servies par le service, repli sur la copie gardée), Rust
`mirror::tests`, `sharings::tests`. Contre la stack (instances `edge`/`edge2`) : EDGE-SD-09, EDGE-SD-10.

Limites : un partage reçu **pendant** la coupure n'apparaît qu'au retour du réseau (le service ne peut pas le lire) ;
liens de partage publics (`/permissions/doctype/io.cozy.files/shared-by-link`) : copie gardée en ligne, comme avant ;
`twake-vfs` (Windows) : à ajouter (voir `core/README.md`).

## 10. Questions pour Ben

1. **Connexion S1** : d'accord pour que l'assistant garde la session web (« Se souvenir de moi ») afin que
   les applications s'ouvrent sans second login ? C'est l'inverse du choix actuel du lot 6. Et faut-il
   proposer à l'équipe de la plateforme un code de session pour les clients `desktop` ?
2. **Lanceur** : seulement les applications installées sur l'espace (`/apps/`), ou aussi les applications Twake
   hors de la plateforme (Mail, Chat, Visio) ? Si oui, d'où vient leur liste (configuration du contexte de
   l'espace) ?
3. **Colonne « Disponibilité » et « Disponibles hors ligne »** de la maquette : contribution à Twake Drive, ou
   on les retire de la maquette ?
4. **Retour du réseau** : recharger la fenêtre Drive automatiquement après l'envoi de la file, ou proposer un
   bouton « Actualiser » ?
5. **Écritures hors ligne dans la fenêtre Drive** dès la v1 (étape 8.4), ou lecture seule d'abord ?
6. **Rapports d'erreurs de Drive** (Sentry de Cozy Cloud) : les laisser passer comme dans un navigateur, ou les
   bloquer dans les fenêtres de Twake Desktop NG ?
7. **Documents Office ouverts depuis Drive** : toujours dans l'éditeur de Twake Desktop NG (qui sait basculer
   hors ligne) plutôt que dans la page OnlyOffice de Drive ?

---

## Sources

- cozy-stack (`7812b1a`) : `docs/auth.md` (*Client-side apps*, `POST /auth/session_code`), `docs/apps.md`
  (`/apps/`, `/apps/:slug/open`, `/apps/:slug/download`), `docs/intents.md`, `web/auth/flagship.go`,
  `web/auth/oauth.go`, `web/middlewares/permissions.go`, `web/apps/serve.go`, `web/apps/apps.go`,
  `model/session/session.go`, `web/data/data.go`, `web/data/replication.go`, `model/permission/doctype.go` —
  <https://github.com/linagora/cozy-stack>
- Twake Drive (`e9a9f834e`) : `src/targets/browser/setupAppContext.js`, `src/targets/browser/index.ejs`,
  `src/queries/index.ts`, `src/modules/search/components/helpers.js`, `src/modules/drive/AddMenu/AddMenuProvider.jsx`,
  `src/lib/DriveProvider.jsx`, `manifest.webapp`, `package.json` — <https://github.com/linagora/twake-drive>
- cozy-client (`a65df48`) : `packages/cozy-client/src/links/StackLink.js`, `DataProxyLink.js`,
  `WebFlagshipLink.js`, `packages/cozy-pouch-link/src/CozyPouchLink.js`, `startReplication.js`,
  `packages/cozy-stack-client/src/FileCollection.js` — <https://github.com/cozy/cozy-client>
- Electron 45 : `protocol.handle`, `session.fetch` (`bypassCustomProtocolHandlers`), `request.initiatorOrigin`,
  `contextBridge.executeInMainWorld` (types `electron.d.ts` du dépôt) — <https://www.electronjs.org/docs/latest/api/protocol>
- Twake Desktop NG : `architecture.md` (§ 3.5, § 4.6, § 9.1), `onlyoffice.md`, ADR 015 et 016,
  `core/README.md` (API locale), `app/README.md` (OAuth, fenêtres), `maquette/applications.html`.
