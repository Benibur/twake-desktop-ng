/* Twake Desktop NG — mockup shared behaviour: nav, OS switcher, icons, desktop chrome. */
(function () {
  const PAGES = [
    ['index.html', 'Sommaire'],
    ['connexion.html', '1 · Connexion'],
    ['explorateur.html', '2 · Explorateur'],
    ['barre-systeme.html', '3 · Barre système'],
    ['preferences.html', '4 · Préférences'],
    ['conflit.html', '5 · Conflit'],
    ['onlyoffice.html', '6 · OnlyOffice'],
    ['applications.html', '7 · Applications'],
    ['accueil.html', '8 · Accueil (pistes)'],
    ['accueil-agents.html', '8b · Accueil agents'],
    ['assistant-ia.html', '9 · Assistant IA (pistes)'],
    ['lanceur.html', '10 · Lanceur'],
    ['multi-compte.html', '11 · Plusieurs comptes'],
  ];
  const OSES = [['win', 'Windows'], ['mac', 'macOS'], ['linux', 'Linux']];

  // ---- OS state (persisted, overridable with ?os=win|mac|linux) ----
  const qs = new URLSearchParams(location.search).get('os');
  let os = qs || localStorage.getItem('mk-os') || 'win';
  if (!OSES.some(o => o[0] === os)) os = 'win';
  document.documentElement.dataset.os = os;

  function setOS(v) {
    os = v;
    localStorage.setItem('mk-os', v);
    document.documentElement.dataset.os = v;
    document.querySelectorAll('.mk-os button').forEach(b => b.classList.toggle('on', b.dataset.os === v));
    document.dispatchEvent(new CustomEvent('oschange', { detail: v }));
  }
  window.MK = { setOS, get os() { return os; } };

  // ---- Icon sprite ----
  const SPRITE = `
<svg xmlns="http://www.w3.org/2000/svg" style="display:none">
 <symbol id="i-logo" viewBox="0 0 24 24"><path fill="currentColor" d="M18.5 10.2A6.5 6.5 0 0 0 6.1 8.6 4.8 4.8 0 0 0 6.5 18.2h11.6a4 4 0 0 0 .4-8Z"/><path fill="#1a5fc4" d="M9 11.2h6v1.6h-2.2V17h-1.6v-4.2H9z" opacity=".9"/></symbol>
 <symbol id="i-logo-mono" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M18.3 10.4A6.2 6.2 0 0 0 6.4 8.9a4.5 4.5 0 0 0 .3 9h11.4a3.8 3.8 0 0 0 .2-7.5Z"/><path fill="currentColor" d="M9.3 11.3h5.4v1.5h-1.9v3.9h-1.6v-3.9H9.3z"/></symbol>
 <symbol id="i-cloud" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" d="M12.2 7a4.3 4.3 0 0 0-8.2-1A3.2 3.2 0 0 0 4.3 12.4h7.7a2.7 2.7 0 0 0 .2-5.4Z"/></symbol>
 <symbol id="i-offline" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="m4.8 8.2 2.2 2.2 4.3-4.5" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-cached" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="m5.2 8.2 1.9 1.9 3.8-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-pending" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M8 11.8V4.6M5 7.4l3-3 3 3" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-conflict" viewBox="0 0 16 16"><path fill="currentColor" d="M7.1 1.6a1 1 0 0 1 1.8 0l6.4 11.8a1 1 0 0 1-.9 1.5H1.6a1 1 0 0 1-.9-1.5Z"/><path d="M8 5.6v4M8 11.8v.2" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/></symbol>
 <symbol id="i-sync" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M13 6.2A5.2 5.2 0 0 0 3.4 5M3 9.8A5.2 5.2 0 0 0 12.6 11M3.2 2.4V5.2H6M12.8 13.6v-2.8H10"/></symbol>
 <symbol id="i-error" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5.5 5.5l5 5m0-5-5 5" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/></symbol>
 <symbol id="i-folder" viewBox="0 0 22 20"><path fill="currentColor" d="M1 4a2 2 0 0 1 2-2h5l2 2.2h9a2 2 0 0 1 2 2V16a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2Z"/><path fill="#fff" opacity=".25" d="M1 7h20v1H1z"/></symbol>
 <symbol id="i-gear" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.3" d="M6.9 1.5h2.2l.4 1.8 1.2.6 1.6-1 1.6 1.6-1 1.6.6 1.2 1.8.4v2.2l-1.8.4-.6 1.2 1 1.6-1.6 1.6-1.6-1-1.2.6-.4 1.8H6.9l-.4-1.8-1.2-.6-1.6 1-1.6-1.6 1-1.6-.6-1.2-1.8-.4V6.9l1.8-.4.6-1.2-1-1.6 1.6-1.6 1.6 1 1.2-.6Z"/><circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.3"/></symbol>
 <symbol id="i-apps" viewBox="0 0 16 16"><g fill="currentColor"><rect x="1.5" y="1.5" width="3.4" height="3.4" rx=".8"/><rect x="6.3" y="1.5" width="3.4" height="3.4" rx=".8"/><rect x="11.1" y="1.5" width="3.4" height="3.4" rx=".8"/><rect x="1.5" y="6.3" width="3.4" height="3.4" rx=".8"/><rect x="6.3" y="6.3" width="3.4" height="3.4" rx=".8"/><rect x="11.1" y="6.3" width="3.4" height="3.4" rx=".8"/><rect x="1.5" y="11.1" width="3.4" height="3.4" rx=".8"/><rect x="6.3" y="11.1" width="3.4" height="3.4" rx=".8"/><rect x="11.1" y="11.1" width="3.4" height="3.4" rx=".8"/></g></symbol>
 <symbol id="i-pause" viewBox="0 0 16 16"><path d="M5.5 3v10M10.5 3v10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></symbol>
 <symbol id="i-play" viewBox="0 0 16 16"><path d="M4.5 2.8v10.4L13 8Z" fill="currentColor"/></symbol>
 <symbol id="i-open" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.3" d="M1.7 4a1 1 0 0 1 1-1h3.6l1.5 1.6h5.5a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1H2.7a1 1 0 0 1-1-1Z"/></symbol>
 <symbol id="i-globe" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="6.3"/><path d="M1.7 8h12.6M8 1.7c-2.2 2.4-2.2 10.2 0 12.6M8 1.7c2.2 2.4 2.2 10.2 0 12.6"/></g></symbol>
 <symbol id="i-home" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" d="M2 7.2 8 2.2l6 5M3.6 6v7.3h3.2V9.6h2.4v3.7h3.2V6"/></symbol>
 <symbol id="i-search" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.6"/><path d="m10.4 10.4 3.8 3.8" stroke-linecap="round"/></g></symbol>
 <symbol id="i-wifi" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1.5 6a9.5 9.5 0 0 1 13 0M3.8 8.6a6.2 6.2 0 0 1 8.4 0M6 11.1a3 3 0 0 1 4 0"/></g><circle cx="8" cy="13.2" r="1" fill="currentColor"/></symbol>
 <symbol id="i-wifi-off" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1.5 6a9.5 9.5 0 0 1 13 0M3.8 8.6a6.2 6.2 0 0 1 8.4 0M6 11.1a3 3 0 0 1 4 0" opacity=".35"/><path d="m2 2 12 12"/></g><circle cx="8" cy="13.2" r="1" fill="currentColor" opacity=".35"/></symbol>
 <symbol id="i-volume" viewBox="0 0 16 16"><path fill="currentColor" d="M2 6h2.5L8 3v10L4.5 10H2z"/><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.3 3.8a6 6 0 0 1 0 8.4"/></symbol>
 <symbol id="i-battery" viewBox="0 0 16 16"><rect x="1" y="4.5" width="12.5" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="2.5" y="6" width="7.5" height="4" rx=".6" fill="currentColor"/><rect x="14" y="6.5" width="1.3" height="3" rx=".5" fill="currentColor"/></symbol>
 <symbol id="i-power" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M8 1.8v5.4M4.4 4a5.4 5.4 0 1 0 7.2 0"/></symbol>
 <symbol id="i-check" viewBox="0 0 16 16"><path d="m3.2 8.4 3 3 6.6-6.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-x" viewBox="0 0 16 16"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></symbol>
 <symbol id="i-chev" viewBox="0 0 16 16"><path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-chev-d" viewBox="0 0 16 16"><path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-back" viewBox="0 0 16 16"><path d="M13 8H3.5M7.5 3.5 3 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-fwd" viewBox="0 0 16 16"><path d="M3 8h9.5M8.5 3.5 13 8l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-up" viewBox="0 0 16 16"><path d="M8 13V3.5M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-refresh" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M13.2 8a5.2 5.2 0 1 1-1.6-3.8M13.4 2.4v3.2h-3.2"/></symbol>
 <symbol id="i-info" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 7.2v4M8 4.8v.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></symbol>
 <symbol id="i-history" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M2.6 8a5.4 5.4 0 1 0 1.6-3.8M2.4 2.2v2.6H5M8 5v3.2l2.2 1.4"/></symbol>
 <symbol id="i-share" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="12" cy="3.6" r="2"/><circle cx="4" cy="8" r="2"/><circle cx="12" cy="12.4" r="2"/><path d="m5.8 7 4.4-2.4M5.8 9l4.4 2.4"/></g></symbol>
 <symbol id="i-users" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="6" cy="5.5" r="2.5"/><path d="M1.5 13.5c.4-2.6 2.2-4 4.5-4s4.1 1.4 4.5 4"/><path d="M10.5 3.2a2.4 2.4 0 0 1 0 4.6M12 9.7c1.4.5 2.3 1.8 2.5 3.8"/></g></symbol>
 <symbol id="i-download" viewBox="0 0 16 16"><path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></symbol>
 <symbol id="i-pin" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M5.8 1.8h4.4l-.5 4 2.6 2.6v1.2H3.7V8.4l2.6-2.6ZM8 9.6v4.6"/></symbol>
 <symbol id="i-trash" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.6 6.5v4.5M9.4 6.5v4.5"/></symbol>
 <symbol id="i-disk" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="3.5" width="13" height="9" rx="1.5"/><path d="M1.5 9h13"/></g><circle cx="12" cy="10.8" r=".8" fill="currentColor"/></symbol>
 <symbol id="i-bell" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M4 11V7a4 4 0 0 1 8 0v4l1.3 1.5H2.7ZM6.5 14h3"/></symbol>
 <symbol id="i-user" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="5.5" r="3"/><path d="M2.5 14.2c.6-3 2.8-4.6 5.5-4.6s4.9 1.6 5.5 4.6"/></g></symbol>
 <symbol id="i-lock" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.3 7V5a2.7 2.7 0 0 1 5.4 0v2"/></g></symbol>
 <symbol id="i-bug" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><rect x="4.5" y="5" width="7" height="8.5" rx="3.5"/><path d="M6 5a2 2 0 0 1 4 0M1.8 8.5h2.7M11.5 8.5h2.7M2.5 4.5l2 1.5M13.5 4.5l-2 1.5M2.5 13l2-1.5M13.5 13l-2-1.5M8 7.5v6"/></g></symbol>
 <symbol id="i-compare" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="2.5" width="5.5" height="11" rx="1"/><rect x="9" y="2.5" width="5.5" height="11" rx="1"/></g></symbol>
 <symbol id="i-edit" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M10.8 2.6 13.4 5.2 6 12.6l-3.2.6.6-3.2Z"/></symbol>
 <symbol id="i-plus" viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></symbol>
 <symbol id="i-more" viewBox="0 0 16 16"><g fill="currentColor"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></g></symbol>
 <symbol id="i-windows" viewBox="0 0 16 16"><g fill="#4cc2ff"><rect x="1.5" y="1.5" width="6.2" height="6.2" rx=".6"/><rect x="8.3" y="1.5" width="6.2" height="6.2" rx=".6"/><rect x="1.5" y="8.3" width="6.2" height="6.2" rx=".6"/><rect x="8.3" y="8.3" width="6.2" height="6.2" rx=".6"/></g></symbol>
 <symbol id="i-explorer" viewBox="0 0 22 20"><path fill="#f7c948" d="M1 4a2 2 0 0 1 2-2h5l2 2.2h9a2 2 0 0 1 2 2V16a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2Z"/><path fill="#e0a82e" d="M1 7.5h20V16a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2Z"/></symbol>
 <symbol id="i-finder" viewBox="0 0 16 16"><rect width="16" height="16" rx="3.5" fill="#3d9bf5"/><path d="M8 0h4.5A3.5 3.5 0 0 1 16 3.5v9a3.5 3.5 0 0 1-3.5 3.5H8Z" fill="#e8f3ff"/><path d="M8 0c-1 4-1.3 8-.2 16" stroke="#123" stroke-width=".7" fill="none"/><circle cx="4.5" cy="6" r=".8" fill="#123"/><circle cx="11.5" cy="6" r=".8" fill="#123"/><path d="M4 11c2.5 1.6 5.5 1.6 8 0" stroke="#123" stroke-width=".8" fill="none" stroke-linecap="round"/></symbol>
 <symbol id="i-nautilus" viewBox="0 0 16 16"><rect x="1" y="2" width="14" height="12" rx="2.5" fill="#62a0ea"/><rect x="1" y="5" width="14" height="9" rx="2" fill="#a4c8f4"/><rect x="5.5" y="7.5" width="5" height="1.4" rx=".7" fill="#1c71d8"/></symbol>
 <symbol id="i-mail" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="1.8" y="3.3" width="12.4" height="9.4" rx="1.5"/><path d="m2.3 4.2 5.7 4.6 5.7-4.6"/></g></symbol>
 <symbol id="i-cal" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="3" width="12" height="11" rx="1.6"/><path d="M2 6.6h12M5.3 1.6v2.8M10.7 1.6v2.8" stroke-linecap="round"/></g><rect x="4.4" y="8.6" width="2.4" height="2.2" rx=".4" fill="currentColor"/></symbol>
 <symbol id="i-chat" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M2.2 3.8a1.6 1.6 0 0 1 1.6-1.6h8.4a1.6 1.6 0 0 1 1.6 1.6v5.6a1.6 1.6 0 0 1-1.6 1.6H7l-3.2 2.8V11h0a1.6 1.6 0 0 1-1.6-1.6Z"/></symbol>
 <symbol id="i-sparkle" viewBox="0 0 16 16"><path fill="currentColor" d="M6.5 1.5 7.7 5a2 2 0 0 0 1.3 1.3l3.5 1.2-3.5 1.2a2 2 0 0 0-1.3 1.3L6.5 13.5 5.3 10a2 2 0 0 0-1.3-1.3L.5 7.5 4 6.3A2 2 0 0 0 5.3 5Z"/><path fill="currentColor" d="m12.5 9.5.6 1.6a1 1 0 0 0 .6.6l1.6.6-1.6.6a1 1 0 0 0-.6.6l-.6 1.6-.6-1.6a1 1 0 0 0-.6-.6l-1.6-.6 1.6-.6a1 1 0 0 0 .6-.6Z" opacity=".75"/></symbol>
 <symbol id="i-send" viewBox="0 0 16 16"><path fill="currentColor" d="M1.6 2.2a.6.6 0 0 1 .8-.7l12 5.9a.7.7 0 0 1 0 1.2l-12 5.9a.6.6 0 0 1-.8-.7L3 8.6l6-.6-6-.6Z"/></symbol>
 <symbol id="i-mic" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><rect x="5.6" y="1.6" width="4.8" height="8" rx="2.4"/><path d="M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.2"/></g></symbol>
 <symbol id="i-cursor" viewBox="0 0 16 16"><path fill="currentColor" stroke="#fff" stroke-width="1" stroke-linejoin="round" d="M2.5 1.5 13 7.2l-4.6 1.2L6.2 13Z"/></symbol>
 <symbol id="i-undo" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M5 3.2 2 6.2l3 3M2.4 6.2h7.1a4 4 0 0 1 0 8H6.5"/></symbol>
 <symbol id="i-shield" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M8 1.6 13.2 3.5v4c0 3.2-2.2 5.7-5.2 6.9-3-1.2-5.2-3.7-5.2-6.9v-4Z"/></symbol>
 <symbol id="i-video" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="1.5" y="4" width="9" height="8" rx="1.5"/><path d="m10.5 7 4-2.2v6.4l-4-2.2"/></g></symbol>
 <symbol id="i-image" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="1.8" y="2.5" width="12.4" height="11" rx="1.5"/><path d="m2.5 12 3.8-4 3 3 1.8-1.8 2.4 2.6"/></g><circle cx="10.8" cy="5.8" r="1.2" fill="currentColor"/></symbol>
 <symbol id="i-eye" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1.2 8s2.5-4.8 6.8-4.8S14.8 8 14.8 8s-2.5 4.8-6.8 4.8S1.2 8 1.2 8Z"/><circle cx="8" cy="8" r="2.2"/></g></symbol>
 <symbol id="i-bolt" viewBox="0 0 16 16"><path fill="currentColor" d="M9.2 1 3 9h4.2L6.6 15 13 6.8H8.8Z"/></symbol>
 <symbol id="i-layers" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.8 14.5 5 8 8.2 1.5 5Z"/><path d="m1.5 8 6.5 3.2L14.5 8M1.5 11l6.5 3.2 6.5-3.2"/></g></symbol>
 <symbol id="i-sidebar" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.5" y="2.5" width="13" height="11" rx="1.6"/><path d="M10 2.5v11"/></g></symbol>
 <symbol id="i-record" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="3" fill="currentColor"/></symbol>
 <symbol id="i-hand" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round" d="M5.3 8V3.2a1 1 0 0 1 2 0V7M7.3 6.6V2.4a1 1 0 0 1 2 0V7M9.3 6.8V3.4a1 1 0 0 1 2 0V9c0 3-1.8 5.2-4.3 5.2-1.7 0-2.6-.8-3.6-2.3L2.2 9.8a1 1 0 0 1 1.6-1.1L5.3 10"/></symbol>
 <symbol id="i-tag" viewBox="0 0 16 16"><g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M1.8 2.8v4.4l7 7a1 1 0 0 0 1.4 0l3.8-3.8a1 1 0 0 0 0-1.4l-7-7H2.8a1 1 0 0 0-1 .8Z"/></g><circle cx="5" cy="5.2" r="1.2" fill="currentColor"/></symbol>
 <symbol id="i-cmd" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="m3 4.5 3.5 3.5L3 11.5M8.5 12h4.5"/></symbol>
</svg>`;

  function ico(id, cls = '') { return `<svg class="ico ${cls}"><use href="#i-${id}"/></svg>`; }
  window.MK.ico = ico;

  // Tray icon: monochrome logo + small status badge.
  // state: ok | sync | offline | pending | conflict | error | paused
  function trayIcon(state, dark = true) {
    const col = dark ? '#fff' : '#222';
    const badge = {
      ok: '', sync: `<circle cx="18" cy="18" r="5.5" fill="#297ef2"/><path d="M15.6 17.4a2.6 2.6 0 0 1 4.6-.9M20.4 18.6a2.6 2.6 0 0 1-4.6.9" stroke="#fff" stroke-width="1.2" fill="none" stroke-linecap="round"/>`,
      offline: `<circle cx="18" cy="18" r="5.5" fill="#7b8494"/><path d="m15.5 15.5 5 5" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>`,
      pending: `<circle cx="18" cy="18" r="5.5" fill="#e88b0c"/><path d="M18 21v-5.4M15.8 17.6 18 15.4l2.2 2.2" stroke="#fff" stroke-width="1.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
      conflict: `<circle cx="18" cy="18" r="5.5" fill="#d6363b"/><path d="M18 15.3v3.2M18 20.6v.1" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>`,
      error: `<circle cx="18" cy="18" r="5.5" fill="#d6363b"/><path d="m16 16 4 4m0-4-4 4" stroke="#fff" stroke-width="1.3" stroke-linecap="round"/>`,
      paused: `<circle cx="18" cy="18" r="5.5" fill="#7b8494"/><path d="M16.6 15.8v4.4M19.4 15.8v4.4" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>`,
    }[state] || '';
    return `<svg width="20" height="20" viewBox="0 0 24 24"><path fill="none" stroke="${col}" stroke-width="1.8" d="M18.3 10.4A6.2 6.2 0 0 0 6.4 8.9a4.5 4.5 0 0 0 .3 9h11.4a3.8 3.8 0 0 0 .2-7.5Z"/><path fill="${col}" d="M9.3 11.3h5.4v1.5h-1.9v3.9h-1.6v-3.9H9.3z"/>${badge}</svg>`;
  }
  window.MK.trayIcon = trayIcon;

  // ---- Desktop chrome (taskbar / menubar / GNOME top bar + dock) ----
  // <div class="desktop" data-tray="ok" data-tray-hl data-apps="explorer,twake,word" data-active="explorer"><div class="desk-area">…</div></div>
  function appTile(name, osName) {
    const big = s => s.replace('class="ico', 'class="ico xl');
    switch (name) {
      case 'explorer': return big(osName === 'win' ? ico('explorer') : osName === 'mac' ? ico('finder') : ico('nautilus'));
      case 'twake': return '<span class="logo" style="width:30px;height:30px">' + ico('logo') + '</span>';
      case 'drive': return '<span class="logo" style="width:30px;height:30px;background:linear-gradient(135deg,#4fb3ff,#297ef2)">' + ico('folder') + '</span>';
      case 'notes': return '<span class="logo" style="width:30px;height:30px;background:linear-gradient(135deg,#ffcf5c,#f29e0c)">' + ico('edit') + '</span>';
      case 'doc': return '<span class="fi docx" style="width:26px;height:30px;font-size:11px">W</span>';
      case 'browser': return '<span style="width:30px;height:30px;border-radius:50%;display:grid;place-items:center;background:conic-gradient(#ea4335 0 33%,#fbbc05 0 66%,#34a853 0);"><i style="width:12px;height:12px;border-radius:50%;background:#4285f4;border:2px solid #fff;display:block"></i></span>';
      default: return '';
    }
  }

  function buildDesktop(d) {
    const tray = d.dataset.tray || 'ok';
    const hl = d.hasAttribute('data-tray-hl') ? ' hl' : '';
    const apps = (d.dataset.apps || 'explorer').split(',').filter(Boolean);
    const active = d.dataset.active || '';
    const clockTime = d.dataset.time || '14:32';
    const net = d.dataset.net === 'off' ? 'wifi-off' : 'wifi';
    const netIco = `<span data-net-slot style="display:inline-flex">${ico(net)}</span>`;

    const menubar = `<div class="menubar only-mac">
      <span style="font-size:15px"></span><b>${d.dataset.macApp || 'Finder'}</b><span>Fichier</span><span>Édition</span><span>Présentation</span><span>Aller</span><span>Fenêtre</span><span>Aide</span>
      <span class="mb-right"><span class="mb-ico${hl}" data-tray-slot>${trayIcon(tray)}</span>${netIco}${ico('battery')}${ico('search')}<span>Ven. 11 déc. ${clockTime}</span></span></div>`;
    const gnome = `<div class="gnomebar only-linux">
      <span class="gb-act"><i></i><i></i></span><span class="gb-clock">11 déc. ${clockTime}</span>
      <span class="gb-right"><span class="gb-ico${hl}" data-tray-slot>${trayIcon(tray)}</span><span class="gb-ico">${netIco}${ico('volume')}${ico('battery')}</span></span></div>`;
    const taskbar = `<div class="taskbar only-win">
      <div class="tb-apps"><span class="tb-app">${ico('windows', 'lg')}</span><span class="tb-app">${ico('search', 'lg')}</span>
      ${apps.map(a => `<span class="tb-app open${a === active ? ' active' : ''}">${appTile(a, 'win').replace('width:30px;height:30px', 'width:24px;height:24px').replace('ico xl', 'ico lg')}</span>`).join('')}</div>
      <div class="tb-tray"><span class="tray-ico">${ico('chev-d')}</span><span class="tray-ico${hl}" data-tray-slot>${trayIcon(tray)}</span><span class="tray-ico">${netIco}</span><span class="tray-ico">${ico('volume')}</span>
      <span class="tb-clock">${clockTime}<br>11/12/2026</span><span class="tray-ico">${ico('bell')}</span></div></div>`;
    const dockApps = ['explorer', ...apps.filter(a => a !== 'explorer')];
    const dock = `<div class="dock only-mac">${dockApps.map(a => `<span class="dk${apps.includes(a) ? ' open' : ''}">${appTile(a, 'mac')}</span>`).join('')}</div>`;

    d.insertAdjacentHTML('afterbegin', menubar + gnome);
    d.insertAdjacentHTML('beforeend', taskbar);
    if (!d.hasAttribute('data-nodock')) d.querySelector('.desk-area').insertAdjacentHTML('beforeend', dock);
  }
  window.MK.setNet = function (online) {
    document.querySelectorAll('[data-net-slot]').forEach(s => s.innerHTML = ico(online ? 'wifi' : 'wifi-off'));
  };
  window.MK.setTray = function (state) {
    document.querySelectorAll('[data-tray-slot]').forEach(s => s.innerHTML = trayIcon(state));
  };

  // ---- Window title bars ----
  // <div class="window" data-title="Préférences" data-icon="logo"> [<div class="t-extra">…</div>] <div class="win-body">…</div></div>
  function buildWindow(w) {
    const title = w.dataset.title;
    if (title === undefined) return;
    const icon = w.dataset.icon === 'logo' ? '<span class="logo sm">' + ico('logo') + '</span>' : (w.dataset.icon || '');
    const extra = w.querySelector(':scope > .t-extra');
    const tb = document.createElement('div');
    tb.className = 'titlebar';
    tb.innerHTML = `<span class="tl only-mac"><i></i><i></i><i></i></span>
      <span class="t-title"><span class="not-mac not-linux">${icon}</span>${title}</span>`;
    if (extra) { tb.appendChild(extra); tb.classList.add('has-extra'); }
    tb.insertAdjacentHTML('beforeend', `<span class="wc only-win"><span>&#x2014;</span><span>&#x25A2;</span><span>&#x2715;</span></span><span class="gx only-linux">&#x2715;</span>`);
    w.prepend(tb);
  }

  // ---- Nav ----
  function buildNav() {
    const here = location.pathname.split('/').pop() || 'index.html';
    const nav = document.createElement('header');
    nav.id = 'mk-nav';
    nav.innerHTML = `<span class="mk-brand"><span class="logo sm">${ico('logo')}</span>Twake Desktop NG <small>maquette</small></span>
      ${PAGES.map(([h, l]) => `<a href="${h}"${h === here ? ' class="active"' : ''}>${l}</a>`).join('')}
      <span class="mk-spacer"></span>
      <span class="mk-os">${OSES.map(([k, l]) => `<button data-os="${k}"${k === os ? ' class="on"' : ''}>${l}</button>`).join('')}</span>`;
    document.body.prepend(nav);
    nav.querySelectorAll('.mk-os button').forEach(b => b.onclick = () => setOS(b.dataset.os));
  }

  // ---- Simple helpers for pages ----
  // Segmented "sim" buttons: <div class="sim" data-sim="state"><button data-v="a" class="on">…</button>…</div>
  window.MK.sim = function (name, onChange) {
    const box = document.querySelector(`.sim[data-sim="${name}"]`);
    if (!box) return;
    const btns = box.querySelectorAll('button[data-v]');
    const go = v => {
      btns.forEach(b => b.classList.toggle('on', b.dataset.v === v));
      document.querySelectorAll(`[data-${name}]`).forEach(el => {
        const vals = el.getAttribute(`data-${name}`).split(' ');
        el.style.display = vals.includes(v) ? '' : 'none';
      });
      onChange && onChange(v);
    };
    btns.forEach(b => b.addEventListener('click', () => go(b.dataset.v)));
    const init = box.querySelector('button.on') || btns[0];
    if (init) go(init.dataset.v);
    return go;
  };

  document.body.insertAdjacentHTML('afterbegin', SPRITE);
  buildNav();
  document.querySelectorAll('.desktop').forEach(buildDesktop);
  document.querySelectorAll('.window[data-title]').forEach(buildWindow);
})();
