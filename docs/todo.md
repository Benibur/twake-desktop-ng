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
- [ ] **macOS** : Mac (location ou achat) et compte Apple Developer. → ADR 011.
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
  une discussion dédiée).
- [ ] **Chiffrement de bout en bout « coffre personnel »** → `specs/chiffrement-e2e-perso.md` (chantier dans une
  discussion dédiée).
- [ ] **Inventaire automatique des licences** des dépendances npm et cargo livrées dans les paquets (`pnpm licenses`,
  `cargo about`), avant toute diffusion publique → `THIRD_PARTY_NOTICES.md` (2026-12-23).
- [ ] **Avertissements shellcheck restants** dans `tests/core/*-in-container.sh` (bigfile, cache, conflicts, drives,
  names, nm, recovery, revoke, sharing), `tests/demo/vm-flow.sh`, `tests/nautilus/run.sh`, `tests/perf/windows.sh`,
  `tests/windows/net.sh`, `app/packaging/linux/*.tpl` : à corriger puis ajouter à `bin/test lint` (2026-12-23).
- [ ] **Twake Drive NG : affichage des dossiers chiffrés** (décision de Ben, Q15 du chantier `coffre-chiffre`) : reconnaître `metadata.twake_encrypted`, cadenas, éléments illisibles masqués, envoi / renommage / déplacement / partage bloqués, renvoi vers l'application installée ; à spécifier quand le chantier Drive NG en sera là → `specs/coffre-chiffre-etude.md` § 5.3 P8 (2026-12-23).
- [ ] **Twake Pass client du trousseau Twake** (Q17 du chantier `coffre-chiffre`) : proposer à l'équipe Pass, une fois leur refonte avancée, que la clé de Pass soit gardée dans le trousseau (un seul secret pour tout Twake) et que leurs organisations reprennent nos identités et la confirmation par code → `specs/coffre-chiffre-etude.md` § 6.3, § 9.7 (2026-12-23).
