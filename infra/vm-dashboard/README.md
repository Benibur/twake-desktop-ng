# Tableau de bord « VM Twake Desktop »

https://vms.tdesk.dev.sonadresse.com (dev-hub, Authelia + TOTP, groupe `tdesk` ; lien sur https://dev.sonadresse.com). État des trois VM de test (Ubuntu, Fedora, Windows) et boutons pour les actions courantes de Ben. Règles des réservations : `docs/organisation.md` § 3 ; aide-mémoire : `docs/acces-et-outils.md`.

## Ce qu'il montre (rafraîchi toutes les 15 s, capture toutes les 60 s)

- Conteneur de la VM : en marche / arrêté, depuis quand ; SSH joignable ou non.
- Plateforme Twake coupée ou non (règle `bin/vm offline` présente dans la VM) ; carte réseau branchée ou débranchée (`bin/vm net`, `tests/windows/net.sh`).
- Version de Twake Desktop NG installée (paquet deb/rpm, entrée « Applications installées » sous Windows), application lancée ou non, service de synchronisation actif ou non ; Windows : état de la session `tdesk` (active, verrouillée, déconnectée).
- Réservation : chantier (ou `ben`), depuis, dernier renouvellement, périmée ou non.
- Capture d'écran récente (cliquer pour l'agrandir) et lien vers l'écran web de la VM.
- Dernières actions : qui (identité Authelia), quoi, résultat, fin du journal (les valeurs qui ressemblent à des jetons ou mots de passe sont masquées).

## Actions

- Réserver pour moi / renouveler, libérer, forcer la libération d'un autre chantier.
- Couper Twake / rétablir (`bin/vm offline <vm> on|off`) ; débrancher / rebrancher la carte réseau.
- Déverrouiller la session Windows (`bin/vm-windows unlock` : `tscon` par une tâche SYSTEM, après une connexion RDP).
- Redémarrer l'application ; capture d'écran immédiate.
- Démarrer une VM arrêtée **en gardant son état** (`bin/vm resume` / `bin/vm-windows up` ; ne fait rien si elle tourne) ; arrêter la VM. Jamais `bin/vm start` (efface l'état) : pas proposé.
- Déployer la dernière version : Linux `bin/deploy-vms --vms <vm>` (dernier paquet de `.tdesk-out/packages` du dépôt du runner) ; Windows : installateur de la dernière CI verte de `main` (`bin/publish windows --run`, puis `bin/deploy-windows --no-wizard --no-publish`). La version est aussi publiée sur le canal de test. La VM est réservée pour `ben` pendant le déploiement si elle était libre.
- Les actions longues ou destructrices demandent confirmation. Sur une VM réservée par un chantier, le tableau de bord demande « réservée par X depuis … : forcer ? ». **Forcer** = agir une fois malgré la réservation (`TDESK_VM_FORCE=1`), sans la prendre au chantier ; pour la prendre : « Réserver pour moi » puis forcer.

## Conception et sécurité

Deux parties, pour que le service exposé sur le web ne puisse rien faire d'autre que déposer une demande :

- **Conteneur web** `tdesk-vmdash` (`web/`, Python sans dépendance) : ni socket Docker, ni clé SSH, ni secret ; système de fichiers en lecture seule, aucune capacité, 128 Mo. Il lit l'état (`status.json`, `actions.json`, captures) dans un dossier monté **en lecture seule** et écrit les demandes d'action dans un dossier « spool », son seul montage en écriture. Une demande = un nom d'action fixe + une VM (liste `web/actions.json`) + « forcer » ; aucun argument libre.
- **Runner** `tdesk-vmdash-runner` (`runner.py`, service systemd **utilisateur** de `ben`, sans sudo) : rafraîchit l'état par des vérifications en lecture seule (SSH avec la clé des VM, `docker inspect`, captures QMP / moniteur QEMU de dockur) et exécute les demandes du spool après une **seconde validation** stricte ; chaque action correspond à une commande fixe des scripts du dépôt, lancée avec `TDESK_STREAM=ben` : les règles de réservation s'appliquent comme pour un chantier. Une action à la fois par VM, 30 actions au plus par 10 minutes, délai maximal par action. Journal d'audit `logs/audit.log` (utilisateur Authelia, VM, action, résultat), journaux complets dans `logs/` (non servis).
- **Accès** : Caddy de dev-hub avec `import sso` (Authelia, TOTP). Le conteneur web n'est branché que sur le réseau Docker interne `dev-hub_trusted`, partagé avec Caddy seul : aucun autre conteneur (VM de test, piles de test) ne peut l'appeler directement ni forger l'en-tête `Remote-User`. Les **actions sont réservées aux utilisateurs de `VMDASH_ADMINS`** (`ben`) ; les autres membres du groupe `tdesk` voient un tableau de bord en lecture seule. Contre la falsification de requêtes : en-tête `X-Requested-With` obligatoire, corps JSON, contrôle de l'origine ; politique de sécurité du contenu stricte (aucun script tiers, données insérées comme texte).
- **Secrets** : aucun dans les fichiers d'état ; les sondes ne renvoient que des lignes `clé=valeur` filtrées par liste blanche ; les fins de journaux sont nettoyées des valeurs ressemblant à des jetons.

## Installer, mettre à jour, retirer

- `bin/vm-dashboard install [--repo DIR]` : écrit `~/.config/systemd/user/tdesk-vmdash-runner.service`, (re)démarre le runner, construit et démarre le conteneur (`compose.yml`). Le runner utilise les scripts de `DIR` (par défaut la copie où l'on lance la commande) : **l'installer depuis la copie principale `~/dev/twake-desktop`**, dont `.tdesk-out` contient les paquets à déployer. Prérequis : réseau `dev-hub_trusted` (`cd ~/dev/dev-hub && bin/dh reload`).
- `bin/vm-dashboard status` : état des deux parties, âge de l'état, dernières actions. `restart`, `uninstall [--purge]`.
- État : `~/.local/state/tdesk-vmdash/` (`status/` servi en lecture seule, `spool/`, `logs/` privé).
- Tests : `bin/test tools` (réservations + tests unitaires du tableau de bord ; serveur de test sur 127.0.0.1:8292) ; côté dev-hub, `test/e2e.sh` vérifie la redirection vers la connexion, la lecture seule et le refus des actions pour un non-administrateur, même avec un `Remote-User` forgé.
