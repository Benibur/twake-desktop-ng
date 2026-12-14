#!/usr/bin/env python3
"""Scenario (c), local half: N metadata changes made in the FUSE mount (stdlib only).

Only touches the top-level folders given with --roots, so that the server half
(server_changes.py, other folders) never collides with it. Deterministic (seed).
Mix for N=500: 60 mkdir, 100 create (small files), 60 small modifications (overwrite with
O_TRUNC: no download needed, works offline), 100 file renames, 60 file moves, 20 folder
renames, 10 folder moves, then deletions (unlink, and rmdir of a few local folders) up to N.
Prints a JSON summary: counts per kind, seconds.
Usage: local_changes.py <mount> <n> [--roots A,B,C] [--seed S]
"""
import json
import os
import random
import sys
import time
# Run tag: names stay unique when the scenario is replayed on the same instance.
TAG = format(int(time.time()) % 1000000, "x")


def main():
    mnt, n = sys.argv[1], int(sys.argv[2])
    roots = ["Projets", "Clients", "Comptabilité"]
    seed = 1
    args = sys.argv[3:]
    for i, a in enumerate(args):
        if a == "--roots":
            roots = args[i + 1].split(",")
        if a == "--seed":
            seed = int(args[i + 1])
    rnd = random.Random(seed)
    dirs, files, leaves = [], [], []
    for r in roots:
        for d, ds, fs in os.walk(os.path.join(mnt, r)):
            dirs.append(d)
            files += [os.path.join(d, f) for f in fs]
            if not ds and d.count("/") - mnt.count("/") == 4:
                leaves.append(d)
    dirs.sort()
    files.sort()
    leaves.sort()
    rnd.shuffle(files)
    # Leaf folders reserved for the folder renames/moves, never used as a destination before.
    rnd.shuffle(leaves)
    scale = n / 500
    deep = leaves[: round(30 * scale)]
    dirs = [d for d in dirs if d not in set(deep)]
    counts = {}
    done = 0
    t0 = time.monotonic()

    def count(kind, k=1):
        nonlocal done
        counts[kind] = counts.get(kind, 0) + k
        done += k

    def take_file():
        while files:
            f = files.pop()
            if os.path.exists(f):
                return f
        raise SystemExit("no file left")

    new_dirs = []
    for i in range(round(60 * scale)):
        p = os.path.join(rnd.choice(dirs), f"Nouveau dossier local {i:03d}-{TAG}")
        os.mkdir(p)
        new_dirs.append(p)
        count("mkdir")
    for i in range(round(100 * scale)):
        parent = rnd.choice(new_dirs) if i % 3 == 0 else rnd.choice(dirs)
        with open(os.path.join(parent, f"Créé localement {i:03d}-{TAG}.txt"), "w") as f:
            f.write(f"nouveau fichier local {i}\n")
        count("create")
    for i in range(round(60 * scale)):
        with open(take_file(), "w") as f:  # O_TRUNC: no need for the old content
            f.write(f"modifié localement {i}\n")
        count("modify")
    for i in range(round(100 * scale)):
        f = take_file()
        stem, ext = os.path.splitext(os.path.basename(f))
        os.rename(f, os.path.join(os.path.dirname(f), f"{stem} (renommé {i}-{TAG}){ext}"))
        count("rename_file")
    for i in range(round(60 * scale)):
        f = take_file()
        dest = rnd.choice(dirs)
        if dest == os.path.dirname(f):
            dest = rnd.choice(new_dirs)
        os.rename(f, os.path.join(dest, f"déplacé {i}-{TAG} - " + os.path.basename(f)))
        count("move_file")
    # Folders: the reserved leaf folders (depth 4).
    for i in range(round(20 * scale)):
        d = deep.pop()
        os.rename(d, d + f" (renommé {i}-{TAG})")
        count("rename_dir")
    for i in range(round(10 * scale)):
        d = deep.pop()
        dest = rnd.choice(new_dirs)
        os.rename(d, os.path.join(dest, os.path.basename(d)))
        count("move_dir")
    # rmdir of a few local folders emptied first (their files are moved out: counted as moves).
    for d in new_dirs[: round(5 * scale)]:
        for name in os.listdir(d):
            os.rename(os.path.join(d, name), os.path.join(os.path.dirname(d), "sorti - " + name))
            count("move_file")
        os.rmdir(d)
        count("rmdir")
    while done < n:
        os.unlink(take_file())
        count("unlink")
    print(json.dumps({"changes": done, "by_kind": counts, "seconds": round(time.monotonic() - t0, 3)},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()
