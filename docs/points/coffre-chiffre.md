# Point d'étape — chantier « coffre-chiffre »

_Fichier de décisions entre Ben et la session du chantier « coffre-chiffre » (créé le 2026-12-23). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Spécification de départ : `docs/specs/chiffrement-e2e-perso.md` (décisions de Ben aux § 11 et 12).
- Étape 0 (en cours, avant tout code) : étude d'architecture et de sécurité, soumise à Ben ; elle couvre aussi trois demandes non encore spécifiées : les parcours utilisateurs qui décident quels dossiers sont chiffrés, une trajectoire vers le partage d'un dossier chiffré (par fédération, en s'inspirant du partage Bitwarden de Twake Pass), et un coffre de clés de la plateforme (un seul secret de l'utilisateur déverrouille localement les clés de chiffrement de toutes les applications Twake qui en ont besoin).
- Puis : prototype (Linux, un coffre, sans Office), intégration complète au service (Linux et Windows, Office local, fenêtre Drive), récupération et revue de sécurité externe.
- Chantier de chiffrement : les PR attendent la relecture de Ben, la session ne les fusionne pas.

## 2. Ce qui a été fait

_Mis à jour à chaque étape : ce qui marche, comment c'est vérifié, ce qui ne l'est pas._

## 3. Questions pour Ben

- **Q1** — _question_
  - *Recommandation* : _…_
  - <u>**Réponse**</u> :
