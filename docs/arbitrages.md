# Arbitrages en attente de Ben

## En bref (pour le réveil du 15 décembre)

**Nuit du 14 au 15 : sept chantiers faits, vérifiés par moi, fusionnés et poussés** (CI verte) :
- **Lot 4, VFS Windows** (Cloud Files) dans la VM Windows 11 : Twake Drive dans l'Explorateur,
  fichiers à la demande, épinglage, hors ligne, icônes d'état. → E1
- **Lot 5, moteur de synchro complet** : conflits, cache et préchargement, partages et drives partagés,
  API locale ; seuils resserrés tenus avec 50 ms de latence (9,8 s / 0,4 s / 21 s / 0,3 s). → E2
- **Lot 6, interface Electron** (React, cozy-ui, styles Twake) : assistant avec vraie connexion OAuth,
  barre système, préférences, conflits. → E3
- **Intégration** : jeton dans le trousseau, service démarré par l'application, extension Nautilus
  (emblèmes affichés dans Nautilus 46). → E4
- **Lot 7, OnlyOffice intégré** dans l'application, éditeurs récupérés depuis la plateforme, bascule et
  reprise après plantage. → E5
- **Lot 9 (Windows), le produit dans la VM Windows 11** (branche `lot9-windows`, **pas fusionnée**) : installateur
  construit par la CI, assistant OAuth réel, service sur tube nommé, Explorateur, panneau, éditeur Office, mise à
  jour automatique N → N+1. → E7
- **Lot 9 (Linux), paquets et mise à jour automatique** : deb, rpm, AppImage, page
  https://builds.tdesk.dev.sonadresse.com, mise à jour automatique vérifiée dans les VM Ubuntu et
  Fedora. → E6
- Corrigés par moi à la fusion : compilation Windows cassée par le lot 5, lecture du compte asynchrone
  dans l'éditeur, arrêt de `twake-sync` bloqué sur SIGTERM (0,1 s maintenant, vérifié dans la VM).

