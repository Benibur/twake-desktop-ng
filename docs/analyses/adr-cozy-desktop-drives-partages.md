# Analyse : l'ADR « Shared drives support » de cozy-desktop comparé à Twake Desktop NG

_Date : 2026-12-17. Source : cozy-labs/cozy-desktop PR #2535, fichier ADR (brouillon du 2026-11-23, 936 lignes),
cité ici `adr.md:NNN`. Vérifications : cozy-stack à jour (`5e3f156`, 2026-12-17), cozy-desktop `cf32ad6`
(aucun code de drives partagés à ce jour, cozy-client `^57.2.0`), notre code (`core/`) au 2026-12-17. Analyse en
lecture seule : rien n'a été modifié ni testé en direct pour ce document ; chaque constat dit comment il a été
vérifié._

_Mise à jour du 2026-12-22 : chantier P33-P35 (décisions de Ben). H1 à H5, M1 et M2 sont corrigés et couverts par
les scénarios EDGE-SD-01 à 08 ; état de chaque risque au § 6. Les constats « chez nous » du § 3 décrivent le code
du 2026-12-17._

## 1. Résumé de leur ADR

**Contexte (`adr.md:11-139`).** Les fichiers d'un drive partagé ne sont pas répliqués chez le membre : tout passe
par `/sharings/drives/:id/…`, relayé vers l'instance du propriétaire. Faits de la stack sur lesquels ils
s'appuient : liste `GET /sharings/drives` (au plus 1000, drives actifs seulement, `adr.md:30-36`) ; document
`io.cozy.sharings` mis à jour (et événement temps réel) à l'acceptation, à la fin, au changement de droits et au
renommage (`adr.md:37-40`) ; raccourci `<titre>.url` à la racine aujourd'hui, supposé supprimé demain
(`adr.md:41-46`) ; nom du drive = nom de la racine à la création, mis à jour en un seul essai, non unique
(`adr.md:47-57`) ; flux `_changes` du drive = flux du propriétaire filtré par chemin, donc tout document hors du
drive revient comme une suppression, deux drives du même propriétaire se « suppriment » mutuellement, et un
dossier entré dans le drive arrive sans ses fichiers (`adr.md:67-79`) ; drives imbriqués (`adr.md:93-99`) ;
drives dont la racine est un fichier (`adr.md:100-102`) ; codes d'erreur ambigus (403/404 pour plusieurs causes,
502 seulement entre stacks, `adr.md:115-120`) ; révocation notifiée en un seul essai (`adr.md:121-128`) ;
déplacement entre zones par `POST /sharings/drives/move`, copie + destruction non atomique entre instances
(`adr.md:129-138`).

**Décisions.**
1. Seuls les drives **reçus** passent par l'API relayée ; un drive possédé reste un dossier de `/files`
   (`adr.md:143-147`).
2. **Découverte** par `GET /sharings/drives` au démarrage, puis à chaque événement temps réel
   `io.cozy.sharings` et à chaque reconnexion du WebSocket ; lecture ratée = rien ne change ; liste pleine
   (1000) = rien ne se termine ; drives terminés traités **avant** les nouveaux (même nom) avec une dépendance
   suppression → création au même chemin (`adr.md:149-188`).
3. Dossier local **`Sharings`** (traduit), un sous-dossier par drive (ou un fichier pour un drive-fichier) ;
   collisions de noms (y compris casse) → numéro `Projet (2)` stable ; renommage distant suivi ; renommage local =
   renommage de la racine ; drives imbriqués représentés par un lien symbolique / jonction ; rien d'autre n'est
   accepté dans `Sharings` (`adr.md:190-284`).
4. Un `RemoteCozy` (cozy-client avec `driveId`) par drive ; routage des écritures par `driveId`, jamais par
   préfixe de chemin ; nécessite cozy-client ≥ 60.1.0 (`adr.md:286-306`).
5. **Un flux et une séquence par drive**, lus en parallèle ; **rien n'est fusionné tant que tous les flux n'ont
   pas répondu** ; rapprochement des deux moitiés d'un déplacement entre flux : par identifiant, puis par date de
   création + md5 / nom ; listage des dossiers inconnus entrés dans un drive ; réécriture des chemins ;
   suppressions appliquées seulement aux enregistrements du même drive ; temps réel du drive avec
   `background=true` (`adr.md:308-478`).
6. Racines des drives et `Sharings` protégées : suppression / déplacement locaux non propagés, alerte avec action
   « annuler » ou « récupérer » (`adr.md:480-515`).
7. Tous les drives synchronisés ; **exclusions** dans un nouveau doctype par client OAuth, appliquées par la
   stack, réglées dans l'app Settings (`adr.md:517-571`).
8. **Les changements distants attendent tous les drives** : un flux en erreur fait échouer le tour (non fatal),
   l'interface nomme le drive attendu ; une **erreur de flux ne termine jamais un drive** (seule l'absence de la
   liste le fait) ; fin d'un drive = suppression locale (vers la corbeille du système) sans rien propager
   (`adr.md:573-633`).
9. Déplacements entre zones par la route `move` ; reprise après coupure → doublon accepté pour l'instant
   (`adr.md:635-655`).
10. **Écriture refusée** : pas de lecture seule posée sur le disque (abandonné), pas de copie de conflit là où on
    ne peut pas écrire (le distant gagne, la version locale va à la corbeille), refus 403 réessayés **toutes les
    10 min**, **une alerte par drive** avec « Réessayer » et « Annuler » (`adr.md:657-744`).
11. **Drapeaux d'instance** `settings.partial-desktop-sync.doctype.enabled` et `desktop.shared-drives.enabled`,
    gel des drives si le drapeau disparaît (`adr.md:746-820`).

**Prérequis** : 18 tickets (stack, desktop, cozy-client, Settings), `adr.md:822-853`, détaillés en § 4.

