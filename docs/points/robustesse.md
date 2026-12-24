# Point d'étape — chantier « robustesse »

_Fichier de décisions entre Ben et la session du chantier « robustesse » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- But (demande de Ben, 2026-12-24) : rendre la synchro **très exigeante en matière de non-régression**, puisqu'elle touche au système de fichiers de l'utilisateur. Point de départ : `tests/catalogue.md` (matrice des risques, manques ⚠, § 6) et `tests/conventions.md`.
- Lot A : combler les manques les plus risqués du catalogue : arrêt pendant la synchro initiale, erreur serveur pendant un téléchargement à la demande, dossier partagé retiré avec des modifications en attente, mise à jour interrompue, réseau lent ou avec pertes (`tc netem`), droits des dossiers de données, longue durée (mémoire, descripteurs).
- Lot B : tests aléatoires dirigés par un modèle (`tests/core/fuzz.py`) : suites d'actions aléatoires en même temps côté poste (montage) et côté serveur (API comme Drive web, second client), coupures réseau, arrêts brutaux, erreurs injectées ; invariants après stabilisation (local = base = serveur, aucun contenu perdu, pas de doublon inexpliqué, file vide) ; graines reproductibles, réduction automatique, chaque bogue trouvé devient un scénario `EDGE-*`.
- Lot C : exécution courte dans `bin/test` (quelques minutes) et longue pour la nuit (rapport consultable), documentées dans le catalogue.
- Périmètre : Linux, instances de test à moi (`robust`, `robust2` dans `bin/stack`) ; rejeu Windows = chantier « windows ». Corrections de `twake-core` : petites PR séparées, chacune avec son test.

## 2. Ce qui a été fait

- 2026-12-24 : chantier ouvert, lecture du catalogue, des conventions et du moteur.

## 3. Questions pour Ben

- **Q1** — _question_
  - *Recommandation* : _…_
  - <u>**Réponse**</u> :
