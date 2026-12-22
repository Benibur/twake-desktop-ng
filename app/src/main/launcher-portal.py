# Global shortcut of the launcher under Wayland, through the GlobalShortcuts portal of xdg-desktop-portal (KDE Plasma,
# GNOME 48+, ...). Run by app/src/main/launcher.ts as `python3 -I -c <this file> <trigger>` (bundled as text): keeps
# the portal session open (it belongs to this D-Bus connection) and prints one JSON line per event:
#   {"event": "bound", "code": 0, "trigger": "..."}   shortcut accepted (code != 0: refused by the user / desktop)
#   {"event": "activated"}                           shortcut pressed
#   {"event": "error", "error": "..."}
# `--probe`: prints {"event": "available", "version": N} (exit 0) or {"event": "unavailable"} (exit 3).
# Ends when its standard input closes (the app quit). Needs python3-gi (installed with GNOME and most desktops).
import json
import os
import sys

def out(**kw):
    print(json.dumps(kw), flush=True)

try:
    from gi.repository import Gio, GLib
except Exception as e:  # no python3-gi
    out(event='unavailable', error='python3-gi: %s' % e)
    sys.exit(3)

NAME = 'org.freedesktop.portal.Desktop'
PATH = '/org/freedesktop/portal/desktop'
IFACE = 'org.freedesktop.portal.GlobalShortcuts'

try:
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    version = bus.call_sync(NAME, PATH, 'org.freedesktop.DBus.Properties', 'Get',
                            GLib.Variant('(ss)', (IFACE, 'version')), GLib.VariantType('(v)'),
                            Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
except Exception as e:
    out(event='unavailable', error=str(e))
    sys.exit(3)
if sys.argv[1:2] == ['--probe']:
    out(event='available', version=version)
    sys.exit(0)

trigger = sys.argv[1] if len(sys.argv) > 1 else 'CTRL+ALT+space'
sender = bus.get_unique_name()[1:].replace('.', '_')
loop = GLib.MainLoop()
token = 'tdesk%d' % os.getpid()

def request(method, args, n):
    """Calls a portal method returning a Request, waits for its Response: (code, results)."""
    handle = '%s%d' % (token, n)
    path = '/org/freedesktop/portal/desktop/request/%s/%s' % (sender, handle)
    res = {}
    inner = GLib.MainLoop()
    def on_response(_c, _s, _p, _i, _n, params, _u):
        res['r'] = params.unpack()
        inner.quit()
    sid = bus.signal_subscribe(NAME, 'org.freedesktop.portal.Request', 'Response', path, None,
                               Gio.DBusSignalFlags.NONE, on_response, None)
    args = args(handle)
    bus.call_sync(NAME, PATH, IFACE, method, args, None, Gio.DBusCallFlags.NONE, -1, None)
    GLib.timeout_add_seconds(120, inner.quit)
    inner.run()
    bus.signal_unsubscribe(sid)
    return res.get('r', (2, {}))

try:
    code, results = request('CreateSession', lambda h: GLib.Variant('(a{sv})', ({
        'handle_token': GLib.Variant('s', h),
        'session_handle_token': GLib.Variant('s', token + 's'),
    },)), 1)
    if code != 0:
        out(event='bound', code=code)
        sys.exit(1)
    session = results['session_handle']
    shortcuts = [('launcher', {
        'description': GLib.Variant('s', 'Ouvrir le lanceur de Twake Desktop NG'),
        'preferred_trigger': GLib.Variant('s', trigger),
    })]
    code, results = request('BindShortcuts', lambda h: GLib.Variant('(oa(sa{sv})sa{sv})', (
        session, shortcuts, '', {'handle_token': GLib.Variant('s', h)})), 2)
    bound = dict(results.get('shortcuts', []))
    out(event='bound', code=code, trigger=bound.get('launcher', {}).get('trigger_description'))
    if code != 0:
        sys.exit(1)
except Exception as e:
    out(event='error', error=str(e))
    sys.exit(2)

def on_activated(_c, _s, _p, _i, _n, params, _u):
    if params.unpack()[1] == 'launcher':
        out(event='activated')

bus.signal_subscribe(NAME, IFACE, 'Activated', PATH, None, Gio.DBusSignalFlags.NONE, on_activated, None)
def on_stdin(channel, cond):
    # The app closes our standard input when it quits (or dies): end the portal session with it.
    if cond & (GLib.IOCondition.HUP | GLib.IOCondition.ERR):
        loop.quit()
        return False
    status, line, _len, _term = channel.read_line()
    if status == GLib.IOStatus.EOF:
        loop.quit()
        return False
    return True

GLib.io_add_watch(GLib.IOChannel.unix_new(sys.stdin.fileno()), GLib.PRIORITY_DEFAULT,
                  GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR, on_stdin)
loop.run()
