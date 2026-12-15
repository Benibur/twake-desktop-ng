// First-run wizard: address of the Twake space -> OAuth authorization (embedded view) -> location
// -> offline choices -> done. Texts from maquette/connexion.html.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, Lock, Check, WarningCircle, CheckCircle, Warning } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import TextField from 'cozy-ui/transpiled/react/TextField';
import Switch from 'cozy-ui/transpiled/react/Switch';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import Spinner from 'cozy-ui/transpiled/react/Spinner';
import type { Account, SystemChecks, UiState } from '../../shared/ipc';
import type { TreeNode } from '../../service/contract';
import { formatBytes } from '../../shared/present';
import { FolderTree } from '../FolderTree';
import { Logo, Wordmark } from '../components';
import { LABELS } from '../../shared/trayMenu';
import { twake } from '../hooks';

const STEPS = ['Votre compte', 'Autorisation', 'Emplacement', 'Hors ligne', 'C\'est prêt'];
const TEST_ACCOUNTS = ['alice', 'bob', 'claire', 'ui'].map(n => `${n}.cozy.tdesk.dev.sonadresse.com`);

export function Wizard({ state }: { state: UiState }) {
  const [step, setStep] = useState(state.config.account ? 3 : 1);
  const [address, setAddress] = useState(state.config.account?.url.replace(/^https:\/\//, '') ?? '');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [instance, setInstance] = useState<{ url: string; name?: string } | null>(state.config.account ? { url: state.config.account.url, name: state.config.account.name } : null);
  const [account, setAccount] = useState<Account | null>(state.config.account);
  const [showTestAccounts, setShowTestAccounts] = useState(false);
  const [mountPoint, setMountPoint] = useState(state.config.mountPoint);
  const [mode, setMode] = useState<'on_demand' | 'keep_all'>(state.config.offlineMode);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [roots, setRoots] = useState<TreeNode[]>([]);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const [launch, setLaunch] = useState(state.config.launchAtLogin);
  const [finishing, setFinishing] = useState(false);
  const [serviceError, setServiceError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') setShowTestAccounts(v => !v); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const submitAddress = async (value = address) => {
    setChecking(true); setAddrError(null);
    const r = await twake().wizard.checkAddress(value);
    setChecking(false);
    if (!r.ok || !r.url) { setAddrError(r.error ?? 'Adresse invalide'); return; }
    setInstance({ url: r.url, name: r.name });
    setStep(2);
  };

  // Selected folders, without counting a folder inside another selected one twice.
  const total = [...selected].filter(p => ![...selected].some(o => o !== p && p.startsWith(o + '/'))).reduce((s, p) => s + (sizes[p] ?? 0), 0);
  const allSize = roots.reduce((s, n) => s + (n.size ?? 0), 0);

  const finish = async () => {
    setFinishing(true);
    await twake().wizard.finish({ mountPoint, offlineMode: mode, pinned: [...selected], launchAtLogin: launch });
    setFinishing(false);
    setStep(5);
  };

  return (
    <div className="wiz" data-testid="view-wizard" data-step={step}>
      <aside className="wiz-side">
        <Wordmark size={30} />
        {STEPS.map((s, i) => {
          const k = i + 1;
          return <div key={s} className={`wiz-step${k === step ? ' cur' : ''}${k < step ? ' done' : ''}`}><i>{k < step ? <Icon icon={Check} size={10} /> : k}</i>{s}</div>;
        })}
        <div style={{ marginTop: 'auto', fontSize: 11.5, opacity: 0.75 }}>Version {state.appVersion}</div>
      </aside>

      {step === 1 && (
        <section className="wiz-main">
          <h2>Connectez votre compte Twake</h2>
          <p className="muted">Retrouvez votre Twake Drive dans l'explorateur de fichiers, même hors ligne, et vos applications Twake dans des fenêtres dédiées.</p>
          <form onSubmit={e => { e.preventDefault(); void submitAddress(); }}>
            <TextField
              label="Adresse de votre espace Twake" variant="outlined" fullWidth autoFocus value={address} error={!!addrError}
              placeholder="prenom.twake.app" onChange={(e: React.ChangeEvent<HTMLInputElement>) => { setAddress(e.target.value); setAddrError(null); }}
              inputProps={{ 'data-testid': 'address' }}
            />
          </form>
          {addrError
            ? <div className="small row" style={{ color: 'var(--err)' }} data-testid="address-error"><Icon icon={WarningCircle} size={14} />{addrError}</div>
            : <div className="small muted">Exemples : <span className="path">prenom.twake.app</span>, ou l'adresse fournie par votre organisation.</div>}
          {showTestAccounts && (
            <div className="card small" data-testid="test-accounts">
              <b>Comptes de test de la plateforme locale</b>
              <div className="row u-mt-half" style={{ flexWrap: 'wrap' }}>
                {TEST_ACCOUNTS.map(a => <Button key={a} variant="secondary" size="small" label={a.split('.')[0]} onClick={() => { setAddress(a); void submitAddress(a); }} />)}
              </div>
            </div>
          )}
          <div className="wiz-foot">
            <Button variant="text" label="Je n'ai pas de compte Twake" onClick={() => void twake().action({ type: 'open-url', url: 'https://twake.app' })} style={{ marginRight: 'auto' }} />
            <Button label="Continuer" onClick={() => void submitAddress()} busy={checking} disabled={!address.trim() || checking} data-testid="address-continue" />
          </div>
        </section>
      )}

      {step === 2 && instance && <AuthStep instance={instance} hostname={state.hostname} onBack={() => { void twake().wizard.cancelAuth(); setStep(1); }} onDone={a => { setAccount(a); setStep(3); }} />}

      {step === 3 && <LocationStep platform={state.platform} mountPoint={mountPoint} setMountPoint={setMountPoint} onBack={() => setStep(account ? 1 : 2)} onNext={async () => {
        // The sync service starts now on this mount point: the next step lists its tree.
        const r = await twake().wizard.startService(mountPoint);
        setServiceError(r.ok ? null : r.error ?? 'erreur inconnue');
        setStep(4);
      }} />}

      {step === 4 && (
        <section className="wiz-main">
          <h2>Que garder sur cet ordinateur ?</h2>
          {serviceError && <div className="small row" style={{ color: 'var(--err)' }} data-testid="service-error"><Icon icon={WarningCircle} size={14} />Le service de synchronisation n'a pas démarré : {serviceError}</div>}
          <div className={`choice${mode === 'on_demand' ? ' sel' : ''}`} onClick={() => setMode('on_demand')} data-testid="mode-on-demand">
            <input type="radio" readOnly checked={mode === 'on_demand'} />
            <div><b>Fichiers à la demande (recommandé)</b><span className="small muted">Tout le Drive est visible. Un fichier est téléchargé quand vous l'ouvrez puis reste disponible hors ligne tant qu'il y a de la place.</span></div>
          </div>
          <div className={`choice${mode === 'keep_all' ? ' sel' : ''}`} onClick={() => setMode('keep_all')} data-testid="mode-keep-all">
            <input type="radio" readOnly checked={mode === 'keep_all'} />
            <div><b>Tout garder hors ligne</b><span className="small muted">Télécharge tout le Drive{allSize ? ` (${formatBytes(allSize)})` : ''}.</span></div>
          </div>
          {mode === 'on_demand' && (
            <div>
              <div className="row" style={{ marginBottom: 6 }}><b className="small">Dossiers à précharger (facultatif)</b><span className="small muted grow" style={{ textAlign: 'right' }}>Toujours disponibles, même hors ligne</span></div>
              <FolderTree selected={selected} onLoaded={setRoots} onToggle={(n, v) => { setSizes(z => ({ ...z, [n.path]: n.size ?? 0 })); setSelected(s => { const c = new Set(s); if (v) c.add(n.path); else c.delete(n.path); return c; }); }} />
              <div className="small muted" style={{ marginTop: 6 }}>À précharger : <b data-testid="prefetch-total">{formatBytes(total)}</b> · modifiable à tout moment dans les Préférences.</div>
            </div>
          )}
          <div className="wiz-foot">
            <Button variant="secondary" label="Retour" onClick={() => setStep(3)} />
            <Button label="Terminer" onClick={() => void finish()} busy={finishing} data-testid="finish" />
          </div>
        </section>
      )}

      {step === 5 && (
        <section className="wiz-main" style={{ alignItems: 'center', textAlign: 'center', justifyContent: 'center' }} data-testid="wizard-done">
          <span className="done-ico"><Icon icon={Check} size={34} /></span>
          <h2>Votre Drive est prêt</h2>
          <p className="muted" style={{ maxWidth: 440 }}>
            {state.status?.items ? `L'arborescence est synchronisée (${state.status.items.toLocaleString('fr-FR')} éléments). ` : 'L\'arborescence est synchronisée. '}
            {selected.size && mode === 'on_demand' ? `Le préchargement de ${[...selected].map(p => `« ${p.split('/').pop()} »`).join(' et ')} continue en arrière-plan.` : mode === 'keep_all' ? 'Le téléchargement de tout le Drive continue en arrière-plan.' : ''}
          </p>
          {state.status?.state === 'syncing' && <div style={{ width: 320 }}><LinearProgress /></div>}
          <div className="card small" style={{ textAlign: 'left', maxWidth: 460, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <Logo size={28} kind="sync" />
            <span>Twake Desktop NG reste actif dans {state.platform === 'win32' ? 'la zone de notification (en bas à droite)' : state.platform === 'darwin' ? 'la barre des menus (en haut à droite)' : 'la barre supérieure (en haut à droite)'} : cliquez sur son icône puis « {LABELS.main} » pour retrouver l'activité, les applications Twake et les préférences.</span>
          </div>
          <label className="row small"><Switch checked={launch} onChange={(e: React.ChangeEvent<HTMLInputElement>) => { setLaunch(e.target.checked); void twake().setConfig({ launchAtLogin: e.target.checked }); }} />Lancer au démarrage de la session</label>
          <div className="row u-mt-half">
            <Button variant="secondary" label={LABELS.main} onClick={() => { void twake().action({ type: 'open-main' }); void twake().action({ type: 'close' }); }} data-testid="open-main" />
            <Button label={state.platform === 'win32' ? 'Ouvrir dans l\'Explorateur' : state.platform === 'darwin' ? 'Ouvrir dans le Finder' : 'Ouvrir dans Fichiers'} onClick={() => { void twake().action({ type: 'open-drive' }); void twake().action({ type: 'close' }); }} />
          </div>
        </section>
      )}
    </div>
  );
}

function AuthStep({ instance, hostname, onBack, onDone }: { instance: { url: string; name?: string }; hostname: string; onBack: () => void; onDone: (a: Account) => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState(`${instance.url}/auth/authorize?client_id=…`);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const bounds = () => {
    const r = frame.current!.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  useEffect(() => twake().wizard.onEvent(ev => {
    if (ev.type === 'auth-url') setUrl(ev.url);
    else if (ev.type === 'auth-done') onDone(ev.account);
    else if (ev.type === 'auth-error') setError(ev.message);
  }), [onDone]);
  useLayoutEffect(() => {
    setError(null);
    void twake().wizard.startAuth(instance.url, bounds());
    const ro = new ResizeObserver(() => void twake().wizard.setAuthBounds(bounds()));
    ro.observe(frame.current!);
    return () => ro.disconnect();
  }, [instance.url, attempt]);
  return (
    <section className="wiz-main" data-testid="auth-step">
      <h2>Autorisez Twake Desktop NG</h2>
      <p className="muted">La connexion se fait sur votre espace Twake : l'application ne voit jamais votre mot de passe. L'appareil apparaîtra sous le nom « Twake Desktop NG ({hostname}) ».</p>
      <div className="oauth">
        <div className="oauth-bar"><Icon icon={Lock} size={12} /><span data-testid="auth-url">{url}</span></div>
        <div className="oauth-frame" ref={frame}>
          {error
            ? <div className="row" style={{ flexDirection: 'column', gap: 10 }} data-testid="auth-error"><span className="row" style={{ color: 'var(--err)' }}><Icon icon={Warning} size={16} />{error}</span><Button size="small" label="Réessayer" onClick={() => setAttempt(a => a + 1)} /></div>
            : <Spinner size="xlarge" />}
        </div>
      </div>
      <p className="small muted">Si vous n'êtes pas connecté à votre espace Twake, son écran de connexion (mot de passe, double authentification) s'affiche d'abord dans ce cadre.</p>
      <div className="wiz-foot"><Button variant="secondary" label="Retour" onClick={onBack} /></div>
    </section>
  );
}

function LocationStep({ platform, mountPoint, setMountPoint, onBack, onNext }: { platform: string; mountPoint: string; setMountPoint: (s: string) => void; onBack: () => void; onNext: () => void }) {
  const [checks, setChecks] = useState<SystemChecks | null>(null);
  useEffect(() => { void twake().wizard.systemChecks().then(setChecks); }, []);
  const choose = async () => { const p = await twake().wizard.chooseFolder(mountPoint); if (p) setMountPoint(p); };
  const Check2 = ({ ok, children }: { ok: boolean; children: React.ReactNode }) => (
    <div className="row" data-ok={ok}><span className={ok ? 'st-ok' : 'st-pending'}><Icon icon={ok ? CheckCircle : Warning} size={16} /></span>{children}</div>
  );
  return (
    <section className="wiz-main" data-testid="location-step">
      <h2>Où trouver votre Drive</h2>
      {platform === 'darwin' ? (
        <p>Votre Drive apparaîtra dans la barre latérale du Finder, sous <b>Emplacements</b>. L'emplacement est imposé par macOS.</p>
      ) : (
        <>
          <p>{platform === 'win32' ? 'Votre Drive apparaîtra dans le volet de navigation de l\'Explorateur, comme OneDrive.' : 'Votre Drive sera monté comme un dossier et ajouté aux favoris de votre gestionnaire de fichiers.'}</p>
          <div>
            <label className="field-label">{platform === 'win32' ? 'Dossier local' : 'Point de montage'}</label>
            <div className="row"><input className="text-input grow" value={mountPoint} onChange={e => setMountPoint(e.target.value)} data-testid="mount-point" /><Button variant="secondary" label="Modifier…" onClick={() => void choose()} /></div>
          </div>
        </>
      )}
      {platform === 'linux' && (
        <div className="sysset" data-testid="system-checks">
          {!checks ? <div className="muted">Vérification du système…</div> : (
            <>
              <Check2 ok={checks.fuse}>{checks.fuse ? <>FUSE 3 disponible (<span className="path">/dev/fuse</span>)</> : 'FUSE 3 introuvable : installez le paquet fuse3'}</Check2>
              <Check2 ok={!!checks.fileManager}>{checks.fileManager ? `${checks.fileManager} détecté` : 'Aucun gestionnaire de fichiers connu détecté'}</Check2>
              <Check2 ok={checks.trayHost}>{checks.trayHost ? 'Indicateur de barre système disponible (AppIndicator)' : 'Pas d\'indicateur de barre système : la fenêtre « Activité » s\'ouvrira au démarrage'}</Check2>
            </>
          )}
        </div>
      )}
      <div className="wiz-foot"><Button variant="secondary" label="Retour" onClick={onBack} /><Button label="Continuer" onClick={onNext} data-testid="location-continue" /></div>
    </section>
  );
}
