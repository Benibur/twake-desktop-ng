# 024 — Windows : service par tube nommé et clé Run, installateur NSIS construit par la CI, mise à jour par jeton déposé

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (lot 9, partie Windows). Précise les ADR 012, 015 et 017._

## Contexte
Le produit Windows réunit l'interface Electron et le service `twake-vfs.exe` (Cloud Files, ADR 014). Il faut :
que l'interface parle au service comme sous Linux (même contrat JSON-RPC), que le service démarre à l'ouverture de
session sans l'interface, un installateur, et la mise à jour automatique par le canal « test » (ADR 017). Le serveur
n'a ni Windows ni wine.

## Décision proposée
- **API locale = celle de `twake-sync`**, sur un **tube nommé** (mêmes méthodes, mêmes événements, un objet JSON par
  ligne). Accès réservé à l'utilisateur : liste de contrôle d'accès « utilisateur + SYSTEM », clients distants refusés.
  Le nom du tube contient le SID et le pid (`\\.\pipe\twake-desktop-ng.<SID>.<pid>`) ; la première instance est créée
  avec `FILE_FLAG_FIRST_PIPE_INSTANCE` (échec si quelqu'un a pris le nom) et le nom réellement utilisé est écrit dans
  `%LOCALAPPDATA%\TwakeDesktop\twake-sync.pipe`, que seul l'utilisateur peut lire : l'interface lit ce fichier à
  chaque connexion et ne parle donc jamais à un tube usurpé. Ajout pour Windows : `item.info {path | local_path | id}`
  (identifiant, révision, état), ce que donnent les attributs étendus sous Linux ; l'éditeur Office s'en sert.
- **Démarrage du service : clé `Run` de l'utilisateur** (`HKCU\…\CurrentVersion\Run`, valeur `TwakeDesktopNG.Sync`),
  écrite par l'interface après l'assistant : `conhost.exe --headless "<twake-vfs.exe>" --root "<Twake Drive>" --log-file … run`.
  Le service tourne dans la session interactive (ce qu'exige Cloud Files et l'Explorateur), sans élévation et sans
  fenêtre. L'interface le démarre aussi tout de suite (processus détaché, sans fenêtre). « Relancer le service » :
  pid lu dans le `status` du service (il peut avoir été lancé par la clé Run), arrêt, redémarrage. Une seule
  instance par session (mutex nommé). Déconnexion : clé supprimée, service arrêté.
- **Compte** : Gestionnaire d'identifiants (ADR 015), écrit par `twake-vfs account save` lancé par l'interface dans la
  session de l'utilisateur ; le service attend le compte 60 s au démarrage.
- **Installateur** : NSIS d'electron-builder, **par utilisateur** (`%LOCALAPPDATA%\Programs\twake-desktop-ng`, aucun
  droit administrateur), un clic, silencieux avec `/S` ; `twake-vfs.exe` dans `resources\bin\`. Avant de remplacer
  les fichiers (installation, mise à jour, désinstallation), l'installateur arrête le `twake-vfs.exe` de
  l'utilisateur ; la désinstallation (pas une mise à jour) supprime la clé Run et désenregistre la racine de
  synchronisation. **Non signé** pour l'instant (ADR 012).
- **Construction par la CI** (job `windows-packages`, exécuteur Windows de GitHub Actions) : `twake-vfs.exe` compilé
  avec MSVC et la CRT statique (aucun redistribuable Visual C++), puis electron-builder. NSIS ne se construit pas sur
  le serveur : electron-builder exécute le désinstallateur généré pour l'extraire, ce qui demande wine (essayé :
  `spawn wine ENOENT`). `bin/publish windows --run <id>` télécharge l'artefact (`gh`), vérifie les empreintes et
  publie sur la page et le canal.
- **Mise à jour** : même flux que Linux (`<flux>/test/test.yml`, jeton porteur, ADR 017), installation silencieuse à
  la fermeture de l'application (ou tout de suite au clic sur la notification). **Les builds de la CI n'embarquent
  pas le jeton** (dépôt public) : il est déposé dans `%APPDATA%\Twake Desktop NG\update-token` (option déjà prévue
  par l'ADR 017), ce que fait `bin/deploy-windows` dans la VM.

## Options écartées
- **Tâche planifiée « à l'ouverture de session »** (le prototype du lot 4) : redémarrage automatique en cas d'échec,
  mais créer un déclencheur d'ouverture de session peut exiger les droits administrateur selon la configuration
  (tdesk est administrateur dans la VM : impossible de le vérifier pour un compte standard) ; la clé Run n'en demande
  jamais et c'est ce qu'utilisent OneDrive et Electron (`setLoginItemSettings`).
- **Service Windows (SCM)** : tourne hors de la session de l'utilisateur, alors que Cloud Files et les états de
  l'Explorateur s'adressent à la session ; installation administrateur.
- **Nom de tube fixe** (`\\.\pipe\twake-sync`) : un autre utilisateur de la machine pourrait le créer avant nous.
- **Construire NSIS sur le serveur** : wine absent (et à ne pas installer pour ça) ; les builds Windows de la CI
  sont la voie prévue par l'ADR 012.
- **Jeton du flux en secret de la CI** : les artefacts d'un dépôt public sont téléchargeables, le jeton fuirait.

## Conséquences
- Les installateurs de la CI ne se mettent à jour seuls qu'une fois `update-token` déposé (ou un futur build signé
  construit ailleurs avec le jeton). Les testeurs le reçoivent avec la page de téléchargement.
- Sans signature, un installateur téléchargé par un navigateur déclenche SmartScreen (« Windows a protégé votre
  ordinateur » → « Informations complémentaires » → « Exécuter quand même ») ; les mises à jour téléchargées par
  l'application ne portent pas la marque « du Web » et ne le déclenchent pas.
- Le service n'est pas redémarré automatiquement s'il plante (pas de superviseur) : l'interface le relance à son
  démarrage et par « Relancer le service ». À revoir avec la signature (tâche planifiée créée par l'installateur).
