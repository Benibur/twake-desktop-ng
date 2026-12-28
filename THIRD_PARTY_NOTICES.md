# Composants tiers (third-party notices)

_Créé le 2026-12-23._ Twake Desktop NG est sous [GNU AGPLv3](LICENSE) (AGPL-3.0-or-later). Ce fichier liste les
composants tiers **livrés avec l'application** ou **présents dans le dépôt**, leur licence et leur provenance. Tout
nouvel élément tiers livré s'ajoute ici (CONTRIBUTING.md § 10).

## Livrés avec l'application

| Composant | Où | Licence | Provenance, sources |
|---|---|---|---|
| **x2t-wasm** `10.0.0.169+tdesk1` : convertisseur de documents d'ONLYOFFICE compilé en WebAssembly, **version modifiée** | paquet : `resources/x2t` ; installé par `app/scripts/fetch-x2t.mjs` dans `app/vendor/x2t/` (hors git) | AGPL-3.0-only avec les conditions additionnelles d'Ascensio System SIA (ONLYOFFICE/core) | compilé depuis [ONLYOFFICE/core](https://github.com/ONLYOFFICE/core) v10.0.0.169 par la recette `infra/x2t-wasm/` (versions épinglées dans `versions.env`, correctif `patches/core-wasm.patch`, méthode reprise de [cryptpad/onlyoffice-x2t-wasm](https://github.com/cryptpad/onlyoffice-x2t-wasm)) ; publié en pré-version GitHub `x2t-v10.0.0.169+tdesk1` ; détail : `app/README-office.md` § 4 bis |
| Bibliothèques liées dans x2t-wasm | idem | Boost (BSL-1.0), OpenSSL 1.1.1f (licence OpenSSL et SSLeay), hyphen (GPL/LGPL/MPL au choix), libxml2 (MIT), HarfBuzz (MIT), Brotli (MIT), et les autres bibliothèques de `ONLYOFFICE/core/Common/3dParty` (gumbo, katana, md4c, glm, mdds, librevenge, libodfgen, libetonyek) sous leurs licences | récupérées à des révisions épinglées par les scripts d'ONLYOFFICE et `infra/x2t-wasm/build.sh` |
| **Jeu de polices libres** de l'éditeur hors ligne (`fonts-v1+oo10.0.0.169`) | paquet : `resources/fonts` ; installé par `app/scripts/fetch-fonts.mjs` dans `app/vendor/fonts/` (hors git) | par famille : SIL OFL 1.1 et 1.0, Apache 2.0, GPL 2 avec exception de police (Liberation), licence Bitstream Vera / domaine public (DejaVu) | dossiers de [ONLYOFFICE/core-fonts](https://github.com/ONLYOFFICE/core-fonts) listés dans `infra/fonts/fonts.list` (licence et rôle de chaque dossier) ; le jeu contient son `NOTICE.md` et le texte de licence de chaque famille (`licences/`) ; construit par `infra/fonts/build.sh` |
| **Modèles de documents vides** (`new.docx`, `new.xlsx`, `new.pptx`) | `app/src/main/templates/` | AGPL-3.0 | modèles vides d'ONLYOFFICE ; voir `app/src/main/templates/NOTICE.md` |
| **Dépendances npm** de l'interface (Electron, React, cozy-ui, @linagora/twake-css, @linagora/twake-icons, electron-updater…) | paquet : `app.asar` et `node_modules` livrés | MIT pour l'essentiel ; licence de chacune dans son `package.json` | versions exactes : `pnpm-lock.yaml` ; `pnpm licenses list --filter twake-desktop-ng-app --prod` pour l'inventaire |
| **Crates Rust** de `twake-sync`, `twake-vfs` et `twake-vfs-macos` | binaires du paquet | MIT, Apache-2.0 ou les deux pour l'essentiel | versions exactes : `core/Cargo.lock` |
| **MuPDF** 1.27.2 (lecteur PDF de l'index plein texte, ADR 036), lié dans `twake-sync`, `twake-vfs` et `twake-vfs-macos` par les crates `mupdf` / `mupdf-sys` 0.8.0, avec ses bibliothèques (FreeType, HarfBuzz, zlib, libjpeg, OpenJPEG, jbig2dec, lcms2mt) et les 14 polices standard de PDF (URW, Nimbus) | binaires du paquet | MuPDF et les crates : AGPL-3.0 (Artifex Software) ; bibliothèques : FreeType (FTL), HarfBuzz (MIT), zlib, IJG, BSD-2 (OpenJPEG), AGPL (jbig2dec, lcms2mt) ; polices URW : AGPL avec exception de police | compilé depuis les sources livrées par la crate [`mupdf-sys`](https://github.com/messense/mupdf-rs) (sous-module `mupdf`, [ArtifexSoftware/mupdf](https://github.com/ArtifexSoftware/mupdf)) ; versions exactes : `core/Cargo.lock` |
| Logo Twake | `app/src/shared/twakeMark.ts` (tracés repris de cozy-stack) | marque de LINAGORA | utilisé pour identifier le produit Twake ; aucun droit sur la marque n'est revendiqué |

**Non livrés** : les éditeurs ONLYOFFICE (`web-apps`, `sdkjs`) ne sont **pas** dans l'application ni dans le dépôt ;
ils sont téléchargés à l'exécution depuis le serveur OnlyOffice de l'espace Twake connecté, puis gardés en cache
(`docs/architecture/onlyoffice.md` § 9 ter). Conformément aux conditions additionnelles d'ONLYOFFICE, l'interface
affiche une mention qui identifie ONLYOFFICE et ne revendique aucun droit sur la marque (ADR 013).

## Présents dans le dépôt seulement

| Élément | Où | Licence, provenance |
|---|---|---|
| Jeux de données de test (documents, images, PDF) | `infra/datasets/` | produits pour le projet (`infra/datasets/generate-small.py`), même licence que le dépôt |
| Texte de licence de Liberation | `infra/fonts/licences/liberation.txt` | texte d'origine du projet Liberation Fonts |
| Fichiers repris de CryptPad pour x2t-wasm | `infra/x2t-wasm/stubs/pre-js.js`, `wrap-main.cpp` | AGPL (dérivés d'ONLYOFFICE/core), voir `app/README-office.md` § 4 bis |
| Prototype OnlyOffice local (historique) | `prototypes/onlyoffice-local/` | code du projet ; les éditeurs et x2t qu'il télécharge ne sont pas dans le dépôt |

À faire (suivi dans `docs/todo.md`) : générer automatiquement l'inventaire des licences npm et cargo dans les paquets
(par exemple `cargo about` et `pnpm licenses`) avant toute diffusion publique.
