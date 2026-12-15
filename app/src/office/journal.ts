// Crash-safety journal of local edits (docs/architecture/onlyoffice.md § 6). One folder per document under
// <userData>/office/journal/<file id>/ (mode 700):
//   entry.json     what the document is, where it goes back (mount path or API), base revision, state
//   snapshot.bin   latest copy of the document read from the editor's memory (internal format), written
//                  atomically after every burst of changes (debounced), on Ctrl+S, at the switch and on close
//   media/         images referenced by the snapshot
// state "editing": a window has it open (found at start-up = the app crashed → recovery offered);
// state "pending": closed while not yet sent back (sent in the background when online).
// The folder is removed once the document is safely on the platform (or in the mount, handed to the sync service).
import fs from 'node:fs';
import path from 'node:path';
import type { OfficeExt } from './engine';

export interface JournalEntry {
  fileId: string;
  name: string;
  ext: OfficeExt;
  mime: string;
  store: 'mount' | 'api';
  mountPath?: string;
  origin: 'cold' | 'switched';
  baseRev: string;
  cutAt: number | null;
  aloneAtCut: boolean | null;
  state: 'editing' | 'pending';
  pid: number;
  updatedAt: string;
  snapshotAt?: string;
  snapshotChars?: number;
}

const safe = (id: string) => id.replace(/[^\w.-]/g, '_');

export class Journal {
  constructor(readonly root: string) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700); }

  dir(fileId: string) { return path.join(this.root, safe(fileId)); }

  private writeAtomic(f: string, data: string | Uint8Array) {
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, f);
  }

  begin(e: Omit<JournalEntry, 'updatedAt' | 'pid' | 'state'> & { state?: JournalEntry['state'] }, media: Record<string, Uint8Array> = {}): JournalEntry {
    const d = this.dir(e.fileId);
    fs.mkdirSync(path.join(d, 'media'), { recursive: true, mode: 0o700 });
    const prev = this.entry(e.fileId);
    const entry: JournalEntry = { ...prev, ...e, state: e.state ?? 'editing', pid: process.pid, updatedAt: new Date().toISOString() };
    this.writeAtomic(path.join(d, 'entry.json'), JSON.stringify(entry, null, 1));
    this.addMedia(e.fileId, media);
    return entry;
  }

  entry(fileId: string): JournalEntry | undefined {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir(fileId), 'entry.json'), 'utf8')); } catch { return undefined; }
  }

  update(fileId: string, patch: Partial<JournalEntry>) {
    const e = this.entry(fileId);
    if (!e) return;
    this.writeAtomic(path.join(this.dir(fileId), 'entry.json'), JSON.stringify({ ...e, ...patch, updatedAt: new Date().toISOString() }, null, 1));
  }

  addMedia(fileId: string, media: Record<string, Uint8Array>) {
    const d = path.join(this.dir(fileId), 'media');
    for (const [n, b] of Object.entries(media)) {
      const f = path.join(d, path.basename(n));
      if (!fs.existsSync(f)) this.writeAtomic(f, b);
    }
  }

  snapshot(fileId: string, bin: string) {
    const d = this.dir(fileId);
    if (!fs.existsSync(d)) return;
    this.writeAtomic(path.join(d, 'snapshot.bin'), Buffer.from(bin, 'latin1'));
    this.update(fileId, { snapshotAt: new Date().toISOString(), snapshotChars: bin.length });
  }

  load(fileId: string): { entry: JournalEntry; bin: Uint8Array | null; media: Record<string, Uint8Array> } | null {
    const entry = this.entry(fileId);
    if (!entry) return null;
    const d = this.dir(fileId);
    let bin: Uint8Array | null = null;
    try { bin = fs.readFileSync(path.join(d, 'snapshot.bin')); } catch { /* none yet */ }
    const media: Record<string, Uint8Array> = {};
    try { for (const n of fs.readdirSync(path.join(d, 'media'))) if (!n.endsWith('.tmp')) media[n] = fs.readFileSync(path.join(d, 'media', n)); } catch { /* none */ }
    return { entry, bin, media };
  }

  list(): JournalEntry[] {
    let names: string[] = [];
    try { names = fs.readdirSync(this.root); } catch { return []; }
    return names.map(n => { try { return JSON.parse(fs.readFileSync(path.join(this.root, n, 'entry.json'), 'utf8')) as JournalEntry; } catch { return null; } })
      .filter((e): e is JournalEntry => !!e);
  }

  clear(fileId: string) { fs.rmSync(this.dir(fileId), { recursive: true, force: true }); }
}

/** Was the process that wrote this entry still running? (an "editing" entry of a dead process = crash) */
export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