**Conséquences** (`adr.md:855-913`) : un flux, un client et un WebSocket par drive ; un drive en panne suspend
toute la synchro ; numéros de collision différents d'un poste à l'autre ; propriétaire sur une autre stack non
garanti ; déplacement entre instances plus long qu'un tour = copie puis suppression ; coût de N flux d'une même
instance (drives d'organisation) ; montée de 3 versions majeures de cozy-client.

**Alternatives écartées** (`adr.md:915-931`) : flux unifié côté stack (cozy-stack#5559, trop complexe) ; noms
locaux suffixés par les initiales des dossiers parents du raccourci.

## 2. Comparaison point par point

Légende de l'appréciation : **=** même choix ; **≠ voulu** nous différons délibérément ; **⚠ nous** il nous manque
quelque chose ; **⚠ eux** il leur manque quelque chose.

| Sujet | Leur choix | Le nôtre (références) | Appréciation |
|---|---|---|---|
| Drives possédés | Dossier ordinaire de `/files` (`adr.md:143-147`) | Idem (même flux), mais enregistrés `owned_drive` pour router les déplacements à travers leur frontière par `/sharings/drives/move` (ADR 019 ; `engine.rs:745-758`, `drives.rs:33-78`) | **⚠ eux** : un `PATCH` qui traverse la frontière d'un drive possédé reçoit **422** (`cozy-stack web/files/files.go:2747-2791`, `checkMoveDestination`) ; leur décision 1 ne le traite pas |
| Découverte | `GET /sharings/drives` au démarrage + temps réel `io.cozy.sharings` + reconnexion (`adr.md:149-174`) | `GET /sharings/drives` (+ `/sharings/doctype/io.cozy.files` pour les dossiers partagés) au premier cycle, **toutes les 60 s**, au retour du réseau et dès qu'un flux de drive répond 403/404 (`engine.rs:201-208`, `238-256`, `495-497`, `699-810`) | **≠ voulu** : interrogation plutôt que temps réel ; pas besoin de la permission `io.cozy.sharings` (la liste ne demande que `io.cozy.files`, `cozy-stack web/sharings/drives.go:50-52`). Délai ≤ 60 s pour un changement de droits |
| Raccourcis `.url` à la racine | Supposés supprimés par la stack (prérequis cozy-stack#5655, `adr.md:41-46`, `786-790`) | Masqués par leur nom (`hidden_sql`, `store.rs:441-467`, décision 2.4) | **≠ voulu** : contournement déjà en place, inoffensif quand la stack les supprimera |
| Liste tronquée (1000) / lecture ratée | Rien ne se termine (`adr.md:169-174`) | Un drive absent de la liste n'est retiré **que si son flux répond aussi 403/404** (`engine.rs:782-806`) ; lecture ratée : découverte ignorée (`engine.rs:203-208`) | **=** (le nôtre est même plus strict) |
| Emplacement local | `Sharings` (traduit) à la racine, créé par le client (`adr.md:190-197`) | « Drives partagés », dossier local `local.shared-drives-dir`, jamais envoyé, non modifiable (`store.rs:1384-1398`, `fs.rs:409-410`, `489-490`) | **=** sur le principe |
| Nom d'un drive | `rules[0].title`, suit les renommages (`adr.md:209-228`) | `description` du partage (`engine.rs:762`), que la stack tient égale au titre (`model/sharing/sharing.go:1171-1176`) ; le flux renvoie aussi la racine avec le nom du propriétaire (`store.rs:2477-2558`) puis la découverte remet `description` (`store.rs:1402-1420`) | **=** ; petite incohérence : le commentaire de `ensure_drive_root` dit que la racine n'est pas dans le flux, or la stack l'émet (`files.go:2335`) |
| Collisions de noms (y compris casse) | Premier arrivé garde le nom, suivant `Projet (2)`, stable (`adr.md:213-222`) | **Rien** : deux lignes de même nom sous « Drives partagés » ; `child()` prend `ORDER BY ino LIMIT 1` (`store.rs:826-837`) | **⚠ nous** (voir 3, M1) |
| Ordre fin / nouveau drive | Fins traitées avant les nouveaux (`adr.md:176-186`) | Nouveaux d'abord, retraits ensuite (`engine.rs:733-806`) | Sans numérotation, sans effet ; **⚠ nous** dès qu'on numérote (3, M1) |
| Renommage local de la racine | = renommage du drive, refus → écriture refusée (`adr.md:230-238`) | Refusé `EACCES` (racines et « Drives partagés » non modifiables, `fs.rs:409-410`, `489-490`) | **≠ voulu** (renommer un drive touche tous ses membres) |
| Un client et un flux par drive | `RemoteCozy` avec `driveId`, séquences dans `_local/remoteSeqs` (`adr.md:286-323`) | Un flux par drive (`feeds`, `nodes.feed = drive:<id>`, `store.rs:1460-1471`), routes `/sharings/drives/:id/…` pour toutes les opérations (`api.rs` `files_base`) | **=** |
| Chemins | Réécriture du premier segment, prérequis cozy-stack#5359 (`adr.md:325-363`) | Sans objet : identité = identifiant serveur, parent par `dir_id` (architecture § 4.1, ADR 003) ; seul impératif, garder `path` dans `fields` (`api.rs:27`) car la stack filtre le flux d'un drive par chemin (`files.go:2331-2339`) | **≠ voulu**, plus simple |
| Suppressions « parasites » d'un flux de drive | Appliquées seulement aux enregistrements du même drive (`adr.md:375-379`) | Idem : `DELETE … WHERE id = ? AND feed = ?` (`store.rs:2463-2475`) | **=** |
| Attendre tous les flux avant de fusionner | Oui, lecture parallèle, rien n'est fusionné sans tous les flux (`adr.md:398-405`, `573-584`) | Planification et envois seulement si tous les flux ont été lus (une erreur 5xx/réseau interrompt le cycle, `engine.rs:238-256`) **mais** chaque page est appliquée tout de suite à la base, suppressions comprises (`sync.rs:47-75`, `store.rs:2528-2546`) ; et un flux en 403/404 encore listé est **sauté** et le cycle continue (`engine.rs:241-253`) | **⚠ nous** (3, H2 et H4) |
| Déplacement entre flux, même identifiant | Rapprochement par identifiant (`adr.md:407-412`) | Implicite grâce à l'identifiant… **si** le flux de destination est lu avant celui de la source ; sinon la ligne est supprimée (cache, épinglage, inode perdus) puis recréée (`store.rs:1460-1471` : ordre par `sharing_id`) | **⚠ nous** (3, H2) |
| Déplacement entre flux, nouvel identifiant | Rapprochement par date de création + md5 / nom, prérequis cozy-stack#5567 (`adr.md:413-466`) | Aucun : suppression + création (contenu retéléchargé à la demande ; modification locale en attente → « restaurer », doublon possible) | **⚠ nous**, moins grave (3, M5) |
| Dossier entré dans un drive (fichiers absents du flux) | Listage du dossier par la route paginée du drive (`adr.md:468-475`) | **Rien** (pas de route de listage dans `api.rs`, le montage ne lit que la base) | **⚠ nous** (3, H1) |
| Déplacement local entre zones | Route `move`, nouveaux identifiants enregistrés (`adr.md:635-650`) | Idem, ADR 019 : même inode, cache conservé, descendants revenus par le flux (`drives.rs:122-187`, `ops.rs:599-623`, `1067-1123`) ; `rename` par-dessus → `EXDEV` | **=** (couvert `core-drives`, 26-27 vérifications) |
| Document déplacé localement hors d'un drive | Appartient à sa destination dès le déplacement (`adr.md:434-444`) | La ligne garde `feed = drive:<id>` jusqu'à la réponse du serveur (`store.rs:1552-1595`) | **⚠ nous** (3, H3) |
| Déplacement interrompu, reprise | Doublon accepté ; prérequis #5555 (refus des conflits de nom) (`adr.md:646-650`) | Reprise = nouvel envoi ; source déjà détruite → 404 → « déplacement refusé » (`ops.rs:1099-1121`) puis restauration / recréation ; ou deuxième copie suffixée par la stack | **⚠ nous** (3, H5), comme eux |
| Fin d'un drive | Seule l'absence de la liste termine ; erreurs de flux jamais (`adr.md:596-623`) ; dossier local à la corbeille du système avec les changements non envoyés (`adr.md:625-629`) | Absence de la liste **et** refus du flux (`engine.rs:782-806`) ; envois non faits → « Récupérés/<drive> » envoyé dans le Drive personnel, puis lignes, cache et flux supprimés (ADR 021, `recovery.rs:230-314`) | **≠ voulu** et plus prudent sur la détection ; **⚠ nous** sur ce qui est récupéré (seulement les contenus, 3, H3) |
| Flux d'un drive en erreur | Tour en échec non fatal, interface nommant le drive ; 403/404 encore listé → alerte « quittez le drive dans Twake Drive » ; échappatoire = exclure le drive (`adr.md:575-584`, `610-623`) | 5xx/502 → tout le cycle en échec, état `server_unavailable` sans nom de drive (`engine.rs:575-600`) ; 403/404 listé → flux sauté en silence (journal seulement) | **⚠ nous** (3, H4) |
| Exclusions | Doctype dédié par client OAuth, filtré par la stack, réglé dans Settings (`adr.md:517-571`) | Aucune : fichiers à la demande + épinglage (catalogue § 5 « synchro sélective : n/a ») | **≠ voulu** ; mais pas d'échappatoire pour un drive en panne (3, H4) ; à surveiller : cozy-stack#5470 pourrait filtrer nos flux (3, B7) |
| Temps réel | `io.cozy.sharings` + `/sharings/drives/:id/realtime?background=true` (`adr.md:157-167`, `477-478`) | `/realtime/` personnel seulement (`realtime.rs:1`) ; drives interrogés toutes les 30 s (`main.rs:78-80`), partages toutes les 60 s | **≠ voulu** (latence d'un drive ≤ 30 s) ; si on ajoute le temps réel des drives, reprendre `background=true` |
| Lecture seule | Rien sur le disque, refus après coup (`adr.md:664-671`) | **`EACCES`** dans le montage pour tout changement dans un drive en lecture seule (`fs.rs:130-136`, `store.rs:1421-1457`) | **≠ voulu**, possible parce que le VFS voit chaque opération (FUSE ; File Provider) ; **attention Windows** : Cloud Files ne peut refuser que renommage et suppression, pas l'écriture du contenu d'un fichier hydraté |
| Conflit dans un drive en lecture seule | Pas de copie de conflit, distant gagne, version locale à la corbeille (`adr.md:673-681`) | Règle générale : copie de conflit **envoyée** (architecture § 4.5) → 403 → `failed` ; le planificateur ignore les droits (aucune occurrence de `read_only` dans `planner.rs`) | **⚠ nous** (3, M2) |
| Écritures refusées (403) | Gardées, réessayées toutes les 10 min, une alerte par drive, « Réessayer » / « Annuler » (`adr.md:702-744`) | `failed` définitif, activité `forbidden` par opération (`ops.rs:862-879`) ; « Réessayer » prévu (L.2), pas d'« Annuler » ; pas de nouvel essai quand les droits reviennent | **⚠ nous** (3, M2) |
| Droits au démarrage | Pas stockés ; conflit traité comme inscriptible avant la première lecture (`adr.md:683-690`) | Stockés (`shares.read_only`), relus au premier cycle avant toute lecture de flux (`engine.rs:203`) ; servent seulement au `EACCES` | **=** dans l'effet ; pas leur risque (le planificateur n'utilise pas les droits) |
| Drives imbriqués | Un seul enregistrement, liste des drives qui le servent, lien dans `Sharings` (`adr.md:240-270`, `381-396`) | Rien de prévu : la racine interne oscille entre « Drives partagés » et le dossier du drive externe ; chaque ligne n'a qu'un flux | **⚠ nous** (3, M3) |
| Drive dont la racine est un fichier | Représenté par le fichier (`adr.md:199-201`, `371-373`) | Ligne créée comme **dossier** (`store.rs:1402-1420`), corrigée seulement quand le flux renvoie le fichier ; jamais testé | **⚠ nous** (3, B1) |
| Drapeaux de fonctionnalité | Deux drapeaux d'instance, gel des drives (`adr.md:746-820`) | Aucun : drives toujours actifs | **≠ voulu** (pas de version déployée à protéger) ; à reconsidérer avant une diffusion large (3, B6) |
| Propriétaire sur une autre stack | Non détecté, non garanti (`adr.md:819-820`, `870-873`) | Instance hôte lue dans la liste (`engine.rs:774-776`), utilisée pour la route `move` ; 502 → tout le cycle en échec | **=** sur le constat ; **⚠ nous** sur le blocage silencieux (3, H4) |
| Permissions, consentement | Permission `io.cozy.sharings` + doctype d'exclusions, nouveau consentement (prérequis cozy-stack#5360, cozy-desktop#2522, `adr.md:775-779`, `850-853`) | Portée `io.cozy.files io.cozy.settings:GET io.cozy.apps:GET` (`app/src/main/oauth.ts:12`), suffisante pour la liste, les flux et les références (`web/files/references.go:54-55`) | **≠ voulu** : rien à demander de plus tant qu'on n'ajoute ni temps réel `io.cozy.sharings` ni exclusions |
| Coût de N flux d'une même instance | Accepté, piste « un flux par instance » (`adr.md:892-900`) | Même coût, toutes les 30 s par drive ; jamais mesuré avec des drives d'organisation | **=** ; à mesurer (3, M4) |

## 3. Idées et risques à reprendre chez nous

Méthode de vérification : lecture du code (références ci-dessous) et des scripts de test existants
(`tests/core/drives-in-container.sh`, `sharing-in-container.sh`, `revoke-in-container.sh`, `tests/core/edge.py`).
**Aucun de ces scénarios n'a été exécuté pour ce document.** Les identifiants `EDGE-SD-NN` sont proposés ;
`edge.py` tourne sur l'instance vide `edge`, sans drive : il faudra soit un second compte propriétaire (`edge`
partage un drive avec `edge2`), soit lancer ces scénarios sur le jeu `sharing` (alice, bob, claire).

### Priorité haute

**H1. Dossier qui entre dans un drive : ses fichiers n'arrivent jamais.**
- Scénario : alice (propriétaire) déplace `Rapports/` (avec fichiers et sous-dossiers) de son Drive personnel vers
  « Drive Équipe » ; ou bob, membre de deux drives d'alice, déplace un dossier de l'un à l'autre (même
  identifiant). Claire, membre du seul drive de destination, voit le dossier et ses sous-dossiers, **vides**.
- Pourquoi : la stack ne réécrit que les documents de dossiers lors d'un déplacement (`model/vfs/couchdb_indexer.go:437-477`,
  `MoveDir`), et filtre le flux d'un drive par chemin (`web/files/files.go:2324-2339`) : les fichiers, inchangés,
  ne sont jamais émis (`adr.md:78-79`).
