# 002 — VFS par plateforme : Cloud Files, File Provider, FUSE 3

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (dossier d'architecture v0.1, § 3.2 à 3.4)_

## Contexte
Le Drive doit apparaître dans l'explorateur de chaque OS, avec des fichiers téléchargés à la demande
et des états visibles (en ligne, hors ligne, en attente, conflit).

## Décision proposée
- **Windows** : Cloud Files API (fichiers fantômes, états natifs de l'Explorateur), via la crate
  Rust `cloud-filter`, avec repli sur `windows-rs` si besoin.
- **macOS** : extension File Provider répliquée (macOS 13 et suivants).
- **Linux** : FUSE 3 (crate `fuser`), états exposés en attribut étendu `user.twake.state` et affichés
  par une extension Nautilus.

## Options écartées
ProjFS et WinFsp/Dokan (Windows), macFUSE, FUSE-T et FSKit (macOS), GVfs (Linux), et partout le
dossier synchronisé classique (pas de fichiers à la demande).

## Conséquences
- Trois adaptateurs à écrire au-dessus d'un même moteur.
- Windows : les modifications locales se détectent par surveillance du dossier (point délicat) ;
  certaines fonctions exigent une identité de paquet (MSIX clairsemé).
- macOS : compte Apple Developer et signature obligatoires, activation de l'extension par l'utilisateur.
- Linux : `fusermount3` requis, donc pas de Flatpak.
