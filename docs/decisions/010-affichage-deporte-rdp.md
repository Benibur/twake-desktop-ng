# 010 — Affichage déporté : RDP par tunnel SSH, Guacamole en option

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (environnement de test, § 9)_

## Décision proposée
- **RDP** pour toutes les VM : serveur natif de Windows 11, GNOME Remote Desktop sous Linux. Écoute
  sur `127.0.0.1:8230-8239` du serveur ; Ben passe par un tunnel SSH (`ssh -L 3389:127.0.0.1:8230 …`).
  On y gagne le presse-papiers, le partage de lecteur pour les fichiers, l'ajustement de la résolution
  et une bonne latence.
- En option, **Apache Guacamole** derrière dev-hub (Authelia, TOTP), pour un accès depuis un simple
  navigateur ou le téléphone.

## Options écartées
SPICE seul (pas d'équivalent pour Windows côté confort, client moins répandu) ; VNC seul (pas de
partage de fichiers ni de presse-papiers riche) ; tout port public.

## Conséquences
- Ben installe un client RDP (Connexion Bureau à distance, Remmina ou Windows App).
- Rien n'est exposé sur Internet, hors Guacamole derrière Authelia.
