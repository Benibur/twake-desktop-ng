# À faire plus tard (Twake Desktop NG)

Points décidés « pour plus tard », à reprendre au bon moment. Chaque ligne renvoie au document qui
en parle.

- [ ] **Moteur Office au choix** : OnlyOffice, Euro-Office ou ElixirOffice, choisi par l'utilisateur
  ou l'administrateur. Dès le premier code : une interface « moteur Office » (serveur local imité,
  convertisseur, fenêtre d'édition) sans dépendance à OnlyOffice hors de l'adaptateur.
  → `architecture/onlyoffice.md` § 10. **Interface faite le 2026-12-22** (P29, ADR 026 proposé, à relire) :
  OnlyOffice isolé dans `app/src/office/engines/onlyoffice/`, registre, sélection (plateforme, réglage
  `office.json`). Reste : un adaptateur Euro-Office ou ElixirOffice (vérifications listées dans l'ADR 026), et le
  choix dans les préférences quand il y aura un deuxième moteur.
- [ ] **Applications Twake en local** (spécifié le 2026-12-23 : `specs/applications-hors-ligne.md`, chantier « apps-hors-ligne ») : tous les doctypes dans la base locale, servis aux applications
  web au lieu du CouchDB du serveur. → `architecture/architecture.md` § 9.1.
- [x] **Partie PWA du dossier d'architecture** : rédigée le 2026-12-15 (`architecture/applications-pwa.md`, ADR 018 proposé).
- [ ] **Règles Twake dans ce dépôt** (Ben, 2026-12-24, Q10 de `points/index-plein-texte.md`), en fin de projet, dans un chantier à part : messages de commit en « Conventional Commits » ; décisions renommées `docs/decisions/AAAA-MM-JJ-titre.md` (références mises à jour partout, table ancien numéro → nouveau nom) ; `organisation.md`, `CONTRIBUTING.md`, `CLAUDE.md` adaptés.
- [ ] **macOS** : Mac (location ou achat) et compte Apple Developer. → ADR 011.
    - [ ] macOS : icône propre par application Twake dans le Dock (un petit bundle `.app` par application, comme Chrome) ; rien fait sous macOS au chantier « icones-fenetres-apps » (Q3, 2026-12-30).
- [ ] **Signature** Windows et macOS pour les versions diffusées. → ADR 012.
- [ ] **OnlyOffice, bascule** : démontrer au prototype la récupération du document dans la mémoire de
  l'éditeur en ligne (texte, tableur, présentation). Si elle échoue : envisager l'enregistrement forcé
  périodique. Plus tard : connaître les réglages de reconnexion du serveur de production.
  → `architecture/onlyoffice.md` § 10.
- [ ] **Ubuntu 22.04** : fin du support standard en avril 2027, à réévaluer. → ADR 006.
- [x] **Polices libres** pour l'éditeur OnlyOffice embarqué : fait le 2026-12-16 (jeu tiré d'`ONLYOFFICE/core-fonts`,
  index régénéré par notre `allfontsgen`, `bin/build fonts`, livré dans `resources/fonts`). → `app/README-office.md` § 3 bis.
- [x] **Publier le jeu de polices et notre x2t** : publiés le 2026-12-22 (pré-versions GitHub `fonts-v1+oo10.0.0.169`
  et `x2t-v10.0.0.169+tdesk1`, décision P2). Recompiler x2t à chaque montée de version du Document Server de
  production. → `app/README-office.md` § 4 bis.
- [ ] **Polices pour x2t** (export PDF et impression en local) : notre x2t-wasm n'accède pas aux fichiers ; le compiler
  avec NODEFS (ou lui passer les polices en mémoire) le jour où l'export PDF local est fait.
