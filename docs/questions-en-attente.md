# Questions et points à valider (liste tenue à jour)

_Mise à jour : 2026-12-15, après les retours de Ben. Pour chaque point : ma recommandation entre
parenthèses ; répondre « ok » la valide. Les développements reprennent quand tout est répondu._

## Tranché par Ben le 2026-12-15 (second passage)

- **PWA** : 1.1 cookie de session web gardé dans la session partagée des fenêtres d'applications (ok) ;
  1.2 fenêtre Drive **en lecture seule hors ligne** dans un premier temps (ok) ; 1.3 ADR 018 acceptée.
- **Synchro** : 2.1 gzip, 2.2 heure locale, 2.3 et 2.4 masquer, 2.5 réseau interne Docker, 2.7 cache noyau 5 s :
  ok. 2.6 et 2.8 : sous réserve des explications ci-dessous.
- **Compte** : 3.1 à 3.4 ok (ADR 023 acceptée).
- **Paquets, Windows** : 5.1 à 5.8 ok (ADR 024 acceptée).
- **6.1 API des sessions OnlyOffice** : ne pas l'adresser à l'équipe cozy-stack ; on la développera ensemble et
  on proposera une contribution.
- **6.2 Déplacement vers le drive partagé d'une autre instance** : pas de signalement, mais une **contribution** :
  lors du déplacement dans Drive web, une fenêtre de dialogue prévient que les membres du partage auront accès au
  document et propose de transmettre ou non l'historique du document.

## Restent à trancher

### A. Cycle de vie (ADR 004)
- **A.1 « Quitter » dans le menu de l'icône** : aujourd'hui il ferme l'interface ; le service de synchro continue
  (le dossier Twake Drive reste disponible dans l'explorateur). L'arrêter ferait disparaître le dossier de
  l'explorateur. (garder ce comportement, et le dire dans le menu : « Quitter (la synchronisation continue) » ;
  l'arrêt de la synchro reste « Suspendre » ou la déconnexion)
- **A.2 Anomalie trouvée** : sous Linux **sans session systemd utilisateur** (rare : conteneurs, certaines
  sessions distantes), relancer l'application relance le service. À corriger. (oui)

### B. OnlyOffice (ADR 007, 016)
- **B.1 Vocabulaire** : remplacer « montage » par « dossier Twake Drive » dans les documents. (oui)
- **B.2 Bascule sans faux conflit** : la règle « une version de notre propre lignée n'est pas un conflit » est déjà
  appliquée (voir l'explication) ; la rendre exacte grâce à l'API des sessions (6.1). (oui)
- **B.3 Verrou d'édition (4.1)** dans le service de synchro. (oui)
- **B.4 Documents édités récemment (4.2, reformulé)** : quand le serveur OnlyOffice enregistre une nouvelle
  version d'un document que l'utilisateur vient d'éditer **et qui était dans le cache**, le service télécharge
  cette nouvelle version au lieu de laisser une version périmée. Rien ne change pour les autres fichiers (règle
  normale du cache). (oui)
- **B.5 Compiler x2t nous-mêmes (4.3)**. (oui)

### C. Synchro (2.6, 2.8, ADR 019 à 022)
- **C.1 Dossier « Récupérés »** envoyé sur le serveur. (oui)
- **C.2 Déplacement entre instances depuis le poste** : dans l'explorateur, aucune fenêtre de dialogue n'est
  possible (un glisser-déposer est un simple renommage). En attendant la contribution 6.2 : faire le
  déplacement et afficher une **notification** (« déplacé dans le drive d'Alice : les membres y ont accès,
  l'historique n'a pas suivi »). Quand la plateforme saura transmettre l'historique : le transmettre par
  défaut ? (notification maintenant ; historique transmis par défaut ensuite)
- **C.3 Valider les ADR 019 à 022** après les explications. (oui)

### D. Documentation
- **D.1 Page « Accès et outils »** sur le site de documentation : VM (adresses des visionneuses, SSH, RDP),
  instances de test, commandes utiles. Le dépôt est public : **pas de mot de passe dans la page**, seulement la
  commande qui l'affiche (`bin/stack passwords`, `bin/vm user-password`…). Variante : une page privée servie
  depuis `~/.config/tdesk` derrière Authelia, jamais dans le dépôt. (page publique sans mots de passe ; je te
  donne les mots de passe à la demande)

### E. ADR et décisions encore « proposées », appliquées depuis
- **002** VFS par plateforme (Cloud Files sous Windows, File Provider sous macOS, FUSE sous Linux).
- **004** après A.1.
- **007** après les explications (texte corrigé).
- **008** VM QEMU/KVM en conteneurs rootless ; **009** stack de test publiée sous `*.cozy.tdesk` ;
  **010** affichage déporté (RDP, visionneuses web) ; **011** macOS (reporté, statut « reporté ») ;
  **012** build, CI, signature reportée, distribution par builds/updates.tdesk.
- **014** Windows par `windows-rs` et compilation croisée GNU, après les explications.
- **A1 à A8** (première nuit) : VM depuis les images cloud, Windows par dockur, RDP GNOME en connexion à
  distance, ports 8230-8236, copie sur écriture btrfs désactivée sur les disques de VM, jeux `sharing` et
  `large` faits plus tard (faits depuis), squelette de CI, drapeaux Office posés à chaque remise à zéro.

(toutes acceptées)
