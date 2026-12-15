#!/usr/bin/env python3
"""Minimal NetworkManager mock on a private D-Bus bus (tests of twake-sync's netwatch).
Usage: nm_mock.py <bus-address> <state-file>
Owns org.freedesktop.NetworkManager, answers Properties.Get(..., "State" | "Metered") and emits
org.freedesktop.NetworkManager.StateChanged(u) whenever <state-file> changes (an NMState
number: 70 = connected (global), 20 = disconnected), and
org.freedesktop.DBus.Properties.PropertiesChanged with "Metered" whenever <state-file>.metered
changes (NMMetered: 0 unknown, 1 yes, 2 no, 3 guess-yes, 4 guess-no).
"""
import os
import sys

import dbus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

addr, state_file = sys.argv[1], sys.argv[2]
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
bus = dbus.bus.BusConnection(addr)
name = dbus.service.BusName("org.freedesktop.NetworkManager", bus)


def read_state():
    try:
        return int(open(state_file).read().strip())
    except (OSError, ValueError):
        return 70


def read_metered():
    try:
        return int(open(state_file + ".metered").read().strip())
    except (OSError, ValueError):
        return 0


class NM(dbus.service.Object):
    def __init__(self):
        super().__init__(bus, "/org/freedesktop/NetworkManager")
        self.state = read_state()
        self.metered = read_metered()

    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="ss", out_signature="v")
    def Get(self, iface, prop):
        return dbus.UInt32(self.metered if prop == "Metered" else self.state)

    @dbus.service.signal("org.freedesktop.DBus.Properties", signature="sa{sv}as")
    def PropertiesChanged(self, iface, changed, invalidated):
        pass

    @dbus.service.signal("org.freedesktop.NetworkManager", signature="u")
    def StateChanged(self, state):
        pass


nm = NM()


def poll():
    s = read_state()
    if s != nm.state:
        nm.state = s
        nm.StateChanged(dbus.UInt32(s))
        print("StateChanged", s, flush=True)
    m = read_metered()
    if m != nm.metered:
        nm.metered = m
        nm.PropertiesChanged("org.freedesktop.NetworkManager", {"Metered": dbus.UInt32(m)}, [])
        print("Metered", m, flush=True)
    return True


GLib.timeout_add(50, poll)
print("NetworkManager mock ready on", addr, "pid", os.getpid(), flush=True)
GLib.MainLoop().run()
