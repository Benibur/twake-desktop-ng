# Twake Drive dans le Finder (macOS)

Ce que l'application contient de propre à macOS, selon l'[ADR 037](../docs/decisions/037-macos-service-permanent-extension-relais.md). Vocabulaire : [`GLOSSARY.md`](../GLOSSARY.md).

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
- `bin/test macos-finder` (`tests/macos/finder.py`) : ce que ces tests ne voient pas, macOS lui-même. La suite fait dans le vrai dossier ce que ferait l'utilisateur, change des choses chez Twake pendant ce temps, coupe le réseau, tue le service, et compare les deux côtés.
  - Il faut Docker (un petit serveur Twake, démarré en 10 secondes puis jeté), l'application d'essai installée, et son extension activée une fois à la main.
  - Elle travaille dans un compte à elle, retiré à la fin. Les autres comptes et leurs dossiers ne sont pas touchés, et le Mac reste utilisable pendant ce temps.
  - Un scénario seul : `python3 -I tests/macos/finder.py trash` (`list` donne leurs noms). `big`, à demander, mesure un Drive de 100 000 éléments : au calme, sinon les durées ne veulent rien dire.
  - Pas couverts : ce que le Finder montre (badges, menus, dont « Remettre »), les drives partagés, une mise à jour de l'application.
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
  - Quand l'utilisateur vide la corbeille du Mac, macOS demande les suppressions plus tard, parfois plusieurs secondes après. Un élément restauré entre-temps depuis le web n'est plus dans celle de Twake : le service refuse de le supprimer, et macOS le remet à sa place. Il le reconnaît à la version que macOS en avait (`item::was_in_trash`).
- **Fichier renommé par-dessus un autre**, comme le font beaucoup d'éditeurs pour enregistrer : macOS n'en dit rien. Dès qu'il connaît le fichier neuf, au bout d'une demi-seconde, il demande de supprimer l'ancien. Une fois la réponse reçue, et jusqu'à une seconde plus tard, il demande de créer le neuf ou de le renommer. Le service attend donc 5 secondes avant d'envoyer une suppression directe : un fichier qui prend entre-temps le nom du fichier supprimé en devient une nouvelle version (`MacFs::rename_over`). L'historique, les partages et l'adresse du document restent.
  - Sur un Mac très chargé, la réponse peut prendre plus de 5 secondes à elle seule. Le service regarde donc le disque : quand un autre fichier est déjà à la place, cette suppression attend deux minutes, et elle seule.
  - Un fichier supprimé puis créé de nouveau dans les 5 secondes, sous le même nom, est donc aussi une nouvelle version : macOS demande la même chose dans les deux cas. Un fichier mis dans la corbeille du Mac n'est pas concerné.
  - Un éditeur qui met d'abord l'original de côté sous un nom technique (`~WRL0002.tmp` pour Word, `note.txt~` pour vim) passe par la même règle : ce nom reste sur le Mac, macOS demande donc de supprimer l'original, puis de créer le neuf.
  - L'échange de deux fichiers (`renamex_np`, celui de TextEdit et d'Aperçu) garde toujours le document.
  - Un original renommé sous un nom ordinaire, puis un autre fichier écrit à sa place : cela dépend de qui le fait. Si c'est le même programme, macOS considère que le document est le fichier qui porte le nom : le neuf en est la nouvelle version, l'original renommé devient un autre document. Avec deux programmes, l'original garde son document et le neuf en est un autre, comme sous Linux et Windows (EDGE-MV-05).
  - Dans le premier cas, macOS peut ne plus jamais regarder l'original renommé, qui n'arriverait donc pas chez Twake. Le service le lui fait revoir en reposant sa date (`contents::notice`).
