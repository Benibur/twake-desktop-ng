# Spécification — Applications Twake hors ligne (doctypes servis depuis la base locale)

_Version 0.1 — 2026-12-23 — Statut : proposé (à valider par Ben au début du chantier « apps-hors-ligne »). Prolonge l'ADR 018 (applications en fenêtres, interception) et la piste « Applications Twake en local » de `todo.md`._

## 1. But

Les applications Twake de la stack Cozy qui passent par `/data` (Contacts, Paramètres, puis les autres) doivent rester **utilisables hors ligne** dans leurs fenêtres de Twake Desktop NG, **sans modifier ces applications** : lecture complète de leurs données, et **écritures** gardées en local puis envoyées au retour du réseau, avec une gestion des conflits. Aujourd'hui, seules Drive (lecture et écritures, par le service de synchro) et l'Accueil (lecture seule, copies gardées) le sont ; les autres affichent « a besoin du réseau ».

## 2. Ce qui existe déjà

- **Interception** des requêtes de chaque fenêtre d'application (`protocol.handle('https')` sur la partition `persist:twake-apps`), copies gardées des réponses (`app/src/apps/`, `KeptApp`), bandeau Twake Desktop NG, rechargement au retour du réseau.
- **Miroir générique de doctypes** dans le service (`core/crates/twake-core/src/mirror.rs`, tables `mirror_docs` / `mirror_state`) : source « flux des changements avec position gardée » (`/data/:doctype/_changes`) ou « route de liste comparée par révision » ; utilisé aujourd'hui pour `io.cozy.sharings` seulement.
- **Jeton de l'appareil à portée complète** (`*`, ADR 025) : il peut lire tous les doctypes non réservés.
- **Préchargement** des fichiers d'une application (Drive, Accueil) depuis le registre, pour un premier démarrage hors ligne.

## 3. Ce qu'offre cozy-stack (sans le modifier)

- **API de données** `/data/:doctype/…` : `GET :id`, `_all_docs`, `_find` (requêtes Mango), `_normal_docs`, création et modification avec révisions, `_changes`.
- **Routes de réplication CouchDB** (`web/data/replication.go`) : `_changes`, `_bulk_get`, `_bulk_docs`, `_revs_diff`, `_local` (points de reprise) — celles qu'utilise PouchDB. Elles permettent une réplication **fidèle** (révisions, conflits CouchDB) dans les deux sens.
- **Doctypes réservés** (`model/permission/doctype.go`) : illisibles par l'API de données quel que soit le jeton (`io.cozy.sharings`, `io.cozy.permissions`, `io.cozy.oauth.clients`, `io.cozy.sessions`, `io.cozy.notes.*`…) : à servir par leurs routes dédiées (comme les partages) ou à laisser en ligne seulement.
- Hors données : `/files` (déjà couvert par le service pour Drive), `/settings`, `/apps`, `/jobs`, `/realtime`, `/notes` (Notes passe en partie par des routes dédiées), routes propres à chaque application.

## 4. Proposition d'architecture

