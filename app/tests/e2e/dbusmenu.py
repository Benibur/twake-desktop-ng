#!/usr/bin/env python3
"""Reads and drives the app's tray menu over D-Bus, like a desktop shell would.

The StatusNotifierItem registered with our watcher (infra/e2e/sni-watcher.py) exposes a `Menu` object
path implementing com.canonical.dbusmenu. Usage:
  dbusmenu.py layout              -> JSON tree [{id, label, enabled, children}]
  dbusmenu.py click <label>       -> sends the "clicked" event to the first item with that label
  dbusmenu.py item                -> JSON {service, path, menu, title, status, tooltip}
"""
import json, sys, time
import dbus

bus = dbus.SessionBus()


def item():
    watcher = bus.get_object("org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher")
    items = watcher.Get("org.kde.StatusNotifierWatcher", "RegisteredStatusNotifierItems",
                        dbus_interface=dbus.PROPERTIES_IFACE)
    if not items:
        raise SystemExit("no StatusNotifierItem registered")
    # Our watcher registers "<service>/<path>"; GNOME's AppIndicator extension "<service>@<path>"
    # and lists other items too (Ubuntu updates, livepatch): take the app's one (an Electron icon).
    found = None
    for ref in reversed([str(i) for i in items]):
        sep = "@" if "@" in ref else "/"
        service, path = (ref.split(sep, 1)[0], "/" + ref.split(sep, 1)[1].lstrip("/")) if sep in ref else (ref, "/StatusNotifierItem")
        try:
            props = bus.get_object(service, path).GetAll("org.kde.StatusNotifierItem", dbus_interface=dbus.PROPERTIES_IFACE)
        except dbus.DBusException:
            continue
        if found is None or str(props.get("Id", "")).startswith("chrome_status_icon"):
            found = (service, path, props)
            if str(props.get("Id", "")).startswith("chrome_status_icon"):
                break
    if not found:
        raise SystemExit("no reachable StatusNotifierItem")
    service, path, props = found
    tip = props.get("ToolTip")
    return {"service": service, "path": path, "menu": str(props.get("Menu")), "title": str(props.get("Title", "")),
            "status": str(props.get("Status", "")), "tooltip": str(tip[2]) if tip else ""}


def menu_iface(it):
    return dbus.Interface(bus.get_object(it["service"], it["menu"]), "com.canonical.dbusmenu")


def convert(node):
    ident, props, children = node
    label = str(props.get("label", "")).replace("_", "")
    out = {"id": int(ident), "label": label, "enabled": bool(props.get("enabled", True)),
           "separator": str(props.get("type", "")) == "separator"}
    kids = [convert(c) for c in children]
    if kids:
        out["children"] = kids
    return out


def layout(it):
    m = menu_iface(it)
    m.AboutToShow(0)
    _rev, root = m.GetLayout(0, -1, dbus.Array([], signature="s"))
    return convert(root).get("children", [])


def find(nodes, label):
    for n in nodes:
        if n["label"] == label:
            return n
        f = find(n.get("children", []), label)
        if f:
            return f
    return None


if __name__ == "__main__":
    it = item()
    cmd = sys.argv[1] if len(sys.argv) > 1 else "layout"
    if cmd == "item":
        print(json.dumps(it))
    elif cmd == "layout":
        print(json.dumps(layout(it), ensure_ascii=False))
    elif cmd == "click":
        n = find(layout(it), sys.argv[2])
        if not n:
            raise SystemExit(f"no menu item {sys.argv[2]!r}")
        menu_iface(it).Event(n["id"], "clicked", dbus.String("", variant_level=1), dbus.UInt32(int(time.time())))
        print(json.dumps(n, ensure_ascii=False))
