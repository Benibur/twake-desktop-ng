# Sécurité

_English: please report vulnerabilities privately through GitHub's "Report a vulnerability" button (Security tab),
never in a public issue. Reports in English are welcome._

Twake Desktop NG est un **prototype non publié** : aucune version n'est diffusée au public pour l'instant, mais il
manipule des jetons OAuth et les fichiers des utilisateurs, et les signalements sont bienvenus.

## Signaler une faille

- Utilisez le **signalement privé de GitHub** : onglet **Security** du dépôt, bouton **Report a vulnerability**
  (<https://github.com/Benibur/twake-desktop-ng/security/advisories/new>). Le signalement n'est visible que du
  mainteneur.
- **N'ouvrez pas de ticket public** et ne publiez pas de démonstration avant qu'un correctif soit disponible.
- Décrivez la faille, la version (commit) concernée, le système, les étapes pour la reproduire et son effet. Aucune
  information personnelle n'est demandée ; n'envoyez ni jeton réel, ni mot de passe, ni données d'un tiers.

Nous accusons réception dès que possible, puis convenons avec vous d'un calendrier de correction et de publication.
Votre nom est cité dans l'avis de sécurité si vous le souhaitez.

## Périmètre

Dans le périmètre : l'application (`app/`), le service de synchronisation (`core/`), les paquets et le mécanisme de
mise à jour, les scripts du dépôt. Les failles de la plateforme Twake elle-même (cozy-stack, OnlyOffice Document
Server) se signalent à leurs projets respectifs ; les instances de test du mainteneur (`*.tdesk.dev.sonadresse.com`)
ne sont pas une cible : ne les attaquez pas.

Choix de sécurité déjà documentés : jetons dans le coffre du système (ADR 015), canal de mise à jour à jeton
(ADR 017), connexion automatique des applications (ADR 025).