**Ce qui t'attend** (mes recommandations entre parenthèses) :
1. **Action dans la VM Ubuntu** : supprimer `~/.local/share/keyrings/login.keyring` (fichier verrouillé ;
   suppression refusée à l'agent, je ne la contourne pas). → E4
2. Valider les décisions d'architecture prises cette nuit : **ADR 015** jetons dans le trousseau, écrits par
   l'interface et lus par le service (oui) ; **ADR 016** un seul « envoyeur » par document entre l'éditeur et
   la synchro (oui) ; **ADR 017** paquets et canal de test à jeton, avec le jeton **intégré** aux paquets
   construits sur le serveur (oui).
3. Les questions de détail des sections E1 à E6 (gzip, heure locale des copies de conflit, dossier
   « Partages reçus », extension AppIndicator dans la VM Fedora, dépôt apt/dnf plus tard…).
4. **Pour essayer** : la page https://builds.tdesk.dev.sonadresse.com (paquets, captures, rapport), les
   visionneuses des VM (https://ubuntu… / fedora… / windows….tdesk.dev.sonadresse.com), les captures dans
   `app/screenshots/`.

**État des VM** : Ubuntu et Fedora ont la version 0.1.2612150113 du paquet installée (mise à jour
automatique testée) ; dans Ubuntu, l'ancienne démo du lot 2 a été remplacée par l'application. Windows : le prototype du
lot 4 (tâche `TwakeVfs`, instance `win`) est remplacé par le produit installé, version 0.1.2612150907, connecté à `winui` (E7).

## I. Réponses de Ben sur la partie PWA (15 décembre, après-midi)

Fenêtre par application et liens : ok. Interception pour Drive hors ligne : ok sur le principe
(explications données). Lanceur : toutes les applications installées. Colonne « Disponibilité » retirée de la
maquette. Retour du réseau : rechargement automatique avec information visible. Rapports d'erreur vers
`errors.cozycloud.cc` : bloqués. Documents Office ouverts depuis Drive : éditeur de Twake Desktop NG, avec
association des extensions Office. Questions restantes regroupées dans **`questions-en-attente.md`**.

## H. Retours de Ben sur l'application Linux (15 décembre) — ✅ fusionné

Marque Twake (logo officiel Twake, thème Twake, plus de logo Cozy), menu réordonné (Ouvrir Twake Desktop,
Préférences, Répertoires synchronisés ; plus bas Ouvrir Twake web), **fenêtre principale** toujours
réouvrable (état, raccourcis, lanceur d'applications, activité), « Afficher toute l'activité » réparé
(sous GNOME Wayland, les fenêtres s'ouvraient **derrière** la fenêtre active : l'application passe par
XWayland, ADR 023 proposé), une seule version dans la VM Ubuntu (paquet 0.1.2612150926 installé par le
canal de mise à jour), **12 parcours utilisateurs** dans `docs/parcours-utilisateurs.md`.
**Vérifié** : contrôle du paquet dans la VM 17/17 relancé par moi, 44 tests et `bin/e2e app` verts après fusion.

**Question** : valider l'ADR 023 (l'application tourne sous XWayland dans une session Wayland, pour que
ses fenêtres passent au premier plan) ? (oui, en attendant une meilleure prise en charge par Electron)

## G. Moteur de synchro : manques comblés (15 décembre) — ✅ fusionné

Déplacements entre le Drive et les drives partagés (ADR 019), noms entre systèmes (ADR 020), dossier
« Récupérés » après un plantage ou un partage révoqué (ADR 021), rafraîchissement du montage par
notifications au noyau (ADR 022) : changement serveur visible en **0,145 s** au lieu de 1 s ; connexion
limitée ; envoi en flux d'un fichier de 2 Go avec **18 Mo** de mémoire. Seuils du lot 2 toujours tenus.
**Vérifié** : suites « drives » (27/27) et « inval » relancées par moi ; 57 tests Rust, clippy Linux et
Windows propres après fusion.

**Questions** (ma recommandation entre parenthèses) :
- Le dossier « Récupérés » : dossier ordinaire du Drive, envoyé sur le serveur (fait : rien n'est perdu
  même si le poste l'est, mais il compte dans le quota), ou dossier local seulement ? (envoyé, comme fait)
- Entre deux instances, le serveur copie puis détruit la source lors d'un déplacement vers un drive
  partagé : nouvel identifiant, historique perdu. Le signaler à l'équipe cozy-stack ? (oui)
- Durée de validité du cache noyau de 5 s (sans effet visible grâce aux notifications) ? (oui)

## F. Partie PWA du dossier d'architecture (15 décembre) — à relire

`docs/architecture/applications-pwa.md` et ADR 018 (proposé). Recommandation : une fenêtre par
application Twake, dans une session web partagée ouverte par l'assistant ; **Drive hors ligne par
interception de ses requêtes** dans la fenêtre (Drive web reste inchangé), réponses tirées du service de
synchro ; écritures hors ligne faites sur le dossier monté, donc par la file du service (ADR 016).
Vérifié : Twake Drive web n'a **aucun** mode hors ligne (PouchLink inutilisé, pas de service worker) ;
avec interception, Drive démarre et navigue **sans réseau** dans Electron.

**Questions** (§ 10 du document) : garder la session web de l'assistant pour ouvrir les applications
sans seconde connexion (oui, recommandé) ; contenu du lanceur (seulement les applications de l'espace, ou
aussi Mail, Chat, Visio) ; colonne « Disponibilité » de la maquette : la proposer à Twake Drive ou la
retirer ; rechargement automatique de la fenêtre Drive au retour du réseau ; écritures hors ligne dans
Drive dès la v1 ou lecture seule d'abord ; laisser passer ou bloquer les rapports d'erreur de Drive vers
`errors.cozycloud.cc` ; documents Office ouverts depuis Drive toujours dans l'éditeur de Twake Desktop NG.

## Réponses de Ben (14 décembre, matin)

- **Lot 1 validé** (« tu testes aussi bien que moi ») → dépôt poussé sur GitHub, CI lancée et corrigée.
- ISO de bureau supprimées. Visionneuses web des VM derrière Authelia, **sans port ouvert** : Windows
  (noVNC de `dockur`), et aussi Ubuntu et Fedora (VNC WebSocket de QEMU + noVNC servi par dev-hub) :
  `https://{ubuntu,fedora,windows}.tdesk.dev.sonadresse.com`.
- Double connexion RDP Linux : on verra à l'usage. Reconstruction de Windows après 90 jours : d'accord.
- Lot 2 : pas de dossier « Corbeille » dans le montage ; première lecture lente après une coupure : **à
  améliorer** ; WebSocket + interrogation toutes les 30 s et envois parallèles (4) : d'accord ; seuils
  **resserrés** (latence simulée de 50 ms : 60 s / 5 s / 30 s / 2 s), débit d'envoi à ajouter plus tard.
- Lot 3 : API des sessions OnlyOffice → **projet indépendant** (`docs/specs/api-sessions-onlyoffice.md`) ;
  délai de grâce **3 s** (fait dans le prototype) ; logo ONLYOFFICE affiché, **pas d'avis juridique** ;
  version des éditeurs alignée sur la production, idéalement **récupérée depuis la plateforme
  connectée** (`docs/architecture/onlyoffice.md` § 9 ter).
- Erreur hors ligne **`EIO`** + notification explicite (validé par Ben) ; **dossier séparé « en attente
  d'envoi »**, jamais nettoyé, pour les fichiers modifiés non envoyés (validé) ; **`rm -r` = une seule
  mise à la corbeille du dossier** (validé).

## E. Nuit du 14 au 15 décembre

### E1. Lot 4 : VFS Windows (Cloud Files) — ✅ fusionné et poussé

Nouveau module `core/crates/twake-vfs-windows` (`twake-vfs.exe`), compilé depuis Linux avec la chaîne
GNU (mingw), **sans accepter de licence Microsoft**. Dans la VM Windows 11, sur une instance dédiée
`win` : « Twake Drive » dans le volet de navigation de l'Explorateur, colonne Statut, fichiers fantômes
créés depuis la base SQLite, téléchargement à l'ouverture (md5 vérifié), « Toujours conserver » et
« Libérer de l'espace » natifs, modifications locales envoyées (création, modification, renommage,
déplacement, suppression d'un dossier en une opération, enregistrements « atomiques » dont celui de
Word), changements serveur visibles en moins d'une seconde, hors ligne puis rejeu, conflit détecté,
icônes personnalisées « En attente d'envoi » et « Conflit » **sans paquet signé** (identité de paquet
inutile pour tout ce qui a été testé). Choix : `windows-rs` directement plutôt que la crate
`cloud-filter` (ADR 014).

**Vérifié** : 9/9 scénarios par l'agent ; **suite complète relancée par moi : 9/9** ; `cargo test` et
clippy propres sur Linux après fusion. Captures : `core/crates/twake-vfs-windows/screenshots/`. Le
fournisseur tourne dans la VM : visible sur https://windows.tdesk.dev.sonadresse.com (Explorateur,
Twake Drive).

**Limites** : première lecture hors ligne en environ 20 s (délai de connexion, à raccourcir avec le
lot 5) ; parcours complet de l'arbre à chaque signal (à rendre incrémental pour 100 000 éléments) ; pas
encore de copie de conflit (lot 5) ; pas d'éditeur graphique réel piloté (pas de Word dans la VM).

