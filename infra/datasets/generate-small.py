"""Generate the 'small' dataset tree (deterministic content). Run in a container:
docker run --rm -v "$PWD:/w" -w /w python:3.12-slim sh -c "pip -q install python-docx openpyxl python-pptx && python generate-small.py"
"""
import os, struct, zlib, shutil
from docx import Document
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches, Pt

OUT = "small/tree"
shutil.rmtree(OUT, ignore_errors=True)
def p(*parts):
    path = os.path.join(OUT, *parts); os.makedirs(os.path.dirname(path), exist_ok=True); return path

def docx(path, title, paras):
    d = Document(); d.add_heading(title, 0)
    for t in paras: d.add_paragraph(t)
    d.core_properties.author = "Twake Desktop NG tests"; d.save(path)

def xlsx(path, rows):
    wb = Workbook(); ws = wb.active; ws.title = "Budget"
    for r in rows: ws.append(r)
    wb.properties.creator = "Twake Desktop NG tests"; wb.save(path)

def pptx(path, title, bullets):
    pr = Presentation(); s = pr.slides.add_slide(pr.slide_layouts[0])
    s.shapes.title.text = title; s.placeholders[1].text = "Comité de pilotage"
    s2 = pr.slides.add_slide(pr.slide_layouts[1]); s2.shapes.title.text = "Points clés"
    tf = s2.placeholders[1].text_frame; tf.text = bullets[0]
    for b in bullets[1:]: tf.add_paragraph().text = b
    pr.save(path)

def pdf(path, text):
    content = f"BT /F1 18 Tf 72 720 Td ({text}) Tj ET".encode("latin-1")
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out = b"%PDF-1.4\n"; offs = []
    for i, o in enumerate(objs, 1):
        offs.append(len(out)); out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    x = len(out); out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, x)
    open(path, "wb").write(out)

def png(path, w, h, rgb):
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                           + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))

def txt(path, s): open(path, "w", encoding="utf-8").write(s)

L = ("Projets", "Lancement 2027")
docx(p(*L, "Plan de lancement.docx"), "Plan de lancement — Twake 2027",
     ["1. Objectifs : atteindre 500 bêta-testeurs actifs avant la fin du premier trimestre.",
      "2. Calendrier : version publique prévue le 2 avril 2027.",
      "3. Budget : voir Budget 2027.xlsx.", "4. Risques : disponibilité de l'équipe support."])
xlsx(p(*L, "Budget 2027.xlsx"), [["Poste", "T1", "T2", "Total"], ["Salaires", 120000, 124000, "=B2+C2"],
     ["Marketing", 35000, 35000, "=B3+C3"], ["Locaux", 18000, 18000, "=B4+C4"], ["Outils", 6500, 6500, "=B5+C5"],
     ["Total", "=SUM(B2:B5)", "=SUM(C2:C5)", "=SUM(D2:D5)"]])
xlsx(p(*L, "Rétroplanning.xlsx"), [["Jalon", "Date"], ["Démo interne", "2027-02-15"], ["Version publique", "2027-04-02"]])
pptx(p(*L, "Présentation comité.pptx"), "Lancement Twake 2027", ["Objectifs", "Calendrier", "Budget", "Risques"])
pdf(p(*L, "Cahier des charges.pdf"), "Cahier des charges - Lancement 2027")
txt(p(*L, "Notes atelier.md"), "# Notes de l'atelier du 9 décembre\n\n- Prioriser le mode hors ligne.\n- Revoir le budget marketing.\n")
png(p(*L, "Logo-v3.png"), 64, 64, (41, 126, 242))
txt(p(*L, "Contrats", "Contrat prestataire.md"), "Contrat de test.\n")
png(p(*L, "Maquettes", "Écran accueil.png"), 120, 80, (230, 230, 240))
txt(p("Projets", "Archives", "Lancement 2025", "Bilan.md"), "Bilan du lancement 2025.\n")
pdf(p("Administratif", "Facture-2026-11.pdf"), "Facture novembre 2026")
docx(p("Administratif", "Attestation employeur.docx"), "Attestation", ["Document de test."])
pdf(p("Documents", "Rapport annuel 2025.pdf"), "Rapport annuel 2025")
docx(p("Documents", "Compte rendu réunion 08-12.docx"), "Compte rendu", ["Présents : Alice, Bob, Claire."])
for i, c in enumerate([(200, 80, 60), (60, 160, 90), (80, 90, 200)], 1):
    png(p("Photos", "2026", f"Vacances-2026-{i:04d}.png"), 160, 120, c)
# Edge cases
txt(p("Cas limites", "Accentué éàüß — 日本語.txt"), "Nom avec accents et caractères non latins.\n")
txt(p("Cas limites", "a:b interdit sous Windows.txt"), "Le deux-points est interdit dans les noms Windows.\n")
txt(p("Cas limites", "Fichier vide.txt"), "")
deep = ["Cas limites", "Chemin long"] + [f"Niveau {i:02d} — un nom de dossier assez long pour dépasser" for i in range(1, 6)]
txt(p(*deep, "Fichier au bout d'un très long chemin.txt"), "Le chemin complet dépasse 260 caractères.\n")
print("generated", sum(len(f) for _, _, f in os.walk(OUT)), "files")
