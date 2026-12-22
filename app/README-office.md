# Éditeur Office intégré de Twake Desktop NG (lot 7)

_2026-12-15, agent Claude Code, branche dédiée. Non relu par Ben. Code et commentaires en anglais, textes de
l'interface en français (maquette `maquette/onlyoffice.html`)._

Le prototype du lot 3 (`prototypes/onlyoffice-local/`) est passé dans l'application (`app/src/office/`), en
forme de produit : un docx, un xlsx ou un pptx s'ouvre dans une fenêtre de Twake Desktop NG, en **collaboratif**
(serveur OnlyOffice de la plateforme) ou en **local** (éditeur embarqué, sans réseau), avec la bascule de l'un à
l'autre sans perte. Architecture : `docs/architecture/onlyoffice.md` ; décisions : ADR 007 et **ADR 016**
(un seul envoyeur par document).

## 1. Ce qui marche (vérifié par `bin/e2e office`)

| Parcours | Vérifié |
|---|---|
| Éditeurs **téléchargés depuis le serveur OnlyOffice de la plateforme**, mis en cache par version | build `10.0.0-169-89fc3643` lu dans `api.js` ; 2 123 fichiers, 307 Mo dont 243 polices, en 3 s (réseau local) ; rien à retélécharger au 2e passage |
| Aucun éditeur livré avec l'application ; **polices libres livrées** (§ 3 bis) | ressources de l'application : x2t-wasm (55 Mo, compilé par nous, § 4 bis) et le jeu de polices libres (103 fichiers, 27 Mo) ; aucune police prise sur le serveur |
| Ouverture depuis le **montage FUSE** (vrai `twake-sync`) : chemin → identifiant par l'attribut `user.twake.id` | oui |
| **En ligne** : `GET /office/:id/open` avec le jeton OAuth de l'application, pastille « Collaboratif », avatars | ouverture 1,8 s |
| **Coédition** : 2e fenêtre, même clé de session, texte visible dans l'autre fenêtre | 270 ms |
| Ctrl+S en ligne → version écrite par OnlyOffice → **rapatriée dans le montage par le service** ; l'éditeur n'écrit rien | oui |
| **Hors ligne** (vraie coupure réseau) : docx, xlsx, pptx ouverts depuis le montage, édités, Ctrl+S → **écrits dans le montage** (état `pending`) ; aucune requête réseau, aucun fichier d'éditeur manquant | ouverture 1,5 s |
| Retour du réseau → **le service envoie** (une seule version), **retour automatique en collaboratif** | 2 à 2,8 s |
| **Bascule** en ligne → local : détection (`onInfo`), **délai de grâce 3 s**, extraction de la mémoire de l'éditeur en ligne (cross-origin, texte non acquitté compris), réouverture locale | coupure → local en 4,5 s |
| Retour **sans divergence** : attente de la sauvegarde finale de notre session (heuristique D2 bis), écriture dans le montage, envoi par le service, nouvelle session collaborative | 8 à 15 s après le rétablissement |
| Retour **avec divergence** (un autre client a modifié pendant la coupure) : copie « Nom (conflit Claire 2026-12-15).docx » (date locale) écrite dans le dossier Twake Drive et envoyée par le service, original intact ; la fenêtre reste sur notre version (la copie, rouverte en collaboratif), bandeau « Modifié par … pendant votre absence : ouvrir sa version », qui ouvre l'original dans sa fenêtre (F.2) | copie rouverte 27 s après le rétablissement |
| **Toujours en local** (préférence) : fichier verrouillé (`edit.begin`), changement d'un autre client **retenu** par le service (fichier non remplacé sous l'éditeur), Ctrl+S suivant → copie de conflit de notre version par le service, original = version du serveur, l'éditeur continue sur la copie ; verrou levé à la fermeture (F.3) | oui |
| **Garder à jour** : après un Ctrl+S en ligne, la version du Document Server est dans le cache (état `cached` à la nouvelle révision) sans que rien n'ait lu le fichier (B.4) | oui |
| **Journal anti-plantage** : instantané après chaque rafale de modifications, plantage simulé, récupération au redémarrage, envoi au retour du réseau | oui |

Captures : `app/screenshots/08-*.png` (collaboratif, hors ligne docx/xlsx/pptx, retour, reconnexion, bascule,
retour sans divergence, divergence, récupération). Rapport : `$OUT/report-office.md`. Dernier passage complet :
**55/55** (2026-12-15, soir, avec F.2, F.3 et B.4 ; capture `08-12-toujours-local-conflit.png`) ; 59 tests unitaires.

## 2. Organisation (`app/src/office/`)

