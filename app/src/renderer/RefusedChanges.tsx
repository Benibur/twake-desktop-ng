// « Modifications refusées » (P26), in the main window: the changes made on this computer that the server refused for
// good (service: ops in state `failed`, status `failed_ops`, activity `sync_error`). Each one says what it was and why
// (in French), and can be sent again (« Réessayer », one or all) or undone (« Annuler la modification »: the item goes
// back to the server state, the local version is kept in « Récupérés »; only when the service can revert it).
// P48: the changes refused by a shared drive turned read-only (P35: ops in state `refused`, kept and tried again every
// 10 minutes) are shown here too, grouped by drive, with « Envoyer maintenant » (`drives.refused.send`) and « Annuler »
// (`drives.refused.cancel`: our versions kept in « Récupérés/<drive> », items back to the server version).
import React, { useState } from 'react';
import { Icon, WarningCircle } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import ConfirmDialog from 'cozy-ui/transpiled/react/CozyDialogs/ConfirmDialog';
import type { UiState } from '../shared/ipc';
import { describeDriveRefused, describeRefused } from '../shared/present';
import type { DriveRefusedView, RefusedChange } from '../shared/present';
import { EntryIcon } from './components';
import { FileIcon } from './fileIcon';
import { twake, useNow, useRpc } from './hooks';

