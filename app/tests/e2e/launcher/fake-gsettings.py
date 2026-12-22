#!/usr/bin/env python3
# Stand-in for GNOME's `gsettings` in the launcher e2e (tdesk-e2e has neither gsettings nor GNOME schemas): the
# subset used by src/main/launcher.ts (get, set, list-recursively, reset-recursively), state in $FAKE_GSETTINGS
# (JSON). Starts like a default GNOME: Super+Space is "switch input source", no custom shortcut.
import json
import os
import sys

STORE = os.environ['FAKE_GSETTINGS']
DEFAULTS = {
    'org.gnome.settings-daemon.plugins.media-keys custom-keybindings': '@as []',
    'org.gnome.desktop.wm.keybindings switch-input-source': "['<Super>space', 'XF86Keyboard']",
    'org.gnome.desktop.wm.keybindings switch-applications': "['<Super>Tab', '<Alt>Tab']",
    'org.gnome.shell.keybindings toggle-overview': "['<Super>s']",
}
try:
    data = json.load(open(STORE))
except Exception:
    data = dict(DEFAULTS)

def save():
    json.dump(data, open(STORE, 'w'))

def quote(v):
    if v.startswith('[') or v.startswith('@') or v.startswith("'"):
        return v
    return "'%s'" % v.replace("'", "\\'")

cmd, args = sys.argv[1], sys.argv[2:]
if cmd == 'get':
    k = '%s %s' % (args[0], args[1])
    if k not in data and ':' not in args[0] and not any(x.startswith(args[0] + ' ') for x in data):
        sys.stderr.write('No such schema “%s”\n' % args[0])
        sys.exit(1)
    print(data.get(k, "''"))
elif cmd == 'set':
    data['%s %s' % (args[0], args[1])] = quote(args[2])
    save()
elif cmd == 'list-recursively':
    for k, v in data.items():
        schema, key = k.split(' ', 1)
        if schema == args[0]:
            print('%s %s %s' % (schema, key, v))
elif cmd == 'reset-recursively':
    for k in [k for k in data if k.startswith(args[0] + ' ')]:
        del data[k]
    save()
else:
    sys.exit(2)
