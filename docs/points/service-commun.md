# Point d'étape — chantier « service-commun »

_Fichier de décisions entre Ben et la session du chantier « service-commun » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (questions rangées par thème et tenues à jour, identifiants jamais renumérotés, statuts, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : aucune, le chantier est mené par un contributeur extérieur (Michel-Marie Maudet)._

## Objet du chantier

- Préparer le service macOS (lot 10, ADR 037, accepté le 2026-12-30) sans copier de code : le moteur de synchronisation (`engine.rs`), l'API locale (`rpc.rs`) et la recherche plein texte (`search_rpc.rs`) du service Linux deviennent la bibliothèque `core/crates/twake-service`. Le service Linux s'en sert, le service macOS s'en servira aussi.
- Aucun changement de comportement sous Linux : c'est un déplacement de code, à une exception près, décrite dans « État ».
- Hors du chantier : le service Windows, qui garde son propre moteur et sa propre API (tuyau nommé).

## État

- **Déplacement** (`git mv`, l'historique suit) : `engine.rs`, `rpc.rs` et `search_rpc.rs` passent de `twake-sync` à `twake-service`. `twake-sync` garde le montage FUSE (`fs.rs`), le cache du noyau (`kcache.rs`) et la ligne de commande. Le calcul de l'état d'un élément (`item_state`), qui servait déjà au montage et à l'API, est déplacé sans modification.
- **La seule vraie modification** : le moteur et l'API ne connaissent plus le cache du noyau Linux. Ils parlent à une interface de deux fonctions, `Vfs` (`twake-service/src/vfs.rs`) : « l'arbre a changé dans la base, voici ce qui a disparu » et « tes chiffres pour l'état ». `KernelCache` la fournit sous Linux, avec les mêmes appels et les mêmes champs `kernel_cache` dans `status`.
- **À jour de `main`** au 2026-12-30 : ce que `main` a changé dans ces trois fichiers depuis le déplacement est repris.
- **Vérifié sous Linux** : suites lancées et résultats dans le journal (2026-12-24, « Service commun », et 2026-12-30). Les suites de bout en bout datent du 2026-12-24 ; elles n'ont pas été relancées depuis la reprise de `main`.

## Bibliothèque commune

- **Q1** `🔵 répondue` — **Le service Linux dans une bibliothèque.** Le moteur et l'API locale du service Linux passent dans une bibliothèque commune `twake-service`, sans changement de comportement. D'accord ?
  - *Recommandation* : oui. Sans cela, le service macOS devrait copier environ 1 800 lignes, et chaque correction du moteur serait à faire deux fois. Le service Windows pourra la rejoindre plus tard, sans urgence.
  - <u>**Réponse**</u> : ok (Ben, 2026-12-30, avec la Q4 de `points/macos.md`) ; dans sa propre PR, fusionnée une fois les tests du moteur et de bout en bout verts sur son serveur.
