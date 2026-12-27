# 038 — Worktrees des chantiers : créés et retirés par Paseo

_Date : 2026-12-27 — Statut : **accepté** (Ben, Q23 de `~/dev/agent-workflow/points.md` : « ok pour ton organisation, mets-la en place »). Remplace la création des worktrees par `bin/stream new` pour les sessions Paseo (organisation du 2026-12-23)._

## Contexte

Deux mécanismes créaient chacun un worktree pour le même chantier :

- Paseo, quand l'espace de travail est ouvert en isolation « worktree » (`~/.paseo/worktrees/<empreinte>/<nom au hasard>`) ;
- `bin/stream new`, que la session lançait ensuite (`~/dev/twake-desktop-wt/<nom>`).

On se retrouvait avec deux copies par chantier, la session déclarée dans un dossier et le travail dans l'autre. Le Carnet de dev ne savait plus quelle session prévenir (exemple : `rapid-quail` sur `stream/robustesse-sync-fuzz` à côté de `robustesse`).

Ce que fait Paseo 0.22.3, vérifié dans son code (analyse complète : `~/dev/agent-workflow/docs/worktrees-paseo.md`) :

- **Création du worktree** :
  - branche partie de `origin/main`, renommée au premier message de la session par un nom qu'invente un LLM ;
  - le style de ce nom se règle dans `paseo.json` ;
  - les commandes `worktree.setup` de `paseo.json` tournent à la création.
- **Archivage de l'espace de travail** :
  - vérifie les fichiers non commités ;
  - lance les commandes `worktree.teardown`, puis supprime le dossier ;
  - ne supprime jamais la branche, et ne touche jamais un dossier que Paseo n'a pas créé.

## Décision

- **Paseo crée et retire les worktrees des sessions.** Ben ouvre l'espace de travail en isolation « worktree » et l'archive à la fin. Une session ne crée jamais de second worktree pour elle-même.
- **`paseo.json`** à la racine du dépôt :
  - les branches s'appellent `stream/<nom>` ;
  - `bin/stream setup` installe les dépendances à la création ;
  - `bin/stream teardown` libère à l'archivage les VM tenues par le chantier.
- **`bin/stream adopt`** : la session le lance au début du chantier. Il déduit le nom de la branche et crée `docs/points/<nom>.md` avec l'identifiant de la session.
  - Il ne peut pas tourner à la création : la branche n'a pas encore son nom définitif, elle n'est renommée qu'au premier message.
- **`bin/stream pr / merge / done`** retrouvent le worktree par sa branche.
  - `done`, sur un worktree de Paseo, ne fait que libérer les VM : c'est l'archivage qui retire le dossier.
- **`bin/stream prune`** supprime les branches locales `stream/*` dont la PR est fusionnée et qu'aucun worktree n'utilise. Paseo, lui, garde les branches.
- **`bin/stream new`** reste pour qui travaille sans Paseo.

## Conséquences

- Le dossier de la session, sa branche et son fichier de décisions coïncident. Le Carnet de dev prévient la bonne session sans demander.
- Les worktrees des sessions sont sous `~/.paseo/worktrees/` (noms au hasard). Le nom du chantier est celui de la branche.
- Les doublons existants se trient chantier par chantier, avec leurs sessions.
- Non vérifié : si l'application Paseo permet de saisir le nom de branche à la création (la ligne de commande le permet : `paseo workspace create --isolation worktree --new-branch stream/<nom>`).
