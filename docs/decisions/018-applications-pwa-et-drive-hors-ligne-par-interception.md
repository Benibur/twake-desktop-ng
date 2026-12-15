# 018 — Applications Twake en fenêtres, et Drive hors ligne par interception des requêtes

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (agent, à valider par Ben). Détail : `architecture/applications-pwa.md`._

## Contexte
Le cahier des charges (§ 5) demande d'ouvrir toutes les applications Twake dans des fenêtres de type PWA, et que
Twake Drive fonctionne hors ligne à partir de l'arborescence et du cache du service de synchronisation. Constats
(code et expériences du 15 décembre) :
- l'application web Twake Drive n'a **aucun mode hors ligne** : cozy-client avec un seul `StackLink` qui refuse
  tout quand `navigator.onLine` est faux, pas de PouchLink, pas de *service worker* ;
- la plateforme ne donne un code de session (connexion sans mot de passe) qu'aux jetons de **portée maximale**
  d'un client certifié « flagship » ; le jeton de l'appareil reçoit 401 ;
- en Electron 45, sans aucun réseau, Drive **inchangé** s'affiche quand ses requêtes `https` sont interceptées
  (`protocol.handle`) et servies localement, à condition de forcer `navigator.onLine` à vrai dans la page.

## Options
Connexion : S1 garder la session web ouverte pendant l'assistant ; S2 code de session depuis le jeton de
l'appareil (exige un jeton qui peut tout faire, certifié par e-mail) ; S3 second login.
Hors ligne : A PouchLink dans Drive (Drive à modifier, seconde copie, écritures de fichiers non couvertes) ;
B point de réplication CouchDB local (pas de client sans A) ; **C interception des requêtes de la fenêtre et
réponses depuis le service** ; D fenêtre Drive à nous, cache seul, *service worker*.

## Décision proposée
- Une fenêtre par application sur son adresse web, dans **une partition persistante commune**
  (`persist:twake-apps`), sans pont IPC ; liens vers les autres applications de l'espace dans leurs fenêtres,
  tout le reste dans le navigateur.
- **S1** : la page de connexion de l'étape OAuth de l'assistant est chargée dans cette partition ; la session web
  (« Se souvenir de moi ») ouvre ensuite toutes les applications ; la déconnexion de l'appareil la supprime.
  Les applications gardent leur jeton propre ; le jeton OAuth de l'appareil ne leur est jamais donné.
- **Option C** pour Drive : en ligne, les requêtes passent ; hors ligne, le processus principal les sert à
  partir du service (documents complets dans SQLite, contenus du cache) et d'un cache des dernières réponses ;
  les écritures deviennent des opérations sur le montage, envoyées par la file du service (un seul envoyeur,
  comme l'ADR 016). Lecture seule d'abord, écritures ensuite.
- Autres applications : en ligne seulement en v1, page « a besoin du réseau » et rechargement au retour.
- Aucun port TCP ; réponses locales réservées aux origines des applications de l'espace et aux doctypes que
  leur manifeste autorise.

## Conséquences
- Pas de modification de Twake Drive ni de la plateforme ; la fenêtre voit exactement l'état du poste.
- Il faut imiter environ 25 routes et un sous-ensemble de Mango, et suivre les versions de Drive (tests de
  contrat sur le trafic enregistré).
- Le service garde le document complet de chaque élément (plus de place, flux plus lourd : à mesurer).
- La colonne « Disponibilité » de la maquette n'existe pas dans Drive : contribution en amont ou retrait.
- L'assistant change de comportement (la session web est gardée) ; une session expirée (30 jours sans usage)
  ramène la page de connexion dans la fenêtre.
- La piste B (§ 9.1 du dossier d'architecture) reste ouverte pour les applications qui répliquent déjà avec
  PouchLink.
