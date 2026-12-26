# Windows : installateur, service, mise à jour automatique (lot 9, partie Windows)

_2026-12-15, mis à jour le 2026-12-16 (construction locale, vérifications Office et applications) — statut : proposé, en attente de validation par Ben. Décisions : ADR 024 (précise les ADR 012, 015, 017)._

## En bref

| Étape | Commande | Résultat |
|---|---|---|
| Construire | pousser une branche `ci/windows-<sujet>` (ou `main`) : job CI `windows-packages` | artefact `windows-packages` : `twake-desktop-ng-<v>-setup-x64.exe`, `.blockmap`, `test.yml`, `SHA256SUMS`, `build-info.json` |
| Construire sans pousser | `bin/build windows` (NSIS sous wine, conteneur `electronuserland/builder:wine`) | les mêmes fichiers dans `.tdesk-out/packages/windows/<v>/` ; à installer par `bin/deploy-windows --version <v> --no-publish` |
| Récupérer et publier | `bin/publish windows --run <id du run>` | téléchargé par `gh` dans `.tdesk-out/packages/windows/<v>/`, empreintes vérifiées, page `builds.tdesk…` + canal `test` (`test.yml`) |
| Déployer et tester dans la VM | `bin/deploy-windows [--version N] [--update-to M]` | installation silencieuse, assistant réel (instance `winui`), tests de fumée, captures, journaux, test de mise à jour |
| Instance de test | `bin/stack reset winui` | instance dédiée `winui.cozy.tdesk…`, jeu `small` |

**Construction locale** (2026-12-15, nuit) : NSIS demande wine (electron-builder exécute le désinstallateur généré
pour l'extraire ; `tdesk-build:22.04` n'en a pas : `spawn wine ENOENT`), mais l'image officielle
`electronuserland/builder:wine` (6 Go) le fournit : **`bin/build windows [--version V]`** construit l'installateur
depuis l'arbre de travail (`twake-vfs.exe` compilé en croisé, cible GNU, `infra/rust-windows` ; Electron win32-x64
téléchargé ; x2t ; NSIS sous wine) dans `.tdesk-out/packages/windows/<v>/`, au même format que l'artefact de la CI
(`build-info.json` porte `"local"`), en 3 min environ. Sert à essayer une branche **non poussée** ; la CI reste la
référence (MSVC, CRT statique). Sans jeton du flux.