- Chez nous : non géré. Vérifié : `api.rs` n'a aucune route de listage de dossier ; le montage lit seulement la
  base (`fs.rs:234-249`) ; `apply_changes` n'insère que ce que le flux donne. Contenu manquant **en silence**
  jusqu'à ce que chaque fichier soit modifié.
- Action : test **EDGE-SD-01** (dossier avec fichiers déplacé dans le drive côté propriétaire, puis vu par un
  membre) ; code : pour un dossier reçu d'un flux de drive et inconnu de la base (ou dont la ligne vient d'un
  autre flux), lister son contenu par `GET /sharings/drives/:id/:dir-id` (paginé) et ses sous-dossiers, dans le
  même cycle, avant la planification ; un échec de listage fait échouer le cycle (comme eux, `adr.md:468-475`).

**H2. Déplacement entre deux drives du même propriétaire (même identifiant) : résultat dépendant de l'ordre des flux.**
- Scénario : un fichier épinglé (ou ouvert) passe de « Drive Équipe » à « Drive Projets » (fait par un autre
  appareil). Si le flux source est lu avant le flux de destination, la ligne propre est **supprimée à
  l'ingestion** avec son cache (`store.rs:2463-2471`, `2528-2546`), puis recréée par le flux de destination : nouvel
  inode, contenu retéléchargé à la demande, **épinglage perdu**. Pour un dossier : le dossier et ses sous-dossiers
  sont supprimés puis recréés, mais les **fichiers** gardent `feed = drive:<source>` (ils ne sont dans aucun des deux
  flux) : écritures envoyées par les routes du mauvais drive (refus 403/404), droits du mauvais drive pour
  `EACCES`, et **suppression** de ces lignes si le drive source est retiré plus tard (`recovery.rs:280-309`).
