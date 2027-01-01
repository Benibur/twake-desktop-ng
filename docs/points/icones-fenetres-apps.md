# Point d'étape — chantier « icones-fenetres-apps »

_Fichier de décisions entre Ben et la session du chantier « icones-fenetres-apps » (créé le 2026-12-30). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : `d94354d1-0284-44c9-852d-f0d895e17edd`_

## Objet du chantier

- Chaque fenêtre d'application Twake (Drive, Accueil, Paramètres, Contacts…) montre l'icône de **son application** (celle que l'espace Twake publie, `GET /apps/` → `links.icon`), et non toujours l'icône Twake : barre de titre, barre des tâches, dock, Alt+Tab, sous Windows et Linux ; macOS : voir Q3.
- Fenêtres de l'éditeur Office : icône du type de document (Q1).
- Les fenêtres propres à Twake Desktop NG (fenêtre principale, préférences, assistant, lanceur) gardent l'icône Twake.

## État

- Commun : l'icône de l'application (SVG le plus souvent, qu'Electron ne sait pas lire) est dessinée une fois dans une fenêtre cachée, gardée en PNG et en .ico sous `<dossier du compte>/icons/` (nommée d'après une empreinte de la source : une nouvelle icône remplace l'ancienne ; disponible hors ligne), puis posée sur la fenêtre (`app/src/main/app-icons.ts`).
- Windows : chaque application avait déjà son propre groupe dans la barre des tâches (AppUserModelID par application) ; il prend maintenant l'icône de l'application, et la commande de relance `twake-desktop-ng --app=<slug> [--account=<id>]` (nouvelle option) : une application épinglée garde son icône et rouvre sa fenêtre. Essayé le 2026-12-31 sur la VM Windows (installateur de la CI, 26.1231.1720) : fenêtre Twake Drive avec son icône dans la barre de titre et la barre des tâches, document texte sous son icône « W ». L'épinglage n'est pas essayé.
  - ![Windows 11 : Twake Drive et un document texte, chacun avec son icône dans la barre des tâches](images/icones-fenetres-apps-20261231-185100.png)
  - Les vérifications automatiques `apps` de la VM Windows ont échoué sur la partie hors ligne : la VM manque de mémoire (381 Mo libres sur 8 Go, 15 `powershell.exe` restés ouverts), PowerShell plante (`OutOfMemoryException`), donc les coupures réseau aussi. Rien à voir avec ce chantier ; un redémarrage de la VM (bouton du tableau de bord ou `bin/vm-windows`) la remettrait d'aplomb, je ne l'ai pas fait.
- Linux : l'icône de fenêtre seule ne suffit pas sous GNOME (Ubuntu) : il regroupe les fenêtres par classe X11 et montre l'icône de l'entrée de bureau correspondante. Chaque fenêtre d'application reçoit donc sa propre classe (`app.twake.desktop.ng[.<compte>].<slug>`, posée par un petit script Python fourni) et une entrée de bureau cachée dans `~/.local/share/applications/` (nom, icône, commande `--app`), retirée avec le compte (`app/src/main/window-class.ts`). Essai à la main sur la VM Ubuntu (GNOME 46) : la fenêtre passe sous l'icône de son entrée dans le dock ; une entrée toute neuve est prise en compte d'elle-même en quelques secondes.
- Paquet deb de la branche installé sur la VM Ubuntu (GNOME 46, sans publication) : fenêtres Twake Drive et Paramètres chacune sous sa propre icône dans le dock, à côté de Twake Desktop NG.
  - ![Dock d'Ubuntu : Paramètres et Twake Drive avec leurs icônes](images/icones-fenetres-apps-20261230-083600.png)
- Éditeur Office (Q1, Q4) : chaque fenêtre de document prend l'icône de son type, celles de Twake Drive (`@linagora/twake-icons` : texte bleu, tableur vert, présentation orange), rendues en SVG à la construction (`dist/main/office-icons.json`) puis dessinées comme celles des applications, avec un groupe par type dans le dock et la barre des tâches (classe X11 / AppUserModelID `app.twake.desktop.ng.office-docx|xlsx|pptx`). Vérifié par `bin/e2e office` (scénarios `assets,offline` : docx, xlsx, pptx, icône et classe).
- 2026-12-31, ton retour « sur Ubuntu Drive, un document et Accueil ont la même icône » : la VM tournait alors une version de `main` (26.1230.916, installée après mon essai), sans ce chantier. Avec la branche, deux défauts trouvés et corrigés : le document restait groupé avec Twake Desktop NG (Q4), et GNOME ne regarde pas toujours de nouveau une fenêtre déjà ouverte quand son entrée de bureau apparaît (le document restait dans le groupe Drive) : l'application repose la classe quelques secondes après avoir écrit une entrée neuve. Accueil a bien l'icône que l'espace publie pour lui, qui est la marque Twake (Q5).
  - ![Dock d'Ubuntu le 2026-12-31 : Twake Drive, Accueil et un document texte, chacun avec son icône](images/icones-fenetres-apps-20261231-183300.png)
- VM Ubuntu : paquet de la branche installé (26.1231.1727), à garder pour ton essai ; un « déployer la dernière version » du tableau de bord le remplace par `main`.
- Tests : unitaires (`tests/unit/app-icons.test.ts`) ; e2e `bin/e2e apps` (scénario `online` : icône de l'application posée, fichiers gardés, classe X11 et entrée de bureau vérifiées par `xprop`).

## Fenêtres concernées

- **Q4** `🟢 appliquée` — **Un groupe par type de document.** Après ton retour du 2026-12-31 : groupés avec Twake Desktop NG (Q1), les documents gardaient l'icône Twake dans le dock et Alt+Tab de GNOME (et dans le groupe de la barre des tâches sous Windows). J'ai donc donné à chaque type (texte, tableur, présentation) son propre groupe, avec son icône : tous les documents texte ensemble, tous les tableurs ensemble, etc. Déjà dans la branche.
  - *Recommandation* : garder ainsi (un groupe par type, pas un par document).
  - <u>**Réponse**</u> : ok
  - _Appliquée : un groupe par type, déjà dans la branche._
- **Q5** `🟢 appliquée` — **Icône d'Accueil identique à celle de Twake Desktop NG.** L'application Accueil (`home`) de l'espace a pour icône la marque Twake, la même que Twake Desktop NG : dans le dock, Accueil et la fenêtre principale de Twake Desktop NG (état de la synchro, préférences) se ressemblent. Options : a) garder l'icône de l'espace ; b) pour la seule fenêtre Accueil, une icône propre (marque Twake avec une petite maison, dessinée par nous).
  - *Recommandation* : a) : Accueil est « Twake » pour l'utilisateur (P37), et la fenêtre principale de Twake Desktop NG est rarement ouverte ; b) si la confusion te gêne à l'usage.
  - <u>**Réponse**</u> : ok pour a)
  - _Appliquée : Accueil garde l'icône publiée par l'espace (rien à changer)._
- **Q1** `🟢 appliquée` — **Fenêtres de l'éditeur Office.** Les documents ouverts dans l'éditeur intégré (docx, xlsx, pptx) ont aussi leur fenêtre, qui montre aujourd'hui l'icône Twake. Options : a) garder l'icône Twake ; b) l'icône de Twake Drive (l'éditeur est celui de Drive) ; c) une icône par type de document (texte bleu, tableur vert, présentation orange, comme les icônes de fichiers de Drive), et sous Windows / Linux un groupe par type dans la barre des tâches.
  - *Recommandation* : c) icône par type, sans groupe séparé (les documents restent groupés ensemble) : on reconnaît d'un coup d'œil le tableur du texte ; à faire dans ce chantier si tu es d'accord.
  - <u>**Réponse**</u> : ok
  - _Appliquée : icône du type de document sur chaque fenêtre de l'éditeur (voir « État »)._

## Linux

- **Q2** `🟢 appliquée` — **Entrées de bureau des applications : cachées ou visibles ?** Pour que GNOME montre l'icône de chaque application, Twake Desktop NG écrit une entrée de bureau par application ouverte (`~/.local/share/applications/app.twake.desktop.ng.drive.desktop`…). Elles sont cachées (`NoDisplay=true`) : rien n'apparaît dans la grille des applications, mais on peut quand même « épingler au dock » une fenêtre ouverte, et l'icône épinglée rouvre l'application. Visibles, « Twake Drive », « Accueil »… apparaîtraient dans la grille et la recherche de GNOME comme des applications à part (c'est l'épinglage prévu dans `architecture/applications-pwa.md` § 3.3).
  - *Recommandation* : cachées pour l'instant ; les rendre visibles relève de l'épinglage des applications, à décider à part (choix par application dans le lanceur).
  - <u>**Réponse**</u> : ok
  - _Appliquée : entrées cachées (`NoDisplay=true`), comme livré._

## macOS

- **Q3** `🟢 appliquée` — **macOS.** Le Dock n'a qu'une icône par programme (Twake Desktop NG) et les fenêtres macOS n'ont pas d'icône propre : l'icône par fenêtre n'y a pas de sens. Seule voie : un petit bundle `.app` par application (comme Chrome pour ses applications web), lourd, et macOS est reporté (ADR 011).
  - *Recommandation* : rien sous macOS dans ce chantier ; noté pour le chantier macOS.
  - <u>**Réponse**</u> : ok
  - _Appliquée : noté dans `todo.md` (rubrique macOS)._
