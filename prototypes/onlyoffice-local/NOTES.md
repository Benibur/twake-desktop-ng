# Prototype « OnlyOffice local » (lot 3, option C) — notes

_2026-12-13 (nuit), session autonome de Claude Code. Rien n'est commité. Code en anglais, notes en français._

## 1. Résultat en bref

**L'option C fonctionne.** On peut ouvrir, modifier et enregistrer un docx, un xlsx et un pptx **hors ligne**
dans Electron avec les éditeurs web d'OnlyOffice (web-apps + sdkjs **10.0.0-169**, le même build que le
Document Server de la stack de test), **sans Document Server** :

- le conteneur de test tourne avec `--network none` : aucun accès réseau possible ;
- l'application bloque et journalise en plus toute requête qui n'est pas `oo:`, `blob:` ou `data:` : **aucune** n'a été vue ;
- **37 vérifications sur 37 au vert** dans le conteneur `tdesk-e2e:22.04` (Playwright pour Electron 45.7.0),
  6 scénarios : docx, xlsx, pptx, document de 250 pages, document avec image (et insertion d'une image),
  coupure réseau simulée.

**La récupération du document dans la mémoire de l'éditeur fonctionne pour les trois types**
(`asc_nativeGetFile()`, exporté par word, cell et slide). On l'a appelée de deux façons :
- depuis la page hôte (même origine) ;
- depuis le **processus principal d'Electron** (`webFrameMain.executeJavaScript` sur le cadre `frameEditor`).
  Cette voie marche quelle que soit l'origine du cadre, donc aussi pour l'éditeur **en ligne** servi par le Document Server.

Le résultat (format interne `DOCY;v5` / `XLSY;v2` / `PPTY;v1`) est reconverti en OOXML par **x2t WebAssembly**
(compilation CryptPad 9.3.2), et la modification se retrouve bien dans `word/document.xml`, `xl/sharedStrings.xml`
ou `ppt/slides/slide1.xml`.

**Scénario « coupure »** : le faux serveur cesse de répondre (messages perdus en silence, comme une connexion
morte). L'utilisateur tape du texte, puis la connexion tombe. L'éditeur affiche « La connexion est perdue » et
bloque l'édition (ce que disait déjà `docs/architecture/onlyoffice.md` § 3). **Le texte jamais acquitté par le
serveur est quand même dans le document extrait de la mémoire**, et il se retrouve dans le docx enregistré.

## 2. Comment ça marche

```
Electron (processus principal)                      Fenêtre (page hôte oo://editor/local/host.html)
 ├─ protocole privilégié oo://editor/…  ◄──────────  DocsAPI.DocEditor (web-apps/apps/api/documents/api.js d'origine)
 │   /web-apps /sdkjs /fonts /dictionaries            └─ iframe frameEditor (index.html d'origine
 │     → vendor/ds (copie du build 10.0.0)                 + <script src="/local/fake-io.js"> injecté à la volée)
 │   /doc/<clé>/Editor.bin, /doc/<clé>/media/*            └─ window.io = faux socket.io → « serveur » local en mémoire
 │   POST /upload/<clé>  (insertion d'image)
 ├─ x2t-wasm (Node) : docx → Editor.bin à l'ouverture, Editor.bin → docx à l'enregistrement
 └─ IPC otl:save ◄── page hôte : asc_nativeGetFile() (Ctrl+S via forceSave, ou appel direct)
```

- **Aucun fichier d'OnlyOffice n'est modifié.** Point d'accroche trouvé dans sdkjs : `DocsCoApi._initSocksJs`
  appelle `AscCommon.getSocketIO()`, qui renvoie `window.io` si c'est une fonction
  (`sdkjs/common/editorscommon.js`). web-apps charge socket.io comme module AMD (requirejs), donc `window.io`
  reste libre. On y met un faux client socket.io qui répond au protocole de coédition pour un seul utilisateur.
  CryptPad, lui, **modifie** sdkjs et web-apps (`cryptPadMessageToOO`, `connectMockServer`, dépôt
  `cryptpad/onlyoffice-editor`) : notre approche est plus légère à maintenir d'une version à l'autre.
- **Messages traités par le faux serveur** (`app/web/fake-io.js`, environ 160 lignes), copiés sur
  `server/DocService/sources/DocsCoServer.js` :

  | Reçu de l'éditeur | Réponse du faux serveur |
  |---|---|
  | (connexion) | `license` (type 3 = Success, droits Edit) |
  | `auth` | `authChanges` (vide), `auth` (participants = moi), `documentOpen` avec l'URL de `Editor.bin` et des `media/*` |
  | `getLock` | `getLock` : tous les verrous accordés à l'utilisateur local |
  | `isSaveLock` | `saveLock: false` |
  | `saveChanges` | `unSaveLock` (fin) ou `savePartChanges` ; les changements sont gardés en mémoire (futur journal anti-plantage) |
  | `unLockDocument` | `unSaveLock` si `isSave` |
  | `forceSaveStart` (bouton Enregistrer / Ctrl+S avec `customization.forcesave`) | `forceSaveStart` puis `forceSave` une fois le fichier écrit |
  | `getMessages`, `cursor`, `clientLog`, `extendSession`, `authChangesAck`, `openDocument` | ignorés ou réponse vide |

- **Préfixe de version** : l'`api.js` du DS contient un préfixe de cache (`/10.0.0-<hash>/web-apps/…`) ; le
  gestionnaire de protocole l'enlève.
- **Images** : x2t extrait les images à l'ouverture (`/working/media`) ; on les sert sous
  `/doc/<clé>/media/<nom>` et on les remet à x2t à l'enregistrement. L'insertion d'une image (« Insérer »
  › « Image depuis un fichier ») fait un `POST ../../../../upload/<clé>` : le protocole le traite et renvoie
  `{"media/xxx.png": url}`, comme le DS. Vérifié : image d'origine conservée et image insérée enregistrée.

