# Build a large docx fixture (performance check): python3 -I make-big-docx.py <out.docx> [paragraphs]
import sys, zipfile
out = sys.argv[1]; n = int(sys.argv[2]) if len(sys.argv) > 2 else 6000
CT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
lorem = "Le service de synchronisation garde une copie locale fidèle du Drive, gère les conflits et prévient l'utilisateur sans jamais perdre de données. "
paras = []
for i in range(n):
    if i % 40 == 0:
        paras.append(f'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>Chapitre {i // 40 + 1}</w:t></w:r></w:p>')
    paras.append(f'<w:p><w:r><w:t xml:space="preserve">{i + 1}. {lorem * 2}</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve"> (italique {i})</w:t></w:r></w:p>')
DOC = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + ''.join(paras) + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>'
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('[Content_Types].xml', CT); z.writestr('_rels/.rels', RELS); z.writestr('word/document.xml', DOC)
print(out, n, 'paragraphs')