Plus léger encore, sans installateur : **`tests/windows/deploy-dev.sh`** remplace dans l'application installée de la VM
`resources\app.asar` (l'asar installé, `dist/` reconstruit ; son `package.json`, donc la version, est gardé),
`resources\x2t\` et `resources\bin\twake-vfs.exe`, puis relance l'application (qui relance le service). Le compte, les
réglages et les données restent. La mise à jour automatique suivante remplace le tout.

## Construction (job `windows-packages`, `.github/workflows/ci.yml`)

- Exécuteur `windows-2025`. Extraction manuelle du dépôt **sans `infra/datasets/`** : le jeu de test contient
  exprès un nom interdit sous Windows (`a:b interdit sous Windows.txt`) et git refuse alors tout l'arbre sur NTFS.
- `cargo clippy -D warnings` (twake-core, twake-vfs-windows) puis `cargo build --release -p twake-vfs-windows`, chaîne
  MSVC, **CRT statique** (`-C target-feature=+crt-static`) : `twake-vfs.exe` ne dépend d'aucun redistribuable. MuPDF (ADR 036) est compilé par MSBuild avec `/MD` dans son projet : la variable `_CL_=/MT` de la CI (ajoutée par `cl.exe` après ses options) le passe aussi en CRT statique.
- `pnpm install --frozen-lockfile`, Electron win32-x64, **x2t-wasm** (`scripts/fetch-x2t.mjs`, depuis le 2026-12-15 :
  sans lui l'éditeur Office ne s'ouvre pas hors ligne ; décompression par le `tar.exe` de Windows), **jeu de polices libres** (`scripts/fetch-fonts.mjs`, depuis le 2026-12-16 ; téléchargé depuis sa publication, pas encore faite : d'ici là un avertissement et l'éditeur local prend les polices du serveur ; `bin/build windows` l'inclut toujours), `pnpm build`, icônes (`scripts/make-icons.mjs` produit aussi
  `icon.ico`), puis `electron-builder --win --x64` (`app/electron-builder.config.cjs`, `TDESK_TWAKE_VFS`).
- Version `aa.MMjj.HHmm` UTC sans zéros de tête (`26.1216.2130`), donnée par `bin/build version` comme pour
  `bin/build linux` : chaque partie tient dans les 16 bits des numéros de version de Windows (le numéro de version
  du fichier `.exe` est donc juste, il ne plafonne plus à `0.1.65535.0`), et toute version de ce format est plus
  récente que les anciennes `0.1.<aaMMjjHHmm>` déjà installées. **Aucun jeton du flux** dans un build de la CI.

## Contenu de l'installation

| Élément | Emplacement |
|---|---|
| Application | `%LOCALAPPDATA%\Programs\twake-desktop-ng\twake-desktop-ng.exe` (par utilisateur, sans droits administrateur) |
| Service | `…\resources\bin\twake-vfs.exe` |
| Raccourcis | menu Démarrer et bureau « Twake Desktop NG » ; entrée « Applications installées » (HKCU) |
| Réglages, journaux de l'application | `%APPDATA%\Twake Desktop NG\` (`config.json`, `logs\app.jsonl`, `logs\twake-vfs.log`, `update-token`) |
| Données du service | `%LOCALAPPDATA%\TwakeDesktop\` (`twake.db`, `vfs.db`, `work\`, `status.json`, `twake-sync.pipe`) |
| Compte | Gestionnaire d'identifiants, `twake-desktop-ng/account` (ADR 015) |
| Démarrage du service | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, valeur `TwakeDesktopNG.Sync` |
| Twake Drive | `C:\Users\<utilisateur>\Twake Drive`, racine de synchronisation Cloud Files (volet de navigation) |

Scripts propres à l'installateur : `app/packaging/windows/installer.nsh` (arrêt de `twake-vfs.exe` de l'utilisateur
avant de remplacer les fichiers ; à la désinstallation, clé Run supprimée et racine désenregistrée — les fichiers
présents sur le disque restent, le compte reste dans le Gestionnaire d'identifiants).

## Service et application

- L'application trouve `twake-vfs.exe` dans `resources\bin\`, écrit le compte par `twake-vfs account save`, écrit la
  clé Run puis démarre le service (`app/src/main/service-windows.ts`). Au démarrage suivant, elle garde le service
  qui tourne s'il a le même exécutable et le même dossier ; sinon elle l'arrête et le relance.
- Connexion par le tube nommé dont le nom est lu dans `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe`
  (`pipefile:` dans `app/src/service/contract.ts`), relu à chaque reconnexion.
- Barre système : **panneau riche ancré** (mode par défaut sous Windows), menu contextuel au clic droit. Windows 11
  range les nouvelles icônes dans le débordement (^) : l'utilisateur peut l'épingler (Paramètres > Barre des
  tâches), `bin/deploy-windows` le fait par le registre (`NotifyIconSettings\…\IsPromoted`).
- Éditeur Office : un docx/xlsx/pptx de `C:\Users\<u>\Twake Drive` (double-clic avec « Ouvrir avec », ou
  `twake-desktop-ng.exe "<chemin>"`) est identifié par `item.info {local_path}` (identité du fichier fantôme, donc juste
  même après un renommage local pas encore envoyé). Depuis le 2026-12-16, même comportement que sous Linux : édition
  hors ligne dans l'éditeur local (x2t livré), verrou d'édition et « garder à jour » par `twake-vfs`, copie de conflit
  faite par le service, la fenêtre reste sur notre version (`app/README-office.md` § 12).
- Applications Twake (lot 8) : lanceur, fenêtres, session web de l'assistant, Drive hors ligne en lecture seule à
  partir de `twake-vfs` (`tree.list`, `item.info`), vérifiés dans la VM (`docs/architecture/applications-pwa.md` § 9 ter).
- CLI de diagnostic : `twake-vfs rpc status`, `twake-vfs rpc item.info "{\"path\":\"/Docs/a.docx\"}"`,
  `twake-vfs account show` (dans la session de l'utilisateur : le Gestionnaire d'identifiants n'est pas lisible depuis
  une session SSH ouverte par clé).

## Mise à jour automatique

- Même flux que Linux : `https://updates.tdesk.dev.sonadresse.com/test/test.yml` + l'installateur et son `.blockmap`
  (liens physiques vers la page), jeton porteur (ADR 017). `bin/publish` ne supprime que les anciens installateurs
  du même système (2 versions gardées par système dans le canal).
- Côté application : électron-updater `NsisUpdater` ; actif si l'application est installée (présence de
  `resources\app-update.yml`) et qu'un jeton est disponible (`TDESK_UPDATE_TOKEN`, `%APPDATA%\Twake Desktop NG\update-token`,
  ou `resources\update.json` — jamais pour un build de la CI). Téléchargement en arrière-plan, installation
  silencieuse **à la fermeture** (ou au clic sur la notification), relance ; l'installateur arrête le service,
  l'application relancée le redémarre.
- Intégrité : SHA-512 de `test.yml` vérifié par electron-updater ; pas de vérification de signature tant que les
  builds ne sont pas signés (aucun `publisherName` déclaré).
- **SmartScreen** : un installateur non signé téléchargé par un navigateur (marque « du Web ») affiche « Windows a
  protégé votre ordinateur » ; « Informations complémentaires » → « Exécuter quand même ». Les fichiers copiés par
  SSH et les mises à jour téléchargées par l'application n'ont pas cette marque.

