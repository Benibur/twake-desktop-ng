// Preferences window: Hors ligne, Cache et espace disque, Réseau, Comptes, Lanceur, Recherche, Avancé
// (maquette/preferences.html). Several accounts (ADR 034): the per-account tabs show the window's account, chosen at
// the top of the navigation.
import React, { useEffect, useState } from 'react';
import { Icon, Offline, Database, Online, Account as AccountIcon, BugReport, Magnifier, TextInfo } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import Switch from 'cozy-ui/transpiled/react/Switch';
import Slider from 'cozy-ui/transpiled/react/Slider';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import ConfirmDialog from 'cozy-ui/transpiled/react/CozyDialogs/ConfirmDialog';
import type { DiskInfo, NetCheck, PrefsTab, UiConfig, UiState } from '../../shared/ipc';
import { LauncherTab } from './LauncherPrefs';
import { IndexTab } from './IndexPrefs';
import { deviceName, formatBytes, formatRelative, roomWarning, spaceKept, statusView } from '../../shared/present';
import { FolderTree } from '../FolderTree';
import { FileIcon } from '../fileIcon';
import { AccountBadge } from '../components';
import { twake, useNow, useRpc } from '../hooks';

const GB = 1024 ** 3;
const TABS: { id: PrefsTab; label: string; icon: React.ComponentType<React.SVGAttributes<SVGSVGElement>> }[] = [
  { id: 'offline', label: 'Hors ligne', icon: Offline },
  { id: 'cache', label: 'Cache et espace disque', icon: Database },
  { id: 'net', label: 'Réseau', icon: Online },
  { id: 'account', label: 'Comptes', icon: AccountIcon },
  { id: 'launcher', label: 'Lanceur', icon: Magnifier },
  { id: 'index', label: 'Recherche', icon: TextInfo },
  { id: 'adv', label: 'Avancé', icon: BugReport },
];

export function Preferences({ state }: { state: UiState }) {
  const [tab, setTab] = useState<PrefsTab>((state.args.tab as PrefsTab) ?? 'offline');
  useEffect(() => { if (state.args.tab) setTab(state.args.tab as PrefsTab); }, [state.args.tab]);
  const set = (patch: Partial<UiConfig>) => void twake().setConfig(patch);
  return (
    <div className="prefs" data-testid="view-preferences" data-tab={tab}>
      <nav className="p-nav">
        {(state.accounts?.length ?? 0) > 1 && (
          <select className="native-select p-acc" value={state.accountId ?? ''} title="Réglages du compte" data-testid="prefs-account"
            onChange={e => void twake().action({ type: 'select-account', id: e.target.value })}>
            {state.accounts!.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        )}
        {TABS.map(t => <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)} data-testid={`tab-${t.id}`}><Icon icon={t.icon} size={16} />{t.label}</button>)}
      </nav>
      <section className="p-main">
        {tab === 'offline' && <OfflineTab state={state} set={set} />}
        {tab === 'cache' && <CacheTab state={state} set={set} />}
        {tab === 'net' && <NetTab state={state} set={set} />}
        {tab === 'account' && <AccountTab state={state} set={set} />}
        {tab === 'launcher' && <LauncherTab state={state} />}
        {tab === 'index' && <IndexTab />}
        {tab === 'adv' && <AdvancedTab state={state} set={set} />}
      </section>
    </div>
  );
}

type TabProps = { state: UiState; set: (p: Partial<UiConfig>) => void };

function Select<T extends string>({ value, options, onChange, testid }: { value: T; options: [T, string][]; onChange: (v: T) => void; testid?: string }) {
  return <select className="native-select" value={value} onChange={e => onChange(e.target.value as T)} data-testid={testid}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>;
}

function Toggle({ checked, onChange, testid }: { checked: boolean; onChange: (v: boolean) => void; testid?: string }) {
  return <Switch checked={checked} onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.checked)} inputProps={{ 'data-testid': testid }} color="primary" />;
}

