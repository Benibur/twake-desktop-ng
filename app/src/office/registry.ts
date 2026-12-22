// Office engine registry and selection (ADR 026). Pure: no Electron, no engine code (the list of engines is in
// engines/index.ts). The engine is the one the platform serves (detected from its /office/:id/open answer, then
// remembered), unless a setting overrides it; OnlyOffice is the default.
import type { CustomScheme } from 'electron';
import type { OfficeEngine } from './engine';

/** What an engine adapter gets from the office manager to build itself. */
export interface EngineContext {
  officeRoot: string;              // <userData>/office
  cacheRoot: string;               // <userData>/office/editors/<engine id>
  appRoot: string;                 // app/ (dev) or the packaged app root
  distMain: string;                // dist/main (worker bundles)
  resourcesPath?: string;          // process.resourcesPath (packaged resources: converter, fonts)
  webDir: string;                  // dist/office/web (generic host pages + engines' web files)
  fetcher: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }>;
  isOnline: () => boolean;
  log: (e: string, d?: Record<string, unknown>) => void;
}

export interface EngineDescriptor {
  readonly id: string;
  readonly label: string;
  /** Privileged scheme(s) of the local editor, registered once for all engines before app 'ready'. */
  readonly schemes: CustomScheme[];
  /** Does this answer of the platform's GET /office/:id/open designate this engine? */
  recognizes(openAnswer: unknown): boolean;
  create(ctx: EngineContext): OfficeEngine;
}

export const DEFAULT_ENGINE = 'onlyoffice';

/** Engine designated by the platform's /office/:id/open answer (first registered engine that recognises it). */
export function detectEngine(engines: readonly EngineDescriptor[], openAnswer: unknown): string | null {
  for (const e of engines) {
    try { if (e.recognizes(openAnswer)) return e.id; } catch { /* malformed answer: not this engine */ }
  }
  return null;
}

export type EngineChoice = { id: string; reason: 'override' | 'platform' | 'default'; ignored?: string };

/**
 * Engine to use: the setting override if it names a registered engine, else the engine the platform was seen to
 * serve (detected, remembered in office.json), else the default. An unknown name is ignored (reported in `ignored`).
 */
export function selectEngine(engines: readonly EngineDescriptor[], o: { override?: string | null; detected?: string | null; fallback?: string }): EngineChoice {
  const known = (id?: string | null): id is string => !!id && engines.some(e => e.id === id);
  const ignored = [o.override, o.detected].filter(id => id && !known(id)).join(',') || undefined;
  const pick = (id: string, reason: EngineChoice['reason']): EngineChoice => (ignored ? { id, reason, ignored } : { id, reason });
  if (known(o.override)) return pick(o.override, 'override');
  if (known(o.detected)) return pick(o.detected, 'platform');
  const fallback = o.fallback ?? DEFAULT_ENGINE;
  if (!known(fallback)) throw new Error(`aucun moteur Office « ${fallback} »`);
  return pick(fallback, 'default');
}

/** All the privileged schemes of the registered engines (one registerSchemesAsPrivileged call). */
export function allSchemes(engines: readonly EngineDescriptor[]): CustomScheme[] {
  const seen = new Set<string>();
  return engines.flatMap(e => e.schemes).filter(s => !seen.has(s.scheme) && !!seen.add(s.scheme));
}
