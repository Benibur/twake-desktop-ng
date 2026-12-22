# Minimal fake of xdg-desktop-portal's GlobalShortcuts interface (version 1), for the launcher e2e (tdesk-e2e has no
# portal): owns org.freedesktop.portal.Desktop on the session bus, answers CreateSession and BindShortcuts through
# Request objects like the real portal, and emits Activated("launcher") on SIGUSR1. Writes its calls to argv[1].
import json
import signal
import sys
from gi.repository import Gio, GLib

LOG = sys.argv[1]
XML = '''<node>
 <interface name="org.freedesktop.portal.GlobalShortcuts">
  <method name="CreateSession"><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="BindShortcuts"><arg type="o" direction="in"/><arg type="a(sa{sv})" direction="in"/><arg type="s" direction="in"/>
   <arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="ListShortcuts"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <signal name="Activated"><arg type="o"/><arg type="s"/><arg type="t"/><arg type="a{sv}"/></signal>
  <property name="version" type="u" access="read"/>
 </interface>
</node>'''
PATH = '/org/freedesktop/portal/desktop'
state = {'session': None, 'conn': None}

def log(**kw):
    with open(LOG, 'a') as f:
        f.write(json.dumps(kw) + '\n')

def respond(conn, sender, token, results):
    path = '/org/freedesktop/portal/desktop/request/%s/%s' % (sender[1:].replace('.', '_'), token)
    def emit():
        conn.emit_signal(sender, path, 'org.freedesktop.portal.Request', 'Response', GLib.Variant('(ua{sv})', (0, results)))
        return False
    GLib.timeout_add(50, emit)
    return path

def on_call(conn, sender, path, iface, method, params, inv):
    args = params.unpack()
    log(method=method, args=str(args)[:300])
    if method == 'CreateSession':
        opts = args[0]
        session = '/org/freedesktop/portal/desktop/session/%s/%s' % (sender[1:].replace('.', '_'), opts['session_handle_token'])
        state['session'], state['conn'], state['sender'] = session, conn, sender
        inv.return_value(GLib.Variant('(o)', (respond(conn, sender, opts['handle_token'], {'session_handle': GLib.Variant('s', session)}),)))
    elif method == 'BindShortcuts':
        session, shortcuts, _parent, opts = args
        bound = [(sid, {'description': GLib.Variant('s', p.get('description', '')),
                        'trigger_description': GLib.Variant('s', p.get('preferred_trigger', ''))}) for sid, p in shortcuts]
        inv.return_value(GLib.Variant('(o)', (respond(conn, sender, opts['handle_token'], {'shortcuts': GLib.Variant('a(sa{sv})', bound)}),)))
    else:
        inv.return_error_literal(Gio.dbus_error_quark(), Gio.DBusError.NOT_SUPPORTED, 'not supported')

def on_prop(conn, sender, path, iface, name):
    return GLib.Variant('u', 1)

def activate():
    if state['session']:
        state['conn'].emit_signal(state['sender'], PATH, 'org.freedesktop.portal.GlobalShortcuts', 'Activated',
                                  GLib.Variant('(osta{sv})', (state['session'], 'launcher', 0, {})))
        log(method='Activated')
    return True

def on_bus(conn, name):
    node = Gio.DBusNodeInfo.new_for_xml(XML)
    conn.register_object(PATH, node.interfaces[0], on_call, on_prop, None)

def on_name(conn, name):
    log(method='ready')

Gio.bus_own_name(Gio.BusType.SESSION, 'org.freedesktop.portal.Desktop', Gio.BusNameOwnerFlags.NONE, on_bus, on_name, None)
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR1, activate)
GLib.MainLoop().run()
