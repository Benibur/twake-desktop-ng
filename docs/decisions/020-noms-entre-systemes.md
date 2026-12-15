# 020 — Noms de fichiers entre systèmes (Linux, Windows, macOS)

_Date : 2026-12-15 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé. Répond à l'architecture § 4.7 (« noms incompatibles », casse,
normalisation Unicode, chemins longs)._

## Contexte
Le même Twake Drive est vu par des postes Linux (sensible à la casse, octets quelconques sauf `/` et NUL,
255 octets par nom), Windows (insensible à la casse, interdit `: * ? " < > | \`, les points et espaces finaux,
`CON`, `NUL`…, 255 unités UTF-16 par nom) et macOS (insensible à la casse par défaut, noms souvent envoyés en
**NFD**). Le serveur (cozy-stack) est sensible à la casse, n'interdit que `/`, NUL, CR, LF, `.` et `..`, et ne
limite pas la longueur (sauf stockage sur disque local, 255 octets).

## Décision proposée
1. **Le nom du serveur fait foi** : le client ne renomme jamais un élément sur le serveur dans le dos de
   l'utilisateur pour l'adapter à son système.
2. **Normalisation Unicode** : tout nom créé ou renommé sur le poste est envoyé en **NFC**. Les noms du serveur
   sont montrés tels quels ; une recherche par nom qui ne trouve rien d'exact retombe sur un nom
   **canoniquement équivalent** (même forme NFC) : « Café » tapé au clavier ouvre le « Cafe´ » envoyé par un Mac,
   et écrire sous l'autre graphie modifie le même fichier (pas de doublon).
3. **Casse** : sous Linux, « Rapport.txt » et « rapport.txt » sont deux fichiers, montrés tous les deux. En créer
   une telle paire sur le poste est permis, mais signalé (activité `name_warning`, raison `case`) : Windows et
   macOS ne peuvent pas les montrer sous le même nom. Les renommages qui ne changent que la casse sont envoyés.
4. **Restrictions propres à Windows** : sans effet sous Linux (noms montrés et créés tels quels), mais une
   création locale est signalée (`name_warning`, raison `windows`). Le VFS Windows garde son comportement (élément
   laissé en ligne seulement, avertissement) ; la règle est maintenant dans `twake-core::names`
   (`valid_windows_name`), partagée.
5. **Noms que Linux ne peut pas porter** (`/` ou NUL venant d'un autre système, `.`/`..`, nom vide, plus de 255
   octets) : montrés sous un **nom de substitution** (`/` → `∕`, NUL → `␀`, nom raccourci avec une empreinte
   courte et l'extension conservée), retrouvé par identité ; le nom du serveur est conservé tant que
   l'utilisateur ne le change pas (un déplacement garde le nom d'origine).
6. **Sur Windows et macOS (à faire avec leurs VFS)** : deux éléments qui ne diffèrent que par la casse ou la
   normalisation dans un même dossier → le second est montré avec un suffixe local, sans renommer le serveur.

## Conséquences
- Aucun renommage silencieux ; les cas non portables sont visibles dans l'activité (texte à afficher par
  l'interface : « ce nom posera problème sous Windows / macOS »).
- Recherche de repli : seulement pour les noms non ASCII ou porteurs d'un marqueur de substitution (pas de coût
  sur les recherches négatives ordinaires).
- Tests : `twake-core` (`names`, 3 tests), `ONLY=names tests/core/run.sh` (16 vérifications). Les noms de plus
  de 255 octets et ceux contenant `/` ne peuvent pas être créés sur la stack de test (stockage disque) : couverts
  par les tests unitaires seulement.
