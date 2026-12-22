# 026 — Moteur Office interchangeable : OnlyOffice derrière une interface

_Date : 2026-12-22 — Statut : **proposé** (refactorisation faite par un agent, à relire par Ben). Principe décidé par Ben
le 2026-12-13 (`architecture/onlyoffice.md` § 10, décision 2) et confirmé le 2026-12-22 (point d'étape, P29).
Détail : `app/README-office.md` § 2 bis._

## Contexte
L'utilisateur ou l'administrateur pourra un jour choisir le moteur de l'éditeur Office : **OnlyOffice** (celui de la
plateforme Twake aujourd'hui), **Euro-Office** ou **ElixirOffice**. Le lot 7 avait déjà une interface `OfficeEngine`,
mais le code générique en dépendait encore à plusieurs endroits : scripts injectés dans l'éditeur en ligne (API
`Asc` de sdkjs), compteur de modifications du faux serveur, règle d'assortiment x2t appelée directement, page hôte
qui créait elle-même l'éditeur avec `DocsAPI`, construction de x2t et des polices dans le gestionnaire, crochets de
test qui lisaient le cache d'OnlyOffice.

## Options
1. Attendre d'avoir un deuxième moteur pour découper (risque : la dépendance s'étend d'ici là).
2. **Isoler maintenant, sans changer le comportement** : tout ce qui dépend du produit derrière l'interface, un
   adaptateur par moteur, un registre, une sélection simple. OnlyOffice reste le seul moteur.
3. Généraliser plus loin (plusieurs moteurs actifs en même temps, un par plateforme) : inutile tant qu'il n'y en a
   qu'un.

## Décision proposée
Option 2.

- **Interface** (`app/src/office/engine.ts`), en cinq parties :
  - *éditeurs de la plateforme* (`EditorAssetsProvider`) : détecter le build servi (version et empreinte d'`api.js`
    pour OnlyOffice), précharger, cache par build, builds en cache, nettoyage ;
  - *serveur local* (`LocalEditorServer`) : schéma privilégié, documents en mémoire, faux serveur de documents,
    informations de la page locale, compteur de modifications ;
  - *éditeur en ligne* (`OnlineEditorAdapter`) : configuration de session tirée de `GET /office/:id/open`, scripts
    d'observation (participants, coupure), expression d'extraction de la mémoire de l'éditeur (bascule), signature
    du format interne ;
  - *convertisseur* (`Converter`) et sa **règle d'assortiment** (`compat`) ;
  - *page hôte* : la page de la fenêtre est générique (barre, bandeaux, pont vers le processus principal) ; le
    moteur fournit le script qui crée l'éditeur (`editorScript`, contrat `window.tdOfficeEngine`).
