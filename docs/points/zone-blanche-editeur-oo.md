# Point d'étape — chantier « zone-blanche-editeur-oo »

_Fichier de décisions entre Ben et la session du chantier « zone-blanche-editeur-oo » (créé le 2026-12-30). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : `3da5b500-65c8-4956-b395-a3163406d469`_

## Objet du chantier

- Supprimer la bande blanche vide entre la barre de titre et la zone d'édition de la fenêtre de l'éditeur Office (`app/src/office/web/editor.css`).

## État

- Cause : `#banner { display: flex }` l'emportait sur la règle du navigateur `[hidden] { display: none }`, donc le bandeau masqué gardait 19 px (marges + bordure) vides. Correctif : `[hidden] { display: none !important; }` dans `editor.css`.
- Vérifié : mesure en Chromium headless avec la feuille de style, bandeau masqué 19 px avant, 0 px après ; l'éditeur commence juste sous la barre (39 px). Pas encore revu dans l'application réelle.
- Aucune question ouverte.
