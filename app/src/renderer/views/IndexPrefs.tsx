// Preferences › Recherche: the local full-text index of the service (ADR 028): state, pause, size limit, excluded
// folders, rebuild. Service methods: search.status, search.reindex, settings.get / settings.set (index_enabled,
// index_limit_bytes, index_exclude: folder ids), item.info (paths of the excluded folders).
import React, { useEffect, useState } from 'react';
import Button from 'cozy-ui/transpiled/react/Buttons';
import Switch from 'cozy-ui/transpiled/react/Switch';
import Slider from 'cozy-ui/transpiled/react/Slider';
import ConfirmDialog from 'cozy-ui/transpiled/react/CozyDialogs/ConfirmDialog';
import type { SearchIndexStatus, TreeNode } from '../../service/contract';
import { formatBytes } from '../../shared/present';
import { FolderTree } from '../FolderTree';
import { twake } from '../hooks';

const GB = 1024 ** 3;

/** One line saying what the indexer is doing. */
export function indexState(st: SearchIndexStatus | null): string {
  if (!st) return 'Chargement…';
  if (!st.available) return 'Non disponible sur cet ordinateur';
  if (st.paused === 'disabled') return 'En pause';
  if (st.paused === 'battery') return 'En pause : batterie faible';
  if (st.paused === 'limit') return 'En pause : taille maximale atteinte';
  if (st.queued) return `Indexation en cours : ${st.queued.toLocaleString('fr-FR')} fichier${st.queued > 1 ? 's' : ''} restant${st.queued > 1 ? 's' : ''}`;
  return 'À jour';
}

