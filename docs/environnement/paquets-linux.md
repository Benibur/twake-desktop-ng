# Paquets Linux, mise à jour automatique, versions de test (lot 9, partie Linux)

_2026-12-15 — statut : proposé, en attente de validation par Ben. Décisions : ADR 017 (précise l'ADR 012)._

## En bref

| Étape | Commande | Résultat |
|---|---|---|
| Construire | `bin/build linux [--version X.Y.Z]` | deb, rpm, AppImage + `test-linux.yml` dans `.tdesk-out/packages/<version>/` |
| Publier | `bin/publish linux <version>` | page `https://builds.tdesk.dev.sonadresse.com` (Authelia) + canal `test` du flux `https://updates.tdesk.dev.sonadresse.com` (jeton) |
| Déployer et tester dans les VM | `bin/deploy-vms [--version N] [--update-to M]` | installation, tests de fumée, captures, journaux, test de mise à jour ; rapport joint à la page |
| Vérifier le flux | `tests/packaging/check-feed.sh` | règles d'accès vérifiées par la vraie chaîne publique |
| Jetons du flux | `~/dev/dev-hub/bin/dh updates-token init\|rotate\|drop-prev\|revoke\|status` | dans `~/.config/dev-hub/tdesk-updates.env` |
| CI | job `linux-packages` | paquets en artefacts (sans jeton : pas de mise à jour automatique) |

## Construction (`bin/build linux`)

- Conteneur `tdesk-build:22.04` (`infra/build/Dockerfile`) : Ubuntu 22.04 (glibc 2.35, ADR 006), Rust stable,
  Node 24 (somme de contrôle vérifiée), pnpm 12.4.2 par corepack, `rpm`, `fakeroot`.
- Le build part d'une **copie de l'arbre de travail** (fichiers suivis et non ignorés) : `node_modules` et
  `core/target` de l'hôte ne sont ni lus ni modifiés. Caches dans des volumes Docker : `tdesk-cargo`,
  `tdesk-build-target`, `tdesk-build-pnpm`, `tdesk-build-cache` (Electron, outils d'electron-builder).
- Étapes : `cargo build --release -p twake-sync` (binaire réduit par `strip`) → `pnpm install --frozen-lockfile`
  → `pnpm build` → icônes PNG dessinées par le code de l'application (`app/scripts/make-icons.mjs`, aucun
  binaire dans le dépôt) → electron-builder (`app/electron-builder.config.cjs`).
- Version (décision 5.6, ADR 024) : `aa.MMjj.HHmm` en UTC par défaut, **zéros de tête enlevés** (`26.1216.2130` pour le
  16/12/2026 à 21 h 30, `26.105.930` pour le 5 janvier à 9 h 30 : semver interdit les zéros de tête, l'ordre reste le
  même) ; `bin/build version` l'affiche, `--version` la fixe (refusée si elle a des zéros de tête ou une partie
  > 65535, limite des numéros de version de Windows). Toujours croissante, et **plus grande que les anciennes
  `0.1.<aaMMjjHHmm>`** (majeure 26 > 0) pour semver (electron-updater), dpkg et rpm : les versions de test déjà
  installées se mettent à jour normalement. Le commit, l'état « modifié » et la présence du jeton sont dans
  `build-info.json`.

## Contenu des paquets

| Élément | deb / rpm | AppImage |
|---|---|---|
| Application | `/opt/Twake Desktop NG/`, lien `/usr/bin/twake-desktop-ng` | dans l'image |
| Service | `resources/bin/twake-sync`, lien `/usr/bin/twake-sync` | `resources/bin/twake-sync` |
| Unité `systemd --user` | `/usr/lib/systemd/user/twake-sync.service` (non activée) | `resources/systemd/twake-sync.service` |
| Entrée de bureau, icônes | `/usr/share/applications/twake-desktop-ng.desktop`, `hicolor` 16 à 512 px | intégrées |
| Extension Nautilus et emblèmes | `/usr/share/nautilus-python/extensions/twake_desktop_ng.py`, `/usr/share/icons/hicolor/scalable/emblems/twake-*.svg` (recommandé : `python3-nautilus`) | — |
| Éditeur Office hors ligne | `resources/x2t` (x2t-wasm, téléchargé par `bin/build`), `resources/fonts` (polices libres et leurs licences, `NOTICE.md` ; construites par `bin/build fonts` au besoin) ; entrée de bureau associée aux docx, xlsx, pptx (« Ouvrir avec ») | idem |
| Dépendances | defaults d'Electron + `fuse3` (+ `libsecret`) ; recommandés : `libappindicator3-1`, `gnome-keyring` | `fusermount3` (runtime statique, pas de `libfuse2`) |
| Bac à sable Chromium | profil AppArmor (Ubuntu 24.04+) installé par le script de post-installation | `--no-sandbox` ajouté seulement si les espaces de noms sont interdits |