- **Rangement** : `app/src/office/engines/onlyoffice/` (adaptateur, cache des éditeurs, format interne, liste
  élaguée, faux socket.io, script de page). Le code générique (sessions, règles « un seul envoyeur » de l'ADR 016,
  verrou d'édition, journal, conflits, fenêtres, pont avec le service) ne parle qu'à l'interface.
- **Restent à leur place** `x2t.ts`, `x2t-worker.ts` et `fonts.ts` : lus par chemin par les scripts de construction
  (`fetch-x2t`, `fetch-fonts`, `electron-builder`, `bin/build`) et modifiés par la branche « notre x2t » (commit
  53e7109, en attente) ; seul l'adaptateur OnlyOffice les utilise. Ils pourront servir à Euro-Office (même x2t).
- **Sélection** (`app/src/office/registry.ts`, liste dans `engines/index.ts`) : réglage `engine` d'`office.json`
  (ou `TDESK_OFFICE_ENGINE`) s'il nomme un moteur connu ; sinon le moteur que la plateforme sert, reconnu dans la
  réponse de `GET /office/:id/open` et retenu dans `office.json` (`detectedEngine`) ; sinon OnlyOffice. Un
  changement de moteur détecté prend effet au démarrage suivant (les fenêtres ouvertes gardent le leur). Un nom
  inconnu est ignoré et journalisé (`office-engine`).

## Ce qu'un adaptateur Euro-Office ou ElixirOffice devra fournir
Un `EngineDescriptor` (identifiant, schéma privilégié, `recognizes(réponse de /office/:id/open)`, `create(contexte)`)
et un `OfficeEngine` complet. Points à vérifier pour chacun, dans cet ordre :
1. **Ce que sert la plateforme** : cozy-stack ne connaît que la clé `onlyoffice` (config `office`, rappel
   `/office/callback`, versions signées `onlyoffice-server`). Un Document Server Euro-Office branché à la place
   d'OnlyOffice arriverait sous la même clé : `recognizes` devra alors regarder `api.js` (marque, version) plutôt que
   la réponse, et l'heuristique D2 bis (`OO_SERVER_SLUG`) resterait valable.
2. **Chemins et version des éditeurs** (`api.js`, `_dc=`, préfixe `/<version>-<empreinte>/`, arborescence
   `web-apps`/`sdkjs`) et **liste élaguée** propre au moteur (`office-manifest` contre son conteneur).
3. **API JavaScript de l'éditeur** : `DocsAPI.DocEditor`, `Asc.editor`/`editorCell`, `asc_nativeGetFile`,
   `asc_registerCallback` (coupure, participants) ; renommages possibles dans un fork rebaptisé.
4. **Protocole du serveur de documents** imité par le faux socket.io (messages `auth`, `saveChanges`,
   `getLock`…), et injection avant sdkjs.
5. **Convertisseur** assorti (format interne `DOCY`/`XLSY`/`PPTY` et versions), polices, mentions de licence et de
   marque (crédit « Éditeur basé sur … »).

État des connaissances (2026-12-22, recherche rapide, à confirmer) :
- **Euro-Office** : fork d'ONLYOFFICE Docs (Nextcloud, IONOS et d'autres sociétés européennes), première version en
  juin 2026, dépôts `github.com/Euro-Office` avec les mêmes composants (`DocumentServer`, `web-apps`, `sdkjs`, `core`,
  `DesktopEditors`). Différences probables : marque, numéros de version, peut-être noms globaux ; litige de licence
  public avec Ascensio (mentions de marque à respecter). **Non vérifié** : chemins d'`api.js`, format de version,
  protocole, versions du format interne.
- **ElixirOffice** : suite AGPLv3 de Gaël Duval (Mandrake, /e/OS, Murena), bâtie sur des forks des composants
  d'Euro-Office, interface proche de Microsoft Office ; une application de bureau Electron (moteur C++ compilé en
  WebAssembly) et un serveur Docker (`elixiroffice-server`, `elixiroffice-docengine`) relié à Murena Workspace et
  Nextcloud ; versions bêta (0.x) à l'automne 2026, dépôt `github.com/leag1234/elixiroffice`. **Non vérifié** : si
  son serveur expose l'API de Document Server (`api.js`, JWT, rappel) attendue par cozy-stack, et si son interface
  modifiée garde les noms de sdkjs. C'est le moteur le plus incertain.

## Conséquences
- Comportement inchangé : mêmes adresses `oo://`, même cache (`editors/onlyoffice/`), mêmes journaux et crochets
  de test (plus un crochet `engine`) ; seuls changements visibles : les fichiers web du moteur sont servis sous
  `/local/onlyoffice/` et la page hôte charge `editor-onlyoffice.js`. `bin/e2e office` et les tests unitaires
  passent (tests du registre et de la sélection ajoutés).
- Ajouter un moteur = un dossier `engines/<id>/` et une ligne dans `engines/index.ts`, sans toucher aux sessions.
- Limites assumées : un seul moteur actif par démarrage ; la page hôte autorise le schéma `oo:` dans sa CSP (à
  compléter pour un moteur qui aurait son propre schéma) ; les noms des journaux gardent « x2t ».
- Pas encore de choix dans l'interface des préférences : le réglage est dans `office.json` (à ajouter quand un
  deuxième moteur existera).
