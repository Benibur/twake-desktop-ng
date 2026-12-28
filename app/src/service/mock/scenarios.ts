// Scripted states of the mock service, based on the mockup (maquette/barre-systeme.html, conflit.html)
// and on the "small" dataset of the test stack.
import type { ActivityEntry, Conflict, PendingOp, SyncStatus } from '../contract';

export const SCENARIOS = ['up_to_date', 'syncing', 'offline', 'conflict', 'error', 'paused', 'starting', 'refused', 'drive_down', 'to_enable'] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

const MB = 1024 * 1024;
const GB = 1024 * MB;

export interface FolderSeed { name: string; size: number; children?: FolderSeed[]; files?: { name: string; size: number }[] }

/** Drive tree (folders with sizes) used by tree.list and the pinning screens. */
export const TREE: FolderSeed[] = [
  { name: 'Administratif', size: 1.2 * GB, files: [{ name: 'Facture-2026-11.pdf', size: 210 * 1024 }, { name: 'Budget prévisionnel signé.pdf', size: 320 * 1024 }, { name: 'Plan de communication.pdf', size: 1.4 * MB }] },
  { name: 'Documents', size: 3.4 * GB, files: [{ name: 'Rapport annuel 2025.pdf', size: 48 * MB }, { name: 'Revue budgétaire T3.pptx', size: 2.1 * MB }, { name: 'Été 2026 — notes.md', size: 4 * 1024 }] },
  { name: 'Photos', size: 38.9 * GB, children: [{ name: '2026', size: 38.9 * GB }] },
  {
    name: 'Projets', size: 4.1 * GB, children: [
      { name: 'Lancement 2027', size: 620 * MB, files: [
        { name: 'Plan de lancement.docx', size: 84 * 1024 }, { name: 'Budget 2027.xlsx', size: 51 * 1024 },
        { name: 'Présentation comité.pptx', size: 7.8 * MB }, { name: 'Rétroplanning.xlsx', size: 38 * 1024 }, { name: 'Consignes.md', size: 2 * 1024 }] },
      { name: 'Archives', size: 3.5 * GB },
    ],
  },
  { name: 'Partagés avec moi', size: 640 * MB },
];

export interface ScenarioData {
  status: SyncStatus;
  activity: Omit<ActivityEntry, 'id'>[];
  ops: PendingOp[];
  conflicts: Conflict[];
  /** Shared drives of the ops in state `refused` (P35, `drives.refused`): op id -> drive. */
  refusedDrives?: Record<number, { sharing_id: string; name: string; read_only: boolean }>;
}

