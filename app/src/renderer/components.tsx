// Shared UI pieces (status header, banners, activity rows, file badges), built on cozy-ui.
import React from 'react';
import { Icon, Check, CheckCircle, Cloud, CloudSync, Download, Offline, Online, Warning, WarningCircle, Clock, Info, Pin, Uncloud, Sync, Folder } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import type { Banner, FileKind, Row, RowIcon, StatusView, ViewKind } from '../shared/present';

const PauseGlyph = (p: React.SVGProps<SVGSVGElement>) => <svg viewBox="0 0 16 16" {...p}><rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor" /><rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor" /></svg>;
const PlayGlyph = (p: React.SVGProps<SVGSVGElement>) => <svg viewBox="0 0 16 16" {...p}><path d="M4 2.5v11l9-5.5z" fill="currentColor" /></svg>;
export { PauseGlyph, PlayGlyph };

/** The app logo: rounded square with a cloud, plus the state dot (same drawing as the tray icon). */
export function Logo({ kind, size = 36 }: { kind?: ViewKind; size?: number }) {
  const dot: Partial<Record<ViewKind, string>> = { sync: '#297ef2', offline: '#7b8494', paused: '#7b8494', stopped: '#7b8494', conflict: '#d64541', error: '#d64541', starting: '#f0a020' };
  const c = kind ? dot[kind] : undefined;
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 100 100" aria-hidden>
      <rect width="100" height="100" rx="22" fill="var(--brand)" />
      <g fill="#fff"><circle cx="36" cy="56" r="14" /><circle cx="52" cy="45" r="18" /><circle cx="68" cy="57" r="13" /><rect x="36" y="50" width="32" height="20" /></g>
      {c && <><circle cx="78" cy="78" r="25" fill="#fff" /><circle cx="78" cy="78" r="19" fill={c} /></>}
    </svg>
  );
}

const ICONS: Record<RowIcon, { icon: React.ComponentType<React.SVGAttributes<SVGSVGElement>>; cls: string }> = {
  check: { icon: CheckCircle, cls: 'st-ok' }, download: { icon: Download, cls: 'st-online' }, sync: { icon: Sync, cls: 'st-sync' },
  pending: { icon: Clock, cls: 'st-pending' }, cloud: { icon: Cloud, cls: 'st-online' }, conflict: { icon: WarningCircle, cls: 'st-conflict' },
  error: { icon: Warning, cls: 'st-conflict' }, pause: { icon: PauseGlyph, cls: 'st-muted' }, play: { icon: PlayGlyph, cls: 'st-sync' },
  pin: { icon: Pin, cls: 'st-ok' }, unpin: { icon: Uncloud, cls: 'st-muted' }, offline: { icon: Offline, cls: 'st-muted' },
  online: { icon: Online, cls: 'st-ok' }, info: { icon: Info, cls: 'st-muted' },
};
export function StateIcon({ icon }: { icon: RowIcon }) {
  const d = ICONS[icon];
  return <span className={`st ${d.cls}`}><Icon icon={d.icon} size={16} /></span>;
}

const FILE_LABEL: Record<FileKind, string> = { docx: 'W', xlsx: 'X', pptx: 'P', pdf: 'PDF', img: 'IMG', md: 'MD', file: '', folder: '', event: '' };
export function FileBadge({ kind }: { kind: FileKind }) {
  if (kind === 'folder') return <span className="fi folder"><Icon icon={Folder} size={18} /></span>;
  if (kind === 'event') return <span className="fi event"><Logo size={22} /></span>;
  return <span className={`fi ${kind}`}>{FILE_LABEL[kind]}</span>;
}

export function StatusHeader({ view, right }: { view: StatusView; right?: React.ReactNode }) {
  return (
    <div className="p-head" data-testid="status-header" data-kind={view.kind}>
      <Logo kind={view.kind === 'ok' ? undefined : view.kind} />
      <div className="grow">
        <div className="stt" data-testid="status-title">{view.title}</div>
        <div className="sub">{view.sub}</div>
      </div>
      {right}
    </div>
  );
}

export function BannerBox({ banner, onAction }: { banner?: Banner; onAction: (id: NonNullable<Banner['action']>['id']) => void }) {
  if (!banner) return null;
  const icon = banner.tone === 'info' ? Offline : banner.tone === 'warn' ? PauseGlyph : WarningCircle;
  return (
    <div className={`p-banner ${banner.tone}`} data-testid="banner">
      <Icon icon={icon} size={16} />
      <div className="grow">
        {banner.text}
        {banner.action && <div className="u-mt-half"><Button size="small" label={banner.action.label} onClick={() => onAction(banner.action!.id)} /></div>}
      </div>
    </div>
  );
}

export function RowItem({ row, onClick }: { row: Row; onClick?: () => void }) {
  return (
    <div className={`act${onClick ? ' clickable' : ''}`} onClick={onClick} data-testid="row">
      <FileBadge kind={row.kind} />
      <div className="txt">
        <div className="nm">{row.name}</div>
        <div className="meta">{row.meta}</div>
        {row.progress !== undefined && <LinearProgress variant="determinate" value={row.progress} className="u-mt-half" />}
      </div>
      <StateIcon icon={row.icon} />
    </div>
  );
}

export function Empty({ text, icon = true }: { text: string; icon?: boolean }) {
  return <div className="empty">{icon && <Icon icon={Check} size={20} />}<div>{text}</div></div>;
}

export { CloudSync };
