import { describe, expect, it } from 'vitest';
import { describeActivity, describeOp, driveMoveNotice, formatBytes, formatDuration, formatRelative, roomWarning, spaceKept, statusView } from '../../src/shared/present';
import { buildLinuxMenu, buildPanelContextMenu } from '../../src/shared/trayMenu';
import { buildScenario, SCENARIOS } from '../../src/service/mock/scenarios';
import { conflictTrash } from '../../src/shared/present';

const NOW = new Date(2026, 11, 15, 14, 0, 0).getTime() / 1000;
const nb = (s: string) => s.replace(/ /g, ' ');

describe('formatting', () => {
  it('formats sizes in French binary units', () => {
    expect(nb(formatBytes(48.2 * 1024 ** 3))).toBe('48,2 Go');
    expect(nb(formatBytes(620 * 1024 ** 2))).toBe('620 Mo');
    expect(nb(formatBytes(51 * 1024))).toBe('51 Ko');
    expect(nb(formatBytes(1))).toBe('1 octet');
    expect(formatBytes(undefined)).toBe('—');
  });
  it('formats relative times and durations', () => {
    expect(formatRelative(NOW - 10, NOW)).toBe('à l\'instant');
    expect(nb(formatRelative(NOW - 25 * 60, NOW))).toBe('il y a 25 min');
    expect(formatRelative(NOW - 4 * 3600, NOW)).toBe('10:00');
    expect(formatRelative(NOW - 24 * 3600, NOW)).toBe('hier');
    expect(nb(formatDuration(112 * 60))).toBe('1 h 52');
    expect(nb(formatDuration(20))).toBe('20 s');
  });
  it('counts once what is pinned and on this computer', () => {
    const space = (cache_bytes: number, pinned_bytes?: number) => spaceKept({ ...buildScenario('up_to_date', NOW).status, cache_bytes, pinned_bytes });
    expect(space(500, 300)).toEqual({ pinned: 300, auto: 200 });
    expect(space(500)).toEqual({ pinned: 0, auto: 500 }); // Windows does not tell them apart
    expect(spaceKept(null)).toEqual({ pinned: 0, auto: 0 });
  });
});

describe('room on the disk for what is kept offline', () => {
  const GB = 1024 ** 3, disk = (free: number) => ({ path: '/', free: free * GB, total: 500 * GB });
  it('warns when what is to download does not fit, or fills the disk', () => {
    expect(nb(roomWarning(12 * GB, disk(10))!)).toBe('Place insuffisante sur ce disque : 12 Go à télécharger, 10 Go libres. Gardez-en moins hors ligne, ou libérez de la place.');
    expect(nb(roomWarning(9.5 * GB, disk(10))!)).toContain('Ce disque serait presque plein : 9,5 Go à télécharger, 10 Go libres.');
  });
  it('says nothing when it fits, when nothing is left to download, or when the disk is unknown', () => {
    expect(roomWarning(8 * GB, disk(10))).toBeNull();
    expect(roomWarning(0, disk(0.1))).toBeNull();
    expect(roomWarning(12 * GB, null)).toBeNull();
    expect(roomWarning(12 * GB, { path: '/', free: 0, total: 0 })).toBeNull();
  });
});

