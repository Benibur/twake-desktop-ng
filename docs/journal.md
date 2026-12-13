# Journal du projet Twake Desktop

## 2026-12-11 — Étape 1 : maquette graphique

- Projet démarré : cahier des charges en 4 livrables, chacun validé par Ben avant le suivant.
- Maquette HTML statique dans `maquette/`, sans dépendance ni build, servie sur `127.0.0.1:8210`.
  8 pages : sommaire, connexion (assistant en 5 étapes), explorateur, barre système, préférences,
  conflit, OnlyOffice, applications/PWA. Un sélecteur Windows / macOS / Linux change le décor de
  chaque écran ; des boutons simulent les états (réseau coupé, conflit, etc.).
- Choix de conception reflétés dans la maquette (à confirmer au dossier d'architecture) :
  - États de fichier : en ligne seulement, en cache (coche vide), toujours disponible (coche
    pleine, convention OneDrive), en attente d'envoi, synchro en cours, en conflit.
  - Deux mécanismes hors ligne : cache automatique (LRU, plafonné) et préchargement (épinglé).
  - Conflit : la copie « (conflit Ben date) » est créée tout de suite, sans attendre de décision ;
    le dialogue sert à ranger, et les versions écartées restent dans l'historique du Cozy.
  - OnlyOffice : coupure brève gérée par la reconnexion native ; coupure longue = bascule vers
    un moteur local sans fermer la fenêtre ; au retour, divergence traitée comme un conflit.
  - Linux / GNOME : AppIndicator n'affiche qu'un menu natif, donc menu simple et fenêtre
    « Activité » à part.
- Vérifié : captures headless (Chromium) des 8 pages sur les 3 OS et les principaux états,
  aucune erreur JS. Pas vérifié : rendu sur un écran réel de petite taille (< 1280 px).
- Questions ouvertes notées dans les panneaux de la maquette : multi-comptes, seuil de taille
  pour le cache, fusion assistée par OnlyOffice, apps Twake (Mail, Chat) dans le lanceur, moteur
  OnlyOffice local (point le plus risqué).

## 2026-12-13 — Retour de Ben sur la maquette : branding Twake
- Tout ce que voit l'utilisateur est au nom de la plateforme **Twake** : « compte / espace Twake »,
  « applications Twake », Twake Drive (historique, corbeille), instances en `ben.twake.app`. « Cozy »
  ne reste que dans les notes techniques, comme nom de technologie (cozy-stack, cozy-drive, stack Cozy).
  Règle ajoutée au `CLAUDE.md` du projet, pour les livrables suivants aussi.
- Maquette publiée sur `https://maquette.tdesk.dev.sonadresse.com` (dev-hub, Authelia).
