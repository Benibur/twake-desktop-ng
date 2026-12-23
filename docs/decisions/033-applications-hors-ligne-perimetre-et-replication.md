# 033 — Applications hors ligne : périmètre, réplique fidèle en lecture, envoi par les routes normales

_Date : 2026-12-23 — Statut : **décisions de Ben** (`docs/points/apps-hors-ligne.md`, Q1 à Q4 et Q6 à Q9, 2026-12-23). Q5 (lectures en ligne depuis la réplique) reste ouverte. Précise la spécification `docs/specs/applications-hors-ligne.md` après l'inventaire `docs/analyses/applications-hors-ligne-inventaire.md`._

## Contexte

L'inventaire de l'étape 1 a montré que Notes passe par `/notes` (steps ProseMirror) et pas par `/data`, que Photos dépend des métadonnées des fichiers, que huit applications sont des coquilles de services externes, et que la stack cache les conflits CouchDB aux applications : un envoi en `_bulk_docs new_edits=false` peut écraser sans bruit une modification faite en ligne.

## Décision

- **Périmètre (Q1, Q6 à Q9)** : Contacts d'abord (lecture à l'étape 2, écriture à l'étape 3), puis Paramètres. **Notes et Photos sont hors périmètre** : elles seront bientôt dépréciées (rien sur l'édition hors ligne de Notes, rien sur les métadonnées photo dans le service de synchro). **Pass** est hors périmètre (refonte en cours). Les **coquilles** de services externes (Mail, Chat, Agenda, Visio, LinShare, Contacts NG…) gardent leur comportement actuel (« a besoin du réseau »).
- **Réplique fidèle en lecture (Q2)** : tirée par `/data/:doctype/_changes` + `_bulk_get`, révisions gardées, pour savoir de quelle révision part chaque écriture locale.
- **Envoi par les routes normales (Q2)** : `PUT /data/:doctype/:id` avec `_rev`, `DELETE ?rev=`, création à identifiant fixe par `PUT` sans `_rev`. Jamais `_bulk_docs new_edits=false` : un document modifié entre-temps sur le serveur répond 409 et le conflit est traité chez nous, au lieu de devenir une branche CouchDB cachée.
- **Conflits (Q3)** : sur un 409, fusion à trois champ par champ quand les deux côtés ont modifié des champs différents ; sinon la version du serveur reste en place et la version locale devient un **conflit visible** (notification, vue « garder la mienne / garder celle du serveur ») ; une modification l'emporte sur une suppression concurrente. Pas de règle propre à un doctype en v1.
- **Étendue de la réplique (Q4)** : applications ouvertes au moins une fois, plus les prioritaires (Contacts dès l'installation) ; seuls les doctypes réellement lus (vus en ligne) sont répliqués. Les **bornes par doctype sont larges** (le service tourne sur un ordinateur portable bien doté) : elles protègent des cas extrêmes, pas du cas courant.

## Options écartées

- `_bulk_docs new_edits=false` pour l'envoi (réplication PouchDB classique) : conflits invisibles pour les applications, gagnante choisie par la règle de CouchDB sans regarder qui a écrit en dernier (vérifié le 2026-12-23).
- Copie du seul dernier état sans révisions : impossible de détecter qu'un document a changé sur le serveur pendant l'absence de réseau.
- Réplique de tous les doctypes du manifeste : l'Accueil en déclare plus de 25, la plupart jamais lus.

## Conséquences

- Étape 2 : réplique en lecture et serveur `/data` local pour Contacts ; étape 3 : écritures et conflits pour Contacts ; puis Paramètres (copies gardées de `/settings`, comme l'Accueil).
- La spécification (§ 1, § 7) est mise à jour : Notes et Photos n'en font plus partie.
