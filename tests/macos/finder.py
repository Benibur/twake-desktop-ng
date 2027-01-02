#!/usr/bin/env python3
"""« Twake Drive » in the Finder of this Mac, end to end: the signed application, macOS, the service, a real server.

What a user does in the folder, what somebody else does at Twake meanwhile, and what each side ends up with. Everything
happens in a space made for the run (tests/macos/stack.sh), in an account of its own, both removed at the end: neither the
other accounts of this Mac nor their folders are touched.

Usage: python3 -I tests/macos/finder.py [scenario...]     (all but `big` by default; `list` names them)
Needs: Docker, a Mac with a signed development application. Once:
         SIGN_ID=<identity> TEAM=<Apple team> macos/build.sh
       then System Settings > General > Login Items & Extensions > File Providers: turn on the application.
Env:   TDESK_FINDER_APP     another application than ~/Applications/Twake Desktop NG Dev.app (a package built with DEV=1)
       TDESK_FINDER_KEEP=1  leaves the server and the account for a look at the folder; the next run starts afresh
Exit code: 0 all good, 1 something failed, 2 the tests could not run.
"""
import fcntl
import glob
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import unicodedata
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bench import ROOT, Account, App, Refused, Relay, Server, stack  # noqa: E402

APP = os.path.expanduser(os.environ.get("TDESK_FINDER_APP", "~/Applications/Twake Desktop NG Dev.app"))
TOGETHER, ALONE, BY_NAME = {}, {}, {}  # scenarios: at the same time; one by one (they stop the account); only when asked for
printing = threading.Lock()
NFC = "NFC"
# Seconds before a scenario gives something up. Not a limit for the product: on a Mac that compiles meanwhile, macOS alone
# takes half a minute to pass a deletion on. Each line says how long it took; `big` has limits of its own.
PATIENCE = 120


def scenario(title, group=TOGETHER):
    def add(f):
        group[f.__name__] = (title, f)
        return f
    return add


class Place:
    """The folder of a scenario, on the Mac and at Twake, and what was checked there."""

    def __init__(self, name, account, server, relay):
        self.account, self.server, self.relay = account, server, relay
        self.lines, self.passed, self.failed = [], 0, 0
        self.name = f"{name}-{int(time.time())}"
        self.id = server.mkdir(ROOT, self.name)
        self.wait(lambda: self.exists(), "le dossier créé chez Twake est dans le Finder")

    # What was seen
    def check(self, ok, what):
        self.passed, self.failed = self.passed + bool(ok), self.failed + (not ok)
        self.lines.append(f"  {'ok   ' if ok else 'ÉCHEC'} {what}")
        return ok

    def info(self, what):
        self.lines.append(f"        {what}")

    def wait(self, condition, what, timeout=PATIENCE):
        """Checks that `condition` comes true in time. Nothing there yet is no failure."""
        start, last = time.time(), None
        while time.time() - start < timeout:
            try:
                if seen := condition():
                    self.check(True, f"{what} ({time.time() - start:.1f} s)")
                    return seen
                last = None
            except (Refused, KeyError) as e:
                last = repr(e)
            time.sleep(0.05)
        self.check(False, f"{what} (pas en {timeout} s{f' ; {last}' if last else ''})")
        return None

    def settle(self):
        """Nothing left to send. The other scenarios send too."""
        def quiet():
            status = self.account.service("status")
            return status["pending_ops"] == 0 and status["state"] == "up_to_date"
        end = time.time() + PATIENCE
        while not quiet():
            if time.time() > end:
                return self.check(False, f"plus rien à envoyer : {self.account.service('status')}")
            time.sleep(0.1)
        return True

    # On the Mac
    def path(self, *parts):
        return self.account.path(self.name, *parts)

    def do(self, op, *parts, **fields):
        """An operation of macos/Dev/main.swift on something of this folder."""
        return self.account(op, path=self.path(*parts), **fields)

    def exists(self, *parts):
        return self.do("exists", *parts)

    def ls(self, *parts):
        return sorted(unicodedata.normalize(NFC, n) for n in self.do("ls", *parts) if n != ".DS_Store")

    def read(self, *parts):
        return self.do("read", *parts)["text"]

    def here(self, *parts):
        """Downloaded."""
        return self.do("stat", *parts)["downloaded"]

    def move(self, a, b):
        self.do("rename", *a, to=self.path(*b))

    # At Twake
    def names(self, folder=None):
        return sorted(self.server.ls(folder or self.id))

    def item(self, name, folder=None):
        return self.server.ls(folder or self.id)[name]

    def text(self, item):
        return self.server.content(item).decode()

    def trashed(self, item):
        return self.server.get(item)["trashed"]


# ------------------------------------------------------------------------------------ at the same time

