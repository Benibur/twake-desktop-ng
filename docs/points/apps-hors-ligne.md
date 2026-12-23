# Point d'étape — chantier « apps-hors-ligne »

_Fichier de décisions entre Ben et la session du chantier « apps-hors-ligne » (créé le 2026-12-23). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Rendre les applications Twake de la stack (Contacts, Notes, Photos, Paramètres…) utilisables hors ligne dans leurs fenêtres de Twake Desktop NG, sans les modifier : lecture complète, écritures gardées puis envoyées au retour du réseau, conflits visibles, jamais d'écrasement silencieux.
- Spécification : `docs/specs/applications-hors-ligne.md` (étapes § 7 : inventaire, réplique en lecture et serveur `/data` local, écritures et conflits, généralisation).
- Espace de test du chantier : `apps` (`bin/stack reset apps` : Drive, Paramètres, Accueil, Store, Notes, Contacts, Photos, Pass, arborescence « small »). Les espaces des autres chantiers ne sont pas touchés.

## 2. Ce qui a été fait

- **Étape 1 (inventaire), 2026-12-23** : `docs/analyses/applications-hors-ligne-inventaire.md`. Manifestes des 19 applications web du registre ; captures du trafic réel de 8 applications sur l'espace `apps` (ouverture, création, favori, modification, suppression de contact ; création, saisie et réouverture de note ; Photos, Paramètres, Pass, Store, Accueil, Drive) avec `tests/stack/apps-traffic.mjs` (jetons masqués) et `tests/stack/apps-traffic-summary.py` ; essais des routes de réplication de cozy-stack avec un jeton OAuth.
- **Constats qui changent la spécification** : (1) Notes ne passe pas par `/data` mais par `/notes` (steps ProseMirror versionnés) : la réplique par doctype ne suffit pas à l'éditer hors ligne ; (2) la stack cache les conflits CouchDB aux applications et choisit la gagnante elle-même : envoyer les écritures en `_bulk_docs new_edits=false` peut écraser sans bruit une modification faite en ligne ; (3) le serveur local doit reproduire les 404 (doctype jamais écrit) et 403 (hors manifeste) de la stack ; (4) Contacts lance un service (`/jobs/triggers/:id/launch`) à chaque ouverture ; (5) Photos a besoin des métadonnées des fichiers (`metadata.datetime`) que le service de synchro ne garde pas ; (6) huit applications sont des coquilles de services externes (Mail, Chat, Agenda, Visio…).
- **Vérifié** : routes `_changes` (`style=all_docs`), `_bulk_get`, `_revs_diff`, `_bulk_docs new_edits=false`, `_local` avec un jeton OAuth ; conflit créé puis observé (invisible par `GET ?conflicts=true`), suppression de la gagnante qui fait revenir la perdante ; documents de test supprimés ensuite.
- **Non vérifié** : Pass au-delà de l'écran d'accueil (la mise en service du coffre impose de changer le mot de passe de l'espace) ; création d'album dans Photos ; applications absentes du registre public (Banques, Mes papiers).
- **Fusion, 2026-12-23** : PR #7 fusionnée dans `main` (CI verte, 7 tâches ; `bin/test fast` vert en local). Branche `stream/apps-hors-ligne` remise au niveau de `main` ; le chantier continue dans le même worktree (pas de `bin/stream done`).
- **Pour reprendre** : session suivante dans `~/dev/twake-desktop-wt/apps-hors-ligne` ; relire ce fichier, l'inventaire et la spécification. Captures brutes non gardées (dans `/tmp`) : les refaire avec `node tests/stack/apps-traffic.mjs apps /tmp/<dossier> [app…]` puis `python3 tests/stack/apps-traffic-summary.py /tmp/<dossier> --md`. Jeton de test : `bin/stack token apps <doctype>`. Prochaine étape (§ 7 étape 2) : réplique en lecture et serveur `/data` local pour Contacts, une fois Q1, Q2, Q4 et Q5 tranchées ; s'appuyer sur `app/src/apps/mango.ts` (sous-ensemble Mango existant), `app/src/apps/app-offline.ts` (copies gardées) et `core/crates/twake-core/src/mirror.rs` (miroir de doctypes). Ben répond aux questions dans ce fichier, depuis la session du worktree.

## 3. Questions pour Ben

- **Q1** — Applications prioritaires ? (spécification : Contacts, Notes, Paramètres, Photos)
  - *Recommandation* : ordre **Contacts** (étape 2 en lecture, étape 3 en écriture : tout passe par `/data`, cas d'école), puis **Paramètres** et **Notes en lecture seule** par copies gardées (mécanisme de l'Accueil, peu de travail), puis **Photos** (lecture : dépend de Q9). Écriture de Notes : voir Q6 ; Pass : voir Q7.
  - <u>**Réponse**</u> :
- **Q2** — Réplication **fidèle CouchDB** (révisions et conflits gardés, comme PouchDB) plutôt qu'une simple copie du dernier état ?
  - *Recommandation* : **oui pour la lecture, pas pour l'envoi**. Réplique tirée par `_changes` + `_bulk_get` avec les révisions (on sait toujours de quelle révision part une écriture locale). Envoi des écritures hors ligne par les routes normales (`PUT /data/:doctype/:id` avec `_rev`, `DELETE ?rev=`, création à identifiant fixe par `PUT` sans `_rev`) : la stack répond **409** si le document a changé entre-temps, et le conflit est détecté chez nous avant d'exister côté serveur. Avec `_bulk_docs new_edits=false`, le conflit deviendrait une branche cachée qu'aucune application ne voit, la gagnante étant choisie par la règle de CouchDB (la plus grande révision) sans regarder qui a écrit en dernier (vérifié le 2026-12-23).
  - <u>**Réponse**</u> :
- **Q3** — Conflits sur les données d'applications : la révision gagnante s'applique et un conflit est signalé, avec une vue simple pour choisir ?
  - *Recommandation* : sur un 409 au retour du réseau, **fusion automatique champ par champ** quand les deux côtés ont modifié des champs différents (on a la révision de départ : fusion à trois) ; sinon la version du serveur reste en place, la version locale est gardée comme **conflit visible** (notification + vue simple « garder la mienne / garder celle du serveur », comme les conflits de fichiers) ; une modification l'emporte toujours sur une suppression concurrente (rien n'est perdu). Pas de règle propre à chaque doctype en v1.
  - <u>**Réponse**</u> :
