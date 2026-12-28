// First-run wizard: address of the Twake space -> OAuth authorization (embedded view) -> location
// -> offline choices -> done. Texts from maquette/connexion.html.
// `?mode=reauth` (window argument): new authorization of the connected device with the full scope, for the automatic
// sign-in of the Twake applications (ADR 025); the sync goes on meanwhile.
// `?mode=add` (« Ajouter un compte Twake… », ADR 034 Q5): another account, without the system checks; its step
// « Libellé et dossier » names the account and proposes its own folder.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, Lock, Check, WarningCircle, CheckCircle, Warning } from '@linagora/twake-icons';
import Button from 'cozy-ui/transpiled/react/Buttons';
import TextField from 'cozy-ui/transpiled/react/TextField';
import Switch from 'cozy-ui/transpiled/react/Switch';
import LinearProgress from 'cozy-ui/transpiled/react/LinearProgress';
import Spinner from 'cozy-ui/transpiled/react/Spinner';
import type { Account, DiskInfo, SystemChecks, UiState, WizardAccount, WizardStage } from '../../shared/ipc';
import type { TreeNode } from '../../service/contract';
import { formatBytes, roomWarning } from '../../shared/present';
import { FolderTree } from '../FolderTree';
import { Logo, Wordmark } from '../components';
import { LABELS } from '../../shared/trayMenu';
import { twake } from '../hooks';

const STEPS = ['Votre compte', 'Autorisation', 'Emplacement', 'Hors ligne', 'C\'est prêt'];
const ADD_STEPS = ['Adresse', 'Autorisation', 'Libellé et dossier', 'Hors ligne', 'C\'est prêt'];
const TEST_ACCOUNTS = ['alice', 'bob', 'claire', 'ui', 'perso', 'pro'].map(n => `${n}.cozy.tdesk.dev.sonadresse.com`);
/** The folder proposed for a label (accounts.ts `defaultMountPoint`, not the first account). */
const folderFor = (base: string, label: string) => `${base}/Twake Drive - ${label.replace(/[/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || 'Twake'}`;

export function Wizard({ state }: { state: UiState }) {
  if (state.args.mode === 'reauth' && state.config.account) return <Reauthorize state={state} />;
  return <FirstRun key={state.args.mode ?? 'first'} state={state} add={state.args.mode === 'add'} />;
}

/** Re-authorization from Preferences › Compte (or the offer at the first application window): only the authorization
 *  step, on the connected space, then a confirmation. */
function Reauthorize({ state }: { state: UiState }) {
  const acc = state.config.account!;
  const [done, setDone] = useState(false);
  return (
    <div className="wiz" data-testid="view-wizard" data-mode="reauth" data-step={done ? 2 : 1}>
      <aside className="wiz-side">
        <Wordmark size={30} />
        {['Autorisation', 'C\'est prêt'].map((s, i) => (
          <div key={s} className={`wiz-step${(done ? 1 : 0) === i ? ' cur' : ''}${done && i === 0 ? ' done' : ''}`}><i>{done && i === 0 ? <Icon icon={Check} size={10} /> : i + 1}</i>{s}</div>
        ))}
        <div style={{ marginTop: 'auto', fontSize: 11.5, opacity: 0.75 }}>Version {state.appVersion}</div>
      </aside>
      {!done ? (
        <AuthStep instance={{ url: acc.url, name: acc.name }} hostname={state.hostname} reauth
          onBack={() => { void twake().wizard.cancelAuth(); void twake().action({ type: 'close' }); }} onDone={() => setDone(true)} />
      ) : (
        <section className="wiz-main" style={{ alignItems: 'center', textAlign: 'center', justifyContent: 'center' }} data-testid="reauth-done">
          <span className="done-ico"><Icon icon={Check} size={34} /></span>
          <h2>Vos applications Twake s'ouvrent sans reconnexion</h2>
          <p className="muted" style={{ maxWidth: 440 }}>Twake Desktop NG ouvre désormais vos applications Twake déjà connectées, dans ses fenêtres et dans votre navigateur. La synchronisation n'a pas été interrompue.</p>
          <Button label="Fermer" onClick={() => void twake().action({ type: 'close' })} data-testid="reauth-close" />
        </section>
      )}
    </div>
  );
}

