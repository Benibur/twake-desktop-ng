// The Office engines built into the app (ADR 026). Adding one: an adapter under engines/<id>/ implementing
// OfficeEngine (../engine.ts) and an EngineDescriptor (../registry.ts) listed here; see app/README-office.md § 2 bis.
import type { EngineDescriptor } from '../registry';
import { onlyOffice } from './onlyoffice';

export const ENGINES: readonly EngineDescriptor[] = [onlyOffice];
