# Twake Drive dans le Finder (macOS)

Ce que l'application contient de propre à macOS, selon l'[ADR 035](../docs/decisions/035-macos-service-permanent-extension-relais.md). Vocabulaire : [`GLOSSARY.md`](../GLOSSARY.md).

## Ce que contient ce dossier
- `Extension/` : l'extension File Provider. Elle traduit chaque demande de macOS en une requête au service, sans rien garder.
- `Supervisor/` : le superviseur, lancé par macOS avec la session. Il tient un service par compte, déclare les dossiers Twake Drive, dit à macOS quand quelque chose a changé et lui fait libérer des fichiers. Il range derrière un compte retiré ou une application jetée.
- `Shared/` : ce que les deux partagent (emplacements des comptes, client de l'API locale, journal).
- `Dev/` : une application d'essai, qui prend la place de l'application Electron. Elle enregistre un compte et fait dans le dossier ce qu'un utilisateur y ferait. **À ne pas livrer** : qui peut ouvrir son socket peut se servir du dossier.
- `Tests/` : tests Swift de l'extension et du superviseur, contre un faux service sur un vrai socket.
- Le service lui-même est en Rust : `core/crates/twake-vfs-macos`. Les méthodes `fp.*` sont décrites en tête de `src/fs.rs`.

## Construire et installer
- Il faut un Mac Apple Silicon sous macOS 15 ou plus, Xcode, Rust, et un certificat Apple : sans équipe Apple, pas de dossier commun à l'application et à son extension.
- **L'application complète** : `SIGN_ID=<identité codesign> TEAM=<équipe Apple> bin/build macos` donne un `.dmg` et un `.zip` dans `.tdesk-out/packages/macos/<version>`. Sans certificat (CI) : `SIGN_ID=- TEAM=UNSIGNED bin/build macos`. Le résultat est complet mais macOS ne lancera pas l'extension. Installation, mise à jour, diffusion : [`paquets-macos.md`](../docs/environnement/paquets-macos.md).
- **L'application d'essai** : `SIGN_ID=… TEAM=… macos/build.sh` construit, signe et installe « Twake Desktop NG Dev » dans `~/Applications`. Avec `--no-install`, il s'arrête à la construction. Avec `--package`, il ne fait que ce que l'application Electron emporte.
- La première fois, macOS demande d'activer l'extension : Réglages > Général > Ouverture et extensions. L'activation tient tant que les identifiants et l'équipe ne changent pas.
- Après une mise à jour, le superviseur se relance seul en quelques secondes : il voit que son programme a changé sur le disque.

## Ce que l'application contient
- `Contents/Helpers/Twake Drive.app` : le superviseur, le service et l'extension. C'est une application à part parce que le Finder donne aux dossiers le nom de l'application qui contient l'extension. Elle seule a le droit de déclarer un dossier à macOS.
- `Contents/Library/LaunchAgents/<application>.supervisor.plist` : ce qui fait lancer le superviseur par macOS avec la session (un « LaunchAgent »). Seule l'application de l'utilisateur peut l'inscrire, macOS cherchant ce fichier chez elle.
- `Contents/Resources/macos.json` : le nom du groupe d'applications et celui du fichier précédent, que l'application Electron ne peut pas deviner.
- **Les identifiants de signature du service et du superviseur ne doivent plus jamais changer** : le premier ouvre le Trousseau, le second est celui que macOS accepte de lancer.

## Tester
- `bin/test macos-rust macos-swift macos-build` : Rust, Swift, construction sans signature. Ces suites ne tournent que sur un Mac et ne font pas partie de `fast` ni de `all`.
- Ce que ces tests ne voient pas : le comportement de macOS lui-même (Finder, corbeille, mise au repos de l'extension). Il faut un dossier réel, un serveur, et l'application d'essai (`--serve <socket>`, une ligne JSON par demande).
- **Avant une diffusion, essayer aussi le paquet sans l'application d'essai, sur un compte connecté à l'instant** : ouvrir depuis l'application un fichier d'un dossier que personne n'a ouvert. L'application d'essai a déjà caché deux défauts en faisant à la place du superviseur ce qu'il oubliait. Un dossier déjà parcouru en cache d'autres.

## Regarder ce qui se passe
- Extension et superviseur : `log stream --level info --predicate 'subsystem == "app.twake.desktop.ng"'`.
- Service : `logs/<compte>.log` dans le dossier du groupe d'applications. Depuis un terminal, macOS demande une autorisation pour y entrer ; l'opération `log` de l'application d'essai s'en passe.
- Réponses du service : l'opération `service` de l'application d'essai (`method`, `params`).
- Le service seul, sans superviseur ni Finder : `twake-vfs-macos serve --data-dir <dossier> --socket <chemin> --token-file <compte.json> --detached`. `--token-file` remplace le Trousseau (sinon, `--instance <adresse de l'espace>`), `--detached` le garde en marche quand son entrée se ferme (sinon il s'arrête avec le superviseur), `--verbose` détaille le journal, `--poll <secondes>` change l'intervalle entre deux lectures du serveur (30 par défaut, temps réel à part).

## Quand un compte ou l'application s'en va
- **Compte ajouté ou renommé** : l'application écrit `accounts/.<id>.json` puis le renomme en `accounts/<id>/account.json`. Le superviseur surveille `accounts/` et réagit dans la seconde ; il relit tout, de toute façon, toutes les 30 secondes.
- **Compte retiré** : l'application efface l'élément du Trousseau et `account.json`, rien d'autre. Le superviseur arrête le service, sort le dossier du Finder, puis efface la base, le journal et le socket. Ce qui n'était pas envoyé reste dans le dossier daté que macOS crée à côté. L'application attend la fin de ce rangement, 30 secondes au plus, avant de désinscrire le superviseur s'il ne reste aucun compte ; au-delà, le superviseur finit seul, à son prochain passage.
- **Application jetée à la Corbeille, ou effacée** : en 6 secondes environ, les dossiers quittent le Finder et tout s'arrête. Les données des comptes et le Trousseau restent : une application remise à sa place retrouve tout, modifications non envoyées comprises. Pour ne rien laisser, retirer d'abord les comptes.
- **Application mise à jour** : le superviseur voit que son programme a changé et se relance ; les services suivent.
- **Application déplacée** : macOS cherche toujours le superviseur et l'extension à l'ancien endroit, le dossier ne répond plus. Ouverte une fois depuis son nouvel emplacement, l'application réinscrit le superviseur et le dossier revient (0,4 s).
- **Activité en arrière-plan refusée par l'utilisateur** : l'application lance elle-même le superviseur avec `--attached` et garde son entrée ouverte. Il s'arrête avec elle.
- **Un seul superviseur à la fois** : un second attend que le premier parte, puis prend sa place aussitôt. `TwakeSupervisor --pid` donne le numéro de celui qui tourne (code de sortie 1 s'il n'y en a pas) ; l'application s'en sert pour savoir s'il faut le réinscrire.
- **Superviseur inscrit mais absent** : macOS ne lance que le programme qui a la même signature (identifiant et équipe) qu'à la première inscription. Sinon il échoue une première fois, efface sa fiche une dizaine de secondes plus tard, puis échoue sans fin. Le remède, que l'application applique seule : le désinscrire et le réinscrire après ce délai. `launchctl print gui/<uid>/<id>.supervisor` montre `spawn failed`, et le journal de `launchd` dit « Launch Constraint Violation ».

## Les noms que macOS confond
- Chez Twake, « Rapport.txt » et « rapport.txt » sont deux fichiers. Pour macOS c'est un seul nom, comme les deux façons d'écrire un accent.
- **Règle** (ADR 020 § 6) : dans un dossier, le premier garde son nom, les suivants sont montrés avec un numéro, « rapport (2).txt », « Dossier (2) ». Rien ne change chez Twake, et enregistrer le fichier numéroté ne le renomme pas. Le numéro reste tant que l'élément garde son nom et son dossier.
- **Limites acceptées**, aucune ne perd de contenu :
  - juste après l'arrivée du second fichier, le Finder peut montrer un instant un numéro choisi par macOS ;
  - si les deux changent dans le même cycle de synchro, ils peuvent échanger leurs noms affichés ;
  - supprimés depuis le web, ils prennent dans la corbeille du Mac un numéro choisi par macOS ; en sortir un à la main donne ce nom-là chez Twake.

## Ce que nous avons appris du Finder
- **Nom du dossier.** Avec un seul compte, le Finder n'affiche que le nom de l'application qui contient l'extension ; avec plusieurs, « <application> - <libellé> ». Ce nom est celui du fichier `.app` : changer `CFBundleName` ou `CFBundleDisplayName` n'a aucun effet.
- **Qui peut ouvrir le dossier.** Le dossier appartient à « Twake Drive.app ». Toute autre application qui veut y lire ou l'ouvrir fait poser une question à l'utilisateur, et l'appel ne rend pas la main avant la réponse : `shell.openPath` d'Electron gèle alors toute l'application. L'application passe donc par le service (`fp.show`, `core/crates/twake-vfs-macos/src/open.rs`). Passent sans question : voir si un élément existe, créer un fichier, et ouvrir le dossier daté d'un compte retiré.
  - La question vaut aussi pour les programmes de « Twake Drive.app », tant qu'aucun d'eux ne s'est servi de l'adresse que macOS donne pour ce dossier (`startAccessingSecurityScopedResource`). macOS note alors sur le dossier que tous peuvent entrer. Un dossier déclaré à nouveau repart de zéro : le superviseur s'en sert donc avant d'annoncer le dossier au service (`DriveFolder.enter`).
  - Pour les programmes lancés par un LaunchAgent, un fichier dont personne n'a encore ouvert le dossier n'existe pas (« The file … does not exist »), sauf si leur fiche le demande : `MaterializeDatalessFiles` dans `macos/build.sh`. La commande `open` du service en hérite.
- **Lancer « Twake Drive.app » redémarre l'extension.** macOS réinscrit l'application et arrête tous les processus de l'extension. Un téléchargement en cours échoue alors pour le programme qui lisait. Le superviseur ne la lance donc qu'à son démarrage (`Supervisor/Known.swift`).
- **Champs non modifiés.** macOS ne remplit que les champs modifiés d'un élément. Lire les autres donne du vide : les renvoyer effacerait les étiquettes, les dates, etc.
- **Corbeille.** Le Finder retrouve un élément par le nom qu'il lui a donné dans la corbeille. Un nom changé par le service empêche « Remettre ».
- **« Remettre »** n'est actif que pour ce que le Finder a jeté lui-même, pas pour ce qu'une application a jeté.
- **Compte retiré avec des modifications non envoyées** : macOS les laisse dans un dossier daté à côté de l'ancien (`~/Library/CloudStorage/… (25-12-2026 04:04)`). Les fichiers temporaires d'Office suffisent à le faire apparaître, pas les `.DS_Store`. Le Finder ne montre pas ce dossier de lui-même : l'application dit où il est et propose de l'ouvrir.
- **Notifications** : à la première, macOS demande à l'utilisateur s'il les accepte et n'affiche pas le message ; Electron le dit pourtant montré. Si l'application se ferme avant la réponse, la question n'est plus posée (il reste Réglages › Notifications). L'application la fait donc poser à la fin de l'assistant. Ce qu'une notification annonce est toujours aussi dans l'activité ou dans une fenêtre.
- **Réponses de macOS au superviseur** : elles arrivent une par une. En attendre une à l'intérieur d'une autre bloque jusqu'au délai de garde.
- **Emplacement du dossier** : macOS le choisit et le connaît avant même que l'utilisateur ait activé l'extension. Le superviseur le dit au service (`fp.folder`), avec l'activation ; l'application le lit dans `status.folder`.
- **Fichiers à garder** (« Toujours disponible hors ligne », conflits) : macOS télécharge aussitôt un fichier qu'il connaît déjà. Un fichier nouveau, comme une copie de conflit, n'arrive qu'au bout de 27 à 42 s (mesuré). Il refuse de libérer un fichier à garder (erreur -2008).
- **Date de dernière ouverture** : macOS la donne 0,3 s après une ouverture dans le Finder. Un programme qui lit le fichier ne la change pas.
- **Trousseau** : sans profil de provisionnement, seul le Trousseau « session » est ouvert à l'application. macOS y reconnaît le service à sa signature : garder l'identifiant et l'équipe d'une version à l'autre, sinon les comptes deviennent illisibles.
- **Jetons refusés par le serveur** : ouvrir un fichier non téléchargé échoue en moins d'une seconde (`notAuthenticated`), et réussit dès que le compte est réparé, sans relancer quoi que ce soit.
- **Disque plein** : le Finder reçoit « plus de place » ; rien ne reste du téléchargement, et tout repart quand la place revient.
- **Panne** : ce qui a été répondu à macOS survit à un arrêt brutal du Mac (panique du noyau, redémarrage forcé), pas à une coupure de courant qui efface aussi le cache du disque.
- **Socket** : son chemin ne peut dépasser 104 octets. Avec l'identifiant définitif, le nom de session du Mac peut avoir 28 caractères au plus (vérifié par un test).
- **Drive partagé** : si le propriétaire a vidé sa corbeille, « Remettre » échoue côté serveur. Le fichier n'est recréé que si ce Mac en avait encore le contenu à envoyer.

## Ce qui manque encore
- L'éditeur Office, « Nouveau document » dans le lanceur et le contenu des fichiers dans la fenêtre Drive hors ligne : ils lisent et écrivent dans le dossier (voir « Qui peut ouvrir le dossier »).
- La notarisation et, avec elle, la mise à jour automatique.
- Les badges, les actions « Toujours conserver sur cet appareil » (elle est dans les Préférences), « Partager via Twake » et « Résoudre le conflit », les raccourcis vers les Drives imbriqués.
- L'index plein texte, que le service n'alimente pas encore sur le Mac.
- Le retour du réseau vu aussitôt : le service peut mettre jusqu'à 30 secondes à s'en apercevoir.
