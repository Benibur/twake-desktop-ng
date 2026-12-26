# Point d'étape — chantier « windows »

_Fichier de décisions entre Ben et la session du chantier « windows » (service Windows `twake-vfs-windows` à la parité avec Linux). Ben répond sur les lignes « Réponse » (« ok » valide la recommandation). Session Paseo : `fcb7c541-119e-41a7-8023-ee55a9d927e1`_

## Où en est le chantier

- Premier passage (2026-12-24) fusionné dans `main` par la PR #20 (commit `7869bd9`) : drives partagés, éviction automatique du cache, résolution des conflits, rejeu des cas limites (54 réussis sur 54 applicables), README du service. Le détail est dans `docs/journal.md` (entrée « Chantier « windows » ») et dans le catalogue des tests (§ 2 bis, § 4 ter).
- Chantier rouvert le 2026-12-26 pour Q1, décidée le même jour (a) : chantier fermé. Le multi-compte sous Windows fera l'objet d'un chantier à part.

## Drives partagés en lecture seule

- **Q1** `🟢 appliquée` — **Création ou écriture forcée dans un drive en lecture seule.** _Réécrite le 2026-12-26 après ta remarque « détaille ce qui revient à la version du serveur ; autre option : supprimer les créations locales et écraser les modifications par la version du serveur », puis restructurée en puces à ta demande._
  - *Contexte* : sous Windows, Cloud Files sait refuser une suppression ou un renommage, mais pas une création de fichier ni l'écriture d'un fichier déjà sur le poste. Sous Linux, ces écritures sont refusées sur le moment (`EACCES`).
  - *Prévention* : le service pose l'attribut « lecture seule » sur les fichiers du drive ; Word, le Bloc-notes… les ouvrent en lecture seule et refusent d'enregistrer. Restent deux cas : un programme qui retire l'attribut puis écrit, ou la création d'un nouveau fichier dans le drive.
  - *Fichier modifié* : ta version part dans « Récupérés/<nom du drive> » à la racine de **ton** Drive (envoyée sur le serveur comme un nouveau fichier) ; dans le drive partagé, le fichier redevient la version du serveur, inchangée. Résultat : l'original intact dans le drive, ta version dans « Récupérés ».
  - *Fichier créé* : il quitte le drive partagé (où il n'a jamais existé sur le serveur) et va dans « Récupérés/<nom du drive> » de ton Drive, envoyé lui aussi.
  - *Alerte* : dans les deux cas, l'Activité dit où trouver ta version.
  - (a) garder ce comportement.
  - (b) laisser le fichier sur le poste, dans le drive, sans l'envoyer, avec un état « Non synchronisé » et une alerte.
  - (c) supprimer les créations et écraser les modifications par la version du serveur, sans rien garder.
  - *Recommandation* : (a) : rien n'est perdu et ta version est sur tous tes postes. (c) est le plus proche du refus de Linux, mais Linux refuse avant l'écriture (le programme voit l'erreur) alors que Windows l'a déjà acceptée : (c) effacerait sans prévenir un travail que l'utilisateur croit enregistré. (b) laisse des fichiers en attente indéfiniment sur un seul poste.
  - <u>**Réponse**</u> : ok
  - _Réponse d'origine : « ok pour ta recommandation (a). peux tu mieux structurer ta question (bullets, retours à la ligne...) pour que ma réponse ne soit que "ok" (que tu peux mettre toit meme, pas besoin d'itérer) »._ Appliquée : c'est le comportement actuel du service (PR #20), rien à changer ; décision notée dans le journal.
