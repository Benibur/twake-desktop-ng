# Organisation du travail : chantiers, worktrees, pull requests

_Décidé par Ben le 2026-12-23. S'applique aux sessions Claude Code comme aux contributeurs humains. Les ressources du serveur de Ben (VM, stack de test, publication) sont décrites dans `acces-et-outils.md` ; le circuit de contribution général dans `CONTRIBUTING.md`._

## 1. Principes

- **Un chantier = une session (ou une personne) = une branche `stream/<nom>` = un worktree** dans `~/dev/twake-desktop-wt/<nom>/`.
- **La copie principale `~/dev/twake-desktop` reste sur `main`, propre** : on n'y travaille pas, on ne fait que la mettre à jour (`git pull --ff-only`). Le site de documentation et la maquette sont servis depuis cette copie : ils montrent l'état de `main`.
- **`main` est protégée** : on n'y pousse jamais directement ; tout passe par une **pull request** dont la CI doit être verte (tâches `lint`, `rust`, `app`, `e2e-app`, `linux-packages`, `windows-packages`), historique linéaire (fusion par « squash »).
- **Fusion (décision A)** : la session du chantier fusionne elle-même sa PR quand la CI est verte **et** que les tests de son domaine passent sur le serveur (voir § 4), puis le signale à Ben. **Exception** : sécurité, chiffrement, gestion des jetons ou des clés → la PR attend la relecture de Ben.
- **Décisions de Ben** : chaque chantier a son propre fichier `docs/points/<nom>.md` ; `docs/point-d-etape.md` n'est plus que l'index de ces fichiers.

**Réglages GitHub appliqués le 2026-12-23** (Ben, oui) : `main` protégée (PR obligatoire sans relecture imposée, tâches de CI requises ci-dessus, administrateurs compris, historique linéaire, conversations résolues, ni force-push ni suppression) ; seule la fusion « squash » est permise ; branche supprimée après fusion ; signalement privé de vulnérabilités ; alertes et correctifs de sécurité Dependabot ; étiquettes `bogue` et `demande`.

## 2. Démarrer un chantier (nouvelle session)

1. Depuis la copie principale : `cd ~/dev/twake-desktop && git pull --ff-only && bin/stream new <nom>` (nom court en minuscules, ex. `index-plein-texte`). Cela crée le worktree, la branche `stream/<nom>` et le fichier `docs/points/<nom>.md` (copie de `docs/points/_modele.md`).
2. Travailler **uniquement** dans `~/dev/twake-desktop-wt/<nom>/` : `pnpm install --frozen-lockfile` (le magasin pnpm partagé est déjà configuré) ; Rust dans le conteneur `tdesk-rust:22.04` (chaque worktree a son propre `core/target`, compter quelques Go).
3. Premier commit : ajouter le chantier à l'index `docs/point-d-etape.md` et à `docs/index.html` (rubrique « Chantiers »), remplir la section 1 de `docs/points/<nom>.md`.
4. Ouvrir tôt la PR en brouillon : `bin/stream pr <nom>` (la CI tourne à chaque poussée).

**Phrase à coller au début d'une nouvelle discussion** (exemple) :

> Tu travailles sur Twake Desktop NG. Lis `CLAUDE.md` et `docs/organisation.md`, puis démarre le chantier « index-plein-texte » (`bin/stream new index-plein-texte`) et travaille dans son worktree. Spécification : `docs/specs/index-plein-texte.md`. Mes décisions passent par `docs/points/index-plein-texte.md`.

## 3. Ressources partagées du serveur

- **Tests lourds** (e2e, `tests/core`, mesures) : toujours sous `flock /tmp/tdesk-e2e.lock <commande>` (déjà fait par `bin/test`) : un seul à la fois sur le serveur.
- **VM** (`ubuntu`, `fedora`, `windows`) : une seule session à la fois. Avant de s'en servir : `bin/stream vm reserve <vm> <nom>` (refusé si un autre chantier la tient : attendre ou demander à Ben) ; après : `bin/stream vm release <vm> <nom>`. `bin/stream vm status` dit qui tient quoi. Laisser la VM dans l'état décrit par `acces-et-outils.md` (application installée, connectée, réseau rétabli). Jamais `bin/vm start` (efface l'état), toujours `bin/vm resume`.
- **Stack de test** : chaque chantier utilise **ses propres espaces de test** (comme `edge`/`edge2` pour la synchro) ; jamais de `bin/stack reset` d'un jeu utilisé par un autre chantier (`alice`, `bob`, `claire`, `ui`, `winui`, `large`) sans accord. Créer un espace : ajouter un jeu à `bin/stack` (voir `edge`).
- **Ports** : plage de Ben 8200-8299, en boucle locale ; noter tout nouveau port dans `CLAUDE.md`.

## 4. Avant de fusionner

- `bin/test fast` vert, plus les suites du domaine touché (`bin/test core`, `bin/test e2e`, ou une suite nommée) ; pour un changement transversal : `bin/test all`.
- Tests ajoutés pour toute nouveauté, et un test de non-régression pour tout bogue corrigé (`docs/tests/conventions.md`) ; catalogue mis à jour.
- Documentation en français à jour ; entrée datée dans `docs/journal.md` ; nouvel ADR si une décision structurante (numéro : prendre le suivant après `main` **et** les PR ouvertes — `gh pr list`, `git ls-tree` — ; en cas de collision, renuméroter à la fusion).
- Se mettre à jour sur `main` avant la fusion (`git fetch && git rebase origin/main`, ou fusion de `main` dans la branche) ; résoudre les conflits dans le worktree, relancer les tests concernés.
- Puis `bin/stream merge <nom>` (attend la CI, fusionne en « squash », supprime la branche distante, met à jour la copie principale) et `bin/stream done <nom>` (retire le worktree, libère les VM du chantier).

## 5. Fichiers partagés entre chantiers

- `docs/journal.md` : ajouter ses entrées **à la fin** ; en cas de conflit, garder les deux.
- `docs/index.html`, `docs/point-d-etape.md` : une ligne par chantier ; conflits triviaux.
- `app/src/main/main.ts`, `core/crates/twake-sync/src/rpc.rs` : points de rencontre fréquents ; préférer de nouveaux fichiers et des modifications courtes.
- `CLAUDE.md` : statut du projet et règles ; un chantier ne le modifie que pour ce qui le concerne.
