# 028 — Index local plein texte : moteur tantivy

_Date : 2026-12-23 — Statut : **décision de Ben** (réponse à P14-P18, `points/session-principale-2026-12.md` § 4 : « Ok pour le moment » sur tantivy, sous réserve du comparatif avec SQLite FTS5 prévu en début de chantier) ; comparatif fait le 2026-12-23, il confirme le choix. Chantier `index-plein-texte`, spécification `specs/index-plein-texte.md` § 5._

## Contexte

La spécification prévoyait un petit prototype comparatif avant de choisir entre **tantivy** (bibliothèque Rust du type Lucene, Apache-2.0, intégrée au service) et **SQLite FTS5** (déjà présent dans le service par rusqlite). Prototype : `prototypes/index-engines/` (jetable, hors CI).

Corpus synthétique : documents faits de paragraphes consécutifs des documentations françaises de ce dépôt et anglaises de cozy-stack (taille log-uniforme de 300 o à 30 Ko), environ 30 % en français. Serveur partagé, 16 cœurs, conteneur `tdesk-rust:22.04`, mode release. Même chaîne d'analyse pour les deux moteurs : mots, minuscules, **accents pliés puis racinisation** (Snowball français ou anglais selon la langue détectée du document). FTS5 n'a pas de racinisation française : le texte y est entré déjà analysé (table sans contenu), avec le texte d'origine compressé (zstd) à côté pour fabriquer les extraits.

## Mesures

- **Qualité** (13 cas : pluriels et conjugaisons, accents et majuscules dans un sens ou l'autre, expression exacte et ordre des mots, préfixe, anglais) : les deux moteurs trouvent exactement ce qu'il faut, une fois les accents pliés **avant** la racinisation (dans l'autre ordre, « electricite » tapé sans accent ne trouvait pas « électricité »).
- **20 000 documents, 137 Mo de texte** : construction tantivy 3,4 s, FTS5 14,4 s ; requêtes (20 premiers résultats avec extraits surlignés) p50 / p95 : tantivy 4,5 / 13 ms, FTS5 14 / 25 ms.
- **100 000 documents, 691 Mo de texte** : construction tantivy 17,5 s (40 Mo/s), FTS5 77 s (9 Mo/s) ; requêtes p50 / p95 : tantivy **11 / 27 ms**, FTS5 35 / 59 ms (exigence P1 : < 150 ms).
- **Taille, rapportée au texte extrait** : tantivy sans le texte stocké **26 %** ; avec le texte stocké compressé (zstd) 61 % ; FTS5 avec son texte compressé 73 %. Le texte stocké sert aux extraits (voir la question Q1 de `points/index-plein-texte.md`). Le corpus synthétique répète ses paragraphes : la compression y est sans doute plus favorable que sur de vrais fichiers ; à remesurer sur l'instance `large`.

## Décision

- Moteur : **tantivy 0.27** (fonction `zstd-compression`), dans une nouvelle crate `twake-index` du cœur Rust, partagée par le service Linux et le service Windows.
- Analyse : un champ par langue (français, anglais), chaque document indexé dans le champ de sa langue détectée ; requête cherchée dans les deux champs ; accents pliés avant la racinisation ; préfixe du dernier mot par une requête sur le dictionnaire des termes.
- L'index ne contient que **identifiant du fichier → texte** : noms, chemins, états et droits sont lus dans la base du service au moment de la requête (renommage et déplacement sans réindexation, F2).

## Pourquoi pas FTS5

- 2 à 3 fois plus lent à la requête, 4 fois plus lent à indexer, et plus gros une fois le texte des extraits ajouté.
- Pas de racinisation française ni d'extraits utilisables (ils montreraient les racines) : il faut refaire en dehors de SQLite l'analyse, la fabrication des extraits et le surlignage, que tantivy fournit.
- Avantages réels, qu'on abandonne : déjà présent, transactionnel avec la base du service, un seul fichier.

## Conséquences

- Binaire du service plus gros : `twake-sync` en mode release passe de 17,7 à 29,5 Mo (tantivy et l'extraction PDF) ; compilation plus longue.
- Mesuré une fois intégré, sur l'arborescence du jeu `large` (95 000 fichiers, 440 Mo de texte) : index à 16 % du texte, recherche fusionnée noms + contenu p95 81 ms, indexation complète en 162 s (`core/README.md`, « Index plein texte »).
- L'index est un dossier de **segments immuables** : c'est ce qui permettra plus tard, dans l'orientation « tout chiffré de bout en bout » (§ 9 de la spécification), de chiffrer l'index (répertoire tantivy chiffré, pour le coffre : P17) et de recopier des segments chiffrés entre appareils sans que le serveur voie le texte.
- Le format des segments dépend de la version de tantivy : une montée de version peut demander une reconstruction de l'index (prévue : numéro de format enregistré à côté de l'index, reconstruction en tâche de fond s'il change).
