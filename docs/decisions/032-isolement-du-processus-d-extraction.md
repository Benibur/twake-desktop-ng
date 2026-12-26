# 032 — Isolement du processus d'extraction de l'index plein texte

_Date : 2026-12-23 — Statut : **proposé, en attente de la relecture de Ben** (PR de sécurité : fusionnée seulement après sa relecture, `organisation.md` § 1). Chantier `index-plein-texte`, question Q4 de `points/index-plein-texte.md`, exigence S2 de `specs/index-plein-texte.md`._

## Contexte

Pour indexer un PDF ou un document Office, le service décode le fichier avec du code complexe écrit par d'autres (`pdf-extract` puis MuPDF (ADR 036), `zip`, `quick-xml`, `mailparse`…). Une partie des fichiers du Drive ne vient pas de l'utilisateur (pièce jointe, dépôt dans un dossier partagé) : un fichier fabriqué exprès peut exploiter un bogue de ce code. L'étape 1 (ADR 028, PR #5) faisait déjà la lecture dans un processus fils borné (mémoire, temps processeur, aucune écriture de fichier, tué avec le service) : un fichier piégé ne pouvait ni bloquer ni faire planter le service. Il manquait de couper ce fils du **réseau**, pour qu'au pire cas (exécution de code de l'attaquant) il ne puisse rien envoyer, et de l'empêcher de lire les autres fichiers ou de passer par le service, qui lui a le réseau.

Point relevé en cours de route : sur Debian et Fedora, `kernel.yama.ptrace_scope` vaut 0 par défaut (vérifié sur le serveur, Debian 13) : un processus peut alors lire et écrire la mémoire d'un autre processus du même utilisateur, par `ptrace` ou `/proc/<pid>/mem`. Couper seulement les sockets du fils laisserait donc un détour : piloter le service.

## Décision

- **Le fils n'ouvre plus aucun fichier** : le service ouvre le fichier (fichier ordinaire seulement, taille vérifiée, jamais bloquant) et le lui passe comme **entrée standard** ; le fils lit au plus 100 Mo (50 Mo jusqu'au 2026-12-26), extrait, écrit le texte sur sa sortie. Le protocole est le même sur tous les systèmes.
- **Linux** :
  - Filtre **seccomp** installé par le service entre `fork` et `exec` (le fils ne tourne jamais sans) : `socket`, `socketpair`, `connect`, `bind`, `listen`, `accept`, `sendto`, `sendmsg`… refusés ; `io_uring` refusé (il sait ouvrir des sockets sans passer par l'appel `socket`) ; `ptrace`, `process_vm_readv/writev`, `pidfd_getfd` refusés (pas de pilotage du service) ; aucun nouveau processus (`fork`, `vfork`, `clone` sans `CLONE_THREAD` ; `clone3` répond « non disponible » pour que la bibliothèque C se replie sur `clone`), pour qu'un petit-fils n'échappe pas au délai ; autre architecture (appels 32 bits) et ABI x32 : processus tué. Si le filtre ne peut pas être installé, il n'y a pas d'extraction (l'erreur est visible dans `search.status`, rien n'est marqué en échec).
  - **Landlock** appliqué par le fils à lui-même avant de lire quoi que ce soit, **sans aucune règle** : il ne peut plus ouvrir, lire, écrire ni exécuter aucun fichier (ce qui ferme aussi `/proc/<service>/mem`), TCP refusé aussi par le noyau (ABI 4+), signaux et sockets abstraites hors de lui refusés (ABI 6+). Landlock est pris s'il existe (Ubuntu 22.04+, Debian 12+, Fedora) ; sans lui, le filtre seccomp suffit à couper le réseau.
  - Restent : limites de ressources (1 Gio de mémoire, temps processeur, aucune écriture, 32 descripteurs, pas de core), `no_new_privs`, priorité minimale, descripteurs hérités fermés à l'`exec`, tué avec le service.
- **Windows** : le fils est lancé dans un **AppContainer sans aucune capacité** (profil `TwakeDesktopNG.Extractor`, créé à la première utilisation) : ni Internet, ni réseau privé, ni boucle locale, ni accès aux fichiers de l'utilisateur ; il n'hérite que de trois poignées (le fichier en entrée, ses deux sorties). Le conteneur reçoit seulement le droit de lire et d'exécuter le programme lui-même. Il tourne dans un **objet job** : 1 Gio de mémoire, temps processeur, un seul processus, aucune interface, tué quand le service ferme le job (fin d'extraction, délai dépassé ou service arrêté).
- **Autres systèmes** (macOS, reporté par l'ADR 011) : pas d'isolement réseau, donc pas d'extraction des formats compliqués (le texte brut reste indexé) ; à faire avec le portage macOS (`sandbox_init` ou équivalent).
- `search.status` dit ce qui confine le fils (`sandbox` : `network`, `filesystem`, `mechanisms`, par exemple `["rlimits", "seccomp", "landlock-6"]`).

## Pourquoi pas…

- **Un espace de noms réseau vide** (`unshare(CLONE_NEWUSER | CLONE_NEWNET)`) : refusé ou bridé par AppArmor sur Ubuntu 24.04+ (espaces de noms utilisateur non privilégiés restreints), désactivable sur Debian ; seccomp marche partout sans privilège.
- **Une liste blanche seccomp** (n'autoriser que les appels nécessaires) : plus stricte, mais fragile (la bibliothèque C et les versions du noyau changent les appels utilisés) ; la liste noire vise ce qui permet de sortir (réseau, autres processus) et Landlock ferme le système de fichiers.
- **Une crate** (`seccompiler`, `landlock`) : le programme seccomp fait une vingtaine d'instructions et Landlock trois appels ; écrits à la main, ils restent lisibles en relecture et sont testés (évaluateur du filtre, sondes).
- **Windows : jeton restreint ou niveau d'intégrité bas** : ne coupent pas le réseau ; une règle de pare-feu demande les droits d'administrateur, or l'installation est par utilisateur.

## Vérification

- Test « sonde » (`core/crates/twake-index/tests/sandbox.rs`) : le binaire de test se relance lui-même dans le bac à sable et essaie tout ; le service vérifie d'abord qu'il atteint lui-même Internet (témoin), puis que le fils ne le peut pas. Linux (serveur, Debian 13, Landlock ABI 6) : TCP vers la boucle locale et vers Internet, UDP, socket Unix, lecture d'un fichier, `/proc/<service>/mem`, `ptrace`, `io_uring`, lancement d'un processus : tous refusés ; contenu bien lu sur l'entrée standard. Windows 11 (VM) : TCP local et Internet, requête DNS (UDP) et lecture d'un fichier refusés ; entrée standard lue. Délai (fils tué à 2 s) et mémoire (4 Gio demandés : fils arrêté) vérifiés sur les deux.
- Vrais formats dans le confinement, par le vrai binaire `twake-sync` : PDF et docx extraits (`fulltext.rs`), et toutes les suites du cœur.
- CI : la sonde tourne sur Linux (`rust`) et sur le runner Windows (`windows-packages`).

## Conséquences

- Un fichier n'est plus lu par le fils mais par le service (ouverture et taille seulement) : coût nul, et un tube nommé ou un fichier spécial n'est jamais lu.
- Sous Windows, le service modifie la liste d'accès de son propre exécutable (ajout du conteneur en lecture et exécution) au premier usage ; le profil AppContainer reste dans le profil de l'utilisateur ; le désinstallateur le retire (`DeleteAppContainerProfile`, `app/packaging/windows/installer.nsh`, 2026-12-24).
- Branché dans le service Windows (`twake-vfs`) à l'étape 2 du chantier (2026-12-23), tel quel ; vérifié dans la VM par le scénario `search` de `app/tests/e2e/vm-windows.mjs` (2026-12-24).
