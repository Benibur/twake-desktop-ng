#!/usr/bin/env python3
"""Generates the download page of the Twake Desktop NG test builds (builds.tdesk.dev.sonadresse.com, behind
the SSO) from the published versions: <site>/<os>/<version>/build-info.json (+ notes.md, report/), <os> = linux
or windows.
Usage: python3 -I infra/build/builds-site.py <site dir> [linux channel version] [windows channel version]
Text in French (user-facing page)."""
import html
import json
import os
import sys
from datetime import datetime

site = sys.argv[1]
channel_versions = {'linux': sys.argv[2] if len(sys.argv) > 2 else None,
                    'windows': sys.argv[3] if len(sys.argv) > 3 else None}
OS_LABEL = {'linux': 'Linux x64', 'windows': 'Windows x64'}


def vkey(v):
    return tuple(int(x) if x.isdigit() else 0 for x in v.split('.'))


def size(n):
    return f"{n / 1e6:.0f} Mo" if n >= 1e6 else f"{n / 1e3:.0f} ko"


def kind(name):
    if name.endswith('.exe'):
        return ('Installateur Windows', 'Windows 11 (x64), pour l\'utilisateur, sans droits administrateur ; non signé',
                f'{name} /S  (installation silencieuse)')
    if name.endswith('.deb'):
        return 'deb', 'Ubuntu 22.04 / 24.04 / 26.04, Debian 12 / 13', f'sudo apt install ./{name}'
    if name.endswith('.rpm'):
        return 'rpm', 'Fedora', f'sudo dnf install ./{name}'
    return 'AppImage', 'toute distribution (FUSE 3), mise à jour automatique', f'chmod +x {name} && ./{name}'


versions = []
for os_name, v in [(o, v) for o in ('linux', 'windows') if os.path.isdir(os.path.join(site, o))
                   for v in os.listdir(os.path.join(site, o))]:
    root = os.path.join(site, os_name)
    info_file = os.path.join(root, v, 'build-info.json')
    if os.path.isfile(info_file):
        info = json.load(open(info_file))
        info['os_dir'] = os_name
        d = os.path.join(root, v)
        info['notes'] = open(os.path.join(d, 'notes.md')).read().strip() if os.path.isfile(os.path.join(d, 'notes.md')) else ''
        rep = os.path.join(d, 'report')
        info['report'] = sorted(os.listdir(rep)) if os.path.isdir(rep) else []
        sums = {}
        if os.path.isfile(os.path.join(d, 'SHA256SUMS')):
            for line in open(os.path.join(d, 'SHA256SUMS')):
                h, _, n = line.strip().partition(' ')
                sums[n.strip()] = h
        info['sums'] = sums
        versions.append(info)
versions.sort(key=lambda i: (vkey(i['version']), i['os_dir']), reverse=True)

e = html.escape
rows = []
for i in versions:
    v = i['version']
    od = i['os_dir']
    date = datetime.fromisoformat(i['date'].replace('Z', '+00:00')).strftime('%d/%m/%Y %H:%M UTC')
    badge = ' <span class="badge">canal test</span>' if v == channel_versions[od] else ''
    files = []
    for f in sorted(i['files'], key=lambda f: f['name']):
        k, target, cmd = kind(f['name'])
        files.append(f'<tr><td><a href="{od}/{e(v)}/{e(f["name"])}">{e(k)}</a></td><td>{e(target)}</td>'
                     f'<td>{size(f["size"])}</td><td><code>{e(cmd)}</code></td>'
                     f'<td class="sha" title="SHA-256">{e(i["sums"].get(f["name"], "")[:16])}…</td></tr>')
    commit = i.get('commit', '')[:10] + (' (modifications locales)' if i.get('dirty') else '')
    notes = f'<pre class="notes">{e(i["notes"])}</pre>' if i['notes'] else ''
    report = ''
    if i['report']:
        links = ' · '.join(f'<a href="{od}/{e(v)}/report/{e(n)}">{e(n)}</a>' for n in i['report'])
        report = f'<p class="report">Rapport des tests dans les VM : {links}</p>'
    built = ' · construit par la CI GitHub' if i.get('ci_run') else ''
    rows.append(f'''<section><h2>{e(v)} — {e(OS_LABEL[od])}{badge}</h2>
<p class="meta">{e(date)} · commit <code>{e(commit)}</code> · Electron {e(i.get("electron", "?"))}{e(built)} ·
<a href="{od}/{e(v)}/SHA256SUMS">SHA256SUMS</a></p>{notes}
<table><tr><th>Paquet</th><th>Pour</th><th>Taille</th><th>Installation</th><th>Empreinte</th></tr>{"".join(files)}</table>{report}</section>''')

