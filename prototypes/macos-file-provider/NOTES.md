# Prototype « File Provider macOS » (lot 10) — notes

_2026-12-24, essai sur un Mac Apple Silicon (macOS 27.2.1, Xcode 27.2). Code jetable en anglais, notes en français._

## 1. Résultat en bref

**Le portage est faisable.** `twake-core`, embarqué par UniFFI dans une extension File Provider « répliquée », fonctionne
dans le Finder : lecture à la demande, écriture, éviction, épinglage, hors ligne, deux comptes. L'essai se fait contre un
**faux serveur local** (100 002 éléments), **jamais contre un vrai serveur Twake**.

Deux variantes ont passé la même série : signature locale (`adhoc`, sans compte Apple) et certificat « Apple Development »
(`dev`, conteneur partagé entre l'application et l'extension, sans profil de provisionnement). Durées relevées avec une seule
variante à la fois, sur un Mac chargé (charge de 20 à 55) : elles sont plutôt pessimistes. Les deux variantes lancées
ensemble passent aussi, plus lentement : elles partagent le même service de macOS, `fileproviderd`.

| Vérification | Résultat |
|---|---|
| Première synchro de 100 002 éléments, dans l'extension | 1,5 à 2,8 s |
| Mémoire de l'extension | 4 à 9 Mo, 19 Mo au plus haut ; macOS n'impose aucune limite |
| Changement du serveur visible, petit dossier | 0,04 à 0,4 s |
| Premier affichage d'un dossier de 10 000 fichiers | 17 à 23 s (30 s avec les deux variantes ensemble), liste exacte, accents conservés |
| Changement du serveur juste après ce premier affichage | attend 60 à 75 s (§ 4, point 4) ; 85 à 107 s avec les deux variantes ensemble |
| 1 000 changements du serveur dans ce dossier (900 renommages, 100 suppressions) | 80 ms dans l'extension, visibles après 14 à 17 s (19 à 33 s avec les deux variantes ensemble) |
| Ouverture d'un petit fichier à la demande | 0,6 à 4 s, dont 3 à 20 ms dans l'extension ; immédiat ensuite |
| Fichier de 300 Mo | 4 à 5 s |
| Téléchargements non demandés | aucun |
| Éviction, puis réouverture | 1,7 à 1,8 s, puis 2,4 à 3,5 s |
| Création, modification, enregistrement par fichier temporaire, renommage, déplacement, dossier | sur le serveur en 0,1 à 0,6 s, identité du fichier conservée |
| Suppression | dans la corbeille du serveur en 1,8 s |
| Fichier épinglé (`downloadEagerlyAndKeepDownloaded`) | téléchargé tout seul, éviction refusée (-2008) ; macOS choisit le moment (6 à 55 s) |
| Hors ligne | fichier déjà téléchargé lisible ; fichier absent : erreur en moins d'une seconde ; création acceptée, envoyée 0,1 s après le retour du réseau |
| Deux comptes côte à côte | oui, avec deux noms affichés différents |
| Application ↔ extension par XPC | 0,2 à 0,4 s s'il faut lancer l'extension, 2 à 7 ms ensuite |
| Application ↔ extension par socket Unix, conteneur partagé (`dev`) | moins de 1 ms |

## 2. Contenu

- `bridge/` : crate `twake-fpcore`, `twake-core` exposé à Swift par UniFFI (ouvrir, synchroniser, lister, changements par
  pages, créer, écrire, renommer, mettre à la corbeille, renvoyer, télécharger). Identifiant File Provider = inode de la base.
- `Ext.swift` : l'extension (`NSFileProviderReplicatedExtension`), son service XPC et son socket Unix.
- `host/main.swift` : l'application hôte, qui déclare le compte puis exerce le vrai dossier de `~/Library/CloudStorage`.
- `fakeserver.py` : faux serveur (flux de changements, téléchargements, écritures, changements et coupures à la demande).
- `build.sh`, `run.sh`, `uninstall.sh` : construire et installer, lancer une commande, tout retirer.

## 3. Relancer l'essai