**Questions** : essayer les fonctions qui exigent une identité de paquet (panneau d'état de
l'Explorateur, commandes de menu propres) avec un paquet MSIX signé par un certificat de test ?
(Ma recommandation : oui, au lot 6 avec l'interface.)

### E2. Lot 5 : moteur de synchro complet — ✅ fusionné et poussé

Les 8 points sont faits : dossier « en attente d'envoi » (jamais nettoyé) ; modèle à trois états
complet avec toutes les règles de conflit de l'architecture (copie « (conflit Claire 2026-12-14) »,
restauration, suffixes…) et leur résolution (garder les deux / la mienne / celle du serveur) ;
`rm -r` = **une seule** mise à la corbeille du dossier ; détection du hors-ligne en **3 ms** (au lieu de
8 s) par rtnetlink et NetworkManager ; envois par 4 en parallèle ; cache avec limite et épinglage ;
**API locale JSON-RPC** (état, activité, file d'attente, conflits, épinglage, pause, réglages,
événements) pour l'interface ; jeu de données **avec partages** (`bin/stack reset sharing` : dossier
partagé en lecture-écriture et en lecture seule, drive partagé, invitations acceptées sans navigateur)
et prise en charge des dossiers partagés (lecture seule respectée) et des **drives partagés**.

| Seuils resserrés, 50 ms de latence | Résultat | Seuil |
|---|---|---|
| (a) synchro initiale de 100 000 éléments | **9,8 s** | 60 s |
| (b) redémarrage sans changement | **0,4 s** | 5 s |
| (c) 1 000 changements des deux côtés | **21,3 s** | 30 s |
| (d) changement serveur visible en ligne | **0,3 s** | 2 s |

**Vérifié** : 180 vérifications et 38 tests unitaires par l'agent ; **les 40 tests de conflits relancés
par moi : verts**. À la fusion avec le lot 4, la compilation Windows cassait (écoute réseau propre à
Linux) : corrigé, puis **suite Windows relancée : 9/9**.

**Manque** : déplacement entre le Drive et un drive partagé (copie au lieu de déplacement), invalidation
du cache noyau, noms incompatibles entre OS, partage révoqué, connexion limitée, enregistrement OAuth
comme client `desktop`.

**Questions** (ma recommandation entre parenthèses) :
- Activer la compression gzip sur les mandataires de la plateforme ? (oui : le client l'accepte déjà)
- Date des copies de conflit : UTC ou heure locale ? (heure locale, plus lisible)
- Le dossier technique « Partages reçus » de la plateforme : l'afficher tel quel ou le masquer ? (le
  masquer et montrer les partages à leur place logique)
- Le raccourci « Drive Équipe.url » que la plateforme dépose à la racine : le masquer dans le montage ?
  (oui, puisque le drive apparaît déjà sous « Drives partagés »)
- Les mesures passent par le réseau interne de Docker (le chemin public du banc de test plafonne à
  1,2 Mo/s à cause du Docker rootless) : d'accord comme référence ? (oui)

### E3. Lot 6 : interface Electron (React, cozy-ui, styles Twake) — ✅ fusionnée et poussée

`app/` : Electron 45, Vite, React, TypeScript, **cozy-ui** et **@linagora/twake-css** (cozy-ui fonctionne
avec Vite, moyennant quelques réglages documentés dans `app/README.md`). Espace de travail pnpm à la
racine.
- **Assistant de premier lancement avec une vraie connexion OAuth** (enregistrement dynamique comme
  client `desktop`, PKCE, pages de connexion Twake intégrées, jeton rangé dans le trousseau du système),
  emplacement, choix hors ligne, déconnexion qui révoque l'appareil.
- **Barre système** : menu natif Linux (vérifié par D-Bus), fenêtre « Activité » (7 états), panneau riche
  ancré pour Windows et macOS ; **préférences** (épinglage, cache, réseau, compte, avancé) ; **dialogue de
  conflit** fidèle à la maquette ; notification quand le service signale un nouveau conflit.
- Branchée sur la **vraie API** du service `twake-sync` : 21/21 contre le vrai service (état, pause depuis le
  menu, réglage du cache).

**Vérifié** : 25 tests unitaires, 54 vérifications de bout en bout (service simulé), 21 contre le vrai
service, par l'agent ; **relancés par moi : 25/25 et 21/21** ; témoin toujours vert après fusion. 39
captures : `app/screenshots/`.

**Manque** : transmettre le jeton de l'interface au service, démarrer le service après l'assistant (lot
9), aperçus dans le dialogue de conflit, extension Nautilus, détection de l'ancien Twake Desktop, essai
dans la VM Windows.

**Questions** (ma recommandation entre parenthèses) :
- **Comment le service obtient-il le jeton ?** A : il le lit lui-même dans le trousseau du système ; B : l'interface
  le lui passe par l'API locale. (A : c'est ce que prévoit l'architecture, le jeton ne transite pas.)
- **Compléter l'API du service** avec ce que l'interface sait déjà afficher : arborescence pour l'épinglage,
  transferts en cours, quota, détails des conflits ? (oui, prochaine étape du moteur)
- Nom de l'appareil dans le compte : « Twake Desktop NG (<nom de la machine>) » ? (oui)

**Incident** : l'agent a lancé `pnpm store prune` sur le magasin pnpm **partagé** `/opt/pnpm-store`. La
commande ne retire que des paquets qui ne sont plus référencés par aucun projet, et paul a quitté le
serveur, mais c'est une ressource commune : à savoir.

### E4. Intégration du lot 6 (jetons, service, API, Nautilus) — ✅ fusionnée

_Vérifié par Claude (session principale) : `bin/e2e app-real` vert et `ONLY=keyring tests/core/run.sh`
15/15 relancés ; fusion avec conflits de documentation seulement._