@scenario("Lire, et voir ce qui change chez Twake")
def read(t):
    a, folder = t.server.upload(t.id, "a.txt", b"bonjour"), t.server.mkdir(t.id, "D")
    t.server.upload(folder, "dedans.txt", b"x" * 3000)
    t.wait(lambda: t.ls() == ["D", "a.txt"], "les éléments apparaissent")
    seen = t.do("stat", "a.txt")
    t.check(not seen["downloaded"] and seen["size"] == 7, "pas encore téléchargé, taille connue")
    t.check(t.read("a.txt") == "bonjour" and t.here("a.txt"), "téléchargé à la lecture, puis gardé")
    t.check(t.read("D", "dedans.txt") == "x" * 3000, "de même dans un sous-dossier")
    t.server.write(a, b"bonsoir, monde")
    t.wait(lambda: t.read("a.txt") == "bonsoir, monde", "contenu changé chez Twake")
    t.server.patch(a, name="b.txt")
    t.wait(lambda: t.ls() == ["D", "b.txt"], "renommé chez Twake")
    t.server.patch(a, dir_id=folder)
    t.wait(lambda: "b.txt" in t.ls("D") and t.ls() == ["D"], "déplacé chez Twake")
    t.server.trash(a)
    t.wait(lambda: "b.txt" not in t.ls("D"), "supprimé chez Twake")
    t.server.restore(a)
    t.wait(lambda: t.read("D", "b.txt") == "bonsoir, monde", "restauré chez Twake, avec son contenu")


@scenario("Enregistrer, de toutes les façons")
def save(t):
    t.do("create", "n.txt", text="un")
    t.wait(lambda: t.text(t.item("n.txt")) == "un", "fichier créé")
    n = t.item("n.txt")
    for op, given, whole, what in (("append", " deux", "un deux", "ajout à la fin"), ("write", "trois", "trois", "réécriture sur place"),
                                   ("save", "quatre", "quatre", "enregistrement atomique")):
        t.do(op, "n.txt", text=given)
        t.wait(lambda: t.text(n) == whole and t.names() == ["n.txt"], f"{what} : même document chez Twake")
    # What macOS asks for depends on what it knows of the new file when it takes the place of the other one.
    for text, age, what in (("cinq", None, "un autre fichier renommé par-dessus"), ("six", "vu", "de même quand macOS le connaît déjà"),
                            ("sept", "envoyé", "de même quand il est déjà chez Twake"),
                            ("huit", "libéré", "de même quand son contenu n'est plus sur ce Mac")):
        t.do("create", "neuf", text=text)
        if age == "vu":
            time.sleep(1)  # the case itself, macOS tells nobody
        elif age:
            t.wait(lambda: "neuf" in t.names(), "fichier neuf envoyé")
            sent = t.item("neuf")
            t.settle()
        if age == "libéré":
            t.wait(lambda: t.do("evict", "neuf") and not t.here("neuf"), "puis libéré")
        t.move(["neuf"], ["n.txt"])
        t.wait(lambda: t.text(n) == text and t.names() == ["n.txt"], f"{what} : même document")
        if age in ("envoyé", "libéré"):
            t.wait(lambda: t.trashed(sent), "le document du fichier neuf : à la corbeille")
    t.do("rm", "n.txt")
    t.do("create", "n.txt", text="neuf")
    t.wait(lambda: t.text(n) == "neuf" and t.names() == ["n.txt"], "supprimé puis écrit de nouveau aussitôt : même document")
    t.move(["n.txt"], ["n.txt~"])
    t.do("create", "n.txt", text="dix")
    t.do("rm", "n.txt~")
    t.wait(lambda: t.text(n) == "dix" and t.names() == ["n.txt"], "original mis de côté (vim) : même document")
    t.do("create", "neuf", text="onze")
    t.do("swap", "neuf", to=t.path("n.txt"))
    t.do("rm", "neuf")
    t.wait(lambda: t.text(n) == "onze" and t.names() == ["n.txt"], "échange des deux fichiers (TextEdit, Aperçu) : même document")
    # For macOS the document is the file that has the name, when the same program renames one and writes the other.
    kept = {"n.txt": "onze"}
    for old, text, age, what in (("ancien.txt", "douze", 0, "l'original renommé, puis un autre écrit sous son nom"),
                                 ("plus ancien.txt", "treize", 1, "de même quand macOS a déjà vu le nouveau nom")):
        t.settle()
        t.move(["n.txt"], [old])
        time.sleep(age)
        t.do("create", "n.txt", text=text)
        kept[old], kept["n.txt"] = kept["n.txt"], text
        t.wait(lambda: {name: t.text(t.item(name)) for name in t.names()} == kept, f"{what} : aucun des deux ne manque")
        t.check(t.text(n) == text, "le document suit le nom")
    t.settle()
    t.check({name: t.read(name) for name in t.ls()} == kept, "les mêmes sur le Mac")


@scenario("Enregistrer comme Word")
def word(t):
    doc = t.server.upload(t.id, "Rapport.docx", b"v1")
    t.wait(lambda: t.read("Rapport.docx") == "v1", "document ouvert")
    for n, writing, what in ((2, 0, "enregistrement rapide"), (3, 1.5, "enregistrement lent")):
        t.do("create", "~$pport.docx", text="verrou")
        t.do("create", f"~WRD000{n}.tmp", text=f"v{n}")
        time.sleep(writing)
        t.move(["Rapport.docx"], ["~WRL0002.tmp"])
        t.move([f"~WRD000{n}.tmp"], ["Rapport.docx"])
        time.sleep(0.3)
        t.do("rm", "~WRL0002.tmp")
        t.do("rm", "~$pport.docx")
        t.wait(lambda: t.text(doc) == f"v{n}" and t.names() == ["Rapport.docx"], f"{what} : même document chez Twake")
        t.settle()
    t.check(t.ls() == ["Rapport.docx"] and t.read("Rapport.docx") == "v3", "rien d'autre dans le dossier")


