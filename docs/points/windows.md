# Point d'étape — chantier « windows »

_Fichier de décisions entre Ben et la session du chantier « windows » (service Windows `twake-vfs-windows` à la parité avec Linux). Ben répond sur les lignes « Réponse » (« ok » valide la recommandation). Session Paseo : `fcb7c541-119e-41a7-8023-ee55a9d927e1`_

## Où en est le chantier

- Premier passage (2026-12-24) fusionné dans `main` par la PR #20 (commit `7869bd9`) : drives partagés, éviction automatique du cache, résolution des conflits, rejeu des cas limites (54 réussis sur 54 applicables), README du service. Le détail est dans `docs/journal.md` (entrée « Chantier « windows » ») et dans le catalogue des tests (§ 2 bis, § 4 ter).
- Chantier rouvert le 2026-12-26 pour appliquer ta réponse à Q1. Le multi-compte sous Windows fera l'objet d'un chantier à part.

## Drives partagés en lecture seule

- **Q1** `🟠 à répondre` — **Création ou écriture forcée dans un drive en lecture seule.** Sous Windows, Cloud Files sait refuser une suppression ou un renommage, mais pas une création de fichier ni l'écriture d'un fichier déjà sur le poste. Sous Linux, ces écritures sont refusées sur le moment (`EACCES`). Ce que fait le service Windows aujourd'hui : il pose l'attribut « lecture seule » sur les fichiers (Word, le Bloc-notes… les ouvrent alors en lecture seule) et refuse suppressions et renommages. Ce qui passe quand même (création, écriture après avoir retiré l'attribut) est rangé aussitôt dans « Récupérés/<drive> » (envoyé dans ton Drive, comme l'ADR 021 / P35), puis l'élément revient à la version du serveur. Options : (a) garder ce comportement ; (b) laisser le fichier sur le poste sans l'envoyer, avec un état « Non synchronisé » et une alerte, à l'utilisateur de le déplacer ailleurs.
  - *Recommandation* : (a) : rien n'est perdu, le contenu reste accessible depuis tous les postes, et l'attribut prévient l'utilisateur avant qu'il écrive ; (b) laisse des fichiers en attente indéfiniment sur un seul poste.
  - <u>**Réponse**</u> :
