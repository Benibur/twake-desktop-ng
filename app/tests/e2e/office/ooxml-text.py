# Print the visible text of an OOXML file (docx/xlsx/pptx): text of the main parts, XML tags stripped.
# Usage: python3 -I ooxml-text.py <file>
import re, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
parts = [n for n in z.namelist() if re.match(r'(word/document\.xml|xl/sharedStrings\.xml|xl/worksheets/sheet\d+\.xml|ppt/slides/slide\d+\.xml)$', n)]
out = []
for n in sorted(parts):
    xml = z.read(n).decode('utf8')
    out.append(re.sub(r'<[^>]+>', ' ', xml))
sys.stdout.write(re.sub(r'\s+', ' ', ' '.join(out)))
