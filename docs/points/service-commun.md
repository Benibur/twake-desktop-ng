# Point d'étape — chantier « service-commun »

_Fichier de décisions entre Ben et la session du chantier « service-commun » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Format : skill `points` de Ben (statuts, une section datée par passage, listes à puces, pas de tableaux, aucun retour à la ligne dans une puce). Session Paseo : aucune, le chantier est mené par un contributeur extérieur (Michel-Marie Maudet)._

## 1. Objet du chantier

- Préparer le service macOS (lot 10, ADR 035 proposé) sans copier de code : le moteur de synchronisation (`engine.rs`), l'API locale (`rpc.rs`) et la recherche plein texte (`search_rpc.rs`) du service Linux deviennent la bibliothèque `core/crates/twake-service`. Le service Linux s'en sert, le service macOS s'en servira aussi.
- Aucun changement de comportement sous Linux : c'est un déplacement de code, à une exception près, décrite au § 2.
- Hors du chantier : le service Windows, qui garde son propre moteur et sa propre API (tuyau nommé).

## 2. Ce qui a été fait

### 2026-12-26 — Le service macOS s'en sert

- **Interface élargie** : `Vfs` a maintenant sept fonctions. Les cinq nouvelles ont une réponse par défaut, celle de Linux ; seul le service macOS les fournit (contenus gardés par le système, libération de place, nom affiché d'un élément, méthodes `fp.*`).
- **Un changement visible sous Linux** : l'événement `status` part aussi quand la place occupée change et à la fin de chaque cycle. La place n'est comptée que si la base a changé, et jamais plus d'un dixième du temps. « Dernière synchronisation il y a… » et le nombre d'éléments suivis restaient ceux du dernier changement d'état. `twake-vfs-windows` a sa propre liste, pas modifiée : le même défaut doit s'y voir.
- **Vérifié sous Linux** sur le code final : 236 tests, `fmt`, `clippy` et 11 suites de bout en bout (liste au journal, 2026-12-26).

### 2026-12-24 — Mise en commun

- **Déplacement** (`git mv`, l'historique suit) : `engine.rs`, `rpc.rs` et `search_rpc.rs` passent de `twake-sync` à `twake-service`. `twake-sync` garde le montage FUSE (`fs.rs`), le cache du noyau (`kcache.rs`) et la ligne de commande.
- **La seule vraie modification** : le moteur et l'API ne connaissent plus le cache du noyau Linux. Ils parlent à une interface de deux fonctions, `Vfs` (`twake-service/src/vfs.rs`) : « l'arbre a changé dans la base, voici ce qui a disparu » et « tes chiffres pour l'état ». `KernelCache` la fournit sous Linux, avec les mêmes appels et les mêmes champs `kernel_cache` dans `status`.
- **Déplacé sans modification** : le calcul de l'état d'un élément (`item_state`), qui servait déjà au montage et à l'API.
- **Vérifications faites** : voir le journal (2026-12-24, « Service commun »), avec les suites lancées et leurs résultats.

## 3. Questions pour Ben

- **Q1** `🟠 à répondre` — Le moteur et l'API locale du service Linux passent dans une bibliothèque commune `twake-service`, sans changement de comportement. D'accord ?
  - *Recommandation* : oui. Sans cela, le service macOS devrait copier environ 1 900 lignes, et chaque correction du moteur serait à faire deux fois. Le service Windows pourra la rejoindre plus tard, sans urgence.
  - <u>**Réponse**</u> :
