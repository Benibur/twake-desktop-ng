// Status panel (Windows/macOS, frameless window anchored to the tray icon) and "Activité" window
// (Linux). Same content; the panel adds the quota line and the quick-access footer.
import React, { useState } from 'react';
import { Icon, FolderOpen, Apps, Gear } from '@linagora/twake-icons';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import Button from 'cozy-ui/transpiled/react/Buttons';
import type { UiState } from '../../shared/ipc';
import type { Banner } from '../../shared/present';
import { describeActivity, describeOp, quotaLine, statusView, formatBytes } from '../../shared/present';
import { BannerBox, Empty, FileBadge, PauseGlyph, PlayGlyph, RowItem, StatusHeader } from '../components';
import { twake, useNow, useRpc } from '../hooks';

type Tab = 'activity' | 'pending' | 'conflicts';

export function Panel({ state, mode }: { state: UiState; mode: 'panel' | 'activity' }) {
  const [tab, setTab] = useState<Tab>('activity');
  const now = useNow();
  const { status, connected, conflicts } = state;
  const view = statusView(status, connected, conflicts, now);
  const activity = useRpc('activity', { limit: 50 }, [connected]);
  const ops = useRpc('ops.list', undefined, [connected]);
  const onBanner = (id: NonNullable<Banner['action']>['id']) => {
    if (id === 'resume') void twake().rpc('resume');
    else if (id === 'conflicts') void twake().action({ type: 'open-conflicts' });
    else if (id === 'free-space') void twake().action({ type: 'open-prefs', tab: 'cache' });
    else if (id === 'restart-service') void twake().action({ type: 'restart-service' });
    else if (id === 'reconnect') void twake().action({ type: 'logout' });
  };
  const running = (ops.data ?? []).filter(o => o.state === 'running').map(o => describeOp(o));
  const acts = (activity.data ?? []).map(e => describeActivity(e, now));
  const pending = (ops.data ?? []).map(o => describeOp(o, !!status?.paused));
  const quota = quotaLine(status);
  const initial = (state.config.account?.name ?? state.config.account?.url.replace(/^https?:\/\//, '') ?? '?').charAt(0).toUpperCase();
  const openRow = (p?: string) => p && void twake().action({ type: 'open-path', path: p });

  return (
    <div className={`panel ${mode === 'panel' ? 'frameless' : ''}`} data-testid={`view-${mode}`}>
      <StatusHeader view={view} right={mode === 'panel' && state.config.account ? <span className="avatar" title={state.config.account.url}>{initial}</span> : undefined} />
      <BannerBox banner={view.banner} onAction={onBanner} />
      <div className="p-tabs" role="tablist">
        <button className={tab === 'activity' ? 'on' : ''} onClick={() => setTab('activity')}>Activité récente</button>
        <button className={tab === 'pending' ? 'on' : ''} onClick={() => setTab('pending')}>En attente <b data-testid="pending-count">{status?.pending_ops ?? 0}</b></button>
        <button className={tab === 'conflicts' ? 'on' : ''} onClick={() => setTab('conflicts')}>Conflits <b data-testid="conflict-count">{status?.conflicts ?? 0}</b></button>
      </div>
      <div className="p-list" data-testid="list">
        {!connected && <Empty icon={false} text="Le service de synchronisation ne répond pas." />}
        {connected && tab === 'activity' && (running.length + acts.length === 0
          ? <Empty text="Aucune activité récente" />
          : [...running.map((r, i) => <RowItem key={`r${i}`} row={r} onClick={() => openRow(r.path)} />),
            ...acts.map((r, i) => <RowItem key={i} row={r} onClick={() => openRow(r.path)} />)])}
        {connected && tab === 'pending' && (pending.length === 0 ? <Empty text="Aucune modification en attente d'envoi" /> : pending.map((r, i) => <RowItem key={i} row={r} />))}
        {connected && tab === 'conflicts' && (conflicts.length === 0 ? <Empty text="Aucun conflit" /> : conflicts.map(c => (
          <div className="act" key={c.id}>
            <FileBadge kind={describeActivity({ id: 0, at: 0, kind: 'conflict', data: { path: c.orig_path ?? c.orig_name } }).kind} />
            <div className="txt"><div className="nm">{c.orig_name}</div><div className="meta">{c.kind === 'deleted_remote' ? 'Modifié ici, supprimé sur le serveur' : 'Modifié ici et sur le serveur'}</div></div>
            <Button size="small" label="Résoudre…" onClick={() => void twake().action({ type: 'open-conflicts', id: c.id })} />
          </div>
        )))}
      </div>
      {mode === 'panel' && (
        <>
          {quota && (
            <div className="p-quota">
              {status?.quota?.total_bytes ? <LinearProgress variant="determinate" value={Math.min(100, (status.quota.used_bytes / status.quota.total_bytes) * 100)} className="u-mb-half" /> : null}
              {quota}{status ? ` · ${formatBytes((status.pinned_bytes ?? 0) + status.cache_bytes)} conservés sur cet appareil` : ''}
            </div>
          )}
          <div className="p-foot">
            <button onClick={() => void twake().action({ type: 'open-drive' })}><Icon icon={FolderOpen} size={18} />Ouvrir le dossier</button>
            <button onClick={() => void twake().action({ type: 'apps' })}><Icon icon={Apps} size={18} />Applications</button>
            {status?.paused
              ? <button onClick={() => void twake().rpc('resume')} data-testid="pause-toggle"><Icon icon={PlayGlyph} size={18} />Reprendre</button>
              : <button onClick={() => void twake().rpc('pause')} data-testid="pause-toggle" disabled={!connected}><Icon icon={PauseGlyph} size={18} />Mettre en pause</button>}
            <button onClick={() => void twake().action({ type: 'open-prefs' })}><Icon icon={Gear} size={18} />Préférences</button>
          </div>
        </>
      )}
    </div>
  );
}
