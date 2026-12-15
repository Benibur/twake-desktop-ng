# 007 — OnlyOffice : éditeurs web embarqués en local, serveur de la plateforme en ligne

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (voir `docs/architecture/onlyoffice.md`). Décidé par Ben le 2026-12-13 : licence AGPLv3, retour automatique en collaboratif sans divergence, moteur Office interchangeable plus tard (OnlyOffice, Euro-Office, ElixirOffice)._

## Contexte
Le cahier des charges demande d'éditer les docx, xlsx et pptx dans un éditeur OnlyOffice intégré :
localement hors ligne, en collaboration en ligne, avec une bascule sans perte. Le code d'OnlyOffice
montre que l'éditeur en ligne **bloque l'édition** dès la perte de connexion, puis passe en lecture
seule après environ 100 s. Les modifications non envoyées ne vivent que dans la mémoire de la page.

## Options
1. OnlyOffice Desktop Editors, application séparée.
2. Un Document Server minimal embarqué sur le poste.
3. Les éditeurs web d'OnlyOffice (web-apps + sdkjs) embarqués dans Electron, avec un serveur local
   imité et le convertisseur x2t (WebAssembly d'abord), comme CryptPad.
4. Euro-Office, LibreOffice / Collabora, applications installées.

## Décision proposée
Option 3 pour le hors ligne. En ligne, l'éditeur du serveur OnlyOffice de la plateforme
(`GET /office/:id/open`), dans une fenêtre Twake Desktop NG.

Bascule : après environ 10 s sans connexion, le document est récupéré dans la mémoire de l'éditeur
en ligne et rouvert localement. Filet de sécurité : la dernière version enregistrée, tenue à jour par
des sauvegardes forcées périodiques. Au retour du réseau : nouvelle version avec `If-Match` si
personne n'a modifié le document, sinon copie de conflit.

Versions des éditeurs alignées sur celle du serveur de la plateforme.

## Conséquences
- Une seule fenêtre intégrée, avec indicateur de mode et bascule maîtrisée.
- Imitation du protocole interne entre les éditeurs et le Document Server (socket.io) : son code est ouvert
  (dépôts `server` et `sdkjs`, AGPLv3), c'est ce qui permet de l'imiter, mais il n'a ni spécification publique
  ni garantie de stabilité ; à revérifier à chaque version d'OnlyOffice (tests `bin/e2e office`).
- Obligations AGPLv3 et conditions supplémentaires : mentions ONLYOFFICE visibles dans l'interface,
  publication des sources, aucun usage de la marque.
- Taille de l'application augmentée (environ 100 à 200 Mo, à mesurer).
- La maquette doit être corrigée : pendant une coupure brève, l'édition en ligne est bloquée.
- À prouver dans le premier prototype : éditeur local, x2t en WebAssembly, récupération depuis la
  mémoire de l'éditeur en ligne, retour en ligne avec conflit.

## Prototype (2026-12-14)
L'option retenue a été prototypée (`prototypes/onlyoffice-local/`) : édition hors ligne de docx, xlsx
et pptx dans Electron sans Document Server (faux client socket.io, protocole `oo://`, x2t en
WebAssembly), 37 vérifications sur 37 ; récupération du document en mémoire (`asc_nativeGetFile`)
démontrée pour les trois types. Reste à valider contre le serveur en ligne réel.

## Bascule réelle (2026-12-14)
Bascule en ligne → local → en ligne prouvée contre le Document Server 10.0.0 de la stack (83/83) :
extraction du document de l'éditeur en ligne (`asc_nativeGetFile` depuis le processus principal), y
compris le texte non acquitté ; `PUT` + `If-Match` au retour, copie de conflit sur 412. Point ouvert :
la sauvegarde finale du Document Server arrive 20 à 45 s après la coupure ; il faut une information
de la plateforme sur l'état de la session (question posée à Ben).