Identité : `appId` `app.twake.desktop.ng`, paquet `twake-desktop-ng`, distincte de cozy-desktop
(`io.cozy.desktop`). Scripts d'installation propres (`app/packaging/linux/`) : ceux d'electron-builder supprimaient
les liens lors d'une **mise à jour rpm** (l'ancien `%postun` passe après le nouveau `%post`).

L'unité lit un fichier d'environnement facultatif, `~/.config/twake-desktop-ng/twake-sync.env`
(`TWAKE_MOUNT`, `TWAKE_TOKEN_FILE`) : c'est à l'application de l'écrire (ou de poser un *drop-in*) puis de faire
`systemctl --user daemon-reload && systemctl --user enable --now twake-sync.service` (branche « démarrage du
service + jeton par le trousseau »).

## Page de téléchargement et flux de mise à jour

- `~/tdesk-builds/site` → `builds.tdesk…` (Authelia, groupe `tdesk`) : liste des versions, paquets, tailles,
  empreintes, commande d'installation, rapport des tests dans les VM. Page générée par `infra/build/builds-site.py`.
- `~/tdesk-builds/updates/<canal>/` → `updates.tdesk…` : `test-linux.yml` + installateurs (liens physiques vers
  ceux de la page). Le `.yml` est remplacé en dernier (publication atomique). Les installateurs des 2 dernières
  versions restent dans le canal, 8 versions sur la page.
- Sécurité du flux (détail : ADR 017) : refus par défaut, `Authorization: Bearer <jeton courant ou précédent>`,
  même 404 pour tout le reste, jetons de 256 bits hors dépôt, rotation sans coupure, révocation d'urgence.
- Application (`app/src/main/updater.ts`) : actif seulement une fois empaqueté, hors mode test, avec un jeton.
  Vérification 10 s après le démarrage puis toutes les 4 h ; canal choisi dans Préférences › Avancé (`test`
  ou `stable`, pris en compte au redémarrage). Journal : événements `update-*` dans `logs/app.jsonl`.

## Mise à jour selon le type de paquet

| Paquet | Chemin de mise à jour |
|---|---|
| AppImage | automatique : téléchargement en arrière-plan, remplacement du fichier à la fermeture (ou au clic sur la notification), relance |
| deb | l'application télécharge le `.deb` et l'installe au clic sur la notification (`pkexec`, mot de passe administrateur) ; ou `sudo apt install ./twake-desktop-ng-<v>-amd64.deb` depuis la page. Plus tard : dépôt apt signé (authentification Basic dans `auth.conf.d`) |
| rpm | idem avec `dnf` ; plus tard : dépôt dnf signé |

## Tests dans les VM (`bin/deploy-vms`)

Pré-requis : VM démarrées **avec leur état** (`bin/vm resume ubuntu`, `bin/vm resume fedora`) — jamais
`bin/vm start` (efface la démo). Pour chaque VM : installation du deb (Ubuntu 24.04) ou du rpm (Fedora 45) par
`apt`/`dnf`, vérification des fichiers, de l'unité (`systemd-analyze verify`) et de la dépendance `fuse3` ;
démarrage de **l'unité empaquetée** de `twake-sync` sous le nom `tdesk-pkg-sync` (copie du fichier livré, seul son
fichier d'environnement change ; jeton d'alice, montage `~/TwakeDriveNG` ; `twake-sync.service` lui-même, qui
appartient à l'application ou à une démo, n'est jamais touché) ;
lancement de l'application dans la session GNOME (`systemd-run --user`), contrôle du processus, de la version,
de l'icône de la barre système (StatusNotifierItem appartenant au processus), du flux ; captures QMP ;
journaux. Avec `--update-to M` : AppImage N lancée, publication de M, l'AppImage doit se remplacer et se
relancer en M ; l'application deb/rpm doit télécharger M, puis le paquet téléchargé est installé.

À la fin, les fichiers de test (jeton, copie de l'unité, données) sont supprimés ; le paquet installé et
l'AppImage restent. Sorties : `.tdesk-out/deploy/<N>/report/` (rapport + captures, joints à la page) et `logs/`. Les paramètres de test
(`TDESK_USER_DATA`, `TDESK_UPDATE_RESTART=1`, `TDESK_UPDATE_INTERVAL_S`, `TDESK_UPDATE_DELAY_S`) n'existent que pour
ces tests.