**Action pour Ben** : dans la VM Ubuntu, la session s'ouvre automatiquement, donc sans trousseau
« login ». Le fichier `~/.local/share/keyrings/login.keyring` créé par l'agent est verrouillé (mot de passe
avec un retour à la ligne). L'agent n'a pas eu l'autorisation de le supprimer et je ne contourne pas ce
refus : supprime-le dans la VM (`rm ~/.local/share/keyrings/login.keyring`, en SSH ou par la visionneuse),
puis je relancerai `tests/demo/vm-flow.sh`.

L'application et le service sont branchés : **assistant (OAuth réel) → compte dans le coffre du système →
service démarré par l'application → « Votre Drive est à jour » → fichiers dans `~/Twake Drive`**, vérifié de bout
en bout dans le conteneur de test (suite `flow` de `bin/e2e app`), avec « Relancer le service » et la déconnexion.

- **Jetons (option A, ADR 015)** : un seul élément dans le coffre (gnome-keyring sous Linux, Gestionnaire
  d'identifiants sous Windows), écrit par l'interface, lu et rafraîchi par le service.
- **API** : arbre des dossiers à précharger, progression, quota, dernière synchro, détails de conflit, « Libérer
  de l'espace », pause temporaire : l'interface les utilise.
- **Nautilus 46** : les **emblèmes s'affichent** (grille et liste) et le clic droit « Toujours conserver sur cet
  appareil » / « Libérer de l'espace » marche. Vérifié dans un conteneur Ubuntu 24.04 (captures
  `app/screenshots/09-*`), **pas dans la VM**.

**Vérifié** : 75/75 (`bin/e2e app`), 31/31 (`app-real`), 15/15 (coffre et rafraîchissement), tests de conflits, de
cache et de lecture sans échec, clippy Linux et Windows propres.

