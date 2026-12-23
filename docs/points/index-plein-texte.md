# Point d'étape — chantier « index-plein-texte »

_Fichier de décisions entre Ben et la session du chantier « index-plein-texte » (créé le 2026-12-23). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Spécification : `specs/index-plein-texte.md` (v0.1) ; décisions déjà prises : P14-P18 « ok » (`points/session-principale-2026-12.md` § 2.3 et § 4) et orientation « tout chiffré de bout en bout » (§ 9 de la spécification).
- Ce que tu as décidé : texte gardé après éviction du cache, avec plafond (P14) ; tout le cache indexé (P15) ; pas de recherche du système GNOME en v1 (P16) ; fichiers du coffre dans un index chiffré (P17) ; OCR plus tard, en option téléchargeable (P18) ; index calculé seulement sur le poste, jamais envoyé en clair (§ 9).
- Étape 1 (ce chantier, d'abord) : comparatif tantivy / SQLite FTS5 et choix ; index des noms et du texte (texte brut, code, Markdown, HTML, CSV, PDF, docx/xlsx/pptx, odt/ods/odp, rtf, eml) ; extraction dans un processus séparé et borné ; méthodes RPC `search.query`, `search.status`, `search.reindex` ; recherche dans le contenu depuis le lanceur.
- Étape 2 : fenêtre Drive hors ligne (réponses locales à `/files/search`), fusion avec la recherche du serveur, Windows (`twake-vfs`).

## 2. Ce qui a été fait

- 2026-12-23 : chantier ouvert (worktree, branche `stream/index-plein-texte`, PR #5 en brouillon).
- 2026-12-23 : comparatif tantivy / SQLite FTS5 fait (`prototypes/index-engines/`, résultats dans l'ADR 028) : **tantivy** confirmé. À 100 000 documents (691 Mo de texte), recherche avec extraits surlignés en 11 ms (médiane) et 27 ms (95e centile) contre 35 et 59 ms pour FTS5 (exigence : 150 ms) ; indexation 4 fois plus rapide (40 Mo de texte par seconde). Les deux moteurs passent les 13 cas de qualité (pluriels, conjugaisons, accents et majuscules, expression exacte, préfixe, anglais), à condition de retirer les accents avant la racinisation (sinon « electricite » tapé sans accent ne trouve pas « électricité »). Mesuré sur un corpus synthétique, à refaire sur l'instance `large`.
- 2026-12-23 : **étape 1 codée** (PR #5). Le service indexe en tâche de fond le texte des fichiers présents sur le poste (cache, épinglés, en attente d'envoi) : texte brut et code, Markdown, CSV, HTML, PDF (couche texte), docx/xlsx/pptx, odt/ods/odp, RTF, courriels. Renommer ou déplacer un fichier ne relance rien ; un fichier modifié est réindexé ; supprimé, il sort de l'index ; mis à la corbeille, il n'apparaît plus ; sorti du cache, il reste trouvable (P14). Le service redémarré reprend où il en était sans rien relire. L'extraction des formats compliqués tourne dans un processus à part, limité en mémoire, en temps et sans droit d'écrire de fichier ; un fichier piégé est mis de côté.
- Dans le **lanceur**, une section « Dans le contenu » montre les fichiers trouvés par leur texte, avec l'extrait et les mots surlignés (capture `app/screenshots/13-lanceur-2b-contenu.png`).
- Mesuré sur les 95 000 fichiers du jeu `large` (440 Mo de texte) : tout indexé en 2 min 42 ; index de 69 Mo (16 % du texte) ; recherche noms + contenu en 11 ms (médiane) et 81 ms (95e centile), sous les 150 ms demandés. Le service passe de 17,7 à 29,5 Mo.
- Vérifié : tests unitaires et de bout en bout (vrai processus d'extraction, vraie base), test Electron du lanceur sur le service simulé, compilation pour Windows. **Pas encore vérifié** : la chaîne complète contre la pile de test (fichier téléchargé depuis Twake puis retrouvé par son contenu dans le lanceur) ; de vrais PDF et documents Office produits par des logiciels ; Windows (étape 2).

## 3. Questions pour Ben

- **Q1** — Texte gardé dans l'index pour les extraits surlignés. Mesure : sans texte, l'index pèse 26 % du texte extrait (l'objectif de 30 % de la spécification est tenu) ; avec le texte compressé, 61 %. Sans texte, un fichier sorti du cache (P14 : on le garde dans l'index) est retrouvé mais sans extrait, et l'extrait d'un fichier présent est refabriqué en relisant le fichier à l'affichage (lent pour un gros PDF). Le texte stocké ne change rien à la confidentialité : l'index contient déjà tous les mots et leurs positions.
  - *Mise à jour* : sur les 95 000 fichiers du jeu `large`, l'index **avec** le texte ne pèse que 16 % du texte extrait (texte généré, assez répétitif ; de vrais documents donneront plus, sans doute 30 à 60 %).
  - *Recommandation* : garder le texte compressé (extraits toujours disponibles, hors ligne compris) ; plafond par défaut de l'index : 2 Go (réglable) ; au-delà, on retire d'abord les fichiers sortis du cache depuis le plus longtemps. C'est ce qui est codé ; le retirer est un changement d'une ligne.
  - <u>**Réponse**</u> :
- **Q2** — Où montrer les résultats « dans le contenu ». La spécification parlait d'un champ de recherche dans la fenêtre principale, mais le lanceur (raccourci global, « Rechercher… ») est arrivé depuis et prévoyait déjà « recherche dans le contenu (après l'index plein texte) ».
  - *Recommandation* : dans le **lanceur** seulement : les correspondances de noms d'abord (comme aujourd'hui), puis une section « Dans le contenu » avec, pour chaque fichier, l'extrait surligné (aperçu à droite : plusieurs extraits, état local, « contenu non disponible hors ligne » pour un fichier sorti du cache) ; pas de second champ dans la fenêtre principale. La fenêtre Drive hors ligne viendra à l'étape 2.
  - <u>**Réponse**</u> :
- **Q3** — Fichiers du coffre chiffré (P17 : index chiffré). Le coffre n'existe pas encore (chantier « chiffrement-e2e-perso »).
  - *Recommandation* : en v1, l'index principal reste en clair dans le dossier de données (mode 700), comme le cache de contenu qui est lui-même en clair ; l'index du coffre sera un **second index tantivy chiffré** (répertoire chiffré avec une clé tirée de celle du coffre, ouvert seulement quand le coffre est déverrouillé), livré avec le coffre ; je prévois dès maintenant cette séparation dans le code.
  - <u>**Réponse**</u> :
- **Q4** — Relecture de la PR. L'extraction lit des fichiers non sûrs (PDF piégés, « bombes zip ») : elle tournera dans un processus séparé, borné en mémoire et en temps, sans accès au réseau (espace de noms réseau vide quand le système le permet, sinon filtre seccomp qui interdit les sockets), conformément à S2. C'est un sujet de sécurité.
  - *Recommandation* : je fusionne moi-même la partie index et recherche ; la PR qui introduit l'isolement de l'extracteur attend ta relecture (je la sépare pour ne pas bloquer le reste).
  - <u>**Réponse**</u> :
- **Q5** — Deux conflits entre les règles du projet et les guidelines Twake, pour information. (a) Messages de commit : `CONTRIBUTING.md` demande le préfixe de zone (`Core: …`, `Docs: …`), les guidelines Twake des « Conventional Commits » (`feat(core): …`). (b) Décisions : `organisation.md` demande des ADR numérotés (`028-…`), les guidelines un fichier daté par décision (`2026-12-23-…`). J'applique les règles du projet (ta décision passe avant les guidelines).
  - *Recommandation* : garder les règles du projet (historique homogène) ; si tu préfères basculer vers les guidelines, le faire d'un coup pour tout le dépôt dans un chantier à part.
  - <u>**Réponse**</u> :
