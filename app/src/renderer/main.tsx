// Renderer entry: one page for every window, the view comes from ?view= (set by the main process).
import React from 'react';
import { createRoot } from 'react-dom/client';
// cozy-ui: base styles and theme variables (read at runtime by its MUI theme), then component styles.
import 'cozy-ui/dist/cozy-ui.min.css';
import 'cozy-ui/transpiled/react/stylesheet.css';
import '@linagora/twake-css/dist/vars.css';
import '@linagora/twake-css/dist/utils.css';
import './styles.css';
import './launcher.css';
import CozyTheme from 'cozy-ui/transpiled/react/providers/CozyTheme';
import Spinner from 'cozy-ui/transpiled/react/Spinner';
import { I18n } from 'twake-i18n';
import { BreakpointsProvider } from 'cozy-ui/transpiled/react/providers/Breakpoints';
import { useUiState, twake } from './hooks';
import { Panel } from './views/Panel';
import { Wizard } from './views/Wizard';
import { Preferences } from './views/Preferences';
import { ConflictView } from './views/Conflict';
import { Launcher } from './views/Launcher';

function App() {
  const state = useUiState();
  if (!state) return <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}><Spinner size="xlarge" /></div>;
  switch (twake().view) {
    case 'main': return <Panel state={state} mode="main" />;
    case 'wizard': return <Wizard state={state} />;
    case 'panel': return <Panel state={state} mode="panel" />;
    case 'activity': return <Panel state={state} mode="activity" />;
    case 'preferences': return <Preferences state={state} />;
    case 'conflict': return <ConflictView state={state} />;
    case 'launcher': return <Launcher state={state} />;
  }
}

const TITLES = { main: 'Twake Desktop NG', wizard: 'Bienvenue dans Twake Desktop NG', panel: 'Twake Desktop NG', activity: 'Activité — Twake Desktop NG', preferences: 'Préférences — Twake Desktop NG', conflict: 'Résoudre un conflit — Twake Desktop NG', launcher: 'Lanceur — Twake Desktop NG' };
document.title = TITLES[twake().view];
if (twake().view === 'launcher') document.documentElement.classList.add('launcher-page');
document.documentElement.dataset.os = navigator.platform.startsWith('Win') ? 'win' : navigator.platform.startsWith('Mac') ? 'mac' : 'linux';
createRoot(document.getElementById('root')!).render(
  // The app's own texts are French literals (see app/README.md); I18n is required by some cozy-ui
  // components, which bring their own French locales.
  <I18n lang="fr" dictRequire={() => ({})} polyglot={undefined} context={undefined}>
    <BreakpointsProvider><CozyTheme type="light"><App /></CozyTheme></BreakpointsProvider>
  </I18n>,
);