describe('status header per scenario (mockup texts)', () => {
  const view = (name: (typeof SCENARIOS)[number]) => {
    const d = buildScenario(name, NOW);
    return statusView(d.status, true, d.conflicts, NOW);
  };
  it('matches the mockup', () => {
    expect(view('up_to_date')).toMatchObject({ kind: 'ok', title: 'Votre Drive est à jour' });
    expect(nb(view('up_to_date').sub)).toBe('Dernière synchronisation il y a 2 min');
    expect(view('syncing')).toMatchObject({ kind: 'sync', title: 'Synchronisation… 3 éléments' });
    expect(nb(view('syncing').sub)).toBe('Envoi de 7,9 Mo · environ 20 s');
    expect(view('offline')).toMatchObject({ kind: 'offline', title: 'Hors ligne', sub: 'Depuis 12:12 · 3 modifications en attente' });
    expect(view('conflict')).toMatchObject({ kind: 'conflict', title: '2 conflits à résoudre', sub: 'Le reste est à jour' });
    expect(view('error')).toMatchObject({ kind: 'error', title: 'Synchronisation bloquée' });
    expect(view('error').banner?.action?.id).toBe('free-space');
    expect(view('paused')).toMatchObject({ kind: 'paused', title: 'Synchronisation en pause' });
    expect(nb(view('paused').sub)).toBe('Reprise automatique dans 1 h 52');
  });
  it('shows "Service arrêté" when the service is unreachable', () => {
    expect(statusView(null, false)).toMatchObject({ kind: 'stopped', title: 'Service arrêté' });
  });
  it('shows server errors being retried and changes refused for good (BUG-EDGE-5)', () => {
    const base = { state: 'up_to_date' as const, pending_ops: 0, conflicts: 0, offline: false, paused: false, cache_bytes: 0, cache_files: 0, cache_limit_bytes: 0 };
    const retrying = statusView({ ...base, state: 'error', error_kind: 'server_unavailable', pending_ops: 2, retry_at: NOW + 60 }, true, [], NOW);
    expect(retrying).toMatchObject({ kind: 'error', title: 'Serveur Twake indisponible' });
    expect(nb(retrying.sub)).toContain('2 modifications en attente · nouvelle tentative à');
    const refused = statusView({ ...base, failed_ops: 1 }, true, [], NOW);
    expect(refused).toMatchObject({ kind: 'error', title: '1 modification refusée par le serveur' });
  });
  it('macOS: the folder waits for the user, or macOS refused it (ADR 037)', () => {
    expect(view('to_enable')).toMatchObject({ kind: 'warning', title: 'Twake Drive à activer', banner: { action: { id: 'enable-extension' } } });
    const { status } = buildScenario('to_enable', NOW);
    const refused = statusView({ ...status, folder: { path: null, enabled: false, error: 'Aucun espace' } }, true, [], NOW);
    expect(refused).toMatchObject({ kind: 'error', sub: 'Aucun espace', banner: { action: { id: 'restart-service' } } });
    // Allowed, or not told yet: nothing to say.
    for (const folder of [null, { path: '/Users/ben/Library/CloudStorage/TwakeDrive-Ben', enabled: true, error: null }])
      expect(statusView({ ...status, folder }, true, [], NOW).kind).toBe('ok');
    // What stops everything comes first.
    expect(statusView({ ...status, paused: true }, true, [], NOW).kind).toBe('paused');
  });
  it('macOS: during the first synchronization the service does not answer yet', () => {
    expect(statusView(buildScenario('starting', NOW).status, false).title).toBe('Démarrage…');
  });
});

describe('rows', () => {
  it('describes activity entries of twake-sync and proposed kinds', () => {
    expect(describeActivity({ id: 1, at: NOW - 120, kind: 'uploaded', data: { path: '/Projets/Lancement 2027/Plan de lancement.docx' } }, NOW))
      .toMatchObject({ name: 'Plan de lancement.docx', icon: 'check', kind: 'docx' });
    expect(describeActivity({ id: 2, at: NOW, kind: 'offline_read', data: { path: '/a/Cahier.pdf' } }, NOW).meta).toContain('non téléchargé');
    const moved = { id: 3, at: NOW, kind: 'moved_to_drive', data: { path: '/Drives partagés/Drive Équipe/Budget.xlsx', drive: 'Drive Équipe', owner: 'Alice', history: false } };
    expect(describeActivity(moved, NOW).meta).toContain('Déplacé dans « Drive Équipe » · historique non conservé');
    // C.2: desktop notification after a move into a drive of another instance.
    expect(driveMoveNotice(moved)).toEqual({
      title: '« Budget.xlsx » déplacé dans « Drive Équipe »',
      body: 'Les membres de ce drive partagé y ont désormais accès. Son historique des versions n\'a pas suivi.',
    });
    expect(driveMoveNotice({ id: 4, at: NOW, kind: 'moved_to_drive', data: { path: '/x/Notes' } }).title).toBe('« Notes » déplacé dans « un drive partagé »');
    expect(describeActivity({ id: 3, at: NOW, kind: 'pause', data: {} }, NOW).name).toBe('Pause');
    expect(describeActivity({ id: 4, at: NOW, kind: 'quota_exceeded', data: { path: '/x.bin' } }, NOW).icon).toBe('error');
    expect(describeActivity({ id: 5, at: NOW, kind: 'trash_emptied', data: {} }, NOW)).toMatchObject({ name: 'Corbeille du Mac vidée', kind: 'event' });
  });
  it('says where a content that could not be sent was kept', () => {
    const kept = (data: Record<string, unknown>) => describeActivity({ id: 1, at: NOW, kind: 'recovered', data }, NOW).meta;
    expect(kept({ path: '/Docs/a.txt', in_place: true })).toContain('sera envoyée');
    expect(kept({ path: '/Récupérés/a.txt' })).toContain('dans « Récupérés »');
    expect(kept({ path: '/Docs/a (récupéré).txt' })).toContain('Supprimé ailleurs pendant sa modification ici');
  });
  it('describes queued ops with progress', () => {
    const r = describeOp({ id: 1, kind: 'upload', state: 'running', attempts: 0, item_path: '/a/b.pptx', size: 100, progress_bytes: 45 });
    expect(r.progress).toBe(45);
    expect(describeOp({ id: 2, kind: 'mkdir', state: 'queued', attempts: 0, item_path: '/a/Visuels' }).kind).toBe('folder');
  });
  it('says whose trash gets the version of a conflict that is not kept', () => {
    const [c] = buildScenario('conflict', NOW).conflicts;
    expect(conflictTrash(c)).toBe('la corbeille de Twake Drive');
    expect(conflictTrash({ ...c, shared_drive: null })).toBe('la corbeille de Twake Drive');
    expect(conflictTrash({ ...c, shared_drive: { owner: 'Alice' } })).toBe('la corbeille du propriétaire du drive partagé, Alice');
    expect(conflictTrash({ ...c, shared_drive: { owner: null } })).toBe('la corbeille du propriétaire du drive partagé');
  });
});