/** Builds a scenario relative to `now` (Unix seconds). */
export function buildScenario(name: ScenarioName, now: number): ScenarioData {
  const min = (m: number) => now - m * 60;
  const base: SyncStatus = {
    state: 'up_to_date', pending_ops: 0, conflicts: 0, offline: false, paused: false,
    cache_bytes: 6.1 * GB, cache_files: 2044, cache_limit_bytes: 10 * GB, pinned_roots: 2, pinned_files: 1830,
    pinned_bytes: 4.0 * GB, pinned_total_bytes: 4.0 * GB, at: now, last_sync_at: min(2), items: 12480, db_bytes: 18 * MB,
    quota: { used_bytes: 48.2 * GB, total_bytes: 100 * GB },
  };
  const okActivity: Omit<ActivityEntry, 'id'>[] = [
    { at: min(2), kind: 'uploaded', data: { path: '/Projets/Lancement 2027/Plan de lancement.docx' } },
    { at: min(3), kind: 'uploaded', data: { path: '/Projets/Lancement 2027/Présentation comité.pptx' } },
    { at: min(25), kind: 'downloaded', data: { path: '/Projets/Lancement 2027/Rétroplanning.xlsx', by: 'Alice' } },
    { at: min(240), kind: 'created', data: { path: '/Administratif/Facture-2026-11.pdf' } },
    { at: min(1500), kind: 'renamed', data: { path: '/Projets/Lancement 2027/Logo-v3.png', from: 'Logo-final.png' } },
  ];
  const op = (id: number, path: string, extra: Partial<PendingOp> = {}): PendingOp =>
    ({ id, kind: 'upload', state: 'queued', attempts: 0, last_error: null, item_path: path, ...extra });
  switch (name) {
    case 'up_to_date':
      return { status: base, activity: okActivity, ops: [], conflicts: [] };
    case 'starting':
      return { status: { ...base, state: 'starting' }, activity: [], ops: [], conflicts: [] };
    case 'syncing': {
      const ops = [
        op(41, '/Projets/Lancement 2027/Présentation comité.pptx', { state: 'running', size: 7.8 * MB, progress_bytes: 3.5 * MB }),
        op(42, '/Projets/Lancement 2027/Plan de lancement.docx', { size: 84 * 1024 }),
        op(43, '/Projets/Lancement 2027/Notes atelier.md', { size: 12 * 1024 }),
      ];
      return {
        status: { ...base, state: 'syncing', pending_ops: 3, transfer: { items: 3, done_bytes: 3.5 * MB, total_bytes: 7.9 * MB, eta_s: 20 } },
        activity: okActivity.slice(2), ops, conflicts: [],
      };
    }
    case 'offline': {
      const ops = [
        op(51, '/Projets/Lancement 2027/Plan de lancement.docx', { size: 84 * 1024 }),
        op(52, '/Projets/Lancement 2027/Visuels', { kind: 'mkdir' }),
        op(53, '/Projets/Lancement 2027/Atelier 09-12.md', { kind: 'move' }),
      ];
      return {
        status: { ...base, state: 'offline', offline: true, pending_ops: 3, offline_since: min(108) },
        activity: [
          { at: min(14), kind: 'offline_read', data: { path: '/Projets/Lancement 2027/Cahier des charges.pdf' } },
          { at: min(108), kind: 'offline', data: { source: 'os' } },
          ...okActivity.slice(0, 2),
        ],
        ops, conflicts: [],
      };
    }
    case 'conflict': {
      const conflicts: Conflict[] = [
        {
          id: 7, kind: 'content', orig_name: 'Budget 2027.xlsx', copy_name: 'Budget 2027 (conflit Ben 2026-12-11).xlsx',
          orig_path: '/Projets/Lancement 2027/Budget 2027.xlsx', copy_path: '/Projets/Lancement 2027/Budget 2027 (conflit Ben 2026-12-11).xlsx',
          copy_uploaded: true, created_at: min(5), state: 'open', resolution: null,
          local: { modified_at: min(28), size: 51 * 1024 }, remote: { modified_at: min(5), size: 48 * 1024, modified_by: 'Alice' },
        },
        {
          id: 8, kind: 'deleted_remote', orig_name: 'Plan de lancement.docx', copy_name: 'Plan de lancement.docx',
          orig_path: '/Projets/Lancement 2027/Plan de lancement.docx', copy_path: null, copy_uploaded: false,
          created_at: min(4), state: 'open', resolution: null,
          local: { modified_at: min(26), size: 84 * 1024 }, remote: { modified_at: min(4), modified_by: 'Claire', trashed: true },
        },
      ];
      return {
        status: { ...base, conflicts: conflicts.length },
        activity: [
          { at: min(4), kind: 'conflict', data: { path: '/Projets/Lancement 2027/Plan de lancement.docx', by: 'Claire' } },
          { at: min(5), kind: 'conflict', data: { path: '/Projets/Lancement 2027/Budget 2027.xlsx', by: 'Alice' } },
          { at: min(6), kind: 'uploaded', data: { path: '/Projets/Lancement 2027/Visuels' } },
        ],
        ops: [], conflicts,
      };
    }
    case 'error':
      return {
        status: { ...base, state: 'error', error: 'Espace disque insuffisant sur cet ordinateur', error_kind: 'disk_full', pending_ops: 1 },
        activity: [
          { at: min(1), kind: 'prefetch_suspended', data: { path: '/Photos', done: 12.4 * GB, total: 38.9 * GB } },
          { at: min(4), kind: 'uploaded', data: { path: '/Projets/Lancement 2027/Plan de lancement.docx' } },
        ],
        ops: [op(61, '/Photos/2026/Vacances-2026-0412.mov', { kind: 'download' })], conflicts: [],
      };
    case 'refused': {
      // Changes refused for good by the server (P26): read-only shared folder, destination gone, refused name.
      const ops = [
        op(81, '/Partagés avec moi/Compta 2027/Budget révisé.xlsx', { state: 'failed', attempts: 1, last_error: 'HTTP 403: {"errors":[{"status":"403","title":"Forbidden"}]}', revertible: true }),
        op(82, '/Projets/Archives 2025/Compte rendu.md', { kind: 'move', state: 'failed', attempts: 1, last_error: '404: item or destination not found on the server', revertible: true }),
        op(83, '/Documents/Notes:réunion?.txt', { state: 'failed', attempts: 1, last_error: 'HTTP 422: {"errors":[{"status":"422","title":"Unprocessable Entity","detail":"Invalid file name"}]}', revertible: true }),
      ];
      // Changes refused by a shared drive turned read-only (P35, P48): kept, retried every 10 min.
      const drive = { sharing_id: 'sh-equipe', name: 'Drive Équipe', read_only: true };
      const refused = [
        op(91, '/Drives partagés/Drive Équipe/Planning.xlsx', { state: 'refused', attempts: 1, last_error: '403: forbidden', not_before: now + 540 }),
        op(92, '/Drives partagés/Drive Équipe/Comptes rendus', { kind: 'mkdir', state: 'refused', attempts: 1, last_error: '403: forbidden', not_before: now + 540 }),
      ];
      return {
        status: { ...base, failed_ops: ops.length },
        activity: [
          { at: min(9), kind: 'write_refused', data: { drive: drive.name, sharing_id: drive.sharing_id, read_only: true, path: refused[0].item_path ?? '' } },
          ...ops.map((o, i) => ({ at: min(10 + i), kind: 'sync_error', data: { path: o.item_path ?? '', kind: o.kind, error: o.last_error ?? '' } })),
          ...okActivity.slice(0, 2),
        ],
        ops: [...ops, ...refused], conflicts: [],
        refusedDrives: Object.fromEntries(refused.map(o => [o.id, drive])),
      };
    }
    case 'drive_down':
      // A shared drive cannot be read, everything else is synchronized (H4): a warning, not an error (P49).
      return {
        status: { ...base, state: 'warning', warning_kind: 'drive_unavailable', warning: 'Shared drive(s) not reachable, retried automatically: Drive Équipe (502)',
          drives_unavailable: [{ sharing_id: 'sh-equipe', name: 'Drive Équipe', status: 502, since: min(12), error: 'HTTP 502' }] },
        activity: [{ at: min(12), kind: 'drive_unavailable', data: { drive: 'Drive Équipe', sharing_id: 'sh-equipe', status: 502 } }, ...okActivity.slice(0, 3)],
        ops: [], conflicts: [],
      };
    case 'to_enable':
      // macOS: the user has not allowed the extension of the Finder yet (ADR 037).
      return { status: { ...base, folder: { path: '/Users/ben/Library/CloudStorage/TwakeDrive-Ben', enabled: false, error: null } }, activity: okActivity, ops: [], conflicts: [] };
    case 'paused':
      return {
        status: { ...base, state: 'paused', paused: true, pending_ops: 2, paused_until: now + 112 * 60 },
        activity: [{ at: min(8), kind: 'pause', data: {} }, ...okActivity.slice(0, 2)],
        ops: [op(71, '/Projets/Lancement 2027/Plan de lancement.docx'), op(72, '/Projets/Lancement 2027/Notes atelier.md')],
        conflicts: [],
      };
  }
}
