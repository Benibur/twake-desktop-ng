#!/usr/bin/env python3
"""Generate the 'large' dataset tree: 100 000 elements (5 000 folders + 95 000 small files).

Deterministic (fixed seed): two runs produce byte-identical trees. Stdlib only, runs on the host:
    python3 -I infra/datasets/large/generate.py [outdir]     (default: infra/datasets/large/tree)
The tree (~0.5 GB) is git-ignored; this script is the versioned source of truth.

Shape (realistic office drive, depth 1 to 4):
- 12 top-level folders, 120 second-level, 3 600 third-level, 1 268 fourth-level = 5 000 folders;
- 95 000 files spread over every folder (deeper folders get more), names unique per folder;
- sizes: 5 % empty, 60 % 0.1-4 KB, 30 % 4-12 KB, 5 % 12-20 KB (about 4.4 KB on average);
- varied names: French words with accents, other scripts (日本語, Ελληνικά, кириллица), spaces,
  apostrophes, parentheses, dates, version suffixes, a few emoji; NFC-normalized UTF-8.
Each file starts with its own path, so every content (and md5) is distinct.
"""
import os
import random
import shutil
import sys
import unicodedata

SEED = 20261214
N_DIRS = (12, 120, 3600, 1268)  # per depth: 5 000 folders
N_FILES = 95_000
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "tree")

TOP = ["Projets", "Comptabilité", "Ressources humaines", "Clients", "Marketing", "Juridique",
       "Développement", "Équipe", "Archives", "Photos", "Documents partagés", "Réunions"]
WORDS = ["réunion", "compte rendu", "budget", "prévisionnel", "été", "hiver", "créé", "ébauche",
         "version", "finale", "révision", "contrat", "facture", "devis", "présentation", "rapport",
         "étude", "Noël", "façade", "garçon", "œuvre", "hôtel", "forêt", "château", "brûlé", "naïf",
         "coût", "élève", "îlot", "déjà", "à faire", "suivi", "planning", "rétroplanning",
         "fournisseur", "Straße", "Ünïcödé", "日本語", "资料", "Ελληνικά", "кириллица", "señal",
         "café", "crème", "pâte", "mémo", "notes", "brouillon", "copie", "l'équipe", "d'été",
         "client", "projet", "lot", "phase", "jalon", "maquette", "spécification", "recette",
         "tests", "procès-verbal", "annexe", "export", "import", "données", "relevé", "bilan"]
PLACES = ["Paris", "Lyon", "Montréal", "Genève", "Bruxelles", "Nantes", "Besançon", "Orléans",
          "Saint-Étienne", "Zürich", "Köln", "São Paulo", "Kraków", "Reykjavík"]
EXTS = [".txt"] * 6 + [".md"] * 4 + [".csv"] * 3 + [".json"] * 2 + [".log", ".xml", ".html",
                                                                    ".svg", ".ics", ".vcf"]
EMOJI = ["🎉", "📁", "✅", "🚀"]
LOREM = (
    "Le comité de pilotage s'est réuni pour examiner l'avancement du projet. Les échéances "
    "du deuxième trimestre sont confirmées ; l'équipe prévoit une recette fonctionnelle avant "
    "l'été. Points d'attention : coût des licences, disponibilité des développeurs, migration "
    "des données historiques. Décision : valider la maquette et lancer la phase de réalisation. "
    "Prochaine réunion à Besançon, ordre du jour envoyé par courriel. Œuvre collective, café "
    "et crème brûlée offerts. Straße, señal, 日本語のテキスト, Ελληνικά, кириллица.\n"
)


def nfc(s):
    return unicodedata.normalize("NFC", s)