function OfflineTab({ state, set }: TabProps) {
  const [filter, setFilter] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => twake().onEvent(e => { if (e.type === 'activity' && ['pin', 'unpin', 'pinned_downloaded'].includes(e.entry.kind)) setVersion(v => v + 1); }), []);
  // The Finder does not have the command yet (macOS, ADR 037).
  const fm = state.platform === 'win32' ? 'l\'Explorateur' : state.platform === 'darwin' ? null : 'Fichiers';
  const s = state.status;
  const [disk, setDisk] = useState<DiskInfo | null>(null);
  useEffect(() => { void twake().diskInfo().then(setDisk); }, [s?.pinned_bytes, s?.pinned_total_bytes]);
  const left = Math.max(0, (s?.pinned_total_bytes ?? 0) - (s?.pinned_bytes ?? 0)), room = roomWarning(left, disk);
  const got = formatBytes(s?.pinned_bytes), all = left > 0 ? formatBytes(s?.pinned_total_bytes) : got;
  return (
    <>
      <h2>Hors ligne</h2>
      <div className="sect">
        <div className="srow"><div className="lbl">Garder les fichiers ouverts disponibles hors ligne<small>Un fichier ouvert reste en cache tant qu'il y a de la place.</small></div><Toggle checked={state.config.keepOpenedFiles} onChange={v => set({ keepOpenedFiles: v })} /></div>
        <div className="srow"><div className="lbl">Rafraîchir les fichiers conservés<small>Télécharger les nouvelles versions des fichiers en cache et préchargés.</small></div>
          <Select value={state.config.refreshPolicy} onChange={v => set({ refreshPolicy: v })} options={[['always', 'Dès que le réseau le permet'], ['unmetered', 'Seulement sur réseau non limité'], ['manual', 'Manuellement']]} /></div>
      </div>
      <div className="row"><div className="sect-h grow" style={{ margin: 0 }}>Dossiers à précharger — toujours disponibles</div><input className="text-input" style={{ width: 200 }} placeholder="Filtrer…" value={filter} onChange={e => setFilter(e.target.value)} /></div>
      <FolderTree live showState filter={filter} version={version} />
      {room && <div className="notice err" data-testid="room-warning">{room}</div>}
      <div className="row small"><span className="muted grow" data-testid="pinned">Préchargé : <b>{got}</b>{all !== got ? ` sur ${all}` : ''}{disk?.total ? ` · espace libre${s?.pinned_total_bytes === undefined ? '' : ' après préchargement'} : ${formatBytes(Math.max(0, disk.free - left))}` : ''}{s?.pinned_roots !== undefined ? ` · ${s.pinned_roots} dossier${s.pinned_roots > 1 ? 's' : ''} épinglé${s.pinned_roots > 1 ? 's' : ''}` : ''}{s?.pinned_files !== undefined ? ` · ${s.pinned_files.toLocaleString('fr-FR')} fichiers` : ''}</span></div>
      {fm && <div className="card small" style={{ background: 'var(--bg)', border: 0 }}>Astuce : vous pouvez aussi utiliser le clic droit › « Toujours conserver sur cet appareil » sur n'importe quel fichier ou dossier dans {fm}. Les éléments choisis ainsi apparaissent ici.</div>}
    </>
  );
}