describe('tray menu', () => {
  const labels = (items: ReturnType<typeof buildLinuxMenu>) => items.map(i => (i.separator ? '---' : i.label));
  it('builds the Linux menu of the mockup', () => {
    const d = buildScenario('conflict', NOW);
    const m = buildLinuxMenu({ status: d.status, connected: true, activity: d.activity.map((a, i) => ({ ...a, id: i + 1 })), now: NOW });
    expect(labels(m).map(l => nb(l ?? ''))).toEqual([
      '2 conflits à résoudre', '48,2 Go utilisés sur 100 Go', '---', 'Ouvrir Twake', 'Synchronisation et activité', 'Rechercher…', 'Préférences', 'Répertoires synchronisés', '---',
      'Activité récente', 'Résoudre 2 conflits…', '---', 'Mettre en pause la synchronisation', 'Ouvrir Twake web', '---', 'Quitter (la synchronisation continue)',
    ]);
    expect(m.filter(i => i.action).map(i => i.action)).toEqual(['home', 'main', 'search', 'prefs', 'open-drive', 'conflicts', 'pause', 'apps', 'quit']);
    const sub = m.find(i => i.label === 'Activité récente')!.submenu!;
    expect(sub.at(-1)).toMatchObject({ label: 'Afficher toute l\'activité…', action: 'activity' });
  });
  it('switches pause / resume and shows ✓ when up to date', () => {
    const p = buildScenario('paused', NOW);
    expect(labels(buildLinuxMenu({ status: p.status, connected: true, activity: [], now: NOW }))).toContain('Reprendre la synchronisation');
    const ok = buildScenario('up_to_date', NOW);
    expect(buildLinuxMenu({ status: ok.status, connected: true, activity: [], now: NOW })[0].label).toBe('✓ Votre Drive est à jour');
  });
  it('offers to restart a stopped service, and only the wizard before onboarding', () => {
    const m = buildLinuxMenu({ status: null, connected: false, activity: [] });
    expect(m[0].label).toBe('Service arrêté');
    expect(m.some(i => i.action === 'restart-service')).toBe(true);
    expect(m.some(i => i.action === 'pause')).toBe(false);
    expect(buildLinuxMenu({ status: null, connected: false, activity: [], onboarding: true }).filter(i => i.action).map(i => i.action)).toEqual(['wizard', 'quit']);
    expect(buildPanelContextMenu({ status: null, connected: true, activity: [] }).map(i => i.action).filter(Boolean)).toEqual(['home', 'main', 'search', 'prefs', 'open-drive', 'pause', 'apps', 'quit']);
  });
  it('does not promise that the synchronization goes on when it leaves with the app', () => {
    for (const onboarding of [false, true]) {
      const last = (endsWithApp: boolean) => buildPanelContextMenu({ status: null, connected: false, activity: [], onboarding, endsWithApp }).at(-1)!.label;
      expect(last(false)).toBe('Quitter (la synchronisation continue)');
      expect(last(true)).toBe('Quitter');
    }
  });
});
