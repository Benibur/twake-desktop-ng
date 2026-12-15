# Questions et points à valider (liste tenue à jour)

_Mise à jour : 2026-12-15, après les retours de Ben. Pour chaque point : ma recommandation entre
parenthèses ; répondre « ok » la valide. Les développements reprennent quand tout est répondu._

## Tranché par Ben le 2026-12-15 (second passage)

- **PWA** : 1.1 cookie de session web gardé dans la session partagée des fenêtres d'applications (ok) ;
  1.2 fenêtre Drive **en lecture seule hors ligne** dans un premier temps (ok) ; 1.3 ADR 018 acceptée.
- **Synchro** : 2.1 gzip, 2.2 heure locale, 2.3 et 2.4 masquer, 2.5 réseau interne Docker, 2.7 cache noyau 5 s :
  ok. 2.6 et 2.8 : sous réserve des explications ci-dessous.
- **Compte** : 3.1 à 3.4 ok (ADR 023 acceptée).
- **Paquets, Windows** : 5.1 à 5.8 ok (ADR 024 acceptée).
- **6.1 API des sessions OnlyOffice** : ne pas l'adresser à l'équipe cozy-stack ; on la développera ensemble et
  on proposera une contribution.
- **6.2 Déplacement vers le drive partagé d'une autre instance** : pas de signalement, mais une **contribution** :
  lors du déplacement dans Drive web, une fenêtre de dialogue prévient que les membres du partage auront accès au
  document et propose de transmettre ou non l'historique du document.

## Tranché par Ben le 2026-12-15 (troisième passage)

A.1, A.2, B.1 à B.5, C.1 à C.3, D.1 (page publique sans mots de passe) et E : **oui**. ADR 002, 004, 007 à 010,
012, 014, 018 à 024 passées en « accepté », 011 en « reporté » ; décisions A1 à A8 acceptées.

## Restent à trancher

- **F.1 Éditeur sans dossier Twake Drive (ADR 016).** Le cas n'existe qu'**après une bascule** en ligne → local :
  le document vient de la mémoire de l'éditeur en ligne, pas d'un fichier du disque. S'il n'a pas de fichier dans
  un dossier Twake Drive de ce poste (macOS avant son intégration, drive non synchronisé, service arrêté),
  l'éditeur garde son travail dans un journal privé et l'envoie lui-même au retour du réseau. (oui ; ADR 016
  reformulée en ce sens)
- **F.2 Retour du réseau quand quelqu'un a modifié le document pendant la coupure.** Notre version devient une
  copie de conflit « … (conflit Ben AAAA-MM-JJ) », l'original prend la version du serveur. La fenêtre reste sur
  **notre travail** (la copie, rouverte en collaboratif), avec un bandeau « Modifié par Alice pendant votre
  absence : ouvrir sa version ». Variante : rouvrir la version du serveur. (rester sur notre copie)
- **F.3 Préférence « Édition collaborative » désactivée** (toujours en local, même en ligne) : à garder ? Si oui,
  un changement fait sur le serveur pendant l'édition donne une copie de conflit au prochain enregistrement.
  (la garder, pour les utilisateurs qui veulent travailler seuls)
