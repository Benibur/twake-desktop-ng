# 003 — SQLite, identité par identifiant serveur, modèle à trois états

_Date : 2026-12-13 — Statut : proposé (dossier d'architecture v0.1, § 3.5 et § 4)_

## Contexte
La base locale doit garder l'arborescence consultable hors ligne, la file des opérations en attente
et l'état du cache. Le moteur doit détecter les conflits sans perte. cozy-desktop indexe ses
métadonnées par chemin (PouchDB), ce qui complique les déplacements.

## Décision proposée
- **SQLite** (WAL), un fichier par compte.
- Chaque élément est identifié par son **identifiant serveur**. Le chemin n'est qu'un attribut calculé.
- Trois états par élément : **base** (dernier état synchronisé), **local**, **distant**. Un planificateur
  produit des opérations idempotentes, journalisées dans `ops` (la file hors ligne), puis un exécuteur
  les applique.
- Jamais de suppression définitive. Un conflit crée immédiatement une copie « (conflit <prénom> date) ».

## Conséquences
- Les déplacements et renommages sont simples et sûrs.
- Le rejeu après une coupure ou un plantage est fiable.
- Il faut gérer des identifiants temporaires pour les éléments créés hors ligne.
