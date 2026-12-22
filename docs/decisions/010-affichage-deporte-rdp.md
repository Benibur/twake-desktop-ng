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

## Complément (2026-12-17) : VM Linux en partage de bureau, pas en connexion à distance
GNOME Remote Desktop était en mode système (« connexion à distance » : un écran de connexion GDM par client, puis
passage de la connexion à une session). Avec la session automatique des VM, ce passage n'a jamais lieu : écran
blanc, puis fermeture au bout de 30 s (Ubuntu 24.04 : `No connection waiting for handover`) ; sous Fedora, la
session locale a aussi été fermée. Le 14 décembre, seule l'authentification avait été vérifiée (`/auth-only`).
- **Décision** : mode **partage de bureau** (démon utilisateur) sur la session automatique `tdesk`. Le RDP montre
  le bureau des tests de fumée, sans écran de connexion ni passage de connexion.
- Le démon lit ses identifiants dans le trousseau « login », verrouillé après une connexion automatique : un
  service utilisateur (`tdesk-session-setup`) le déverrouille au démarrage de la session avec le mot de passe de
  l'utilisateur (ou le crée), puis enregistre les identifiants RDP. Il passe par les appels internes de
  gnome-keyring (`UnlockWithMasterPassword`, `CreateWithMasterPassword`), que oo7 (Fedora 45) accepte aussi.
  Effet de bord voulu : le compte Twake Desktop NG rangé dans ce trousseau reste lisible après un redémarrage.
- **Mise à jour 2026-12-22 (P13)** : sous Ubuntu (gnome-keyring), le trousseau « login » a désormais un **mot de
  passe vide** (VM de test seulement, accord de Ben) : gnome-keyring le déverrouille seul au chargement, donc plus
  de demande de mot de passe au redémarrage quand un client (twake-sync au démarrage…) l'atteint avant
  `tdesk-session-setup`. Le script crée le trousseau ainsi, ou change le mot de passe d'un trousseau existant
  (`ChangeWithMasterPassword`). Fedora (oo7) garde le mot de passe de l'utilisateur (pas de demande constatée ;
  mot de passe vide non essayé avec oo7).
- Les mots de passe sont copiés dans la VM (`~/.config/tdesk-vm/secrets`) : acceptable pour une VM de test qui
  n'écoute que sur la boucle locale du serveur.
- Code : `infra/vm/session/`, appliqué à la construction (cloud-init) et sur une VM en marche (`bin/vm rdp-setup`).
  Vérification : `bin/vm rdp-check <vm>` (FreeRDP depuis le serveur, captures, session encore ouverte à 40 s).
