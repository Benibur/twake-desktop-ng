// Launcher of the Twake applications of the connected space (main window): one tile per installed web app
// (GET /apps/ in the main process), each opened in its own window (lot 8, ADR 018, src/apps).
import React, { useEffect, useState } from 'react';
import Spinner from 'cozy-ui/transpiled/react/Spinner';
import type { AppsList } from '../shared/ipc';
import { twake } from './hooks';

export function AppsLauncher({ connectedTo }: { connectedTo?: string }) {
  const [list, setList] = useState<AppsList | null>(null);
  useEffect(() => { let alive = true; void twake().apps().then(l => { if (alive) setList(l); }); return () => { alive = false; }; }, [connectedTo]);
  return (
    <div className="apps" data-testid="apps-launcher">
      <div className="sect-h">Applications Twake</div>
      {!list ? <div className="apps-empty"><Spinner size="medium" /></div>
        : list.apps.length === 0 ? (
          <div className="apps-empty small muted" data-testid="apps-empty">
            {list.error ? `Liste des applications indisponible (${list.error}).` : 'Aucune application.'}{' '}
            <button className="link" onClick={() => void twake().action({ type: 'apps' })}>Ouvrir Twake web</button>
          </div>
        ) : (
          <div className="apps-grid">
            {list.apps.map(a => (
              <button key={a.slug} className="app-tile" title={a.url} onClick={() => void twake().action({ type: 'open-app', slug: a.slug })} data-testid={`app-${a.slug}`}>
                {a.icon ? <img src={a.icon} alt="" width={40} height={40} /> : <span className="app-letter">{a.name.charAt(0).toUpperCase()}</span>}
                <span className="app-name">{a.name}</span>
              </button>
            ))}
          </div>
        )}
    </div>
  );
}