- **Q4** — Réplique **toujours active** (toutes les applications installées), ou seulement pour celles ouvertes au moins une fois ?
  - *Recommandation* : comme la spécification : **les applications ouvertes au moins une fois, plus les prioritaires** (Contacts dès l'installation), avec bornes par doctype (nombre de documents, taille) ; seuls les doctypes du manifeste réellement lus (vus en ligne) sont répliqués, pas toute la liste `permissions` (l'Accueil en déclare plus de 25).
  - <u>**Réponse**</u> :
- **Q5** — En ligne, servir aussi les **lectures** depuis la réplique (plus rapide) ?
  - *Recommandation* : **non en v1** : en ligne, la stack fait foi ; la réplique ne sert que hors ligne (et pour préparer le hors ligne).
  - <u>**Réponse**</u> :
- **Q6** — (nouvelle) Notes : l'édition passe par `/notes` (envoi de « steps » ProseMirror avec numéro de version, 409 si un autre client a écrit). L'émuler hors ligne veut dire garder les steps locaux, les rejouer au retour du réseau et les rebaser si la note a changé. On le fait dans ce chantier ?
  - *Recommandation* : **non dans un premier temps** : Notes **en lecture seule hors ligne** (copies gardées de `/notes`, `/notes/:id/open`, contenu), écriture refusée avec « disponible au retour du réseau » ; l'édition hors ligne devient une étape à part, après Contacts, avec sa propre étude (risque de perte si mal fait).
  - <u>**Réponse**</u> :
- **Q7** — (nouvelle) Pass (coffre Bitwarden, données chiffrées côté client, route `/bitwarden/api/*`) : hors ligne dans ce chantier ?
  - *Recommandation* : **hors de ce chantier**. Touche aux secrets (relecture de Ben obligatoire), et je n'ai pas pu activer le coffre sur l'espace de test sans changer son mot de passe. Piste pour plus tard : copie gardée de la synchro chiffrée (`/bitwarden/api/sync`) en lecture seule, comme les clients Bitwarden officiels. D'ici là, « a besoin du réseau ».
  - <u>**Réponse**</u> :
- **Q8** — (nouvelle) Les coquilles (Mail, Mail NG, Chat, Chat NG, Agenda, Visio, LinShare, Contacts NG) enveloppent un service externe : hors périmètre ?
  - *Recommandation* : **oui, hors périmètre** : leur hors-ligne dépend de leur propre serveur ; elles gardent le comportement actuel (fenêtre, « a besoin du réseau »).
  - <u>**Réponse**</u> :
- **Q9** — (nouvelle) Photos trie par date de prise de vue (`metadata.datetime`), que le service de synchro ne garde pas. Deux voies : (a) répliquer `io.cozy.files` par `/data/io.cozy.files/_changes` dans la réplique générique ; (b) ajouter ces métadonnées au service de synchro et lui faire évaluer les `_find` de `/files`.
  - *Recommandation* : **(b)** : le service reste la seule source pour les fichiers (une photo déplacée hors ligne dans l'explorateur doit se voir partout) ; (a) créerait deux vérités divergentes hors ligne et doublerait le volume sur les gros espaces (100 000 éléments).
  - <u>**Réponse**</u> :
