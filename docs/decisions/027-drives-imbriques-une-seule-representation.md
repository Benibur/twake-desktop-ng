# 027 — Drives imbriqués : une seule représentation, un lien dans « Drives partagés »

_Date : 2026-12-23 — Statut : **décision de Ben (P50, 2026-12-22)** ; mise en œuvre proposée, à relire. Complète
l'ADR 019 (déplacements entre drives) et l'analyse `docs/analyses/adr-cozy-desktop-drives-partages.md` (M3)._

## Contexte
Un drive partagé peut se trouver **à l'intérieur** d'un autre endroit que l'utilisateur voit déjà :
- dans un **autre drive** dont il est membre (cozy-stack sait créer un drive dans un drive :
  `POST /sharings/drives` avec `folder_id`, ou `POST /sharings/drives/:id/:file-id/drives`) ; les deux drives ont le
  même propriétaire et les **mêmes identifiants** ; le flux du drive englobant renvoie déjà la racine et le contenu du
  drive intérieur (il filtre par chemin) ;
- dans un **dossier partagé avec lui** (partage synchronisé) : le contenu est copié dans son Drive personnel sous des
  identifiants transformés (`XorID` de cozy-stack, une clé de 16 chiffres hexadécimaux propre au partage et au
  membre, que l'API ne donne pas).

Montrer le drive à deux endroits (dans l'endroit englobant et sous « Drives partagés ») pose plusieurs problèmes
(P50, § 9 du point d'étape) : sous Windows, chaque fichier fantôme a son propre contenu (deux téléchargements, double
place) ; un même fichier à deux chemins (caches du noyau, sauvegardes et recherches en double) ; déplacements
ambigus. cozy-desktop et l'interface web de Drive le montrent une seule fois.

## Décision
- **Une seule représentation**, dans l'endroit englobant. Le flux propre du drive intérieur n'est **pas lu** tant
  qu'il est englobé ; ses lignes restent celles de l'endroit englobant (une ligne par identifiant, un seul
  téléchargement). Les écritures passent par les routes du drive englobant : cozy-stack les autorise d'après les
  droits **effectifs** (droits de tous les drives du chemin additionnés), donc un drive intérieur en écriture dans un
  drive englobant en lecture seule reste modifiable chez nous aussi.
- **Reconnaissance** sans requête : drive dans un drive = la ligne de sa racine est arrivée par le flux d'un autre
  drive enregistré ; drive dans un dossier partagé = un dossier de ce partage dont l'identifiant est le `XorID` de la
  racine du drive (la seconde moitié de l'identifiant doit concorder avec la clé que donne la première : une
  coïncidence a une chance sur 2^64). Dans ce second cas, les lignes déjà lues du drive sont retirées, **seulement si
  aucune n'a de modification locale** (sinon il reste à part jusqu'à l'envoi).
- **Lien** dans « Drives partagés », au nom du drive (rendu unique comme les drives eux-mêmes) : purement local,
  jamais une ligne de l'arborescence, donc jamais envoyé, et non supprimable ni renommable.
  - **Linux** : **lien symbolique relatif** (`Drive Équipe/Compta`, ou `../Dossier partagé/Sous-drive`), que Nautilus
    affiche avec l'emblème de lien et suit à l'ouverture ; un fichier `.desktop` aurait demandé une confirmation
    « faire confiance et lancer » et ne s'ouvre pas comme un dossier.
  - **Windows** (à faire dans `twake-vfs`, qui ne gère pas encore les drives partagés) : lire `drives.links` et poser
    dans « Drives partagés » un **raccourci `.lnk`** (IShellLink, cible = chemin du dossier dans la racine de
    synchronisation) créé par le service, exclu de la synchronisation (pas un fantôme Cloud Files) et recréé s'il
    disparaît. Pas de lien symbolique (il faut un privilège ou le mode développeur) ; une jonction n'en demande pas,
    mais c'est un point d'analyse étranger dans une racine Cloud Files, que le filtre `cldflt` et l'Explorateur
    traitent mal (risque à vérifier dans la VM si le `.lnk` ne convient pas).
  - **macOS** (File Provider) : élément de type lien symbolique (`symlinkTargetPath`), en lecture seule.
- **Fin de l'imbrication** : si l'utilisateur quitte le drive englobant, ou si le propriétaire sort la racine du drive
  englobant (sa suppression arrive par le flux englobant), le sous-arbre est **rendu** au drive intérieur (mêmes
  lignes, inodes, contenus en cache, épinglages), sa racine revient sous « Drives partagés » et son flux reprend où il
  s'était arrêté (ou depuis le début). Si l'utilisateur quitte le drive intérieur, son contenu reste dans le drive
  englobant et le lien disparaît. Un dossier partagé retiré : le drive revient sous « Drives partagés », relu depuis
  le début.

## Conséquences
- Pas de double lecture de flux pour un drive englobé (cela réduit aussi le coût M4 des drives d'organisation).
- Au tout premier démarrage, un drive intérieur peut apparaître quelques instants sous « Drives partagés » avant que
  le flux englobant ne soit lu (lecture des métadonnées seulement, rien n'est téléchargé).
- Limite : un drive dans un dossier partagé suit les droits du **partage du dossier** (pas ceux du drive) ; et le
  passage « drive en lecture seule » (P35) du drive englobant retient aussi les modifications faites dans un drive
  intérieur modifiable (rare, à revoir si le cas se présente).
- Code : `twake_core::nested` (table `drive_links`, schéma v8), `fs.rs` (liens), RPC `drives.links`.
