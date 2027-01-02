// Shared UI pieces (status header, banners, activity rows), built on cozy-ui.
import React, { useId } from 'react';
import { Icon, Check, CheckCircle, Cloud, CloudSync, Download, Offline, Online, Warning, WarningCircle, Clock, Info, Pin, Uncloud, Sync } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import type { Banner, FileKind, Row, RowIcon, StatusView, ViewKind } from '../shared/present';
import { FileIcon } from './fileIcon';
import { BADGE_COLORS, MARK_GRADIENTS, MARK_SHAPES, MARK_SQUARE, MARK_VIEWBOX } from '../shared/twakeMark';

const PauseGlyph = (p: React.SVGProps<SVGSVGElement>) => <svg viewBox="0 0 16 16" {...p}><rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor" /><rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor" /></svg>;
const PlayGlyph = (p: React.SVGProps<SVGSVGElement>) => <svg viewBox="0 0 16 16" {...p}><path d="M4 2.5v11l9-5.5z" fill="currentColor" /></svg>;
export { PauseGlyph, PlayGlyph };

/** The app logo: the official Twake mark, plus the state badge (same drawing as the tray icon, icons.ts). */
export function Logo({ kind, size = 36 }: { kind?: ViewKind; size?: number }) {
  const c = kind ? (BADGE_COLORS as Partial<Record<ViewKind, string>>)[kind] : undefined;
  const id = useId().replace(/:/g, '');
  const { width: W, height: H } = MARK_VIEWBOX;
  return (
    <svg className="logo" width={size} height={size} viewBox={`0 0 ${W} ${H}`} aria-hidden data-testid="twake-logo">
      <defs>
        {MARK_GRADIENTS.map((g, i) => (
          <linearGradient key={i} id={`${id}g${i}`} x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} gradientUnits="userSpaceOnUse">
            {g.stops.map((s, k) => <stop key={k} offset={s.offset} stopColor={s.color} stopOpacity={s.opacity ?? 1} />)}
          </linearGradient>
        ))}
      </defs>
      <path d={MARK_SQUARE} fill="#fff" />
      {MARK_GRADIENTS.map((_, i) => <path key={i} d={MARK_SQUARE} fill={`url(#${id}g${i})`} />)}
      {MARK_SHAPES.map((d, i) => <path key={i} d={d} fill="#fff" />)}
      {c && <><circle cx={W * 0.78} cy={H * 0.78} r={W * 0.25} fill="#fff" /><circle cx={W * 0.78} cy={H * 0.78} r={W * 0.19} fill={c} /></>}
    </svg>
  );
}

/** Twake mark + product name, as in the Twake Workplace logo (wizard, main window). */
export function Wordmark({ size = 32, product = 'Desktop' }: { size?: number; product?: string }) {
  return (
    <span className="wordmark" data-testid="twake-wordmark">
      <Logo size={size} />
      <span className="wm-text" style={{ fontSize: size * 0.62 }}><b>Twake</b> <span>{product}</span></span>
    </span>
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

/** Icon of a list row: the Twake Drive file-type icon (fileIcon.tsx), or the Twake mark for app events (pause…). */
export function EntryIcon({ kind, name, mime }: { kind: FileKind; name: string; mime?: string | null }) {
  if (kind === 'event') return <span className="fi event"><Logo size={22} /></span>;
  return <FileIcon name={name} folder={kind === 'folder'} mime={mime} />;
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
  const icon = banner.tone === 'info' ? Offline : banner.tone === 'err' ? WarningCircle : banner.action?.id === 'enable-extension' ? Warning : PauseGlyph;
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
      <EntryIcon kind={row.kind} name={row.name} />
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

/** Initial of an account in its colour (Q14): chips, activity rows, preferences. */
export function AccountBadge({ label, color, size = 20 }: { label: string; color: string; size?: number }) {
  return <span className="acc-badge" style={{ background: color, width: size, height: size, fontSize: Math.round(size * 0.5) }} aria-hidden>{label.charAt(0).toUpperCase()}</span>;
}

const DOT: Partial<Record<ViewKind, string>> = { ok: 'ok', conflict: 'warn', warning: 'warn', error: 'err', stopped: 'err', offline: 'off', paused: 'off' };

/** Several accounts (ADR 034, mockup « Plusieurs comptes »): « Tous », one chip per account with its state, « Ajouter ». */
export function AccountChips({ accounts, current, kinds, onSelect, onAdd }: {
  accounts: { id: string; label: string; color: string; url: string }[];
  current: string;
  kinds: Record<string, ViewKind>;
  onSelect: (id: string) => void;
  onAdd: () => void;
}) {
  return (
    <div className="acc-chips" role="tablist" aria-label="Comptes" data-testid="account-chips">
      <button role="tab" aria-selected={current === 'all'} className={`acc-chip all ${current === 'all' ? 'on' : ''}`} onClick={() => onSelect('all')} data-testid="chip-all">Tous</button>
      {accounts.map(a => (
        <button key={a.id} role="tab" aria-selected={current === a.id} className={`acc-chip ${current === a.id ? 'on' : ''}`} title={a.url} onClick={() => onSelect(a.id)} data-testid={`chip-${a.id}`}>
          <AccountBadge label={a.label} color={a.color} />{a.label}<span className={`acc-dot ${DOT[kinds[a.id]] ?? 'busy'}`} />
        </button>
      ))}
      <button className="acc-chip add" onClick={onAdd} data-testid="chip-add">+ Ajouter</button>
    </div>
  );
}
