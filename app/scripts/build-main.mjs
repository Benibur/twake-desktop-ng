// Bundles the main process, the preload script and the stand-alone mock service (CommonJS, Node).
import { build } from 'esbuild';

const common = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', sourcemap: true, external: ['electron'], logLevel: 'info' };
await Promise.all([
  build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main/main.cjs' }),
  build({ ...common, entryPoints: ['src/preload/preload.ts'], outfile: 'dist/main/preload.cjs' }),
  build({ ...common, entryPoints: ['src/service/mock/cli.ts'], outfile: 'dist/main/mock-service.cjs' }),
  build({ ...common, entryPoints: ['src/service/index.ts'], outfile: 'dist/main/service-client.cjs' }),
]);