```bash
./build.sh adhoc                       # installe ~/Applications/Twake Spike adhoc.app
python3 fakeserver.py 18765 &
./run.sh adhoc add                     # puis activer l'extension, une seule fois :
                                       # Réglages Système > Général > Ouverture et extensions > Extensions > Fournisseur de fichiers
./run.sh adhoc quick                   # un petit dossier : lister, changements du serveur, ouvrir des fichiers
./run.sh adhoc all 600                 # toute la série, environ 3 minutes
./uninstall.sh adhoc                   # efface les données, les comptes et l'application
```

Variante `dev` : `SIGN_ID=<identité codesign> TEAM=<identifiant d'équipe> ./build.sh dev`, et le port 18766.
Une seconde série sur le même compte demande un serveur relancé et un compte neuf (`N=7 ./run.sh …`, ports 18775 et 18776).

Ne pas lire `~/Library/CloudStorage/TwakeSpike*` depuis un terminal : macOS demande alors un accès au nom du terminal, et la
commande reste bloquée jusqu'à la réponse. `run.sh` passe par l'application de test pour cette raison.

## 4. Ce que l'essai impose à la conception

1. **L'écoute du serveur ne peut pas vivre dans l'extension.** macOS la met au repos 5 à 8 s après la dernière demande et
   termine son processus environ 20 s après. Un composant qui reste en vie (l'application, ou un service placé dans son
   paquet) doit écouter le serveur et appeler `signalEnumerator(for: .workingSet)`.
2. **Les suppressions doivent être enregistrées dans la base.** `Store::gone` (`twake-core/src/store.rs`) les garde en mémoire :
   si l'extension s'arrête entre la synchro et la lecture des changements, macOS ne les apprend jamais (0 suppression
   signalée sur 100 dans l'essai fait exprès).
3. **Un verrou entre processus autour de `pull`.** Plusieurs processus de l'extension ont servi le même compte en même temps,
   et deux ont synchronisé en double, juste après l'ajout d'un second compte. Cela ne s'est pas reproduit ensuite.
4. **Les très gros dossiers restent lents la première fois.** macOS enregistre leurs entrées une à une (environ 140 par seconde
   ici) et fait attendre les changements du serveur pendant ce temps. Les autres comptes ralentissent aussi (11 s pour lister
   un petit dossier). Le coût est du côté de macOS : le seuil « changement visible en moins de 2 s » ne peut pas être tenu à
   ce moment-là.
5. **L'accueil doit guider l'utilisateur vers le réglage** qui active l'extension. `NSFileProviderDomain.userEnabled` dit si
   c'est fait. L'accord vaut pour tous les comptes et survit à une réinstallation.
6. **Noms.** macOS donne les noms en Unicode décomposé : passer par `twake_core::names::nfc`, comme sous Linux. Deux noms qui
   ne diffèrent que par la casse s'affichent « CASSE.txt » et « casse 2.txt » sur le Mac, sans rien changer sur le serveur.
7. **Détails qui bloquent si on les oublie** : une page de liste est demandée sur un nouvel énumérateur (elle doit se suffire à
   elle-même) ; appeler `signalErrorResolved(.serverUnreachable)` au retour du réseau (sinon l'envoi attend environ 40 s) ;
   réessayer `add` juste après l'installation (-2001 pendant quelques secondes) ; un nom affiché différent par compte
   (sinon `NSCocoaErrorDomain` 516) ; ne pas remplacer l'application pendant que macOS enregistre un gros dossier
   (`fileproviderd` a redémarré deux fois ainsi, sans perte).
8. **À revérifier avec la vraie application** : chaque lancement de l'application de test a fait recharger l'extension par
   macOS, et une lecture en cours à ce moment-là a échoué (erreurs POSIX 60 et 89), les suivantes tardant jusqu'à 30 s.

Sur la signature, l'essai donne raison à `docs/guides/portage-macos.md` § 4 (la signature locale suffit pour développer) ;
`docs/environnement/environnement-de-test.md` § 6.2 dit l'inverse et sera à corriger.

## 5. Pas encore vérifié

Un vrai serveur Twake ; les jetons dans le Trousseau (`twake-core/src/secrets.rs` n'a pas de magasin macOS) ; la notarisation et
l'installation sur un autre Mac ; Intel ; macOS 13 à 26 ; les drives partagés ; les conflits.

## 6. Construction

`twake-core` compile sans modification. `rustc` 1.97.1 échoue en mode release quand la bibliothèque vise macOS 13
(rust-lang/rust#157750) : d'où `strip = "none"` dans `bridge/Cargo.toml`.
