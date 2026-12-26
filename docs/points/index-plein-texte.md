# Point d'étape — chantier « index-plein-texte »

_Fichier de décisions entre Ben et la session du chantier « index-plein-texte » (créé le 2026-12-23). Ben répond sur les lignes « Réponse » (« ok » valide la recommandation). Questions rangées par thème, ouvertes d'abord ; ce qui a été fait est dans `docs/journal.md`. Session Paseo : `b9c32ccd-232a-4864-ad2d-05fcfe2ae746`_

## Où en est le chantier

- Spécification : `specs/index-plein-texte.md` ; décisions antérieures : P14-P18 (`points/session-principale-2026-12.md`) et orientation « tout chiffré de bout en bout » (§ 9 de la spécification) ; décisions du chantier : ADR 028 (tantivy), 032 (isolement du processus d'extraction), 033 (fichiers du coffre).
- Étape 1 (index, extraction isolée, lanceur) fusionnée dans `main` (PR #5). Étape 2 (fenêtre Drive hors ligne, fusion avec la recherche du serveur, Windows), préférences de l'index et corrections issues des mesures sur de vrais documents : sur la branche de la **PR #9, CI verte, qui attend ta relecture** (sécurité : je ne la fusionne pas).
- Mesures sur un corpus de 4 170 vrais documents (2026-12-24) : défauts trouvés et corrigés, chiffres et points restés ouverts dans `docs/journal.md` (entrée « mesures sur de vrais documents ») et `core/README.md` (« Mesures »). Elles fondent Q11 et Q12.

## Taille de l'index

- **Q11** `🟢 appliquée` — **Taille de l'index sur de vrais documents.** Sur de vrais documents, l'index pèse 64 % du texte extrait (197 Mo pour 308 Mo de texte) ; l'objectif P3 de la spécification était 30 % environ (mesuré à 16 % sur le jeu généré, trop répétitif). La moitié est le texte gardé pour les extraits (31 % du texte, compressé), un quart les positions des mots (26 %, nécessaires aux recherches d'expression « entre guillemets » et à la proximité).
  - Option A : accepter environ 60 % et corriger l'objectif P3. Pour 10 Go de documents bureautiques, cela fait de l'ordre de 0,5 à 1 Go d'index (plafond réglable, 2 Go par défaut).
  - Option B : compresser plus fort le texte gardé (zstd plus élevé, blocs plus grands) : gain attendu de 15 à 25 % sur cette partie, extraits un peu plus lents (à mesurer).
  - Option C : ne plus garder le texte des gros fichiers au-delà des premiers 256 Ko : les extraits d'un mot trouvé plus loin seraient moins précis.
  - Option D : renoncer aux positions (plus de recherche d'expression exacte) : gain d'un quart, à déconseiller.
  - *Recommandation* : A + B (mesurer B avant de l'adopter).
  - <u>**Réponse**</u> : ok
  - *Appliquée* : A : objectif P3 de la spécification corrigé (environ 60 %). B mesuré sur le corpus : zstd 9 réduit le texte gardé de 9 % (index : 62 → 60 % du texte) sans changer le temps d'indexation ni celui des extraits, retenu ; zstd 19 irait à 56 % mais indexerait 5 fois plus lentement (tâche de fond sur un portable), écarté ; des blocs plus grands ne gagnent presque rien.
- **Q1** `🟢 appliquée` — **Texte gardé pour les extraits.** Texte gardé dans l'index pour les extraits surlignés. Mesure : sans texte, l'index pèse 26 % du texte extrait (l'objectif de 30 % de la spécification est tenu) ; avec le texte compressé, 61 %. Sans texte, un fichier sorti du cache (P14 : on le garde dans l'index) est retrouvé mais sans extrait, et l'extrait d'un fichier présent est refabriqué en relisant le fichier à l'affichage (lent pour un gros PDF). Le texte stocké ne change rien à la confidentialité : l'index contient déjà tous les mots et leurs positions.
  - *Mise à jour* : sur les 95 000 fichiers du jeu `large`, l'index **avec** le texte ne pèse que 16 % du texte extrait (texte généré, assez répétitif ; de vrais documents donneront plus, sans doute 30 à 60 %).
  - *Recommandation* : garder le texte compressé (extraits toujours disponibles, hors ligne compris) ; plafond par défaut de l'index : 2 Go (réglable) ; au-delà, on retire d'abord les fichiers sortis du cache depuis le plus longtemps. C'est ce qui est codé ; le retirer est un changement d'une ligne.
  - <u>**Réponse**</u> : ok
  - *Appliquée* : texte gardé compressé, plafond par défaut 2 Gio (`index_limit_bytes`, réglable dans Préférences › Recherche).

## Lecture des fichiers (extraction)

- **Q12** `🟢 appliquée` — **Lecteur PDF.** `pdf-extract` (Rust) donne un bon texte pour Word, LibreOffice et Adobe, mais plante sur 5 % des articles scientifiques et sur des PDF exotiques, et colle les mots des PDF de Ghostscript.
  - Option A : garder `pdf-extract` et contourner : lecture page par page pour ne perdre que la page qui plante, recollage des mots par l'espacement des caractères. Travail moyen, gain partiel.
  - Option B : passer à MuPDF (C, licence AGPL comme Twake Desktop NG) dans le processus fils isolé : c'est le lecteur de référence (celui de SumatraPDF), robuste et rapide ; il ajoute environ 5 Mo au paquet et du code C à compiler pour les trois systèmes.
  - Option C : pdfium (le lecteur de Chrome, BSD) : aussi robuste, mais une bibliothèque de 5 à 10 Mo à livrer par système, sans paquet Rust officiel.
  - *Recommandation* : B, l'isolement du processus fils couvre le risque du code C ; à valider sur le corpus avant d'adopter.
  - <u>**Réponse**</u> : go pour le B
  - *Appliquée* : ADR 034. MuPDF 1.27.2 lit les PDF dans le processus d'extraction isolé. Sur le corpus : 1 052 PDF indexés au lieu de 993, 30 échecs au lieu de 73 (13 protégés par mot de passe), lecture 2,3 fois plus rapide, texte plus fidèle (rappel des mots 0,98 au lieu de 0,93 par rapport à pdftotext), mots collés 5 fois moins nombreux. Environ 5 Mo de plus par binaire ; clang ajouté aux images de compilation.
- **Q4** `🟢 appliquée` — **Fusion de l'index avant la coupure réseau de l'extraction.** Décision prise sans t'attendre : j'ai fusionné l'index (PR #5) alors que la lecture des fichiers n'est pas encore coupée du réseau. Pourquoi c'est un sujet : pour indexer un PDF ou un document Office, le service doit le décoder avec du code complexe écrit par d'autres ; or une partie des fichiers du Drive ne vient pas de toi (pièce jointe reçue, document déposé dans un dossier partagé). Un fichier fabriqué exprès peut exploiter un bogue de ce code : le plus souvent pour le faire planter ou tourner sans fin, au pire pour lui faire exécuter des instructions de l'attaquant, qui pourrait alors lire tes autres fichiers et les envoyer sur Internet. Ce qui est en place : la lecture se fait dans un processus à part, limité en mémoire et en durée, sans droit d'écrire de fichier (un fichier piégé ne peut ni bloquer ni faire planter le service). Ce qui manque : interdire le réseau à ce processus (l'indexation n'en a jamais besoin), ce qui enlève au pire cas son moyen d'envoyer tes données.
  - *Recommandation* : garder la fusion telle quelle (rien n'est encore distribué aux utilisateurs) ; la coupure du réseau fait l'objet d'une PR à part, que je ne fusionne qu'après ta relecture, à livrer avant toute version publiée ; même règle pour l'équivalent Windows. « non » : je retire l'index de `main` jusqu'à ce que la coupure soit prête.
  - <u>**Réponse**</u> : ok
  - *Appliquée* : la coupure (Linux et Windows) est dans la PR #9, en attente de ta relecture (ADR 032).

## Où chercher (interface)

- **Q2** `🟢 appliquée` — **Résultats « dans le contenu ».** Où montrer les résultats « dans le contenu ». La spécification parlait d'un champ de recherche dans la fenêtre principale, mais le lanceur (raccourci global, « Rechercher… ») est arrivé depuis et prévoyait déjà « recherche dans le contenu (après l'index plein texte) ».
  - *Recommandation* : dans le **lanceur** seulement : les correspondances de noms d'abord (comme aujourd'hui), puis une section « Dans le contenu » avec, pour chaque fichier, l'extrait surligné (aperçu à droite : plusieurs extraits, état local, « contenu non disponible hors ligne » pour un fichier sorti du cache) ; pas de second champ dans la fenêtre principale. La fenêtre Drive hors ligne viendra à l'étape 2.
  - <u>**Réponse**</u> : ok
  - *Appliquée* : section « Dans le contenu » du lanceur ; la fenêtre Drive hors ligne répond aussi à sa propre recherche depuis l'index.
- **Q6** `🟢 appliquée` — **Fusion avec la recherche du serveur.** Fusion avec la recherche du serveur (exigence F6 : en ligne, ajouter les fichiers trouvés par le serveur dans leur texte alors que leur contenu n'est pas sur l'ordinateur). C'est codé dans le lanceur et essayé avec une réponse du serveur enregistrée (capture `app/screenshots/13-lanceur-2b-contenu.png` : le second résultat vient du serveur, « En ligne seulement »). La recherche du serveur (OpenSearch) n'est pas installée sur la pile de test, je ne peux donc pas l'essayer pour de vrai.
  - *Recommandation* : la fusion se fait dans le **lanceur** (l'application interroge la recherche du serveur quand elle est en ligne et ajoute à « Dans le contenu » les fichiers qu'il ne connaît que par le serveur, marqués « sur le serveur ») ; la fenêtre Drive en ligne reste telle quelle (elle interroge déjà le serveur elle-même). Pour tester : ajouter un conteneur OpenSearch à la pile de test et activer la recherche sur les espaces de test de ce chantier ; cela demande de **redémarrer cozy-stack** (quelques dizaines de secondes de coupure pour les autres chantiers), je le ferais à un moment où aucun test lourd ne tourne (verrou `/tmp/tdesk-e2e.lock` libre). « non » : on en reste à l'essai avec une réponse enregistrée.
  - <u>**Réponse**</u> : ok
  - *Appliquée* : fusion dans le lanceur ; OpenSearch sur la pile de test, espace `search` (PR #16).
- **Q7** `🟢 appliquée` — **Recherche du serveur activée dans la page de Drive hors ligne.** Pour information, et à valider : hors ligne, Twake Desktop NG modifie la page de Drive pour activer sa recherche par le serveur (drapeau `cozy.search.stack.enabled`), sans quoi Drive ne demande jamais la recherche que l'index de l'ordinateur sait servir. En ligne, rien n'est modifié. Limite : Drive 1.114 n'affiche pas les extraits du texte (le format du serveur les prévoit, Drive les ignore), on voit donc le fichier trouvé sans la phrase qui correspond ; le lanceur, lui, les montre.
  - *Recommandation* : ok tel quel ; signaler à l'équipe Drive que les extraits (`meta.highlights`) ne sont pas affichés.
  - <u>**Réponse**</u> : ok, peut on leur faire une PR pour corriger ça ?
  - *Appliquée* : PR préparée puis, sur ta décision du 2026-12-24, non proposée à l'équipe Drive ; le travail reste sur les branches de tes forks (`Benibur/cozy-libs` : `feat/cozy-search-content-highlights` ; `Benibur/cozy-drive` : `feat/search-content-highlights`).

## Windows

- **Q8** `🟢 appliquée` — **Modification locale indexée après l'envoi.** Windows : une modification faite sur l'ordinateur n'est indexée qu'une fois envoyée au serveur (le service Windows ne connaît l'empreinte du nouveau contenu qu'à ce moment). En ligne, c'est quelques secondes ; hors ligne, la nouvelle version n'est cherchable qu'au retour du réseau (l'ancienne reste trouvable). Sous Linux, la version en attente d'envoi est indexée tout de suite.
  - *Recommandation* : accepter pour cette étape ; à refaire si tu juges le cas hors ligne important (le service calculerait l'empreinte du fichier modifié lui-même, ce qui demande de relire le fichier à chaque modification).
  - <u>**Réponse**</u> : ok

## Coffre chiffré

- **Q9** `🟢 appliquée` — **Index des fichiers du coffre.** Un index chiffré pour le coffre, à côté de l'index principal en clair.
  - _Fusionne Q3 (index chiffré pour le coffre, P17)_ ; ta réponse à Q3 : « ce second index me fait poser 2 questions : les performances sont elles impactées par son chiffrement ? si non, pourquoi ne pas chiffrer tout l'index principal et tout mettre dans un seul index ? et si on a 2 index, comment fusionner les résultats de recherche des 2 index (tri) ? »
  - *Performances* : le chiffrement lui-même coûte peu (le déchiffrement AES de l'ordinateur va à plusieurs Go/s). Ce qui coûte, c'est que tantivy lit son index directement depuis le disque, en s'appuyant sur le cache du système ; un index chiffré doit être déchiffré en mémoire. Pour le coffre (quelques milliers de fichiers au plus), on peut le charger entièrement en mémoire au déverrouillage : aucune différence perceptible. Pour l'index principal (69 Mo pour 95 000 fichiers, jusqu'à 2 Go), ce n'est pas possible : chaque recherche déchiffrerait des morceaux d'index, et je m'attends à des recherches 1,5 à 3 fois plus lentes à froid (à mesurer).
  - *Pourquoi pas un seul index chiffré* : la vraie raison est la clé, pas la vitesse. L'index principal doit marcher dès que la session est ouverte, sans rien demander ; sa clé serait donc rangée dans le trousseau du système et ouverte automatiquement. Il ne serait alors protégé que contre ce dont protège déjà le chiffrement du disque (BitLocker, LUKS, FileVault), alors que les fichiers eux-mêmes sont en clair juste à côté, dans le cache. L'index du coffre, lui, est chiffré avec la clé du coffre, qui n'existe que coffre déverrouillé. Avec un seul index chiffré par la clé du coffre, on ne pourrait plus rien chercher tant que le coffre est verrouillé.
  - *Fusion des résultats* : on interroge les deux index et on fusionne par score, comme on fusionne déjà aujourd'hui les noms et les contenus. Les scores sont déjà ramenés à une échelle commune : noms de 0 à 1000, contenus de 100 à 500 par rapport au meilleur résultat de la requête dans son index. La rareté des mots est comptée dans chaque index, mais cette mise à l'échelle rend les deux listes comparables. Les résultats du coffre portent une marque ; coffre verrouillé : une ligne « Coffre verrouillé : déverrouillez-le pour chercher aussi dedans ».
  - *Recommandation* : deux index (principal en clair comme le cache, coffre chiffré et chargé en mémoire au déverrouillage), fusion par score. Chiffrer aussi l'index principal n'apporterait que la protection du chiffrement du disque, qu'on recommande plutôt d'activer.
  - <u>**Réponse**</u> : en fait je challenge le besoin d'avoir un index chiffré en local. ça empêche d'aller vers un drive 100% en E2EE et ça compléxifie beaucoup. on va se limiter à une option pour activer ou pas l'indexation du coffre en informant l'utilisateur que son index sera en clair sur son disque local.
  - *Appliquée* : ADR 033 ; l'option « Indexer les fichiers du coffre » (désactivée par défaut, avec l'avertissement) sera faite avec le chantier coffre-chiffre.

## Règles du projet

- **Q10** `🟢 appliquée` — **Passer aux règles Twake.** Passer aux règles Twake maintenant ? Oui, c'est possible.
  - _Fusionne Q5 (conflits entre règles du projet et guidelines Twake)_ ; ta réponse à Q5 : « est ce qu'appliquer maintenant les règles twake est possible ? peut on renommer en suivant les règles twake ? »
  - *Messages de commit* : on peut appliquer les « Conventional Commits » (`feat(core): …`, `fix(app): …`) dès maintenant, sur les nouveaux commits seulement ; on ne réécrit pas l'historique (la branche `main` est protégée et partagée).
  - *Décisions* : renommer les 28 ADR (`docs/decisions/NNN-titre.md` → `AAAA-MM-JJ-titre.md`, date de chaque décision lue dans le fichier ou dans git) et mettre à jour toutes les références (code, docs, `docs/index.html`, `CLAUDE.md`, `organisation.md`, `CONTRIBUTING.md`). Les chantiers ouverts ajoutent aussi des ADR (032 ici ; 029-031 dans « coffre-chiffre ») : faire le renommage pendant qu'ils sont ouverts leur créerait des conflits.
  - *Recommandation* : un petit chantier à part, lancé quand les PR ouvertes sont fusionnées (ou en prévenant les sessions en cours) ; il renomme tout d'un coup, met à jour les règles, et laisse dans `docs/decisions/` une table de correspondance ancien numéro → nouveau nom (les anciens numéros sont cités dans le journal et les messages de commit). En attendant, je continue avec les règles du projet pour ne pas mélanger les deux.
  - <u>**Réponse**</u> : on, on fera ça en effet en fin de projet, met le dans la todo globale (pas de ce chantier)
  - *Appliquée* : ajouté à `docs/todo.md` (fin de projet).