- **Réplication par doctype dans le service** : pour chaque doctype utilisé par une application installée (lu dans son manifeste : `permissions`), le service tient une **réplique locale** par le protocole de réplication CouchDB (pull `_changes` + `_bulk_get`, push `_revs_diff` + `_bulk_docs` avec `new_edits=false`), révisions et arbre de révisions compris, points de reprise dans `_local`. Stockage : extension du miroir (`mirror_docs`), ou base SQLite à part par doctype si le volume l'exige.
- **Serveur de données local dans la couche d'interception** : hors ligne (ou toujours, en lecture, si c'est plus rapide et cohérent), les requêtes `/data/:doctype/…` des fenêtres sont servies depuis la réplique : `GET`, `_all_docs`, `_normal_docs`, **`_find` (sous-ensemble Mango** : sélecteurs `$eq`, `$gt`, `$in`, `$exists`, `$or`, `$and`, tri, `limit`, `skip`, `fields`, `use_index` ignoré), `_changes`.
- **Écritures hors ligne** : appliquées à la réplique avec une nouvelle révision locale, mises en file, envoyées par la réplication au retour du réseau ; les **conflits CouchDB** (deux révisions concurrentes) sont gardés comme dans CouchDB (révision gagnante déterministe + `_conflicts`) ; l'application voit la gagnante ; une alerte signale les conflits (résolution manuelle dans une vue simple, ou règle par doctype).
- **Hors du périmètre de la réplique** : `/settings`, `/apps`, `/jobs`, routes dédiées → copies gardées en lecture seule (comme l'Accueil) ; écritures refusées avec « disponible au retour du réseau ».
- **Fichiers** (`/files`) : déjà servis par le service de synchro (comme pour Drive) ; une application qui lit des fichiers (Photos) en profite.
- **Préchargement** des fichiers de chaque application installée (mécanisme existant de Drive/Accueil), et premier remplissage des répliques en tâche de fond (borné en volume).
- **Alternative écartée a priori** : injecter `cozy-pouch-link` (PouchDB) dans les pages comme le fait l'application mobile Twake : cela modifierait les applications ou leur exécution, et dupliquerait les données dans chaque page ; à réexaminer si la réplique côté service s'avère trop coûteuse.

## 5. Exigences

- **Aucune modification** des applications ni de cozy-stack.
- **Rien n'est perdu** : une écriture hors ligne part au retour du réseau ou devient un conflit visible ; jamais d'écrasement silencieux.
- **Sécurité** : la réplique ne contient que ce que le jeton de l'appareil peut lire ; une fenêtre d'application ne voit que les doctypes **autorisés par son manifeste** (contrôle dans la couche d'interception, comme le ferait la stack) ; données au repos dans le dossier de l'utilisateur (mode 700), chiffrées plus tard avec le reste (orientation E2E, `chiffrement-e2e-perso.md` § 12).
- **Volume** : bornes par doctype (nombre de documents, taille), priorités (doctypes des applications ouvertes récemment).
- **Temps réel** : au retour du réseau, rechargement de la fenêtre (comme Drive) ; en ligne, la réplique suit `/realtime`.

## 6. Tests (domaine « apps hors ligne » à ajouter au catalogue)

Par application installée sur une instance de test dédiée (`apps` : Notes, Contacts, Photos, Paramètres au minimum) : ouverture hors ligne à froid, lecture, recherche (`_find`), création, modification, suppression hors ligne, retour du réseau (serveur à jour, révisions correctes), conflit (modification concurrente depuis un autre client), doctype réservé (repli lecture seule), contrôle des permissions du manifeste. Unitaires : sous-ensemble Mango, arbre de révisions, file d'envoi.

## 7. Étapes proposées

1. Inventaire : applications Twake courantes, leurs doctypes (manifestes) et les requêtes qu'elles font réellement (captures de trafic en ligne) ; doctypes réservés ou routes dédiées par application. **Fait le 2026-12-23** : `docs/analyses/applications-hors-ligne-inventaire.md` (constats qui modifient les § 4 et § 8 : questions Q1-Q9 de `docs/points/apps-hors-ligne.md`).
2. Réplique en lecture (pull) + serveur local `/data` en lecture + `_find` ; première application complète en lecture seule : Contacts.
3. Écritures hors ligne (envoi par les routes normales, révisions, conflits) pour Contacts ; puis Paramètres.
4. Généralisation à toutes les applications installées, permissions du manifeste, bornes, Windows.

## 8. Questions pour Ben (à reprendre dans `docs/points/apps-hors-ligne.md`)

**Tranchées le 2026-12-23** (ADR 033) : Contacts puis Paramètres ; Notes et Photos (bientôt dépréciées), Pass (refonte en cours) et les coquilles de services externes hors périmètre ; réplique fidèle en lecture, envoi par les routes normales (`PUT`/`DELETE` avec `_rev`, jamais `_bulk_docs new_edits=false`) ; conflits par fusion à trois puis conflit visible ; bornes par doctype larges. Q5 reste ouverte. Le § 4 (envoi en `_bulk_docs new_edits=false`) est remplacé par l'ADR 033.

- **Q1** Applications prioritaires ? (proposé : Contacts, Notes, Paramètres, Photos)
- **Q2** Réplication **fidèle CouchDB** (révisions et conflits gardés, comme PouchDB) plutôt qu'une simple copie du dernier état ? (oui)
- **Q3** Conflits sur les données d'applications : la révision gagnante s'applique et un conflit est signalé, avec une vue simple pour choisir ? (oui)
- **Q4** Réplique **toujours active** (toutes les applications installées), ou seulement pour celles ouvertes au moins une fois ? (celles ouvertes au moins une fois, plus les prioritaires)
- **Q5** En ligne, servir aussi les **lectures** depuis la réplique (plus rapide) ? (non en v1 : en ligne, la stack fait foi)
