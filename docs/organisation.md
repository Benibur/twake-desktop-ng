# Organisation du travail : chantiers, worktrees, pull requests

_Décidé par Ben le 2026-12-23. S'applique aux sessions Claude Code comme aux contributeurs humains. Les ressources du serveur de Ben (VM, stack de test, publication) sont décrites dans `acces-et-outils.md` ; le circuit de contribution général dans `CONTRIBUTING.md`._

## 1. Principes

- **Un chantier = une session (ou une personne) = une branche `stream/<nom>` = un worktree** dans `~/dev/twake-desktop-wt/<nom>/`.
- **La copie principale `~/dev/twake-desktop` reste sur `main`, propre** : on n'y travaille pas, on ne fait que la mettre à jour (`git pull --ff-only`). Le site de documentation et la maquette sont servis depuis cette copie : ils montrent l'état de `main`.
- **`main` est protégée** : on n'y pousse jamais directement ; tout passe par une **pull request** dont la CI doit être verte (tâches `lint`, `rust`, `app`, `e2e-app`, `linux-packages`, `windows-packages`), historique linéaire (fusion par « squash »).
- **Fusion (décision A)** : la session du chantier fusionne elle-même sa PR quand la CI est verte **et** que les tests de son domaine passent sur le serveur (voir § 4), puis le signale à Ben. **Exception** : sécurité, chiffrement, gestion des jetons ou des clés → la PR attend la relecture de Ben.
- **Décisions de Ben** : chaque chantier a son propre fichier `docs/points/<nom>.md` ; `docs/point-d-etape.md` n'est plus que l'index de ces fichiers. Ce fichier est rangé par thème et tenu à jour par la session (elle peut déplacer, scinder, reformuler les questions, sans jamais les renuméroter) ; l'historique est dans git. Format, statuts des questions et en-tête « Session Paseo » : skill `points` de Ben (`~/.claude/skills/points`), vérifiable avec `node ~/dev/agent-workflow/carnet/bin/points-check.mjs <fichier>`. Ben répond avec le Carnet de dev (https://carnet.dev.sonadresse.com) et soumet ses réponses : la session du chantier est prévenue par Paseo.

**Réglages GitHub appliqués le 2026-12-23** (Ben, oui) : `main` protégée (PR obligatoire sans relecture imposée, tâches de CI requises ci-dessus, administrateurs compris, historique linéaire, conversations résolues, ni force-push ni suppression) ; seule la fusion « squash » est permise ; branche supprimée après fusion ; signalement privé de vulnérabilités ; alertes et correctifs de sécurité Dependabot ; étiquettes `bogue` et `demande`.

## 2. Démarrer un chantier (nouvelle session)

1. Depuis la copie principale : `cd ~/dev/twake-desktop && git pull --ff-only && bin/stream new <nom>` (nom court en minuscules, ex. `index-plein-texte`). Cela crée le worktree, la branche `stream/<nom>` et le fichier `docs/points/<nom>.md` (copie de `docs/points/_modele.md`).
2. Travailler **uniquement** dans `~/dev/twake-desktop-wt/<nom>/` : `pnpm install --frozen-lockfile` (le magasin pnpm partagé est déjà configuré) ; Rust dans le conteneur `tdesk-rust:22.04` (chaque worktree a son propre `core/target`, compter quelques Go).
3. Premier commit : ajouter le chantier à l'index `docs/point-d-etape.md` et à `docs/index.html` (rubrique « Chantiers »), remplir la section « Objet du chantier » de `docs/points/<nom>.md`.
4. Ouvrir tôt la PR en brouillon : `bin/stream pr <nom>` (la CI tourne à chaque poussée).

**Phrase à coller au début d'une nouvelle discussion** (exemple) :

> Tu travailles sur Twake Desktop NG. Lis `CLAUDE.md` et `docs/organisation.md`, puis démarre le chantier « index-plein-texte » (`bin/stream new index-plein-texte`) et travaille dans son worktree. Spécification : `docs/specs/index-plein-texte.md`. Mes décisions passent par `docs/points/index-plein-texte.md`.

## 3. Ressources partagées du serveur

