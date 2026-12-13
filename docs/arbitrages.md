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
| VM Fedora 45 | ✅ | Idem (authentification RDP vérifiée) ; visite guidée de GNOME désactivée (reconstruction en cours au moment de la rédaction) |
| VM Windows 11 Entreprise (évaluation) | ✅ | Installée sans intervention en environ 7 min, SSH par clé (PowerShell), RDP vérifié (bon et mauvais mot de passe) |
| CI GitHub Actions | ⏸ | Écrite et validée localement (shellcheck, YAML) ; s'exécutera au premier envoi |
| Coupure réseau d'une VM Windows | ⏸ | `dockur/windows` n'expose pas QMP : à outiller au lot 4 (règle de pare-feu dans le conteneur ou désactivation de la carte côté invité) |

**Ressources** (mesurées) : environ 45 Go dans `~/vm` : images de base Ubuntu et Fedora environ 13 Go,
Windows 22 Go (disque environ 14 Go + ISO de 8 Go gardée par `dockur`), images cloud 1,2 Go, ISO de bureau
inutilisées 9 Go. Dans le budget de 60 à 70 Go ; environ 36 Go si l'on supprime les ISO de bureau.

## D. Prototypes lancés pendant la nuit

_Complété à leur fin._
