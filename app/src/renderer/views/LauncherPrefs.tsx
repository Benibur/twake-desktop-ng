// Preferences › Lanceur: the launcher's global shortcut, how it works in this session (Electron globalShortcut, Wayland
// portal, GNOME custom shortcut), conflicts, and the GNOME fallback offered under Wayland (src/main/launcher.ts).
import React, { useEffect, useState } from 'react';
import Button from 'cozy-ui/transpiled/react/Buttons';
import type { LauncherShortcut, UiState } from '../../shared/ipc';
import { acceleratorOf, defaultShortcut, shortcutKeys } from '../../shared/launcher';
import { twake } from '../hooks';

export function LauncherTab({ state }: { state: UiState }) {
  const [st, setSt] = useState<LauncherShortcut | null>(null);
  const [capture, setCapture] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void twake().launcher.shortcut().then(setSt); return twake().launcher.onShortcut(setSt); }, []);
  const p = state.platform;
  const fm = p === 'win32' ? 'l\'Explorateur' : p === 'darwin' ? 'le Finder' : 'Fichiers';
  const apply = async (f: () => Promise<LauncherShortcut>) => { setBusy(true); try { setSt(await f()); } finally { setBusy(false); } };
  const keys = (acc: string | null) => (acc
    ? <span className="sc-keys" data-testid="launcher-keys">{shortcutKeys(acc, p).map((k, i) => <span key={i} className="kbd">{k}</span>)}</span>
    : <span className="muted" data-testid="launcher-keys">aucun</span>);
  const how = !st ? '…'
    : st.method === 'global' ? 'Raccourci global du système.'
    : st.method === 'portal' ? 'Portail « raccourcis globaux » du bureau (Wayland).'
    : st.method === 'gnome' ? 'Raccourci personnalisé de GNOME (Wayland).'
    : 'Aucun moyen automatique dans cette session.';
  const conflicts = Object.entries(st?.gnome?.conflicts ?? {});
  return (
    <>
      <h2>Lanceur</h2>
      <div className="sect" data-testid="launcher-prefs" data-method={st?.method}>
        <div className="srow">
          <div className="lbl">Raccourci du lanceur<small>Ouvre, depuis n'importe quelle application, un champ qui cherche dossiers, fichiers, applications Twake et commandes. {how}</small></div>
          {capture
            ? <div className="sc-capture" tabIndex={0} ref={el => el?.focus()} data-testid="launcher-capture" onBlur={() => setCapture(false)}
                onKeyDown={e => {
                  e.preventDefault();
                  if (e.key === 'Escape') { setCapture(false); return; }
                  const a = acceleratorOf(e.nativeEvent);
                  if (a) { setCapture(false); void apply(() => twake().launcher.setShortcut(a)); }
                }}>Appuyez sur le raccourci…</div>
            : keys(st?.keys ?? null)}
        </div>
        {st?.error && <div className="srow"><div className="notice err grow" data-testid="launcher-shortcut-error">{st.error}</div></div>}
        {st?.note && <div className="srow"><div className="notice grow">{st.note}</div></div>}
        <div className="srow" style={{ flexWrap: 'wrap', gap: 8 }}>
          <Button size="small" variant="secondary" label="Modifier…" disabled={busy} onClick={() => setCapture(true)} data-testid="launcher-change" />
          <Button size="small" variant="secondary" label={`Par défaut (${shortcutKeys(st?.defaultAccelerator ?? defaultShortcut(p), p).join(' ')})`} disabled={busy} onClick={() => void apply(() => twake().launcher.setShortcut(''))} />
          <Button size="small" variant="secondary" label="Ouvrir le lanceur" onClick={() => void twake().action({ type: 'open-launcher' })} data-testid="launcher-try" />
        </div>
      </div>
      {st?.gnome?.available && (
        <div className="sect" data-testid="launcher-gnome">
          <div className="srow">
            <div className="lbl">Raccourci GNOME
              <small>Sous Wayland, une application ne peut pas capter un raccourci elle-même : Twake Desktop NG peut ajouter un raccourci
                personnalisé (Paramètres › Clavier) qui lance « {st.command ?? 'twake-desktop-ng --launcher'} ».
                {conflicts.length > 0 && <> Déjà pris dans GNOME : {conflicts.map(([a, w]) => `${shortcutKeys(a, p).join(' ')} (${w})`).join(', ')}.</>}</small>
            </div>
            {st.gnome.installed
              ? <Button size="small" variant="secondary" label="Retirer" disabled={busy} onClick={() => void apply(() => twake().launcher.gnome(false))} />
              : <Button size="small" label={st.gnome.free ? `Créer (${shortcutKeys(st.gnome.free, p).join(' ')})` : 'Créer'} disabled={busy || !st.gnome.free}
                  onClick={() => void apply(() => twake().launcher.gnome(true))} data-testid="launcher-gnome-create" />}
          </div>
        </div>
      )}
      {st?.method === 'none' && st.command && (
        <div className="card small" data-testid="launcher-manual">Associez cette commande à un raccourci dans les réglages du clavier de votre bureau : <span className="path">{st.command}</span></div>
      )}
      <div className="card small" style={{ background: 'var(--bg)', border: 0 }}>
        Dans le lanceur : <b>/</b> parcourt les dossiers, <b>&gt;</b> liste applications et commandes ; ↵ ouvre, Ctrl ↵ affiche dans {fm},
        Ctrl D garde hors ligne, Échap ferme. L'historique de ce que vous ouvrez (pour classer les résultats) reste sur cet ordinateur.
      </div>
    </>
  );
}