@scenario("Dossiers : créer, déplacer, copier")
def folders(t):
    t.do("mkdir", "A")
    t.do("mkdir", "A", "B")
    for i in range(20):
        t.do("create", "A", "B", f"f{i}.txt", text=str(i))
    t.wait(lambda: len(t.names(t.item("B", t.item("A")))) == 20, "deux dossiers et 20 fichiers envoyés")
    b = t.item("B", t.item("A"))
    t.move(["A", "B", "f1.txt"], ["f1 bis.txt"])
    t.wait(lambda: t.names() == ["A", "f1 bis.txt"], "fichier déplacé et renommé")
    t.move(["A", "B"], ["C"])
    t.wait(lambda: t.names() == ["A", "C", "f1 bis.txt"] and t.item("C") == b, "dossier déplacé : même dossier chez Twake")
    t.do("copy", "C", to=t.path("C copie"))
    t.wait(lambda: len(t.names(t.item("C copie"))) == 19, "dossier copié")
    t.settle()
    t.check(t.ls() == ["A", "C", "C copie", "f1 bis.txt"] and len(t.ls("C copie")) == 19, "mêmes éléments sur le Mac")


@scenario("Noms : accents, majuscules, emoji, longueur")
def names(t):
    apart = unicodedata.normalize("NFD", "Été à Noël.txt")
    t.do("create", apart, text="é")
    t.wait(lambda: t.names() == ["Été à Noël.txt"], "accents décomposés par le Mac : composés chez Twake")
    e = t.item("Été à Noël.txt")
    t.move([apart], ["ÉTÉ À NOËL.txt"])
    t.wait(lambda: t.names() == ["ÉTÉ À NOËL.txt"] and t.item("ÉTÉ À NOËL.txt") == e, "seules les majuscules changent : renommé")
    odd = ("Emoji 🎄 et espaces  .txt", "é" * 120 + ".txt")
    for n in odd:
        t.do("create", n, text="x")
    t.wait(lambda: set(odd) <= set(t.names()), "emoji, espaces doubles, nom de 124 lettres")
    t.server.upload(t.id, "a:b.txt", b"deux points")
    t.wait(lambda: any(n.startswith("a") and t.read(n) == "deux points" for n in t.ls()), "« : » dans un nom de Twake : lisible ici")


@scenario("Noms que macOS confond : numérotés ici, jamais renommés chez Twake")
def alike(t):
    small = t.server.upload(t.id, "casse.txt", b"petit")
    t.server.upload(t.id, "casse (2).txt", b"vrai deux")
    t.server.upload(t.id, "été.txt", b"NFC")
    # The first one known here keeps its name.
    t.wait(lambda: t.ls() == ["casse (2).txt", "casse.txt", "été.txt"], "trois noms différents")
    big = t.server.upload(t.id, "Casse.txt", b"GRAND")
    t.server.upload(t.id, unicodedata.normalize("NFD", "été.txt"), b"NFD")
    given = {"casse.txt": "petit", "Casse (3).txt": "GRAND", "casse (2).txt": "vrai deux", "été.txt": "NFC", "été (2).txt": "NFD"}
    t.wait(lambda: t.ls() == sorted(given), "puis deux que macOS confond avec eux : chacun son nom")
    t.check({n: t.read(n) for n in given} == given, "chacun son contenu")
    server = t.names()
    t.do("save", "Casse (3).txt", text="enregistré")
    t.wait(lambda: t.text(big) == "enregistré", "enregistré ici : même document chez Twake")
    t.do("mkdir", "Ailleurs")
    t.move(["Casse (3).txt"], ["Ailleurs", "Casse (3).txt"])
    t.wait(lambda: t.names(t.item("Ailleurs")) == ["Casse.txt"], "déplacé : Twake garde son nom")
    t.wait(lambda: t.ls("Ailleurs") == ["Casse.txt"], "et le numéro disparaît ici")
    t.server.patch(big, dir_id=t.id)
    t.wait(lambda: t.ls() == sorted([*given, "Ailleurs"]), "revenu depuis le web : numéroté de nouveau")
    t.server.trash(small)
    t.wait(lambda: "casse.txt" not in t.ls() and "Casse (3).txt" in t.ls(), "le premier supprimé : les autres gardent leur nom")
    t.settle()
    t.check(t.names() == sorted({*server, "Ailleurs"} - {"casse.txt"}), "rien de renommé chez Twake")


