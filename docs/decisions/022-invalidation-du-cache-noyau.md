# 022 — Invalidation du cache du noyau (FUSE) et durée de validité de 5 s

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé. Précise l'architecture § 3.4 (VFS Linux)._

## Contexte
Le noyau garde les entrées (nom → inode) et les attributs (taille, date) que le montage lui donne, pendant une
durée de validité (1 s jusqu'ici). Un changement venu du serveur était dans la base en 0,13 s (temps réel), mais
une application qui avait déjà regardé le fichier (explorateur, éditeur, `stat` répétés) pouvait encore voir
l'ancien nom ou l'ancienne taille jusqu'à 1 s de plus. Allonger la durée réduit les allers-retours du noyau,
mais allonge d'autant ce retard.

## Décision proposée
- Après chaque cycle du moteur, **notifications FUSE** (`inval_entry`, `inval_inode`) pour tout ce qui a changé
  hors du noyau : changements serveur, décisions du planificateur, actions de l'API (lignes dont `local_seq` a
  avancé, index existant) et lignes supprimées par le flux. L'ancienne entrée est retirée quand le nom ou le
  dossier a changé, les attributs de l'élément et de ses dossiers parents sont invalidés.
- Le montage retient, pour chaque inode donné au noyau, son couple (dossier, nom) et le compteur de `lookup`
  (libéré par `forget`) : seuls les éléments que le noyau connaît coûtent un appel (une synchro initiale de
  100 000 éléments n'en déclenche aucun).
- **Durée de validité portée à 5 s** (`--ttl`), puisque les changements extérieurs sont poussés ;
  `--no-kernel-inval` coupe les notifications (mesures, repli).

## Conséquences
- Mesuré (`ONLY=inval`, 20 essais, temps réel) : changement serveur visible **à travers le cache du noyau en
  0,14 s** (médiane ; maximum 0,18 s), contre 5 s sans notification (même durée de validité) et 1 s avant ce
  changement. La base l'a en 0,13 s : l'invalidation coûte environ 10 ms.
- Un changement local qui échapperait aux notifications (bogue) resterait au plus 5 s invisible.
- Le statut expose `kernel_cache {known_inodes, notifications}`.
