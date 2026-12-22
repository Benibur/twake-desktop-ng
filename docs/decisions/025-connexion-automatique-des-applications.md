# 025 — Connexion automatique des applications Twake par codes de session

_Date : 2026-12-22 — Statut : **accepté par Ben le 2026-12-22 (option A, point d'étape P1, suite P30).**_

## Contexte
Les applications Twake s'ouvrent dans nos fenêtres (partition `persist:twake-apps`, ADR 018) et dans le navigateur.
Jusqu'ici, elles profitaient de la session web ouverte sur la page de connexion de l'assistant (S1,
`applications-pwa.md` § 3.3) : elle ne survivait à un redémarrage que si « Se souvenir de moi » était coché, était
supprimée par la plateforme après 30 jours sans usage, et le navigateur gardait sa propre session (seconde connexion).
cozy-stack offre déjà un mécanisme à l'application mobile Twake : `POST /auth/session_code` avec un jeton de portée
maximale (`*`) d'un client certifié, puis `https://<application>/?session_code=…` ouvre une session. Un client non
certifié qui demande `*` est certifié une fois par l'utilisateur, avec un **code à 6 chiffres reçu par e-mail** saisi
sur la page d'autorisation (`renderConfirmFlagship`, `POST /auth/clients/:id/flagship`) [vérifié : `web/auth/oauth.go`,
`web/auth/flagship.go`, `web/apps/serve.go`]. Aucun changement côté serveur n'est nécessaire.

## Décision (option A)
- **Portée `*`** demandée par l'assistant. La page de l'espace demande le code reçu par e-mail ; l'assistant explique
  cette étape au-dessus du cadre (détection de la page `confirm_flagship` de cozy-stack).
- **Avant d'ouvrir** une application dans une fenêtre sans session web dans la partition, ou dans le navigateur
  (« Ouvrir dans le navigateur », « Ouvrir Twake web », liens vers une application de l'espace) : nouveau code de
  session avec le jeton de l'appareil, ajouté à l'adresse ouverte. Le code est à usage unique, valable une minute ;
  la plateforme le retire de l'adresse par une redirection et pose le cookie de session.
- **Session perdue** (expirée, terminée depuis les paramètres du compte) : la redirection d'une fenêtre vers la page de
  connexion de l'espace est remplacée par l'adresse de l'application avec un nouveau code (au plus une fois par minute
  et par fenêtre ; si cela échoue, la page de connexion s'affiche comme avant).
- **Installations antérieures** (jeton de portée réduite) : la synchronisation continue sans changement. Une nouvelle
  autorisation est proposée dans Préférences › Compte et, une fois, à l'ouverture d'une première fenêtre
  d'application. Elle garde le **même client OAuth** (même appareil dans le compte) ; les nouveaux jetons remplacent les
  anciens dans le coffre ; le service les reprend à son prochain refus (ADR 015). En cas d'échec ou d'abandon, rien ne
  change. Tant qu'elle n'est pas faite, les applications se comportent comme avant (session S1 ou page de connexion).

## Sécurité
- Le jeton de l'appareil reste **dans le coffre du système** (ADR 015) et dans le processus principal : jamais donné à
  une page, à une fenêtre ou au navigateur.
- Les codes ne vont que dans l'adresse ouverte : ni journal (seul l'hôte est noté, événement `session-code`), ni copie
  gardée (`stripSessionCode` sur les réponses enregistrées pour Drive hors ligne et le journal de test), ni réglage.
  Vérifié par les tests de bout en bout (journaux relus).
- **Contrepartie acceptée** : le jeton gardé sur le poste donne accès à **tout l'espace** (comme l'application mobile
  Twake), et non plus seulement aux fichiers, aux réglages en lecture et à la liste des applications. Un logiciel
  malveillant qui lit le coffre de la session de l'utilisateur obtient donc plus qu'avant (il obtenait déjà tous les
  fichiers). Atténuations : coffre du système déverrouillé seulement dans la session de l'utilisateur, révocation par
  « Déconnecter cet appareil » ou depuis Paramètres › Appareils du compte.
- Ouverture dans le navigateur : l'adresse passe sur la ligne de commande du navigateur (lisible un court instant par
  les processus du même poste) ; le code est consommé dès le premier chargement et expire en une minute.
- La certification du client (drapeau `flagship`) reste attachée à ce client : un nouvel appareil la redemande.

## Options écartées
- **B** : garder S1 et rendre la session persistante sans « Se souvenir de moi » : seconde connexion dans le navigateur,
  session perdue après 30 jours sans usage.
- Demander à la plateforme un code de session pour les clients `desktop` sans portée maximale : changement serveur,
  hors de notre portée pour l'instant (reste une évolution souhaitable qui réduirait la contrepartie).

## Conséquences
- `app/src/main/autologin.ts` (codes, état `full` / `needs-reauth`), `app/src/main/oauth.ts` (portée, codes,
  redirection de connexion), `app/src/apps/windows.ts` (ouverture et session perdue), `main.ts` (navigateur,
  réautorisation).
- Une session web par ouverture sans session ; elles apparaissent dans la liste des connexions du compte (source
  `session_code`).
- Le cookie posé par un code est un cookie de session (sans « Se souvenir de moi ») : s'il n'est pas gardé par la
  partition après un redémarrage, un nouveau code le remplace sans rien demander.

## Note du 2026-12-22 : fin de la session web à la déconnexion (P47)
« Déconnecter cet appareil » révoquait le client OAuth et vidait la partition, mais la **session web** restait
ouverte sur la plateforme (visible dans la liste des connexions du compte) : cozy-stack n'accepte `DELETE /auth/login`
qu'avec le jeton d'application d'une page Twake, que le processus principal n'a pas. Correction sans changement côté
serveur (Ben, P47) : la requête part d'une page Twake chargée dans la partition (fenêtre d'application ouverte, sinon
fenêtre cachée de l'Accueil), dans un monde isolé, avec le jeton lu dans la page ; il n'en sort pas et n'est pas
journalisé. Vérifié : la session disparaît de `GET /settings/sessions` (`bin/e2e apps`, `ONLY=logout`). Détail :
`docs/architecture/applications-pwa.md` § 9 sexies.