- [x] **x2t en WebAssembly compilé par nous** depuis ONLYOFFICE/core (celui de CryptPad dérive d'Euro-Office) :
  fait le 2026-12-16, x2t 10.0.0.169 (`bin/build x2t`, `infra/x2t-wasm/`). → `app/README-office.md` § 4 bis.
- [ ] **Projet indépendant : API des sessions OnlyOffice dans cozy-stack** (état de session, clôture
  synchrone, provenance des versions, envoi qui reprend la session). Attentes spécifiées dans
  `specs/api-sessions-onlyoffice.md` ; à proposer à l'équipe cozy-stack.
- [ ] **Récupérer l'éditeur depuis la plateforme connectée** : télécharger (et mettre en cache) les
  éditeurs web et les polices depuis le serveur OnlyOffice de l'instance, pour avoir la bonne version et
  le bon moteur (OnlyOffice, Euro-Office, ElixirOffice). → `architecture/onlyoffice.md` § 9 ter.
- [ ] **Index local plein texte** des fichiers présents sur le poste → `specs/index-plein-texte.md` (chantier dans
  une discussion dédiée). Étapes 1 et 2 faites (PR #5, PR #9 en relecture) ; suite notée le 2026-12-26 (Ben : « on fera
  ça plus tard ») :
  - [ ] **Prochaine exploration : partage et synchronisation de l'index avec les autres appareils** de l'utilisateur
    (session dédiée ; à concilier avec la direction « tout chiffré de bout en bout », `specs/chiffrement-e2e-perso.md`
    § 12, et ADR 035 : index en clair sur le poste).
  - Chantiers à démarrer :
    - [ ] Option « Indexer les fichiers du coffre » (ADR 035), avec le chantier coffre-chiffre.
    - [ ] OCR des images et des PDF scannés (P18), en option téléchargeable : MuPDF sait le faire avec Tesseract
      (fonction `tesseract` de `mupdf-sys`, données de langue téléchargées à la demande).
    - [ ] macOS : isolement du processus d'extraction (`sandbox_init` ou équivalent), avec le portage macOS (ADR 011).
    - [ ] Recherche du système (fournisseur de recherche GNOME, Windows Search), écartée de la v1 (P16).
  - Améliorations repérées (mesures sur 4 170 vrais documents, `journal.md` 2026-12-24 et 2026-12-26) :
    - [ ] Préfixe court (« co ») : étendre aux mots les plus fréquents, pas aux 64 premiers par ordre alphabétique
      (`engine.rs`, `MAX_PREFIX_TERMS`).
    - [ ] Recherche d'expression « entre guillemets » : surligner l'expression dans l'extrait, pas chaque mot.
    - [ ] Revérifier avec MuPDF les PDF de scanners dont la couche de texte reconnu sortait vide.
    - [ ] Mesurer sur un portable lent (VM bridée) : délai de 10 s par fichier, temps des extraits.
    - [ ] Coût du lancement du processus d'extraction (~5 ms par fichier) : réutiliser un processus pour plusieurs
      fichiers, à peser contre l'isolement (un fichier piégé verrait les suivants) ; décision de Ben.
    - [ ] Mémoire de l'indexeur sur plusieurs jours. Croissance trouvée par le test d'endurance et corrigée le 2026-12-28 (BUG-SOAK-1, une session d'écriture gardée) ; reste à observer sur plusieurs jours.
    - [ ] Banc de vrais documents automatique : partie redistribuable du corpus (Gutenberg, Wikipédia, conversions
      LibreOffice) rejouée en CI contre les régressions de lecture.
    - [ ] Alerte de mises à jour de sécurité de MuPDF (code C exposé à des fichiers d'autres personnes) : Dependabot
      ou équivalent sur `mupdf-sys`.
    - [ ] Filtres dans le lanceur (type, date, dossier) : le service les gère déjà (`search.query`).
    - [ ] Windows : indexer tout de suite une modification faite hors ligne (aujourd'hui après l'envoi, Q8).
- [ ] **Chiffrement de bout en bout « coffre personnel »** → `specs/chiffrement-e2e-perso.md` (chantier dans une
  discussion dédiée).
- [ ] **Inventaire automatique des licences** des dépendances npm et cargo livrées dans les paquets (`pnpm licenses`,
  `cargo about`), avant toute diffusion publique → `THIRD_PARTY_NOTICES.md` (2026-12-23).
- [ ] **Avertissements shellcheck restants** dans `tests/core/*-in-container.sh` (bigfile, cache, conflicts, drives,
  names, nm, recovery, revoke, sharing), `tests/demo/vm-flow.sh`, `tests/nautilus/run.sh`, `tests/perf/windows.sh`,
  `tests/windows/net.sh`, `app/packaging/linux/*.tpl` : à corriger puis ajouter à `bin/test lint` (2026-12-23).
- [ ] **Avant la diffusion publique (toutes plateformes) : qui peut demander les jetons au service.** Le service
  vérifie que le programme qui l'appelle est signé par la même équipe (macOS) ; le paquet ferme les « fuses »
  d'Electron qui permettent d'exécuter un script sous notre signature (`ELECTRON_RUN_AS_NODE`, `--inspect`), les deux
  ensemble ; les fuses valent aussi pour Linux et Windows → `points/contrib-mmaudet.md` Q5, ADR 037 (2026-12-30).
- [ ] **Windows, signalés par Michel-Marie Maudet dans la PR #52** : l'entrée de démarrage reste après la
  désinstallation ; le dossier « Twake Drive » reste dans l'Explorateur après « Déconnecter » (2026-12-30).
- [x] **Drive partagé refusé (403/404) ≠ drive en panne** (fait le 2026-12-30, EDGE-SD-15) : un refus d'accès ne doit plus bloquer les suppressions
  dans les autres drives du même propriétaire (règle H4) ; suite de la PR #42 → `points/contrib-mmaudet.md` Q11
  (2026-12-30).
- [ ] **Course trouvée par les tests aléatoires (cas `17152-4`, aussi sur `main`, 2 fois sur 12)** : une mise à la
  corbeille locale envoyée juste après une modification du même fichier par le serveur reçoit un 409 « Document update
  conflict » (et non 412) ; l'op passe en échec, et le fichier reste listé sur le serveur (`/d/Été/A.txt`) sans contenu
  lisible (404 au téléchargement) : état incohérent côté cozy-stack à confirmer, puis traiter le 409 de `trash` comme
  le 412 (le serveur gagne, rien n'est perdu). Cas rejouable : `FUZZ_REPLAY=<case.json> ONLY=fuzz tests/core/run.sh`
  (chantier « contrib-mmaudet », 2026-12-30).
- [ ] **`tests/windows/edge_win.py` ne démarre plus** (2026-12-30) : `twake-vfs.exe` construit et déployé, mais il plante
  dès le démarrage dans la VM (`unregister` : code de sortie -1073741819, soit 0xC0000005, violation d'accès), journal
  vide. Même chose sur `main` avant la #33 (`6868916`) : ni les PR de Michel-Marie Maudet ni la correction Q11 n'y sont
  pour rien. À examiner dans la VM Windows (chantier « contrib-mmaudet » ; la CI `windows-packages`, elle, passe).
- [ ] **E2E du lanceur, partie « mock » : deux échecs aussi sur `main`** (vu le 2026-12-30, chantier single-instance) : « Hors ligne : en ligne seulement grisé avec la raison » (le fichier en ligne seulement n'est pas grisé), puis « exécution (mock) — locator.textContent: Timeout 30000ms ». `ONLY=mock bin/e2e launcher`.
- [ ] **Course de `settle` dans les tests du moteur** (2027-01-01, chantier « contrib-mmaudet-2 ») : `settle` (`tests/core/edge.py`, même chose pour `settled` de `fuzz.py`) accepte un statut « à jour » dont `at` est postérieur à son début, or `at` est écrit en fin de tour (`write_status`) : un tour commencé avant la modification attendue suffit. Fait échouer EDGE-SD-08 de temps en temps (après « Envoyer maintenant », à 90 ms près). Correction : le statut dit quand le tour a commencé et `settle` attend un tour commencé après lui ; Michel-Marie Maudet en a une version dans sa branche du portage → `points/contrib-mmaudet-2.md` Q2.
- [ ] **Dossier d'un drive partagé sauté sur un 404 passager** (2027-01-01, suite de la PR #59) : il reste hors de la base et n'est relu que si le flux du drive le redonne ; sans autre changement, ses fichiers manquent jusqu'à une resynchronisation. Retenir les dossiers à relister si un cas réel apparaît → `points/contrib-mmaudet-2.md` Q1.
