# 039 — Linux : une seule instance de l'application, par notre propre socket

_Date : 2026-12-30 — Statut : **accepté** par Ben le 2027-01-01 (Q1 de `points/single-instance.md` : « ok, go ») ; chantier « single-instance », PR #57._

## Contexte

Sur la VM Ubuntu, l'application a tourné en deux exemplaires du 2026-12-24 au 2026-12-30 (deux icônes Twake dans la barre du haut) : le raccourci GNOME du lanceur (`--launcher`) a démarré une instance complète au lieu de passer la main à celle qui tournait.

Reproduit sur la VM : le verrou d'instance unique d'Electron (`app.requestSingleInstanceLock`, ProcessSingleton de Chromium) a deux défauts sous Linux :

- un nouveau lancement qui ne joint pas le socket de l'instance lancée vérifie le propriétaire du verrou par le nom de son exécutable, comparé à « chrome » : toujours faux pour `twake-desktop-ng`, donc il prend le verrou tout de suite, sans réessayer ;
- une instance qui se termine efface les fichiers `Singleton*` du dossier de données, même ceux d'une autre instance.

Après ça, l'instance restante n'a plus de verrou et chaque lancement en ajoute une. Le défaut est dans Electron, qu'on ne peut pas corriger de notre côté.

## Décision

Sous Linux, l'application n'utilise plus le verrou d'Electron mais son propre socket Unix (`app/src/main/instance.ts`) :

- un socket par dossier de données, dans `$XDG_RUNTIME_DIR` (privé à l'utilisateur, vidé à la déconnexion), sinon dans le dossier de données (0700) ;
- l'instance lancée l'écoute ; un nouveau lancement lui envoie sa ligne de commande (traitée comme l'événement `second-instance` d'Electron : lanceur, fichiers à ouvrir, Accueil), puis se termine avant toute initialisation et avant la relance X11 ;
- le socket est publié par `link(2)` : de deux lancements simultanés, un seul publie ;
- seul son propriétaire le retire (comparaison d'inode) ; un socket que personne n'écoute (plantage) est remplacé.

Windows (mutex, sans ce défaut) et macOS gardent le verrou d'Electron.

## Options écartées

- Garder le verrou d'Electron et accepter les doublons après une relance malheureuse.
- Ajouter notre socket en plus du verrou d'Electron : deux mécanismes à garder cohérents.
- Un socket abstrait Linux (sans fichier, disparaît avec le processus) : n'importe quel utilisateur du poste peut prendre le nom, recevoir les chemins de fichiers transmis et empêcher l'application de démarrer.

## Conséquences

- À revoir si Electron corrige son ProcessSingleton sous Linux (reconnaissance du processus, nettoyage réservé au propriétaire).
- Un lancement qui trouve une instance qui ne répond plus (10 s) abandonne au lieu d'en démarrer une seconde (journal `instance-forward-failed`).
