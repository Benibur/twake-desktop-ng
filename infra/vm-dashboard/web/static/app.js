// « VM Twake Desktop » dashboard: polls /api/status, renders one card per VM, posts fixed actions.
// Data is only ever inserted with textContent (no innerHTML): status and logs come from the VMs.
'use strict'

const POLL_MS = 5000
let data = null
const pendingIds = new Set()

const el = (tag, props = {}, ...children) => {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v
    else if (k === 'text') e.textContent = v
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children) if (c !== null && c !== undefined) e.append(c)
  return e
}
const badge = (text, kind = '') => el('span', { class: `badge ${kind}`, text })
const hhmm = ts => (ts ? new Date(ts * 1000).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—')
const ago = ts => {
  if (!ts) return '—'
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts))
  if (s < 90) return `${s} s`
  if (s < 5400) return `${Math.round(s / 60)} min`
  if (s < 172800) return `${Math.round(s / 3600)} h`
  return `${Math.round(s / 86400)} j`
}

async function refresh () {
  try {
    const r = await fetch('api/status', { cache: 'no-store', credentials: 'same-origin' })
    if (r.status === 401 || r.redirected) { location.reload(); return }
    data = await r.json()
    render()
  } catch (e) {
    banner(`Tableau de bord injoignable (${e.message}).`)
  }
}

function banner (text) {
  const b = document.getElementById('banner')
  b.hidden = !text
  b.textContent = text || ''
}

function render () {
  const { me, spec, status, actions } = data
  document.getElementById('me').textContent = `${me.user}${me.can_act ? '' : ' (lecture seule)'}`
  const gen = status.generated_at
  document.getElementById('fresh').textContent = gen ? `état d'il y a ${ago(gen)}` : 'pas encore d\'état'
  banner(!gen || Date.now() / 1000 - gen > 90
    ? 'L\'état n\'est plus rafraîchi : le runner (systemd --user tdesk-vmdash-runner) est-il arrêté ? bin/vm-dashboard status'
    : '')
  const box = document.getElementById('vms')
  box.replaceChildren(...Object.keys(spec.vms).map(vm => card(vm, spec, (status.vms || {})[vm] || {}, me, status.owner || 'ben')))
  renderActions(actions.actions || [], spec)
}

function reservationText (r, owner) {
  if (!r) return [badge('libre')]
  const who = r.owner === owner ? 'toi (ben)' : r.owner
  return [badge(r.stale ? `${who} — périmée` : who, r.stale ? 'warn' : (r.owner === owner ? 'ok' : 'run')),
    el('span', { class: 'muted', text: r.legacy ? ` depuis ${hhmm(r.since)} (ancien format, sans renouvellement : jamais périmée)` : ` depuis ${hhmm(r.since)}, renouvelée ${hhmm(r.renewed)}` })]
}

