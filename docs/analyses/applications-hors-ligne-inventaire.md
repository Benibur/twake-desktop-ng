# Inventaire — applications Twake, doctypes et requêtes réelles (chantier « apps-hors-ligne », étape 1)

_2026-12-23. Étape 1 de `docs/specs/applications-hors-ligne.md` (§ 7). Sources : manifestes du registre (`apps-registry.cozycloud.cc`, dernière version stable), captures de trafic sur l'espace de test dédié `apps` (`bin/stack reset apps`), essais des routes de réplication de cozy-stack avec un jeton OAuth. Outils : `tests/stack/apps-traffic.mjs` (capture, jetons masqués) et `tests/stack/apps-traffic-summary.py` (synthèse) ; la synthèse brute est en annexe._

## 1. Résumé

- **Trois familles d'applications**, pas une : (a) celles qui vivent de l'**API de données** `/data/:doctype` (Contacts, en partie Photos, Paramètres, Accueil) : la réplique par doctype de la spécification leur convient ; (b) celles qui passent par des **routes dédiées** de la stack (Notes : `/notes` et ses « steps » ProseMirror ; Pass : `/bitwarden` ; Paramètres : `/settings/*` ; Store : `/registry`) : la réplique ne les sert pas, il faut soit des copies gardées en lecture seule, soit une émulation de la route ; (c) les **coquilles** d'un service externe (Mail, Chat, Agenda, Visio, LinShare, *ng*) : rien à faire côté stack, leur hors-ligne dépend de leur propre serveur.
- **Contacts est le meilleur premier candidat** : tout passe par `/data/io.cozy.contacts` (+ `contacts.groups`, `contacts.accounts`, `triggers`), des `_find` simples, des écritures classiques (POST, PUT avec `_rev`, DELETE avec `?rev=`).
- **Notes n'est pas une application « doctype »** : la liste, l'ouverture et chaque frappe passent par `/notes` (PATCH de « steps » avec numéro de version, 409 en cas de concurrence). La lecture hors ligne est faisable par copies gardées ; l'**écriture hors ligne demande d'émuler le protocole collaboratif** des notes : chantier à part entière.
- **La réplication fidèle CouchDB marche avec le jeton OAuth** (vérifié : `_changes` `style=all_docs`, `_bulk_get`, `_revs_diff`, `_bulk_docs` `new_edits=false`, `_local`). Mais **la stack ne montre jamais les conflits aux applications** (`?conflicts=true` ignoré) et choisit la gagnante par la règle CouchDB (la révision la plus « grande ») : un envoi `new_edits=false` peut donc **écraser silencieusement** une modification faite en ligne, et supprimer la gagnante fait **réapparaître** la perdante. Twake Desktop NG doit détecter et résoudre les conflits lui-même (voir § 5).
- **Le serveur local doit reproduire les erreurs exactes de la stack** : un doctype jamais écrit répond 404 (`contacts.groups`, `contacts.accounts`, `banners`, `photos.albums`, `files.settings`) et les applications s'en accommodent ; un doctype hors du manifeste répond 403 (Notes lit `io.cozy.banners` sans l'avoir demandé). Répondre 200 avec une liste vide changerait leur comportement.

## 2. Applications du registre et doctypes déclarés

_Dernière version stable au 2026-12-23. « Coquille » : application qui enveloppe un service externe (ses seuls doctypes sont `apps`, `banners`, `files` en lecture, `settings`)._

