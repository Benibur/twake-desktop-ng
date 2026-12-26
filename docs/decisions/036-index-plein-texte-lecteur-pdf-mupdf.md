# 036 — Index plein texte : lecture des PDF par MuPDF

_Date : 2026-12-26 — Statut : **accepté** (Ben, réponse à Q12 de `points/index-plein-texte.md` : « go pour le B »). Chantier `index-plein-texte` ; complète l'ADR 028 (moteur) et s'appuie sur l'ADR 032 (isolement du processus d'extraction)._

## Contexte

L'index lisait les PDF avec `pdf-extract` (Rust, sur `lopdf`). Sur un corpus de 4 170 vrais documents (2026-12-24, dont 1 309 PDF : articles arXiv, documents publics de data.gouv.fr, scans de photocopieurs, fichiers de test de pdf.js et de Tika, fichiers piégés), il plantait sur 5 % des articles scientifiques (polices Type3, encodages asiatiques), échouait sur 73 PDF, collait les mots des PDF produits par Ghostscript et laissait les mots coupés en fin de ligne en deux morceaux.

## Décision

- Les PDF sont lus par **MuPDF** (Artifex, C, AGPL-3.0, la licence de Twake Desktop NG ; version 1.27.2), lié par la crate `mupdf` 0.8 (compilée depuis les sources de MuPDF par `mupdf-sys`), sans les fonctions inutiles à la lecture du texte (JavaScript, XPS, EPUB, images, OCR…), avec les 14 polices standard des PDF (texte des PDF dont les polices ne sont pas incluses).
- Lecture page par page (une page abîmée est sautée, pas tout le fichier), mots coupés en fin de ligne recollés par MuPDF (`DEHYPHENATE`) ; PDF protégé par un mot de passe : échec nommé ; fichier sans page après réparation : échec.
- MuPDF tourne **dans le processus d'extraction isolé** (ADR 032 : sans réseau, sans fichiers, mémoire et temps bornés), qui couvre le risque d'un code C exposé à des fichiers venus d'autres personnes.
- Compilation : `bindgen` demande clang ; ajouté aux images `tdesk-rust`, `tdesk-rust-windows` et `tdesk-build`. Windows : compilé par MSBuild sur le poste de la CI (MSVC), et par `make` avec MinGW dans `tdesk-rust-windows` (déploiement de développement).

## Mesures (même corpus, extraction dans le processus isolé)

- PDF indexés : 1 052 au lieu de 993 ; échecs : 30 au lieu de 73 (dont 13 protégés par mot de passe et 16 fichiers abîmés ou piégés) ; temps total de lecture des PDF : 109 s au lieu de 247 s (95e centile : 229 ms au lieu de 871 ms).
- Fidélité du texte par rapport à `pdftotext` (Poppler) sur 799 PDF : rappel des mots moyen 0,98 au lieu de 0,93 ; PDF sous 0,8 : 14 au lieu de 58 ; mots collés de plus de 40 lettres (perdus pour l'index) : 443 au lieu de 2 422.
- Taille des binaires : `twake-vfs.exe` 41,5 → 46 Mo (environ 5 Mo de plus par système).

## Conséquences

- `FORMAT` de l'index passé à 4 : les index existants sont reconstruits une fois.
- Le code C de MuPDF suit ses versions : mettre à jour la crate avec les correctifs de sécurité de MuPDF (`cargo update -p mupdf-sys`).
- Alternatives écartées : contourner les défauts de `pdf-extract` (gain partiel) ; pdfium (bibliothèque de 5 à 10 Mo à livrer par système, sans crate officielle).
