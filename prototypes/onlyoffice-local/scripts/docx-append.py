# Append a paragraph to a docx (simulates another client editing the file). Usage: python3 -I docx-append.py in out text
import sys, zipfile
src, dst, text = sys.argv[1:4]
zi = zipfile.ZipFile(src)
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zo:
    for item in zi.infolist():
        data = zi.read(item.filename)
        if item.filename == 'word/document.xml':
            s = data.decode('utf8')
            i = s.rfind('<w:sectPr')
            if i < 0: i = s.rfind('</w:body>')
            s = s[:i] + '<w:p><w:r><w:t xml:space="preserve">' + text + '</w:t></w:r></w:p>' + s[i:]
            data = s.encode('utf8')
        zo.writestr(item, data)