@scenario("Corbeille : jeter, remettre, vider")
def trash(t):
    f, folder = t.server.upload(t.id, "jeter.txt", b"contenu"), t.server.mkdir(t.id, "Dossier")
    inside = t.server.upload(folder, "dedans.txt", b"dedans")
    t.wait(lambda: t.ls() == ["Dossier", "jeter.txt"], "éléments présents")
    place = t.do("trash", "jeter.txt")
    t.wait(lambda: t.trashed(f), "jeté ici : dans la corbeille de Twake")
    t.check(t.account("read", path=place)["text"] == "contenu", "lisible dans la corbeille du Mac")
    t.account("rename", path=place, to=t.path("jeter.txt"))
    t.wait(lambda: not t.trashed(f) and t.server.get(f)["dir_id"] == t.id, "remis : même document, à sa place")
    place = t.do("trash", "Dossier")
    t.wait(lambda: t.trashed(folder), "dossier jeté")
    t.settle()
    t.check(t.account("ls", path=place) == ["dedans.txt"], "son contenu est visible dans la corbeille")
    t.account("rename", path=place, to=t.path("Dossier"))
    t.wait(lambda: not t.trashed(folder) and t.read("Dossier", "dedans.txt") == "dedans", "remis avec son contenu")
    place = t.do("trash", "jeter.txt")
    t.wait(lambda: t.trashed(f), "jeté de nouveau")
    t.settle()
    t.account("rm", path=place)
    t.wait(lambda: not t.account("exists", path=place), "vidé de la corbeille du Mac")
    time.sleep(3)  # nothing to wait for: macOS asks for the deletion now
    t.check(t.trashed(f) and not t.account("exists", path=place), "Twake le garde dans la sienne, et il ne revient pas ici")
    t.server.restore(f)
    t.wait(lambda: t.read("jeter.txt") == "contenu", "restauré depuis le web : il revient")
    t.server.trash(inside)
    t.wait(lambda: t.ls("Dossier") == [], "jeté depuis le web : il quitte le dossier")
    t.wait(lambda: any(n.startswith("dedans") for n in t.account("ls", path=t.account.path(".Trash"))), "et rejoint la corbeille du Mac")


@scenario("Corbeille : deux fois le même nom")
def trash_twice(t):
    n, bin_ = f"meme-{t.name}.txt", t.account.path(".Trash")
    a, b = t.server.mkdir(t.id, "A"), t.server.mkdir(t.id, "B")
    f, g = t.server.upload(a, n, b"de A"), t.server.upload(b, n, b"de B")
    t.wait(lambda: t.ls("A") == [n] and t.ls("B") == [n], "un fichier de même nom dans deux dossiers")
    x, y = t.do("trash", "A", n), t.do("trash", "B", n)
    t.wait(lambda: t.trashed(f) and t.trashed(g), "jetés tous les deux")
    t.settle()
    t.check([t.account("read", path=p)["text"] for p in (x, y)] == ["de A", "de B"], "chacun sa place et son contenu dans la corbeille")
    t.account("rename", path=y, to=t.path("B", n))
    t.account("rename", path=x, to=t.path("A", n))
    for item, parent, k in ((f, a, "A"), (g, b, "B")):
        t.wait(lambda: not t.trashed(item) and t.server.get(item)["dir_id"] == parent and t.server.get(item)["name"] == n, f"{k} : remis à sa place, sous son nom")
        t.check(t.read(k, n) == f"de {k}", f"{k} : avec son contenu")
    web = f"web-{t.name}.txt"
    both = [t.server.upload(d, web, b"w") for d in (a, b)]
    t.wait(lambda: web in t.ls("A") and web in t.ls("B"), "deux autres")
    for item in both:
        t.server.trash(item)
    seen = lambda: [k for k in t.account("ls", path=bin_) if k.startswith(web[:-4])]
    t.wait(lambda: len(seen()) == 2, "jetés depuis le web : les deux dans la corbeille du Mac")
    other = next((k for k in seen() if k != web), web)
    t.account("rename", path=f"{bin_}/{other}", to=t.path(other))
    t.wait(lambda: web in t.ls() and web in t.names(), "sorti de la corbeille : il reprend son nom")


@scenario("Supprimer sans passer par la corbeille du Mac")
def delete(t):
    f, folder = t.server.upload(t.id, "direct.txt", b"x"), t.server.mkdir(t.id, "Plein")
    for i in range(10):
        t.server.upload(folder, f"{i}.txt", b"x")
    t.wait(lambda: t.ls() == ["Plein", "direct.txt"] and len(t.ls("Plein")) == 10, "éléments présents")
    t.do("rm", "direct.txt")
    t.do("rm", "Plein")
    t.wait(lambda: t.trashed(f) and t.trashed(folder), "un fichier, un dossier plein : dans la corbeille de Twake, pas détruits")
    # Twake keeps a file that changed there after the version deleted here: this Mac must tell the last one it was given.
    f, g = t.server.upload(t.id, "lu.txt", b"x"), t.server.upload(t.id, "jamais lu.txt", b"x")
    t.wait(lambda: t.read("lu.txt") == "x" and t.exists("jamais lu.txt"), "deux autres fichiers, dont un ouvert")
    for item in (f, g):
        t.server.write(item, b"nouveau")
    t.wait(lambda: t.read("lu.txt") == "nouveau" and t.do("stat", "jamais lu.txt")["size"] == 7, "changés chez Twake : nouvelles versions reçues")
    t.settle()
    t.do("rm", "lu.txt")
    t.do("rm", "jamais lu.txt")
    t.wait(lambda: t.trashed(f) and t.trashed(g), "supprimés : ils ne reviennent pas")
    t.settle()
    t.check(t.ls() == [] and t.names() == [], "plus rien des deux côtés")


