# 023 — Linux : fenêtres au premier plan sous GNOME (XWayland, lancements avec jeton de démarrage)

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (retours de Ben sur l'application dans la VM Ubuntu 24.04)._

## Contexte
Dans la VM Ubuntu (GNOME 46, session Wayland), Ben a constaté que « Afficher toute l'activité… » ne faisait
rien, et a dû cliquer plusieurs fois sur « Ouvrir Twake Drive » et « Applications Twake ». Reproduit et
compris : GNOME (Mutter) empêche le « vol de focus ». Une fenêtre ouverte sans preuve d'une action récente de
l'utilisateur est placée **sous** la fenêtre active (une nouvelle fenêtre Electron sous Wayland), ou n'apparaît
que comme une notification « « … » est prêt » (Fichiers, Firefox lancés par `xdg-open`). Un clic dans le menu
de l'icône a lieu dans GNOME Shell, pas dans l'application : sous Wayland, l'application n'a aucun jeton
xdg-activation à transmettre, et `xdg-open` / `gio open` n'en créent pas.

## Décision proposée
- **Fenêtres de l'application** : dans une session Wayland, l'application se relance aussitôt en X11 par XWayland
  (`--ozone-platform=x11` sur la ligne de commande ; `TDESK_OZONE=wayland` pour l'éviter). Le passer par
  `app.commandLine.appendSwitch` ne suffit pas : le processus principal reste en Wayland, le processus GPU passe
  en X11, et plus aucune fenêtre ne s'affiche (vu avec le paquet dans la VM).
  Mutter accepte alors de mettre au premier plan une fenêtre X11 qui le demande avec l'heure courante ; en plus,
  `present()` la passe brièvement « toujours au-dessus » (fenêtre déjà ouverte, cachée derrière une autre).
- **Fichiers et navigateur** (« Répertoires synchronisés », « Ouvrir Twake web », applications Twake, journaux) :
  lancement par `gtk-launch <application par défaut> <adresse>` avec `GDK_BACKEND=x11`. GTK crée une
  notification de démarrage X11 horodatée, que Mutter accepte comme jeton d'activation, y compris pour une
  application Wayland comme Fichiers. Repli sur `shell.openPath` / `openExternal` si ce n'est pas possible.
- Vérifié dans la VM : fenêtres principale, Activité et Préférences au-dessus de Fichiers ; une nouvelle fenêtre
  de Fichiers vient au premier plan. Limite : si Fichiers montre déjà le dossier, il ne fait que le signaler
  (« … est prêt ») : c'est Fichiers qui ne réutilise pas le jeton pour une fenêtre existante.

## Options écartées
- **Rester en Wayland natif** : pas de jeton possible pour un clic fait dans le menu de GNOME Shell (l'extension
  AppIndicator ne transmet pas de jeton pour les entrées de menu), donc fenêtres cachées.
- **Recréer la fenêtre à chaque ouverture** : même placement sous la fenêtre active.
- **Script Python (GTK) pour lancer Fichiers** : marche aussi, mais dépend de python3-gi ; `gtk-launch` est livré
  avec GTK 3 (Ubuntu, Debian, Fedora).

## Conséquences
- Sous XWayland, mise à l'échelle fractionnaire moins nette ; tout le reste (icône de barre système par D-Bus,
  coffre, FUSE) est indépendant du protocole d'affichage. À revoir quand GNOME Shell et Electron sauront
  transmettre un jeton xdg-activation depuis un menu d'icône.
- Le regroupement des fenêtres sous l'icône de l'application reste bon (WM_CLASS `twake-desktop-ng` =
  `StartupWMClass` de l'entrée de bureau).
