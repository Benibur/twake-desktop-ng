# Twake Desktop NG — Nautilus extension (python3-nautilus, Nautilus 43+ / API 4.0, also 3.0).
#
# - Emblems on the items of the Twake Drive mount, from the extended attribute
#   `user.twake.state` set by twake-sync (online | cached | pinned | pending | syncing | conflict),
#   and a "Twake" column (state in words).
# - Context menu: « Toujours conserver sur cet appareil » (JSON-RPC `pin`) and « Libérer de
#   l'espace » (`cache.evict`: unpins and removes the downloaded contents), on the service socket
#   ~/.local/share/twake-desktop/twake-sync.sock (mode 600, JSON-RPC 2.0, one object per line).
# - Several accounts (ADR 034): one service per account; the socket of an item is the one of the account whose
#   Twake Drive folder holds it, read in ~/.local/share/twake-desktop/mounts.json (written by the app: folder,
#   socket and label of each account, no secret).
#
# Installed in ~/.local/share/nautilus-python/extensions/ (see app/linux/README.md); emblem icons in
# ~/.local/share/icons/hicolor/scalable/emblems/twake-*.svg.
import json
import os
import socket
from urllib.parse import unquote, urlparse

import gi

try:
    gi.require_version('Nautilus', '4.0')
except ValueError:
    gi.require_version('Nautilus', '3.0')
from gi.repository import GLib, GObject, Nautilus  # noqa: E402

XATTR_STATE = 'user.twake.state'
XATTR_ID = 'user.twake.id'
DATA = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share'), 'twake-desktop')
SOCKET = os.path.join(DATA, 'twake-sync.sock')
MOUNTS = os.path.join(DATA, 'mounts.json')

EMBLEMS = {
    'online': 'twake-online',      # in Twake only, downloaded when opened
    'cached': 'twake-cached',      # on this device (may be freed when space is needed)
    'pinned': 'twake-pinned',      # always kept on this device
    'pending': 'twake-pending',    # local change waiting to be sent
    'syncing': 'twake-syncing',    # being sent
    'conflict': 'twake-conflict',  # conflict to resolve
}
LABELS = {
    'online': 'Disponible en ligne',
    'cached': 'Sur cet appareil',
    'pinned': 'Toujours conservé sur cet appareil',
    'pending': 'En attente d\'envoi',
    'syncing': 'Envoi en cours',
    'conflict': 'Conflit à résoudre',
}


def _path(f):
    if f.get_uri_scheme() != 'file':
        return None
    return unquote(urlparse(f.get_uri()).path)


def _xattr(path, name):
    try:
        return os.getxattr(path, name).decode('utf-8', 'replace')
    except OSError:
        return None


def socket_for(path):
    """Socket of the service of the account whose folder holds `path` (deepest folder first); the single-account
    socket when mounts.json is missing or names no folder holding it."""
    try:
        with open(MOUNTS, encoding='utf-8') as fh:
            mounts = json.load(fh)
    except (OSError, ValueError):
        return SOCKET
    best = None
    for m in mounts if isinstance(mounts, list) else []:
        root = os.path.normpath(str(m.get('mount') or ''))
        if root and (path == root or path.startswith(root + os.sep)) and m.get('socket'):
            if best is None or len(root) > len(best[0]):
                best = (root, m['socket'])
    return best[1] if best else SOCKET


def rpc(method, params, timeout=5.0, sock=SOCKET):
    """One JSON-RPC call on a service socket; returns the result or raises RuntimeError."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(sock)
        s.sendall((json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}) + '\n').encode())
        buf = b''
        while not buf.endswith(b'\n'):
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
    finally:
        s.close()
    resp = json.loads(buf.decode() or '{}')
    if 'error' in resp:
        raise RuntimeError(resp['error'].get('message', 'error'))
    return resp.get('result')


class TwakeDesktopExtension(GObject.GObject, Nautilus.InfoProvider, Nautilus.MenuProvider, Nautilus.ColumnProvider):
    def __init__(self):
        super().__init__()
        self._watched = {}

    # ---------------------------------------------------------------- emblems + column
    def get_columns(self):
        return [Nautilus.Column(name='TwakeDesktopNG::state', attribute='twake_state',
                                label='Twake', description='État de synchronisation Twake')]

    def update_file_info(self, f):
        path = _path(f)
        if not path:
            return
        state = _xattr(path, XATTR_STATE)
        if state is None:
            return
        emblem = EMBLEMS.get(state)
        if emblem:
            f.add_emblem(emblem)
        f.add_string_attribute('twake_state', LABELS.get(state, state))

    # ---------------------------------------------------------------- context menu
    def get_file_items(self, *args):
        files = args[-1]  # API 3.0: (window, files); API 4.0: (files)
        items = []
        targets = []
        for f in files:
            p = _path(f)
            if p and _xattr(p, XATTR_ID):
                targets.append((f, p))
        if not targets or len(targets) != len(files):
            return items
        states = {_xattr(p, XATTR_STATE) for _, p in targets}
        keep = Nautilus.MenuItem(name='TwakeDesktopNG::pin', label='Toujours conserver sur cet appareil',
                                 tip='Télécharge et garde ces éléments disponibles hors ligne')
        keep.connect('activate', self._pin, targets)
        free = Nautilus.MenuItem(name='TwakeDesktopNG::free', label='Libérer de l\'espace',
                                 tip='Supprime la copie locale ; les éléments restent disponibles en ligne')
        free.connect('activate', self._free, targets)
        if states != {'pinned'}:
            items.append(keep)
        if states & {'pinned', 'cached'} or any(os.path.isdir(p) for _, p in targets):
            items.append(free)
        return items

    def get_background_items(self, *args):
        return []

    def _call_each(self, targets, method):
        errors = []
        for f, p in targets:
            try:
                rpc(method, {'id': _xattr(p, XATTR_ID)}, sock=socket_for(p))
            except (OSError, RuntimeError, ValueError) as e:
                errors.append(f'{os.path.basename(p)} : {e}')
        for f, _ in targets:
            self._refresh(f)
        if errors:
            self._notify('Twake Desktop NG', '\n'.join(errors))

    def _pin(self, _item, targets):
        self._call_each(targets, 'pin')

    def _free(self, _item, targets):
        self._call_each(targets, 'cache.evict')

    def _refresh(self, f, rounds=20):
        """The state changes in the background (download): refresh the emblem for a while."""
        f.invalidate_extension_info()
        key = f.get_uri()
        if key in self._watched:
            return
        self._watched[key] = rounds

        def tick():
            left = self._watched.get(key, 0) - 1
            f.invalidate_extension_info()
            if left <= 0:
                self._watched.pop(key, None)
                return False
            self._watched[key] = left
            return True
        GLib.timeout_add(1000, tick)

    @staticmethod
    def _notify(title, body):
        try:
            gi.require_version('Notify', '0.7')
            from gi.repository import Notify
            Notify.init('Twake Desktop NG')
            Notify.Notification.new(title, body, 'dialog-warning').show()
        except (ValueError, ImportError, GLib.Error):
            print(f'{title}: {body}')
