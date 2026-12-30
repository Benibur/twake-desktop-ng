# Spécification — Plusieurs comptes Twake sur un même poste

_Version 0.3 — 2026-12-24 — Statut : **validée par Ben (Q1 à Q17, maquette comprise)**, en cours d'implémentation (Linux et application). Décision structurante : ADR 034 (accepté)._

**Changements de la v0.3** (implémentation) : règle de l'**emplacement historique** (§ 4 : le compte qui tient les chemins d'avant, repris par un compte ajouté quand il est libre) ; règle du libellé proposé (§ 4).

**Changements de la v0.2** : une **couleur** par compte en plus du libellé (proposée par la maquette, Q14) ; barre des fenêtres d'applications en deux variantes (Q13, § 7.5) ; une application présente dans plusieurs comptes = une ligne du lanceur avec une puce par compte (Q15) ; « Attendre l'envoi » retire le compte tout seul après les envois (Q16) ; pas de relecture de Ben pour la PR du coffre (Q12).

## 1. But

- Brancher **plusieurs comptes Twake** sur le même poste et la même session : un compte personnel (`ben.twake.app`) et un compte professionnel (`bandre.linagora.twake.app`), ou plusieurs espaces d'une même organisation.
- Chaque compte a **son dossier Twake Drive**, **son service de synchronisation et sa base**, **ses jetons dans le coffre du système** et **la connexion automatique à ses applications** (ADR 025), sans que l'un voie les fichiers, les cookies ou les jetons de l'autre.
- Une seule application Twake Desktop NG (une icône dans la barre système, un lanceur, une fenêtre de préférences), qui montre les comptes côte à côte.
- Une installation existante (un compte) passe à cette version **sans rien refaire** : ni nouvelle autorisation, ni nouvelle synchronisation, ni changement de dossier.

## 2. Ce qui existe (un seul compte)