- **Dossier que macOS laisse verrouillé** (vu sous macOS 27.3) : macOS tient une base de données par dossier. S'il recharge l'extension, pour une mise à jour par exemple, pendant qu'il travaille sur un dossier, cette base peut rester verrouillée : plus rien ne part vers Twake ni n'en arrive, sans aucun message. Toute demande sur ce dossier échoue alors avec `SqliteErrorDomain 5`. Le plus souvent, macOS le voit et redémarre son service Fichiers : le dossier remarche en moins d'une minute, et tous les dossiers de ce genre (iCloud Drive…) sont absents quelques secondes. S'il ne le fait pas, le superviseur s'en aperçoit une minute après une mise à jour, puis toutes les 10 minutes, et fait recharger l'extension, ce qui suffit (`onceUnlocked`, `Supervisor/Known.swift`).
- **« Remettre »** n'est actif que pour ce que le Finder a jeté lui-même, pas pour ce qu'une application a jeté.
- **Compte retiré avec des modifications non envoyées** : macOS les laisse dans un dossier daté à côté de l'ancien (`~/Library/CloudStorage/… (25-12-2026 04:04)`). Les fichiers temporaires d'Office suffisent à le faire apparaître, pas les `.DS_Store`. Le Finder ne montre pas ce dossier de lui-même : l'application dit où il est et propose de l'ouvrir.
- **Notifications** : à la première, macOS demande à l'utilisateur s'il les accepte et n'affiche pas le message ; Electron le dit pourtant montré. Si l'application se ferme avant la réponse, la question n'est plus posée (il reste Réglages › Notifications). L'application la fait donc poser à la fin de l'assistant. Ce qu'une notification annonce est toujours aussi dans l'activité ou dans une fenêtre.
- **Réponses de macOS au superviseur** : elles arrivent une par une. En attendre une à l'intérieur d'une autre bloque jusqu'au délai de garde.
- **Emplacement du dossier** : macOS le choisit et le connaît avant même que l'utilisateur ait activé l'extension. Le superviseur le dit au service (`fp.folder`), avec l'activation ; l'application le lit dans `status.folder`.
- **Fichiers à garder** (« Toujours disponible hors ligne », conflits) : macOS télécharge aussitôt un fichier qu'il connaît déjà. Un fichier nouveau, comme une copie de conflit, n'arrive qu'au bout de 27 à 42 s (mesuré). Il refuse de libérer un fichier à garder (erreur -2008), et le refuse encore un moment après qu'on a cessé de le garder : le superviseur refait la demande pendant une minute (`DriveFolder.evictOnceAllowed`).
- **Très gros dossier** : à la première ouverture, macOS enregistre les entrées une par une (10 000 fichiers en 16 s) et fait attendre les changements du serveur, une minute environ. Les ouvertures suivantes sont immédiates. Mesures : [`mesures-performances.md`](../docs/environnement/mesures-performances.md).
- **Contenus rendus à macOS** : il efface chaque fichier que l'extension lui donne une fois qu'il l'a pris. Si l'un des deux s'arrête entre-temps, le fichier reste : l'extension efface au démarrage ceux qui ont plus d'une heure.
- **Date de dernière ouverture** : macOS la donne 0,3 s après une ouverture dans le Finder. Un programme qui lit le fichier ne la change pas.
- **Trousseau** : sans profil de provisionnement, seul le Trousseau « session » est ouvert à l'application. macOS y reconnaît le service à sa signature : garder l'identifiant et l'équipe d'une version à l'autre, sinon les comptes deviennent illisibles.
- **Jetons refusés par le serveur** : ouvrir un fichier non téléchargé échoue en moins d'une seconde (`notAuthenticated`), et réussit dès que le compte est réparé, sans relancer quoi que ce soit.
- **Disque plein** : le Finder reçoit « plus de place » ; rien ne reste du téléchargement, et tout repart quand la place revient.
- **Panne** : ce qui a été répondu à macOS survit à un arrêt brutal du Mac (panique du noyau, redémarrage forcé), pas à une coupure de courant qui efface aussi le cache du disque.
- **Socket** : son chemin ne peut dépasser 104 octets. Avec l'identifiant définitif, le nom de session du Mac peut avoir 28 caractères au plus (vérifié par un test).
- **Drive partagé** : si le propriétaire a vidé sa corbeille, « Remettre » échoue côté serveur. Le fichier n'est recréé que si ce Mac en avait encore le contenu à envoyer.