export function IndexTab() {
  const [st, setSt] = useState<SearchIndexStatus | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [limit, setLimit] = useState(2);
  const [excluded, setExcluded] = useState<{ id: string; path: string }[]>([]);
  const [failures, setFailures] = useState<{ path: string; error: string }[]>([]);
  const [msg, setMsg] = useState<{ err?: boolean; text: string } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [showTree, setShowTree] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => twake().rpc('search.status').then(s => { if (alive) setSt(s); }).catch(() => { if (alive) setSt({ available: false }); });
    void load();
    const t = setInterval(load, 3000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  useEffect(() => {
    void twake().rpc('settings.get').then(async s => {
      setEnabled(s.index_enabled ?? true);
      setLimit(Math.max(1, Math.round((s.index_limit_bytes ?? 2 * GB) / GB)));
      const ids = s.index_exclude ?? [];
      // A folder deleted since keeps its id in the setting: shown by its id.
      setExcluded(await Promise.all(ids.map(id => twake().rpc('item.info', { id }).then(i => ({ id, path: i.path }), () => ({ id, path: id })))));
    }).catch(() => {});
  }, []);
  const failureIds = (st?.failures ?? []).map(f => f.id).join(',');
  useEffect(() => {
    const list = st?.failures ?? [];
    void Promise.all(list.map(f => twake().rpc('item.info', { id: f.id }).then(i => ({ path: i.path, error: f.error }), () => ({ path: f.id, error: f.error })))).then(setFailures);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failureIds]);

  const save = async (patch: { index_enabled?: boolean; index_limit_bytes?: number; index_exclude?: string[] }, text: string) => {
    try { await twake().rpc('settings.set', patch); setMsg({ text }); }
    catch (e) { setMsg({ err: true, text: `Réglage refusé par le service : ${(e as Error).message}` }); }
  };
  const toggleFolder = (node: TreeNode, exclude: boolean) => {
    const next = exclude ? [...excluded.filter(e => e.id !== node.id), { id: node.id, path: node.path }] : excluded.filter(e => e.id !== node.id);
    setExcluded(next);
    void save({ index_exclude: next.map(e => e.id) }, exclude ? `« ${node.name} » n'est plus indexé ; ses fichiers sortent de l'index.` : `« ${node.name} » est de nouveau indexé.`);
  };
  const remove = (e: { id: string; path: string }) => {
    const next = excluded.filter(x => x.id !== e.id);
    setExcluded(next);
    void save({ index_exclude: next.map(x => x.id) }, `« ${e.path} » est de nouveau indexé.`);
  };
  const c = st?.counts;
  const sb = st?.sandbox;
  return (
    <>
      <h2>Recherche</h2>
      <p className="small muted" style={{ margin: 0 }}>Twake Desktop NG lit le texte des fichiers présents sur cet ordinateur pour les retrouver par leur contenu dans le lanceur, même hors ligne. L'index reste sur cet ordinateur.</p>
      <div className="sect kv" data-testid="index-status">
        <span>État</span><span data-testid="index-state">{indexState(st)}</span>
        <span>Fichiers indexés</span><span>{c ? `${c.indexed.toLocaleString('fr-FR')}${c.empty ? ` · ${c.empty.toLocaleString('fr-FR')} sans texte` : ''}${c.too_big ? ` · ${c.too_big} trop gros` : ''}${c.failed ? ` · ${c.failed} illisibles` : ''}` : '—'}</span>
        <span>Taille de l'index</span><span>{st?.size_bytes !== undefined ? `${formatBytes(st.size_bytes)} sur ${formatBytes(st.limit_bytes)} au plus` : '—'}</span>
        <span>Lecture des fichiers</span><span>{sb ? (sb.network && sb.filesystem ? `isolée : sans réseau ni accès aux autres fichiers (${sb.mechanisms.join(', ')})` : 'non isolée sur ce système : seuls les fichiers texte sont lus') : '—'}</span>
        {st?.last_error ? <><span>Dernière erreur</span><span className="err-text">{st.last_error}</span></> : null}
      </div>
      <div className="sect">
        <div className="srow"><div className="lbl">Indexer le contenu des fichiers<small>En pause, l'index existant reste utilisé ; les nouveaux fichiers ne sont plus lus.</small></div>
          <Switch checked={enabled} color="primary" inputProps={{ 'data-testid': 'index-enabled' }}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => { const v = e.target.checked; setEnabled(v); void save({ index_enabled: v }, v ? 'Indexation reprise.' : 'Indexation en pause.'); }} /></div>
        <div className="srow"><div className="lbl">Taille maximale de l'index<small>Au-delà, le texte des fichiers qui ne sont plus sur cet ordinateur est retiré en premier.</small></div></div>
        <div className="srow" style={{ borderTop: 0, paddingTop: 0 }}>
          <span className="small muted">1 Go</span>
          <div className="grow" style={{ padding: '0 8px' }}><Slider value={limit} min={1} max={20} step={1} onChange={(_e: unknown, v: number) => setLimit(v)}
            onChangeCommitted={(_e: unknown, v: number) => void save({ index_limit_bytes: v * GB }, `Taille maximale de l'index : ${v} Go`)} aria-label="Taille maximale de l'index" data-testid="index-slider" /></div>
          <span className="small muted">20 Go</span><span className="pill brand" data-testid="index-limit">{limit} Go</span>
        </div>
      </div>
      <div className="row"><div className="sect-h grow" style={{ margin: 0 }}>Dossiers exclus de la recherche dans le contenu</div>
        <Button size="small" variant="secondary" label={showTree ? 'Fermer' : 'Choisir des dossiers…'} onClick={() => setShowTree(!showTree)} data-testid="index-exclude-choose" /></div>
      <div className="sect" data-testid="index-excluded">
        {excluded.map(e => (
          <div className="srow" key={e.id}><div className="lbl">{e.path}</div><Button size="small" variant="secondary" label="Réinclure" onClick={() => remove(e)} /></div>
        ))}
        {excluded.length === 0 && <div className="srow muted small">Aucun : tout fichier présent sur cet ordinateur peut être indexé. Les fichiers d'un dossier exclu restent trouvables par leur nom.</div>}
      </div>
      {showTree && <FolderTree selected={new Set(excluded.map(e => e.path))} onToggle={toggleFolder} />}
      {failures.length > 0 && (
        <>
          <div className="sect-h">Fichiers illisibles</div>
          <div className="sect" data-testid="index-failures">
            {failures.map(f => <div className="srow" key={f.path}><div className="lbl">{f.path}<small>{f.error}</small></div></div>)}
          </div>
        </>
      )}
      <div className="row"><Button variant="secondary" label="Reconstruire l'index" onClick={() => setConfirm(true)} data-testid="index-rebuild" /><span className="small muted">Relit le texte de tous les fichiers présents sur cet ordinateur, en tâche de fond.</span></div>
      {msg && <div className={`notice${msg.err ? ' err' : ''}`} data-testid="index-msg">{msg.text}</div>}
      {confirm && (
        <ConfirmDialog open onClose={() => setConfirm(false)} title="Reconstruire l'index de recherche ?"
          content="Le texte de tous les fichiers présents sur cet ordinateur sera relu en tâche de fond. La recherche par le nom reste disponible pendant ce temps."
          actions={<><Button variant="secondary" label="Annuler" onClick={() => setConfirm(false)} /><Button label="Reconstruire" onClick={() => {
            setConfirm(false);
            twake().rpc('search.reindex', { all: true }).then(() => setMsg({ text: 'Reconstruction de l\'index lancée.' }), e => setMsg({ err: true, text: (e as Error).message }));
          }} /></>} />
      )}
    </>
  );
}
