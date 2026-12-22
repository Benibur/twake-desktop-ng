# Parcours utilisateurs à tester dans la VM Ubuntu

_2026-12-15 — à faire par Ben dans la VM Ubuntu, avec la version empaquetée de Twake Desktop NG installée par
`apt` (canal « test »). Chaque parcours donne les étapes et le résultat attendu ; noter dans `journal.md` ce qui
diffère._

## Avant de commencer

| Quoi | Où |
|---|---|
| Écran de la VM | visionneuse web `https://ubuntu.tdesk.dev.sonadresse.com` (Authelia, groupe `tdesk`), ou RDP (`bin/vm rdp`) |
| Session Ubuntu | utilisateur `tdesk` (connexion automatique) ; mot de passe si l'écran est verrouillé : `bin/vm user-password` sur le serveur |
| Compte Twake | espace `ui` : `https://ui.cozy.tdesk.dev.sonadresse.com` ; mot de passe : `bin/stack passwords` sur le serveur (ligne `ui`) |
| Twake web | Firefox dans la VM, ou le Chrome partagé / le tunnel SOCKS depuis le PC (utile quand la VM est hors ligne) |

Aucun mot de passe n'est écrit ici. L'application est déjà connectée au compte `ui` (compte dans le trousseau
GNOME) et démarre avec la session : son icône (le logo Twake) est en haut à droite de l'écran.

Repères visuels :
- **icône Twake** dans la barre du haut : logo seul = à jour ; pastille bleue = synchronisation ; grise = hors
  ligne ou en pause ; orange = démarrage ; rouge = conflit ou erreur ;
- **emblèmes dans Fichiers** : nuage = en ligne seulement ; coche = sur cet appareil ; punaise = toujours
  conservé ; horloge = en attente d'envoi ; flèche = envoi en cours ; triangle = conflit.

---

## 1. Retrouver l'application (menu, fenêtre principale)

1. Cliquer sur l'icône Twake en haut à droite.
2. Lire le menu : ligne d'état (« ✓ Votre Drive est à jour ») et quota, puis **Ouvrir Twake**, **Synchronisation et activité**,
   **Rechercher…**, **Préférences**, **Répertoires synchronisés** ; plus bas « Activité récente ▸ », « Mettre en pause la
   synchronisation », **Ouvrir Twake web**, « Quitter Twake Desktop NG ».
3. Cliquer sur **Synchronisation et activité** (fenêtre principale : état, activité, préférences).
4. Fermer la fenêtre, puis la rouvrir de deux façons : par le menu, puis par la liste des applications
   (touche Super, taper « Twake », cliquer sur Twake Desktop NG).

**Attendu** : la fenêtre principale s'ouvre **au premier plan**, même si une autre fenêtre (Fichiers, Firefox)
avait le focus : logo et nom « Twake Desktop », adresse du compte, état, raccourcis (Préférences, Répertoires
synchronisés, Ouvrir Twake web, Mettre en pause), applications Twake de l'espace (Drive en premier), onglets
Activité récente / En attente / Conflits. Elle se rouvre toujours ; relancer l'application ne crée pas de seconde
icône mais ramène cette fenêtre.

## 2. Parcourir le Drive dans Fichiers

1. Menu Twake → **Répertoires synchronisés**.
2. Parcourir `Projets`, `Documents`, `Photos/2026`. Passer en vue liste (colonne « Twake »).