- **Contacts** 1.14.0 : `io.cozy.contacts`, `io.cozy.contacts.groups`, `io.cozy.contacts.accounts` (ALL), `io.cozy.identities`, `io.cozy.triggers` (GET, POST), `io.cozy.ai.chat.*`, `apps`, `settings` ; services (index des noms).
- **Notes** 1.52.0 : `io.cozy.files` (ALL), `io.cozy.notes.documents` (GET), `io.cozy.contacts` (GET, POST), `contacts.groups`, `sharings` (GET), `apps`, `settings`.
- **Photos** 1.71.0 : `io.cozy.files` (ALL), `io.cozy.photos.albums` (ALL), `io.cozy.photos.settings`, `contacts` (GET), `triggers`, `konnectors` (GET), `oauth.clients` (GET), `apps` (GET, PUT), `cc.cozycloud.errors` (POST) ; services (regroupement automatique).
- **Paramètres** 1.64.0 : `io.cozy.settings` (ALL), `io.cozy.files` (ALL), `apps`, `jobs` (ALL), `oauth.clients`, `sessions`, `sessions.logins`, `exports`, `imports`, `home.settings`, `doctypes`, `konnectors`, `accounts`, `remote.requests`, `nextcloud.migrations`, `contacts`.
- **Pass** 2.0.17 : `com.bitwarden.*` (ciphers, folders, organizations, profiles, contacts), `io.cozy.contacts`, `io.cozy.files`, `settings` (GET, PUT), `sharings`, `konnectors`, `apps.suggestions`, `support`.
- **Accueil** 1.96.0 : déjà hors ligne en lecture (copies gardées) ; très large (`accounts`, `apps`, `jobs`, `triggers`, `konnectors`, `permissions`, `contacts`, `bank.*`, `bills`, `com.bitwarden.*`, annonces…).
- **Drive** 1.114.0 : déjà hors ligne (lecture et écritures, service de synchro).
- **Store** 1.19.0 : `apps`, `konnectors` (ALL), `terms`, `files`, `settings` : catalogue du registre, en ligne par nature.
- **Admin** 1.14.0, **Assistant** 1.2.0 (`io.cozy.ai.chat.*`, `accounts`, `triggers`), **Data proxy** 1.9.0 (technique, sans interface).
- **Coquilles** : Mail 1.11.0, Mail NG 0.19.0, Chat 1.12.0, Chat NG 0.23.1, Agenda 1.7.0, Visio 1.6.0, LinShare 1.1.0, Contacts NG 1.0.0.
- **Absentes du registre public** : Banques, Mes papiers, Coach CO2, Docs (pas de version stable publiée au 2026-12-23).

## 3. Requêtes réelles par application

_Espace `apps`, scénarios scriptés (`tests/stack/apps-traffic.mjs`) : ouverture, création, modification, suppression quand l'application le permet. Communes à toutes : `GET /apps/`, `/settings/context|instance|disk-usage`, `/public/avatar`, polices et thème (`/assets`), `/realtime/` (WebSocket, abonnements par doctype)._

