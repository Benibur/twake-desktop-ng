# 019 — Déplacements entre le Drive personnel et les drives partagés

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (moteur de synchro, comblement des manques du lot 5). Précise l'ADR 003
(identité = identifiant serveur) et l'architecture § 4.7._

## Contexte
Jusqu'ici, un `mv` du Drive personnel vers un drive partagé (ou l'inverse) répondait `EXDEV` : `mv` copiait puis
supprimait, l'élément perdait son identifiant et son historique, et un `rename(2)` d'application échouait. Côté
propriétaire, c'était pire : son drive est un dossier de son Drive personnel (même flux), le service envoyait un
`PATCH` et cozy-stack répond **422** (« moving to or from a shared drive must use POST /sharings/drives/move ») :
l'opération finissait en échec.

cozy-stack fournit `POST /sharings/drives/move` (`docs/shared-drives.md`). Vérifié sur la stack de test :
- **même instance** (le propriétaire qui range dans son propre drive, ou un membre qui passe d'un drive à un
  autre drive du même propriétaire) : seul `dir_id` change, **même identifiant, même historique** ;
- **instances différentes** (un membre qui range un fichier de son Drive dans le drive d'Alice) : le serveur
  copie le contenu chez l'hébergeur puis **détruit** la source (pas de corbeille) : **nouvel identifiant**,
  l'historique des versions ne suit pas. Le client n'envoie ni ne télécharge rien.

## Décision proposée
- **Côté poste, rien de spécial** : `rename(2)` à travers une frontière de drive est un déplacement local ordinaire
  (visible tout de suite, hors ligne compris, même inode) et met en file l'opération `move` habituelle.
- **À l'envoi**, l'exécuteur compare la **zone** (drive partagé ou Drive personnel) du parent distant de
  l'élément et de son parent visible : même zone → `PATCH` ; zones différentes → `POST /sharings/drives/move`,
  avec l'instance hôte et l'identifiant du partage de chaque côté. Les drives qu'on possède sont désormais
  enregistrés (`shares.kind = owned_drive`), avec l'URL de l'instance hôte (`shares.instance`).
- **Réponse** : la ligne locale garde son inode et prend l'identité renvoyée (contenu en cache conservé, même
  md5). Un nom changé en même temps est envoyé ensuite par un `PATCH` dans le drive de destination.
- **Dossier vers une autre instance** : les descendants changent tous d'identifiant ; le déplacement attend que
  plus aucun descendant n'ait d'opération en attente, puis leurs lignes sont retirées et reviennent par le flux
  du drive de destination (les contenus en cache de ce sous-arbre sont retéléchargés à la demande).
- **Remplacement d'un élément existant à travers une frontière** (`rename` par-dessus) : `EXDEV` (la commande
  `mv` retombe sur copie + suppression, correctement gérée).

## Conséquences
- Plus de copie par le client, plus de 422 côté propriétaire ; l'identité est gardée partout où le serveur la
  garde.
- Limite serveur assumée : entre instances, nouvel identifiant et pas d'historique (à remonter à l'équipe
  cozy-stack si besoin). La source est détruite par le serveur, pas mise à la corbeille.
- Tests : `ONLY=drives tests/core/run.sh` (27 vérifications) ; jeu `sharing` complété d'un second drive
  « Drive Projets » (bob en écriture).

_Note du 2026-12-22 (chantier P33, `analyses/adr-cozy-desktop-drives-partages.md` § 6)_ : un déplacement entre
drives **repris** après une réponse perdue (coupure, 5xx) vérifie d'abord si le serveur l'a déjà fait (même
instance : l'élément est-il déjà dans le dossier de destination ; entre instances : source disparue et copie de
même nom ou suffixée, même md5) et adopte alors la copie au lieu de la refaire (EDGE-SD-06). Un drive retiré avant
l'envoi d'un déplacement hors du drive ne fait plus disparaître l'élément : il est recréé à sa destination avec son
contenu local (EDGE-SD-04). Un déplacement entre deux drives du même propriétaire fait par un autre appareil garde
la ligne quel que soit l'ordre de lecture des flux (EDGE-SD-02/03).