@scenario("Toujours conserver sur cet appareil, puis libérer de l'espace")
def keep(t):
    d, e = t.server.mkdir(t.id, "D"), t.server.mkdir(t.id, "E")
    for folder, name in ((t.id, "a.txt"), (d, "b.txt"), (d, "c.txt"), (e, "autre.txt")):
        t.server.upload(folder, name, name.encode())
    files = [("a.txt",), ("D", "b.txt"), ("D", "c.txt"), ("E", "autre.txt")]
    t.wait(lambda: all(t.exists(*f) for f in files), "éléments présents")
    here = lambda: [f[-1] for f in files if t.here(*f)]
    t.check(here() == [], "rien n'est téléchargé")
    # What the menu of the Finder has the extension ask.
    act = lambda action, name: t.account.service("fp.act", id=int(t.do("id", name)), action=action)
    act("keep", "a.txt")
    act("keep", "D")
    # macOS fetches them in the background, one activity for all the folders: after 30 minutes of it, it pauses it for five.
    paused = PATIENCE + 300
    t.wait(lambda: here() == ["a.txt", "b.txt", "c.txt"], "un fichier et un dossier conservés : leurs contenus arrivent, eux seuls", paused)
    t.server.upload(d, "neuf.txt", b"neuf")
    files.append(("D", "neuf.txt"))
    t.wait(lambda: t.here("D", "neuf.txt"), "un fichier ajouté chez Twake dans ce dossier arrive aussi", paused)
    act("free", "a.txt")
    act("free", "D")
    t.wait(lambda: here() == [], "libérés : plus aucun contenu sur ce Mac")
    t.check(t.read("a.txt") == "a.txt", "il revient à la lecture")


@scenario("Étiquettes, dates, droits")
def attributes(t):
    f = t.server.upload(t.id, "a.txt", b"x")
    t.wait(lambda: t.read("a.txt") == "x", "fichier ouvert")
    t.do("tags", "a.txt", tags=["Projet", "Rouge"])
    t.do("touch", "a.txt", mtime=1700000000)
    t.do("chmod", "a.txt", mode=0o755)
    t.wait(lambda: t.server.get(f)["executable"], "« exécutable » connu de Twake")
    t.settle()
    t.wait(lambda: t.do("evict", "a.txt") and not t.here("a.txt"), "libéré de ce Mac")
    now = lambda: (sorted(t.do("names", "a.txt")["tags"]), t.do("stat", "a.txt")["mtime"])
    t.check(now() == (["Projet", "Rouge"], 1700000000), "étiquettes et date gardées")
    t.check(t.read("a.txt") == "x" and now() == (["Projet", "Rouge"], 1700000000), "et encore, une fois retéléchargé")


@scenario("Fichiers techniques : ils restent sur ce Mac")
def technical(t):
    for n in (".DS_Store", "~$verrou.docx", "x.tmp", ".~lock.a.odt#", "Icon\r"):
        t.do("create", n, text="local")
    t.do("symlink", "lien", to="/tmp")
    t.do("create", "vrai.txt", text="x")
    t.wait(lambda: "vrai.txt" in t.names(), "un vrai fichier part chez Twake")
    time.sleep(2)  # nothing to wait for: the others must not come
    t.check(t.names() == ["vrai.txt"], "lui seul")
    t.move(["x.tmp"], ["x.txt"])
    t.wait(lambda: t.names() == ["vrai.txt", "x.txt"] and t.text(t.item("x.txt")) == "local", "renommé comme un vrai fichier : envoyé")
    # Twake never had them: macOS would keep them in a dated folder when the account leaves.
    for n in (".DS_Store", "~$verrou.docx", ".~lock.a.odt#", "Icon\r", "lien"):
        t.do("rm", n)


def pdf(text):
    """The smallest PDF with a line of text."""
    page = b"BT /F1 12 Tf 72 720 Td (" + text.encode("latin-1") + b") Tj ET"
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
               b"<< /Length %d >>\nstream\n%s\nendstream" % (len(page), page), b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, places = b"%PDF-1.4\n", []
    for i, body in enumerate(objects, 1):
        places.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (i, body)
    table = b"".join(b"%010d 00000 n \n" % p for p in places)
    return out + b"xref\n0 6\n0000000000 65535 f \n%strailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (table, len(out))


@scenario("Chercher dans le contenu des documents")
def search(t):
    word_ = f"zirconium{int(time.time())}"
    contract = t.server.upload(t.id, "contrat.pdf", pdf(f"Le contrat porte sur le {word_} de Lyon"))
    t.server.upload(t.id, "autre.pdf", pdf(f"Annexe au {word_} de Paris"))
    t.wait(lambda: len(t.ls()) == 2, "deux PDF présents")
    found = lambda: sorted(i["name"] for i in t.account.service("search.query", q=word_)["items"])
    looked = lambda: t.account.service("search.status")["last_round_at"]
    before = looked()
    t.wait(lambda: looked() != before, "l'index est passé")
    t.check(found() == [] and not t.here("contrat.pdf") and not t.here("autre.pdf"), "il n'a rien fait télécharger")
    t.do("read", "contrat.pdf")
    t.wait(lambda: found() == ["contrat.pdf"], "PDF ouvert ici : retrouvé par un mot de son texte")
    t.do("create", "ici.txt", text=f"une note sur le {word_}")
    t.wait(lambda: found() == ["contrat.pdf", "ici.txt"], "texte écrit ici : retrouvé")
    t.do("evict", "contrat.pdf")
    before = looked()
    t.wait(lambda: looked() != before and not t.here("contrat.pdf"), "PDF libéré de ce Mac, l'index repasse")
    t.check("contrat.pdf" in found() and not t.here("contrat.pdf"), "toujours retrouvé, sans être retéléchargé")
    t.check(not t.here("autre.pdf"), "celui que personne n'a ouvert n'est toujours pas là")
    t.server.write(contract, pdf("Un tout autre texte"))
    t.wait(lambda: t.do("read", "contrat.pdf") and "contrat.pdf" not in found(), "nouvelle version ouverte : l'ancien texte est oublié")


