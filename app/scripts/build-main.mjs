// Bundles the main process, the preload scripts, the x2t worker and the stand-alone mock service (CommonJS, Node),
// and copies the office editor's host pages (src/office/web → dist/office/web, engines' web files in <engine id>/).
import { build } from 'esbuild';
import fs from 'node:fs';

const common = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', sourcemap: true, external: ['electron'], logLevel: 'info' };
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
