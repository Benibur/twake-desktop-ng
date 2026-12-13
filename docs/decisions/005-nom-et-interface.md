# 005 — Nom « Twake Desktop NG » et interface React avec cozy-ui

_Date : 2026-12-13 — Statut : **accepté** (décision de Ben)_

## Contexte
cozy-desktop est déjà distribué sous le nom « Twake Desktop » (`appId io.cozy.desktop`). C'est un
client de synchronisation en copie complète, que Linagora fait toujours évoluer.

## Décision
- Le projet s'appelle **Twake Desktop NG** : une nouvelle version, entièrement différente (VFS,
  OnlyOffice, applications), et non une évolution du code de cozy-desktop.
- Les fenêtres de l'interface (assistant, préférences, panneau, conflits) sont en **React** et
  réutilisent **cozy-ui** et la bibliothèque de styles Twake (`@linagora/twake-css`, déjà utilisée par
  le Twake Desktop actuel).

## Conséquences
- Identifiant d'application distinct de `io.cozy.desktop` (à fixer à l'étape 3, avec la signature).
- Détecter le Twake Desktop actuel sur le poste et prévenir l'utilisateur (double synchronisation).
- La maquette HTML statique reste une référence d'ergonomie ; l'implémentation suivra les composants
  et le thème de cozy-ui.