# --------------------------------------------------------------------- one by one: the whole account stops

@scenario("Conflit : modifié des deux côtés", ALONE)
def conflict(t):
    f = t.server.upload(t.id, "c.txt", b"base")
    t.wait(lambda: t.read("c.txt") == "base", "fichier ouvert")
    t.settle()
    t.account.service("pause")
    try:
        t.do("write", "c.txt", text="du Mac")
        t.wait(lambda: t.account.service("status")["pending_ops"] == 1, "modifié ici, en pause")
        t.server.write(f, b"du web")
    finally:
        t.account.service("resume")
    t.wait(lambda: len(t.ls()) == 2 and len(t.names()) == 2, "deux fichiers, ici et chez Twake")
    t.info(" ; ".join(t.ls()))
    t.wait(lambda: sorted(t.read(n) for n in t.ls()) == ["du Mac", "du web"], "aucun des deux textes n'est perdu")
    t.check(t.read("c.txt") == "du web", "le nom reste à la version de Twake")


@scenario("Sans réseau, puis avec", ALONE)
def offline(t):
    for n in ("lu.txt", "pas-lu.txt", "renommer.txt", "jeter.txt"):
        t.server.upload(t.id, n, n.encode())
    t.wait(lambda: len(t.ls()) == 4 and t.read("lu.txt") == "lu.txt", "quatre fichiers, un seul ouvert")
    t.settle()
    lu, jeter = t.item("lu.txt"), t.item("jeter.txt")
    t.relay.cut()
    try:
        t.wait(lambda: t.account.service("status")["offline"], "coupure vue par le service")
        t.check(t.read("lu.txt") == "lu.txt", "un fichier déjà ouvert se lit")
        start = time.time()
        try:
            t.do("read", "pas-lu.txt")
            t.check(False, "un fichier jamais ouvert est refusé")
        except Refused:
            t.check(time.time() - start < 15, f"un fichier jamais ouvert est refusé, en {time.time() - start:.1f} s")
        t.do("create", "neuf.txt", text="neuf")
        t.do("write", "lu.txt", text="modifié")
        t.move(["renommer.txt"], ["renommé.txt"])
        t.do("trash", "jeter.txt")
        t.do("mkdir", "D")
        t.check(t.ls() == ["D", "lu.txt", "neuf.txt", "pas-lu.txt", "renommé.txt"], "créer, modifier, renommer, jeter : possible")
        t.wait(lambda: t.account.service("status")["pending_ops"] == 5, "cinq changements attendent")
        t.check(t.text(lu) == "lu.txt" and not t.trashed(jeter), "rien n'est parti")
    finally:
        t.relay.back()
    t.wait(lambda: t.names() == ["D", "lu.txt", "neuf.txt", "pas-lu.txt", "renommé.txt"] and t.text(lu) == "modifié" and t.trashed(jeter),
           "réseau revenu : tout est chez Twake")
    t.wait(lambda: t.read("pas-lu.txt") == "pas-lu.txt", "et le fichier refusé se lit")


@scenario("Dossier jeté ici pendant que Twake y ajoute un fichier", ALONE)
def unseen(t):
    names = ["Complété", "Inchangé"]
    folders = [t.server.mkdir(t.id, n) for n in names]
    below = [t.server.mkdir(f, "Sous") for f in folders]
    for f in below:
        t.server.upload(f, "ancien.txt", b"ancien")
    t.wait(lambda: all(t.ls(n, "Sous") == ["ancien.txt"] for n in names), "deux dossiers pleins")
    t.settle()
    t.relay.cut()
    try:
        t.wait(lambda: t.account.service("status")["offline"], "coupure vue par le service")
        for n in names:
            t.do("trash", n)
        t.server.upload(below[0], "nouveau.txt", b"nouveau")
    finally:
        t.relay.back()
    t.wait(lambda: t.trashed(folders[1]), "celui où rien n'est arrivé : dans la corbeille de Twake")
    t.wait(lambda: t.ls() == ["Complété"] and t.ls("Complété", "Sous") == ["ancien.txt", "nouveau.txt"], "l'autre revient en entier")
    t.check(t.read("Complété", "Sous", "nouveau.txt") == "nouveau", "le fichier jamais vu ici se lit")
    t.settle()
    t.check(not t.trashed(folders[0]), "et le dossier est resté chez Twake")


def service_of(account):
    """(service, supervisor), their process numbers."""
    for line in subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True).stdout.splitlines():
        pid, parent, command = line.split(None, 2)
        if f"/accounts/{account.id}/" in command and "/twake-vfs-macos " in command:
            return int(pid), int(parent)
    return None


