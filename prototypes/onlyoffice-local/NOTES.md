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
| polices (celles du DS : **à remplacer**, voir § 5 ; jeu libre de l'application depuis le 2026-12-16 : 27 Mo, 16 Mo zippé) | 165 Mo | 96 Mo |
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
  **Fait le 2026-12-16** dans l'application : jeu libre tiré d'`ONLYOFFICE/core-fonts` (Liberation, Carlito,
  Caladea, DejaVu, Noto…), index régénéré par `allfontsgen` compilé par nous (`bin/build fonts`, `infra/fonts`), livré
  dans `resources/fonts` ; voir `app/README-office.md` § 3 bis.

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

## 8. Bascule en ligne → local → en ligne contre le vrai OnlyOffice de la stack (2026-12-14)

_Session autonome de Claude Code. Rien n'est commité. Instance **claire** uniquement (dossier `/OTL-bascule`, copies
de test créées par le test ; alice et bob non touchés, aucune réinitialisation)._

### 8.1 Résultat

**La bascule complète fonctionne contre le vrai Document Server 10.0.0 de la stack, dans Electron, pour docx, xlsx
et pptx.** Dernier passage : **83 vérifications sur 83** (`out/online-last/report.md`), 5 scénarios, avec une vraie
coupure réseau du conteneur `tdesk-e2e` (`ip link set eth0 down`, route par défaut sauvegardée puis restaurée par
`ip route replace`). Plus un scénario d'observation sans bascule (`out/online-last/report-observe.md`, 7/7).

| Scénario | Ce qui est prouvé |
|---|---|
| `nodiv` (docx, coupure 75 s) | ouverture par le flux de la plateforme ; **coédition** (2e fenêtre, même clé, texte visible en 275 ms) ; Ctrl+S → nouvelle version (204 ms) ; coupure → local → retour automatique sans divergence ; rééditer en ligne après le retour |
| `div` (docx, 75 s) | un autre client (API, claire) modifie le fichier pendant la coupure → `PUT` `If-Match` → **412** → copie « Bascule div … (conflit Claire 2026-12-14).docx » ; rien de perdu (la copie a toutes nos saisies, l'original garde celle de l'autre) ; bouton « Ouvrir la version collaborative » |
| `court` (docx, 15 s) | coupure brève : la session du DS est encore ouverte au retour (voir § 8.3) |
| `xlsx`, `pptx` (20 s) | même parcours pour le tableur et la présentation |
| `observe` (docx, 140 s, sans bascule) | comportement réel de l'éditeur en ligne seul (§ 8.2) |

Dans chaque scénario : le texte **tapé juste avant la coupure** (non acquitté : `onDocumentStateChange(true)` 0,8 s
avant la coupure) est dans le document extrait de la mémoire de l'éditeur **en ligne** (origine
`https://onlyoffice.cozy.tdesk.dev.sonadresse.com`, depuis le processus principal par `webFrameMain.executeJavaScript`),
dans la copie locale produite par x2t-wasm, puis dans la version envoyée sur la plateforme.

**Compatibilité des versions** : `DocsAPI.DocEditor.version()` = 10.0.0 des deux côtés, même préfixe de build
`10.0.0-89fc3643…`, et `sdk-all-min.js` (word, cell, slide) et `documenteditor/main/app.js` **identiques octet pour
octet** entre le DS en ligne et `vendor/ds`. Le format extrait (`DOCY;v5`, `XLSY;v2`, `PPTY;v1`) est lu sans erreur
par x2t-wasm 9.3.2.

### 8.2 Comportement réel de l'éditeur en ligne à la coupure (scénario `observe`)

