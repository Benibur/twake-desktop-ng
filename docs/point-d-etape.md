# Points d'étape — index des chantiers

_Chaque chantier a son propre fichier de décisions dans `docs/points/` (procédure : `organisation.md`). Ben répond directement dans ces fichiers, sur les lignes « Réponse »._

## Chantiers en cours

- `points/apps-hors-ligne.md` — applications Twake hors ligne (spécification `specs/applications-hors-ligne.md`) : étape 1 (inventaire) faite, 9 questions ouvertes (Q1-Q9).
- `points/vm-tableau-de-bord.md` — réservations des VM appliquées par les scripts et tableau de bord https://vms.tdesk.dev.sonadresse.com ; ouvert le 2026-12-24 ; 2 questions (Q1-Q2).
- `points/multi-compte.md` — plusieurs comptes Twake sur un même poste (`specs/multi-compte.md`, ADR 034) ; ouvert le 2026-12-24 ; Q1-Q17 répondues, maquette validée ; implémenté sous Linux et dans l'application (PR #18), Windows au chantier `windows`.
- `points/contrib-mmaudet-2.md` — suite des contributions de Michel-Marie Maudet (portage macOS) : PR #58 (bibliothèque commune `twake-service`), #59 (suites des relectures des #33, #36, #42), #60 (drives partagés lus en parallèle) ; ouvert le 2027-01-01.
- `points/robustesse.md` — robustesse de la synchro : manques du catalogue des tests, tests aléatoires dirigés par un modèle, exécutions courte et nocturne ; ouvert le 2026-12-24.
- `points/service-commun.md` — moteur et API locale du service Linux dans une bibliothèque, pour servir aussi au service macOS ; ouvert le 2026-12-24 ; Q1 répondue le 2026-12-30.
- `points/macos.md` — version macOS (lot 10, `guides/portage-macos.md`) ; ouvert le 2026-12-24 ; conception acceptée le 2026-12-30 (ADR 037), première version essayée sur un Mac, pas encore fusionnée ; Q1-Q6 répondues le 2026-12-30.
- `points/zone-blanche-editeur-oo.md` — bande blanche vide sous la barre de titre de l'éditeur Office (bandeau masqué qui gardait sa hauteur) ; ouvert le 2026-12-30.
- `points/single-instance.md` — une seule instance du client desktop sous Linux (deux exemplaires vus sur la VM Ubuntu) : verrou d'Electron remplacé par le nôtre (ADR 039) ; ouvert le 2026-12-30 ; Q1 appliquée, PR #57.

## Historique

- `points/contrib-mmaudet.md` — contributions de Michel-Marie Maudet (portage macOS, PR #33 à #36, #42, #43, #52) : relecture, CI, fusion, réponses à ses questions ; ouvert le 2026-12-30, clos le 2027-01-01 (PR #54) ; Q1-Q13 appliquées, ses sept PR fusionnées. Suite : `points/contrib-mmaudet-2.md`.
- `points/icones-fenetres-apps.md` — chaque fenêtre d'application Twake avec l'icône de son application, documents Office avec l'icône de leur type (Windows, Linux ; macOS noté dans `todo.md`) ; ouvert le 2026-12-30, Q1-Q5 appliquées, essayé par Ben sur les VM Ubuntu et Windows, fusionné (PR #56) et clos le 2027-01-01.
- `points/windows.md` — service Windows à la parité avec Linux (drives partagés, éviction du cache, conflits, cas limites) ; ouvert le 2026-12-24, fait (PR #20), Q1 décidée et chantier clos le 2026-12-26.
- `points/index-plein-texte.md` — index local plein texte (`specs/index-plein-texte.md`, ADR 028, 032, 035, 036) ; ouvert le 2026-12-23, clos le 2026-12-26 (PR #9, #11) ; Q1-Q12 appliquées. Suites (partage de l'index entre appareils, améliorations) : `todo.md`.
- `points/session-principale-2026-12.md` — session principale de décembre 2026 (P1 à P62, toutes répondues).