## Tests dans la VM (`bin/deploy-windows`)

Pré-requis : VM démarrée (`bin/vm-windows up`), instance `bin/stack reset winui`, version récupérée de la CI
(`bin/publish windows --run <id>`). Déroulé :
1. publication de N sur le canal `test` ;
2. état propre : le prototype du lot 4 (tâche planifiée `TwakeVfs`, `token.json`, instance `win`) est retiré avec sa
   racine de synchronisation, ainsi qu'une installation précédente, les données et le compte ;
3. installation silencieuse `/S` (par SSH), dépôt de `update-token` ;
4. application lancée dans la session interactive (tâche planifiée dont l'action est l'application), port DevTools
   tunnelé par SSH, **assistant piloté** (`app/tests/e2e/vm-wizard.mjs` : OAuth réel sur `winui`, épinglage de
   « Projets/Lancement 2027 ») ;
5. vérifications : service dans la session 1 et une seule instance, clé Run, API « à jour » par le tube, compte dans
   le Gestionnaire d'identifiants (lu dans la session), aucun jeton dans les fichiers, `item.info`, fichiers fantômes,
   dossier épinglé téléchargé, Explorateur, panneau ancré, docx ouvert dans l'éditeur ; captures ;
6. avec `--update-to M` : application relancée avec un intervalle de vérification court, publication de M,
   attente de M installée, application et service revenus.

Options ajoutées le 2026-12-16 : `--no-publish` (version construite localement par `bin/build windows`, pas mise sur le
canal `test`) et `--checks [liste]` (par défaut tous les scénarios : `rpc,office,switch,formats,lock,crash,apps,writes`) : à la fin, `app/tests/e2e/vm-windows.mjs` par le port DevTools tunnelé,
avec de vraies coupures (`bin/vm offline windows on|off`) et l'API de la plateforme comme « autre client »
(`bin/stack token winui`) :
- `rpc` : champs de `tree.list`/`item.info`, verrou d'édition sur une connexion au tube gardée ouverte (changement du
  serveur retenu, `edit.end`, application), verrou levé à la fermeture de la connexion, `cache.keep_fresh` ;
- `office` : docx ouvert hors ligne dans l'éditeur local, Ctrl+S, retour du réseau → envoi par le service ; cas de
  conflit → copie (date locale), original intact, fenêtre sur la copie avec le bandeau, puis collaboratif ;
- `switch` : docx ouvert en ligne, saisie, coupure **en cours d'édition** → bascule en local (extraction de la mémoire
  de l'éditeur en ligne), Ctrl+S (journal privé), retour → notre version envoyée, collaboratif, aucune copie ;
- `formats` : xlsx et pptx ouverts hors ligne, saisie, Ctrl+S, retour → envoyés par le service ;
- `lock` : préférence « Édition collaborative » désactivée (`setConfig`), changement par un autre client pendant
  l'édition → retenu, puis copie de conflit de notre version par le service, la fenêtre continue sur la copie ;
- `crash` : édition hors ligne, application tuée (`Stop-Process -Force`), relance → « Récupérer » (cliqué par UI
  Automation dans la session interactive), document récupéré du journal, envoyé au retour. Le service, lancé par
  l'application tuée, a hérité de son port DevTools (9222) : l'application relancée prend le port 9223 (tunnel
  127.0.0.1:8249), puis tout est relancé normalement à la fin du scénario ;
- `apps` : lanceur, Drive (session de l'assistant, ou reconnexion avec « Se souvenir de moi » si elle a expiré au
  redémarrage), Drive hors ligne (dossiers, métadonnées, contenu, refus d'un partage), rechargement ;
- `writes` : écritures hors ligne depuis l'interface de Drive (nouveau dossier, import, renommage, déplacement,
  suppression d'un fichier et d'un dossier non vide) dans le dossier Cloud Files, puis retour : serveur == attendu,
  mêmes identifiants, aucun doublon.

Les fenêtres de l'éditeur sont fermées par la case ✕ (UI Automation, `WM_CLOSE`) : `window.close()` depuis la page est
ignoré par Chromium. Chaque passage crée un dossier `/WinCheck-<horodatage>` dans l'espace `winui` (laissé en place,
sans effet sur le reste). Résultat du 2026-12-16 : 47/47 vérifications (62/62 avec les tests de fumée, version locale
0.1.2612160016) ; le soir, avec les nouveaux scénarios : voir `docs/journal.md` (captures `w01` à `w11` dans
`.tdesk-out/deploy/windows-<N>/report/`).

Sorties : `.tdesk-out/deploy/windows-<N>/report/` (`report.md`, captures) et `logs/` ; `bin/publish report <N> --os windows`
les joint à la page.
