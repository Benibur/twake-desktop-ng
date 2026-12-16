# À faire plus tard (Twake Desktop NG)

Points décidés « pour plus tard », à reprendre au bon moment. Chaque ligne renvoie au document qui
en parle.

- [ ] **Moteur Office au choix** : OnlyOffice, Euro-Office ou ElixirOffice, choisi par l'utilisateur
  ou l'administrateur. Dès le premier code : une interface « moteur Office » (serveur local imité,
  convertisseur, fenêtre d'édition) sans dépendance à OnlyOffice hors de l'adaptateur.
  → `architecture/onlyoffice.md` § 10.
- [ ] **Applications Twake en local** : tous les doctypes dans la base locale, servis aux applications
  web au lieu du CouchDB du serveur. → `architecture/architecture.md` § 9.1.
- [x] **Partie PWA du dossier d'architecture** : rédigée le 2026-12-15 (`architecture/applications-pwa.md`, ADR 018 proposé).
- [ ] **macOS** : Mac (location ou achat) et compte Apple Developer. → ADR 011.
- [ ] **Signature** Windows et macOS pour les versions diffusées. → ADR 012.
- [ ] **OnlyOffice, bascule** : démontrer au prototype la récupération du document dans la mémoire de
  l'éditeur en ligne (texte, tableur, présentation). Si elle échoue : envisager l'enregistrement forcé
  périodique. Plus tard : connaître les réglages de reconnexion du serveur de production.
  → `architecture/onlyoffice.md` § 10.
- [ ] **Ubuntu 22.04** : fin du support standard en avril 2027, à réévaluer. → ADR 006.
- [ ] **Polices libres** pour l'éditeur OnlyOffice embarqué (celles du Document Server incluent des
  polices Microsoft non redistribuables) ; régénérer l'index avec `allfontsgen`. Bloquant pour diffuser.
  → `prototypes/onlyoffice-local/NOTES.md`.
- [x] **x2t en WebAssembly compilé par nous** depuis ONLYOFFICE/core (celui de CryptPad dérive d'Euro-Office) :
  fait le 2026-12-16, x2t 10.0.0.169 (`bin/build x2t`, `infra/x2t-wasm/`). → `app/README-office.md` § 4 bis.
- [ ] **Publier notre x2t.zip** (par ex. une release GitHub du dépôt) et renseigner `X2T.url` dans
  `app/src/office/x2t.ts`, **avant de fusionner** le passage à notre x2t dans main : sans cela `fetch-x2t` (donc
  la CI et `bin/build linux` sur une autre machine) ne trouve pas le zip. Recompiler à chaque montée de version du
  Document Server de production. → `app/README-office.md` § 4 bis.
- [ ] **Projet indépendant : API des sessions OnlyOffice dans cozy-stack** (état de session, clôture
  synchrone, provenance des versions, envoi qui reprend la session). Attentes spécifiées dans
  `specs/api-sessions-onlyoffice.md` ; à proposer à l'équipe cozy-stack.
- [ ] **Récupérer l'éditeur depuis la plateforme connectée** : télécharger (et mettre en cache) les
  éditeurs web et les polices depuis le serveur OnlyOffice de l'instance, pour avoir la bonne version et
  le bon moteur (OnlyOffice, Euro-Office, ElixirOffice). → `architecture/onlyoffice.md` § 9 ter.
