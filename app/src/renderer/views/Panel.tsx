// Status panel (Windows/macOS, frameless window anchored to the tray icon), "Activité" window and main
// window ("Synchronisation et activité"). Same state and lists; the panel adds the quota line and the quick-access
// footer, the main window the shortcuts (same order as the tray menu) and the Twake apps launcher.
import React, { useEffect, useState } from 'react';
import { Icon, FolderOpen, Gear, Globe, Home, Laptop, Magnifier } from '@linagora/twake-icons';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import Button from 'cozy-ui/transpiled/react/Buttons';
import type { UiState } from '../../shared/ipc';
import type { Banner } from '../../shared/present';
import { describeActivity, describeOp, quotaLine, statusView, formatBytes } from '../../shared/present';
import { AccountBadge, AccountChips, BannerBox, Empty, PauseGlyph, PlayGlyph, RowItem, StatusHeader, Wordmark } from '../components';
import { FileIcon } from '../fileIcon';
import { AppsLauncher } from '../AppsLauncher';
import { RefusedChanges } from '../RefusedChanges';
import { LABELS } from '../../shared/trayMenu';
import { shortcutKeys } from '../../shared/launcher';
import { twake, useNow, useRpc } from '../hooks';

type Tab = 'activity' | 'pending' | 'conflicts';

/** Main window: entry to the launcher (global shortcut), with the shortcut that opens it from anywhere. */
function LauncherEntry({ platform }: { platform: string }) {
  const [keys, setKeys] = useState<string | null>(null);
  useEffect(() => {
    void twake().launcher.shortcut().then(s => setKeys(s.keys));
    return twake().launcher.onShortcut(s => setKeys(s.keys));
  }, []);
  return (
    <button className="m-search" onClick={() => void twake().action({ type: 'open-launcher' })} data-testid="main-search">
      <Icon icon={Magnifier} size={16} /><span className="grow">Rechercher un fichier, une application, une commande…</span>
      {keys && shortcutKeys(keys, platform).map((k, i) => <span key={i} className="kbd">{k}</span>)}
    </button>
  );
}

