# 021 — Rien n'est perdu : dossier « Récupérés » (plantage, partage retiré)

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé. Prolonge l'architecture § 4.1 (4) et la décision de Ben sur le dossier
« en attente d'envoi » (jamais nettoyé)._

## Contexte
Deux situations pouvaient laisser du contenu local sans destination :
- **arrêt brutal** du service pendant qu'une application écrit : le fichier de travail reste dans le dossier
  « en attente d'envoi » sans opération qui le référence (il était laissé en place, jamais listé ni traité) ;
- **partage retiré** (drive partagé révoqué, quitté ou supprimé) alors que des modifications n'étaient pas encore
  envoyées : leur destination n'existe plus et le service n'a plus le droit d'y écrire.

## Décision proposée
- **Au démarrage du montage**, rapprochement du dossier « en attente d'envoi » avec la file :
  - nouveau fichier jamais fermé : son contenu reste **à sa place** et part normalement ;
  - fichier existant modifié mais jamais fermé : contenu **copié dans « Récupérés »** (la version du serveur n'est
    pas remplacée par une écriture peut-être partielle) ;
  - fichier ouvert en écriture sans changement : supprimé ;
  - envoi en file dont le contenu a disparu (dossier vidé à la main) : opération retirée, élément revenu à la
    version du serveur, activité `upload_lost`.
- **Partage retiré** : détecté à la découverte des partages (toutes les 60 s, au démarrage, au retour du réseau)
  ou dès que le flux d'un drive répond 403/404 ; un drive absent de la liste n'est retiré que si son flux le
  confirme (une liste incomplète ne fait rien disparaître). Les envois non faits (en attente, en conflit ou
  refusés) partent dans **« Récupérés/<nom du drive> »**, puis les lignes, la position du flux et le cache du
  drive sont supprimés ; activité `share_removed {name, recovered}`.
- **« Récupérés » est un dossier ordinaire du Drive personnel**, créé par une opération (hors ligne compris) :
  les contenus récupérés rejoignent le serveur comme toute création locale, donc restent en sécurité si le poste
  est perdu, et l'utilisateur les retrouve sur tous ses appareils et dans Twake Drive. Noms :
  `<nom> (récupéré AAAA-MM-JJ).<ext>`.

## Conséquences
- Plus aucun contenu local orphelin ; chaque cas laisse une entrée d'activité pour l'interface.
- Le contenu d'un drive qui n'est plus partagé avec nous arrive dans notre propre espace (quota compris) : c'est
  le choix « rien n'est perdu » ; à confirmer par Ben (variante : dossier local seulement, jamais envoyé).
- Tests : `twake-core` (`recovery`, 2 tests), `ONLY=recovery` (14 vérifications), `ONLY=revoke` (9, destructif pour
  le jeu `sharing` : `bin/stack reset sharing` ensuite).

_Note du 2026-12-22 (décisions P33/P35 de Ben)_ : (1) au retrait d'un drive, un élément **sorti** du drive avant que
le déplacement soit envoyé n'est plus perdu : il reste à sa destination comme nouvel élément (contenu : la
modification en attente, sinon la copie du cache ; activité `moved_out_kept`), et un élément rangé **dans** le
drive revient à sa place sur le serveur (EDGE-SD-04). (2) Drive passé en lecture seule (P35) : un conflit de
contenu n'y fait pas de copie de conflit, notre version va dans « Récupérés/<drive> » ; les écritures refusées sont
gardées et réessayées, « Annuler » les range aussi dans « Récupérés/<drive> » (EDGE-SD-08). Tests : `recovery` 4
tests unitaires.
