# Windows : installateur, service, mise à jour automatique (lot 9, partie Windows)

_2026-12-15 — statut : proposé, en attente de validation par Ben. Décisions : ADR 024 (précise les ADR 012, 015, 017)._

## En bref

| Étape | Commande | Résultat |
|---|---|---|
| Construire | pousser une branche `ci/windows-<sujet>` (ou `main`) : job CI `windows-packages` | artefact `windows-packages` : `twake-desktop-ng-<v>-setup-x64.exe`, `.blockmap`, `test.yml`, `SHA256SUMS`, `build-info.json` |
| Récupérer et publier | `bin/publish windows --run <id du run>` | téléchargé par `gh` dans `.tdesk-out/packages/windows/<v>/`, empreintes vérifiées, page `builds.tdesk…` + canal `test` (`test.yml`) |
| Déployer et tester dans la VM | `bin/deploy-windows [--version N] [--update-to M]` | installation silencieuse, assistant réel (instance `winui`), tests de fumée, captures, journaux, test de mise à jour |
| Instance de test | `bin/stack reset winui` | instance dédiée `winui.cozy.tdesk…`, jeu `small` |

Pas de construction locale : NSIS demande wine (electron-builder exécute le désinstallateur généré pour l'extraire ;
essai dans `tdesk-build:22.04` : `spawn wine ENOENT`). Le service seul se compile toujours depuis Linux
(`infra/rust-windows`, cible GNU) pour les tests de `core/crates/twake-vfs-windows`.

## Construction (job `windows-packages`, `.github/workflows/ci.yml`)

- Exécuteur `windows-2025`. Extraction manuelle du dépôt **sans `infra/datasets/`** : le jeu de test contient
  exprès un nom interdit sous Windows (`a:b interdit sous Windows.txt`) et git refuse alors tout l'arbre sur NTFS.
- `cargo clippy -D warnings` (twake-core, twake-vfs-windows) puis `cargo build --release -p twake-vfs-windows`, chaîne
  MSVC, **CRT statique** (`-C target-feature=+crt-static`) : `twake-vfs.exe` ne dépend d'aucun redistribuable.
- `pnpm install --frozen-lockfile`, Electron win32-x64, `pnpm build`, icônes (`scripts/make-icons.mjs` produit aussi
  `icon.ico`), puis `electron-builder --win --x64` (`app/electron-builder.config.cjs`, `TDESK_TWAKE_VFS`).
- Version `0.1.<aaMMjjHHmm UTC>` comme `bin/build linux`. **Aucun jeton du flux** dans un build de la CI.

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
  même après un renommage local pas encore envoyé).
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

Sorties : `.tdesk-out/deploy/windows-<N>/report/` (`report.md`, captures) et `logs/` ; `bin/publish report <N> --os windows`
les joint à la page.
