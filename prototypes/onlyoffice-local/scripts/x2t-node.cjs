// CLI: node scripts/x2t-node.cjs <in> <out> [<in> <out> ...]  (formats from extensions; .bin = Editor.bin)
const fs = require('node:fs'); const path = require('node:path');
const x2t = require('../app/x2t.cjs');
const ext = f => path.extname(f).slice(1).toLowerCase();
x2t.ready.then(() => {
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 2) {
    const r = x2t.convert(fs.readFileSync(a[i]), ext(a[i]), ext(a[i + 1]));
    fs.writeFileSync(a[i + 1], r.data);
    console.log(`${path.basename(a[i])} -> ${path.basename(a[i + 1])}: ${r.data.length} bytes, ${Object.keys(r.media).length} media, ${r.ms} ms`);
  }
});
