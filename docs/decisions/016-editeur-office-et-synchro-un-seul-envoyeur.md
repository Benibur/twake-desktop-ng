# 016 — Éditeur Office et service de synchronisation : un seul envoyeur par document

_Date : 2026-12-15 — Statut : proposé (lot 7, agent ; à valider par Ben). Détail : `app/README-office.md` § 6. — **Accepté par Ben le 2026-12-15.**_

## Contexte
Un document Office du Drive peut être modifié par trois chemins : l'éditeur en ligne (le Document Server écrit
les versions sur la plateforme), l'éditeur local de Twake Desktop NG, et le service de synchronisation qui envoie
ce qui change dans le montage. Si deux d'entre eux envoient le même contenu, ou si l'un écrit sur une version
qu'il n'a pas vue, on obtient des doublons, des copies « (2) » côté plateforme ou une version écrasée.

## Options
1. L'éditeur envoie lui-même toujours (`PUT If-Match`), comme le prototype, et le service ignore les fichiers en
   cours d'édition.
2. L'éditeur écrit toujours dans le montage et laisse le service envoyer.
3. **Un seul envoyeur par document, choisi selon le cas** : le Document Server en ligne, le service pour un fichier
   du montage édité en local, l'éditeur seulement quand il n'y a pas de montage.

## Décision proposée
Option 3.
- En ligne : l'éditeur n'écrit rien dans le montage ; le service rapatrie les versions du Document Server.
- Ouvert hors ligne depuis le montage : chaque enregistrement est écrit dans le montage ; le service l'envoie
  (`If-Match`, copie de conflit s'il le faut). L'éditeur vérifie avant d'écrire que le montage a toujours la
  révision ouverte (ou celle de son propre envoi), sinon il écrit une copie de conflit.
- Après une bascule en ligne → local : rien dans le montage avant le retour du réseau (journal privé) ; au retour,
  l'éditeur écrit le fichier une fois le montage à jour de la sauvegarde finale de sa propre session, ou crée la
  copie de conflit comme nouveau fichier.
- Sans fichier dans un dossier Twake Drive du poste : l'éditeur envoie lui-même. Ce cas n'existe **qu'après une
  bascule** en ligne → local (document récupéré dans la mémoire de l'éditeur en ligne) d'un document qui n'a pas
  de fichier synchronisé sur ce poste (macOS avant son intégration, service arrêté) : journal privé, puis
  `PUT If-Match` au retour.
- Retour du réseau avec un vrai conflit (précisé par Ben le 2026-12-15) : notre version devient la copie de
  conflit, l'original garde la version du serveur ; la fenêtre reste sur notre version (la copie, rouverte en
  collaboratif), avec un bandeau « Modifié par … pendant votre absence : ouvrir sa version ».
- Préférence « Édition collaborative » désactivée (toujours en local, gardée) : le verrou d'édition empêche le
  service de remplacer le fichier ouvert ; un changement du serveur donne une copie de conflit à l'enregistrement.

_Vocabulaire : le « montage » désigne le dossier Twake Drive visible dans l'explorateur (pas le cache)._

## Conséquences
- Pas de double envoi ni de version écrasée par construction ; une seule logique de conflit pour le Drive (celle
  du service) dans le cas le plus courant.
- L'éditeur dépend de l'état du service (attributs étendus `user.twake.*`) ; une méthode `item.info` et un verrou
  d'édition (`edit.begin/end`) sont proposés au service.
- Le cas « après bascule » garde l'heuristique D2 bis tant que l'API des sessions OnlyOffice n'existe pas.