@scenario("Service, puis superviseur, arrêtés brutalement", ALONE)
def restart(t):
    for who, what in enumerate(("service", "superviseur")):
        before = service_of(t.account)
        os.kill(before[who], signal.SIGKILL)
        t.do("create", f"{what}.txt", text="écrit pendant ce temps")
        t.wait(lambda: (now := service_of(t.account)) and now[0] != before[0] and (now[1] != before[1]) == bool(who), f"{what} arrêté : relancé")
        t.wait(lambda: t.text(t.item(f"{what}.txt")) == "écrit pendant ce temps", "le fichier écrit pendant ce temps est chez Twake")
        t.server.upload(t.id, f"web-{what}.txt", b"du web")
        t.wait(lambda: t.read(f"web-{what}.txt") == "du web", "et les changements de Twake arrivent de nouveau")


# ------------------------------------------------------------------------------------ only when asked for

def fill(space, folders_, files):
    """`folders_` folders of `files` files. Documents of the database only: their contents do not exist."""
    now, docs = "2026-01-01T00:00:00Z", []
    common = {"created_at": now, "updated_at": now, "tags": []}
    for d in range(folders_):
        top = f"big-top-{d // 100}"
        if d % 100 == 0:
            docs.append({"_id": top, "type": "directory", "name": f"Classeur {d // 100:02d}", "dir_id": ROOT, "path": f"/Classeur {d // 100:02d}", **common})
        docs.append({"_id": f"big-{d}", "type": "directory", "name": f"Dossier {d:04d}", "dir_id": top, "path": f"/Classeur {d // 100:02d}/Dossier {d:04d}", **common})
        docs += [{"_id": f"big-{d}-{i}", "type": "file", "name": f"Fichier {i:03d}.txt", "dir_id": f"big-{d}", "size": "2", "md5sum": "sCbNwFZ0jhWf8+ZtbHBhQw==",
                  "mime": "text/plain", "class": "text", "executable": False, "trashed": False, "encrypted": False, **common} for i in range(files)]
    batches = [json.dumps({"docs": docs[i:i + 5000]}).encode() for i in range(0, len(docs), 5000)]
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(lambda b: stack("documents", space, input=b), batches))
    # The server gives up (500) as long as its database has not indexed them. One that received them itself has. A minute on
    # a Mac with nothing else to do, twenty on one that compiles; done once, as long as the server stays (TDESK_FINDER_KEEP).
    server, end = Server(space), time.time() + 1800
    while True:
        try:
            server.call("GET", "/files/_changes?since=0&limit=5000&include_docs=true")
            return len(docs)
        except (Refused, OSError):
            if time.time() > end:
                raise
            time.sleep(1)


@scenario("Gros Drive : 100 000 éléments (seuils de docs/environnement/mesures-performances.md)", BY_NAME)
def big(t):
    account, server = Account(t.account.app, "large", "Essais du Finder - gros Drive"), Server("large")
    count = fill("large", 1000, 99)
    t.info(f"{count} éléments chez Twake")
    account.forget()
    start = time.time()
    account.add()
    ready = lambda: account.service("status")["state"] == "up_to_date"
    try:
        if not t.wait(ready, "première synchronisation en moins de 60 s", 60) and not t.wait(ready, "première synchronisation, en tout", 600):
            return
        t.info(f"soit {time.time() - start:.1f} s depuis la connexion du compte")
        t.wait(lambda: len(account("ls", path=account.path("Classeur 03", "Dossier 0321"))) == 99, "un dossier quelconque s'ouvre")
        service = service_of(account)[0]
        os.kill(service, signal.SIGTERM)
        t.wait(lambda: service_of(account)[0] != service, "service arrêté puis relancé")
        t.wait(ready, "à jour en moins de 5 s", 5)
        thousand(t, account, server)
    finally:
        t.check(account.forget(), "compte retiré")


def thousand(t, account, server):
    """A change at Twake, then 500 changes on each side during a pause."""
    name = f"Mille {int(time.time())}"
    top = server.mkdir(ROOT, name)
    t.wait(lambda: account("exists", path=account.path(name)), "un changement de Twake visible en moins de 2 s", 2)
    with ThreadPoolExecutor(6) as pool:
        items = list(pool.map(lambda i: server.upload(top, f"f{i:04d}.txt", b"x"), range(700)))
    ls = lambda *p: [n for n in account("ls", path=account.path(name, *p)) if n != ".DS_Store"]
    t.wait(lambda: len(ls()) == 700, "700 fichiers de plus")
    account.service("pause")
    try:
        with ThreadPoolExecutor(6) as pool:
            list(pool.map(lambda i: server.patch(items[i], name=f"web {i:04d}.txt"), range(150)))
            list(pool.map(lambda i: server.trash(items[i]), range(150, 250)))
            list(pool.map(lambda i: server.upload(top, f"web neuf {i:03d}.txt", b"w"), range(250)))
        at = lambda file: account.path(name, file)
        for i in range(250, 400):
            account("rename", path=at(f"f{i:04d}.txt"), to=at(f"mac {i:04d}.txt"))
        for i in range(400, 500):
            account("rm", path=at(f"f{i:04d}.txt"))
        for i in range(250):
            account("create", path=at(f"mac neuf {i:03d}.txt"), text="m")
    finally:
        account.service("resume")
    want = sorted([f"{w} {i:04d}.txt" for w, r in (("web", range(150)), ("mac", range(250, 400))) for i in r] + [f"f{i:04d}.txt" for i in range(500, 700)]
                  + [f"{w} neuf {i:03d}.txt" for w in ("web", "mac") for i in range(250)])
    t.wait(lambda: sorted(ls()) == want and account.service("status")["pending_ops"] == 0, "1 000 changements réglés en moins de 30 s", 30)
    t.wait(lambda: sorted(server.ls(top)) == want, "mêmes fichiers chez Twake")