**Attendu** : Fichiers s'ouvre sur `~/Twake Drive` (aussi présent dans la barre latérale). Toute l'arborescence
du Drive est visible tout de suite, sans téléchargement ; les fichiers jamais ouverts ont l'emblème nuage,
`Projets/Lancement 2027` (préchargé à l'installation) a l'emblème punaise.

## 3. Ouvrir un fichier à la demande

1. Dans `Documents`, double-cliquer sur `Rapport annuel 2025.pdf` (emblème nuage).
2. Revenir dans Fichiers ; ouvrir le menu Twake → Activité récente.

**Attendu** : le PDF s'ouvre après un court téléchargement (pas de copie préalable de tout le Drive) ; son emblème
devient « sur cet appareil » (coche) ; il reste lisible ensuite même hors ligne, tant que le cache n'est pas
vidé.

## 4. Garder un dossier hors ligne (épingler)

1. Dans Fichiers, clic droit sur `Photos` → **Toujours conserver sur cet appareil**.
2. Attendre quelques secondes, puis ouvrir Préférences → **Hors ligne**.

**Attendu** : `Photos` et son contenu passent à l'emblème punaise (téléchargement en arrière-plan) ; dans les
Préférences, la case de `Photos` est cochée et l'état passe à « À jour » ; l'activité récente indique le
préchargement.

## 5. Libérer de l'espace

1. Clic droit sur `Documents/Rapport annuel 2025.pdf` (ouvert au parcours 3) → **Libérer de l'espace**.
2. Clic droit sur `Photos` → décocher « Toujours conserver sur cet appareil », puis **Libérer de l'espace**.
3. Préférences → **Cache et espace disque** : regarder la jauge, la liste des plus gros fichiers, essayer
   « Libérer » sur un fichier et le curseur de taille du cache.

**Attendu** : les fichiers repassent à l'emblème nuage, restent visibles et se rouvrent à la demande ; la place
occupée affichée dans les Préférences diminue.

## 6. Créer, renommer, supprimer… et le voir dans Twake web

1. Dans `~/Twake Drive`, créer un dossier `Essai Ben`, y copier une image (par exemple depuis `~/Images`), puis
   renommer l'image et créer un fichier texte vide.
2. Ouvrir **Ouvrir Twake web** (menu Twake) puis l'application Drive ; aller dans `Essai Ben`.
3. Dans Twake web, renommer le fichier texte et téléverser un autre fichier dans `Essai Ben`.
4. Revenir dans Fichiers ; enfin supprimer le dossier `Essai Ben` depuis Fichiers.

**Attendu** : chaque changement local apparaît dans Twake web en quelques secondes (après rafraîchissement de
la page) ; les changements faits dans Twake web apparaissent dans Fichiers sans action ; la suppression envoie le
dossier dans la corbeille de Twake Drive (récupérable). La fenêtre principale liste ces opérations dans
« Activité récente ».

## 7. Éditer un document Office en ligne (collaboratif)

1. Double-cliquer sur `Projets/Lancement 2027/Plan de lancement.docx` (ou clic droit → Ouvrir avec → Twake
   Desktop NG).
2. Taper quelques mots, Ctrl+S.
3. Ouvrir le même document dans Twake web (Drive → double-clic) dans Firefox ou depuis le PC.

**Attendu** : le document s'ouvre dans une fenêtre de Twake Desktop NG avec la pastille « Collaboratif » ; les
deux éditeurs voient les modifications de l'autre en direct ; la version enregistrée arrive dans le Drive et dans
`~/Twake Drive` sans double envoi.

## 8. Éditer hors ligne, puis revenir en ligne

1. Couper le réseau de la VM : dans la VM, menu système en haut à droite → Filaire → **Désactiver** (ou, sur le
   serveur, `bin/vm net ubuntu down`).
2. Regarder l'icône et le menu Twake.
3. Ouvrir `Projets/Lancement 2027/Budget 2027.xlsx` (dossier conservé hors ligne), modifier une cellule, Ctrl+S.
4. Rétablir le réseau (Filaire → Activer, ou `bin/vm net ubuntu up`).

**Attendu** : l'état passe à « Hors ligne » (pastille grise) ; le classeur s'ouvre dans l'éditeur local
(bandeau hors ligne), l'enregistrement est écrit dans le Drive local (emblème « en attente ») ; au retour du réseau
le service envoie la version (emblème coche), l'éditeur repasse en collaboratif, Twake web montre la modification.
Un fichier jamais ouvert (nuage) n'est pas lisible hors ligne : message clair, pas de blocage de Fichiers.

> Couper le réseau par `bin/vm net` coupe aussi le SSH vers la VM (donc les contrôles des agents) ; la visionneuse
> web, qui passe par QEMU, reste affichée. Pensez à rétablir le réseau à la fin.

## 9. Conflit

1. Couper le réseau de la VM (parcours 8).
2. Dans la VM, modifier `Projets/Lancement 2027/Notes atelier.md` avec l'Éditeur de texte et enregistrer.
3. Depuis le PC (Chrome partagé ou tunnel), dans Twake web, téléverser dans le même dossier un autre fichier
   nommé `Notes atelier.md` et choisir de **remplacer** l'existant (ou modifier `Plan de lancement.docx` dans
   OnlyOffice en ligne après l'avoir modifié hors ligne dans la VM).
4. Rétablir le réseau de la VM.

**Attendu** : notification « Conflit sur « Notes atelier.md » », icône à pastille rouge, menu « Résoudre 1
conflit… » ; la fenêtre de conflit montre les deux versions (heures, tailles) et propose « Garder les deux »,
« Garder la mienne », « Garder celle du serveur » ; aucune donnée n'est perdue (« Garder les deux » crée une copie
nommée « … (conflit …) »). Pour un document Office édité dans l'éditeur intégré, c'est l'éditeur qui crée la
copie de conflit et propose d'ouvrir la version collaborative.

## 10. Préférences

1. Menu Twake → **Préférences**.
2. Parcourir **Hors ligne** (dossiers préchargés, filtre), **Cache et espace disque**, **Réseau**, **Compte**
   (espace `ui`, nom de l'appareil, trousseau), **Avancé** (version, canal de mise à jour « test », journaux).

**Attendu** : la fenêtre s'ouvre au premier plan ; les valeurs correspondent à l'état réel (dossiers épinglés,
taille du cache) ; « Ouvrir le dossier des journaux » ouvre Fichiers. Ne pas cliquer « Déconnecter… » sauf pour
tester la déconnexion (il faudra refaire l'assistant avec le compte `ui`).

## 11. Pause et reprise

1. Menu Twake → **Mettre en pause la synchronisation**.
2. Créer un fichier dans `~/Twake Drive` ; regarder son emblème et l'onglet « En attente » de la fenêtre
   principale.
3. Menu Twake → **Reprendre la synchronisation**.

**Attendu** : en pause, l'état est « Synchronisation en pause » (pastille grise), le fichier reste en attente et
n'apparaît pas dans Twake web ; à la reprise il est envoyé en quelques secondes.

## 12. Redémarrage de la session

1. Fermer la session Ubuntu (ou redémarrer la VM depuis son menu système) puis se reconnecter.

**Attendu** : Twake Desktop NG démarre seul, sans ouvrir de fenêtre (icône dans la barre du haut), `~/Twake
Drive` est monté, le compte est toujours connecté (rien à ressaisir).