| Fichier | Rôle |
|---|---|
| `engine.ts` | **interface « moteur Office »** (`OfficeEngine` et ses parties, `Converter`, `EditorBuild`) : rien d'OnlyOffice en dehors de l'adaptateur (§ 2 bis, ADR 026) |
| `registry.ts`, `engines/index.ts` | registre des moteurs et **sélection** (réglage, moteur servi par la plateforme, OnlyOffice par défaut) |
| `engines/onlyoffice/engine.ts`, `index.ts` | adaptateur OnlyOffice : schéma privilégié `oo://`, documents locaux, configuration en ligne, scripts d'observation et d'extraction (`asc_nativeGetFile`), injection du faux serveur, règle x2t ; entrée du registre (crée x2t et le jeu de polices) |
| `engines/onlyoffice/assets.ts`, `manifest.json` | éditeurs pris chez la plateforme (§ 9 ter) : détection du build, préchargement, cache par version, « fetch-through » |
| `engines/onlyoffice/web/` | `editor-onlyoffice.js` (crée l'éditeur avec `DocsAPI`, lit le document) et faux socket.io (`fake-io.js`), servis sous `/local/onlyoffice/` |
| `web/` | page hôte générique (`editor.html/js/css` : barre de titre de la maquette, bandeaux, pont avec le processus principal) ; charge le script du moteur |
| `x2t.ts`, `x2t-worker.ts`, `fonts.ts` | x2t-wasm dans un **`utilityProcess`** (redémarré s'il plante), règle d'assortiment des versions ; jeu de polices. Propres à la famille OnlyOffice mais laissés ici : lus par chemin par les scripts de construction |
| `session.ts` | une fenêtre = un document : automate en ligne / reconnexion / bascule / local / envoi / divergence |
| `stores.ts` | d'où vient le document et où il repart : `MountStore` (service de synchro) ou `ApiStore` (API directe) |
| `heuristic.ts` | **l'heuristique D2 bis, isolée dans une seule fonction**, en attendant l'API des sessions |
| `journal.ts` | journal anti-plantage (`<userData>/office/journal/<id>/`, mode 700) |
| `mount.ts` | service de synchronisation vu par l'éditeur : `item.info` (repli : attributs étendus par `getfattr`), verrou d'édition `EditLock`, `keepFresh`, écriture dans le dossier Twake Drive |
| `platform.ts` | API de la plateforme (`/files`, `/office/:id/open`, `PUT If-Match`, copies de conflit) |
| `index.ts` | `OfficeManager` : protocole, IPC, sonde réseau, ouverture, récupération, envois en attente, crochets de test |

Modifications des fichiers partagés, volontairement minimes : `src/main/main.ts` (création du gestionnaire,
`--open-file=` / fichiers en argument / seconde instance, `open-path` d'un fichier Office, crochets de test),
`scripts/build-main.mjs` (deux bundles et copie de `web/`), `package.json` (scripts `fetch-x2t`,
`office-manifest`), `bin/e2e` (sous-commande `office`). Dans `core/` (2026-12-15) : `item.info`, verrou d'édition et « garder à jour » de `twake-sync` (§ 6, `core/README.md`).

## 2 bis. Moteur Office interchangeable (2026-12-22, ADR 026)

Tout ce qui dépend du produit (OnlyOffice aujourd'hui ; Euro-Office ou ElixirOffice plus tard) passe par
l'interface `OfficeEngine` (`engine.ts`), en cinq parties :

| Partie | Méthodes | OnlyOffice |
|---|---|---|
| Éditeurs de la plateforme (`EditorAssetsProvider`) | `detectBuild`, `prefetch`, `cachedBuild`, `builds`, `buildDir`, `pruneBuilds` | build lu dans `api.js`, liste élaguée, cache `editors/onlyoffice/<build>/` |
| Serveur local (`LocalEditorServer`) | `scheme`, `registerProtocol`, `addDocument`, `dropDocument`, `documentMedia`, `localPageInfo`, `changeCountExpression` | `oo://`, `Editor.bin`, faux socket.io injecté avant sdkjs, `__tdoServer.changeEvents` |
| Éditeur en ligne (`OnlineEditorAdapter`) | `onlineConfig`, `editorFrameName`, `extractExpression`, `watchInstallScript`, `watchPollScript`, `internalFormat`, `documentContains` | clé `onlyoffice` de `/office/:id/open`, cadre `frameEditor`, `asc_nativeGetFile()`, rappels `Asc` (coupure, participants), `DOCY;v5`… |
| Convertisseur | `converter` (`toInternal`, `fromInternal`, `info`), `compat` | x2t-wasm, `x2tCompat` |
| Page hôte | `hostPageUrl`, `editorScript` (+ `label`, `licenseNotice`) | `oo://app/local/editor.html`, `/local/onlyoffice/editor-onlyoffice.js` |

S'y ajoutent `diagnostics()` (crochets de test `x2t` et `fonts`) et `dispose()`. La page hôte générique charge
`editorScript`, qui doit définir `window.tdOfficeEngine = { start(info, host), readDocument() }` ; le faux serveur
du moteur parle à la page par `window.tdOfficeHost` (`info`, `save`, `changed`, `log`).

**Sélection** (`registry.ts`) : `office.json` → `engine` (ou `TDESK_OFFICE_ENGINE`) s'il nomme un moteur connu ;
sinon le moteur reconnu dans la dernière réponse de `GET /office/:id/open` (`detectedEngine`, retenu au fil des
ouvertures en ligne) ; sinon `onlyoffice`. Choix journalisé (`office-engine`), crochet de test `engine`. Un moteur
détecté différent prend effet au démarrage suivant. Chaque moteur déclare son schéma privilégié dans son
`EngineDescriptor` : `registerOfficeSchemes()` les enregistre tous avant `ready`.

**Ajouter un moteur** : `engines/<id>/` avec un `EngineDescriptor` (`recognizes`, `create`) et un `OfficeEngine`,
ses fichiers web dans `engines/<id>/web/` (copiés par `build-main.mjs` sous `/local/<id>/`), une ligne dans
`engines/index.ts`. Points à vérifier (Euro-Office, ElixirOffice) : ADR 026. Le code générique (sessions, ADR 016,
verrou, journal, conflits, fenêtres) n'a pas à changer.

## 3. Éditeurs venus de la plateforme (§ 9 ter)

- **Build** = version de `api.js` (`?_dc=10.0.0-169`) + empreinte de ses adresses (`/10.0.0-89fc…/`). Cache :
  `<userData>/office/editors/onlyoffice/<build>/` ; les deux builds les plus récents sont gardés.
- **Quand** : dès qu'une ouverture en ligne révèle le serveur OnlyOffice (adresse retenue dans `office.json`), et
  au démarrage si l'adresse est connue et le réseau présent. En tâche de fond, 8 téléchargements en parallèle,
  écritures atomiques ; un build n'est utilisable hors ligne qu'une fois **complet**.
- **Jeu élagué** (`manifest.json`, généré par `pnpm office-manifest` depuis le conteneur du Document Server) :
  éditeurs de bureau word/cell/slide, sans aide, mobile, embed, pdf/visio, monaco, replis IE, sources des thèmes,
  traductions autres que fr/en : 1 893 fichiers, 135 Mo. **Aucune police** n'est téléchargée depuis le 2026-12-16
  (§ 3 bis) : celles du Document Server comprennent des polices Microsoft non redistribuables. 13 fichiers du jeu
  sont refusés (403) ou absents sur le serveur : ignorés.
- **Fetch-through** : un fichier demandé par l'éditeur local et absent du cache est pris sur le serveur si l'on est
  en ligne, et gardé. La liste n'a donc pas besoin d'être exacte pour chaque version : elle décide seulement de ce
  qui est disponible à la **première** utilisation hors ligne.
- **Autres moteurs** (Euro-Office, ElixirOffice) : même organisation `web-apps`/`sdkjs` annoncée, non vérifié ;
  un autre adaptateur d'`OfficeEngine` (§ 2 bis, ADR 026).

## 3 bis. Polices libres de l'éditeur local (2026-12-16)

L'éditeur local prend ses polices **uniquement dans le jeu livré avec l'application** (`resources/fonts`,
`src/office/fonts.ts`), jamais sur le serveur OnlyOffice : l'image du Document Server installe les polices Microsoft
(`ttf-mscorefonts-installer` : Arial, Times New Roman, Courier New…), qu'on ne peut pas redistribuer.

- **Contenu** (`infra/fonts/fonts.list`) : un sous-ensemble d'`ONLYOFFICE/core-fonts` (les polices libres du Document
  Server), épinglé au tag `v10.0.0.169`. Équivalents **métriques** (mêmes chasses, donc mêmes coupures de ligne et
  même pagination) : **Liberation Sans / Serif / Mono / Sans Narrow** pour Arial, Times New Roman, Courier New, Arial
  Narrow ; **Carlito** pour Calibri ; **Caladea** pour Cambria. Couverture : DejaVu, Open Sans, OpenSymbol (puces
  Symbol / Wingdings), Asana Math (équations), Droid Sans Fallback (chinois, japonais, coréen), Noto (arabe, scripts
  divers, emoji), Lohit (scripts indiens). Laissés de côté : Noto Sans KR (28 Mo, Droid couvre le hangul), les autres
  CJK lourds (Takao, Nanum, WenQuanYi, Arphic : 80 Mo), FreeFont, Ubuntu. 103 fichiers, 27 Mo installés, 16 Mo zippés
  (contre 243 fichiers et 165 Mo pour le jeu du serveur).
- **Licences** : SIL OFL 1.1 (Carlito, Caladea, Noto, Lohit, Asana), OFL 1.0 (OpenSymbol), Apache 2.0 (Open Sans,
  Droid), Bitstream Vera + domaine public (DejaVu), GPL 2 avec exception pour les polices (Liberation 1.07.4, celle
  d'ONLYOFFICE ; source et texte de licence d'origine dans `infra/fonts/licences/liberation.txt`). Le jeu contient
  `NOTICE.md` (tableau : dossier, licence, rôle, familles) et `licences/<dossier>/` : livrés avec l'application.
- **Index** : `AllFonts.js`, vignettes de la liste des polices (`fonts_thumbnail*.png`) et fichiers `fonts/NNN`
  générés par **`allfontsgen` d'ONLYOFFICE, compilé par nous** depuis `ONLYOFFICE/core` `v10.0.0.169` (même source
  que notre x2t : `infra/x2t-wasm/versions.env`), ICU 74.2 comme `build_tools`, sans le système (`--use-system=false`).
  Seule modification : `graphics` sans HEIF (inutile pour les polices). **`bin/build fonts`** (conteneur
  `tdesk-fonts`, volume `tdesk-fonts-work`) : quelques minutes la première fois (ICU, bibliothèques de `core`), ≈ 30 s ensuite ; **reproductible** (même
  sha512, vérifié par deux constructions). Sortie `.tdesk-out/fonts/<version>/twake-fonts.zip`.
- **Dans l'application** : `scripts/fetch-fonts.mjs` (sha512 épinglé dans `fonts.ts`) dépose le jeu dans
  `vendor/fonts/<version>` depuis la construction locale ou, à défaut, sa publication (adresse dans `fonts.ts` ; **pas
  encore publiée**, voir `docs/todo.md`). `bin/build linux|windows` le construit au besoin et l'exige ; la CI Windows
  le télécharge (avertissement tant qu'il n'est pas publié). Le protocole `oo://` sert `sdkjs/common/AllFonts.js`,
  `fonts/*` et `sdkjs/common/Images/fonts_thumbnail*` depuis ce jeu ; le préchargement ne télécharge plus aucune police.
  Sans jeu (développement sans `fetch-fonts`), l'ancien comportement (polices du serveur) reste en repli, signalé
  au démarrage (`office-fonts` dans le journal). `TDESK_FONTS_DIR` choisit un autre dossier (vide : aucun jeu).
- **Remplacement** : un document en Calibri est affiché en Carlito (l'éditeur garde le nom « Calibri » dans le
  document et la liste ; aucun changement du fichier). La substitution est celle de sdkjs (dictionnaire de polices et
  PANOSE) ; vérifiée par `bin/e2e office` (scénario `fonts`, § 9).
- **x2t** : ne reçoit toujours pas de polices (notre x2t-wasm n'a pas d'accès aux fichiers, pas de NODEFS) : sans effet
  sur docx ↔ format interne ; nécessaire plus tard pour l'export PDF local.

## 4. x2t : ressource versionnée de l'application

- **x2t-wasm `10.0.0.169+tdesk1`**, **compilé par nous** depuis ONLYOFFICE/core (§ 4 bis), épinglé par sha512
  dans `src/office/x2t.ts`, installé par `pnpm --filter twake-desktop-ng-app fetch-x2t` dans
  `app/vendor/x2t/<version>/` (ignoré par git ; dans les ressources du paquet : `process.resourcesPath/x2t`).
  Jusqu'au 2026-12-15 : x2t-wasm 9.3.2+4 de CryptPad (dérivé d'Euro-Office), remplacé (décision B.5).
- **Règle d'assortiment des versions** : les éditeurs n'échangent avec x2t que leur **format interne**
  (`DOCY`, `XLSY`, `PPTY`, chacun avec sa version). Un x2t convient à un build d'éditeurs **si et seulement s'il
  lit et écrit les versions de format que ces éditeurs produisent** ; c'est vérifié à **chaque extraction**
  (`x2tCompat`, formats connus : `DOCY;v5`, `XLSY;v2`, `PPTY;v1`). Préféré : x2t compilé depuis ONLYOFFICE/core à la
  **même version majeure.mineure** que les éditeurs de la plateforme (« exact », c'est le cas aujourd'hui : x2t
  10.0.0.169 avec les éditeurs 10.0.0-169 de la stack) ; accepté : une autre version aux formats identiques
  (« format », ex. l'ancien x2t 9.3.2 avec les éditeurs 10.0.0, vérifié sur les trois types). Sinon l'éditeur
  local est refusé pour ce build et la bascule se replie sur la dernière version enregistrée. À chaque montée de
  version du serveur de production : recompiler x2t à la même version (§ 4 bis) et `bin/e2e office`.

## 4 bis. Compilation de x2t en WebAssembly (`infra/x2t-wasm/`, `bin/build x2t`)

_2026-12-16, décision B.5 : notre propre x2t, depuis les sources officielles d'ONLYOFFICE, plus celui de CryptPad._

- **Sources** : ONLYOFFICE/core **v10.0.0.169** (commit `76af764f`, même build que le Document Server de la stack,
  `api.js?_dc=10.0.0-169`) et ONLYOFFICE/build_tools v10.0.0.169, clonés à des révisions épinglées
  (`infra/x2t-wasm/versions.env`). Bibliothèques tierces récupérées par les scripts d'ONLYOFFICE eux-mêmes (qui
  épinglent leurs commits : libxml2, gumbo, katana, md4c, glm, mdds, librevenge, libodfgen, libetonyek, harfbuzz,
  brotli), plus boost 1.84.0 (archive vérifiée par sha256), OpenSSL 1.1.1f (la version de `build_tools`) et
  hyphen (commit épinglé), compilés avec emscripten.
- **Chaîne** : image `tdesk-x2t-wasm:emsdk-4.0.11` (`infra/x2t-wasm/Dockerfile` : Ubuntu 22.04 épinglée par
  empreinte, qmake de Qt 6, emsdk 4.0.11 épinglé par commit) ; `infra/x2t-wasm/build.sh` tourne dans un conteneur
  limité à 10 cœurs (`--cpus`), arbre de travail dans le volume `tdesk-x2t-work` (reprise incrémentale : une étape
  faite n'est pas refaite ; un changement de `build.sh`, `versions.env`, du correctif ou des `stubs/` repart
  d'un checkout propre), cache d'emscripten dans `tdesk-x2t-emcache`.
- **Méthode** : celle de CryptPad (`cryptpad/onlyoffice-x2t-wasm`, AGPL) dans sa **v9.3.0+0**, la dernière
  construite depuis ONLYOFFICE/core (leurs versions suivantes partent d'Euro-Office) : chaque bibliothèque de core
  compilée en statique par qmake + `emmake`, puis x2t lié avec `-sERROR_ON_UNDEFINED_SYMBOLS=0`, `main1` exporté
  et `--pre-js` (pas d'exécution de `main` au chargement). Nos écarts : correctif réduit et porté sur 10.0
  (`patches/core-wasm.patch`, en-tête explicatif ; 20 fichiers, surtout des fichiers de projet), moteur JS de
  `doctrenderer` remplacé par un bouchon écrit pour les en-têtes 10.0 (`stubs/doctrenderer_wasm.cpp` : rendu
  PDF/images et application de changements impossibles, erreur propre), OpenSSL réellement compilé en wasm
  (CryptPad n'en prenait que les en-têtes), OFDFile et StarMath (formules des ODF) liés, HEIF retiré proprement
  (`CONFIG+=x2t_wasm`), version annoncée « 10.0.0.169 » (`PRODUCT_VERSION`/`BUILD_NUMBER`).
- **Même interface que l'ancienne ressource** : `x2t.js` (CommonJS d'emscripten, `Module.ccall('main1', …)`,
  `Module.FS`) + `x2t.wasm` ; `x2t-worker.ts` n'a pas changé.
- **Pas dans ce x2t** : FB2 (comme CryptPad), HEIF, tout ce qui passe par le moteur JS (rendu en PDF ou en images
  depuis le format interne, fusion de changements par `doctrenderer`). Les conversions OOXML ↔ format interne,
  seules utilisées par l'éditeur local, n'en dépendent pas.
- **Licence et provenance** : x2t est sous AGPL-3.0-only avec les conditions additionnelles d'Ascensio System SIA
  (`LICENSE` de core, notes du prototype § 5) ; c'est une version modifiée, ce que disent l'en-tête du correctif et
  `BUILD-INFO.txt`. Les fichiers repris de CryptPad (`pre-js.js`, `wrap-main.cpp`, la logique du correctif)
  sont courts et suivent la même licence ; le dépôt CryptPad n'a pas de fichier de licence propre (core est AGPL).
- **Où est le binaire** : rien dans git. `bin/build x2t` écrit `x2t.zip` (+ `.sha512`, `BUILD-INFO.txt`) dans
  `.tdesk-out/x2t/<version>/` ; `fetch-x2t` le prend là, vérifie le sha512 épinglé dans `x2t.ts` et l'installe
  dans `app/vendor/x2t/<version>/`. `X2T.url` (copie publiée) est **vide tant que le zip n'est pas publié** :
  à faire avant la fusion dans main (la CI, `bin/build linux`, en a besoin), voir `docs/todo.md`.

| Mesure (2026-12-16) | Notre x2t 10.0.0.169 | CryptPad 9.3.2+4 |
|---|---|---|
| `x2t.wasm` (brotli) | 54,6 Mo (8,1 Mo) | 38,4 Mo (7 Mo) |
| `x2t.js` | 113 Ko | 141 Ko |
| Conversions sur 18 documents (`compare.mjs`) | 17 réussies, texte identique | les mêmes 17 |
| docx → format interne, 1ʳᵉ conversion du processus | 23 à 222 ms | 28 à 243 ms |
| Initialisation du module dans le `utilityProcess` | 0,31 à 0,33 s | ~0,13 s (prototype) |
| `bin/e2e office` (55 vérifications, 125 conversions docx/xlsx/pptx ↔ format interne) | tout vert, conversion la plus longue 113 ms | tout vert |
| Compilation complète (volume vide, 10 cœurs) | 23 min 30 s | — |

Plus gros que CryptPad : core 10.0 a plus de code (éditeur PDF, OFD…), et nous lions en plus OpenSSL compilé, OFD
et StarMath ; `-Os` est limité sur l'inlining (`--one-caller-inline-max-function-size=200` : sans limite, une
seule fonction occupait la passe `inlining-optimizing` plus d'1 h 20).

```
bin/build x2t                       # -> .tdesk-out/x2t/<version>/ (x2t.zip, x2t.zip.sha512, BUILD-INFO.txt)
pnpm --filter twake-desktop-ng-app fetch-x2t     # après mise à jour du sha512 dans src/office/x2t.ts
node infra/x2t-wasm/compare.mjs <dir x2t A> <dir x2t B> /tmp/cmp fichiers…   # aller-retour, texte, lectures croisées
KEEP_GOING=1 bin/build x2t          # portage : toutes les erreurs de compilation d'un coup (une bibliothèque en échec : rien n'est livré)
```

Monter de version : changer les tags et commits dans `versions.env` (core, build_tools), `X2T_VERSION`, relancer
`bin/build x2t` ; si le correctif ne s'applique plus, le refaire sur la nouvelle version (`KEEP_GOING=1` liste les
erreurs de toutes les bibliothèques), puis `compare.mjs` contre la version précédente et `bin/e2e office`.

## 5. Les modes et la bascule

```
ouverture ─┬─> Collaboratif ──(onInfo « disconnected » ou sonde KO)──> Reconnexion… ──(3 s, toujours coupé)──> bascule ──> Local · hors ligne
           │        ^                                                     └──(reconnecté)──> Collaboratif
           │        └────────────(envoyé : retour automatique)──── Envoi… <──(réseau revenu : 2 sondes OK)── Local
           └─> Local · hors ligne (ouvert sans réseau)                                └──(modifié par d'autres)──> notre copie de conflit, en Collaboratif
```

- **Retour avec un vrai conflit** (F.2, Ben 2026-12-15) : notre version devient la copie de conflit « Nom (conflit
  <Nom> AAAA-MM-JJ).docx » (date locale), l'original garde la version du serveur ; la fenêtre **reste sur notre
  version** : la copie, rouverte en collaboratif (`continueOnCopy` dans `session.ts`), avec le bandeau « Modifié par
  <nom> pendant votre absence : ouvrir sa version » ; « ouvrir sa version » ouvre l'original dans sa propre fenêtre.
  <nom> : auteur de la version du serveur d'après la plateforme (`authorOf`, mêmes règles que le service : client
  OAuth, application, autre instance), « quelqu'un d'autre » s'il est inconnu (sauvegarde du Document Server). Si la
  copie ne peut pas être rouverte (réseau retombé), repli sur l'ancien bandeau « version divergente ».

- Sonde : `GET /version` de l'instance toutes les secondes (chute au premier échec, retour après deux succès).
- Extraction : `asc_nativeGetFile()` dans le cadre de l'éditeur, depuis le processus principal
  (`webFrameMain.executeJavaScript`, marche quelle que soit l'origine), conversion par x2t, réouverture locale
  dans la **même fenêtre**. Repli si elle échoue : dernière version enregistrée (téléchargée à l'ouverture en
  ligne), avec un bandeau qui le dit.
- En local, la fenêtre bloque et journalise toute requête qui n'est pas `oo:`, `blob:` ou `data:`.
- « On peut continuer à écrire » pendant l'envoi : le compteur de modifications du faux serveur dit si
  l'utilisateur a tapé pendant l'envoi ; si oui, un nouvel envoi part, fondé sur la révision qu'on vient d'écrire.

## 6. Éditeur et service de synchronisation : un seul envoyeur (ADR 016)

Un document n'est jamais envoyé deux fois ni écrasé, parce qu'**il n'a qu'un envoyeur** :

| Situation | Qui écrit sur la plateforme | Ce que fait l'éditeur |
|---|---|---|
| Fichier du dossier Twake Drive, **en ligne** | le Document Server (rappel `/office/callback`) | n'écrit **rien** dans le dossier Twake Drive ; le service rapatrie les versions (md5 : rien ne repart). Document dont le contenu est en cache : marqué « garder à jour » (`cache.keep_fresh`, 7 jours, à l'ouverture et à la fermeture), le service télécharge aussitôt chaque version du DS dans le cache et ne l'évince pas (B.4) |
| Fichier du dossier Twake Drive, **édité en local** (ouvert hors ligne, préférence « toujours en local », récupération) | le **service** (`If-Match` sur la révision de départ ; copie de conflit à lui si le serveur a changé) | **verrou d'édition** (`edit.begin`, pris avant la lecture du fichier, bail de 60 s renouvelé, levé par `edit.end` en quittant le mode local, à la fermeture ou si l'application meurt) : le service ne remplace pas le fichier sous l'éditeur, il retient la version du serveur. Chaque Ctrl+S écrit le fichier ; si le serveur avait changé, le service fait la **copie de conflit de notre version** et l'original prend celle du serveur : l'éditeur continue sur la copie (enregistrements suivants dedans, verrou déplacé), bandeau « Modifié par … pendant que vous l'éditiez : ouvrir sa version » (F.3). Filet sans service à jour : avant d'écrire, vérifie que le fichier a toujours la révision ouverte (ou celle de son propre envoi), sinon écrit une copie de conflit |
| Fichier du dossier Twake Drive, **après une bascule** | le **service**, au retour seulement | pas de verrou (le service doit pouvoir rapatrier la sauvegarde finale de notre session). Ctrl+S → journal privé, **pas** le dossier Twake Drive (écrire tôt ferait la course avec cette sauvegarde finale → fausse divergence, D2 bis). Au retour : heuristique ; pas de divergence → attend que le fichier ait la révision courante (rapatriée), puis l'écrit ; divergence → crée la copie de conflit comme **nouveau fichier**, l'original n'est pas touché, et la fenêtre continue sur la copie en collaboratif (§ 5) |
| **Sans fichier** dans un dossier Twake Drive du poste (macOS avant son intégration, service arrêté) | l'**éditeur** (`PUT If-Match`, `POST` de la copie), **seulement après une bascule** (F.1) | `ApiStore` : jamais ouvert hors ligne (refus clair : « il ne s'ouvre qu'en ligne ») ; après une bascule, journal privé puis envoi au retour. Un document ouvert par identifiant alors qu'il a un fichier dans le dossier Twake Drive passe par le service (`item.info {id}` → `local_path`) |

Avant d'ouvrir en ligne un fichier du dossier Twake Drive qui a des modifications locales pas encore envoyées
(`pending`), l'éditeur attend 15 s leur envoi ; sinon il l'ouvre en local (sinon l'édition en ligne partirait d'une
version que le service va remplacer).

## 7. Journal anti-plantage

`<userData>/office/journal/<id>/` (700) : `entry.json` (fichier, magasin, origine, révision de départ, coupure),
`snapshot.bin` (document lu dans la mémoire de l'éditeur, écrit de façon atomique 1,5 s après chaque rafale de
modifications, à chaque Ctrl+S, à la bascule et à la fermeture), `media/`. État `editing` trouvé au démarrage =
plantage → « Récupérer » (rouvre en local, puis envoi au retour du réseau) ; état `pending` (fermé avant d'avoir pu
envoyer) → envoyé en tâche de fond dès que la plateforme répond. Effacé une fois le document sur la plateforme
(ou confié au service dans le montage).

## 8. Ouvrir un document

- Ligne de commande : `twake-desktop-ng --open-file=<chemin>` ou le chemin seul (et par la seconde instance) ;
  association de fichiers du paquet au lot 9 (`.desktop` avec `%f`, `MimeType=` docx/xlsx/pptx).
- Depuis l'interface : l'action `open-path` (chemin du Drive, ex. activité récente) ouvre l'éditeur pour un fichier
  Office.
- Chemin → identifiant : le service répond à `item.info {local_path}` → `{id, rev, state, held_rev, …}` (`twake-sync`
  sous Linux depuis le 2026-12-15, `twake-vfs` sous Windows ; `setSyncService` dans `mount.ts`, branché par `main.ts`
  sur le client JSON-RPC de l'application). Repli si le service ne répond pas (ancien `twake-sync`, pas connecté) :
  attributs étendus `user.twake.id` / `rev` / `state` par `getfattr` (repli `python3`) ; `TDESK_ITEM_INFO_RPC=0`
  force ce repli. Par identifiant (`open({id})`) : `item.info {id}` donne le `local_path` s'il y en a un.
- Verrou d'édition et « garder à jour » : `EditLock` et `keepFresh` dans `mount.ts` (appels `edit.begin`/`edit.end`,
  `cache.keep_fresh` ; contrat dans `core/README.md`, « API locale du service »).
- Préférence « Édition collaborative » (`officeCollaborative`) à faux : toujours en local.

## 9. Tests

- Unitaires (`pnpm test`) : build d'`api.js`, polices, adresses, préchargement et cache hors ligne, heuristique D2 bis
  (avec horloge simulée), journal (700, atomique), noms de copie de conflit (date locale), auteur (« Modifié par »),
  règle x2t, attributs étendus, format interne ; avec un faux service : `item.info`, verrou (bail renouvelé, `edit.end`),
  « garder à jour » seulement pour un contenu en cache, enregistrement qui suit la copie de conflit du service (F.3),
  refus d'ouvrir hors ligne sans fichier dans le dossier Twake Drive (F.1). `office-engines.test.ts` (2026-12-22) :
  registre et sélection du moteur (réglage, moteur de la plateforme, défaut, noms inconnus), reconnaissance d'une
  session OnlyOffice, réponses propres à l'adaptateur OnlyOffice derrière `OfficeEngine`.
- Service : `ONLY=editlock tests/core/run.sh` (`tests/core/editlock-in-container.sh`, claire) : `item.info`, verrou
  (retenue, `edit.end`, connexion fermée, bail expiré, renouvellement), verrou + enregistrement → copie de conflit,
  `cache.keep_fresh`.
- Bout en bout : `bin/e2e office` (≈ 12 min), conteneur `tdesk-e2e` avec `/dev/fuse` et `NET_ADMIN`, vrai
  `twake-sync` compilé depuis `core/` qui monte le Drive de **claire** (dossier `/OTL-app-<horodatage>`, rien d'autre
  n'est touché), OnlyOffice 10.0.0 de la stack, coupure réelle (`ip link set eth0 down`). Scénario `fonts` (2026-12-16) : un docx
  en Calibri, Cambria, Arial, Times New Roman et Courier New (`docx-fonts.py`) ouvert en ligne puis hors ligne ; vérifie
  que l'éditeur local charge Carlito, Caladea, Liberation Sans / Serif / Mono depuis le jeu de l'application et que le
  nombre de pages est le même qu'en ligne (captures `08-13-polices-en-ligne.png`, `08-14-polices-libres-hors-ligne.png`). Côté hôte, `helper.mjs`
  garde le réseau (copies de test, vérifications, « autre client »). Jeton de claire dans
  `~/.config/tdesk/office-e2e/` (700), monté en lecture seule. `ONLY=assets,online,offline,switch,div,lock,crash,fonts`.

## 10. Limites, pas fait

- **Heuristique D2 bis** toujours là (isolée dans `heuristic.ts`) : retour 8 à 55 s après une coupure brève, et
  une édition faite par quelqu'un d'autre dans OnlyOffice pendant notre absence serait remplacée (gardée dans
  l'historique). À remplacer par l'API `docs/specs/api-sessions-onlyoffice.md`.
- **Curseur et historique d'annulation** perdus à chaque bascule. Commentaires, suivi des modifications, impression
  et export PDF en local : non testés (x2t n'a pas les polices : le jeu libre ne sert qu'à l'éditeur, § 3 bis). Images insérées en ligne pendant la session :
  pas dans le cache local (perdues à la bascule, à prévoir : récupérer les `media/*` du DS).
- Fichier du dossier Twake Drive dont la dernière version n'est **pas en cache** : pas d'ouverture hors ligne
  (message clair). Atténué par « garder à jour » (B.4) pour les documents édités récemment dont le contenu était en
  cache ; un document jamais lu sur ce poste reste en ligne seulement.
- Copies de conflit faites par le **service** (édition locale, F.3) : date locale dans le nom (`today_local` de
  `twake-core`, Linux et Windows), comme celles de l'éditeur (F.2).
- Verrou d'édition : sur un fichier créé localement pas encore envoyé (identifiant `tmp-`), le verrou suit
  l'identifiant serveur au renouvellement suivant (≤ 20 s). Sous Windows depuis le 2026-12-16 : `twake-vfs` a
  `edit.begin`/`edit.end` et `cache.keep_fresh` (même code, `twake_core::editlock`), voir § 12.
- « Comparer » (maquette, divergence) : pas fait. « Forcer le mode local pour ce document » : pas fait (seulement la
  préférence globale).
- Windows : voir § 12 (parité vérifiée le 2026-12-16 ; bascule, xlsx/pptx, « toujours en local », récupération après
  plantage vérifiées le même jour au soir). macOS : rien.
- Jetons : l'éditeur lit le jeton d'accès de l'application (`SecretStore`) ; pas de rafraîchissement sur 401 (lot
  « jetons » en cours sur une autre branche).

## 11. Commandes

```
bin/build fonts                                               # jeu de polices libres (infra/fonts) -> .tdesk-out/fonts/<v>
pnpm install && pnpm --filter twake-desktop-ng-app setup      # Electron + x2t-wasm + polices (vendor/, sha512 vérifiés)
cd app && pnpm typecheck && pnpm test && pnpm build
bin/e2e office                                                # tout ; rapport /tmp/tdesk-e2e-office/report-office.md
ONLY=assets,switch bin/e2e office                             # un sous-ensemble (assets d'abord : cache des éditeurs)
pnpm --filter twake-desktop-ng-app office-manifest            # régénérer le jeu élagué depuis le conteneur du DS
pnpm start -- --open-file="$HOME/Twake Drive/Projets/Plan.docx"   # sur un poste avec écran et le service lancé
```

## 12. Windows (2026-12-16)

Le code de l'éditeur est le même ; ce qui manquait était côté service et paquet :

| Écart constaté | Correction |
|---|---|
| **x2t absent de l'installateur** (le job CI ne le téléchargeait pas) : toute bascule ou ouverture hors ligne échouait (« x2t introuvable … app.asar\vendor\x2t », journal de la VM) | job `windows-packages` : `scripts/fetch-x2t.mjs` (rendu compatible Windows : `fileURLToPath`, `tar.exe` du système) ; `resources\x2t` dans l'installateur |
| `twake-vfs` sans `edit.begin`/`edit.end` ni `cache.keep_fresh` : pas de verrou, le fichier pouvait être remplacé sous l'éditeur | même contrat que `twake-sync`, code commun `twake_core::editlock` (`core/crates/twake-vfs-windows/README.md`) |
| `twake-vfs` sans planificateur : un envoi refusé (412) restait « mis de côté », **sans copie de conflit** | planificateur de `twake-core` après chaque `pull` ; la copie de conflit est posée sur le disque (le fichier qui porte notre version prend le nom et l'identité de la copie, l'original redevient fichier fantôme de la version du serveur) : `MountStore` la retrouve comme sous Linux |
| Hors ligne, lire un fichier fantôme non hydraté attend le délai réseau (≈ 20 s) | `readOffline` refuse tout de suite si `item.info.available` est faux ; les copies de conflit des autres ne sont plus lues (hydratées) pour les comparer |

Vérifié dans la VM Windows 11 (`bin/deploy-windows --checks`, `app/tests/e2e/vm-windows.mjs`, instance `winui`,
installateur construit localement par `bin/build windows`, vraies coupures `bin/vm offline windows`) : docx ouvert
en ligne (collaboratif), éditeurs de la plateforme en cache, **coupure → docx ouvert hors ligne dans l'éditeur local,
verrou pris** (`item.info.edit_lock`), Ctrl+S → fichier du Twake Drive en attente d'envoi ; un 2e docx modifié aussi
hors ligne **et** par un autre client sur la plateforme ; retour du réseau → 1er docx envoyé une fois par le service
(contenu = notre modification), retour en collaboratif ; 2e docx → copie « Conflit (conflit <nom> <date locale>).docx »
faite par le service, envoyée avec notre version, original = version de l'autre client (sur la plateforme et dans le
dossier), **la fenêtre reste sur notre version (la copie) avec le bandeau « Modifié par … »**, puis la copie est rouverte
en collaboratif ; rien en attente ni mis de côté ensuite. Captures `w01-office-hors-ligne.png`,
`w02-office-conflit-copie.png` du rapport (`.tdesk-out/deploy/windows-<v>/report/`).

**Vérifié aussi le 2026-12-16 (soir)**, mêmes conditions (`ONLY=switch,formats,lock,crash`, captures `w03` à `w07`) :

| Scénario | Résultat dans la VM Windows 11 |
|---|---|
| `switch` : docx ouvert en ligne, saisie, **coupure en cours d'édition** | bascule en local 5 à 6,5 s après la coupure (délai de grâce 3 s compris), document **extrait de la mémoire de l'éditeur en ligne** (saisie non acquittée gardée) ; Ctrl+S → journal privé, pas le dossier Twake Drive (D2 bis) ; retour du réseau → les trois saisies sur la plateforme, réouverture en collaboratif 14 à 31 s après le retour, aucune copie de conflit, dossier Twake Drive à jour, rien en attente |
| `formats` : xlsx et pptx ouverts **hors ligne** | saisie (cellule A13, titre de la diapositive 1), Ctrl+S → fichier du dossier Twake Drive en attente d'envoi, aucun accès réseau bloqué ; retour → envoyés par le service (contenu = notre saisie), retour en collaboratif, aucune copie |
| `lock` : préférence « Édition collaborative » **désactivée**, changement sur le serveur pendant l'édition | ouvert en local en ligne, verrou pris ; Ctrl+S → envoyé aussitôt par le service ; l'autre client écrit : version **retenue** (`held_rev`), fichier non remplacé ; Ctrl+S suivant → **copie de conflit de notre version** par le service, original = version de l'autre (rien d'écrasé), la fenêtre continue en local sur la copie avec « Modifié par … pendant que vous l'éditiez », l'enregistrement suivant va dans la copie ; fenêtre fermée → plus de verrou |
| `crash` : édition hors ligne, application **tuée** (`Stop-Process -Force`) avant tout Ctrl+S | instantané du journal écrit après la saisie, sans Ctrl+S ; verrou levé avec la connexion ; au redémarrage, boîte « … n'a pas été fermé correctement » → « Récupérer » (UI Automation) → document rouvert en local avec la saisie, bandeau « Document récupéré » ; retour du réseau → saisie envoyée, collaboratif, journal vidé |

Défauts trouvés et corrigés : le bandeau de titre de la fenêtre gardait le nom de l'original quand l'éditeur
continuait sur la copie de conflit (« toujours en local ») : il suit maintenant le document édité (`ChromeState.title`).
Constats sans correction : (1) le service lancé par l'application hérite de ses poignées ; une application tuée
laisse ainsi son port DevTools (tests seulement : l'application n'en ouvre pas sans `--remote-debugging-port`)
ouvert dans le service ; le test relance l'application sur un autre port ; (2) « Modifié par quelqu'un d'autre » quand
l'autre client est un client OAuth sans nom lisible (jeton `bin/stack token`), comme sous Linux. Côté tests :
`window.close()` depuis la page n'a jamais fermé les fenêtres de l'éditeur (Chromium l'ignore pour une fenêtre
qui n'a pas été ouverte par un script) : le test ferme maintenant par la case ✕ (UI Automation, `WM_CLOSE`), ce qui
fait passer le vrai chemin de fermeture (dernier enregistrement, `edit.end`).
