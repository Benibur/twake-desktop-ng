// Conflict resolution dialog (maquette/conflit.html): list of open conflicts, then one conflict with
// the two versions and the choices, sent to the service as conflicts.resolve.
import React, { useEffect, useState } from 'react';
import { Icon, WarningCircle, Check, Trash, Compare } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import type { Conflict, ConflictChoice } from '../../service/contract';
import type { UiState } from '../../shared/ipc';
import { clock, fileKind, formatBytes, formatRelative } from '../../shared/present';
import { FileBadge } from '../components';
import { twake } from '../hooks';

const when = (at?: number) => {
  if (!at) return '';
  const r = formatRelative(at);
  return /^\d/.test(r) ? `aujourd'hui à ${r}` : r;
};

export function ConflictView({ state }: { state: UiState }) {
  const open = state.conflicts.filter(c => c.state === 'open' || !c.state);
  const [current, setCurrent] = useState<number | null>(state.args.id ? Number(state.args.id) : open.length === 1 ? open[0].id : null);
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => { if (state.args.id) setCurrent(Number(state.args.id)); }, [state.args.id]);
  const c = open.find(x => x.id === current);
  if (c) return <ConflictDetail key={c.id} conflict={c} onResolved={msg => { setDone(msg); setCurrent(null); }} onLater={() => (open.length > 1 ? setCurrent(null) : void twake().action({ type: 'close' }))} />;
  return (
    <div className="cdlg" data-testid="view-conflict-list">
      <h2>{open.length === 0 ? 'Aucun conflit à résoudre' : `${open.length} conflit${open.length > 1 ? 's' : ''} à résoudre`}</h2>
      {done && <div className="safe" data-testid="resolved"><Icon icon={Check} size={14} />{done}</div>}
      {open.length > 0 && (
        <div className="card" style={{ padding: 0 }}>
          {open.map(x => (
            <div className="crow" key={x.id} data-testid="conflict-row">
              <FileBadge kind={fileKind(x.orig_name)} />
              <div className="grow"><b>{x.orig_name}</b><div className="small muted">{describe(x)} · {(x.orig_path ?? '').split('/').slice(1, -1).join('/')}</div></div>
              <span className={`pill ${x.kind === 'content' ? 'err' : 'warn'}`}>{x.kind === 'content' ? '2 versions' : x.kind === 'deleted_remote' ? 'Supprimé sur le serveur' : 'Nom en double'}</span>
              <Button size="small" label="Résoudre…" onClick={() => setCurrent(x.id)} />
            </div>
          ))}
        </div>
      )}
      <div className="small muted">Les conflits résolus automatiquement (ex. deux renommages identiques, contenu identique) n'apparaissent pas ici : ils sont seulement journalisés.</div>
      <div className="row" style={{ marginTop: 'auto' }}><span className="grow" /><Button variant="secondary" label="Fermer" onClick={() => void twake().action({ type: 'close' })} /></div>
    </div>
  );
}

function describe(c: Conflict) {
  const by = c.remote?.modified_by;
  if (c.kind === 'deleted_remote') return `Modifié ici, supprimé${by ? ` par ${by}` : ' sur le serveur'}`;
  if (c.kind === 'rename') return 'Renommé ici et sur le serveur';
  return `Modifié ici et ${by ? `par ${by}` : 'sur le serveur'}`;
}