function FirstRun({ state, add }: { state: UiState; add: boolean }) {
  // Added account: the window's account is the primary one until the authorization is done.
  const known = add ? null : state.config.account;
  const [step, setStep] = useState(known ? 3 : 1);
  const [address, setAddress] = useState(known?.url.replace(/^https:\/\//, '') ?? '');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [instance, setInstance] = useState<{ url: string; name?: string } | null>(known ? { url: known.url, name: known.name } : null);
  const [account, setAccount] = useState<Account | null>(known);
  const [setup, setSetup] = useState<WizardAccount | null>(null);
  const [label, setLabel] = useState('');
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
  const [disk, setDisk] = useState<DiskInfo | null>(null);
  useEffect(() => { if (step === 4) void twake().diskInfo().then(setDisk); }, [step]);
  const room = roomWarning(mode === 'keep_all' ? allSize : total, disk);

  // Added account: its proposed label and folder, once authorized.
  useEffect(() => {
    if (!add || !account) return;
    void twake().wizard.account().then(a => {
      if (!a) return;
      setSetup(a); setLabel(a.proposedLabel);
      setMountPoint(a.mountPoint);
    });
  }, [add, account?.url]);
  const changeLabel = (v: string) => {
    if (setup) {
      const base = setup.mountPoint.slice(0, setup.mountPoint.lastIndexOf('/'));
      if (mountPoint === folderFor(base, label) || mountPoint === setup.mountPoint) setMountPoint(folderFor(base, v));
    }
    setLabel(v);
  };

  const startService = async () => {
    const r = await twake().wizard.startService(mountPoint, add ? label : undefined);
    setServiceError(r.ok ? null : r.error ?? 'erreur inconnue');
    return r;
  };
  // macOS lists the extension of the Finder in System Settings once the service has asked for the folder: it starts
  // with the step where the user allows it.
  useEffect(() => { if (step === 3 && !add && state.platform === 'darwin') void startService(); }, [step]);
  const toAllow = state.status?.folder?.enabled === false; // macOS only: the folder is not in the Finder yet

  const finish = async () => {
    setFinishing(true);
    await twake().wizard.finish({ mountPoint, offlineMode: mode, pinned: [...selected], launchAtLogin: launch });
    setFinishing(false);
    setStep(5);
  };

  return (
    <div className="wiz" data-testid="view-wizard" data-step={step} data-mode={add ? 'add' : 'first'}>
      <aside className="wiz-side">
        <Wordmark size={30} />
        {(add ? ADD_STEPS : STEPS).map((s, i) => {
          const k = i + 1;
          return <div key={s} className={`wiz-step${k === step ? ' cur' : ''}${k < step ? ' done' : ''}`}><i>{k < step ? <Icon icon={Check} size={10} /> : k}</i>{s}</div>;
        })}
        <div style={{ marginTop: 'auto', fontSize: 11.5, opacity: 0.75 }}>Version {state.appVersion}</div>
      </aside>

      {step === 1 && (
        <section className="wiz-main">
          <h2>{add ? 'Ajouter un compte Twake' : 'Connectez votre compte Twake'}</h2>
          <p className="muted">{add
            ? 'Un autre espace Twake (personnel, professionnel…) : il aura son propre dossier, sa synchronisation et ses applications. Vos autres comptes continuent pendant ce temps.'
            : `Retrouvez votre Twake Drive dans ${state.platform === 'darwin' ? 'le Finder' : 'l\'explorateur de fichiers'}, même hors ligne, et vos applications Twake dans des fenêtres dédiées.`}</p>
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
            {add
              ? <Button variant="secondary" label="Annuler" onClick={() => void twake().action({ type: 'close' })} style={{ marginRight: 'auto' }} />
              : <Button variant="text" label="Je n'ai pas de compte Twake" onClick={() => void twake().action({ type: 'open-url', url: 'https://twake.app' })} style={{ marginRight: 'auto' }} />}
            <Button label="Continuer" onClick={() => void submitAddress()} busy={checking} disabled={!address.trim() || checking} data-testid="address-continue" />
          </div>
        </section>
      )}

      {step === 2 && instance && <AuthStep instance={instance} hostname={state.hostname} onBack={() => { void twake().wizard.cancelAuth(); setStep(1); }} onDone={a => { setAccount(a); setStep(3); }} />}

      {step === 3 && <LocationStep state={state} mountPoint={mountPoint} setMountPoint={setMountPoint} onBack={add ? undefined : () => setStep(account ? 1 : 2)}
        label={add ? { value: label, onChange: changeLabel, others: setup?.others ?? [] } : undefined} error={serviceError} onNext={async () => {
          // The sync service starts now on this mount point: the next step lists its tree.
          const r = await startService();
          // A folder already used by another account, or a label on macOS: chosen again here.
          if (!r.ok && /^Ce (dossier|libellé)/.test(r.error ?? '')) return;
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
            <div><b>Tout garder hors ligne</b><span className="small muted">Télécharge tout le Drive{allSize ? ` (${formatBytes(allSize)})` : ''}.{disk?.total ? ` Espace libre sur ce disque : ${formatBytes(disk.free)}.` : ''}</span></div>
          </div>
          {mode === 'on_demand' && (
            <div>
              <div className="row" style={{ marginBottom: 6 }}><b className="small">Dossiers à précharger (facultatif)</b><span className="small muted grow" style={{ textAlign: 'right' }}>Toujours disponibles, même hors ligne</span></div>
              <FolderTree selected={selected} onLoaded={setRoots} onToggle={(n, v) => { setSizes(z => ({ ...z, [n.path]: n.size ?? 0 })); setSelected(s => { const c = new Set(s); if (v) c.add(n.path); else c.delete(n.path); return c; }); }} />
              <div className="small muted" style={{ marginTop: 6 }}>À précharger : <b data-testid="prefetch-total">{formatBytes(total)}</b> · modifiable à tout moment dans les Préférences.</div>
            </div>
          )}
          {room && <div className="notice err" data-testid="room-warning">{room}</div>}
          <div className="wiz-foot">
            <Button variant="secondary" label="Retour" onClick={() => setStep(3)} />
            <Button label="Terminer" onClick={() => void finish()} busy={finishing} data-testid="finish" />
          </div>
        </section>
      )}

      {step === 5 && (
        <section className="wiz-main" style={{ alignItems: 'center', textAlign: 'center', justifyContent: 'center' }} data-testid="wizard-done">
          <span className="done-ico"><Icon icon={Check} size={34} /></span>
          <h2>{toAllow ? 'Votre Drive est presque prêt' : add && label ? `Le Drive « ${label} » est prêt` : 'Votre Drive est prêt'}</h2>
          <p className="muted" style={{ maxWidth: 440 }}>
            {state.status?.items ? `L'arborescence est synchronisée (${state.status.items.toLocaleString('fr-FR')} éléments). ` : 'L\'arborescence est synchronisée. '}
            {selected.size && mode === 'on_demand' ? `Le préchargement de ${[...selected].map(p => `« ${p.split('/').pop()} »`).join(' et ')} continue en arrière-plan.` : mode === 'keep_all' ? 'Le téléchargement de tout le Drive continue en arrière-plan.' : ''}
          </p>
          {state.status?.state === 'syncing' && <div style={{ width: 320 }}><LinearProgress /></div>}
          {toAllow && <p className="row" data-testid="finder-to-allow"><span className="st-pending"><Icon icon={Warning} size={16} /></span>Pour le voir dans le Finder, activez l'extension « Twake Drive » dans les Réglages Système.</p>}
          <div className="card small" style={{ textAlign: 'left', maxWidth: 460, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <Logo size={28} kind="sync" />
            <span>Twake Desktop NG reste actif dans {state.platform === 'win32' ? 'la zone de notification (en bas à droite)' : state.platform === 'darwin' ? 'la barre des menus (en haut à droite)' : 'la barre supérieure (en haut à droite)'} : cliquez sur son icône puis « {LABELS.main} » pour retrouver l'activité, les applications Twake et les préférences.</span>
          </div>
          <label className="row small"><Switch checked={launch} onChange={(e: React.ChangeEvent<HTMLInputElement>) => { setLaunch(e.target.checked); void twake().setConfig({ launchAtLogin: e.target.checked }); }} />Lancer au démarrage de la session</label>
          <div className="row u-mt-half">
            <Button variant="secondary" label={LABELS.main} onClick={() => { void twake().action({ type: 'open-main' }); void twake().action({ type: 'close' }); }} data-testid="open-main" />
            {toAllow
              ? <Button label="Ouvrir les Réglages Système" onClick={() => void twake().action({ type: 'open-extension-settings' })} />
              : <Button label={state.platform === 'win32' ? 'Ouvrir dans l\'Explorateur' : state.platform === 'darwin' ? 'Ouvrir dans le Finder' : 'Ouvrir dans Fichiers'} onClick={() => { void twake().action({ type: 'open-drive' }); void twake().action({ type: 'close' }); }} />}
          </div>
        </section>
      )}
    </div>
  );
}

function AuthStep({ instance, hostname, onBack, onDone, reauth = false }: { instance: { url: string; name?: string }; hostname: string; onBack: () => void; onDone: (a: Account) => void; reauth?: boolean }) {
  const frame = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState(`${instance.url}/auth/authorize?client_id=…`);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<WizardStage | null>(null);
  const [attempt, setAttempt] = useState(0);
  const bounds = () => {
    const r = frame.current!.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  useEffect(() => twake().wizard.onEvent(ev => {
    if (ev.type === 'auth-url') setUrl(ev.url);
    else if (ev.type === 'auth-stage') setStage(ev.stage);
    else if (ev.type === 'auth-done') onDone(ev.account);
    else if (ev.type === 'auth-error') setError(ev.message);
  }), [onDone]);
  useLayoutEffect(() => {
    setError(null);
    void twake().wizard.startAuth(instance.url, bounds(), reauth);
    const ro = new ResizeObserver(() => void twake().wizard.setAuthBounds(bounds()));
    ro.observe(frame.current!);
    return () => ro.disconnect();
  }, [instance.url, attempt]);
  // The e-mail code hint moves the frame down: the embedded view follows (the observer only sees size changes).
  useLayoutEffect(() => { if (frame.current) void twake().wizard.setAuthBounds(bounds()); }, [stage]);
  // Past the sign-in page, the space says what it asks: our texts leave their place to its pages, the tallest ones.
  const signedIn = stage === 'email-code' || stage === 'consent';
  return (
    <section className="wiz-main" data-testid="auth-step" data-stage={stage ?? ''}>
      <h2>{reauth ? 'Ouvrir vos applications Twake sans vous reconnecter' : 'Autorisez Twake Desktop NG'}</h2>
      {signedIn ? null : reauth
        ? <p className="muted">Autorisez une fois de plus cet appareil sur votre espace Twake : ses applications s'ouvriront ensuite déjà connectées, dans Twake Desktop NG et dans votre navigateur. La synchronisation continue pendant ce temps.</p>
        : <p className="muted">La connexion se fait sur votre espace Twake : l'application ne voit jamais votre mot de passe. L'appareil apparaîtra sous le nom « Twake Desktop NG ({hostname}) ».</p>}
      {stage === 'email-code' && (
        <div className="card small row" style={{ alignItems: 'flex-start' }} data-testid="auth-email-code-hint">
          <Icon icon={Lock} size={14} />
          <span>Saisissez ci-dessous le <b>code à 6 chiffres</b> reçu par e-mail. Demandé une seule fois, il permet d'ouvrir vos applications Twake sans nouvelle connexion.</span>
        </div>
      )}
      <div className="oauth">
        <div className="oauth-bar"><Icon icon={Lock} size={12} /><span data-testid="auth-url">{url}</span></div>
        <div className="oauth-frame" ref={frame}>
          {error
            ? <div className="row" style={{ flexDirection: 'column', gap: 10 }} data-testid="auth-error"><span className="row" style={{ color: 'var(--err)' }}><Icon icon={Warning} size={16} />{error}</span><Button size="small" label="Réessayer" onClick={() => setAttempt(a => a + 1)} /></div>
            : <Spinner size="xlarge" />}
        </div>
      </div>
      {!signedIn && <p className="small muted">Si vous n'êtes pas connecté à votre espace Twake, son écran de connexion (mot de passe, double authentification) s'affiche d'abord dans ce cadre, puis la vérification par un code reçu par e-mail.</p>}
      <div className="wiz-foot"><Button variant="secondary" label="Retour" onClick={onBack} /></div>
    </section>
  );
}

/** macOS: the folder shows in the Finder once the user has allowed the extension « Twake Drive » in System Settings. One
 *  permission for every account. */
function FinderPermission({ state, own }: { state: UiState; own: boolean }) {
  const folders = [state.status?.folder, ...(state.accounts ?? []).map(a => a.status?.folder)].filter(f => !!f);
  const enabled = folders.some(f => f.enabled);
  const listed = folders.some(f => f.path); // in System Settings: not before macOS has taken the folder
  const error = !listed && folders.find(f => f.error)?.error;
  const place = own ? state.status?.folder?.path?.replace(/^\/Users\/[^/]+/, '~') : null;
  return (
    <>
      {!(enabled && !own) && (
        <>
          <div className="sysset" data-testid="finder-extension" data-enabled={enabled}>
            <div className="small muted">Réglages Système › Général › Ouverture et extensions › Extensions</div>
            <div className="row">
              <Logo size={24} /><span className="grow">Twake Drive</span>
              {/* A picture of the one in System Settings: in its colours, out of reach. */}
              <Switch checked={enabled} color="primary" style={{ pointerEvents: 'none' }} inputProps={{ 'aria-label': 'Extension Twake Drive', 'aria-disabled': true, tabIndex: -1 }} />
            </div>
          </div>
          <div className="row">
            <Button variant="secondary" label="Ouvrir les Réglages Système" disabled={!listed} onClick={() => void twake().action({ type: 'open-extension-settings' })} data-testid="open-extension-settings" />
            {enabled ? <span className="pill ok"><Icon icon={Check} size={10} />Extension activée</span>
              : listed ? <span className="pill warn">À activer</span>
                : <span className="small muted">Préparation de votre Drive…</span>}
          </div>
          {error && <div className="small row" style={{ color: 'var(--err)' }} data-testid="finder-error"><Icon icon={WarningCircle} size={14} />macOS n'a pas encore accepté le dossier, nouvel essai en cours ({error})</div>}
        </>
      )}
      <div className="small muted">L'emplacement{place && <> (<span className="path">{place}</span>)</>} est imposé par macOS et ne peut pas être modifié.</div>
    </>
  );
}

function LocationStep({ state, mountPoint, setMountPoint, onBack, onNext, label, error }: {
  state: UiState; mountPoint: string; setMountPoint: (s: string) => void; onBack?: () => void; onNext: () => void;
  /** Added account: its label (Q3), the other accounts shown for reference. */
  label?: { value: string; onChange: (v: string) => void; others: { label: string; url: string }[] };
  error?: string | null;
}) {
  const platform = state.platform;
  const [checks, setChecks] = useState<SystemChecks | null>(null);
  useEffect(() => { if (!label) void twake().wizard.systemChecks().then(setChecks); }, []);
  const choose = async () => { const p = await twake().wizard.chooseFolder(mountPoint); if (p) setMountPoint(p); };
  const Check2 = ({ ok, children }: { ok: boolean; children: React.ReactNode }) => (
    <div className="row" data-ok={ok}><span className={ok ? 'st-ok' : 'st-pending'}><Icon icon={ok ? CheckCircle : Warning} size={16} /></span>{children}</div>
  );
  return (
    <section className="wiz-main" data-testid="location-step">
      <h2>{label ? 'Libellé et dossier de ce compte' : 'Où trouver votre Drive'}</h2>
      {label && (
        <div>
          <label className="field-label">Libellé</label>
          <input className="text-input" style={{ width: 240 }} maxLength={40} value={label.value} onChange={e => label.onChange(e.target.value)} data-testid="account-label" />
          <div className="small muted u-mt-half">Il distingue ce compte dans le menu, les fenêtres et les notifications{label.others.length ? ` (déjà sur cet ordinateur : ${label.others.map(o => `« ${o.label} »`).join(', ')})` : ''}.</div>
        </div>
      )}
      {platform === 'darwin' ? (
        <>
          <p>Votre Drive apparaîtra dans la barre latérale du Finder, sous <b>Emplacements</b>{label ? <>, avec le nom « Twake Drive - {label.value.trim()} »</> : '. macOS demande d\'abord d\'activer l\'extension « Twake Drive »'}.</p>
          <FinderPermission state={state} own={!label} />
        </>
      ) : (
        <>
          <p>{platform === 'win32' ? 'Votre Drive apparaîtra dans le volet de navigation de l\'Explorateur, comme OneDrive.' : 'Votre Drive sera monté comme un dossier et ajouté aux favoris de votre gestionnaire de fichiers.'}</p>
          <div>
            <label className="field-label">{platform === 'win32' ? 'Dossier local' : 'Point de montage'}</label>
            <div className="row"><input className="text-input grow" value={mountPoint} onChange={e => setMountPoint(e.target.value)} data-testid="mount-point" /><Button variant="secondary" label="Modifier…" onClick={() => void choose()} /></div>
          </div>
        </>
      )}
      {error && <div className="small row" style={{ color: 'var(--err)' }} data-testid="location-error"><Icon icon={WarningCircle} size={14} />{error}</div>}
      {platform === 'linux' && !label && (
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
      <div className="wiz-foot">{onBack && <Button variant="secondary" label="Retour" onClick={onBack} />}<Button label="Continuer" onClick={onNext} disabled={!!label && !label.value.trim()} data-testid="location-continue" /></div>
    </section>
  );
}
