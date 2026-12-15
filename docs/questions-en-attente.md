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

## Tranché par Ben le 2026-12-15 (quatrième passage)

F.1 (éditeur qui envoie lui-même : seulement après une bascule, document sans fichier dans le dossier Twake Drive
du poste), F.2 (retour avec vrai conflit : la fenêtre reste sur notre version, la copie de conflit rouverte en
collaboratif, bandeau « ouvrir sa version ») et F.3 (préférence « Édition collaborative » désactivable gardée) :
**oui**.

**Plus aucun point en suspens au 2026-12-15.** Les développements reprennent.
