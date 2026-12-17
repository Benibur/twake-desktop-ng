# Builds a docx whose paragraphs use the common Microsoft fonts (Calibri, Cambria, Arial, Times New Roman,
# Courier New), from a sample docx (styles, settings kept): checks that the offline editor renders them with the
# free metric-compatible substitutes of the app's font pack. Usage: python3 -I docx-fonts.py in.docx out.docx
import sys, zipfile
from xml.sax.saxutils import escape

src, dst = sys.argv[1:3]
FONTS = ['Calibri', 'Cambria', 'Arial', 'Times New Roman', 'Courier New']
TEXT = ('Portez ce vieux whisky au juge blond qui fume. The quick brown fox jumps over the lazy dog 0123456789. '
        'Les métriques identiques gardent les mêmes coupures de ligne et la même pagination. ') * 6


def para(text, font, size=22, bold=False):
    rpr = f'<w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:cs="{font}" w:eastAsia="{font}"/>' + ('<w:b/>' if bold else '') + f'<w:sz w:val="{size}"/>'
    return f'<w:p><w:r><w:rPr>{rpr}</w:rPr><w:t xml:space="preserve">{escape(text)}</w:t></w:r></w:p>'


body = ''.join(para(f, f, 28, True) + para(TEXT, f) for f in FONTS)
zi = zipfile.ZipFile(src)
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zo:
    for item in zi.infolist():
        data = zi.read(item.filename)
        if item.filename == 'word/document.xml':
            s = data.decode('utf8')
            a = s.index('<w:body>') + len('<w:body>')
            b = s.rfind('<w:sectPr')
            if b < 0:
                b = s.rfind('</w:body>')
            s = s[:a] + body + s[b:]
            data = s.encode('utf8')
        zo.writestr(item, data)
