// Presentation helpers shared by the main process (tray menu, notifications) and the renderers.
// They only turn what the service reports into French texts: no sync logic here.
import type { ActivityEntry, Conflict, DriveRefused, PendingOp, SyncStatus } from '../service/contract';
import type { DiskInfo } from './ipc';

const nbsp = ' ';

/** "48,2 Go", "620 Mo", "51 Ko" (binary units, French notation). */
export function formatBytes(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '—';
  const units = ['octets', 'Ko', 'Mo', 'Go', 'To'];
  let v = n, u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  if (u === 0) return `${Math.round(v)}${nbsp}${v < 2 ? 'octet' : 'octets'}`;
  const s = v < 100 ? (Math.round(v * 10) / 10).toString().replace('.', ',') : Math.round(v).toString();
  return `${s}${nbsp}${units[u]}`;
}

/** What the contents take on this computer: those kept for good (« Préchargé »), those kept as long as there is room. */
export function spaceKept(status: SyncStatus | null | undefined): { pinned: number; auto: number } {
  const pinned = status?.pinned_bytes ?? 0;
  return { pinned, auto: Math.max(0, (status?.cache_bytes ?? 0) - pinned) };
}

/** Left free on the disk: `min_free_bytes` of the service by default. */
const ROOM_LEFT = 1e9;

