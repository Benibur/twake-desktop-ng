# Point d'étape — chantier « robustesse »

_Fichier de décisions entre Ben et la session du chantier « robustesse » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : `c50b6aa8-a3ee-48f1-8d32-3ee41b17ea68`_

## Objet du chantier

- But (demande de Ben, 2026-12-24) : rendre la synchro **très exigeante en matière de non-régression**, puisqu'elle touche au système de fichiers de l'utilisateur. Point de départ : `tests/catalogue.md` (matrice des risques, manques ⚠, § 6) et `tests/conventions.md`.
- Lot A : combler les manques les plus risqués du catalogue : arrêt pendant la synchro initiale, erreur serveur pendant un téléchargement à la demande, dossier partagé retiré avec des modifications en attente, mise à jour interrompue, réseau lent ou avec pertes (`tc netem`), droits des dossiers de données, longue durée (mémoire, descripteurs).
- Lot B : tests aléatoires dirigés par un modèle (`tests/core/fuzz.py`) : suites d'actions aléatoires en même temps côté poste (montage) et côté serveur (API comme Drive web, second client), coupures réseau, arrêts brutaux, erreurs injectées ; invariants après stabilisation (local = base = serveur, aucun contenu perdu, pas de doublon inexpliqué, file vide) ; graines reproductibles, réduction automatique, chaque bogue trouvé devient un scénario `EDGE-*`.
- Lot C : exécution courte dans `bin/test` (quelques minutes) et longue pour la nuit (rapport consultable), documentées dans le catalogue.
- Périmètre : Linux, instances de test à moi (`robust`, `robust2` dans `bin/stack`) ; rejeu Windows = chantier « windows ». Corrections de `twake-core` : petites PR séparées, chacune avec son test.

## État

