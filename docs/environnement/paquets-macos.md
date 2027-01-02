# macOS : paquet, service, mise à jour (lot 10)

_2026-12-26 — statut : proposé, en attente de validation par Ben. Décisions : ADR 037 (précise les ADR 006, 012 et 015)._

## En bref

| Étape | Commande | Résultat |
|---|---|---|
| Construire | `SIGN_ID=<certificat> TEAM=<équipe Apple> bin/build macos [--version V] [--out DIR]`, sur un Mac | `twake-desktop-ng-<v>-arm64.dmg` et `.zip`, `SHA256SUMS`, `build-info.json` dans `.tdesk-out/packages/macos/<v>/` |
| Vérifier la construction sans certificat | `SIGN_ID=- TEAM=UNSIGNED bin/build macos` (dernière étape du job CI `macos`) | les mêmes fichiers, mais macOS ne lancera pas l'extension : à jeter |
| Installer | ouvrir le `.dmg`, lancer l'application, accepter « Déplacer dans Applications », puis suivre l'assistant | dossier « Twake Drive » dans le Finder |
| Essayer le Finder sans l'application Electron | `SIGN_ID=… TEAM=… macos/build.sh` | « Twake Desktop NG Dev » dans `~/Applications` ([`macos/README.md`](../../macos/README.md)) |
| Publier | pas encore : `bin/publish` ne connaît que Linux et Windows | — |

## Construction

- Il faut un Mac Apple Silicon sous macOS 15 ou plus, Xcode, Rust, Node et pnpm. Pas de conteneur : Apple n'autorise macOS que sur ses machines.
- Comme `bin/build windows`, la commande part de l'**arbre de travail**. `build-info.json` dit le commit et s'il y avait des modifications.
- Étapes : interface (`pnpm build`) et icônes, puis « Twake Drive.app » (`macos/build.sh --package` : service en Rust, superviseur et extension en Swift, signés), puis electron-builder, qui l'emporte telle quelle et signe l'application autour. `codesign --verify --strict --deep` contrôle le tout.
- **Certificat** : `security find-identity -v -p codesigning` donne la liste. « Apple Development » suffit pour essayer sur ce Mac, « Developer ID Application » servira à la diffusion. Le certificat Linagora ne quitte pas le Mac de Michel-Marie (ADR 037) : la CI construit et teste sans signer.
- Version `aa.MMjj.HHmm`, comme les autres systèmes (ADR 024). Jamais de jeton du flux dans le paquet.

## Contenu de l'installation

| Élément | Emplacement |
|---|---|
| Application | `/Applications/Twake Desktop NG.app` ; `~/Applications` convient aussi |
| Service, superviseur, extension du Finder | `Contents/Helpers/Twake Drive.app`, dans l'application |
| Démarrage avec la session | `Contents/Library/LaunchAgents/app.twake.desktop.ng.supervisor.plist`, dans l'application, inscrit par `SMAppService` |
| Réglages et journaux de l'application | `~/Library/Application Support/Twake Desktop NG/` (`config.json`, `agent.json`, `logs/app.jsonl`) |
| Données des comptes | `~/Library/Group Containers/<équipe>.app.twake.desktop.ng/` : `accounts/<id>/` (base, fichiers à envoyer), `logs/<id>.log`, `s/` (sockets) |
| Jetons | Trousseau « session », service `twake-desktop-ng/account`, un élément par compte (ADR 015) |
| Twake Drive | `~/Library/CloudStorage/TwakeDrive-<libellé>`, « Twake Drive » dans la barre latérale du Finder ; macOS choisit l'emplacement |

## Première ouverture

- **Dossier Applications obligatoire** : ouverte depuis le `.dmg` ou les téléchargements, l'application propose de s'y déplacer ou de quitter. Sinon macOS retiendrait un superviseur et une extension qui partent avec l'image disque.
- **Une activation à la main, une seule fois** : Réglages Système › Général › Ouverture et extensions › Extensions, ligne « Twake Drive ». L'assistant ouvre la page et continue seul dès que c'est fait. L'autorisation vaut pour les comptes ajoutés ensuite et pour les versions suivantes.
- macOS signale aussi un élément ajouté en arrière-plan. Si l'utilisateur le refuse, les dossiers ne se synchronisent que tant que l'application est ouverte.
- À la fin de l'assistant, macOS demande si l'application peut envoyer des notifications. En cas de refus, ce qu'elles annoncent reste visible dans l'activité ou dans une fenêtre.

## Mise à jour

- **À la main** : remplacer l'application dans « Applications ». Le superviseur voit que son programme a changé, se relance avec les services en quelques secondes et garde comptes, réglages et autorisation (mesuré de 3 à 9 s).
- **Pas de mise à jour automatique** : elle exige la signature Developer ID (ADR 012). Le journal de l'application le dit (`update-disabled`). Le moment venu, même flux et mêmes canaux que Linux et Windows (ADR 017).

## Avant de diffuser

- Signer avec le certificat Developer ID et **faire notariser** le paquet, c'est-à-dire l'envoyer à Apple : accord de Ben et de Michel-Marie nécessaire.
- Refaire alors ce que seul un paquet notarisé et téléchargé peut montrer : première ouverture avec la mise en quarantaine, « Déplacer dans Applications », ouverture de « Twake Drive.app » sans avertissement.
- Essayer le dossier Twake Drive sur macOS 15 et 26 : le code s'y construit et ses tests y passent (CI), mais l'application n'a été vue que sous macOS 27.2.1.
- Trancher Q5 de [`points/macos.md`](../points/macos.md) : quel programme peut demander les jetons au service.

## Limites

- Apple Silicon seulement. Le code reste compatible Intel, aucun paquet Intel n'est construit.
- Nom de session de 28 caractères au plus : au-delà, le chemin des sockets dépasse ce que macOS accepte.
- Sans l'éditeur Office, le paquet n'emporte ni `x2t` ni les polices, sauf si elles ont été téléchargées dans `app/vendor`.
- Une application déplacée doit être rouverte une fois, sinon son dossier ne répond plus.