page = f'''<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Twake Desktop NG — versions de test</title>
<style>
body{{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f4f6fa;color:#1d2433}}
header{{background:#297ef2;color:#fff;padding:20px 32px}} header h1{{margin:0;font-size:22px}}
main{{max-width:1100px;margin:0 auto;padding:16px 32px}} section{{background:#fff;border-radius:8px;padding:12px 20px;margin:16px 0;box-shadow:0 1px 3px #0002}}
h2{{font-size:18px;margin:6px 0}} .meta{{color:#5d6a80;margin:0 0 8px}} table{{border-collapse:collapse;width:100%}}
td,th{{text-align:left;padding:6px 8px;border-top:1px solid #e3e7ef;vertical-align:top}} th{{font-weight:600;color:#5d6a80}}
code{{font-size:13px;background:#eef1f6;padding:1px 4px;border-radius:3px}} .sha{{font-family:monospace;font-size:12px;color:#5d6a80}}
.badge{{background:#e6f0fe;color:#297ef2;font-size:12px;padding:2px 8px;border-radius:10px;vertical-align:middle}}
.notes{{white-space:pre-wrap;font:inherit;background:#f8f9fc;padding:8px;border-radius:4px}} .help{{color:#3b4559}}
</style></head><body>
<header><h1>Twake Desktop NG — versions de test</h1></header>
<main>
<div class="help"><p>Paquets Linux construits sur le serveur (base Ubuntu 22.04). FUSE 3 est obligatoire
(dépendance <code>fuse3</code> des paquets). Le service de synchronisation <code>twake-sync</code> est inclus
(unité <code>systemd --user</code> <code>twake-sync.service</code>, activée par l'application).</p>
<p><b>Mises à jour automatiques (canal « test »)</b> : l'AppImage se remplace d'elle-même (téléchargement en arrière-plan,
installation à la fermeture). Les paquets deb et rpm téléchargent la nouvelle version et l'installent au clic sur la
notification (mot de passe administrateur), ou s'installent à la main depuis cette page.</p>
<p><b>Windows</b> : installateur construit par la CI GitHub (exécuteur Windows), installé pour l'utilisateur seul
(<code>%LOCALAPPDATA%\\Programs\\twake-desktop-ng</code>), avec le service <code>twake-vfs.exe</code> (Twake Drive dans
l'Explorateur). <b>Non signé</b> : téléchargé par un navigateur, il déclenche l'avertissement SmartScreen
(« Informations complémentaires » → « Exécuter quand même »). Mise à jour automatique silencieuse à la fermeture de
l'application, une fois le jeton du flux déposé dans <code>%APPDATA%\\Twake Desktop NG\\update-token</code> (jamais dans
un build de la CI publique).</p></div>
{"".join(rows) or "<p>Aucune version publiée.</p>"}
</main></body></html>
'''
tmp = os.path.join(site, '.index.html.tmp')
with open(tmp, 'w') as f:
    f.write(page)
os.replace(tmp, os.path.join(site, 'index.html'))
print(f"index: {len(versions)} version(s)")
