# Point d'étape — chantier « index-plein-texte »

_Fichier de décisions entre Ben et la session du chantier « index-plein-texte » (créé le 2026-12-23). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Spécification : `specs/index-plein-texte.md` (v0.1) ; décisions déjà prises : P14-P18 « ok » (`points/session-principale-2026-12.md` § 2.3 et § 4) et orientation « tout chiffré de bout en bout » (§ 9 de la spécification).
- Ce que tu as décidé : texte gardé après éviction du cache, avec plafond (P14) ; tout le cache indexé (P15) ; pas de recherche du système GNOME en v1 (P16) ; fichiers du coffre dans un index chiffré (P17) ; OCR plus tard, en option téléchargeable (P18) ; index calculé seulement sur le poste, jamais envoyé en clair (§ 9).
- Étape 1 (ce chantier, d'abord) : comparatif tantivy / SQLite FTS5 et choix ; index des noms et du texte (texte brut, code, Markdown, HTML, CSV, PDF, docx/xlsx/pptx, odt/ods/odp, rtf, eml) ; extraction dans un processus séparé et borné ; méthodes RPC `search.query`, `search.status`, `search.reindex` ; recherche dans le contenu depuis le lanceur.
- Étape 2 : fenêtre Drive hors ligne (réponses locales à `/files/search`), fusion avec la recherche du serveur, Windows (`twake-vfs`).

## 2. Ce qui a été fait

- 2026-12-23 : chantier ouvert (worktree, branche `stream/index-plein-texte`, PR en brouillon).

## 3. Questions pour Ben

_(pas encore de question : elles viendront avec le résultat du comparatif des moteurs)_