- **Tests lourds** (e2e, `tests/core`, mesures) : toujours sous `flock /tmp/tdesk-e2e.lock <commande>` (déjà fait par `bin/test`) : un seul à la fois sur le serveur.
- **VM** (`ubuntu`, `fedora`, `windows`) : une seule session à la fois. Avant de s'en servir : `bin/stream vm reserve <vm> <nom>` (refusé si un autre chantier la tient : attendre ou demander à Ben) ; après : `bin/stream vm release <vm> <nom>`. `bin/stream vm status` dit qui tient quoi (chantier, depuis, dernier renouvellement, périmée ou non). Laisser la VM dans l'état décrit par `acces-et-outils.md` (application installée, connectée, réseau rétabli). Jamais `bin/vm start` (efface l'état), toujours `bin/vm resume`.
- **Réservations appliquées par les scripts** (depuis le 2026-12-24) : `bin/vm`, `bin/vm-windows`, `bin/deploy-vms`, `bin/deploy-windows`, `tests/windows/*` (dont `run_tests.py`, `winps`, `net.sh`, `deploy-dev.sh`) et `tests/perf/windows.sh` **refusent d'agir** (code 3, avec le nom du chantier qui la tient) sur une VM réservée par un autre. Seules les commandes en lecture (`bin/vm status`, `bin/vm screenshot`, `bin/vm-windows status|logs|session|screenshot`) passent toujours.
- **Qui appelle** : la variable `TDESK_STREAM=<nom>`, sinon le chantier déduit de la branche `stream/<nom>` du worktree d'où l'on lance le script (cas normal d'une session de chantier : rien à faire). Le tableau de bord agit sous le nom `ben`. VM libre : la commande passe avec un avertissement qui invite à la réserver. Pour un outil qui n'est pas en bash : `bin/stream vm check <vm>` (code 0 ou 3).
- **Renouvellement et expiration** : chaque commande du chantier qui tient la VM renouvelle sa réservation (au plus une fois par minute) ; `bin/stream vm renew <vm> <nom>` le fait explicitement. Une réservation **non renouvelée depuis 2 h** est périmée : `bin/stream vm reserve` la reprend (en le disant) et les commandes des autres passent avec un avertissement. Les réservations à l'ancien format d'une ligne (écrites par un `bin/stream` antérieur, dans un worktree pas encore à jour) n'ont pas de date de renouvellement : elles ne sont jamais périmées, seul `--force` les libère.
- **Ben** réserve aussi : `bin/stream vm reserve <vm> ben`, ou le bouton « Réserver pour moi » du **tableau de bord** https://vms.tdesk.dev.sonadresse.com (`infra/vm-dashboard/README.md`), qui permet aussi de forcer une action une fois malgré la réservation d'un chantier (`TDESK_VM_FORCE=1`, sans la lui prendre). Une session qui trouve sa VM réservée par `ben` attend ou lui demande.
- **Stack de test** : chaque chantier utilise **ses propres espaces de test** (comme `edge`/`edge2` pour la synchro) ; jamais de `bin/stack reset` d'un jeu utilisé par un autre chantier (`alice`, `bob`, `claire`, `ui`, `winui`, `large`) sans accord. Créer un espace : ajouter un jeu à `bin/stack` (voir `edge`).
- **Ports** : plage de Ben 8200-8299, en boucle locale ; noter tout nouveau port dans `CLAUDE.md`.

## 4. Avant de fusionner

- `bin/test fast` vert, plus les suites du domaine touché (`bin/test core`, `bin/test e2e`, ou une suite nommée) ; pour un changement transversal : `bin/test all`.
- Tests ajoutés pour toute nouveauté, et un test de non-régression pour tout bogue corrigé (`docs/tests/conventions.md`) ; catalogue mis à jour.
- Documentation en français à jour ; entrée datée dans `docs/journal.md` ; nouvel ADR si une décision structurante (numéro : prendre le suivant après `main` **et** les PR ouvertes — `gh pr list`, `git ls-tree` — ; en cas de collision, renuméroter à la fusion).
- Se mettre à jour sur `main` avant la fusion (`git fetch && git rebase origin/main`, ou fusion de `main` dans la branche) ; résoudre les conflits dans le worktree, relancer les tests concernés.
- Puis `bin/stream merge <nom>` (attend la CI, fusionne en « squash », supprime la branche distante, met à jour la copie principale) et `bin/stream done <nom>` (retire le worktree et sa branche locale, libère les VM du chantier).
- **Paseo** : les worktrees de chantier sont créés par `bin/stream`, pas par Paseo. Paseo les montre comme espaces de travail « worktree » mais ne les gère pas : son archivage automatique après fusion ne vaut que pour les worktrees qu'il crée lui-même (`~/.paseo/worktrees/…`, ouverts par « nouvel espace de travail en worktree »). Après `bin/stream done`, archiver l'espace de travail Paseo du chantier (application, ou `paseo workspace archive <id>`) : cela archive aussi sa session. Un worktree créé par Paseo pour une petite PR se retire par Paseo (`paseo worktree archive <nom>`), pas par `bin/stream done`.

## 5. Fichiers partagés entre chantiers

- `docs/journal.md` : ajouter ses entrées **à la fin** ; en cas de conflit, garder les deux.
- `docs/index.html`, `docs/point-d-etape.md` : une ligne par chantier ; conflits triviaux.
- `app/src/main/main.ts`, `core/crates/twake-sync/src/rpc.rs` : points de rencontre fréquents ; préférer de nouveaux fichiers et des modifications courtes.
- `CLAUDE.md` : statut du projet et règles ; un chantier ne le modifie que pour ce qui le concerne.
