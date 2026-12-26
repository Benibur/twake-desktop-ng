# Prototypes (historique)

_Mis à jour le 2026-12-24._ **Plus maintenus** : gardés comme trace des essais qui ont fondé les décisions, ni
testés par la CI ni par `bin/test`, et hors de l'espace de travail pnpm (`pnpm install --ignore-workspace` dans leur
dossier pour les relancer). Ne pas s'en servir comme point de départ : le code vivant est dans `app/` et `core/`.

| Dossier | Ce que c'était | Ce qu'il est devenu |
|---|---|---|
| [`onlyoffice-local/`](onlyoffice-local/NOTES.md) | Lot 3 (2026-12-13) : éditeurs ONLYOFFICE hors ligne dans Electron, sans Document Server (x2t natif puis WebAssembly, faux serveur), bascule en ligne / hors ligne | Repris et refait dans l'application : `app/src/office/` ([README-office](../app/README-office.md)), ADR 007, 016 et 026. Ses notes (§ 5 : licences, conditions d'ONLYOFFICE) restent la référence de l'étude |
| [`index-engines/`](index-engines/src/main.rs) | Chantier index plein texte (2026-12-23) : comparatif tantivy / SQLite FTS5 (taille, vitesse, qualité en français ; `cargo run --release -- <sortie> <n> <dossiers du corpus>` dans `tdesk-rust:22.04`) | Choix de tantivy : ADR 028 ; code vivant dans `core/crates/twake-index` |
| [`macos-file-provider/`](macos-file-provider/NOTES.md) | Lot 10 (2026-12-24) : extension File Provider sur `twake-core` par UniFFI, essayée dans le Finder contre un faux serveur (lecture, écriture, hors ligne, deux comptes, signature) | Faisabilité démontrée ; conception dans l'ADR 035, qui sort le moteur de l'extension : rien de ce code n'est repris |

Le cœur Rust (`core/`) est né comme prototype du lot 2 ; il est devenu le service `twake-sync` et n'a pas de copie ici.