/** What is still to download for the folders kept offline fills the disk, or does not fit. null: it fits, or the disk is unknown. */
export function roomWarning(toDownload: number, disk: DiskInfo | null): string | null {
  if (!disk?.total || toDownload <= 0 || toDownload + ROOM_LEFT <= disk.free) return null;
  return `${toDownload > disk.free ? 'Place insuffisante sur ce disque' : 'Ce disque serait presque plein'} : ${formatBytes(toDownload)} à télécharger, `
    + `${formatBytes(disk.free)} libres. Gardez-en moins hors ligne, ou libérez de la place.`;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const clock = (at: number) => { const d = new Date(at * 1000); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** "à l'instant", "il y a 25 min", "10:02" (today), "hier", "12 déc.". */
export function formatRelative(at: number | undefined, now = Date.now() / 1000): string {
  if (!at) return '';
  const diff = now - at;
  if (diff < 60) return 'à l\'instant';
  if (diff < 3600) return `il y a ${Math.floor(diff / 60)}${nbsp}min`;
  const d = new Date(at * 1000), n = new Date(now * 1000);
  const sameDay = d.toDateString() === n.toDateString();
  if (sameDay) return clock(at);
  const y = new Date(n); y.setDate(n.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'hier';
  const months = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  return `${d.getDate()} ${months[d.getMonth()]}`;
}

/** "20 s", "4 min", "1 h 52". */
export function formatDuration(s: number): string {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s}${nbsp}s`;
  if (s < 3600) return `${Math.round(s / 60)}${nbsp}min`;
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return m ? `${h}${nbsp}h${nbsp}${pad(m)}` : `${h}${nbsp}h`;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('fr-FR')} ${n > 1 ? many : one}`;

/** Twake answers, but does not give this shared drive (rights changed, sharing gone): no server is down. */
const accessRefused = (httpStatus: unknown) => httpStatus === 403 || httpStatus === 404;

export type ViewKind = 'ok' | 'sync' | 'offline' | 'conflict' | 'error' | 'warning' | 'paused' | 'stopped' | 'starting';
export interface Banner { tone: 'info' | 'warn' | 'err'; text: string; action?: { id: 'resume' | 'conflicts' | 'free-space' | 'restart-service' | 'reconnect' | 'refused' | 'enable-extension'; label: string } }
export interface StatusView { kind: ViewKind; title: string; sub: string; banner?: Banner }

const STARTING: StatusView = { kind: 'starting', title: 'Démarrage…', sub: 'Lecture de l\'état de votre Drive' };

/** Header of the panel / Activity window / first tray menu line. */
export function statusView(status: SyncStatus | null, connected: boolean, conflicts: Conflict[] = [], now = Date.now() / 1000): StatusView {
  if (!connected && status?.state === 'starting') return STARTING;
  if (!connected || !status) {
    return {
      kind: 'stopped', title: 'Service arrêté', sub: 'Le service de synchronisation ne répond pas',
      banner: { tone: 'err', text: 'Vos fichiers ne sont pas synchronisés tant que le service est arrêté.', action: { id: 'restart-service', label: 'Relancer le service' } },
    };
  }
  const pending = status.pending_ops;
  if (status.paused || status.state === 'paused') {
    return {
      kind: 'paused', title: 'Synchronisation en pause',
      sub: status.paused_until ? `Reprise automatique dans ${formatDuration(status.paused_until - now)}` : `${plural(pending, 'modification', 'modifications')} en attente`,
      banner: { tone: 'warn', text: 'Les fichiers déjà présents restent utilisables ; les autres ne seront pas téléchargés.', action: { id: 'resume', label: 'Reprendre' } },
    };
  }
  if (status.state === 'offline' || status.offline) {
    return {
      kind: 'offline', title: 'Hors ligne',
      sub: [status.offline_since ? `Depuis ${clock(status.offline_since)}` : '', pending ? `${plural(pending, 'modification', 'modifications')} en attente` : 'Aucune modification en attente'].filter(Boolean).join(' · '),
      banner: { tone: 'info', text: 'Vos fichiers conservés restent disponibles. Les modifications seront envoyées automatiquement au retour du réseau.' },
    };
  }
  if (status.state === 'error' && status.error_kind === 'server_unavailable') {
    // Transient server errors (5xx, 429): the changes stay queued and are retried (BUG-EDGE-5).
    return {
      kind: 'error', title: 'Serveur Twake indisponible',
      sub: [pending ? `${plural(pending, 'modification', 'modifications')} en attente` : '', status.retry_at ? `nouvelle tentative à ${clock(status.retry_at)}` : 'nouvelle tentative automatique'].filter(Boolean).join(' · '),
      banner: { tone: 'warn', text: 'Le serveur Twake a répondu une erreur. Vos modifications sont conservées sur cet ordinateur et seront envoyées automatiquement.' },
    };
  }
  if (status.state === 'error') {
    const diskFull = status.error_kind === 'disk_full';
    if (status.error_kind === 'auth_expired') {
      return {
        kind: 'error', title: 'Reconnexion nécessaire', sub: 'Votre espace Twake a refusé l\'autorisation de cet appareil',
        banner: { tone: 'err', text: 'L\'autorisation de cet appareil a expiré ou a été révoquée. Reconnectez votre compte pour reprendre la synchronisation.', action: { id: 'reconnect', label: 'Reconnecter…' } },
      };
    }
    return {
      kind: 'error', title: 'Synchronisation bloquée', sub: status.error || 'Erreur du service de synchronisation',
      banner: diskFull
        ? { tone: 'err', text: 'L\'espace disque est presque plein : le préchargement est suspendu.', action: { id: 'free-space', label: 'Libérer de l\'espace…' } }
        : { tone: 'err', text: status.error || 'Le service a rencontré une erreur. Il réessaiera automatiquement.' },
    };
  }
  // macOS shows the folder once the user has allowed the extension of the Finder (ADR 037).
  if (status.folder && !status.folder.enabled) {
    return status.folder.error && !status.folder.path
      ? {
        kind: 'error', title: 'Twake Drive absent du Finder', sub: status.folder.error,
        banner: { tone: 'err', text: 'macOS n\'a pas pu ajouter le dossier Twake Drive au Finder.', action: { id: 'restart-service', label: 'Réessayer' } },
      }
      : {
        kind: 'warning', title: 'Twake Drive à activer', sub: 'macOS attend votre accord',
        banner: { tone: 'warn', text: 'Vos fichiers apparaîtront dans le Finder dès que l\'extension Twake Drive sera activée dans les Réglages Système.', action: { id: 'enable-extension', label: 'Ouvrir les Réglages Système' } },
      };
  }
  if (status.conflicts > 0) {
    const one = conflicts.length === 1 ? conflicts[0] : undefined;
    return {
      kind: 'conflict', title: `${plural(status.conflicts, 'conflit', 'conflits')} à résoudre`, sub: 'Le reste est à jour',
      banner: {
        tone: 'err',
        text: one
          ? `« ${one.orig_name} » a été modifié sur cet ordinateur et sur le serveur. Les deux versions sont conservées.`
          : 'Des fichiers ont été modifiés à deux endroits. Toutes les versions sont conservées.',
        action: { id: 'conflicts', label: 'Résoudre…' },
      },
    };
  }
  if (status.state === 'syncing') {
    const t = status.transfer;
    const items = t?.items ?? pending;
    return {
      kind: 'sync', title: `Synchronisation… ${plural(items, 'élément', 'éléments')}`,
      sub: t ? `${t.uploads === 0 ? 'Téléchargement' : t.downloads ? 'Transfert' : 'Envoi'} de ${formatBytes(t.total_bytes)}${t.eta_s ? ` · environ ${formatDuration(t.eta_s)}` : ''}` : 'Recherche des modifications',
    };
  }
  if (status.state === 'starting') return STARTING;
  if (status.failed_ops) {
    // Changes refused for good by the server: kept on this device, never silent.
    return {
      kind: 'error', title: `${plural(status.failed_ops, 'modification refusée', 'modifications refusées')} par le serveur`,
      sub: 'Le reste est à jour',
      banner: { tone: 'err', text: 'Le serveur Twake a refusé certaines modifications ; elles sont conservées sur cet ordinateur.', action: { id: 'refused', label: 'Voir les modifications refusées' } },
    };
  }
  if (status.refused_ops) {
    // Changes refused by a shared drive (read-only now, P35): kept and tried again; the user decides (P48).
    const drives = (status.drives_refused ?? []).map(d => `« ${d.name} »`);
    return {
      kind: 'warning', title: `${plural(status.refused_ops, 'modification refusée', 'modifications refusées')} par un drive partagé`,
      sub: 'Le reste est à jour',
      banner: { tone: 'warn', text: `${drives.length ? `${drives.join(', ')} n'accepte plus vos modifications` : 'Un drive partagé n\'accepte plus vos modifications'} (lecture seule ?). Elles sont conservées sur cet ordinateur et réessayées toutes les 10 minutes.`, action: { id: 'refused', label: 'Voir les modifications refusées' } },
    };
  }
  if (status.state === 'warning') {
    // A shared drive cannot be read while everything else is synchronized (H4): orange, not red (P49).
    const down = status.drives_unavailable ?? [];
    const refused = down.filter(d => accessRefused(d.status)), silent = down.filter(d => !accessRefused(d.status));
    const names = (l: typeof down) => l.map(d => `« ${d.name} »`).join(', ');
    const what = [
      ...(silent.length || !refused.length ? [`${names(silent) || 'Un drive partagé'} ${silent.length > 1 ? 'ne répondent pas' : 'ne répond pas'}`] : []),
      ...(refused.length ? [`Twake refuse l'accès à ${names(refused)}`] : []),
    ].join(', ');
    const how = refused.length && !silent.length ? 'inaccessible' : 'injoignable';
    return {
      kind: 'warning', title: down.length > 1 ? `Drives partagés ${how}s` : `Drive partagé ${how}`,
      sub: 'Le reste est à jour',
      banner: { tone: 'warn', text: `${what} pour le moment ; nouvel essai automatique. Le reste de votre Drive est synchronisé.` },
    };
  }
  return {
    kind: 'ok', title: 'Votre Drive est à jour',
    sub: status.last_sync_at ? `Dernière synchronisation ${formatRelative(status.last_sync_at, now)}` : (pending ? `${plural(pending, 'modification', 'modifications')} en attente` : 'Tout est synchronisé'),
  };
}

export type FileKind = 'folder' | 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'img' | 'md' | 'file' | 'event';
export function fileKind(name: string, isDir = false): FileKind {
  if (isDir) return 'folder';
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (!name.includes('.')) return 'folder';
  if (['doc', 'docx', 'odt'].includes(ext)) return 'docx';
  if (['xls', 'xlsx', 'ods', 'csv'].includes(ext)) return 'xlsx';
  if (['ppt', 'pptx', 'odp'].includes(ext)) return 'pptx';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'heic', 'mov', 'mp4'].includes(ext)) return 'img';
  if (['md', 'txt'].includes(ext)) return 'md';
  return 'file';
}

export type RowIcon = 'check' | 'download' | 'sync' | 'pending' | 'cloud' | 'conflict' | 'error' | 'pause' | 'play' | 'pin' | 'unpin' | 'offline' | 'online' | 'info';
export interface Row { name: string; meta: string; icon: RowIcon; kind: FileKind; path?: string; progress?: number }

const baseName = (p?: string) => (p ?? '').split('/').filter(Boolean).pop() ?? '';
const parentDir = (p?: string) => (p ?? '').split('/').filter(Boolean).slice(0, -1).join('/');

/** One activity entry as a list row (name, meta line, state icon). */
export function describeActivity(e: ActivityEntry, now = Date.now() / 1000): Row {
  const path = e.data.path;
  const name = baseName(path) || e.data.name || '';
  const when = formatRelative(e.at, now);
  const where = parentDir(path);
  const kind = fileKind(name);
  const by = e.data.by ? ` par ${e.data.by}` : '';
  const r = (meta: string, icon: RowIcon, n = name): Row => ({ name: n, meta: [meta, when].filter(Boolean).join(' · '), icon, kind: n === name ? kind : 'event', path });
  switch (e.kind) {
    case 'uploaded': return r(`Envoyé${where ? ` · ${where}` : ''}`, 'check');
    case 'downloaded': return r(`Modifié${by} · téléchargé`, 'download');
    case 'created': return r(`Ajouté${by || ' par vous'}${where ? ` · ${where}` : ''}`, 'check');
    case 'renamed': return r(`Renommé${e.data.from ? ` (${e.data.from} → ${name})` : ''}`, 'check');
    case 'moved': return r(`Déplacé${where ? ` vers ${where}` : ''}`, 'check');
    case 'moved_to_drive': return r(`Déplacé dans « ${String(e.data.drive ?? where ?? 'un drive partagé')} » · historique non conservé`, 'info');
    case 'trashed': return r(`Mis à la corbeille${by}`, 'check');
    case 'conflict': return r(`Conflit${e.data.by ? ` · modifié par ${e.data.by} en même temps que vous` : ''}`, 'conflict');
    case 'conflict_resolved': return r('Conflit résolu', 'check');
    case 'rename_conflict': case 'name_clash': return r('Nom en double · renommé automatiquement', 'conflict');
    case 'offline_read': return r('Ouverture impossible : non téléchargé', 'cloud');
    case 'offline': return r('Connexion perdue', 'offline', 'Hors ligne');
    case 'online': return r('Connexion rétablie', 'online', 'En ligne');
    case 'restore': return r('Restauré depuis la corbeille', 'check');
    case 'redownload': return r('Téléchargé à nouveau', 'download');
    case 'forbidden': return r('Modification refusée : accès en lecture seule', 'error');
    case 'quota_exceeded': return r('Envoi impossible : espace Twake plein', 'error');
    case 'sync_retry': return r('Erreur du serveur · conservé ici, nouvel essai automatique', 'error');
    case 'sync_error': return r('Modification refusée par le serveur · conservée sur cet ordinateur', 'error');
    case 'sync_reverted': return r(`Modification annulée : état du serveur rétabli${e.data.recovered_path ? ' · votre version est dans « Récupérés »' : ''}`, 'info');
    case 'move_cancelled': return r('Déplacement annulé : le dossier a été déplacé ailleurs sur le serveur', 'conflict');
    case 'pin': return r('Toujours disponible sur cet appareil', 'pin');
    case 'unpin': return r('N\'est plus conservé en permanence', 'unpin');
    case 'pinned_downloaded': return r(`Disponible hors ligne${e.data.files ? ` · ${plural(e.data.files, 'fichier', 'fichiers')}` : ''}`, 'check', name || 'Préchargement');
    case 'prefetch_suspended': return r(`Préchargement suspendu${e.data.total ? ` · ${formatBytes(e.data.done as number)} sur ${formatBytes(e.data.total as number)}` : ''}`, 'error');
    case 'pause': return r('Synchronisation mise en pause', 'pause', 'Pause');
    case 'resume': return r('Synchronisation reprise', 'play', 'Reprise');
    case 'evicted': return r(`Espace libéré${e.data.files ? ` · ${plural(e.data.files, 'fichier', 'fichiers')}` : ''}${e.data.bytes ? ` (${formatBytes(e.data.bytes as number)})` : ''}`, 'unpin', name || 'Espace libéré');
    case 'resync': return r('Vérification de tous les fichiers demandée', 'sync', 'Vérification');
    // Shared drives (H4, P35, P51) and sharings.
    case 'drive_unavailable': return r(`${accessRefused(e.data.status) ? 'Accès refusé par Twake' : 'Drive partagé injoignable'} · nouvel essai automatique`, 'error', driveName(e));
    case 'drive_available': return r('Drive partagé de nouveau joignable', 'online', driveName(e));
    case 'write_refused': return r('Modifications refusées (lecture seule ?) · conservées ici, nouvel essai toutes les 10 min', 'error', driveName(e));
    case 'drive_read_only': return r(`Passé en lecture seule${e.data.held ? ` · ${plural(Number(e.data.held), 'modification conservée', 'modifications conservées')} ici` : ''}`, 'info', driveName(e));
    case 'drive_writable': return r('De nouveau modifiable · modifications en attente envoyées', 'check', driveName(e));
    case 'share_read_only': return r('Dossier partagé passé en lecture seule', 'info', String(e.data.name ?? ''));
    case 'share_writable': return r('Dossier partagé de nouveau modifiable', 'check', String(e.data.name ?? ''));
    case 'refused_cancelled': return r(`Modifications refusées abandonnées${e.data.recovered ? ' · vos versions sont dans « Récupérés »' : ''}`, 'info', driveName(e));
    case 'share_removed': return r(`Partage retiré${e.data.recovered ? ` · ${plural(Number(e.data.recovered), 'fichier mis', 'fichiers mis')} dans « Récupérés »` : ''}`, 'info', String(e.data.name ?? ''));
    case 'drive_changes_dropped': return r(droppedText(e), 'info', driveName(e));
    // macOS (ADR 037).
    case 'trash_emptied': return r(TRASH_NOTICE.title, 'info', 'Corbeille du Mac vidée');
    // A content that could not go where it was meant to: kept where it was (`in_place`: a stop of the service had left it
    // out of the queue), beside, or in « Récupérés ».
    case 'recovered': return r(e.data.in_place ? 'Modification retrouvée · sera envoyée'
      : path?.startsWith('/Récupérés/') ? 'Votre version est conservée dans « Récupérés »'
      : 'Supprimé ailleurs pendant sa modification ici · votre version est conservée', 'info');
    default: return r(e.kind, 'info', name || e.kind);
  }
}

const driveName = (e: ActivityEntry) => String(e.data.drive ?? e.data.name ?? 'Drive partagé');

/** P51: what a removed shared drive took with it (folders created and renames made on this device, not sent). */
export function droppedText(e: ActivityEntry): string {
  const folders = Array.isArray(e.data.folders) ? (e.data.folders as string[]) : [];
  const renames = Array.isArray(e.data.renames) ? (e.data.renames as { path: string; from: string }[]) : [];
  const parts = [
    folders.length ? `${plural(folders.length, 'dossier créé', 'dossiers créés')} (${folders.map(baseName).join(', ')})` : '',
    renames.length ? `${plural(renames.length, 'renommage', 'renommages')} (${renames.map(x => `${x.from} → ${baseName(x.path)}`).join(', ')})` : '',
  ].filter(Boolean).join(' et ');
  return `Drive retiré : ${parts || 'modifications'} faits ici non envoyés${e.data.recovered ? ' · les fichiers modifiés sont dans « Récupérés »' : ''}`;
}

/** Writes refused by one shared drive (`drives.refused`, P35), for the « Modifications refusées » screen (P48). */
export interface DriveRefusedView { sharingId: string; name: string; title: string; items: string[]; more: number; next: string }
export function describeDriveRefused(d: DriveRefused, now = Date.now() / 1000): DriveRefusedView {
  const shown = d.items.slice(0, 5).map(p => baseName(p) || p);
  const next = d.next_retry && d.next_retry > now ? `nouvel essai dans ${formatDuration(d.next_retry - now)}` : 'nouvel essai automatique';
  return {
    sharingId: d.sharing_id, name: d.name, items: shown, more: Math.max(0, d.items.length - shown.length), next,
    title: `${plural(d.ops, 'modification refusée', 'modifications refusées')} par « ${d.name} »${d.read_only ? ' (lecture seule)' : ''}`,
  };
}

/** A queued operation as a list row. */
export function describeOp(op: PendingOp, paused = false): Row {
  const name = baseName(op.item_path ?? '');
  const isDir = op.kind === 'mkdir';
  if (op.state === 'running' && op.size) {
    const done = op.progress_bytes ?? 0;
    return { name, meta: `Envoi · ${formatBytes(done)} sur ${formatBytes(op.size)}`, icon: 'sync', kind: fileKind(name), path: op.item_path ?? undefined, progress: Math.round((done / op.size) * 100) };
  }
  const label: Record<string, string> = { upload: 'En attente d\'envoi', mkdir: 'Dossier en attente de création', move: 'Déplacement ou renommage en attente', trash: 'Suppression en attente', download: 'Téléchargement en attente' };
  const meta = paused ? 'En attente (pause)' : (label[op.kind] ?? 'En attente') + (op.last_error ? ` · ${op.last_error}` : '');
  return { name, meta, icon: 'pending', kind: fileKind(name, isDir), path: op.item_path ?? undefined };
}

/** Quota line: "48,2 Go utilisés sur 100 Go". */
export function quotaLine(status: SyncStatus | null): string | undefined {
  const q = status?.quota;
  if (!q) return undefined;
  return q.total_bytes ? `${formatBytes(q.used_bytes)} utilisés sur ${formatBytes(q.total_bytes)}` : `${formatBytes(q.used_bytes)} utilisés`;
}

/** Name of this device in the Twake account (Paramètres › Appareils): « Twake Desktop NG (<machine>) »
 *  (Ben, 2026-12-15, 3.1). macOS host names end with ".local": dropped. */
export function deviceName(hostname: string): string {
  const host = hostname.trim().replace(/\.local$/i, '');
  return host ? `Twake Desktop NG (${host})` : 'Twake Desktop NG';
}

/** Desktop notification after a move into a shared drive hosted on another Twake instance (`moved_to_drive`,
 *  ADR 019): the members of the drive now have access, and the version history did not follow (Ben,
 *  2026-12-15, C.2: no dialog is possible in the file manager, so the user is told afterwards). */
export function driveMoveNotice(e: ActivityEntry): { title: string; body: string } {
  const name = baseName(e.data.path) || e.data.name || 'L\'élément';
  const drive = typeof e.data.drive === 'string' && e.data.drive ? e.data.drive : 'un drive partagé';
  return {
    title: `« ${name} » déplacé dans « ${drive} »`,
    body: 'Les membres de ce drive partagé y ont désormais accès. Son historique des versions n\'a pas suivi.',
  };
}

/** Desktop notification the first time the Mac's trash is emptied: the Finder has just announced a deletion for good, and
 *  nothing is erased at Twake (ADR 003, ADR 037). */
export const TRASH_NOTICE = {
  title: 'Vos fichiers restent dans la corbeille de Twake Drive',
  body: 'Vider la corbeille du Mac ne les supprime pas de votre espace Twake : vous pouvez encore les y restaurer.',
};

/** Where the version of a conflict that is not kept goes, to follow « dans ». A shared drive of someone else has no
 *  trash of its own: the server uses the one of its owner, which a member does not find in their own Drive. */
export function conflictTrash(c: Conflict): string {
  if (!c.shared_drive) return 'la corbeille de Twake Drive';
  return `la corbeille du propriétaire du drive partagé${c.shared_drive.owner ? `, ${c.shared_drive.owner}` : ''}`;
}

/** A change refused for good by the server (`ops.list {all}`, state `failed`), for the « Modifications refusées »
 *  list of the main window (P26): what the change was, and why it was refused, in French. */
export interface RefusedChange { id: number; name: string; path: string; where: string; action: string; reason: string; detail: string; kind: FileKind; revertible: boolean }

const OP_ACTIONS: Record<string, string> = {
  upload: 'Envoi du fichier', mkdir: 'Création du dossier', move: 'Renommage ou déplacement', trash: 'Mise à la corbeille',
  restore: 'Restauration depuis la corbeille', meta: 'Modification des propriétés', chmod: 'Modification des propriétés',
};

/** French reason of a refusal, from the service's `last_error` (« HTTP 403: … », « 404: … », …). */
export function refusalReason(lastError: string | null | undefined, kind = ''): string {
  const e = lastError ?? '';
  const status = Number((/(?:^|HTTP\s)(\d{3})\b/.exec(e) ?? [])[1] ?? 0);
  if (status === 403) return 'Accès en lecture seule : vous ne pouvez pas modifier cet élément sur le serveur.';
  if (status === 404) return kind === 'move' ? 'Le dossier de destination ou l\'élément n\'existe plus sur le serveur.' : 'L\'élément n\'existe plus sur le serveur.';
  if (status === 409) return 'Un élément du même nom existe déjà à cet endroit sur le serveur.';
  if (status === 412) return 'L\'élément a été modifié entre-temps sur le serveur.';
  if (status === 413) return 'Espace Twake plein ou fichier trop volumineux pour votre espace.';
  if (status === 400 || status === 422) return 'Le serveur refuse ce nom ou ce contenu (caractère ou longueur non acceptés).';
  if (status >= 500) return 'Le serveur répond une erreur à chaque essai.';
  if (/md5/i.test(e)) return 'Le contenu reçu par le serveur ne correspond pas au fichier envoyé.';
  return 'Refusée par le serveur.';
}

export function describeRefused(op: PendingOp): RefusedChange {
  const path = op.item_path ?? '';
  const name = baseName(path) || `Élément ${op.id}`;
  return {
    id: op.id, name, path, where: parentDir(path) ? `/${parentDir(path)}` : 'Racine du Drive', action: OP_ACTIONS[op.kind] ?? 'Modification',
    reason: refusalReason(op.last_error, op.kind), detail: op.last_error ?? '', kind: fileKind(name, op.kind === 'mkdir'),
    revertible: op.revertible === true,
  };
}