- **Contacts**
  - Lecture : `POST /data/io.cozy.contacts/_find` ×3 formes (contacts indexés triés par `indexes.byFamilyNameGivenNameEmailCozyUrl`, contacts sans index par `_id` paginés par 1000, corbeille `trashed: true`) ; `POST _all_docs` (`keys`), `GET /data/io.cozy.contacts/:id`, `contacts.groups/_find` (tri par `name`), `contacts.accounts/_all_docs`, `triggers/_find` (`message.name`).
  - Écritures : création `POST /data/io.cozy.contacts/` (l'application calcule elle-même `indexes.*` et `cozyMetadata`), favori et modification `PUT /data/io.cozy.contacts/:id` (document complet avec `_rev`), suppression **définitive** `DELETE …/:id?rev=` (pas de corbeille pour un contact créé à la main).
  - Hors données : `GET /jobs/triggers/:id` puis **`POST /jobs/triggers/:id/launch`** à chaque ouverture (service de mise à jour des index) : hors ligne, à refuser sans bloquer l'application.
  - Opérateurs Mango vus : `$or`, `$exists`, `$gt`, égalité ; `sort` sur un champ ; `limit`, `skip`, `use_index`.
- **Notes**
  - `GET /notes` (liste), `POST /notes` (création, schéma ProseMirror dans le corps), `GET /notes/:id/open` puis `GET /notes/:id`, **`PATCH /notes/:id`** à chaque groupe de frappes (steps, `If-Match: <version>`), `POST /notes/:id/sync` en quittant, `GET /files/:id`, `_all_docs` de `io.cozy.files` (chemins des dossiers) ; temps réel `io.cozy.notes.events` et `io.cozy.files` sur la note ouverte.
  - `GET /data/io.cozy.banners/_all_docs` → 403 (absent du manifeste) : l'application l'ignore.
- **Photos**
  - `POST /files/_find` (sélecteur `class: image`, `trashed: false`, tri `class` + `metadata.datetime` décroissant, `fields`), miniatures `GET /files/:id/thumbnails/:id/small`, `POST /data/io.cozy.photos.albums/_find` (404 sur un espace sans album), `/permissions/doctype/io.cozy.photos.albums/shared-by-link`, `/sharings/doctype/io.cozy.photos.albums`, `/settings/clients`.
  - Le service de synchro ne connaît pas `metadata.datetime` (`files.query` a des vues fixes) : soit une nouvelle vue, soit une réplique de `io.cozy.files` par `/data/io.cozy.files/_changes` (lisible avec le jeton de l'appareil, documents complets avec métadonnées).
  - Non capturé : création d'album (passe par `POST /files/:id/relationships/referenced_by`, route `/files`).
- **Paramètres** : presque tout par routes dédiées (`/settings/instance|sessions|clients|context|disk-usage`, `/konnectors/`), plus `io.cozy.home.settings/_normal_docs`, `io.cozy.sessions.logins/_all_docs`, `io.cozy.settings/io.cozy.settings.bitwarden`. Lecture seule hors ligne par copies gardées : suffisant (changer un réglage hors ligne n'a guère de sens).
- **Pass** : non capturé au-delà de l'accueil : la mise en service du coffre impose de changer le mot de passe de l'espace. Le coffre passe par `/bitwarden/api/*` (synchro complète `GET /bitwarden/api/sync`, données chiffrées côté client). Domaine sécurité (relecture de Ben), à traiter à part.
- **Accueil, Drive** : déjà couverts ; captures conservées comme référence (Accueil : `jobs/_find`, `triggers/_find`, `home.settings`, `/registry`, `/konnectors/`).
- **Store** : `/registry`, `/konnectors/`, `/apps/` : en ligne seulement (copies gardées pour l'affichage).

## 4. Doctypes réservés et routes dédiées

- Réservés (`model/permission/doctype.go`), illisibles par `/data` : `io.cozy.sharings`, `permissions`, `oauth.clients`, `sessions`, `intents`, `notes.events`, `notes.telepointers`, `notes.url`, `bitwarden.profiles`, `files.recents`, `support`… En lecture seule par `/data` (la stack seule écrit) : `io.cozy.files`, `apps`, `konnectors`, `jobs`, `triggers`, `notes.steps`, `sessions.logins`, `banners`.
- Conséquence : la réplique peut lire `io.cozy.files`, `jobs`, `triggers` (utile pour Photos et l'Accueil), mais toute **écriture** sur ces doctypes passe par leurs routes (`/files`, `/jobs`, `/notes`) et ne peut pas être une simple écriture locale renvoyée par `_bulk_docs`.

## 5. Ce que la stack permet en réplication (essais du 2026-12-23, espace `apps`)

- `GET /data/:doctype/_changes` (`style=all_docs`, `include_docs`, `since`, `limit`) : oui, avec les deux révisions d'un document en conflit ; contient aussi les `_design/…` (à filtrer). **Pas de `feed=longpoll`** (400) : réveil par `/realtime` ou interrogation périodique.
- `POST _bulk_get` (avec `rev`, `revs=true` → `_revisions`), `POST _revs_diff`, `GET|PUT _local/:id` (points de reprise) : oui.
- `POST _bulk_docs` avec `new_edits: false` : accepté, crée bien une branche concurrente (conflit CouchDB) ; réponse `[]`.
- **Pièges vérifiés** : `GET /data/:doctype/:id?conflicts=true` et `open_revs=all` sont ignorés (les applications ne voient que la gagnante, jamais `_conflicts`) ; la gagnante est choisie par CouchDB (numéro puis empreinte la plus grande), donc la révision hors ligne a pu l'emporter sur une modification en ligne sans que personne ne le voie ; supprimer la gagnante fait réapparaître la perdante ; `_find` exige un index existant (`no_index`), sans importance pour le serveur local.
- Conséquence pour la conception : envoyer les écritures hors ligne en **`PUT` normal avec `_rev`** (la stack répond 409 si le document a changé : conflit détecté côté client, avant envoi, sans branche cachée) plutôt qu'en `_bulk_docs new_edits=false` ; garder la réplication fidèle (révisions, `_revisions`) pour la **lecture**. Voir Q2 dans `docs/points/apps-hors-ligne.md`.

## 6. Exigences nouvelles pour le serveur local `/data`

- Reproduire 404 (base jamais créée : `{"error":"not_found","reason":"Database does not exist."}`), 403 (doctype hors du manifeste de l'application : `{"error":"code=403, message=Forbidden"}`) et 409 (révision périmée) comme la stack.
- `_all_docs` en GET (`keys` en paramètre JSON) et en POST (`keys` dans le corps), `include_docs`, `limit` ; `_normal_docs` (sans les `_design`), `GET :id`.
- `_find` : le sous-ensemble Mango de `app/src/apps/mango.ts` couvre tout ce qui a été vu (`$or`, `$exists`, `$gt`, `$in`, `$nin`, `$elemMatch` côté Drive, égalité, tri multi-champs, `limit`, `skip`, `fields`) ; `use_index` ignoré ; réponse avec `next` et `bookmark` comme la stack (Contacts pagine par 1000 avec `_id $gt`).
- Hors ligne, `POST /jobs/triggers/:id/launch` et `/realtime` : réponses neutres (refus discret, WebSocket fermé proprement) sans casser l'application.

## Annexe — synthèse brute de la capture (2026-12-23, espace `apps`)

_Générée par `node tests/stack/apps-traffic.mjs apps <dossier>` puis `tests/stack/apps-traffic-summary.py <dossier> --md` (polices, thème, icônes et captures d'écran du registre retirés). Identifiants remplacés par `:id`, valeurs des sélecteurs remplacées par `…`._

### contacts

- **apps**
  - `GET /apps/` ×2 (200)
- **assets**
- **data io.cozy.contacts**
  - `POST /data/io.cozy.contacts/` ×1 (201)
  - `GET /data/io.cozy.contacts/:id` ×1 (200)
  - `PUT /data/io.cozy.contacts/:id` ×2 (200)
  - `DELETE /data/io.cozy.contacts/:id` ×2 (200,404)
  - `POST /data/io.cozy.contacts/_all_docs` ×2 (200)
  - `POST /data/io.cozy.contacts/_find` ×6 (200)
    - `{"limit": 1000, "selector": {"$or": [{"trashed": {"$exists": "…"}}, {"trashed": "…"}], "_id": {"$gt": "…"}, "indexes.byFamilyNameGivenNameEmailCozyUrl": {"$exists": "…"}}, "skip": 0, "use_index": "_design/by__id_filter_((trashed_$exists_false)_$or_(trashed_false))_and_(indexes.byFamilyNameGivenNameEmailCozyUrl_$exists_false)"}`
    - `{"limit": 1000, "selector": {"$or": [{"trashed": {"$exists": "…"}}, {"trashed": "…"}], "indexes.byFamilyNameGivenNameEmailCozyUrl": {"$exists": "…", "$gt": "…"}}, "skip": 0, "sort": [{"indexes.byFamilyNameGivenNameEmailCozyUrl": "asc"}], "use_index": "_design/by_indexes.byFamilyNameGivenNameEmailCozyUrl_filter_((trashed_$exists_false)_$or_(trashed_false))_and_(indexes.byFamilyNameGivenNameEmailCozyUrl_$exists_true)"}`
    - `{"selector": {"trashed": "…"}, "skip": 0, "use_index": "_design/by__filter_(trashed_true)"}`
  - `GET /data/io.cozy.contacts/trash` ×1 (404)
- **data io.cozy.contacts.accounts**
  - `POST /data/io.cozy.contacts.accounts/_all_docs` ×2 (404)
- **data io.cozy.contacts.groups**
  - `POST /data/io.cozy.contacts.groups/_find` ×4 (404)
    - `{"selector": {"$or": [{"trashed": {"$exists": "…"}}, {"trashed": "…"}]}, "skip": 0, "sort": [{"name": "asc"}], "use_index": "_design/by_name_filter_((trashed_$exists_false)_$or_(trashed_false))"}`
    - `{"selector": {"trashed": "…"}, "skip": 0, "use_index": "_design/by__filter_(trashed_true)"}`
- **data io.cozy.triggers**
  - `POST /data/io.cozy.triggers/_find` ×2 (200)
    - `{"selector": {"message.name": "…"}, "skip": 0, "use_index": "_design/by_message.name"}`
- **jobs**
  - `GET /jobs/triggers/:id` ×2 (200)
  - `POST /jobs/triggers/:id/launch` ×2 (201)
- **public**
  - `GET /public/avatar` ×2 (200)
- **realtime**
  - `WS /realtime/` ×17 (101)
    - `{"type": "io.cozy.ai.chat.conversations"}`
    - `{"type": "io.cozy.ai.chat.events"}`
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.contacts"}`
    - `{"type": "io.cozy.contacts.groups"}`
    - `{"type": "io.cozy.settings"}`
- **settings**
  - `GET /settings/context` ×4 (200)
  - `GET /settings/disk-usage` ×6 (200)
  - `GET /settings/instance` ×2 (200)

### drive

- **apps**
  - `GET /apps/` ×1 (200)
- **assets**
- **data io.cozy.banners**
  - `GET /data/io.cozy.banners/_all_docs` ×1 (404)
- **data io.cozy.files**
  - `GET /data/io.cozy.files/_all_docs` ×2 (200)
- **data io.cozy.files.settings**
  - `GET /data/io.cozy.files.settings/_normal_docs` ×1 (404)
- **files**
  - `GET /files/:id/thumbnails/:id/tiny` ×8 (200)
  - `POST /files/_find` ×6 (200)
    - `{"limit": 100, "selector": {"_id": {"$nin": ["…"]}, "dir_id": "…", "name": {"$gt": "…"}, "type": "…"}, "skip": 0, "sort": [{"dir_id": "asc"}, {"type": "asc"}, {"name": "asc"}], "use_index": "_design/by_dir_id_and_type_and_name_filter_(_id_$nin_(io.cozy.files.trash-dir))"}`
    - `{"limit": 50, "selector": {"dir_id": {"$nin": ["…"]}, "trashed": "…", "type": "…", "updated_at": {"$gt": "…"}}, "skip": 0, "sort": [{"updated_at": "desc"}], "use_index": "_design/by_updated_at_filter_(type_file)_and_(trashed_false)_and_(dir_id_$nin_(io.cozy.files.trash-dir))"}`
    - `{"selector": {"cozyMetadata.createdByApp": "…", "name": {"$gt": "…"}}, "skip": 0, "sort": [{"name": "desc"}], "use_index": "_design/by_name_filter_(cozyMetadata.createdByApp_nextcloud)"}`
    - `{"selector": {"cozyMetadata.favorite": "…", "driveId": {"$exists": "…"}, "name": {"$gt": "…"}, "path": {"$or": [{"$exists": "…"}, {"$regex": "…"}]}, "trashed": {"$or": [{"$exists": "…"}, {"$eq": "…"}]}}, "skip": 0, "sort": [{"name": "desc"}], "use_index": "_design/by_name_filter_(cozyMetadata.favorite_true)_and_(path_($exists_false)_$or_($regex_^(?!\\x2F\\.cozy_trash(\\x2F|$))))_and_(trashed_($exists_false)_$or_($eq_false))_and_(driveId_$exists_false)"}`
    - `{"selector": {"dir_id": "…", "referenced_by": {"$elemMatch": {"id": "…", "type": "…"}}, "type": "…"}, "skip": 0, "use_index": "_design/by_dir_id_and_type"}`
  - `GET /files/io.cozy.files.root-dir` ×1 (200)
  - `GET /files/metadata` ×1 (404)
- **permissions**
  - `GET /permissions/doctype/io.cozy.files/shared-by-link` ×1 (200)
- **public**
  - `GET /public/avatar` ×1 (200)
- **realtime**
  - `WS /realtime/` ×8 (101)
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.banners"}`
    - `{"type": "io.cozy.files"}`
    - `{"type": "io.cozy.files.thumbnails"}`
    - `{"type": "io.cozy.settings"}`
    - `{"type": "io.cozy.sharings"}`
- **settings**
  - `GET /settings/clients` ×1 (200)
  - `GET /settings/context` ×1 (200)
  - `GET /settings/disk-usage` ×1 (200)
  - `GET /settings/instance` ×1 (200)
- **sharings**
  - `GET /sharings/doctype/io.cozy.files` ×1 (200)
  - `GET /sharings/drives` ×2 (200)

### home

- **apps**
  - `GET /apps/` ×1 (200)
- **assets**
- **data io.cozy.accounts**
  - `GET /data/io.cozy.accounts/_normal_docs` ×1 (404)
- **data io.cozy.banners**
  - `GET /data/io.cozy.banners/_all_docs` ×1 (404)
- **data io.cozy.files**
  - `GET /data/io.cozy.files/_all_docs` ×2 (200)
- **data io.cozy.home.settings**
  - `GET /data/io.cozy.home.settings/_normal_docs` ×1 (200)
- **data io.cozy.jobs**
  - `POST /data/io.cozy.jobs/_find` ×2 (200)
    - `{"fields": 5, "selector": {"state": "…", "worker": {"$or": ["…", "…"]}}, "skip": 0, "sort": [{"started_at": "desc"}], "use_index": "_design/by_started_at_filter_(worker_$or_(konnector_client))_and_(state_running)"}`
- **data io.cozy.triggers**
  - `POST /data/io.cozy.triggers/_find` ×1 (200)
    - `{"limit": 1000, "selector": {"worker": {"$in": ["…", "…"]}}, "skip": 0, "use_index": "_design/by__filter_(worker_$in_(client_konnector))"}`
- **files**
  - `POST /files/_find` ×1 (200)
    - `{"selector": {"path": "…"}, "skip": 0, "use_index": "_design/by_path"}`
  - `POST /files/downloads` ×1 (404)
  - `GET /files/metadata` ×1 (404)
- **konnectors**
  - `GET /konnectors/` ×1 (200)
- **permissions**
  - `GET /permissions/doctype/io.cozy.files/shared-by-link` ×1 (200)
- **public**
  - `GET /public/avatar` ×1 (200)
- **realtime**
  - `WS /realtime/` ×8 (101)
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.banners"}`
    - `{"type": "io.cozy.files"}`
    - `{"type": "io.cozy.jobs"}`
    - `{"type": "io.cozy.konnectors"}`
    - `{"type": "io.cozy.settings"}`
    - `{"type": "io.cozy.sharings"}`
    - `{"type": "io.cozy.triggers"}`
- **registry**
  - `GET /registry` ×1 (200)
  - `GET /registry/maintenance` ×1 (200)
- **settings**
  - `GET /settings/context` ×1 (200)
  - `GET /settings/disk-usage` ×1 (200)
  - `GET /settings/instance` ×1 (200)
- **sharings**
  - `GET /sharings/doctype/io.cozy.files` ×1 (200)

### notes

- **apps**
  - `GET /apps/` ×4 (200)
- **assets**
- **data io.cozy.banners**
  - `GET /data/io.cozy.banners/_all_docs` ×4 (403)
- **data io.cozy.files**
  - `GET /data/io.cozy.files/_all_docs` ×8 (200)
- **files**
  - `GET /files/:id` ×4 (200)
  - `GET /files/metadata` ×4 (404)
- **notes**
  - `GET /notes` ×2 (200)
  - `POST /notes` ×1 (201)
  - `GET /notes/:id` ×2 (200)
  - `PATCH /notes/:id` ×15 (200)
  - `GET /notes/:id/open` ×2 (200)
  - `POST /notes/:id/sync` ×1 (-1)
- **permissions**
  - `GET /permissions/doctype/io.cozy.files/shared-by-link` ×4 (200)
- **public**
  - `GET /public/avatar` ×4 (200)
- **realtime**
  - `WS /realtime/` ×22 (101)
    - `{"id": ":id", "type": "io.cozy.files"}`
    - `{"id": ":id", "type": "io.cozy.notes.events"}`
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.banners"}`
    - `{"type": "io.cozy.files"}`
    - `{"type": "io.cozy.settings"}`
    - `{"type": "io.cozy.sharings"}`
- **settings**
  - `GET /settings/context` ×4 (200)
  - `GET /settings/disk-usage` ×4 (200)
  - `GET /settings/instance` ×4 (200)
- **sharings**
  - `GET /sharings/doctype/io.cozy.files` ×4 (200)
  - `GET /sharings/drives` ×2 (200)

### passwords

- **apps**
  - `GET /apps/` ×1 (200)
- **data io.cozy.settings**
  - `GET /data/io.cozy.settings/io.cozy.settings.bitwarden` ×4 (200)
- **files**
  - `POST /files/_find` ×1 (200)
    - `{"selector": {"path": "…"}, "skip": 0, "use_index": "_design/by_path"}`
- **public**
  - `GET /public/avatar` ×1 (200)
- **realtime**
  - `WS /realtime/` ×4 (101)
    - `{"type": "com.bitwarden.organizations"}`
    - `{"type": "io.cozy.apps"}`
- **settings**
  - `GET /settings/context` ×2 (200)
  - `GET /settings/disk-usage` ×3 (200)
  - `GET /settings/hint` ×4 (404)
  - `GET /settings/instance` ×2 (200)

### photos

- **apps**
  - `GET /apps/` ×2 (200)
- **assets**
- **data io.cozy.photos.albums**
  - `POST /data/io.cozy.photos.albums/_find` ×1 (404)
    - `{"selector": {"auto": {"$exists": "…"}, "created_at": {"$gt": "…"}}, "skip": 0, "sort": [{"created_at": "desc"}], "use_index": "_design/by_created_at_filter_(auto_$exists_false)"}`
- **files**
  - `GET /files/:id/thumbnails/:id/small` ×5 (200)
  - `POST /files/_find` ×1 (200)
    - `{"fields": 10, "selector": {"class": "…", "metadata.datetime": {"$gt": "…"}, "trashed": "…"}, "skip": 0, "sort": [{"class": "desc"}, {"metadata.datetime": "desc"}], "use_index": "_design/by_class_and_metadata.datetime_filter_(trashed_false)"}`
- **permissions**
  - `GET /permissions/doctype/io.cozy.photos.albums/shared-by-link` ×1 (200)
- **public**
  - `GET /public/avatar` ×1 (200)
- **realtime**
  - `WS /realtime/` ×5 (101)
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.files.thumbnails"}`
    - `{"type": "io.cozy.settings"}`
    - `{"type": "io.cozy.sharings"}`
- **settings**
  - `GET /settings/clients` ×1 (200)
  - `GET /settings/context` ×2 (200)
  - `GET /settings/disk-usage` ×3 (200)
  - `GET /settings/instance` ×1 (200)
- **sharings**
  - `GET /sharings/doctype/io.cozy.photos.albums` ×1 (200)

### settings

- **apps**
  - `GET /apps/` ×1 (200)
- **assets**
- **data io.cozy.banners**
  - `GET /data/io.cozy.banners/_all_docs` ×1 (404)
- **data io.cozy.home.settings**
  - `GET /data/io.cozy.home.settings/_normal_docs` ×1 (200)
- **data io.cozy.sessions.logins**
  - `GET /data/io.cozy.sessions.logins/_all_docs` ×1 (200)
- **data io.cozy.settings**
  - `GET /data/io.cozy.settings/io.cozy.settings.bitwarden` ×1 (200)
- **files**
  - `GET /files/metadata` ×1 (404)
- **konnectors**
  - `GET /konnectors/` ×1 (200)
- **public**
  - `GET /public/avatar` ×2 (200)
- **realtime**
  - `WS /realtime/` ×4 (101)
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.banners"}`
    - `{"type": "io.cozy.oauth.clients"}`
    - `{"type": "io.cozy.settings"}`
- **settings**
  - `GET /settings/clients` ×1 (200)
  - `GET /settings/context` ×1 (200)
  - `GET /settings/disk-usage` ×1 (200)
  - `GET /settings/instance` ×2 (200)
  - `GET /settings/sessions` ×1 (200)

### store

- **apps**
  - `GET /apps/` ×2 (200)
- **assets**
- **files**
  - `POST /files/_find` ×3 (200,500)
    - `{"selector": {"class": "…", "dir_id": {"$in": []}}, "skip": 0, "use_index": "_design/by_class_and_dir_id"}`
    - `{"selector": {"path": {"$in": ["…"]}}, "skip": 0, "use_index": "_design/by_path"}`
- **konnectors**
  - `GET /konnectors/` ×1 (200)
- **public**
  - `GET /public/avatar` ×1 (200)
- **realtime**
  - `WS /realtime/` ×7 (101)
    - `{"type": "io.cozy.ai.chat.conversations"}`
    - `{"type": "io.cozy.ai.chat.events"}`
    - `{"type": "io.cozy.apps"}`
    - `{"type": "io.cozy.files"}`
    - `{"type": "io.cozy.konnectors"}`
    - `{"type": "io.cozy.settings"}`
- **registry**
  - `GET /registry` ×1 (200)
- **settings**
  - `GET /settings/context` ×3 (200)
  - `GET /settings/disk-usage` ×3 (200)
  - `GET /settings/instance` ×1 (200)