## Le menu et les badges du Finder
- **Les entrées du clic droit** sont déclarées dans `macos/build.sh`, chacune avec la condition qui la montre. Cette condition lit ce que l'extension dit de chaque élément (`userInfo`, `Extension/Item.swift`).
  - « Toujours conserver sur cet appareil », ou « Libérer de l'espace » si l'utilisateur l'a déjà demandé pour cet élément. macOS l'applique à ce qu'un dossier contient, mais un fichier de ce dossier ne le sait pas : il propose encore « Toujours conserver ».
  - macOS télécharge ce qui est conservé en arrière-plan, quand il le décide : souvent en quelques secondes, parfois une minute. Après 30 minutes de ces téléchargements, tous comptes confondus, il les suspend 5 minutes (`dasd`, « Imposing a 300s cool-off »). Ouvrir le fichier le télécharge aussitôt.
  - « Ouvrir dans Twake Drive » et « Partager via Twake… », pour un seul élément, que le serveur connaît déjà.
  - « Résoudre le conflit… », pour un fichier en conflit ou sa copie.
- **Ce qu'elles font.** L'extension appelle `fp.act`, une fois par élément. Le service conserve et libère lui-même. Pour les trois autres, il donne à l'application une adresse `twake-desktop-ng:…` (`Opener::tell`, `core/crates/twake-vfs-macos/src/open.rs`), et elle ouvre la bonne fenêtre, même si elle était fermée. Elle ne déclare pas ce type d'adresse à macOS : une page web ne peut pas s'en servir.
- **Les badges** : « Conflit à résoudre », « En attente d'envoi », « Toujours conservé sur cet appareil ». Le Finder ne montre que le premier de la liste. Le nuage et la progression sont ceux de macOS.
- **Les entrées de macOS** restent là : « Télécharger » et « Retirer le téléchargement ». Sur un fichier conservé, la seconde répond qu'il « ne peut pas être expulsé ». On ne peut la cacher que pour tous les fichiers à la fois (`NSExtensionFileProviderAllowsUserControlledEviction`).
- **Un refus** s'affiche avec les mots donnés dans l'erreur (`systemError`, `Extension/Extension.swift`). Sans eux, le Finder dit « Impossible de communiquer avec une application d'aide ».
- **macOS ne relit un élément que s'il change.** Un champ de plus, ou une autre façon d'en déduire le menu, ne se voit donc pas sur ce qu'il connaît déjà, sauf à relever `FORMAT` (`core/crates/twake-core/src/replicated_fs.rs`). Le service redit alors, une fois, ce que contiennent les dossiers ouverts sur ce Mac, dans la minute qui suit la mise à jour. Il ne redit pas tout : macOS met une dizaine de secondes pour 2 000 éléments.
  - Ne pas renouveler pour cela `replica_generation` : le superviseur retire alors le dossier du Finder et le recrée, et tout ce qui était téléchargé est perdu.
  - Une fenêtre du Finder ouverte pendant la mise à jour peut garder l'ancien menu et les anciens badges jusqu'à ce qu'on la rouvre (vu une fois).

## La recherche dans le contenu
- Le service lit les fichiers dans le dossier Twake Drive lui-même (`core/crates/twake-vfs-macos/src/contents.rs`), une fois que macOS les a téléchargés, et ceux qui attendent leur envoi. Il commence quand le dossier est activé.
- **Il ne fait jamais rien télécharger.** Un fichier libéré par macOS garde son nom et sa taille dans le dossier (`SF_DATALESS`) : le service le saute, et son fil d'indexation refuse d'avance tout téléchargement (`setiopolicy_np`), que la fiche du superviseur autorise pour les autres.
- macOS ne dit pas qu'un fichier vient d'arriver. L'indexeur est prévenu quand le superviseur apporte la liste des fichiers gardés, 10 secondes après un téléchargement ; il a donc un peu de retard sur Linux et Windows.
- Le contenu est comparé à la version connue avant d'être lu : une application peut l'avoir changé à l'instant, ou macOS ne pas l'avoir encore remplacé.
- Un fichier libéré reste dans l'index.
- L'extraction tourne dans un processus à part, que le bac à sable de macOS prive de réseau et de fichiers : [ADR 032](../docs/decisions/032-isolement-du-processus-d-extraction.md).

## Ce qui manque encore
- L'éditeur Office, « Nouveau document » dans le lanceur et le contenu des fichiers dans la fenêtre Drive hors ligne : ils lisent et écrivent dans le dossier (voir « Qui peut ouvrir le dossier »).
- La notarisation et, avec elle, la mise à jour automatique.
- Les raccourcis vers les Drives imbriqués.
- Le retour du réseau vu aussitôt : le service peut mettre jusqu'à 30 secondes à s'en apercevoir.