# --------------------------------------------------------------------------------------------------- run

def play(name, title, f, *with_):
    start, t = time.time(), None
    try:
        t = Place(name, *with_)
        f(t)
    except Exception as e:  # noqa: BLE001 - reported, and the others go on
        here = [frame for frame in traceback.extract_tb(e.__traceback__) if frame.filename == __file__]
        if t is None:
            with printing:
                print(f"== {name} : {title}\n  ÉCHEC pas commencé : {e!r}", flush=True)
            return 0, 1
        t.check(False, f"interrompu : {type(e).__name__} {e} (ligne {here[-1].lineno})")
    with printing:
        print("\n".join([f"== {name} : {title} ({time.time() - start:.0f} s)", *t.lines]), flush=True)
    return t.passed, t.failed


def supervisor(do, place):
    """The application of the user declares the supervisor to macOS. The Electron one did it at its first start."""
    if not os.path.exists(f"{APP}/Contents/MacOS/TwakeDesktopDev"):
        return "enabled"
    app = App(APP, f"{place}/a")
    try:
        return app("agent", do=do)
    finally:
        app.quit()


def run(want, place):
    state = supervisor("register", place)
    if state != "enabled":
        return f"Le superviseur attend un accord ({state}) : Réglages Système > Général > Ouverture et extensions."
    app = App(f"{APP}/Contents/Helpers/Twake Drive.app", f"{place}/d")
    account, results = Account(app, "finder", "Essais du Finder"), []
    beside = lambda: set(glob.glob(f"{account.path()} (*"))
    try:
        account.forget()  # left by a run that was interrupted
        relay, server = Relay(), Server("finder")
        account.add()
        end = time.time() + 60
        while not (folder := account.declared()) and time.time() < end:
            time.sleep(0.2)
        if not folder:
            return "macOS ne montre pas le dossier : le superviseur tourne-t-il ? (macos/README.md, « Regarder ce qui se passe »)"
        if not folder["enabled"]:
            return ("Le dossier n'est pas activé : Réglages Système > Général > Ouverture et extensions > Fournisseurs de fichiers, "
                    f"cocher « {os.path.basename(APP)[:-4]} », puis relancer.")
        print(f"Dossier : {account.path()}", flush=True)
        former = beside()
        together = [n for n in want if n in TOGETHER]
        with ThreadPoolExecutor(max(len(together), 1)) as pool:
            results += pool.map(lambda n: play(n, *TOGETHER[n], account, server, relay), together)
        results += [play(n, *{**ALONE, **BY_NAME}[n], account, server, relay) for n in want if n not in TOGETHER]
    finally:
        if not os.environ.get("TDESK_FINDER_KEEP"):
            if not account.forget():
                results.append((0, 1))
                print("  ÉCHEC le dossier est encore dans le Finder après le retrait du compte")
            elif account.root and (kept := beside() - former):
                results.append((0, 1))
                print(f"  ÉCHEC macOS a gardé à côté ce qui n'était pas chez Twake : {', '.join(kept)}")
            supervisor("unregister", place)
        app.quit()
    passed, failed = (sum(r[i] for r in results) for i in (0, 1))
    print(f"=== finder: {passed} passed, {failed} failed ===")
    return failed


def one_run():
    """Held for a whole run, a second one waits: the server, its ports and the account always have the same names."""
    lock = open("/tmp/tdesk-finder.lock", "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Un autre passage est en cours : celui-ci commencera après.", flush=True)
        fcntl.flock(lock, fcntl.LOCK_EX)
    return lock


def main():
    every = {**TOGETHER, **ALONE, **BY_NAME}
    want = sys.argv[1:] or [*TOGETHER, *ALONE]
    if want == ["list"]:
        print("\n".join(f"{n:12} {title}{' (à demander)' if n in BY_NAME else ''}" for n, (title, _) in every.items()))
        return 0
    if set(want) - set(every):
        print(f"inconnu : {', '.join(set(want) - set(every))} (voir `list`)", file=sys.stderr)
        return 2
    if not os.path.isdir(APP):
        print(f"{APP} n'existe pas : la construire avec macos/build.sh (en-tête de ce fichier)", file=sys.stderr)
        return 2
    with one_run():
        place = tempfile.mkdtemp(prefix="twake", dir="/tmp")  # short: a socket path holds in 104 bytes
        stack("up")
        try:
            done = run(want, place)
        finally:
            if not os.environ.get("TDESK_FINDER_KEEP"):
                stack("down")
            shutil.rmtree(place, ignore_errors=True)
    if isinstance(done, str):
        print(done, file=sys.stderr)
        return 2
    return int(done > 0)


if __name__ == "__main__":
    sys.exit(main())
