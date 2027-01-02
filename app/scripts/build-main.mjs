// Bundles the main process, the preload scripts, the x2t worker and the stand-alone mock service (CommonJS, Node),
// and copies the office editor's host pages (src/office/web → dist/office/web, engines' web files in <engine id>/).
import { build } from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';

// .py: the launcher's portal helper (src/main/launcher-portal.py), run by python3 -c.
const common = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', sourcemap: true, external: ['electron'], logLevel: 'info', loader: { '.py': 'text' } };
await Promise.all([
  build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main/main.cjs' }),
  build({ ...common, entryPoints: ['src/preload/preload.ts'], outfile: 'dist/main/preload.cjs' }),
  build({ ...common, entryPoints: ['src/service/mock/cli.ts'], outfile: 'dist/main/mock-service.cjs' }),
  build({ ...common, entryPoints: ['src/service/index.ts'], outfile: 'dist/main/service-client.cjs' }),
  build({ ...common, entryPoints: ['src/office/preload.ts'], outfile: 'dist/main/office-preload.cjs' }),
  build({ ...common, entryPoints: ['src/apps/preload.ts'], outfile: 'dist/main/apps-preload.cjs' }),
  build({ ...common, entryPoints: ['src/office/x2t-worker.ts'], outfile: 'dist/main/x2t-worker.cjs' }),
]);
fs.rmSync('dist/office/web', { recursive: true, force: true });
fs.mkdirSync('dist/office', { recursive: true });
fs.cpSync('src/office/web', 'dist/office/web', { recursive: true });
// Web files of each Office engine (src/office/engines/<id>/web → dist/office/web/<id>, served as /local/<id>/…).
for (const id of fs.readdirSync('src/office/engines')) {
  if (fs.existsSync(`src/office/engines/${id}/web`)) fs.cpSync(`src/office/engines/${id}/web`, `dist/office/web/${id}`, { recursive: true });
}
// Blank office documents of the launcher's "Nouveau document" (src/main/templates, ONLYOFFICE's, AGPL v3).
fs.rmSync('dist/templates', { recursive: true, force: true });
fs.cpSync('src/main/templates', 'dist/templates', { recursive: true });
// Window icons of the office editor (P Q1 of icones-fenetres-apps): Twake Drive's file-type icons (@linagora/twake-icons,
// React components) rendered once to SVG here, with an explicit size (they only have a viewBox), so that the main
// process draws them without React (src/main/app-icons.ts).
{
  const req = createRequire(import.meta.url);
  const React = req('react');
  const { renderToStaticMarkup } = req('react-dom/server');
  const { getFileTypeIcon } = req('@linagora/twake-icons');
  const icons = {};
  for (const ext of ['docx', 'xlsx', 'pptx']) {
    const svg = renderToStaticMarkup(React.createElement(getFileTypeIcon(`a.${ext}`)));
    const [, , , w, h] = svg.match(/viewBox="([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)"/) ?? [];
    icons[ext] = w ? svg.replace('<svg ', `<svg width="${w * 16}" height="${h * 16}" `) : svg;
  }
  fs.writeFileSync('dist/main/office-icons.json', JSON.stringify(icons));
}