function CacheTab({ state, set }: TabProps) {
  const s = state.status;
  const [disk, setDisk] = useState<DiskInfo | null>(null);
  const [limit, setLimit] = useState<number>(Math.round((s?.cache_limit_bytes ?? 10 * GB) / GB));
  const [msg, setMsg] = useState<{ err?: boolean; text: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const cache = useRpc('cache.list', { limit: 10 });
  useEffect(() => { void twake().diskInfo().then(setDisk); }, [s?.cache_bytes]);
  useEffect(() => { if (s) setLimit(Math.round(s.cache_limit_bytes / GB)); }, [s?.cache_limit_bytes]);
  const applyLimit = async (gb: number) => {
    try {
      const r = await twake().rpc('settings.set', { cache_limit_bytes: gb * GB });
      setMsg({ text: `Taille maximale du cache : ${gb} Go${r.evicted_files ? ` · ${r.evicted_files} fichiers libérés (${formatBytes(r.evicted_bytes)})` : ''}` });
    } catch (e) { setMsg({ err: true, text: `Réglage refusé par le service : ${(e as Error).message}` }); }
  };
  const evict = async (opts: { path?: string; all?: boolean }) => {
    try { const r = await twake().rpc('cache.evict', opts); setMsg({ text: `${r.evicted_files} fichier${r.evicted_files > 1 ? 's' : ''} libéré${r.evicted_files > 1 ? 's' : ''} (${formatBytes(r.evicted_bytes)})` }); void cache.reload(); }
    catch (e) { setMsg({ err: true, text: (e as Error).message }); }
  };
  const { pinned, auto } = spaceKept(s);
  const used = disk ? disk.total - disk.free : 0;
  const pct = (n: number) => (disk ? `${Math.max(0.4, (n / disk.total) * 100)}%` : '0');
  return (
    <>
      <h2>Cache et espace disque</h2>
      <div className="sect" style={{ padding: 16 }} data-testid="disk">
        <div className="row" style={{ marginBottom: 10 }}><b className="grow">Ce disque ({disk?.path ?? '…'})</b><span className="muted small">{disk ? `${formatBytes(disk.free)} libres sur ${formatBytes(disk.total)}` : ''}</span></div>
        <div className="diskbar"><i style={{ width: pct(pinned), background: '#1d8a4b' }} /><i style={{ width: pct(auto), background: '#7fd1a0' }} /><i style={{ width: pct(Math.max(0, used - pinned - auto)), background: '#b7bfcc' }} /></div>
        <div className="dleg">
          <span style={{ '--c': '#1d8a4b' } as React.CSSProperties}>Préchargé (toujours conservé) : {formatBytes(pinned)}</span>
          <span style={{ '--c': '#7fd1a0' } as React.CSSProperties}>Cache automatique : {formatBytes(auto)}</span>
          <span style={{ '--c': '#b7bfcc' } as React.CSSProperties}>Autres données : {formatBytes(Math.max(0, used - pinned - auto))}</span>
          <span style={{ '--c': '#e5e8ee' } as React.CSSProperties}>Libre : {formatBytes(disk?.free)}</span>
        </div>
      </div>
      <div className="sect">
        <div className="srow"><div className="lbl">Taille maximale du cache automatique<small>Les fichiers en cache les moins récemment ouverts sont libérés au-delà de cette limite. Le préchargé n'est jamais libéré.</small></div></div>
        <div className="srow" style={{ borderTop: 0, paddingTop: 0 }}>
          <span className="small muted">1 Go</span>
          <div className="grow" style={{ padding: '0 8px' }}><Slider value={limit} min={1} max={50} step={1} onChange={(_e: unknown, v: number) => setLimit(v)} onChangeCommitted={(_e: unknown, v: number) => void applyLimit(v)} aria-label="Taille maximale du cache" data-testid="cache-slider" /></div>
          <span className="small muted">50 Go</span><span className="pill brand" data-testid="cache-limit">{limit} Go</span>
        </div>
        <div className="srow"><div className="lbl">Toujours garder au moins<small>Le cache est réduit si l'espace libre du disque descend sous ce seuil.</small></div>
          <Select value={state.config.minFree} onChange={v => set({ minFree: v })} options={[['5G', '5 Go libres'], ['10G', '10 Go libres'], ['10%', '10 % du disque']]} /></div>
        <div className="srow"><div className="lbl">Libérer les fichiers non ouverts depuis<small>Fichiers en cache seulement.</small></div>
          <Select value={state.config.evictAfter} onChange={v => set({ evictAfter: v })} options={[['30', '30 jours'], ['7', '7 jours'], ['90', '90 jours'], ['never', 'Jamais']]} /></div>
      </div>
      {msg && <div className={`notice${msg.err ? ' err' : ''}`} data-testid="cache-msg">{msg.text}</div>}
      {!cache.unsupported && (
        <>
          <div className="sect-h">Les plus gros fichiers en cache</div>
          <div className="sect" data-testid="cache-list">
            {(cache.data ?? []).map(f => {
              const name = f.path.split('/').pop()!;
              return (
                <div className="srow" key={f.id}>
                  <FileIcon name={name} />
                  <div className="lbl">{name}<small>{f.path.split('/').slice(1, -1).join('/')}{f.pinned ? ' · préchargé' : f.last_open_at ? ` · ouvert ${formatRelative(f.last_open_at)}` : ''}</small></div>
                  <span className="muted small">{formatBytes(f.size)}</span>
                  <Button size="small" variant="secondary" label={f.pinned ? 'Préchargé' : 'Libérer'} disabled={f.pinned} onClick={() => void evict({ path: f.path })} />
                </div>
              );
            })}
            {cache.data?.length === 0 && <div className="srow muted small">Aucun fichier en cache.</div>}
          </div>
          <div className="row"><Button color="error" variant="secondary" label={`Vider tout le cache automatique (${formatBytes(auto)})`} onClick={() => setConfirmClear(true)} /><span className="small muted">Les fichiers en attente d'envoi ou en conflit ne sont jamais supprimés.</span></div>
        </>
      )}
      {confirmClear && (
        <ConfirmDialog open onClose={() => setConfirmClear(false)} title="Vider le cache automatique ?"
          content="Les fichiers en cache seront de nouveau téléchargés à leur prochaine ouverture. Le préchargé, les fichiers en attente d'envoi et les conflits sont conservés."
          actions={<><Button variant="secondary" label="Annuler" onClick={() => setConfirmClear(false)} /><Button color="error" label="Vider le cache" onClick={() => { setConfirmClear(false); void evict({ all: true }); }} /></>} />
      )}
    </>
  );
}

function NetTab({ state, set }: TabProps) {
  const [check, setCheck] = useState<NetCheck | null>(null);
  const [testing, setTesting] = useState(false);
  const now = useNow();
  const test = async () => { setTesting(true); setCheck(await twake().netCheck()); setTesting(false); };
  useEffect(() => { void test(); }, []);
  const s = state.status;
  const online = state.connected && s && !s.offline && s.state !== 'offline';
  const host = state.config.account ? new URL(state.config.account.url).host : '—';
  return (
    <>
      <h2>Réseau</h2>
      <div className="sect">
        <div className="srow" data-testid="net-state">
          <span className={online ? 'st-ok' : 'st-muted'}><Icon icon={online ? Online : Offline} size={22} /></span>
          <div className="lbl"><b>{online ? 'En ligne' : state.connected ? 'Hors ligne' : 'Service arrêté'}</b>
            <small>{check ? (check.reachable ? `${host} joignable · latence ${check.latencyMs} ms` : `${host} injoignable`) : `${host}…`}{s?.last_sync_at ? ` · dernière synchro ${formatRelative(s.last_sync_at, now)}` : ''}</small></div>
          <Button size="small" variant="secondary" label="Tester" busy={testing} onClick={() => void test()} />
        </div>
      </div>
      <div className="sect">
        <div className="srow"><div className="lbl">Limiter la vitesse d'envoi</div><Select value={state.config.uploadLimit} onChange={v => set({ uploadLimit: v })} options={[['none', 'Pas de limite'], ['1M', '1 Mo/s'], ['auto', 'Automatique']]} /></div>
        <div className="srow"><div className="lbl">Limiter la vitesse de téléchargement</div><Select value={state.config.downloadLimit} onChange={v => set({ downloadLimit: v })} options={[['none', 'Pas de limite'], ['5M', '5 Mo/s']]} /></div>
        <div className="srow"><div className="lbl">Sur une connexion limitée (partage 4G…)<small>Détectée par le système.</small></div><Select value={state.config.meteredPolicy} onChange={v => set({ meteredPolicy: v })} options={[['upload_only', 'Envoyer, mais ne pas précharger'], ['suspend', 'Tout suspendre'], ['normal', 'Comme d\'habitude']]} /></div>
        <div className="srow"><div className="lbl">Proxy</div><Select value={state.config.proxy} onChange={v => set({ proxy: v })} options={[['system', 'Réglages du système'], ['none', 'Aucun'], ['manual', 'Manuel…']]} /></div>
      </div>
      {/* macOS: the Office editor comes after the first version (ADR 037). */}
      {state.platform !== 'darwin' && <>
        <div className="sect-h">Édition Office</div>
        <div className="sect">
          <div className="srow"><div className="lbl">Édition collaborative quand le réseau est disponible<small>Sinon, les documents s'ouvrent toujours en mode local et sont envoyés à la fermeture.</small></div><Toggle checked={state.config.officeCollaborative} onChange={v => set({ officeCollaborative: v })} /></div>
        </div>
      </>}
    </>
  );
}

const ACCOUNT_COLORS = ['#6c5ce7', '#00a884', '#e17055', '#0984e3', '#e84393', '#b8860b', '#2d3436'];

/** List of the accounts (ADR 034, Q5): order, « Gérer » (the account shown below and in the other tabs), add. */
function AccountList({ state }: { state: UiState }) {
  const accounts = state.accounts ?? [];
  const now = useNow();
  return (
    <>
      <div className="sect" data-testid="account-list" style={{ padding: '0 16px' }}>
        {accounts.map((a, i) => (
          <div className="acc-row" key={a.id} data-testid={`account-row-${a.id}`}>
            <AccountBadge label={a.label} color={a.color} size={30} />
            <div className="grow"><b>{a.label}</b>{a.primary && <span className="pill brand small" style={{ marginLeft: 6 }}>principal</span>}
              <div className="meta">{a.url.replace(/^https?:\/\//, '')} · {statusView(a.status, a.connected, [], now).title} · {a.mountPoint}</div></div>
            {accounts.length > 1 && <>
              <Button size="small" variant="secondary" label="↑" disabled={i === 0} aria-label={`Monter ${a.label}`} onClick={() => void twake().action({ type: 'move-account', id: a.id, to: i - 1 })} />
              <Button size="small" variant="secondary" label="↓" disabled={i === accounts.length - 1} aria-label={`Descendre ${a.label}`} onClick={() => void twake().action({ type: 'move-account', id: a.id, to: i + 1 })} />
              <Button size="small" variant={state.accountId === a.id ? 'primary' : 'secondary'} label="Gérer" onClick={() => void twake().action({ type: 'select-account', id: a.id })} data-testid={`account-manage-${a.id}`} />
            </>}
          </div>
        ))}
      </div>
      <div className="row"><Button variant="secondary" label="Ajouter un compte…" onClick={() => void twake().action({ type: 'add-account' })} data-testid="account-add" />
        {accounts.length > 1 && <span className="small muted">Le premier compte est le compte principal : « Ouvrir Twake » et le lanceur l'utilisent par défaut.</span>}</div>
    </>
  );
}

function AccountTab({ state, set }: TabProps) {
  const acc = state.config.account;
  const view = state.accounts?.find(a => a.id === state.accountId);
  const multi = (state.accounts?.length ?? 0) > 1;
  const [confirm, setConfirm] = useState<null | { pending: number }>(null);
  const [label, setLabel] = useState(view?.label ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => setLabel(view?.label ?? ''), [view?.id, view?.label]);
  const q = state.status?.quota;
  const id = view?.id;
  const rename = async () => {
    if (!view || !label.trim() || label.trim() === view.label) return;
    const r = await twake().action({ type: 'set-account', id: view.id, label }) as { error?: string } | undefined;
    setMsg(r?.error ?? null);
    if (r?.error) setLabel(view.label);
  };
  const remove = async (when: 'now' | 'sent') => {
    setConfirm(null);
    setMsg('Retrait du compte en cours…'); // some seconds on macOS, that takes the folder out of the Finder
    const r = await twake().action({ type: 'remove-account', id: id!, when }) as { waiting?: boolean } | undefined;
    setMsg(r?.waiting ? 'Le compte sera retiré dès que les modifications en attente auront été envoyées.' : null);
  };
  return (
    <>
      <h2>{multi ? 'Comptes' : 'Compte'}</h2>
      {state.accounts && state.accounts.length > 0 && <AccountList state={state} />}
      {multi && view && <div className="sect-h">{view.label}</div>}
      <div className="sect" data-testid="account">
        <div className="srow">
          {view ? <AccountBadge label={view.label} color={view.color} size={42} />
            : <span className="avatar-sm" style={{ background: 'var(--brand)', width: 42, height: 42, fontSize: 16 }}>{(acc?.name ?? '?').charAt(0).toUpperCase()}</span>}
          <div className="lbl"><b>{acc?.name ?? 'Aucun compte'}</b><small>{acc?.url}</small></div>
          <Button size="small" variant="secondary" label="Ouvrir Twake" disabled={!acc} onClick={() => void twake().action({ type: 'open-twake', ...(id ? { account: id } : {}) })} />
        </div>
        {view && (
          <div className="srow" data-testid="account-label">
            <div className="lbl">Libellé et couleur<small>Affichés dans le menu, les fenêtres et le nom du dossier {state.platform === 'darwin' ? 'dans le Finder' : 'proposé'}.</small></div>
            <input className="text-input" style={{ width: 160 }} value={label} maxLength={40} onChange={e => setLabel(e.target.value)}
              onBlur={() => void rename()} data-testid="account-label-input" />
            <span className="acc-colors">{ACCOUNT_COLORS.map(c => <button key={c} className={c === view.color ? 'on' : ''} style={{ background: c }} aria-label={`Couleur ${c}`} onClick={() => void twake().action({ type: 'set-account', id: view.id, color: c })} />)}</span>
          </div>
        )}
        {q && (
          <div className="srow"><div className="lbl">Espace utilisé{q.total_bytes ? <LinearProgress variant="determinate" value={Math.min(100, (q.used_bytes / q.total_bytes) * 100)} style={{ marginTop: 6, width: 320 }} /> : null}<small>{formatBytes(q.used_bytes)}{q.total_bytes ? ` sur ${formatBytes(q.total_bytes)}` : ''}</small></div></div>
        )}
        <div className="srow"><div className="lbl">Nom de cet appareil<small>Visible dans Paramètres › Appareils de votre compte Twake</small></div><span className="path">{acc?.deviceName ?? deviceName(state.hostname)}</span></div>
        {acc && (
          // Automatic sign-in of the Twake applications (ADR 025).
          <div className="srow" data-testid="autologin" data-state={state.autoLogin ?? 'unknown'}>
            <div className="lbl">Connexion automatique des applications Twake
              <small>{state.autoLogin === 'full'
                ? 'Activée : vos applications Twake s\'ouvrent déjà connectées, dans Twake Desktop NG et dans votre navigateur.'
                : state.autoLogin === 'needs-reauth'
                  ? 'Non activée : cet appareil a été autorisé avant cette fonction. Une nouvelle autorisation (avec un code reçu par e-mail) permet d\'ouvrir vos applications sans vous reconnecter. La synchronisation continue pendant ce temps.'
                  : 'État inconnu (coffre de secrets du système inaccessible ?).'}</small>
            </div>
            {state.autoLogin === 'needs-reauth' && <Button size="small" label="Autoriser…" onClick={() => void twake().action({ type: 'reauthorize', ...(id ? { account: id } : {}) })} data-testid="autologin-authorize" />}
          </div>
        )}
        <div className="srow"><div className="lbl">Emplacement du Drive<small className="path" style={{ display: 'inline-block', marginTop: 4 }}>{state.config.mountPoint}</small></div>
          {multi && <Button size="small" variant="secondary" label="Relancer le service" onClick={() => void twake().action({ type: 'restart-service', ...(id ? { account: id } : {}) })} data-testid="account-restart" />}</div>
      </div>
      <div className="sect">
        <div className="srow"><div className="lbl">Lancer au démarrage de la session</div><Toggle checked={state.config.launchAtLogin} onChange={v => set({ launchAtLogin: v })} /></div>
      </div>
      <div className="sect">
        <div className="srow"><div className="lbl"><b style={{ color: 'var(--err)' }}>{multi ? 'Retirer ce compte de cet ordinateur' : 'Déconnecter cet appareil'}</b><small>Son dossier local, sa base et ses jetons sont retirés de cet ordinateur ; rien n'est supprimé sur le serveur.{multi ? ' Les autres comptes ne sont pas touchés.' : ''}</small></div>
          <Button size="small" color="error" variant="secondary" label={multi ? 'Retirer…' : 'Déconnecter…'} disabled={!acc} onClick={() => setConfirm({ pending: view?.status?.pending_ops ?? state.status?.pending_ops ?? 0 })} data-testid="logout" /></div>
      </div>
      {msg && <div className="notice" data-testid="account-msg">{msg}</div>}
      {confirm && (
        <ConfirmDialog open onClose={() => setConfirm(null)} title={multi ? `Retirer le compte « ${view?.label} » ?` : 'Déconnecter cet appareil ?'}
          content={`Twake Desktop NG ne synchronisera plus le Drive de ${acc?.url}. L'appareil sera retiré des appareils connectés de ce compte.${confirm.pending ? ` ${confirm.pending} modification${confirm.pending > 1 ? 's' : ''} n'${confirm.pending > 1 ? 'ont' : 'a'} pas encore été envoyée${confirm.pending > 1 ? 's' : ''} : attendez leur envoi pour ne rien perdre.` : ''}`}
          actions={<><Button variant="secondary" label="Annuler" onClick={() => setConfirm(null)} />
            {confirm.pending > 0 && <Button label="Attendre l'envoi" onClick={() => void remove('sent')} data-testid="logout-wait" />}
            <Button color="error" label={confirm.pending > 0 ? 'Retirer maintenant' : multi ? 'Retirer' : 'Déconnecter'} onClick={() => void remove('now')} data-testid="logout-confirm" /></>} />
      )}
    </>
  );
}

function AdvancedTab({ state, set }: TabProps) {
  const s = state.status;
  const [msg, setMsg] = useState<string | null>(null);
  const integration = state.platform === 'win32' ? 'Cloud Files API' : state.platform === 'darwin' ? 'File Provider' : 'FUSE 3';
  return (
    <>
      <h2>Avancé</h2>
      <div className="sect kv" data-testid="advanced">
        <span>Version</span><span>{state.appVersion} (canal : {state.config.updateChannel === 'test' ? 'test' : 'stable'})</span>
        <span>Service de synchro</span><span>{state.connected ? `connecté · ${statusView(s, true).title}` : 'non joignable'} ({state.serviceDescription})</span>
        <span>Moteur de synchro</span><span>{s?.items ? `${s.items.toLocaleString('fr-FR')} éléments suivis` : '—'}{s?.db_bytes ? ` · base locale ${formatBytes(s.db_bytes)}` : ''}{s?.since_start_s !== undefined ? ` · démarré il y a ${Math.round(s.since_start_s / 60)} min` : ''}</span>
        <span>Intégration système</span><span>{integration} · {state.config.mountPoint}</span>
        <span>Coffre de secrets</span><span>{state.keyringBackend}</span>
      </div>
      <div className="sect">
        <div className="srow"><div className="lbl">Canal de mises à jour</div><Select value={state.config.updateChannel} onChange={v => set({ updateChannel: v })} options={[['test', 'Test (chaque version validée)'], ['stable', 'Stable']]} /></div>
        <div className="srow"><div className="lbl">Niveau de journalisation</div><Select value={state.config.logLevel} onChange={v => set({ logLevel: v })} options={[['normal', 'Normal'], ['debug', 'Détaillé (diagnostic)']]} /></div>
        <div className="srow"><div className="lbl">Fichiers ignorés<small>Jamais synchronisés : fichiers temporaires Office (~$*), .DS_Store, Thumbs.db, *.tmp…</small></div></div>
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Button variant="secondary" label="Ouvrir le dossier des journaux" onClick={() => void twake().action({ type: 'open-logs' })} />
        <Button variant="secondary" label="Créer un rapport de diagnostic" onClick={async () => setMsg(`Rapport enregistré : ${await twake().action({ type: 'diagnostic' })}`)} />
        <Button variant="secondary" label="Revérifier tous les fichiers" onClick={() => twake().rpc('resync').then(() => setMsg('Vérification demandée au service.'), e => setMsg(`Non disponible : ${(e as Error).message}`))} />
      </div>
      {msg && <div className="notice" data-testid="adv-msg">{msg}</div>}
    </>
  );
}