function ConflictDetail({ conflict: c, onResolved, onLater }: { conflict: Conflict; onResolved: (msg: string) => void; onLater: () => void }) {
  const deleted = c.kind === 'deleted_remote';
  const [choice, setChoice] = useState<ConflictChoice>(deleted ? 'mine' : 'keep_both');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const folder = (c.orig_path ?? '').split('/').slice(1, -1).join(' › ');
  const by = c.remote?.modified_by;
  const apply = async () => {
    setBusy(true); setError(null);
    try {
      await twake().rpc('conflicts.resolve', { id: c.id, choice });
      onResolved(`« ${c.orig_name} » : ${choice === 'keep_both' ? 'les deux versions sont conservées' : choice === 'mine' ? (deleted ? 'restauré avec vos modifications' : 'votre version est la version courante') : (deleted ? 'suppression acceptée' : 'la version du serveur est conservée')}.`);
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  const opts: { v: ConflictChoice; title: string; text: React.ReactNode }[] = deleted ? [
    { v: 'mine', title: 'Restaurer avec mes modifications (recommandé)', text: `Le fichier est remis à sa place sur le serveur avec votre version.${by ? ` ${by} en est informée par son activité Drive.` : ''}` },
    { v: 'server', title: 'Accepter la suppression', text: 'Le fichier est retiré de cet ordinateur. Votre version est mise dans la corbeille de Twake Drive (restaurable 30 jours).' },
  ] : [
    { v: 'keep_both', title: 'Conserver les deux (recommandé)', text: <>La version du serveur garde le nom d'origine. La vôtre est envoyée sous le nom <code>{c.copy_name}</code>, dans le même dossier. Vous pourrez fusionner plus tard.</> },
    { v: 'mine', title: 'Garder ma version', text: `Votre version devient la version courante. Celle ${by ? `de ${by}` : 'du serveur'} reste dans l'historique des versions du fichier.` },
    { v: 'server', title: 'Garder la version du serveur', text: 'Votre version est enregistrée dans l\'historique des versions du fichier, puis remplacée sur cet ordinateur.' },
  ];
  return (
    <div className="cdlg" data-testid="view-conflict" data-conflict={c.id}>
      <h2><span className="st-conflict"><Icon icon={WarningCircle} size={26} /></span>« {c.orig_name} » {deleted ? 'a été supprimé sur le serveur' : 'a été modifié à deux endroits'}</h2>
      <div className="muted" style={{ marginTop: -8 }}>{deleted
        ? `${by ? `${by} l'a mis à la corbeille` : 'Mis à la corbeille'}${c.remote?.modified_at ? ` à ${clock(c.remote.modified_at)}` : ''}, alors que vous l'aviez modifié${c.local?.modified_at ? ` à ${clock(c.local.modified_at)}` : ''}.`
        : `${folder}${folder ? ' · ' : ''}La version du serveur et la vôtre sont conservées en attendant votre choix.`}</div>
      <div className="vers">
        <div className="ver">
          <div className="ver-h"><span className="avatar-sm" style={{ background: 'var(--brand)' }}>V</span><div className="grow"><b>{deleted ? 'Votre version modifiée' : 'Votre version'}</b><span className="small muted">Sur cet ordinateur{c.local?.modified_at ? ` · modifiée ${when(c.local.modified_at)}` : ''}</span></div></div>
          <div className="ver-prev"><FileBadge kind={fileKind(c.orig_name)} /></div>
          <div className="ver-f"><span>{formatBytes(c.local?.size)}</span></div>
        </div>
        {deleted ? (
          <div className="ver" style={{ display: 'grid', placeItems: 'center', background: '#fafbfc' }}>
            <div style={{ textAlign: 'center', color: 'var(--muted)' }}><Icon icon={Trash} size={26} /><div style={{ marginTop: 6 }}><b style={{ color: 'var(--twake-palette-text-primary)' }}>Dans la corbeille de Twake Drive</b><br /><span className="small">Supprimé{by ? ` par ${by}` : ''}{c.remote?.modified_at ? ` à ${clock(c.remote.modified_at)}` : ''}</span></div></div>
          </div>
        ) : (
          <div className="ver">
            <div className="ver-h"><span className="avatar-sm" style={{ background: '#8f5fd6' }}>{(by ?? 'S').charAt(0)}</span><div className="grow"><b>Version du serveur</b><span className="small muted">{by ? `Modifiée par ${by}` : 'Modifiée sur le serveur'}{c.remote?.modified_at ? ` ${when(c.remote.modified_at)}` : ''}</span></div></div>
            <div className="ver-prev"><FileBadge kind={fileKind(c.orig_name)} /></div>
            <div className="ver-f"><span>{formatBytes(c.remote?.size)}</span></div>
          </div>
        )}
      </div>
      <div className="opts" role="radiogroup">
        {opts.map(o => (
          <div key={o.v} className={`opt${choice === o.v ? ' sel' : ''}`} onClick={() => setChoice(o.v)} data-testid={`choice-${o.v}`} role="radio" aria-checked={choice === o.v}>
            <input type="radio" readOnly checked={choice === o.v} />
            <div><b>{o.title}</b><small>{o.text}</small></div>
          </div>
        ))}
      </div>
      {!deleted && <div className="safe"><Icon icon={Check} size={14} />Quel que soit votre choix, aucune version n'est perdue : toutes restent dans l'historique des versions de Twake Drive.</div>}
      {error && <div className="notice err">{error}</div>}
      <div className="row">
        {!deleted && <Button variant="secondary" startIcon={<Icon icon={Compare} />} label="Ouvrir les deux côte à côte" disabled={!c.copy_path}
          onClick={() => { void twake().action({ type: 'open-path', path: c.orig_path ?? '' }); if (c.copy_path) void twake().action({ type: 'open-path', path: c.copy_path }); }} />}
        <span className="grow" />
        <Button variant="secondary" label="Plus tard" onClick={onLater} />
        <Button label="Appliquer" onClick={() => void apply()} busy={busy} data-testid="apply" />
      </div>
    </div>
  );
}