export function RefusedChanges({ state }: { state: UiState }) {
  const { connected, status } = state;
  const now = useNow();
  const ops = useRpc('ops.list', { all: true }, [connected, status?.failed_ops]);
  // twake-vfs (Windows) has no shared drives: -32601, nothing shown.
  const drives = useRpc('drives.refused', undefined, [connected, status?.refused_ops]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [confirm, setConfirm] = useState<RefusedChange | null>(null);
  const [cancelDrive, setCancelDrive] = useState<DriveRefusedView | null>(null);
  const items = (ops.data ?? []).filter(o => o.state === 'failed').map(describeRefused);
  const byDrive = (drives.data ?? []).map(d => describeDriveRefused(d, now));
  if (!connected || (items.length === 0 && byDrive.length === 0)) return null;

  const run = async (key: string, f: () => Promise<string>) => {
    setBusy(key); setMessage(null);
    try { setMessage({ tone: 'ok', text: await f() }); }
    catch (e) { setMessage({ tone: 'err', text: `Impossible : ${(e as Error).message}` }); }
    finally { setBusy(null); void ops.reload(); void drives.reload(); }
  };
  const retry = (id?: number) => run(id === undefined ? 'all' : `r${id}`, async () => {
    const r = await twake().rpc('ops.retry', id === undefined ? {} : { id });
    return r.retried > 1 ? `${r.retried} modifications renvoyées au serveur.` : 'Modification renvoyée au serveur.';
  });
  const revert = (c: RefusedChange) => run(`v${c.id}`, async () => {
    const r = await twake().rpc('ops.revert', { id: c.id });
    return r.recovered_path
      ? `« ${c.name} » a repris son état du serveur. Votre version est gardée dans « ${r.recovered_path.replace(/^\//, '')} ».`
      : `« ${c.name} » a repris son état du serveur.`;
  });
  const sendDrive = (d: DriveRefusedView) => run(`ds${d.sharingId}`, async () => {
    const r = await twake().rpc('drives.refused.send', { sharing_id: d.sharingId });
    return `${r.retried > 1 ? `${r.retried} modifications renvoyées` : 'Modification renvoyée'} à « ${d.name} ». Si le drive est toujours en lecture seule, elles restent ici.`;
  });
  const cancel = (d: DriveRefusedView) => run(`dc${d.sharingId}`, async () => {
    const r = await twake().rpc('drives.refused.cancel', { sharing_id: d.sharingId });
    return `Modifications abandonnées dans « ${d.name} » : les éléments ont repris la version du drive.${r.recovered ? ` Vos versions sont gardées dans « Récupérés/${d.name} ».` : ''}`;
  });
  const total = items.length + byDrive.length;

  return (
    <div className="refused" data-testid="refused-changes">
      <div className="sect-h row">
        <Icon icon={WarningCircle} size={16} className="st-conflict" />
        <span className="grow">Modifications refusées <b data-testid="refused-count">{total}</b></span>
        {items.length > 1 && <Button size="small" variant="secondary" label="Tout réessayer" busy={busy === 'all'} disabled={!!busy} onClick={() => void retry()} data-testid="refused-retry-all" />}
      </div>
      <p className="small muted refused-intro">Ces modifications faites sur cet ordinateur n'ont pas pu être envoyées. Elles restent sur cet ordinateur : rien n'est perdu.</p>
      {message && <div className={`small refused-msg ${message.tone}`} data-testid="refused-message">{message.text}</div>}
      {byDrive.map(d => (
        <div className="act refused-item refused-drive" key={d.sharingId} data-testid="refused-drive" data-sharing-id={d.sharingId}>
          <FileIcon name={d.title} sharedDrive />
          <div className="txt">
            <div className="nm">{d.title}</div>
            <div className="meta">{d.items.join(', ')}{d.more ? ` et ${d.more} autre${d.more > 1 ? 's' : ''}` : ''}</div>
            <div className="meta refused-reason" data-testid="refused-drive-reason">Ce drive partagé n'accepte plus vos modifications (lecture seule ?) ; {d.next}.</div>
            <div className="row u-mt-half refused-actions">
              <Button size="small" label="Envoyer maintenant" busy={busy === `ds${d.sharingId}`} disabled={!!busy} onClick={() => void sendDrive(d)} data-testid="refused-drive-send" />
              <Button size="small" variant="secondary" label="Annuler" busy={busy === `dc${d.sharingId}`} disabled={!!busy} onClick={() => setCancelDrive(d)} data-testid="refused-drive-cancel" />
            </div>
          </div>
        </div>
      ))}
      {items.map(c => (
        <div className="act refused-item" key={c.id} data-testid="refused-item" data-id={c.id}>
          <EntryIcon kind={c.kind} name={c.name} />
          <div className="txt">
            <div className="nm">{c.name}</div>
            <div className="meta">{c.action} · {c.where}</div>
            <div className="meta refused-reason" title={c.detail} data-testid="refused-reason">{c.reason}</div>
            <div className="row u-mt-half refused-actions">
              <Button size="small" label="Réessayer" busy={busy === `r${c.id}`} disabled={!!busy} onClick={() => void retry(c.id)} data-testid="refused-retry" />
              {c.revertible && <Button size="small" variant="secondary" label="Annuler la modification" disabled={!!busy} busy={busy === `v${c.id}`} onClick={() => setConfirm(c)} data-testid="refused-revert" />}
            </div>
          </div>
        </div>
      ))}
      {confirm && (
        <ConfirmDialog open onClose={() => setConfirm(null)} title={`Annuler la modification de « ${confirm.name} » ?`}
          content={`${confirm.action} : la modification n'est pas envoyée et l'élément reprend son état sur le serveur. Si votre version contient des changements, elle est gardée dans le dossier « Récupérés » de votre Drive : rien n'est perdu.`}
          actions={<><Button variant="secondary" label="Garder la modification" onClick={() => setConfirm(null)} /><Button label="Annuler la modification" onClick={() => { const c = confirm; setConfirm(null); void revert(c); }} data-testid="refused-revert-confirm" /></>} />
      )}
      {cancelDrive && (
        <ConfirmDialog open onClose={() => setCancelDrive(null)} title={`Abandonner les modifications refusées par « ${cancelDrive.name} » ?`}
          content={`Elles ne seront plus envoyées et les éléments reprennent la version du drive. Les fichiers que vous avez modifiés sont gardés dans « Récupérés/${cancelDrive.name} » de votre Drive : rien n'est perdu.`}
          actions={<><Button variant="secondary" label="Garder les modifications" onClick={() => setCancelDrive(null)} /><Button label="Annuler les modifications" onClick={() => { const d = cancelDrive; setCancelDrive(null); void cancel(d); }} data-testid="refused-drive-cancel-confirm" /></>} />
      )}
    </div>
  );
}
