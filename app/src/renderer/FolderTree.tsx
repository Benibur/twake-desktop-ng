// Folder tree with "always available offline" check boxes (service method tree.list, PROPOSED).
// `live`: each toggle calls pin / unpin right away (Preferences); otherwise the parent keeps the
// selection (wizard, applied on "Terminer").
import React, { useEffect, useState } from 'react';
import { Icon, Sync, CheckCircle } from '@linagora/twake-icons';
import { FileIcon } from './fileIcon';
import Checkbox from 'cozy-ui/transpiled/react/Checkbox';
import type { TreeNode } from '../service/contract';
import { formatBytes } from '../shared/present';
import { twake } from './hooks';

interface Props {
  live?: boolean;
  selected?: Set<string>;
  onToggle?: (node: TreeNode, checked: boolean) => void;
  filter?: string;
  showState?: boolean;
  onLoaded?: (roots: TreeNode[]) => void;
  /** Bumped by the parent to refetch (e.g. on service events). */
  version?: number;
}

export function FolderTree(props: Props) {
  const [roots, setRoots] = useState<TreeNode[] | null>(null);
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    // The service may still be starting (first start: initial sync of the tree before its
    // socket opens): retry every 1.5 s.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const load = (n: number) => {
      twake().rpc('tree.list', { path: '/' }).then(r => { if (!alive) return; setRoots(r); setFailures(0); props.onLoaded?.(r); })
        .catch(() => { if (!alive) return; setFailures(n + 1); timer = setTimeout(() => load(n + 1), 1500); });
    };
    load(0);
    return () => { alive = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.version]);
  if (!roots && failures > 40) {
    // The Finder does not have this command yet.
    const menu = document.documentElement.dataset.os !== 'mac';
    return <div className="notice" data-testid="tree-unavailable">Le service de synchronisation n'est pas joignable : vous pourrez choisir les dossiers plus tard dans les Préférences{menu ? ', ou par le clic droit › « Toujours conserver sur cet appareil » dans le gestionnaire de fichiers' : ''}.</div>;
  }
  if (!roots) return <div className="notice" data-testid="tree-loading">{failures ? 'Le service de synchronisation démarre : synchronisation de l\'arborescence…' : 'Chargement de l\'arborescence…'}</div>;
  return <div className="tree sect" data-testid="folder-tree">{roots.map(n => <TreeRow key={n.id} node={n} depth={0} {...props} />)}</div>;
}

function TreeRow({ node, depth, ...p }: Props & { node: TreeNode; depth: number }) {
  const [open, setOpen] = useState(node.partially_pinned ?? false);
  const [children, setChildren] = useState<TreeNode[] | null>(null);
  const [cur, setCur] = useState(node);
  useEffect(() => setCur(node), [node]);
  useEffect(() => {
    if (open && node.has_children) void twake().rpc('tree.list', { path: node.path }).then(setChildren).catch(() => setChildren([]));
  }, [open, node.path, node.has_children, p.version]);
  const checked = p.live ? cur.pinned : !!p.selected?.has(node.path);
  const partial = !checked && (p.live ? !!cur.partially_pinned : [...(p.selected ?? [])].some(s => s.startsWith(node.path + '/')));
  const visible = !p.filter || node.name.toLowerCase().includes(p.filter.toLowerCase());
  const toggle = async (v: boolean) => {
    if (p.live) {
      // Optimistic: the box follows the click, and is reverted if the service refuses.
      const before = cur;
      setCur({ ...cur, pinned: v, offline_state: v ? 'downloading' : 'none' });
      try { await twake().rpc(v ? 'pin' : 'unpin', { path: node.path }); }
      catch { setCur(before); }
    }
    p.onToggle?.(node, v);
  };
  let stateCell: React.ReactNode = <span className="muted">—</span>;
  if (cur.offline_state === 'downloading') stateCell = <span className="st-sync row"><Icon icon={Sync} size={14} />Téléchargement{cur.progress !== undefined ? ` ${cur.progress} %` : '…'}</span>;
  else if (cur.pinned) stateCell = <span className="st-ok row"><Icon icon={CheckCircle} size={14} />À jour</span>;
  else if (partial) stateCell = <span className="muted">En partie</span>;
  return (
    <>
      {visible && (
        <div className="tr" style={{ paddingLeft: 12 + depth * 26 }} data-testid="tree-row" data-path={node.path}>
          <button className="chev" onClick={() => setOpen(!open)} disabled={!node.has_children} aria-label={open ? 'Replier' : 'Déplier'}>{node.has_children ? (open ? '▾' : '▸') : ''}</button>
          <Checkbox checked={checked} mixed={partial} onChange={(e: React.ChangeEvent<HTMLInputElement>) => void toggle(e.target.checked)} inputProps={{ 'aria-label': node.name, 'data-testid': `pin-${node.path}` }} />
          <FileIcon name={node.name} folder size={20} />
          <span className="grow">{node.name}</span>
          {p.showState && <span className="tstate">{stateCell}</span>}
          <span className="sz">{formatBytes(node.size)}</span>
        </div>
      )}
      {open && children?.map(c => <TreeRow key={c.id} node={c} depth={depth + 1} {...p} />)}
    </>
  );
}