## 3. Mesures (conteneur, serveur 16 cœurs)

| Mesure | Valeur |
|---|---|
| Lancement d'Electron → `onDocumentReady` (petits docx, xlsx, pptx) | 1,3 à 1,6 s |
| Idem, docx de 6 000 paragraphes (~250 pages, Editor.bin de 4 Mo) | 3,1 s |
| Initialisation de x2t-wasm | ~130 ms |
| docx → Editor.bin (x2t-wasm) | 30 à 150 ms (gros document : 147 ms) |
| `asc_nativeGetFile()` | 1 à 30 ms ; gros document : 250 ms (6 Mo base64) |
| Editor.bin → docx (x2t-wasm) | 6 à 185 ms |
| x2t natif du DS sur les mêmes fichiers (avec le démarrage du processus) | 28 à 114 ms : **wasm à peine plus lent** |

**x2t-wasm 9.3.2 et x2t natif 10.0.0, comparés sur le même Editor.bin produit par l'éditeur** : mêmes
fichiers dans l'archive. Les différences : ordre des entrées dans `[Content_Types].xml`, `docProps/app.xml`
(nom d'application « ONLYOFFICE/2.5.565.0 » côté CryptPad) et `fontTable.xml` (pas de `panose` en wasm car on
ne lui donne pas de polices : à corriger en lui passant `AllFonts.js` + polices). Le format interne lu et écrit
par sdkjs 10.0.0 (DOCY v5, XLSY v2, PPTY v1) passe sans problème dans le x2t 9.3.2. Ces versions de format sont
stables depuis des années, ce qui rassure pour la récupération depuis l'éditeur en ligne même si sa version
avance.

**Fidélité** : l'aller-retour supprime `docProps/thumbnail.jpeg` et `word/stylesWithEffects.xml`, et ajoute des
parties vides (notes de bas de page, etc.). **C'est exactement ce que fait déjà l'édition en ligne**, qui passe
par le même x2t : enregistrer en local ne dégrade pas plus que l'enregistrement par le Document Server.

**Taille embarquée** (copie élaguée `vendor/ds-min`, vérifiée par les 37 tests) :

| Élément | Brut | gzip |
|---|---|---|
| web-apps (3 éditeurs `main`, sans aide, mobile, embed, pdf, visio, monaco) | 80 Mo | 18 Mo |
| sdkjs (word, cell, slide, common) | 123 Mo | 68 Mo |
| polices (celles du DS : **à remplacer**, voir § 5) | 165 Mo | 96 Mo |
| dictionnaires fr_FR + en_US | 3 Mo | 1 Mo |
| x2t.wasm | 38 Mo | 7 Mo (brotli) |
| **Total** | **~410 Mo** | **~190 Mo** |

L'estimation de l'ADR 007 (100 à 200 Mo) tient pour le téléchargement compressé, pas pour la taille installée.
Pistes de réduction : jeu de polices plus petit (le DS embarque du CJK, du thaï, du khmer, etc.), aide en ligne
plutôt qu'embarquée, et `sdk-all.js` et `sdk-all-min.js` sont nécessaires tous les deux (vérifié : sans `sdk-all.js`, l'éditeur ne s'ouvre pas).