- `config.json` de l'interface : un champ `account` (`url`, `name`, `clientId`, `deviceName`) et des réglages globaux (`mountPoint`, mode hors ligne, cache, débit…).
- Coffre (ADR 015) : **un** élément Secret Service (`application=twake-desktop-ng`, `kind=oauth-account`, plus l'attribut `instance`) ; `account save` **supprime les éléments des autres instances** ; Windows : identifiant `twake-desktop-ng/account`.
- Service : une unité `twake-sync.service` (`twake-sync mount "$TWAKE_MOUNT"`), base et socket dans `~/.local/share/twake-desktop/`, cache dans `~/.cache/twake-desktop/`. Le binaire est déjà paramétré par `--data-dir`, `--cache-dir` et `--token-file` : rien dans le moteur ne suppose un compte unique.
- Fenêtres d'applications : une partition `persist:twake-apps` ; copies hors ligne dans `<userData>/apps-cache/<application>/`.
- Éditeur Office : un compte, un point de montage, un service (`setSyncService`).
- Extension Nautilus : socket du service à l'emplacement par défaut.

## 3. Modèle : un service par compte (Q1)

- **Un processus `twake-sync` par compte**, lancé avec ses propres dossiers de données et de cache et le nom de son compte dans le coffre. C'est ce que le binaire sait déjà faire ; le moteur, la base, l'index plein texte, le temps réel et le montage FUSE restent tels quels.
- L'interface tient une **liste de comptes** et, pour chacun, un client JSON-RPC sur sa socket ; les vues (barre système, panneau, lanceur, préférences) agrègent ces clients.
- Écarté : un service unique multi-comptes (un seul processus, plusieurs moteurs). Il faudrait réécrire `main.rs`, `rpc.rs` (chaque méthode prendrait un compte), le temps réel et le point de montage ; un plantage ou un blocage FUSE emporterait tous les comptes ; aucun gain mesurable pour 2 à 5 comptes (environ 30 Mo de mémoire par service au repos).

## 4. Identifiant, emplacements, dossier (Q2, Q3)

- **Identifiant du compte** = l'hôte de l'espace en minuscules (`ben.twake.app`, port éventuel en `_8443`) : lisible dans les noms d'unité, de dossier et dans le coffre ; unique, car un même espace ne peut être ajouté deux fois sur le poste (l'assistant le refuse : « Ce compte est déjà connecté »).
- **Données** : `~/.local/share/twake-desktop/accounts/<id>/` (base, `pending/`, index, socket `twake-sync.sock`) ; **cache** : `~/.cache/twake-desktop/accounts/<id>/` ; **copies des applications** : `<userData>/accounts/<id>/apps-cache/`.
- **Emplacement historique** : les chemins d'une installation antérieure (`~/.local/share/twake-desktop/`, `~/.cache/twake-desktop/`, `<userData>/apps-cache/`, partition `persist:twake-apps`, journal `twake-sync.log`) sont tenus par un seul compte, marqué dans la liste des comptes (`legacy`). Le compte d'une installation antérieure le garde : aucune donnée n'est déplacée, un déplacement de la base ou du cache pendant une mise à jour est un risque de perte sans bénéfice pour l'utilisateur. Un compte ajouté le prend quand aucun autre ne le tient (premier compte d'une nouvelle installation, ou après le retrait de celui qui le tenait) : avec un seul compte, tout reste exactement comme avant ; les autres comptes ont leurs chemins `accounts/<id>/`. Précision apportée à l'implémentation (2026-12-24).
- **Libellé** : nom court du compte montré partout où il faut distinguer les comptes (« Perso », « Linagora »). Proposé par l'assistant, modifiable à l'étape « Libellé et dossier » puis dans Préférences › Comptes : la partie « organisation » d'une adresse d'hébergeur à quatre niveaux ou plus (`bandre.linagora.twake.app` → « Linagora »), sinon le premier niveau (`ben.twake.app` → « Ben », `perso.example.org` → « Perso ») ; rendu unique parmi les comptes du poste.
- **Dossier Twake Drive** : le premier compte garde `~/Twake Drive` ; les suivants reçoivent `~/Twake Drive - <libellé>` (comme « OneDrive - Linagora »), modifiable à l'étape « Dossier » de l'assistant. Renommer le libellé ne renomme pas le dossier (changement de dossier = le réglage existant). Deux comptes ne peuvent pas partager un dossier, ni avoir l'un dans l'autre.
- Tant qu'il n'y a qu'un compte, **rien ne change à l'écran** : pas de libellé affiché, mêmes menus.

## 5. Coffre du système (Q4, ADR 015 révisé)

- **Un élément par compte**, même schéma JSON. Linux : mêmes attributs qu'aujourd'hui, l'élément d'un compte est trouvé par son attribut `instance` (déjà écrit depuis l'ADR 015 : les éléments existants conviennent sans réécriture). Windows : identifiant générique `twake-desktop-ng/account/<id>` ; l'identifiant `twake-desktop-ng/account` d'une installation antérieure reste celui de son compte.
- `twake-sync --instance <url> account save|show|delete|refresh` et `twake-sync --instance <url> mount …` (ou `TWAKE_INSTANCE`) n'agissent que sur l'élément de ce compte. **`save` ne supprime plus les éléments des autres instances** ; il remplace seulement celui de la même instance.
- Sans `--instance` (outils, anciens appels) : comportement actuel si le coffre ne contient qu'un compte ; s'il en contient plusieurs, `show` et `mount` refusent avec un message clair au lieu d'en choisir un.
- Le jeton d'un compte ne sort jamais du processus principal et du service de ce compte (ADR 015, 025) : les fenêtres, le lanceur et l'éditeur ne reçoivent toujours que des codes de session à usage unique.
- **Cette partie (code du coffre) passe par une PR relue par Ben.**

## 6. Service par compte sous Linux

- **Unité modèle `twake-sync@.service`** livrée par les paquets (et écrite par l'application en développement), instance = identifiant du compte : `EnvironmentFile=%h/.config/twake-desktop-ng/accounts/%i.env` (`TWAKE_MOUNT`, `TWAKE_DATA_DIR`, `TWAKE_CACHE_DIR`, `TWAKE_INSTANCE`), `ExecStart=twake-sync --data-dir … --cache-dir … --instance … mount …`. `systemctl --user enable --now twake-sync@ben.twake.app.service`.
- **Passage d'une installation antérieure** : au premier démarrage de la nouvelle version, le compte existant reçoit son fichier `.env` (chemins actuels), `twake-sync.service` est désactivé et `twake-sync@<id>.service` activé. Seul le nom de l'unité change ; la synchronisation reprend où elle en était. L'unité `twake-sync.service` reste livrée une version de plus (une session ouverte avant la mise à jour peut encore la nommer), sans être activée.
- Sans gestionnaire systemd utilisateur (mode « spawn ») : un processus détaché par compte, fichiers pid et journal par compte (`<userData>/run/<id>/`, `<userData>/logs/twake-sync-<id>.log`).
- « Relancer le service » relance celui du compte choisi (ou tous depuis le menu commun).
- **Extension Nautilus** : l'application écrit `~/.local/share/twake-desktop/mounts.json` (`[{mount, socket}]`, sans secret) ; l'extension y cherche le dossier qui contient l'élément et parle à la socket correspondante.

## 7. Interface

### 7.1 Assistant : ajout et retrait (Q5)

- **Ajouter un compte…** (menu de la barre système, panneau, Préférences › Comptes) ouvre l'assistant en mode « ajout » : il saute la présentation et les vérifications du système, garde les étapes adresse → autorisation (avec le code reçu par e-mail, ADR 025) → libellé et dossier → hors ligne. Le service du nouveau compte démarre à l'étape « Dossier », comme aujourd'hui.
- La page de connexion de l'assistant s'ouvre dans la **partition du nouveau compte** : la session web d'un compte déjà connecté ne s'y trouve pas (sinon la connexion au second espace se ferait avec les cookies du premier, ou échouerait).
- **Retirer ce compte** (Préférences › Comptes, à la place de « Déconnecter cet appareil ») : ce que fait aujourd'hui la déconnexion, pour ce compte seulement : service arrêté et désactivé, client OAuth révoqué, élément du coffre supprimé, session web terminée sur la plateforme (P47), partition et copies des applications vidées ; puis base, cache et fichier `.env` supprimés, point de montage vide retiré. Si des modifications attendent l'envoi, une confirmation l'indique (« 3 fichiers ne sont pas encore envoyés : ils seront perdus ») avec « Attendre l'envoi » par défaut.
- Retirer le dernier compte ramène à l'assistant complet, comme aujourd'hui.

### 7.2 Barre système et panneau (Q6)

- **Une seule icône**, qui montre l'état le plus important de tous les comptes (erreur > conflit > hors ligne > synchronisation > à jour) ; l'infobulle liste les comptes et leur état.
- **Menu (Linux)** : un bloc par compte (titre = libellé et état, « Ouvrir le dossier », « Ouvrir Twake », « Mettre en pause / Reprendre »), puis les entrées communes (lanceur, activité, préférences, « Ajouter un compte… », quitter). Avec un seul compte : le menu actuel.
- **Panneau** : une rangée de comptes en haut (pastille d'état et libellé), « Tous » par défaut ; l'activité est fusionnée, chaque ligne porte le libellé de son compte ; cliquer un compte filtre l'activité et les raccourcis (dossier, Twake web) sur ce compte.
- Notifications (conflit, déplacement entre drives) : le libellé du compte s'ajoute au titre quand il y a plusieurs comptes.

### 7.3 Lanceur (Q7)

- La recherche interroge **tous les services** en parallèle (noms, contenu par l'index local) et la recherche du serveur de chaque compte en ligne ; les résultats sont fusionnés par pertinence, chacun porte le libellé de son compte quand il y en a plusieurs.
- Applications : celles de chaque compte (« Drive — Perso », « Drive — Linagora ») ; les commandes qui visent un compte (« Ouvrir le dossier », « Nouveau document ») en proposent un par compte.
- Un seul raccourci global, un seul historique d'usage (les clés incluent le compte).

### 7.4 Préférences (Q8)

- L'onglet « Compte » devient **« Comptes »** : la liste (libellé, adresse, état, dossier), « Ajouter un compte… », et pour le compte choisi : libellé, dossier, mode hors ligne, cache (limite, éviction), réautorisation de la connexion automatique (ADR 025), « Retirer ce compte ».
- Restent **communs** : démarrage avec la session, débit (chaque service reçoit la même limite), réseau et proxy, réseau facturé à l'usage, édition collaborative, mises à jour, journaux, lanceur.

### 7.5 Fenêtres des applications (Q9, ADR 025)

- **Une partition de session par compte** : `persist:twake-apps` pour le compte d'une installation antérieure (ses cookies et ses copies hors ligne restent), `persist:twake-apps-<id>` pour les autres. Codes de session, prélecture de Drive et de l'Accueil, Drive hors ligne et fin de session à la déconnexion (P47) : par compte, avec le service et le jeton de ce compte.
- Une fenêtre par application **et par compte** ; titre « Twake Drive — Perso · ben.twake.app » quand il y a plusieurs comptes ; le compte se voit dans le haut de la fenêtre : bande à la couleur du compte sous la barre du système (variante A), ou barre dessinée par l'application avec boutons natifs sous Windows et macOS (variante B, `titleBarOverlay`) — Q13 ; Windows : identifiant d'application `app.twake.desktop.ng.<id>.<application>` (fenêtres groupées par compte dans la barre des tâches).
- Liens : un lien vers une application d'un espace connecté ouvre la fenêtre de ce compte ; vers un espace non connecté, le navigateur (comme aujourd'hui).
- « Ouvrir Twake » / Accueil : celui du compte choisi (menu par compte, panneau filtré) ; au démarrage par l'utilisateur, l'Accueil du **compte principal** (le premier, ordre modifiable dans Préférences › Comptes).

### 7.6 Éditeur Office (Q10)

- Le compte d'un document est **celui du dossier Twake Drive qui le contient** (point de montage le plus long qui contient le chemin) ; depuis une fenêtre Drive, celui de la fenêtre ; « Ouvrir avec Twake Desktop NG » hors de tout dossier Twake : refusé comme aujourd'hui.
- L'éditeur parle au service et à la plateforme de ce compte (`item.info`, verrous `edit.begin/end`, envois) ; une session d'édition garde son compte jusqu'à sa fermeture.
- La partition de l'éditeur (`persist:twake-office`) reste commune : elle ne porte aucune session web (le jeton reste dans le processus principal).

### 7.7 Mises à jour

- L'application reste une (un canal, un flux de mise à jour). Après une mise à jour, **chaque** service est relancé (nouveau binaire). Le paquet livre `twake-sync@.service` (et `twake-sync.service` une version de plus).

## 8. Windows (décrit dans l'ADR 034 ; à réaliser dans un chantier à part, le chantier `windows` ayant été clos sans cette partie le 2026-12-26)

- Une instance de `twake-vfs.exe` par compte, une **racine de synchronisation Cloud Files par compte** (identifiant `TwakeDesktopNG!<SID>!<id>`, nom affiché « Twake Drive - <libellé> » dans le volet de navigation de l'Explorateur), un tube nommé et son fichier de nom par compte (`%LOCALAPPDATA%\TwakeDesktop\accounts\<id>\twake-sync.pipe`), une valeur `Run` par compte (`TwakeDesktopNG.Sync.<id>`), un mutex par compte, un identifiant du Gestionnaire d'identifiants par compte. Détail : ADR 034, § Windows.

## 9. Mise en œuvre (ordre proposé, après réponses)

1. **Cœur** (PR relue par Ben : coffre) : `--instance` / `TWAKE_INSTANCE`, `save` limité à l'instance, refus sans `--instance` quand le coffre a plusieurs comptes ; tests unitaires (magasin fichier et Secret Service de test).
2. **Liste des comptes** dans l'application (`app/src/main/accounts.ts`, fonctions pures testées : identifiant, chemins, nom de dossier, migration de `config.json`) ; gestion des services par compte (unité modèle, mode spawn, migration de `twake-sync.service`).
3. **Processus principal** : un contexte par compte (client du service, état, connexion automatique, liste des applications, `deviceFetch`), état de l'interface avec la liste des comptes ; barre système, panneau, préférences, assistant (ajout, retrait).
4. **Fenêtres d'applications** (partition par compte) et **éditeur Office** (compte par dossier).
5. **Lanceur** (recherche fusionnée) et extension Nautilus (`mounts.json`).
6. **Tests** : unitaires ; `bin/e2e app` (mock : deux services simulés ; réel : assistant deux fois) et `bin/e2e app-real` (deux `twake-sync` réels montant les espaces `perso` et `pro`, `bin/stack reset multi`) : deux dossiers, deux éléments du coffre, isolement des partitions, retrait d'un compte sans toucher l'autre, passage d'une installation à un compte.

## 10. Hors périmètre

- Plusieurs comptes d'un **même** espace (deux utilisateurs du même hôte) : impossible sur Twake (un espace = une personne).
- Déplacer ou copier entre les dossiers de deux comptes : c'est une copie entre deux dossiers ordinaires pour le système ; aucune optimisation côté serveur.
- macOS (ADR 011).