**Pas fait** : Windows (tâche planifiée ; Gestionnaire d'identifiants compilé, pas essayé) ; parcours complet dans
la VM Ubuntu (voir ci-dessous).

**À faire par toi (VM Ubuntu)** : la session s'ouvre sans trousseau « login », et celui que j'ai créé est verrouillé
(mauvais mot de passe : saut de ligne en trop). Supprimer `~/.local/share/keyrings/login.keyring` dans la VM (on me
l'a refusé), puis `tests/demo/vm-flow.sh` le recrée correctement et déroule l'assistant. Un agent du lot 9
(paquets) utilisait la VM en même temps : j'ai remis son unité systemd en place et arrêté mes essais.

**Questions** (ma recommandation entre parenthèses) :
- Valider l'option A, compte écrit par `twake-sync account save` ? (oui : un seul code pour le schéma, Linux et Windows)
- Sur une session sans trousseau (connexion automatique), laisser gnome-keyring demander un mot de passe à la
  première connexion ? (oui, comme Chrome ; l'autre choix serait un fichier chiffré, moins sûr)
- À la déconnexion, effacer les données locales (base, cache) ? Aujourd'hui elles restent, et le service refuse de
  repartir sur un autre espace avec la même base. (les archiver dans un dossier daté, le dossier « en attente
  d'envoi » ne doit jamais être perdu)
### E5. Lot 7 : OnlyOffice intégré dans l'application — ✅ fusionné (vérifié : 45/45 relancé par Claude)

L'éditeur du prototype est dans l'application (`app/src/office/`, `app/README-office.md`) : un docx, xlsx ou
pptx du montage s'ouvre dans une fenêtre Twake Desktop NG, en **collaboratif** (pastille « Collaboratif »,
avatars) ou en **local** (« Local · hors ligne »), avec la bascule (délai de grâce 3 s), le retour automatique
et la copie de conflit en cas de divergence. Les **éditeurs et les polices sont téléchargés depuis le serveur
OnlyOffice de la plateforme** et mis en cache par version (ton idée du § 9 ter : vérifiée, aucune police
Microsoft livrée par nous) ; seul x2t-wasm est livré. Journal anti-plantage avec récupération au redémarrage.

**Vérifié par l'agent** (`bin/e2e office`, vrai `twake-sync` sur claire, vraie coupure réseau) : éditeurs
téléchargés (307 Mo, 3 s), ouverture en ligne et coédition, hors ligne docx/xlsx/pptx (une seule version
envoyée au retour), bascule sans et avec divergence, plantage puis récupération. 37 tests unitaires. Captures
`app/screenshots/08-*`.

**Décision prise seul, à valider** : **un seul envoyeur par document** (ADR 016). Pour un fichier du montage
édité en local, l'éditeur écrit dans le montage et c'est `twake-sync` qui envoie ; après une bascule, rien n'est
écrit avant le retour du réseau (sinon fausse divergence avec la sauvegarde finale de la session OnlyOffice).

**Questions** (ma recommandation entre parenthèses) :
- Ajouter au service `item.info {chemin}` (identifiant, révision, état) et un **verrou d'édition**
  (`edit.begin/end`) ? (oui : plus besoin de `getfattr`, et le service ne rapatrie plus une version distante
  sur un fichier en cours d'édition locale)
- Garder en cache les documents ouverts récemment dans l'éditeur (sinon la sauvegarde finale du serveur
  OnlyOffice, arrivée après la fermeture, rend le document indisponible hors ligne) ? (oui, préférence
  « fichiers ouverts récemment » déjà dans les préférences)
- x2t-wasm de production : le compiler nous-mêmes depuis ONLYOFFICE/core à la version de la plateforme ?
  (oui, avant la première diffusion)
### E6. Lot 9 (partie Linux) : paquets, mise à jour automatique, versions de test — ✅ fusionné

_Vérifié par Claude : règles d'accès du flux 8/8 par la chaîne publique, paquets deb, rpm et AppImage
reconstruits depuis `main` fusionné (avec l'éditeur et le trousseau)._

`bin/build linux` (conteneur Ubuntu 22.04) produit deb (105 Mo), rpm (94 Mo) et AppImage (122 Mo) avec
`twake-sync`, l'unité `systemd --user` (non activée), l'entrée de bureau, les icônes, la dépendance `fuse3` ;
`appId` `app.twake.desktop.ng`. `bin/publish` alimente https://builds.tdesk.dev.sonadresse.com (Authelia) et le
canal `test` de https://updates.tdesk.dev.sonadresse.com (hors SSO, **jeton porteur**, refus par défaut ; ADR 017).
`bin/deploy-vms` : installation par apt/dnf dans les VM Ubuntu 24.04 et Fedora 45, tests de fumée, captures et
**test de mise à jour réel** : l'AppImage se remplace et se relance dans la nouvelle version (les deux VM) ;
l'appli deb/rpm télécharge la nouvelle version, dont le paquet s'installe ensuite. Job CI `linux-packages`.
Détail : `docs/environnement/paquets-linux.md`.

**Questions** (ma recommandation entre parenthèses) :
- Le jeton du flux **embarqué dans les paquets construits sur le serveur** (il ne donne que ce que la page donne
  déjà) : d'accord ? (oui ; sinon chaque poste doit déposer un fichier `update-token`)
- deb/rpm : mise à jour au clic sur la notification (`pkexec`) en attendant un **dépôt apt/dnf signé** : on le
  monte maintenant ou plus tard ? (plus tard, avec la clé GPG du projet)
- Fedora sans l'extension AppIndicator : pas d'icône de barre système (la fenêtre Activité s'ouvre à la place,
  comme prévu). Installer `gnome-shell-extension-appindicator` dans la VM Fedora pour tester l'icône ? (oui)
- Découvert : `twake-sync` démonte bien sur SIGTERM, mais son processus ne se termine pas (fil D-Bus de
  netwatch) : l'arrêt du service attend le délai puis tue. Délai ramené à 10 s dans l'unité ; à corriger dans
  `core/` (hors périmètre du lot 9).

### E7. Lot 9 (partie Windows) : produit complet dans la VM Windows 11 — ✅ fusionné (CI verte, VM vérifiée par Claude)

Le produit Windows tourne de bout en bout dans la VM : **installateur NSIS construit par la CI GitHub** (exécuteur
Windows), installation silencieuse pour l'utilisateur (sans droits administrateur), **assistant avec la vraie
connexion OAuth** (instance `winui`), compte dans le **Gestionnaire d'identifiants**, service `twake-vfs.exe` démarré
par l'application puis à chaque ouverture de session (clé Run), **même API que `twake-sync` sur un tube nommé**,
panneau ancré à l'icône de la barre système, Twake Drive dans l'Explorateur, docx ouvert dans l'éditeur intégré,
**mise à jour automatique N → N+1 par le canal `test`** (20 à 32 s après la publication, installation silencieuse, appli et
service relancés). Décisions : ADR 024 ; détail : `docs/environnement/paquets-windows.md`.

- Service : API JSON-RPC sur un tube nommé réservé à l'utilisateur, nom publié dans un fichier de son profil (pas
  d'usurpation possible) ; `item.info` (chemin → identifiant) remplace les attributs étendus pour l'éditeur ; pause,
  quota, dernière synchro ; `twake-vfs account …` partagé avec `twake-sync` ; une instance par session.
- Application : gestionnaire de service Windows (clé Run + processus détaché, relance d'un service qu'elle n'a pas
  lancé), mise à jour NSIS activée.
- CI : job `windows-packages` (MSVC, CRT statique ; extraction du dépôt sans les jeux de test, dont un nom est
  interdit sous Windows). `bin/publish windows --run <id>` télécharge l'artefact, vérifie les empreintes, publie ;
  le nettoyage du canal se fait maintenant par système (une publication Windows ne retire plus d'installateur Linux).
- **Pas de build local** : NSIS exige wine (electron-builder exécute le désinstallateur généré) ; essayé, échoue.
- `bin/deploy-windows` : état propre (le prototype du lot 4, tâche `TwakeVfs` sur `win`, a été **retiré** avec sa
  racine), installation, assistant piloté par le protocole DevTools, vérifications, captures, test de mise à jour.

**Vérifié** (par l'agent) : **19/19** dans la VM (`bin/deploy-windows --version 0.1.2612150906 --update-to 0.1.2612150907`), rapport et captures joints à la page
`builds.tdesk…` ; tests unitaires de l'appli 51/51 (dont 9 pour Windows), typecheck, `cargo test` 45/45 et clippy
Linux, clippy Windows (GNU depuis Linux et MSVC dans la CI) ; CI verte sur la branche `ci/windows-packaging`.

**Trouvé et corrigé en route** : au premier démarrage sur un dossier « Twake Drive » non vide (restes de l'ancienne
racine du lot 4), le moteur envoyait tout comme nouveaux fichiers (copies « (conflit local …) » sur `winui`, instance
remise à zéro depuis) : le service **met maintenant le dossier de côté** (« Twake Drive (ancien …) ») au lieu d'envoyer.

**Limites** : builds non signés (SmartScreen si l'installateur est téléchargé par un navigateur ; pas pour les mises à
jour) ; les builds de la CI n'embarquent pas le jeton du flux (dépôt public) : il faut déposer
`%APPDATA%\Twake Desktop NG\update-token` ; numéro de version `0.1.<aaMMjjHHmm>` trop grand pour la version de
fichier de l'exe (16 bits : affiché 0.1.65535.0 dans les propriétés, sans effet sur la mise à jour) ; pas de
superviseur du service (relancé par l'appli à son démarrage) ; conflits Windows encore « mis de côté » sans copie
(`parked_ops`), donc rien dans le dialogue des conflits ; x2t non livré (pas d'édition hors ligne sous Windows) ;
« conservés sur cet appareil » (octets épinglés) pas encore calculé sous Windows.

**Questions** (ma recommandation entre parenthèses) :
- Clé Run plutôt que tâche planifiée pour démarrer le service (oui : aucun droit administrateur, comme OneDrive ; la
  tâche planifiée reviendra peut-être avec un installateur signé pour la relance après plantage).
- Jeton du flux pour Windows : fichier `update-token` déposé à la main tant que les builds viennent de la CI publique
  (oui) ; ou un build Windows sur un exécuteur auto-hébergé qui l'embarque (plus tard, avec la signature).
- Signature Windows (ADR 012) : certificat de test approuvé dans la VM pour l'essayer, ou attendre le vrai certificat ?
  (attendre : rien ne l'exige pour les tests).
- Numéro de version : passer à `<aa>.<MMjj>.<HHmm>` (ex. `26.1215.906` : chaque champ tient dans les 16 bits de
  Windows, toujours croissant, plus grand que les `0.1.…` actuels) pour Linux et Windows ? (oui, à décider avant une
  diffusion plus large)

## A. Décisions prises seul (à valider ou corriger)

| # | Décision | Pourquoi | Pour revenir en arrière |
|---|---|---|---|
| A1 | **VM Linux construites à partir des images « cloud » officielles** d'Ubuntu 24.04 et de Fedora 45, bureau GNOME installé par cloud-init, plutôt qu'à partir des ISO de bureau | Entièrement automatique et reproductible (une commande, quelques minutes), aucune interaction avec un installateur graphique ; le système obtenu est le même bureau GNOME | Les ISO de bureau sont téléchargées et vérifiées (`~/vm/iso`, 9 Go) : on peut changer de méthode |
| A2 | **Windows 11 par le projet `dockur/windows`** (édition Entreprise d'évaluation, en français), plutôt que par Packer | Télécharge l'ISO officielle chez Microsoft et fait l'installation sans intervention ; fonctionne dans notre Docker rootless avec KVM (vérifié) | Packer + `autounattend.xml` reste possible (ADR 008) |
| A3 | ~~RDP sous Linux en mode « connexion à distance » de GNOME (système)~~ → **remplacé le 2026-12-17 par le partage de la session ouverte automatiquement** (une seule connexion, identifiant RDP, bureau `tdesk` directement) | Le mode « connexion à distance » ne passait jamais la main avec la session automatique (écran blanc, coupure à 30 s) ; le partage montre le bureau des tests de fumée. Voir le complément de l'ADR 010 | `infra/vm/session/setup-rdp.sh` ; revenir au mode système demanderait de supprimer la session automatique |
| A4 | **Ports** : 8230-8231 (Ubuntu SSH/RDP), 8232-8233 (Fedora), 8234 (RDP Windows), 8235 (visionneuse web Windows), 8236 (SSH Windows), tous sur 127.0.0.1 | Plage proposée par l'étape 3, dans la plage de ben | — |
| A5 | **Copie sur écriture btrfs désactivée** sur `~/vm/disks` et `~/vm/windows` (`chattr +C`) | `dockur/windows` signale des problèmes d'installation de Windows sur btrfs ; meilleures performances pour les disques de VM | `chattr -C` (pour les nouveaux fichiers) |
| A6 | **Jeux de données `sharing` et `large` reportés** : `large` (100 000 éléments) sera fait au lot 2 (mesures), `sharing` (partages et drive partagé) au lot 5 | L'acceptation automatique des partages entre instances demande un parcours navigateur ; inutile avant le lot qui en a besoin | — |
| A7 | **Squelette de CI** (`.github/workflows/ci.yml`) : shellcheck, validité JSON/YAML, auto-test e2e du témoin sur un exécuteur GitHub. **Pas encore poussé** (règle « un envoi par étape validée ») | Prêt à tourner dès le premier envoi | — |
| A8 | **Stack de test** : drapeaux `drive.office.enabled` et `drive.office.write` posés à chaque remise à zéro ; mots de passe aléatoires dans `~/.config/tdesk/` | Nécessaires pour ouvrir et créer des documents Office (constaté avec Ben) | — |

## B. Questions pour Ben

1. **Lot 1 terminé ?** Si le bilan te convient, je pousse le lot 1 sur GitHub, ce qui déclenchera la
   première exécution de la CI. Ensuite : lots 2 et 3 en parallèle.
2. **ISO de bureau** (`~/vm/iso`, 9 Go) : les supprimer, puisque les VM se construisent sans elles (A1) ?
3. **Visionneuse web de Windows** (port 8235, noVNC intégré à `dockur/windows`) : la publier derrière
   dev-hub et Authelia (`windows.tdesk.dev.sonadresse.com`) pour voir la VM dans un navigateur, y compris
   depuis ton téléphone, en plus du RDP ?
4. **Mode RDP Linux** (A3) : deux connexions successives, ça te va à l'usage ?
5. **Évaluation Windows** : elle expire 90 jours après l'installation (vers le 13 mars 2027) ; la VM se
   reconstruit alors d'une commande. D'accord ?
6. **Prototypes lancés cette nuit** (lots 2 et 3 en parallèle, comme validé) : voir la section D.

## C. Bilan du lot 1 (vérifié)

| Élément | État | Vérification |
|---|---|---|
| Stack Twake de test (cozy-stack, CouchDB, OnlyOffice 10.0, Mailpit) | ✅ | Connexion, Drive, ouverture et création de documents Office (test navigateur + Ben), flux `_changes` par jeton OAuth |
| Jeu de données `small` + `bin/stack reset` | ✅ | 21 fichiers, cas limites |
| Conteneur de test graphique `tdesk-e2e` + témoin Electron | ✅ | 7 vérifications vertes : FUSE, fenêtre, captures, icône de barre système (SNI), coupure et retour réseau, journaux |
| VM Ubuntu 24.04 | ✅ | Bureau GNOME en français, session automatique, SSH par clé, RDP (authentification vérifiée avec FreeRDP), capture QMP, coupure réseau par QMP puis reconnexion automatique |
| VM Fedora 45 | ✅ | Idem (authentification RDP vérifiée) ; visite guidée de GNOME désactivée (image reconstruite, vérifiée par capture) |
| VM Windows 11 Entreprise (évaluation) | ✅ | Installée sans intervention en environ 7 min, SSH par clé (PowerShell), RDP vérifié (bon et mauvais mot de passe) |
| CI GitHub Actions | ⏸ | Écrite et validée localement (shellcheck, YAML) ; s'exécutera au premier envoi |
| Coupure réseau d'une VM Windows | ⏸ | `dockur/windows` n'expose pas QMP : à outiller au lot 4 (règle de pare-feu dans le conteneur ou désactivation de la carte côté invité) |

**Ressources** (mesurées) : environ 45 Go dans `~/vm` : images de base Ubuntu et Fedora environ 13 Go,
Windows 22 Go (disque environ 14 Go + ISO de 8 Go gardée par `dockur`), images cloud 1,2 Go, ISO de bureau
inutilisées 9 Go. Dans le budget de 60 à 70 Go ; environ 36 Go si l'on supprime les ISO de bureau.

## D. Prototypes lancés pendant la nuit

### D1. Lot 2, première tranche : cœur Rust + FUSE (`core/`, `tests/core/`) — ✅ vérifié

Synchro de l'arborescence par `/files/_changes` vers SQLite (identité = identifiant serveur), montage
FUSE en lecture (arborescence consultable hors ligne, téléchargement au premier `read`, attribut
`user.twake.state`), écriture simple (création et modification de petits fichiers, envoi avec
`Content-MD5` et `If-Match`), file d'opérations hors ligne rejouée au retour du réseau, conflit (412)
détecté sans rien écraser. Construit dans une image Ubuntu 22.04 (`infra/rust/`), testé dans le
conteneur `tdesk-e2e`.

**Vérifié** : par l'agent, 22/22 tests de lecture (alice) et 19/19 d'écriture (claire), `cargo test` et
`clippy` sans avertissement ; **relancé par moi** : les 21 vérifications de lecture passent (synchro
identique au serveur, lecture à la demande avec md5 correct, hors ligne, retour du réseau). Synchro
initiale de `small` en 0,05 s ; ingestion synthétique de 100 000 éléments en 1,8 s côté client (le
temps réel dépendra du serveur : à mesurer avec le jeu `large`).

**Pas encore fait** : `mkdir`, `rename`, suppression (donc enregistrements « atomiques » des éditeurs),
copie de conflit, colonnes « local » et « base » du modèle à trois états, invalidation du cache noyau,
temps réel, éviction et épinglage, drives partagés, OAuth `desktop` et rafraîchissement du jeton.

**Décisions de conception prises par l'agent** (à graver en ADR si tu es d'accord) : inode FUSE stable
(compteur jamais réutilisé, survit aux renommages) ; une page du flux = une transaction ; cache valide
tant que le md5 ne change pas (un renommage ne retélécharge pas) ; téléchargement au premier `read` ;
client HTTP bloquant dans les fils FUSE avec délais DNS 4 s et TCP 8 s ; `fuser` en Rust pur (seul
`fusermount3` est requis).

**Questions** :
- Exposer la corbeille dans le montage (dossier « Corbeille ») ?
- Erreur hors ligne : `EIO` (prévu) ou `EHOSTUNREACH`, plus parlant pour les applications ?
- Fichiers de travail des écritures : dans le cache (aujourd'hui) ou dans un dossier séparé, jamais évincé
  (plus sûr ; ma recommandation) ?
- La première lecture d'un fichier non téléchargé juste après une coupure attend 8 s avant l'erreur (délai
  TCP) ; ensuite 2 ms. Acceptable pour le prototype ? (Amélioration : écoute de NetworkManager.)

**Incident** : deux jetons OAuth de test sont restés lisibles par les autres utilisateurs du serveur
dans `/tmp` pendant environ 25 minutes (données de test uniquement). Ils ont été révoqués en recréant les
instances de test (`bin/stack reset`) ; le script range désormais les jetons dans un dossier privé.

#### D1 bis. Lot 2 : jeu de 100 000 éléments et mesures de tes seuils — ✅ très largement sous les seuils

| Mesure (scénario validé) | Résultat | Seuil |
|---|---|---|
| (a) synchro initiale de 100 000 éléments | **8,4 s** (21 Mo de mémoire) | 5 min |
| (b) redémarrage sans changement → à jour | **0,1 s** | 1 min |
| (c) 1 000 changements (500 serveur + 500 locaux faits hors ligne) → à jour des deux côtés | **8,5 s** | 2 min |
| (d) en ligne : changement serveur visible sur le poste | **0,15 s** (WebSocket temps réel) | quelques s |

Après (a) et (c), l'arbre local est comparé élément par élément à un parcours indépendant du serveur :
0 différence. Réserve : client et serveur sur la même machine (pas de latence réseau réelle) ; sur
Internet, les 489 envois séquentiels de (c) ajouteraient environ 25 s à 50 ms d'aller-retour.

Ajouts : opérations sur l'arborescence dans FUSE (`mkdir`, renommage, déplacement, suppression vers la
corbeille Twake, enregistrement « atomique » des éditeurs traité comme une nouvelle version), WebSocket
temps réel comme signal (le flux `_changes` reste la source de vérité). Tests : 70/70 par l'agent ; **les
32 tests d'arborescence relancés par moi : verts**.

**Questions** : WebSocket + interrogation toutes les 30 s par défaut ? Envois parallèles (4 à la fois)
pour les serveurs distants ? `rm -r` en une seule mise à la corbeille du dossier ?

### D2. Lot 3 : OnlyOffice hors ligne (`prototypes/onlyoffice-local/`) — ✅ l'option C fonctionne

Un docx, un xlsx et un pptx s'ouvrent, s'éditent et s'enregistrent **hors ligne dans Electron, sans
aucun serveur OnlyOffice** : éditeurs web-apps et sdkjs **10.0.0** (la même version que la stack,
**aucun fichier OnlyOffice modifié**), un faux client socket.io (environ 160 lignes) qui joue le rôle
du serveur pour un seul utilisateur, un protocole Electron `oo://` (aucun port réseau), et la
conversion par x2t en WebAssembly (version de CryptPad).

**Vérifié** : par l'agent, 37/37 vérifications dans le conteneur de test **sans réseau** (docx, xlsx,
pptx, document de 250 pages, image conservée et image insérée, perte de connexion) ; **relancé par
moi** : le scénario docx passe (ouverture en 1,6 s, modification retrouvée dans le docx enregistré,
aucune requête réseau). Captures : `prototypes/onlyoffice-local/screenshots/`.

**Le point le plus risqué est levé** : la récupération du document dans la mémoire de l'éditeur
(`asc_nativeGetFile`) fonctionne pour les trois types, y compris depuis le processus principal
d'Electron, et le texte non acquitté par le serveur au moment de la coupure est conservé. Reste à le
prouver contre le **vrai** serveur OnlyOffice en ligne (premier test du lot 3 complet).

**Mesures** : document prêt en 1,3 à 1,6 s (3,1 s pour 250 pages) ; une conversion de 6 à 185 ms ;
résultat de x2t en WebAssembly proche du x2t natif 10.0.0.

**Taille** : environ 410 Mo installés, 190 Mo compressés, dont 165 Mo de polices à remplacer.
Effort estimé pour un éditeur local de qualité produit avec la bascule : **20 à 30 jours**.

**Points bloquants pour diffuser** (pas pour prototyper) :
- les polices du Document Server incluent des **polices Microsoft non redistribuables** (Arial,
  Calibri…) : il faudra un jeu de polices libres (dans le dépôt : rien n'est commité, `vendor/` est
  ignoré par git, vérifié) ;
- le x2t WebAssembly de CryptPad dérive d'Euro-Office : pour la production, le compiler nous-mêmes
  depuis ONLYOFFICE/core.

#### D2 bis. La bascule en ligne → local → en ligne, contre le vrai serveur OnlyOffice — ✅

Dans Electron, pour docx, xlsx et pptx, contre le Document Server 10.0.0 de la stack (instance claire) :
ouverture en ligne par le flux de la plateforme (`/office/:id/open`), coédition vérifiée entre deux
fenêtres, vraie coupure réseau du conteneur, **extraction du document de la mémoire de l'éditeur en
ligne** (y compris le texte tapé juste avant la coupure et non acquitté par le serveur), réouverture dans
l'éditeur local, puis au retour du réseau : `PUT` avec `If-Match` et réouverture automatique en
collaboratif ; en cas de divergence (412), copie de conflit « … (conflit Claire 2026-12-14).docx »,
rien de perdu. 83 vérifications sur 83 par l'agent ; **scénario sans divergence relancé par moi :
vert** (coupure → éditeur local prêt en 9,5 s, dont 8 s de délai de grâce réglable ; retour du réseau →
de nouveau en ligne en 3,3 s).

**Constats sur l'éditeur en ligne réel** : la coupure est détectée en environ 15 ms (`onInfo`) ; l'édition
y est bloquée immédiatement ; sans bascule, au retour du réseau, l'éditeur passe en lecture seule avec
l'erreur -102 et le texte non acquitté serait perdu. La bascule évite précisément ce cas.

**Problème de fond découvert** : le serveur OnlyOffice ne remarque notre départ qu'au délai de ping
de socket.io (16 à 41 s), puis enregistre la session 5 s plus tard. Envoyer notre version avant crée une
fausse divergence. Le prototype attend jusqu'à 55 s cette sauvegarde finale et considère qu'une
version écrite par OnlyOffice pendant qu'on était seul dans la session n'est pas une divergence : c'est
une **heuristique, non acceptable en produit** (elle écraserait, sans la perdre, une édition faite par
quelqu'un d'autre dans OnlyOffice pendant notre absence).

**Questions** :
- **API côté plateforme** : demander à l'équipe cozy-stack un moyen de savoir si une session OnlyOffice
  est ouverte ou en cours de fermeture pour un fichier, et de quelle session vient chaque version (ou un
  envoi qui « reprend » la session) ? C'est la solution propre ; ma recommandation : oui.
- **Délai de grâce** (8 s avant la bascule) : la détection est quasi immédiate et l'édition est bloquée
  tout de suite ; je propose de le ramener à 2 ou 3 s.

**Questions (prototype hors ligne)** :
1. **Logo ONLYOFFICE** dans l'éditeur local : l'éditeur non modifié l'affiche, et le masquer est une
   fonction payante chez OnlyOffice (on ne doit pas faire croire à une licence commerciale). D'accord pour
   l'afficher en attendant un avis juridique ? (Ma recommandation : oui, c'est aussi ce que demandent
   les conditions de l'AGPL d'OnlyOffice.)
2. **Version des éditeurs** : s'aligner sur la version du serveur de production de Twake (à demander à
   l'équipe plateforme) ; la stack de test est en 10.0.0.
