# 004 — Panneau de la barre système : Tray Electron, menu natif sous Linux

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (dossier d'architecture v0.1, § 6)_

## Décision proposée
- Windows et macOS : `Tray` d'Electron, plus une fenêtre sans cadre ancrée à l'icône (panneau riche).
- Linux : menu natif (StatusNotifierItem / AppIndicator ne garantit pas le clic et n'affiche que des
  menus), plus une petite fenêtre « Activité ».
- Le panneau ne calcule rien : il s'abonne aux événements du service de synchronisation.

## Conséquences
- GNOME sans extension AppIndicator : pas d'icône, d'où l'ouverture de la fenêtre d'activité au démarrage.
- Windows 11 : l'icône est rangée dans le débordement ; l'assistant explique comment l'épingler.