- Chez nous : l'ordre est celui de `sharing_id` (`store.rs:1460-1471`), donc arbitraire ; chaque page est validée
  seule (`sync.rs:47-75`). Le test `core-drives` couvre le déplacement fait **par nous** (adopté par
  `adopt_drive_move`, qui corrige le `feed` des descendants, `drives.rs:155-160`), pas celui reçu d'un autre
  appareil.
- Action : tests **EDGE-SD-02** (fichier épinglé déplacé entre deux drives par un autre client : même inode,
  toujours épinglé, aucun téléchargement) et **EDGE-SD-03** (dossier avec fichiers déplacé de même, puis
  modification locale d'un de ses fichiers : envoyée par le bon drive) ; code : **ingestion en deux temps par
  tour** (toutes les créations / modifications de tous les flux, puis les suppressions des flux de drives, qui ne
  touchent que les lignes dont le `feed` n'a pas changé entre-temps) ; quand un dossier arrive par un autre flux,
  réattribuer le `feed` de ses descendants (comme `adopt_drive_move`). Notre identité par identifiant rend le
  rapprochement de leur décision 5 trivial pour ce cas.

**H3. Drive retiré pendant qu'un élément a été déplacé localement hors du drive (ou dans le drive).**
- Scénario : hors ligne, bob déplace `Drive Projets/plan.odt` (en cache, non modifié) dans `Documents/` ; alice
  retire bob ; au retour du réseau, la découverte retire le drive avant l'envoi du déplacement.
- Chez nous : `local_move` ne change pas `feed` (`store.rs:1552-1595`) ; `retire_share` supprime toutes les lignes
  `feed = drive:<id>` et leur cache, et ne récupère que les **envois de contenu** (`recovery.rs:250-309`). Le fichier
  **disparaît de `Documents/`**, sans copie dans « Récupérés » (il n'avait pas d'envoi en attente). Inverse : un
  élément du Drive personnel déplacé dans le drive (déplacement en attente) garde `feed = personal`, survit au
  retrait mais son parent visible disparaît (ligne orpheline, invisible, opération vouée à l'échec). Les dossiers
  créés hors ligne, renommages et déplacements en attente du drive sont abandonnés sans trace. Le catalogue liste
  « déplacement vers un drive retiré entre-temps » comme non couvert (`docs/tests/catalogue.md:330`).
- Action : test **EDGE-SD-04** (variante de `revoke-in-container.sh` : déplacement hors ligne hors du drive puis
  retrait ; le fichier doit rester dans `Documents/` ou arriver dans « Récupérés ») ; code : dans `retire_share`,
  traiter selon la **zone visible** (un élément sorti du drive devient une création dans sa destination, avec le
  contenu du cache s'il existe ; un élément entré dans le drive revient à sa place distante), comme leur
  `adr.md:434-444`.

**H4. Un drive injoignable bloque tout, sans être nommé ; un drive refusé mais listé est sauté en silence.**
- Scénario A : le propriétaire est sur une autre stack, en panne : `502` sur `/sharings/drives/:id/_changes`
  → `Error::Unavailable` → tout le cycle échoue (`engine.rs:238-256`, `575-600`) : **aucune** planification ni envoi,
  Drive personnel compris, état « Serveur Twake indisponible », sans nom de drive, éventuellement des jours.
  Pendant ce temps, les pages déjà lues (flux personnel, autres drives) sont appliquées à la base et visibles
  (suppressions comprises).
- Scénario B : révocation dont la notification s'est perdue (`adr.md:121-128`) : drive listé, flux en 403. Chez nous
  le cycle continue sans ce flux (`engine.rs:241-253`), la découverte est relancée à chaque tour (jusqu'à 6 par
  cycle), seul le journal le dit ; le drive reste figé indéfiniment, ses modifications locales échouent en 403.
  C'est aussi un cas où l'on **planifie avec des flux partiels**.
- Action : test **EDGE-SD-05** avec `FaultProxy` (502 sur `_changes` d'un drive : état qui nomme le drive, autres
  zones ?) ; code : état `drive_unavailable {drive, status, since}` et activité ; **question pour Ben** : bloquer
  tout (leur choix, sûr pour les déplacements entre flux) ou continuer les autres zones en **différant** les
  suppressions et restaurations qui pourraient être la moitié d'un déplacement vers le drive manquant (même
  propriétaire) — notre modèle par identifiant le permet ; sans exclusions, il faut une échappatoire (par
  exemple « mettre ce drive en pause » côté poste).

**H5. Déplacement entre instances interrompu : doublons ou faux « refus ».**
- Scénario : bob déplace un fichier de son Drive vers le drive d'alice ; la réponse de `POST /sharings/drives/move`
  se perd (coupure, délai). Si la source est déjà détruite, la reprise reçoit 404 → opération `failed`, activité
  « the server refused the move » (`ops.rs:1099-1121`) ; la suppression de l'ancienne identité arrive par le flux,
  la ligne (avec base) passe en « disparue du serveur », le planificateur la **recrée** (règle d'EDGE-DL-03) à côté
  de la copie faite par la stack → doublon suffixé. Si la stack copiait encore, la reprise refait une copie, que la
  stack renomme en silence (`adr.md:136-137`), puis notre `PATCH` de nom (`drives.rs:179-187`) entre en conflit.
- Action : test **EDGE-SD-06** (étendre `FaultProxy` d'un mode « transmettre puis couper la réponse » ;
  un seul exemplaire à la destination, aucune activité `forbidden`) ; code : avant de rejouer un `DriveMove` après
  un échec ambigu (réseau, 5xx), vérifier la source (`file_meta`) ; si elle a disparu, chercher à la destination un
  élément de même nom et même md5 et l'**adopter** (même logique que `adopt_drive_move`) ; idem leur
  `adr.md:440-443`.

### Priorité moyenne

**M1. Deux drives de même nom (ou ne différant que par la casse).**
- Scénario : bob reçoit « Projet » d'alice et « Projet » de claire. Sous Linux, `ls` montre deux « Projet » ;
  toute recherche par nom renvoie le premier (`store.rs:826-837`, `ORDER BY ino LIMIT 1`) : le second drive est
  **inaccessible**. Sous Windows/macOS, « Projet » et « projet » entreraient aussi en collision (drives pas encore
  branchés dans `twake-vfs-windows`, qui ne lit que le flux personnel, `engine.rs:1136` du crate Windows).
- Action : test **EDGE-SD-07** ; code : nom local de substitution `Projet (2)` pour les racines de drives (réutiliser le
  mécanisme de `names.rs` qui montre déjà un nom local en gardant le nom du serveur, ADR 020), attribué au premier
  enregistré, stable ; comparer avec `names::fold_key` (casse + NFC) ; traiter les retraits **avant** les nouveaux
  drives dans `discover_shares` (`engine.rs:733-806`), comme `adr.md:176-186`.

**M2. Droits passés en lecture seule avec des modifications en attente.**
- Scénario : bob modifie un fichier hors ligne ; alice le passe en lecture seule ; au retour, l'envoi reçoit 403 →
  `failed` définitif (`ops.rs:862-879`). Si alice modifie ensuite le fichier, le planificateur crée une copie de
  conflit et tente de l'**envoyer** dans le drive (403 encore) : copie locale impossible à synchroniser. Si alice
  rend les droits, rien n'est réessayé tant que l'utilisateur ne fait pas « Réessayer ». Manque listé dans le
  catalogue (`docs/tests/catalogue.md:184-186`).
- Action : test **EDGE-SD-08** ; code : (a) relancer automatiquement les opérations `failed` en 403 d'un drive quand
  la découverte voit `read_only` passer à faux (plus précis que leur essai toutes les 10 min) ; (b) dans un drive en
  lecture seule, ne pas envoyer de copie de conflit ; **question pour Ben** : la version locale part-elle dans
  « Récupérés » (cohérent avec ADR 021) et faut-il une action « Annuler » (retour à l'état du serveur) à côté de
  « Réessayer » (extension de L.2), avec une alerte **par drive** plutôt qu'une par opération ?

**M3. Drives imbriqués.**
- Scénario : bob est membre de « Drive Équipe » et d'un drive « Équipe/Compta » imbriqué (la stack sait les créer :
  `web/sharings/drives.go:308-421`). La racine interne est rattachée à « Drives partagés » par la découverte
  (`store.rs:1402-1420`), mais au dossier du drive externe quand le flux externe la renvoie (révision changée) :
  elle change de place. Chaque ligne n'a qu'un `feed` (celui du premier flux qui l'a apportée) : retirer le drive
  externe supprime le contenu du drive interne apporté par le flux externe (`recovery.rs:309`), que le flux
  interne ne renverra pas (sa position est déjà passée).
- Action : test **EDGE-SD-09** (jeu de données avec un drive imbriqué) ; **question pour Ben** : une seule
  représentation (dans le drive externe, comme eux) ou deux ; code minimal : liste des drives qui servent une ligne,
  ou au moins ne pas supprimer au retrait une ligne qu'un autre flux de drive actif sert encore.

**M4. Coût des flux de drives d'organisation.**
- Chaque flux de drive renvoie toute l'activité de l'instance du propriétaire (les documents hors drive comme
  suppressions, `adr.md:892-900`). Un membre de 20 drives d'une même organisation lit 20 fois cette activité toutes
  les 30 s (`main.rs:78-80`). Jamais mesuré.
- Action : mesure (jeu avec un propriétaire très actif et N drives) ; pistes : intervalle plus long pour les
  drives sans activité, temps réel par drive (`/sharings/drives/:id/realtime?background=true`), et à terme un
  flux par instance propriétaire (contribution possible, voir § 5).

**M5. Déplacement entre instances fait par un autre appareil (nouvel identifiant).**
- Scénario : bob déplace depuis Drive web un fichier épinglé de son Drive vers le drive d'alice. Chez nous :
  suppression + création ; le contenu est retéléchargé, l'épinglage perdu ; s'il y avait une modification locale
  en attente, restauration impossible (source détruite) puis recréation : doublon.
- Action : test **EDGE-SD-10** ; code (léger) : dans un même tour, si une création reçue a le même md5 qu'une ligne
  supprimée dans ce tour, reprendre son cache et son épinglage (leur `adr.md:464-466`) ; le rapprochement complet par
  date de création attend cozy-stack#5567.

**M6. Fichier modifié par un membre pendant que le propriétaire le met à la corbeille.**
- Le flux du drive émet une **suppression** (pas un document en corbeille, `files.go:2339`) ; la règle « modifié |
  supprimé → restaurer » (architecture § 4.4) passerait par la route de restauration du drive pour un élément qui
  n'est plus dans le drive : probablement 403 → `failed`, modification bloquée. Non vérifié.
- Action : test **EDGE-SD-11** ; selon le résultat, recréer le fichier dans le drive (nouvel envoi) plutôt que
  restaurer.

### Priorité basse

- **B1. Drive dont la racine est un fichier** (`drive_root_type: file`) : `ensure_drive_root` crée une ligne de type
  dossier (`store.rs:1406-1407`), corrigée par le flux seulement. Test **EDGE-SD-12** (lecture, écriture, renommage
  refusé).
- **B2. `path` indispensable dans `fields`** (`api.rs:27`) : sans lui, la stack émettrait chaque dossier d'un drive
  comme une suppression (`files.go:2331-2339`). Ajouter un test unitaire ou un commentaire qui le verrouille.
- **B3. Chemin illisible côté stack = suppression** : quand la stack ne sait pas calculer le chemin d'un fichier
  (parent illisible), le flux du drive l'émet comme supprimé (`files.go:2331-2339`) ; leur `adr.md:357-363` suppose
  au contraire un document sans chemin. À signaler en amont (§ 5) ; chez nous, la suppression d'une ligne propre
  ferait disparaître le fichier jusqu'à sa prochaine modification.
- **B4. Temps réel des drives** : latence de 30 s aujourd'hui. Si on l'ajoute, `background=true` pour ne pas marquer
  le partage comme vu (`adr.md:477-478`).
- **B5. Documentation** : `core/README.md` (« Comblement des manques ») dit qu'un drive est retiré « absent de la
  liste et refusé par son flux, **ou** flux en 403/404 » ; le code exige les deux (`engine.rs:241-253`, `782-806`).
  Corriger la phrase.
- **B6. Drapeaux et propriétaires sur une autre stack** : rien ne détecte une stack propriétaire qui n'a pas les
  correctifs attendus (même limite chez eux, `adr.md:870-873`). **Question pour Ben** : un réglage pour désactiver
  les drives partagés (au moins pour le support) ?
- **B7. Exclusions côté stack (cozy-stack#5470)** : si Settings propose des exclusions pour **notre** client OAuth, la
  stack filtrera nos flux sans que nous le sachions (dossiers disparus du flux). **Question pour Ben** : suivre ce
  ticket et décider si nous lisons ce doctype ou si notre type de client doit en être exclu.

## 4. Prérequis côté stack qu'ils listent

| Ticket | Sujet | Nous concerne ? |
|---|---|---|
| cozy-stack#5359 | Chemins des documents de drive à partir de la racine du drive | **Non** : nous travaillons par identifiant et `dir_id` |
| cozy-stack#5655 | Plus de raccourci `.url` pour les drives, raccourcis existants supprimés | **Contourné** : raccourcis masqués (`hidden_sql`, 2.4) ; leur suppression ne gêne pas |
| cozy-stack#5555 | Route `move` avec nom de destination et révision, refus des conflits, nouveaux identifiants renvoyés | **Oui** : nous envoyons un `PATCH` de nom après le déplacement (`drives.rs:179-187`) et laissons le flux ramener les descendants ; aiderait H5 |
| cozy-stack#5557 | La route renvoie le dossier déplacé quand son nom était pris | **Oui** : `adopt_drive_move` s'appuie sur la réponse |
| cozy-stack#5635 | Un déplacement par copie ne détruit pas ce qui a changé dans la source entre-temps | **Oui**, côté serveur, pour tous les clients (perte possible de la modification d'un autre membre) |
| cozy-stack#5567 | Dates et métadonnées gardées entre instances | **Oui** (dates affichées, et rapprochement M5) ; l'historique des versions reste perdu (déjà signalé, C.2 / 6.2) |
| cozy-stack#5573 | Fichiers bloqués par l'antivirus masqués du flux d'un drive pour un client de bureau | **Oui** : aucun traitement du `451` chez nous (pas d'occurrence dans `core/`) ; un fichier bloqué épinglé serait réessayé |
| cozy-stack#5556 | Codes d'erreur lisibles sur les routes de drive (dont « drive géré par une autre app ») | **Oui** : distinguerait droits insuffisants / partage terminé (H4, M2) |
| cozy-desktop#2529 | Document impossible à mettre à la corbeille → dossier système | Non : notre équivalent est « Récupérés » (ADR 021) |
| cozy-desktop#2528 | Ne jamais suivre de lien symbolique | Déjà fait : liens refusés (EDGE-MT-03) |
| cozy-desktop#2546 | Chemin ignoré sans suppression enregistrée | Non (pas de chemins ignorés de ce type) |
| cozy-stack#5360, cozy-desktop#2522 | Mise à jour de la portée OAuth d'un client connecté | **Seulement si** on ajoute temps réel `io.cozy.sharings` ou exclusions ; utile de toute façon pour toute nouvelle permission |
| cozy-stack#5622, #5470, cozy-client#1872, cozy-desktop#2523, cozy-settings#931 | Doctype d'exclusions et son filtrage | Pas pour nos besoins ; risque B7 |

## 5. Où notre conception diffère et pourrait intéresser leur équipe

À lister seulement (contribution en amont plus tard ; personne n'a été contacté).

1. **Identité = identifiant serveur** (ADR 003) : le rapprochement « par identifiant » de leur décision 5 et la
   réécriture des chemins (prérequis #5359) deviennent inutiles ; renommer ou déplacer la racine chez le
   propriétaire ne change rien chez nous.
2. **Drives possédés et `PATCH` à 422** : la stack refuse un `PATCH` qui traverse la frontière d'un drive possédé
   (`files.go:2747-2791`) ; leur décision 1 ne le mentionne pas. Notre réponse : enregistrer les drives possédés
   et passer par `/sharings/drives/move` (ADR 019).
3. **Retrait d'un drive confirmé par deux sources** (absent de la liste **et** flux refusé) : robuste à une liste
   tronquée et à une liste lue au mauvais moment, tout en évitant de bloquer sur un drive listé mais refusé.
4. **« Récupérés » dans le Drive personnel** plutôt que la corbeille du système : les modifications non envoyées
   d'un drive retiré survivent à la perte du poste et se retrouvent sur tous les appareils (ADR 021).
5. **Refus immédiat (`EACCES`) au niveau du VFS** pour la lecture seule et pour les racines de drives : pas de
   modification orpheline à rattraper ; la limite Windows (contenu non refusable par Cloud Files) rejoint leur
   analyse `adr.md:664-671`.
6. **Pas de nouvelle permission** : la liste des drives, les flux et les références ne demandent que
   `io.cozy.files` ; une interrogation toutes les 60 s suffit pour les droits et les fins.
7. **Envoi des changements locaux seulement après un tour complet de tous les flux** : c'est déjà notre
   comportement (sauf H4-B), leur « dernière étape » (`adr.md:586-594`).
8. **Déplacement entre instances** : la ligne garde son inode et son contenu en cache sous la nouvelle identité,
   les descendants reviennent par le flux de destination, `rename` par-dessus un élément d'un autre drive
   répond `EXDEV` (ADR 019).
9. **Pour la stack** (à proposer avec eux) : (a) émettre aussi les fichiers d'un dossier qui entre dans un drive,
   ou une indication « dossier à relister » (H1) ; (b) ne pas transformer en suppression un document dont le
   chemin n'a pas pu être calculé (B3) ; (c) un flux par instance propriétaire servant tous les drives du membre
   (`adr.md:899-900`, M4) ; (d) la boîte de dialogue de Drive web sur l'historique lors d'un déplacement vers une
   autre instance (décision 6.2 de Ben).

## 6. Suite donnée (2026-12-22)

Décisions de Ben du 2026-12-22 (`points/session-principale-2026-12.md` § 2.6) : P33 (chantier lancé), P34 (un drive injoignable :
continuer les autres zones, ne différer que les suppressions), P35 (drive passé en lecture seule : pas de copie de
conflit dans le drive, notre version dans « Récupérés », nouvel essai toutes les 10 min, une alerte par drive
« Envoyer maintenant / Annuler »).

Données de test : l'instance `edge2` (créée par `bin/stack reset edge`, avec `edge`) possède des drives partagés
avec `edge`, créés neufs à chaque exécution de `ONLY=edge tests/core/run.sh` par `tests/core/edge_drives.py`
(invitations acceptées via Mailpit), puis supprimés : « Drive A », « Drive B » (même propriétaire), « Drive
Retiré », « Drive Lecture », et deux « Projet » ; pour P50, « Drive Englobant » avec le drive « Drive Compta » à l'intérieur, et un dossier partagé (partage synchronisé, accepté par le formulaire d'autorisation d'edge) dont un sous-dossier est le drive « Drive Interne ». Les jeux `alice`, `bob`, `claire` ne sont pas touchés.

| Risque | Cause | Correction | Test | Résultat |
|---|---|---|---|---|
| **H1** dossier entré dans un drive sans ses fichiers | la stack ne réécrit que les dossiers et filtre le flux du drive par chemin | un dossier reçu d'un flux de drive et **inconnu** de la base est listé par `GET /sharings/drives/:id/:dir` (toutes les pages, sous-dossiers inconnus aussi), son contenu ajouté à la page, appliqué dans la même transaction ; pas au premier tirage d'un drive, quel que soit son nombre de pages (le flux le donne en entier) : sa position de départ est gardée, et ce qui a changé pendant la lecture est relu ensuite, chaque dossier listé ; un échec de listage fait échouer la lecture du flux, sauf un dossier introuvable (404), sauté tant que la racine du drive répond et laissé inconnu de la base (donc listé si le flux le redonne) : la stack peut refuser à un membre tous les dossiers et fichiers d'un drive (404) alors que son flux répond encore, donc la racine est demandée avant une première lecture et à chaque dossier introuvable, et un drive refusé n'ajoute rien (`sync.rs::pull_feed`, `sync.rs::check_opens`, `sync.rs::list_entered_folders`, `api.rs::list_dir`) | `sync.rs::folder_entering_a_drive_is_listed`, `sync.rs::first_pull_of_a_drive_only_lists_what_entered_meanwhile`, `sync.rs::a_folder_gone_before_it_is_listed_does_not_stop_the_drive`, `sync.rs::a_folder_that_comes_back_is_listed`, `sync.rs::a_drive_whose_root_is_refused_adds_nothing`, **EDGE-SD-01** (dossier déplacé par le propriétaire depuis son Drive personnel) | ✅ |
| **H2** déplacement entre deux drives du même propriétaire selon l'ordre des flux | chaque page appliquée seule, suppressions comprises | **ingestion en deux temps** : les suppressions des flux de drives vont dans `deferred_deletes` (schéma v6) et ne sont appliquées qu'après la lecture de tous les flux du tour, seulement aux lignes encore attribuées au flux qui les a signalées ; une création dans un autre flux annule la suppression en attente. Un dossier arrivé par un autre flux emmène ses descendants (`feed` mis à jour), y compris les fichiers que le flux de destination ne renvoie pas | `drives.rs::move_between_two_drives_keeps_the_rows_whatever_the_feed_order`, **EDGE-SD-02 / 02b** (fichier épinglé, les deux ordres : même inode, toujours épinglé, rien de retéléchargé), **EDGE-SD-03** (dossier, puis modification locale envoyée par les routes du bon drive) | ✅ |
| **H3** drive retiré avant l'envoi d'un déplacement hors du drive | `retire_share` supprimait toutes les lignes du flux | au retrait, ce qui a été sorti du drive (déplacement non envoyé) reste à sa destination comme **nouvel élément** : dossiers recréés, fichiers envoyés avec leur modification en attente ou, à défaut, la copie du cache ; un fichier dont le contenu n'est pas sur le poste ne peut pas être gardé (compté `unavailable`, activité `moved_out_kept`). Ce qui avait été rangé **dans** le drive revient à sa place sur le serveur ; un élément créé ailleurs puis rangé dans le drive suit les créations du drive (« Récupérés ») | `recovery.rs::removed_drive_keeps_what_was_moved_out`, **EDGE-SD-04** | ✅ |
| **H4** un drive injoignable bloque tout | une erreur 5xx d'un flux de drive faisait échouer tout le cycle | un flux de drive en 5xx/429 (ou refusé 403/404 alors que le drive est encore listé) est **sauté** : Drive personnel et autres drives continuent (planification et envois compris) ; les suppressions des autres drives **du même propriétaire** attendent (l'élément a pu partir dans le drive illisible), sauf si le drive est refusé (403/404) : un refus n'est pas une panne, l'élément parti dans un drive qui nous est refusé est perdu pour nous et le serveur le garde (Ben, 2026-12-30, `points/contrib-mmaudet.md` Q11, **EDGE-SD-15**) ; état `error`, `error_kind: drive_unavailable`, liste `drives_unavailable` qui nomme le drive, activité `drive_unavailable` / `drive_available`, nouvel essai avec délai croissant | `drives.rs::deletions_wait_while_a_drive_of_the_same_owner_is_unreadable`, **EDGE-SD-05** (502 sur le flux du drive A : fichier personnel envoyé, nouveau fichier du drive B reçu, déplacement B → A retenu puis retrouvé avec le même inode) | ✅ |
| **H5** reprise d'un déplacement entre instances interrompu | une reprise refaisait la copie (« nom (2) ») ou recevait 404 ; la suppression de la source arrivée par le flux faisait restaurer puis recréer l'élément | un déplacement entre drives déjà tenté (`attempts > 0`) vérifie d'abord : même instance → l'élément est-il déjà dans le dossier de destination ; entre instances → source disparue et copie (même nom ou nom suffixé, même md5 pour un fichier) à la destination : la copie est adoptée ; source encore là (destruction ratée côté serveur) : la source est mise à la corbeille, la copie adoptée (fichiers seulement). Le planificateur ne restaure pas un élément dont un tel déplacement est en cours | `ops.rs::retried_cross_instance_move_adopts_the_copy_already_made`, **EDGE-SD-06** (mandataire qui transmet le déplacement puis répond 502) | ✅ |
| **M1** deux drives de même nom | aucune désambiguïsation | nom local unique sous « Drives partagés » : le premier enregistré garde le nom, les suivants « Nom (2) »… (comparaison sans casse ni normalisation), stable d'une découverte à l'autre ; le flux ne renomme plus la racine d'après le dossier du propriétaire ; les retraits passent avant les nouveaux drives | `drives.rs::drives_with_the_same_name_get_distinct_local_names`, **EDGE-SD-07** | ✅ |
| **M2 / P35** drive passé en lecture seule avec des modifications en attente | 403 → `failed` définitif ; copie de conflit envoyée dans le drive | 403 d'un drive → opération **`refused`** (gardée, contenu lisible), nouvel essai toutes les 10 min, tout de suite quand la découverte voit le drive redevenir inscriptible (activité `drive_writable`) ; **une** alerte `write_refused` par drive ; un refus déclenche une découverte (droits à jour). Conflit dans un drive en lecture seule : pas de copie de conflit, la version du serveur reste, la nôtre part dans « Récupérés/<drive> » (activité `recovered`). RPC `drives.refused`, `drives.refused.send` (« Envoyer maintenant »), `drives.refused.cancel` (« Annuler » : contenus dans « Récupérés/<drive> », éléments revenus à la version du serveur) ; état `refused_ops`, `drives_refused` | `ops.rs::writes_refused_by_a_drive_are_kept_and_retried`, `planner.rs::read_only_drive_conflict_goes_to_recovered`, `recovery.rs::cancelled_refused_writes_are_recovered`, **EDGE-SD-08** | ✅ (service) ; écran de l'appli non fait (types dans `contract.ts`) |
| **M3 / P50** drives imbriqués | la racine intérieure oscillait entre « Drives partagés » et le drive englobant ; une ligne n'a qu'un flux | **une seule représentation** (décision de Ben, P50 ; ADR 027) : un drive dans un autre drive (racine arrivée par le flux englobant) ou dans un dossier partagé avec nous (copie reconnue par la relation `XorID` des identifiants) n'est montré que là ; son flux n'est pas lu, ses lignes restent celles de l'endroit englobant (un seul téléchargement) ; lien symbolique relatif dans « Drives partagés » (local, jamais envoyé, non supprimable) ; drive englobant quitté ou racine sortie : sous-arbre rendu au drive intérieur (mêmes lignes, cache, épinglages) ; droits effectifs (drive intérieur modifiable dans un englobant en lecture seule) | `nested::tests` (9), **EDGE-SD-12**, **EDGE-SD-13** | ✅ (Linux) ; Windows : à faire avec les drives partagés de `twake-vfs` (raccourcis `.lnk`, ADR 027) |
| M4 coût des flux d'organisation | — | non mesuré | — | ouvert |
| M5, M6, B1-B7 | — | non traités | — | ouverts |

Limites connues : la suppression d'un drive retiré efface encore sans trace les renommages et dossiers vides créés
hors ligne dans ce drive (rien de leur contenu n'est perdu : les fichiers passent par « Récupérés ») ; un élément
créé hors ligne dans un dossier lui-même créé hors ligne, le tout rangé dans un drive retiré, peut rester orphelin (cas
très rare, non testé) ; l'écran « refusées » de l'appli n'affiche pas encore les refus des drives.
