# Spécification — Index local plein texte des fichiers présents sur le poste

_Version 0.2 — 2026-12-23 — Statut : **en cours** (chantier `index-plein-texte`, décisions dans `points/index-plein-texte.md`). v0.1 du 2026-12-17 validée par Ben (P14-P18 « ok »)._

**Changements de la v0.2** (mise en œuvre de l'étape 1, détails dans `core/README.md`, « Index plein texte ») :
- moteur **tantivy** confirmé par le comparatif (ADR 028) ;
- pas de file `index_queue` dans la base du service : l'indexeur **compare** à chaque passage les contenus présents (cache, envois en attente) à son propre état (`<data-dir>/index/state.db`, clé = md5), ce qui couvre F1-F3 sans crochet dans le moteur de synchro et reprend après un redémarrage ;
- l'extracteur est le binaire du service lui-même (`twake-sync extract`), pas un binaire à part ; le texte brut est lu dans l'indexeur (simple décodage), les autres formats dans le processus fils ;
- texte gardé dans l'index pour les extraits (question Q1 du chantier) : 16 % du texte sur le jeu `large` ;
- les résultats « dans le contenu » s'affichent dans le **lanceur** (question Q2), pas dans un champ de la fenêtre principale.

**Étape 2, en cours** (2026-12-23) :
- **fenêtre Drive hors ligne** : `POST /files/search` est servi par l'index de l'ordinateur au format de la plateforme ; la page de Drive servie hors ligne active le drapeau `cozy.search.stack.enabled` pour que Drive (1.114) passe par cette route au lieu de lire tous les documents ; Drive n'affiche pas encore les extraits (`meta.highlights`), seulement les fichiers trouvés (question Q7) ;
- fusion avec la recherche du serveur (F6) : dans le **lanceur**, en ligne : le processus principal de l'application interroge `POST /files/search` avec le jeton de l'appareil (pas le service, qui traite les requêtes d'une connexion une à une : un serveur lent y bloquerait la recherche locale), 350 ms après la dernière frappe, 4 s au plus ; les fichiers que le serveur trouve par leur texte et que l'ordinateur ne connaît pas par son index s'ajoutent à « Dans le contenu », après les résultats locaux ; 503, 404, 403 ou hors ligne : rien n'est ajouté (question Q6 pour l'essai réel) ;
- **Préférences › Recherche** (2026-12-24) : état de l'index (à jour, en cours, en pause et pourquoi), fichiers indexés, taille, isolement de la lecture ; pause ; taille maximale (1 à 20 Go) ; dossiers exclus (arborescence à cocher) ; fichiers illisibles ; « Reconstruire l'index ». Dans la liste du lanceur, l'extrait commence juste avant le premier mot trouvé (le volet de droite montre la phrase entière).
- **Windows** (`twake-vfs`, branche empilée sur la PR de coupure réseau, ADR 032) : les contenus indexés sont les fichiers **téléchargés** du dossier « Twake Drive » (fantômes hydratés), en synchro avec le serveur ; un fantôme pas encore téléchargé est sauté sans rien noter et regardé de nouveau dès qu'un fichier est téléchargé (ou toutes les 10 min) ; le service ouvre le fichier sans jamais déclencher de téléchargement (`FILE_FLAG_OPEN_NO_RECALL`) ; une modification locale est indexée une fois envoyée. Mêmes méthodes `search.*` que sous Linux (code commun `twake_index::rpc`), donc lanceur et fenêtre Drive hors ligne sans changement côté application.

## 1. But

Retrouver un fichier par son **contenu** (et son nom), **instantanément et hors ligne**, parmi tous les fichiers dont
le contenu est sur le poste, depuis Twake Desktop NG, la fenêtre Drive et, à terme, la recherche du système.

## 2. Contexte

- **Recherche du serveur.** cozy-stack offre `POST /files/search` (noms, et contenus si l'option
  `search.content.enabled` est activée sur l'espace ; ADR 015 de cozy-stack). Elle ne marche qu'en ligne, dépend de
  la configuration de la plateforme, ne voit pas les modifications **pas encore envoyées** et ne pourra pas lire les
  fichiers **chiffrés côté client** (voir `chiffrement-e2e-perso.md`).
- **Ce que sait le poste.** La base SQLite du service connaît **tous** les éléments (noms, chemins, dates, tailles,
  favoris, références) ; seuls les contenus en cache, épinglés (« Toujours conserver ») ou en attente d'envoi sont
  présents localement.
- **Aujourd'hui.** La fenêtre Drive hors ligne ne sait pas chercher (dernière réponse vue en ligne, sinon rien).

L'index local **complète** la recherche du serveur, il ne la remplace pas.

## 3. Périmètre

**Dans le périmètre (v1)**
- Index des **noms et chemins de tous les éléments** connus du service (même non téléchargés).
- Index du **texte** des fichiers dont le contenu est présent sur le poste : épinglés, en cache, en attente d'envoi.
- Formats v1 : texte brut et code, Markdown, HTML, CSV, PDF (couche texte), docx / xlsx / pptx, odt / ods / odp,
  rtf, eml. Notes Twake si leur format le permet.
- Requêtes : mots (avec racinisation française et anglaise, insensible à la casse et aux accents), préfixe du
  dernier mot, expression exacte entre guillemets, filtres (type, dossier, date, drive), extraits avec mots
  surlignés.
- Interfaces : méthode RPC du service, champ de recherche de la fenêtre principale, recherche de la **fenêtre Drive
  hors ligne** (interception de `/files/search` et de la recherche de Drive).

**Hors périmètre v1 (étapes suivantes)** : OCR des images et PDF scannés, intégration à la recherche du système
(GNOME Shell, Windows Search, Spotlight), recherche sémantique, recherche dans les pièces jointes des courriels.

## 4. Exigences

| # | Exigence |
|---|---|
| F1 | Un fichier dont le contenu arrive sur le poste (téléchargement, épinglage, écriture locale) est indexé sans action de l'utilisateur. |
| F2 | Renommage / déplacement : mis à jour sans réextraction. Suppression, mise à la corbeille, retrait d'un partage : retiré de l'index. |
| F3 | Modification locale ou distante : réindexé (débit limité pour un fichier qui change sans cesse). |
| F4 | **Éviction du cache** : choix de Ben (Q1) — garder le texte indexé (résultat marqué « contenu non disponible hors ligne ») ou le retirer. |
| F5 | Les résultats ouvrent le fichier (dossier Twake Drive, éditeur Office, fenêtre Drive). |
| F6 | En ligne et si la recherche du serveur est active : résultats fusionnés (serveur pour les contenus non téléchargés, local pour le reste), sans doublon. |
| P1 | 100 000 éléments : recherche par nom < 50 ms ; recherche plein texte < 150 ms (95e centile). |
| P2 | Indexation en tâche de fond à basse priorité : pause sur batterie faible et pendant les transferts gênés, reprise après redémarrage (file persistante). |
| P3 | Taille de l'index : environ 60 % du texte extrait sur de vrais documents (Q11, 2026-12-26 : l'objectif initial de 30 % ne tient pas avec le texte gardé pour les extraits) ; plafond configurable ; aucun contenu brut copié. |
| S1 | L'index ne quitte **jamais** le poste ; dossier de données de l'utilisateur en mode 700. |
| S2 | L'extraction lit des fichiers non sûrs : processus séparé, limites de mémoire et de temps, aucun accès réseau ; un fichier qui fait planter l'extracteur est mis de côté. |
| S3 | Fichiers chiffrés côté client (coffre) : indexés seulement si l'utilisateur l'active (option désactivée par défaut, avertissement : index en clair sur l'ordinateur), et seulement coffre déverrouillé ; pas d'index chiffré (ADR 035, 2026-12-24). |
| S4 | Déconnexion du compte : index supprimé avec les données locales (ou archivé avec elles, décision 3.3). |

## 5. Architecture proposée

- **Moteur** : recommandation **tantivy** (Rust, Apache-2.0, intégré au processus, racinisation française,
  extraits, requêtes de phrase), dans une nouvelle crate `twake-index` partagée par Linux et Windows. Alternative :
  SQLite FTS5 (déjà présent, plus simple, mais racinisation française et extraits plus faibles). Un petit prototype
  comparatif (taille, vitesse, qualité en français) est la première tâche du chantier.
- **Extraction** : sous-processus `twake-extract` (mêmes binaires), une file `index_queue` dans la base du service
  (id, révision indexée, état, essais). Docx/xlsx/pptx/odf : lecture XML directe (zip) ; PDF : bibliothèque Rust
  (MuPDF, ADR 036) ; plafonds : 100 Mo de fichier (50 Mo jusqu'au 2026-12-26), 2 Mo de texte, 10 s par fichier (réglables).
- **Déclencheurs** : événements du moteur de synchro déjà existants (contenu arrivé en cache, fichier fermé en
  écriture, renommage, suppression, éviction, retrait de partage).
- **API (JSON-RPC du service)** : `search.query {q, limit, cursor, filters}` → éléments + extraits + score ;
  `search.status` (éléments indexés, en file, en erreur, taille) ; `search.reindex {id|all}`. Même contrat pour
  `twake-vfs` (Windows).
- **Interface** : champ de recherche de la fenêtre principale ; réponses locales à la recherche de la fenêtre Drive
  hors ligne (format de `/files/search`) ; réglage « Index de recherche » dans les préférences (taille, pause,
  reconstruction, exclusions de dossiers).

## 6. Tests (à ajouter au catalogue, domaine « recherche »)

Indexation à l'arrivée, renommage sans réextraction, suppression, éviction (selon Q1), modification concurrente,
fichier corrompu ou piégé (PDF malformé, zip bombe), noms et textes non ASCII (NFC/NFD), redémarrage pendant
l'indexation, fenêtre Drive hors ligne, fusion avec la recherche du serveur, mesures sur l'instance `large`.

## 7. Étapes proposées

1. Prototype tantivy / FTS5 et choix ; noms + texte brut + PDF + Office ; RPC ; champ de la fenêtre principale.
2. Fenêtre Drive hors ligne, fusion avec la recherche du serveur, Windows (`twake-vfs`).
3. Intégration au système (fournisseur de recherche GNOME Shell en D-Bus ; Windows Search plus tard), OCR en option.

## 8. Questions pour Ben

- **Q1** Après éviction du cache : garder le texte indexé (on retrouve le fichier, il faut le réseau pour l'ouvrir)
  ou le retirer ? (garder, avec un plafond de taille)
- **Q2** Indexer tout le cache, ou seulement les fichiers épinglés et en attente d'envoi ? (tout le cache)
- **Q3** Intégration à la recherche du système dès la v1 sous GNOME ? (non, étape 3)
- **Q4** Fichiers chiffrés côté client : index chiffré ou exclusion ? (index chiffré avec la clé du coffre)
- **Q5** OCR (Tesseract, gros composant) : à prévoir en option téléchargeable ? (oui, plus tard)

## 9. Orientation de Ben (2026-12-22)

Objectif à long terme : une architecture **entièrement chiffrée de bout en bout**. Les index (plein texte et autres)
ne se calculent **que sur les postes** ; le serveur n'en voit passer, s'il les stocke (par ex. pour les partager
entre appareils), que des **versions chiffrées**. La v1 reste un index local à chaque poste.

## 10. Compatibilité avec le multi-compte (points de vigilance, 2026-12-26)

Le multi-compte est dans `main` depuis le 2026-12-24 (ADR 034, `specs/multi-compte.md`). Une vérification d'ensemble avec deux comptes (`perso` et `pro`) est prévue une fois ce chantier fusionné ; d'ici là, à garder en tête :

- **Un index par compte** : chaque compte a son service `twake-sync` et ses dossiers de données et de cache (`accounts/<id>/`, sauf le compte de l'emplacement historique qui garde les anciens chemins). L'index et la file d'extraction doivent vivre sous le dossier de données passé au service (`--data-dir`), jamais à un chemin fixe ; le retrait d'un compte supprime son dossier de données, donc son index (S4).
- **Recherche « Tous »** : dans le panneau, la fenêtre principale et le lanceur, l'application interroge `search.query` et `search.names` de tous les comptes et fusionne les résultats (liste `MERGED` dans `app/src/main/main.ts`), chaque résultat portant son compte (`SearchHit.account`). Toute nouvelle méthode de recherche à fusionner (état, filtres, curseur de pagination) doit y être ajoutée ; un curseur n'a de sens que pour un compte.
- **Recherche du serveur (F6)** : `remoteSearch` (`app/src/main/main.ts`) n'interroge aujourd'hui que le compte principal ; il faut interroger chaque compte en ligne avec son propre jeton d'appareil (`AccountRuntime.deviceFetch`) et dédoublonner par compte, pas seulement par identifiant de fichier (deux espaces peuvent avoir le même identifiant).
- **Fenêtre Drive hors ligne** : `POST /files/search` doit être servi par l'index du compte de la fenêtre (chaque fenêtre d'application a son compte et sa partition `persist:twake-apps-<id>`).
- **Préférences › Recherche** : réglages et état par compte (l'onglet suit le compte choisi dans la liste des préférences) ; le plafond de taille est à décider : par compte ou global.
- **Windows** : un seul compte pour l'instant (ADR 034, § Windows) ; les chemins de l'index doivent quand même suivre le dossier de données du compte.