function card (vm, spec, st, me, owner) {
  const c = st.container || {}
  const running = c.state === 'running'
  const r = st.reservation
  const busy = st.busy
  const app = st.app || {}
  const rows = [
    ['Conteneur', running ? [badge('en marche', 'ok'), el('span', { class: 'muted', text: ` depuis ${ago(c.started_at)}` })] : [badge(c.state === 'absent' ? 'absent' : 'arrêté', 'bad')]],
    ['SSH', running ? [badge(st.ssh ? 'joignable' : 'injoignable', st.ssh ? 'ok' : 'bad')] : ['—']],
    ['Plateforme Twake', st.offline === null || st.offline === undefined ? ['—'] : [st.offline ? badge('coupée (offline)', 'warn') : badge('accessible', 'ok')]],
    ['Carte réseau', st.link ? [st.link === 'up' ? badge('branchée', 'ok') : badge('débranchée', 'warn')] : ['—']],
    ['Application', app.version ? [el('span', { text: app.version + ' ' }), badge(app.running ? 'lancée' : 'arrêtée', app.running ? 'ok' : 'warn')] : [st.ssh ? 'non installée' : '—']],
    ['Service de synchro', app.service ? [badge(app.service === 'active' ? 'actif' : app.service, app.service === 'active' ? 'ok' : 'warn')] : ['—']]
  ]
  if (st.os === 'windows') {
    const s = st.session
    rows.push(['Session Windows', s ? [badge({ active: 'active', locked: 'verrouillée', disconnected: 'déconnectée', none: 'aucune' }[s] || s, s === 'active' ? 'ok' : 'warn')] : ['—']])
  }
  rows.push(['Réservation', reservationText(r, owner)])
  if (busy) rows.push(['En cours', [badge('action en cours…', 'run')]])

  const shot = st.screenshot_at
    ? el('img', { class: 'shot', src: `shots/${vm}.png?t=${st.screenshot_at}`, alt: `Écran de ${st.label}`, title: `Capture d'il y a ${ago(st.screenshot_at)} — cliquer pour agrandir`, onclick: () => window.open(`shots/${vm}.png?t=${st.screenshot_at}`, '_blank', 'noopener') })
    : el('div', { class: 'shot none', text: running ? 'capture à venir' : 'VM arrêtée' })

  const btn = (action, opts = {}) => {
    const a = spec.actions[action]
    if (!a || !a.vms.includes(vm)) return null
    return el('button', {
      class: opts.cls || '',
      text: opts.label || a.label,
      disabled: !me.can_act || !!busy || opts.disabled,
      title: me.can_act ? (busy ? 'une action est en cours sur cette VM' : '') : 'lecture seule',
      onclick: () => act(vm, action, st, spec, owner, opts)
    })
  }
  const mine = r && r.owner === owner
  const buttons = [
    btn('reserve', { label: mine ? 'Renouveler ma réservation' : 'Réserver pour moi', cls: 'primary' }),
    r ? btn('release', { label: mine ? 'Libérer' : 'Forcer la libération', cls: mine ? '' : 'danger' }) : null,
    running ? btn('screenshot') : null,
    running && st.offline !== true ? btn('offline_on') : null,
    running && st.offline !== false ? btn('offline_off') : null,
    running && st.link !== 'down' ? btn('net_down') : null,
    running && st.link !== 'up' ? btn('net_up') : null,
    running && st.os === 'windows' ? btn('unlock', { cls: st.session && st.session !== 'active' ? 'primary' : '' }) : null,
    running ? btn('restart_app') : null,
    running ? btn('deploy') : null,
    running ? btn('stop', { cls: 'danger' }) : btn('resume', { cls: 'primary' })
  ].filter(Boolean)

  return el('article', { class: 'card' },
    el('h2', {}, el('span', { text: st.label || vm }), el('a', { href: spec.vms[vm].viewer, target: '_blank', rel: 'noopener', text: 'Écran web ↗' })),
    shot,
    el('dl', {}, ...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', {}, ...v)])),
    (st.errors && st.errors.length) ? el('div', { class: 'errors', text: st.errors.join(' · ') }) : null,
    el('div', { class: 'buttons' }, ...buttons))
}

async function act (vm, action, st, spec, owner, opts) {
  const a = spec.actions[action]
  const r = st.reservation
  let force = false
  if (a.guarded && r && r.owner !== owner && !r.stale) {
    const what = action === 'reserve' ? 'prendre sa réservation' : action === 'release' ? 'libérer sa réservation' : 'agir quand même (une fois, sans lui prendre la réservation)'
    if (!confirm(`${st.label} est réservée par « ${r.owner} » depuis ${hhmm(r.since)} (renouvelée ${hhmm(r.renewed)}).\nForcer : ${what} ?`)) return
    force = true
  } else if (a.confirm && !confirm(a.confirm)) return
  try {
    const res = await fetch('api/action', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vmdash' },
      body: JSON.stringify({ vm, action, force })
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) { alert(`Action refusée : ${body.error || res.status}`); return }
    pendingIds.add(body.id)
    // Poll faster while the action runs (most take 1-3 s), so the card updates as soon as the runner is done.
    for (const ms of [800, 1800, 3000, 4500]) setTimeout(refresh, ms)
  } catch (e) {
    alert(`Échec de l'envoi : ${e.message}`)
  }
}

const STATE_LABEL = { queued: ['en attente', 'run'], running: ['en cours', 'run'], ok: ['réussie', 'ok'], failed: ['échec', 'bad'], refused: ['refusée', 'warn'], interrupted: ['interrompue', 'warn'] }

function renderActions (list, spec) {
  const ol = document.getElementById('actions')
  const open = new Set([...ol.querySelectorAll('details[open]')].map(d => d.dataset.id))
  if (!list.length) { ol.replaceChildren(el('li', { class: 'muted', text: 'aucune action pour l\'instant' })); return }
  ol.replaceChildren(...list.map(a => {
    const [label, kind] = STATE_LABEL[a.state] || [a.state, '']
    const isOpen = open.has(a.id) || (pendingIds.has(a.id) && (a.state === 'running' || a.state === 'queued'))
    const d = el('details', { 'data-id': a.id, open: isOpen },
      el('summary', {},
        el('span', { class: 'muted', text: hhmm(a.requested_at) }),
        el('strong', { text: `${(spec.vms[a.vm] || {}).label || a.vm || '?'} — ${(spec.actions[a.action] || {}).label || a.action || '?'}` }),
        a.force ? badge('forcée', 'warn') : null,
        badge(label, kind),
        el('span', { class: 'muted', text: `${a.user || '?'}${a.finished_at && a.started_at ? ` · ${a.finished_at - a.started_at} s` : ''}${a.message ? ' · ' + a.message : ''}` })),
      a.log_tail ? el('pre', { text: a.log_tail }) : null)
    return el('li', {}, d)
  }))
}

refresh()
setInterval(refresh, POLL_MS)
