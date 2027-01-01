# Sets the X11 class (WM_CLASS) of windows of Twake Desktop NG, so that GNOME, KDE and the other desktops show each
# Twake application under its own icon (src/main/window-class.ts). Run as `python3 -I -c <this file> <xid> <class>...`
# (bundled as text); several pairs are applied in order, a moment apart. Only the Python standard library and libX11 (always there for an X11 Electron app).
# Exit code: 0 done, 2 no X display, 3 no libX11.
import ctypes
import ctypes.util
import sys
import time

lib = ctypes.util.find_library('X11') or 'libX11.so.6'
try:
    x = ctypes.CDLL(lib)
except OSError:
    sys.exit(3)


class ClassHint(ctypes.Structure):
    _fields_ = [('res_name', ctypes.c_char_p), ('res_class', ctypes.c_char_p)]


x.XOpenDisplay.restype = ctypes.c_void_p
x.XOpenDisplay.argtypes = [ctypes.c_char_p]
x.XSetClassHint.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ClassHint)]
x.XFlush.argtypes = [ctypes.c_void_p]
x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x.XCloseDisplay.argtypes = [ctypes.c_void_p]

display = x.XOpenDisplay(None)
if not display:
    sys.exit(2)
args = sys.argv[1:]
for i in range(0, len(args) - 1, 2):
    if i:
        time.sleep(0.3)  # one change at a time: the window manager reads the property when it handles the event
    name = args[i + 1].encode()
    hint = ClassHint(name, name)
    x.XSetClassHint(display, int(args[i]), ctypes.byref(hint))
    x.XSync(display, 0)
x.XCloseDisplay(display)
