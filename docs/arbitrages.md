# Arbitrages en attente de Ben

_Travail autonome de la nuit du 13 au 14 décembre 2026. Ben a autorisé à prendre seul les décisions
qui paraissent sûres ; elles sont listées ici pour validation après coup. Tout est réversible._

## A. Décisions prises seul (à valider ou corriger)

| # | Décision | Pourquoi | Pour revenir en arrière |
|---|---|---|---|
| A1 | **VM Linux construites à partir des images « cloud » officielles** d'Ubuntu 24.04 et de Fedora 45, bureau GNOME installé par cloud-init, plutôt qu'à partir des ISO de bureau | Entièrement automatique et reproductible (une commande, quelques minutes), aucune interaction avec un installateur graphique ; le système obtenu est le même bureau GNOME | Les ISO de bureau sont téléchargées et vérifiées (`~/vm/iso`, 9 Go) : on peut changer de méthode |
| A2 | **Windows 11 par le projet `dockur/windows`** (édition Entreprise d'évaluation, en français), plutôt que par Packer | Télécharge l'ISO officielle chez Microsoft et fait l'installation sans intervention ; fonctionne dans notre Docker rootless avec KVM (vérifié) | Packer + `autounattend.xml` reste possible (ADR 008) |
| A3 | **RDP sous Linux en mode « connexion à distance » de GNOME** (système) : deux connexions successives, d'abord l'identifiant RDP, puis l'écran de connexion GNOME | Fonctionne sans écran physique ni session préalable, mode prévu par GNOME pour les serveurs | Alternative : partage de la session ouverte automatiquement (une seule connexion, mais dépend de la session) |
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

### D2. Lot 3 : OnlyOffice hors ligne (`prototypes/onlyoffice-local/`)

_En cours au moment de la rédaction._
