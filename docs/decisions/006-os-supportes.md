# 006 — Systèmes d'exploitation supportés

_Date : 2026-12-13 — Statut : **accepté** (décision de Ben). L'ADR 035 (proposé le 2026-12-24) porte le minimum macOS à 15,
sur Apple Silicon._

## Décision
- **Windows 11** (Windows 10 non supporté).
- **macOS 13 et suivants**.
- **Linux** : Ubuntu 22.04, 24.04 et 26.04 LTS ; Debian 12 et 13 ; Fedora courante. FUSE 3 obligatoire,
  sans mode de repli ; paquets deb, rpm et AppImage, pas de Flatpak.

## Conséquences
- Construction des binaires Linux sur la base la plus ancienne (Ubuntu 22.04, glibc 2.35), pour
  qu'ils tournent sur toutes les autres.
- Ubuntu 22.04 sort du support standard en avril 2027 : à réévaluer à ce moment-là.
- Une VM ou un conteneur de test par famille (étape 3).