## 4. Ce qui n'est pas fait ou pas vérifié

- **Récupération sur le vrai éditeur en ligne** (Document Server de la stack, autre origine) : pas testée cette
  nuit, pour ne pas toucher à la stack. Ce qui est démontré : même build 10.0.0, même fonction, et
  `webFrameMain.executeJavaScript` depuis le processus principal (voie indépendante de l'origine). Le cas réel
  reste le premier test à faire en lot 3, avec `GET /office/:id/open`.
- **Restauration du curseur** et de l'historique d'annulation à la bascule : perdus (on rouvre un document neuf).
- **Non testé** : commentaires, suivi des modifications, impression et export PDF (x2t a besoin des polices),
  « Télécharger au format… » (passe par `downloadas` du DS : à imiter dans le protocole), copier-coller
  d'images entre documents (commande `openDocument`/`imgurls` : seulement journalisée), formules et graphiques
  complexes, gros classeurs, mémoire consommée, Windows et macOS (le protocole Electron est multiplateforme,
  mais rien n'a tourné ailleurs que sous Linux).
- **Robustesse** : x2t tourne dans le processus principal (à mettre dans un `utilityProcess` ou un worker).
  Pas de journal anti-plantage (les changements sont gardés en mémoire par le faux serveur : il suffirait de
  les écrire sur disque, ou de faire des instantanés périodiques avec `asc_nativeGetFile`). La fermeture
  de la fenêtre ignore l'avertissement « modifications non enregistrées » (spike seulement).
- Messages sans importance : enregistrement du service worker refusé (schéma `oo:`), `themes.json` absent.
  Ni l'un ni l'autre ne gêne l'éditeur.
- La vérification orthographique fonctionne (dictionnaires fr_FR et en_US copiés).

## 5. Licences et marque

- **sdkjs, web-apps, x2t** : AGPL-3.0-only **avec conditions supplémentaires** (`vendor/ds/LICENSE.txt`, § 7) :
  1. garder les mentions de copyright et d'origine ;
  2. une version modifiée doit le dire, avec la date, et indiquer qu'elle est basée sur ONLYOFFICE
     (Ascensio System SIA) ;
  3. dans l'interface, une **mention visible** doit permettre d'identifier ONLYOFFICE comme développeur
     d'origine, de savoir que la version peut être modifiée, et d'accéder à la licence ;
  4. **aucun droit sur la marque** (nom, logos) ; voir la politique de marque d'OnlyOffice.
  - Les contenus hors code (icônes, illustrations, aide) sont en CC BY-SA 4.0.
  - Le prototype ne modifie aucun fichier d'OnlyOffice : il injecte un script à la volée. Une distribution
    resterait une œuvre combinée sous AGPL (c'est déjà le choix de l'ADR 013). Le bandeau du prototype contient
    une mention d'origine, à transformer en vraie mention « À propos / licences ».
  - **Point juridique à trancher** : l'éditeur non modifié affiche le **logo ONLYOFFICE** dans son en-tête.
    La condition 4 refuse tout droit sur la marque, mais la condition 1 interdit de retirer les mentions
    d'origine. C'est précisément l'objet du litige Euro-Office. Masquer le logo passe, côté DS, par une licence
    commerciale (`customization`/`branding` dans le message `license`). **Il ne faut pas contourner cela en
    faisant mentir notre faux serveur.** Demander un avis juridique, ou prendre contact avec OnlyOffice.
- **x2t-wasm de CryptPad** : AGPL. Leur `ATTRIBUTION` dit que leurs versions ≥ 9 sont basées sur
  **Euro-Office**, donc la zone du litige, et que l'exécutable s'annonce comme « ONLYOFFICE/2.5.565.0 ».
  Pour la production : **compiler notre propre x2t-wasm** depuis `ONLYOFFICE/core` à la version de la
  plateforme, avec les correctifs de CryptPad (Dockerfile emscripten fourni dans leur dépôt).
- **Polices : bloquant pour une distribution.** Le dossier `fonts/` du DS contient les polices **Microsoft**
  installées dans l'image Docker (`/usr/share/fonts/truetype/msttcorefonts` : Arial, Calibri, Cambria,
  Consolas, Times New Roman…). Elles ne sont **pas redistribuables**. Il faut un jeu de polices libres, dont les
  équivalentes métriques (Carlito ↔ Calibri, Caladea ↔ Cambria, Liberation ↔ Arial/Times/Courier), puis
  régénérer `AllFonts.js`, `font_selection.bin` et `fonts/` avec l'outil `allfontsgen` du DS
  (`server/tools/allfontsgen`), dans la CI.

## 6. Verdict et effort restant

**L'option C reste la bonne.** Le risque principal du lot 3 est levé : éditeurs d'origine non modifiés,
protocole minimal (une dizaine de messages), x2t-wasm rapide et fidèle, et récupération depuis la mémoire
de l'éditeur pour les trois types. Les alternatives (Desktop Editors séparé, DS embarqué) n'apportent rien de plus
et coûtent beaucoup plus cher.

Effort estimé pour un éditeur local de qualité produit (hors bascule complète), en jours de développement :

| Travail | Jours |
|---|---|
| Faux serveur complet (`imgurls`, `downloadAs`, PDF/impression, commentaires, révision, verrous xlsx/pptx, reconnexion) | 5 à 8 |
| Jeu de polices libre + `allfontsgen` dans la CI | 2 à 3 |
| Chaîne de build : éditeurs extraits de l'image officielle à la version de la plateforme, élagage, compression ; x2t-wasm compilé par nous | 3 à 5 |
| Intégration : x2t dans un `utilityProcess`, écriture par le service de synchro, journal anti-plantage, état « modifié », fermeture | 4 à 6 |
| Bascule en ligne → local sur le vrai DS (détection `onInfo`, extraction cross-origin, réouverture locale) | 3 à 5 |
| Tests e2e pour les trois types | 2 à 3 |
| **Total** | **~20 à 30 jours** |

Questions pour Ben :
1. Accepte-t-on d'afficher le logo ONLYOFFICE dans l'éditeur local (comme en ligne), en attendant un avis juridique ?
2. Version des éditeurs : la stack de test est en **10.0.0**, et `onlyoffice.md` cite 9.2.1 validée par
   cozy-stack. Sur quelle version s'aligne-t-on ?

## 7. Fichiers et commandes

```
prototypes/onlyoffice-local/
  app/main.cjs          processus principal : protocole oo://, conversion x2t, IPC d'enregistrement
  app/x2t.cjs           enveloppe de x2t-wasm (Node / Electron)
  app/preload.cjs       pont IPC de la page hôte
  app/web/host.html|js  page hôte : configuration DocsAPI, enregistrement depuis la mémoire
  app/web/fake-io.js    faux socket.io = « document server » local, injecté dans l'éditeur
  scripts/fetch-assets.sh   copie des éditeurs depuis le conteneur DS (lecture seule) + x2t-wasm → vendor/
  scripts/e2e.sh            lance les scénarios dans tdesk-e2e:22.04 (--network none)
  scripts/run-e2e.mjs       scénarios Playwright (dans le conteneur)
  scripts/x2t-node.cjs      conversion en ligne de commande avec x2t-wasm
  scripts/x2t-native.sh     même conversion avec le x2t natif du DS (comparaison)
  scripts/make-*-docx.py    fixtures (image, gros document) → out/fixtures/
  screenshots/          captures choisies (docx, xlsx, pptx, coupure, image)
  vendor/  out/  node_modules/   ignorés par git (vendor ≈ 1,3 Go)
```

Commandes pour tout rejouer :

```sh
cd ~/dev/twake-desktop/prototypes/onlyoffice-local
pnpm install && node node_modules/electron/install.js        # Electron 45 + playwright-core
scripts/fetch-assets.sh                                      # vendor/ (stack tdesk-stack-onlyoffice-1 démarrée)
python3 -I scripts/make-image-docx.py "../../infra/datasets/small/tree/Projets/Lancement 2027/Logo-v3.png" "out/fixtures/Avec image.docx"
python3 -I scripts/make-big-docx.py "out/fixtures/Gros document.docx" 6000
OTL_DS=/repo/vendor/ds-min scripts/e2e.sh                    # 6 scénarios, rapport dans /tmp/otl-e2e/report.md
scripts/e2e.sh docx xlsx                                     # un sous-ensemble, avec la copie complète vendor/ds
node scripts/x2t-node.cjs in.docx out.bin out.bin back.docx  # x2t-wasm seul
```

Dernier rapport : `out/e2e-last/report.md` (captures et journaux par scénario dans `out/e2e-last/<scénario>/`).
