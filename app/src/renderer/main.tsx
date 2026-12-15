// Renderer entry: one page for every window, the view comes from ?view= (set by the main process).
import React from 'react';
import { createRoot } from 'react-dom/client';
import 'cozy-ui/transpiled/react/stylesheet.css';
import '@linagora/twake-css/dist/vars.css';
import '@linagora/twake-css/dist/utils.css';
import './styles.css';
import CozyTheme from 'cozy-ui/transpiled/react/providers/CozyTheme';
import Spinner from 'cozy-ui/transpiled/react/Spinner';
import { useUiState, twake } from './hooks';
import { Panel } from './views/Panel';
import { Wizard } from './views/Wizard';
import { Preferences } from './views/Preferences';
import { ConflictView } from './views/Conflict';

function App() {
  const state = useUiState();
  if (!state) return <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}><Spinner size="xlarge" /></div>;
  switch (twake().view) {
    case 'wizard': return <Wizard state={state} />;
    case 'panel': return <Panel state={state} mode="panel" />;
    case 'activity': return <Panel state={state} mode="activity" />;
    case 'preferences': return <Preferences state={state} />;
    case 'conflict': return <ConflictView state={state} />;
  }
}

document.documentElement.dataset.os = navigator.platform.startsWith('Win') ? 'win' : navigator.platform.startsWith('Mac') ? 'mac' : 'linux';
createRoot(document.getElementById('root')!).render(<CozyTheme variant="normal"><App /></CozyTheme>);