def main():
    rnd = random.Random(SEED)
    block = (LOREM * (64 * 1024 // len(LOREM) + 2)).encode()

    def dir_name(depth):
        r = rnd.random()
        if depth == 2:
            return f"{rnd.randint(2019, 2027)} — {rnd.choice(WORDS).capitalize()}"
        if r < 0.25:
            return f"{rnd.choice(WORDS).capitalize()} {rnd.choice(PLACES)}"
        if r < 0.5:
            return f"{rnd.randint(1, 99):02d} {rnd.choice(WORDS).capitalize()}"
        if r < 0.75:
            return f"{rnd.choice(WORDS).capitalize()} {rnd.choice(WORDS)}"
        if r < 0.98:
            return f"Client {rnd.choice(PLACES)} ({rnd.randint(1, 500)})"
        return f"{rnd.choice(EMOJI)} {rnd.choice(WORDS)}"

    def file_name():
        r = rnd.random()
        ext = rnd.choice(EXTS)
        w1, w2 = rnd.choice(WORDS), rnd.choice(WORDS)
        if r < 0.3:
            base = f"{w1.capitalize()} {w2} {rnd.randint(2019, 2027)}-{rnd.randint(1, 12):02d}-{rnd.randint(1, 28):02d}"
        elif r < 0.55:
            base = f"{w1.capitalize()} v{rnd.randint(1, 9)}.{rnd.randint(0, 20)}"
        elif r < 0.75:
            base = f"{w1}_{w2}_{rnd.randint(1, 99999):05d}"
        elif r < 0.9:
            base = f"{w1.capitalize()} ({rnd.choice(PLACES)})"
        elif r < 0.99:
            base = f"{w1.capitalize()} - {w2} - copie {rnd.randint(1, 9)}"
        else:
            base = f"{rnd.choice(EMOJI)} {w1}"
        return base + ext

    def size():
        r = rnd.random()
        if r < 0.05:
            return 0
        if r < 0.65:
            return rnd.randint(100, 4096)
        if r < 0.95:
            return rnd.randint(4097, 12288)
        return rnd.randint(12289, 20480)

    def unique(names, name):
        name = nfc(name)
        if name not in names:
            names.add(name)
            return name
        stem, dot, ext = name.rpartition(".")
        if not dot or "/" in ext or " " in ext:
            stem, ext = name, ""
        i = 2
        while True:
            cand = f"{stem} ({i}).{ext}" if ext else f"{stem} ({i})"
            if cand not in names:
                names.add(cand)
                return cand
            i += 1

    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    # Folders, level by level: (path, depth); `names[path]` = names used in that folder.
    names = {OUT: set()}
    levels = [[(OUT, 0)]]
    for depth, count in enumerate(N_DIRS, start=1):
        level = []
        parents = levels[-1]
        for i in range(count):
            if depth == 1:
                parent = OUT
                name = unique(names[OUT], TOP[i])
            else:
                # Even spread for depths 2-3, random parents for depth 4 (some get none).
                parent = parents[i % len(parents)][0] if depth < 4 else rnd.choice(parents)[0]
                name = unique(names[parent], dir_name(depth))
            path = os.path.join(parent, name)
            os.mkdir(path)
            names[path] = set()
            level.append((path, depth))
        levels.append(level)
    dirs = [d for lvl in levels[1:] for d in lvl]
    weights = [{1: 1, 2: 2, 3: 4, 4: 4}[depth] for _, depth in dirs]
    total = 0
    for k in range(N_FILES):
        parent = rnd.choices(dirs, weights)[0][0]
        name = unique(names[parent], file_name())
        path = os.path.join(parent, name)
        n = size()
        header = f"{os.path.relpath(path, OUT)}\n#{k}\n".encode()
        off = rnd.randrange(0, 32 * 1024)
        data = (header + block[off:off + n])[:n]
        with open(path, "wb") as f:
            f.write(data)
        total += n
    print(f"{OUT}: {len(dirs)} folders, {N_FILES} files, {total} bytes "
          f"({total / N_FILES:.0f} bytes on average)")


if __name__ == "__main__":
    main()