- Tests aléatoires en place (`tests/core/fuzz.py`, catalogue § 2 bis) : `bin/test core-fuzz` (court, dans `bin/test core`), `core-fuzz-long` (nuit), `core-soak` (30 min de longue durée). Ils ont trouvé dix bogues (BUG-FUZZ-1 à 10), corrigés dans des PR séparées et fusionnées (#21, #22, #24, #29, #30, #31, #39, puis #41, #45, #46 ci-dessous), chacun avec un test unitaire et un scénario `EDGE-*`. Le dernier (2026-12-26) : un fichier mis à la corbeille depuis Drive web juste avant d'être enregistré sur le poste disparaissait du poste et bloquait sa synchro ; il est maintenant restauré avec la version locale.
- Manques du catalogue comblés par des scénarios : EDGE-CR-03, CR-04, ER-04, SD-14, OF-03, OF-04, SE-01, TR-03, DL-08. Bogues trouvés : BUG-EDGE-9 (#25) et BUG-EDGE-10 (#26), fusionnés ; BUG-EDGE-11 (#27, sécurité, relue par Ben et fusionnée, Q3).
- Mise à jour interrompue au téléchargement : test Vitest (Q2, PR #38, fusionnée).
- Exécution de nuit : en place depuis le 2026-12-26 (PR #28 fusionnée, minuteur installé, première nuit le 2026-12-27 à 2 h), rapport sur https://tests.tdesk.dev.sonadresse.com.
- BUG-FUZZ-8 (trouvé le 2026-12-26 juste avant la fusion de #28) : un dossier renommé puis supprimé, gardé parce que le serveur avait modifié un fichier dedans, gardait un nom que le serveur n'a jamais reçu ; corrigé en PR #41, fusionnée (test unitaire et EDGE-DL-10).
- BUG-FUZZ-9 et BUG-FUZZ-10 (2026-12-26, en rejouant en entier le cas de la graine 31) : une création dont la réponse s'était perdue était renvoyée et laissait des doublons sur le serveur (PR #45, fusionnée, EDGE-ER-06) ; un fichier ajouté côté serveur dans un dossier qu'un poste supprimait (`rm -r`) sans l'avoir vu partait à la corbeille avec lui (PR #46, fusionnée, EDGE-DL-11). Le cas complet de la graine 31 passe désormais sans aucun défaut.
- Reste ouvert : la cause de l'état incohérent de BUG-FUZZ-5 (le cas réduit ne le reproduit plus, la protection de #30 reste, suivi par les nuits) ; EDGE-MV-11 qui a échoué une fois dans la suite complète (10 passages sur 10 réussis quand il tourne seul, suivi par les nuits) ; un fichier ajouté sur le serveur dans les quelques dixièmes de seconde entre la lecture du flux et l'envoi d'une suppression de dossier (fenêtre étroite, notée dans BUG-FUZZ-10) ; un arrêt pendant l'installation d'une mise à jour AppImage (Q2) ; le rejeu sous Windows (chantier « windows »).
- L'historique détaillé est dans `journal.md` et dans le catalogue (§ 4, bogues).

## Synchro initiale

- **Q4** `🟢 appliquée` — **Indicateur « première synchronisation ».** Tu as bien compris : après un arrêt pendant la synchro initiale (EDGE-CR-03), la synchro reprend toute seule au redémarrage ; le montage s'ouvre avec l'arbre déjà reçu, et l'état affiché est le même que pour toute synchro (« Synchronisation… N éléments »), ce qui dit déjà que l'arborescence est en train de changer. Rien n'est perdu ni en double. Ma proposition ajoutait seulement de préciser que c'est la _première_ synchro, donc que des fichiers du serveur peuvent ne pas encore apparaître (et qu'il ne faut pas en conclure qu'ils ont disparu) : c'est un petit apport, sensible surtout sur un gros Drive où la première synchro dure. _Réécrite le 2026-12-26 après ta remarque « la différence avec ce que tu proposes est juste d'indiquer que la synchro en cours est la synchro initiale : ça n'est pas un gros apport non ? »._
  - *Recommandation* : ne pas faire d'indicateur à part et garder l'état « Synchronisation… » actuel ; on y reviendra si des testeurs croient à des fichiers disparus pendant une première synchro.
  - <u>**Réponse**</u> : ok
  - *Appliqué* : pas d'indicateur à part ; décision notée, rien à coder.

## Exécution de nuit

- **Q1** `🟢 appliquée` — **Exécution de nuit : où et comment la lancer, et où publier le rapport ?** Il faut une tâche planifiée sur le serveur partagé (≈ 3 h de `core-fuzz-long` puis 30 min de `core-soak`, 2 à 3 cœurs, sous le verrou des tests lourds), qui ne tourne **que si `main` a changé depuis la dernière exécution** (sinon il n'y a rien de neuf à tester), et un rapport HTML consultable. _Réécrite le 2026-12-26 à ta demande : seulement si `main` a changé._
  - *Recommandation* : un minuteur systemd utilisateur (`~/.config/systemd/user`, 2 h du matin, rien de privilégié) qui ne fait rien si `main` est toujours au commit déjà testé, sinon lance `bin/test core-fuzz-long core-soak` depuis un worktree propre de `main` à jour, et copie `report.html` (sans les jetons) dans un dossier servi en lecture seule par le Caddy de dev-hub : `https://tests.tdesk.dev.sonadresse.com`, derrière Authelia, entrée dans la page du hub. Les échecs restent dans le rapport, que la session du chantier lit à chaque reprise (chaque échec devient un scénario `EDGE-*` et une PR).
  - <u>**Réponse**</u> : ok _Réponse d'origine : « ok, il faut juste que ces tests ne tournent que s'il y a eu des modifications sur la branche main, isn't it ? si oui, précise le dans ta question et mes à jour ma réponse qui devient juste "ok" »_
  - *Appliqué* : `bin/nightly` (saute la nuit si `origin/main` est le commit déjà testé ; worktree détaché `~/dev/twake-desktop-wt/_nightly` ; rapport sans secret, tout fichier qui ressemble à un jeton est retiré) et `infra/nightly/` (minuteur à 2 h), dans la PR #28 ; dev-hub : `tests.tdesk` derrière Authelia (groupe tdesk), entrée « Tests de nuit » dans le hub, `test/e2e.sh` vert. Minuteur installé le 2026-12-26 (`bin/nightly install`).

## Mises à jour

- **Q2** `🟢 appliquée` — **Mise à jour interrompue : comment la tester ?** Constat à la lecture d'electron-updater : le téléchargement va dans un fichier temporaire vérifié (sha512) avant l'installation, donc une coupure du réseau ou un arrêt pendant le téléchargement est sans danger ; le risque est à l'installation sous Linux (AppImage, `AppImageUpdater.doInstall`, electron-updater 6.8.11) : l'ancien fichier est supprimé (`unlinkSync`) **avant** que le nouveau soit mis à sa place (`mv -f` depuis `~/.cache/…-updater/pending`) ; un arrêt entre les deux, un `mv` qui échoue (copie entre deux systèmes de fichiers et disque plein) ou un chemin d'installeur absent (la fonction renvoie `false` après la suppression) laisse le poste **sans application**. Les VM sont tenues par d'autres chantiers.
  - *Recommandation* : (a) un test Vitest de notre câblage (téléchargement coupé ou somme fausse : rien n'est installé, l'ancienne version reste) ; (b) un correctif d'electron-updater par `pnpm patch` (renommage atomique par-dessus l'ancien fichier, sans suppression préalable), proposé aussi en amont ; (c) un vrai test d'interruption en VM plus tard, quand une VM se libère.
  - <u>**Réponse**</u> : ok pour ton (a)
  - *Appliqué* : (a) seulement, PR #38 : `app/tests/unit/updater.test.ts` fait tourner le vrai electron-updater, réglé par notre code, contre un flux local ; téléchargement coupé ou somme fausse : rien n'est installé, même à la fermeture ; un bon téléchargement remplace l'AppImage à la fermeture. Le risque à l'installation reste noté comme manque dans le catalogue.

## Sécurité

- **Q3** `🟢 appliquée` — **PR de sécurité #27, BUG-EDGE-11** (droits des dossiers de données : umask 077, dossiers existants fermés en 700) : elle attend ta revue (décision A), je ne la fusionne pas.
  - *Recommandation* : la relire et la fusionner ; elle ne change rien sous Windows.
  - <u>**Réponse**</u> : ok
  - *Appliqué* : rebasée sur `main` (conflits de docs), fusionnée une fois la CI verte.