- **Détection immédiate** : Chromium ferme la WebSocket dès que l'interface tombe. L'API publique `onInfo` envoie
  `{connection: "disconnected"}` puis `{connection: "reconnecting"}` **16 à 34 ms** après la coupure (signal officiel
  de DocsAPI, le plus rapide) ; le rappel sdkjs `asc_onStartAction(Disconnect)` arrive entre 36 et 465 ms ; la sonde
  `GET /version` échoue après 1,5 à 2,5 s. À vérifier : une coupure « molle » (Wi-Fi qui ne répond plus sans que
  l'interface tombe) ne serait vue qu'au délai de ping de socket.io (jusqu'à 45 s), d'où la sonde.
- **L'édition est bloquée dès la détection** (bandeau « La connexion est perdue ») : une saisie tentée 300 ms après la
  coupure n'est **pas** prise. Ce qui compte est donc le texte tapé *avant* et pas encore acquitté, et il est bien
  récupéré.
- **Pas de passage en lecture seule pendant 130 s de coupure** (l'éditeur reste en « reconnexion »). L'extraction
  marche encore après 130 s.
- **Au retour du réseau, sans bascule** : l'éditeur se reconnecte, le DS a entre-temps fermé la session et enregistré
  la version (40 s après la coupure ici), donc il refuse : `asc_onCoAuthoringDisconnect` + erreur **-102
  (UpdateVersion)**, message « Version a été modifiée … vous devez télécharger le fichier ou copier son contenu »,
  lecture seule (`screenshots/bascule-sans-bascule-retour-reseau.png`). **Le texte non acquitté serait perdu** sans
  copier-coller manuel : c'est exactement ce que la bascule évite.

### 8.3 Découverte : la sauvegarde finale du DS après la coupure

Côté serveur, le DS ne voit le départ de notre connexion qu'au délai de ping de socket.io (`pingInterval` 25 s +
`pingTimeout` 20 s, mesuré entre 16 et 41 s), puis il enregistre la session après `savetimeoutdelay` (5 s) : la
plateforme reçoit une **nouvelle version écrite par `onlyoffice-server`** qui contient nos modifications acquittées
avant la coupure (un sous-ensemble de notre copie locale). Deux conséquences, gérées dans le prototype :

1. **Ce n'est pas une divergence.** Règle appliquée : si la version actuelle diffère de R0 (dernière révision vue en
   ligne) mais a été écrite par `onlyoffice-server` et que nous étions **seuls** dans la session au moment de la
   coupure (participants vus par `asc_onAuthParticipantsChanged`), on envoie avec `If-Match` sur cette révision.
   Sinon `If-Match: R0`, et le 412 mène à la copie de conflit. C'est une **heuristique** : si une autre session
   OnlyOffice (quelqu'un d'autre) s'ouvre et enregistre pendant notre absence, la version est aussi écrite par
   `onlyoffice-server` ; on ne sait pas la distinguer, on écraserait ses modifications (elles restent dans
   l'historique des versions, mais ce n'est pas acceptable en produit).
2. **Coupure brève (< ~50 s)** : au retour, la session est encore ouverte ou en cours de fermeture côté DS. La lecture
   du fichier force bien un enregistrement (`SaveOpenSession` de cozy-stack, 520 ms), mais **ne ferme pas la session** ;
   ou bien elle est refusée (« document is not live », erreur 3 du service de commandes) si la fermeture est en cours.
   Un `PUT` à ce moment est suivi de la sauvegarde finale, que cozy-stack range dans une copie **« Nom (2).docx »**
   (vu lors des premiers essais : `court`, `xlsx`, `pptx`). Correctif du prototype : jusqu'à 55 s après la coupure
   (`OTL_SETTLE_MS`), on attend la version suivante écrite par OnlyOffice (la sauvegarde finale) avant d'envoyer.
   Coût mesuré : retour en ligne en 7,8 à 12 s après le rétablissement au lieu de 2,8 s. Si le DS n'a rien à
   enregistrer, on attend toute la fenêtre.

**Pistes plus propres, à discuter avec l'équipe cozy-stack** (question pour Ben) : une API qui dit si une session
OnlyOffice est ouverte ou en fermeture pour un fichier, et quelles versions viennent de quelle session (la clé) ; ou un
`PUT` qui « reprend » la session (cozy-stack jetterait la sauvegarde finale d'une session dont le contenu est
remplacé par une version issue de cette même session).

### 8.4 Mesures (dernier passage, serveur 16 cœurs, stack chargée en parallèle par un autre agent)

| Étape | Valeur |
|---|---|
| Ouverture en ligne (lancement d'Electron → `onDocumentReady`) | 1,8 à 2,4 s |
| Coédition : saisie dans la fenêtre 1 visible dans la fenêtre 2 | 275 ms |
| Ctrl+S en ligne → nouvelle version sur la plateforme | 204 ms |
| Détection de la coupure (`onInfo`) | 16 à 34 ms |
| Délai de grâce (réglable, `OTL_GRACE_MS`) | 8 s |
| Extraction `asc_nativeGetFile` (aller-retour depuis le processus principal) | 7 à 44 ms |
| x2t-wasm interne → OOXML | 26 à 131 ms |
| Réouverture dans l'éditeur local (OOXML → Editor.bin + chargement) | 1,13 à 1,29 s |
| **Coupure → éditeur local prêt** | **9,2 à 9,6 s** (dont 8 s de grâce) |
| Détection du retour du réseau (2 sondes réussies) | 1,2 à 2,3 s |
| Envoi (lecture forçant l'enregistrement + `GET` + `PUT`), coupure longue | 150 ms (dont `PUT` 22 ms) |
| Envoi, coupure brève (attente de la sauvegarde finale du DS) | 4,2 à 8,6 s |
| Réouverture en ligne (nouvelle clé de session) | 1,2 à 1,5 s |
| **Rétablissement → de nouveau en ligne** | **2,8 s** (coupure longue) ; 7,8 à 12 s (brève) |
| `PUT` refusé (412) puis copie de conflit | 9 ms + envoi |

### 8.5 Limites, non vérifié

- **Curseur, sélection et historique d'annulation perdus** à chaque bascule (document rouvert à neuf) ; le curseur
  revient au début.
- Images : la conversion locale utilise les images du fichier téléchargé à l'ouverture. Une image **insérée en ligne
  pendant la session** n'est pas dans ce cache : non testé, probablement perdue dans la copie locale (à prévoir :
  récupérer les `media/*` du DS pendant qu'on est en ligne).
- Heuristique « nos propres sauvegardes » (§ 8.3) : non sûre quand d'autres éditent la même session ou rouvrent le
  document pendant la coupure. Non testé : coupure avec un autre participant dans la session (on traite alors toute
  nouvelle version comme une divergence, ce qui est prudent).
- Pas testé : coupure « molle » (paquets perdus sans chute de l'interface), Windows et macOS, gros documents en
  ligne, commentaires et suivi des modifications pendant la bascule, retour du réseau **pendant** la bascule.
- Divergence : on reste dans l'éditeur local sur notre version (déjà envoyée comme copie de conflit) ; pas d'écran de
  comparaison.
- Le « service de synchronisation » est simulé dans le processus principal (`app/switch.cjs`) ; un seul document.

### 8.6 Fichiers et commandes

```
app/switch.cjs            processus principal de la bascule (états, sonde, extraction, envoi, conflit)
app/ooproto.cjs           protocole oo:// partagé (extrait de main.cjs, comportement inchangé)
app/web/online.html|js    page hôte de l'éditeur EN LIGNE (config de GET /office/:id/open, comme Twake Drive)
app/web/host.js|html      page hôte locale : + bandeau et boutons réglables (otlSetBanner), nom d'utilisateur
scripts/online-e2e.sh     lance le test (conteneur tdesk-e2e avec NET_ADMIN + assistant côté hôte)
scripts/run-online-e2e.mjs  scénarios Playwright pour Electron (dans le conteneur)
scripts/online-helper.mjs   côté hôte (garde le réseau) : envoi des copies, suivi des révisions, « autre client », vérifications
scripts/ooxml-text.py, docx-append.py   texte d'un OOXML ; ajout d'un paragraphe (autre client)
screenshots/bascule-*.png les états : en ligne, coédition, coupure, local, retour, divergence, et sans bascule
out/online-last/          dernier rapport, captures, journaux (app.log = chronologie JSONL, monitor.jsonl = révisions)
```

Jeton : client OAuth de claire (`bin/stack token claire io.cozy.files` ; cette portée suffit pour `/office/:id/open`,
qui vérifie les droits VFS en lecture/écriture), gardé dans `~/.config/tdesk/otl/` (mode 700), monté en lecture seule
dans le conteneur ; recréé seulement s'il ne marche plus.

```sh
cd ~/dev/twake-desktop/prototypes/onlyoffice-local
scripts/online-e2e.sh                         # nodiv div court xlsx pptx (≈ 12 min), rapport dans /tmp/otl-online/report.md
scripts/online-e2e.sh court                   # un scénario
OFFLINE_S=120 GRACE_MS=5000 scripts/online-e2e.sh nodiv
scripts/online-e2e.sh observe                 # éditeur en ligne seul, sans bascule (≈ 3 min)
OTL_DS=/repo/vendor/ds-min scripts/e2e.sh     # non-régression hors ligne (37/37 relancé après le découpage de main.cjs)
```
Les copies de test restent dans `/OTL-bascule` sur claire (fichiers « Bascule <scénario> <date> »).
