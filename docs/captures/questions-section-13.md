# Captures pour les questions P59 à P62 (point d'étape, section 13)

_Captures prises par les tests automatiques (2026-12-23). Pour voir l'interface en vrai : les VM Ubuntu et Windows
sont mises à jour avec cette version (voir en bas)._

## P59 — Panneau Windows / macOS : ligne « Accueil | Rechercher… », bouton « Synchronisation »

![Panneau avec Accueil et Rechercher](04-panneau-accueil-rechercher.png)

Pour comparaison, le panneau « à jour » :

![Panneau à jour](04-panneau-a-jour.png)

## P60 — Dernier écran de l'assistant (bouton « Synchronisation et activité »)

![Assistant terminé](01-assistant-5-termine.png)

Le menu de l'icône sous Linux (entrées « Ouvrir Twake », « Synchronisation et activité », « Rechercher… ») :

![Menu de l'icône sous Linux](02-barre-linux-menu-natif.png)

## P61 — Accueil préchargé, ouvert hors ligne sans jamais avoir été ouvert en ligne

Le préchargement lui-même est invisible (aucune fenêtre) ; voici le résultat :

![Accueil préchargé, hors ligne](12-apps-20-accueil-precharge-hors-ligne.png)

![Accueil hors ligne](12-apps-17-accueil-hors-ligne.png)

## P62 — Lien vers un drive imbriqué dans « Drives partagés »

Pas de capture automatique : ce cas demande un drive placé dans un autre, qui n'existe que sur l'espace de test
`edge`. Sous Linux, c'est un lien qui porte le **nom du drive** et que le gestionnaire de fichiers ouvre comme un
dossier ; sous Windows, ce sera un raccourci `.lnk` du même nom.

## Voir en vrai dans les VM

- **Windows** (panneau P59, assistant P60) : https://windows.tdesk.dev.sonadresse.com — clic sur l'icône Twake dans
  la zone de notification (éventuellement dans le débordement « ^ »).
- **Ubuntu** (menu de l'icône, Accueil hors ligne) : https://ubuntu.tdesk.dev.sonadresse.com — couper Twake :
  `bin/vm offline ubuntu on` (ou me le demander), puis « Ouvrir Twake ».