export function Panel({ state, mode }: { state: UiState; mode: 'panel' | 'activity' | 'main' }) {
  const [tab, setTab] = useState<Tab>('activity');
  const now = useNow();
  const { status, conflicts } = state;
  const view = statusView(status, state.connected, conflicts, now);
  // « Tous »: the lists of the accounts whose service answers.
  const connected = state.connected || (state.accountId === 'all' && (state.accounts ?? []).some(a => a.connected));
  // Several accounts (ADR 034): « Tous » (merged lists, each row tagged with its account) or one account.
  const accounts = state.accounts ?? [];
  const multi = accounts.length > 1;
  const current = state.accountId ?? 'all';
  const byId = new Map(accounts.map(a => [a.id, a]));
  const activity = useRpc('activity', { limit: 50 }, [connected, current]);
  const ops = useRpc('ops.list', undefined, [connected, current]);
  /** In « Tous »: the account of a row, shown before its details. */
  const tagged = <T extends { meta: string }>(row: T, account?: string): T => {
    const a = multi && current === 'all' && account ? byId.get(account) : undefined;
    return a ? { ...row, meta: `${a.label} · ${row.meta}` } : row;
  };
  const onBanner = (id: NonNullable<Banner['action']>['id']) => {
    if (id === 'resume') void twake().rpc('resume');
    else if (id === 'conflicts') void twake().action({ type: 'open-conflicts' });
    else if (id === 'free-space') void twake().action({ type: 'open-prefs', tab: 'cache' });
    else if (id === 'restart-service') void twake().action({ type: 'restart-service' });
    else if (id === 'enable-extension') void twake().action({ type: 'open-extension-settings' });
    else if (id === 'reconnect') void twake().action({ type: 'logout' });
    // Changes refused by the server (P26): listed in the main window.
    else if (id === 'refused') { if (mode === 'main') document.querySelector('[data-testid="refused-changes"]')?.scrollIntoView({ behavior: 'smooth' }); else void twake().action({ type: 'open-main' }); }
  };
  type Tagged = { account?: string };
  const running = (ops.data ?? []).filter(o => o.state === 'running').map(o => ({ row: tagged(describeOp(o), (o as Tagged).account), account: (o as Tagged).account }));
  const acts = (activity.data ?? []).map(e => ({ row: tagged(describeActivity(e, now), (e as Tagged).account), account: (e as Tagged).account }));
  const pending = (ops.data ?? []).map(o => tagged(describeOp(o, !!status?.paused), (o as Tagged).account));
  const quota = quotaLine(status);
  const initial = (state.config.account?.name ?? state.config.account?.url.replace(/^https?:\/\//, '') ?? '?').charAt(0).toUpperCase();
  const openRow = (p?: string, account?: string) => p && void twake().action({ type: 'open-path', path: p, ...(account ? { account } : {}) });
  const kinds = Object.fromEntries(accounts.map(a => [a.id, statusView(a.status, a.connected, [], now).kind]));
  const one = multi && current !== 'all' ? byId.get(current) : undefined;
  const chips = multi && (
    <AccountChips accounts={accounts} current={current} kinds={kinds}
      onSelect={id => void twake().action({ type: 'select-account', id })} onAdd={() => void twake().action({ type: 'add-account' })} />
  );

  const host = state.config.account?.url.replace(/^https?:\/\//, '');
  const pauseButton = status?.paused
    ? <button onClick={() => void twake().rpc('resume')} data-testid="pause-toggle"><Icon icon={PlayGlyph} size={18} />Reprendre</button>
    : <button onClick={() => void twake().rpc('pause')} data-testid="pause-toggle" disabled={!connected}><Icon icon={PauseGlyph} size={18} />Mettre en pause</button>;

  return (
    <div className={`panel ${mode === 'panel' ? 'frameless' : ''} ${mode === 'main' ? 'main-window' : ''}`} data-testid={`view-${mode}`}>
      {mode === 'main' && (
        <div className="m-top">
          <Wordmark size={26} />
          <span className="grow" />
          {one ? <span className="m-account" title={one.url}><AccountBadge label={one.label} color={one.color} size={26} /><span className="small">{one.label} · {one.url.replace(/^https?:\/\//, '')}</span></span>
            : multi ? <span className="m-account" data-testid="main-accounts">{accounts.map(a => <span key={a.id} title={`${a.label} — ${a.url}`}><AccountBadge label={a.label} color={a.color} size={22} /></span>)}<span className="small">{accounts.length} comptes</span></span>
            : state.config.account && <span className="m-account" title={state.config.account.url}><span className="avatar">{initial}</span><span className="small">{host}</span></span>}
        </div>
      )}
      <StatusHeader view={view} right={mode === 'panel' && !multi && state.config.account ? <span className="avatar" title={state.config.account.url}>{initial}</span> : undefined} />
      {chips}
      <BannerBox banner={view.banner} onAction={onBanner} />
      {mode === 'main' && (
        <>
          <LauncherEntry platform={state.platform} />
          <RefusedChanges state={state} />
          <div className="m-actions" data-testid="main-actions">
            <button onClick={() => void twake().action({ type: 'open-prefs' })}><Icon icon={Gear} size={18} />{LABELS.prefs}</button>
            <button onClick={() => void twake().action({ type: 'open-drive' })}><Icon icon={FolderOpen} size={18} />{LABELS.folders}</button>
            {pauseButton}
            <button onClick={() => void twake().action({ type: 'apps' })}><Icon icon={Globe} size={18} />{LABELS.web}</button>
          </div>
          <AppsLauncher connectedTo={state.config.account?.url} />
        </>
      )}
      <div className="p-tabs" role="tablist">
        <button className={tab === 'activity' ? 'on' : ''} onClick={() => setTab('activity')}>Activité récente</button>
        <button className={tab === 'pending' ? 'on' : ''} onClick={() => setTab('pending')}>En attente <b data-testid="pending-count">{status?.pending_ops ?? 0}</b></button>
        <button className={tab === 'conflicts' ? 'on' : ''} onClick={() => setTab('conflicts')}>Conflits <b data-testid="conflict-count">{status?.conflicts ?? 0}</b></button>
      </div>
      <div className="p-list" data-testid="list">
        {!connected && <Empty icon={false} text={view.kind === 'starting' ? 'Première synchronisation : lecture de la liste de vos fichiers…' : 'Le service de synchronisation ne répond pas.'} />}
        {connected && tab === 'activity' && (running.length + acts.length === 0
          ? <Empty text="Aucune activité récente" />
          : [...running.map((r, i) => <RowItem key={`r${i}`} row={r.row} onClick={() => openRow(r.row.path, r.account)} />),
            ...acts.map((r, i) => <RowItem key={i} row={r.row} onClick={() => openRow(r.row.path, r.account)} />)])}
        {connected && tab === 'pending' && (pending.length === 0 ? <Empty text="Aucune modification en attente d'envoi" /> : pending.map((r, i) => <RowItem key={i} row={r} />))}
        {connected && tab === 'conflicts' && (conflicts.length === 0 ? <Empty text="Aucun conflit" /> : conflicts.map(c => { const acc = (c as { account?: string }).account; return (
          <div className="act" key={`${acc ?? ''}${c.id}`}>
            <FileIcon name={c.orig_name} />
            <div className="txt"><div className="nm">{c.orig_name}</div><div className="meta">{tagged({ meta: c.kind === 'deleted_remote' ? 'Modifié ici, supprimé sur le serveur' : 'Modifié ici et sur le serveur' }, acc).meta}</div></div>
            <Button size="small" label="Résoudre…" onClick={() => void twake().action({ type: 'open-conflicts', id: c.id, ...(acc ? { account: acc } : {}) })} />
          </div>
        ); }))}
      </div>
      {mode === 'panel' && (
        <>
          {quota && (
            <div className="p-quota">
              {status?.quota?.total_bytes ? <LinearProgress variant="determinate" value={Math.min(100, (status.quota.used_bytes / status.quota.total_bytes) * 100)} className="u-mb-half" /> : null}
              {quota}{status ? ` · ${formatBytes((status.pinned_bytes ?? 0) + status.cache_bytes)} conservés sur cet appareil` : ''}
            </div>
          )}
          {/* « Accueil » and « Rechercher… » at the bottom of the panel too (P54, Ben 2026-12-22), first as in the
              tray menu; then, same order as the tray menu: main window, preferences, synchronised folders, pause,
              Twake web. */}
          <div className="p-foot2" data-testid="panel-foot-home">
            <button onClick={() => void twake().action({ type: 'open-home' })} data-testid="panel-home"><Icon icon={Home} size={16} />Accueil</button>
            <button onClick={() => void twake().action({ type: 'open-launcher', source: 'panel' })} data-testid="panel-search"><Icon icon={Magnifier} size={16} />{LABELS.search}</button>
          </div>
          <div className="p-foot" data-testid="panel-foot">
            <button onClick={() => void twake().action({ type: 'open-main' })} title={LABELS.main}><Icon icon={Laptop} size={18} />Synchronisation</button>
            <button onClick={() => void twake().action({ type: 'open-prefs' })}><Icon icon={Gear} size={18} />{LABELS.prefs}</button>
            <button onClick={() => void twake().action({ type: 'open-drive' })}><Icon icon={FolderOpen} size={18} />{LABELS.folders}</button>
            {pauseButton}
            <button onClick={() => void twake().action({ type: 'apps' })}><Icon icon={Globe} size={18} />Twake web</button>
          </div>
        </>
      )}
    </div>
  );
}
