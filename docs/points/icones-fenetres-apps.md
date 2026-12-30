# Point d'étape — chantier « icones-fenetres-apps »

_Fichier de décisions entre Ben et la session du chantier « icones-fenetres-apps » (créé le 2026-12-30). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : `d94354d1-0284-44c9-852d-f0d895e17edd`_

## Objet du chantier

- Chaque fenêtre d'application Twake (Drive, Accueil, Paramètres, Contacts…) montre l'icône de **son application** (celle que l'espace Twake publie, `GET /apps/` → `links.icon`), et non toujours l'icône Twake : barre de titre, barre des tâches, dock, Alt+Tab, sous Windows et Linux ; macOS : voir Q3.
- Fenêtres de l'éditeur Office : icône du type de document (Q1).
- Les fenêtres propres à Twake Desktop NG (fenêtre principale, préférences, assistant, lanceur) gardent l'icône Twake.

## État

- Commun : l'icône de l'application (SVG le plus souvent, qu'Electron ne sait pas lire) est dessinée une fois dans une fenêtre cachée, gardée en PNG et en .ico sous `<dossier du compte>/icons/` (nommée d'après une empreinte de la source : une nouvelle icône remplace l'ancienne ; disponible hors ligne), puis posée sur la fenêtre (`app/src/main/app-icons.ts`).
- Windows : chaque application avait déjà son propre groupe dans la barre des tâches (AppUserModelID par application) ; il prend maintenant l'icône de l'application, et la commande de relance `twake-desktop-ng --app=<slug> [--account=<id>]` (nouvelle option) : une application épinglée garde son icône et rouvre sa fenêtre. Pas encore essayé sur la VM Windows.
- Linux : l'icône de fenêtre seule ne suffit pas sous GNOME (Ubuntu) : il regroupe les fenêtres par classe X11 et montre l'icône de l'entrée de bureau correspondante. Chaque fenêtre d'application reçoit donc sa propre classe (`app.twake.desktop.ng[.<compte>].<slug>`, posée par un petit script Python fourni) et une entrée de bureau cachée dans `~/.local/share/applications/` (nom, icône, commande `--app`), retirée avec le compte (`app/src/main/window-class.ts`). Essai à la main sur la VM Ubuntu (GNOME 46) : la fenêtre passe sous l'icône de son entrée dans le dock ; une entrée toute neuve est prise en compte d'elle-même en quelques secondes.
- Paquet deb de la branche installé sur la VM Ubuntu (GNOME 46, sans publication) : fenêtres Twake Drive et Paramètres chacune sous sa propre icône dans le dock, à côté de Twake Desktop NG.
  - ![Dock d'Ubuntu : Paramètres et Twake Drive avec leurs icônes](images/icones-fenetres-apps-20261230-083600.png)
- Éditeur Office (Q1) : chaque fenêtre de document prend l'icône de son type, celles de Twake Drive (`@linagora/twake-icons` : texte bleu, tableur vert, présentation orange), rendues en SVG à la construction (`dist/main/office-icons.json`) puis dessinées comme celles des applications ; les documents restent groupés avec Twake Desktop NG (donc, sous GNOME, l'icône se voit dans la fenêtre et Alt+Tab des autres bureaux, pas dans le dock). Vérifié par `bin/e2e office` (scénario `offline`, docx, xlsx, pptx).
- Tests : unitaires (`tests/unit/app-icons.test.ts`) ; e2e `bin/e2e apps` (scénario `online` : icône de l'application posée, fichiers gardés, classe X11 et entrée de bureau vérifiées par `xprop`).

## Fenêtres concernées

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
