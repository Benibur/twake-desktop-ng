// Registry entry of the OnlyOffice engine: recognises the platform's OnlyOffice sessions and builds the adapter
// with its converter (x2t-wasm, the app's resource) and the app's free font pack.
import path from 'node:path';
import type { EngineDescriptor } from '../../registry';
import { FontPack, fontsDir } from '../../fonts';
import { X2tConverter, x2tDir } from '../../x2t';
import { isOnlyOfficeAnswer, ONLYOFFICE_SCHEME, OnlyOfficeEngine } from './engine';

export const onlyOffice: EngineDescriptor = {
  id: 'onlyoffice',
  label: 'ONLYOFFICE',
  schemes: [ONLYOFFICE_SCHEME],
  recognizes: isOnlyOfficeAnswer,
  create(ctx) {
    const converterDir = x2tDir(ctx.appRoot, ctx.resourcesPath);
    const converter = new X2tConverter(path.join(ctx.distMain, 'x2t-worker.cjs'), converterDir, ctx.log);
    const dir = fontsDir(ctx.appRoot, ctx.resourcesPath);
    const fonts = dir ? new FontPack(dir) : null;
    ctx.log('office-fonts', fonts ? fonts.info() : { pack: null, note: 'no font pack: fonts taken from the platform server' });
    return new OnlyOfficeEngine({
      cacheRoot: ctx.cacheRoot, webDir: ctx.webDir, fetcher: ctx.fetcher, converter, converterDir, isOnline: ctx.isOnline, log: ctx.log, fonts,
    });
  },
};
