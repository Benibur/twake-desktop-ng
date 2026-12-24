# 033 — Fichiers du coffre : pas d'index chiffré, indexation sur option, index en clair

_Date : 2026-12-24 — Statut : **accepté** (Ben, réponse à Q9 de `points/index-plein-texte.md`). Chantiers `index-plein-texte` et `coffre-chiffre` ; remplace la piste « second index chiffré » (exigence S3 de `specs/index-plein-texte.md`, décision P17 de la session principale)._

## Contexte

La spécification prévoyait d'indexer les fichiers du coffre chiffré dans un **second index tantivy chiffré** avec une clé tirée de celle du coffre, ouvert seulement coffre déverrouillé, fusionné à la recherche avec l'index principal (Q3, puis Q9). Le coffre n'existe pas encore (chantier « coffre-chiffre »).

## Décision

- **Pas d'index chiffré sur l'ordinateur.** Un seul index, en clair dans le dossier de données (mode 700), comme le cache des contenus.
- **Option « Indexer les fichiers du coffre »**, désactivée par défaut. En l'activant, l'utilisateur est prévenu que le texte de ses fichiers chiffrés sera **lisible en clair dans l'index de son ordinateur** (même protection que le reste du disque : session, chiffrement du disque). Option désactivée : aucun fichier du coffre n'est indexé ; la désactiver retire de l'index ceux qui y étaient.
- Les fichiers du coffre ne sont lus pour l'indexation que coffre déverrouillé (leur contenu en clair n'existe pas autrement) ; leurs entrées restent dans l'index quand le coffre se verrouille (c'est le sens de l'avertissement).
- À faire avec le coffre (chantier « coffre-chiffre ») : le réglage, l'avertissement, la source des contenus déchiffrés pour l'indexeur (`indexer::Contents`, déjà enfichable).

## Pourquoi

- Un index chiffré complique beaucoup (deux index, deux cycles de vie de clé, fusion des résultats, index du coffre chargé en mémoire) pour une protection limitée : sur l'ordinateur, les fichiers déchiffrés et le cache sont de toute façon accessibles à la session.
- Il tirerait l'architecture vers des données dérivées gardées chiffrées côté poste, alors que la direction retenue (tout chiffré de bout en bout, `specs/chiffrement-e2e-perso.md` § 12) fait du poste l'endroit où les données sont en clair et le serveur celui où tout est chiffré.
- Le choix laissé à l'utilisateur, avec un avertissement clair, couvre les deux cas : chercher dans ses fichiers chiffrés, ou ne rien laisser de leur texte sur le disque.
