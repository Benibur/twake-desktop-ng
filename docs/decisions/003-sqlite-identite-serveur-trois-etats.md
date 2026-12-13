# 003 — SQLite, identité par identifiant serveur, modèle à trois états

_Date : 2026-12-13 — Statut : proposé (dossier d'architecture v0.2, § 3.5 et § 4) — revu le 2026-12-13 après la question sur CouchDB_

## Contexte
La base locale doit garder l'arborescence consultable hors ligne, la file des opérations en attente
et l'état du cache. Le moteur doit détecter les conflits sans perte. cozy-desktop indexe ses
métadonnées par chemin (PouchDB), ce qui complique les déplacements.

## Options
- **A. SQLite** avec la sémantique de révisions de CouchDB : `last_seq` par flux, `_rev` serveur par
  élément, compteur de changements local `local_seq`.
- **B. PouchDB**, en reprenant le moteur de cozy-desktop. Celui-ci lit lui aussi `/files/_changes` (il
  ne réplique pas au sens CouchDB), indexe par chemin, et consomme le flux de changements local de
  PouchDB comme file d'opérations.

## Décision proposée
- **Option A : SQLite** (WAL), un fichier par compte. Le mécanisme de révisions est côté serveur et
  sert tel quel. PouchDB imposerait JavaScript partout, y compris derrière l'extension macOS (processus
  Node permanent), et garderait l'indexation par chemin.
- Chaque élément est identifié par son **identifiant serveur**. Le chemin n'est qu'un attribut calculé.
- Trois états par élément : **base** (dernier état synchronisé), **local**, **distant**. Un planificateur
  produit des opérations idempotentes, journalisées dans `ops` (la file hors ligne), puis un exécuteur
  les applique.
- Jamais de suppression définitive. Un conflit crée immédiatement une copie « (conflit <prénom> date) ».

## Conséquences
- Pour le Drive hors ligne (PWA), le service pourra exposer en local, en lecture seule, le
  sous-ensemble du protocole de réplication de la plateforme (`_changes`, `_bulk_get`, `_revs_diff`…),
  pour que cozy-client réplique depuis le poste (à valider).
- Les déplacements et renommages sont simples et sûrs.
- Le rejeu après une coupure ou un plantage est fiable.
- Il faut gérer des identifiants temporaires pour les éléments créés hors ligne.
