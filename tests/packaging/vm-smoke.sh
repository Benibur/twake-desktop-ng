#!/usr/bin/env bash
# Runs INSIDE a Linux test VM (user tdesk, GNOME session open), sent by bin/deploy-vms over SSH:
#   bash -s -- <step> [args]   (stdin = this script)
# Steps:
#   install <pkg file>            install the deb/rpm with apt/dnf (sudo), check files and links
#   service                       start the PACKAGED twake-sync unit as tdesk-pkg-sync.service (token in
#                                 ~/.config/tdesk-smoke/tok.json, mount ~/TwakeDriveNG), wait for its JSON-RPC
#                                 socket, print `rpc status`
#   cleanup                       remove the smoke-test files (token, unit copy, user data, mount point)
#   app <unit> <exe> <userdata> <restart-on-update 0|1> [app args…]
#                                 (re)start the app in the graphical session (systemd --user transient unit);
#                                 1 = test hook TDESK_UPDATE_RESTART (install a downloaded update at once)
#   check <pkg|appimage> <userdata> <version>
#                                 app alive, version in its log, tray item registered by its process, update log
#   wait-log <userdata> <event> <version> <timeout s>
#                                 wait for {"event": <event>, "version": <version>} in the app log
#   logs <userdata> <unit…>       print the app log and the journals of the units
#   stop <unit…>                  stop units
# Outputs "ok …" / "FAIL …" lines; the exit status is non-zero on failure.
set -uo pipefail
step="${1:?step}"; shift
uid="$(id -u)"
export XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus"
SOCK="$HOME/.local/share/twake-desktop/twake-sync.sock"
fail=0
ok() { echo "ok   $*"; }
ko() { echo "FAIL $*"; fail=1; }

applog() { cat "$1/logs/app.jsonl" 2>/dev/null; }
inlog() { grep -q "$2" "$1/logs/app.jsonl" 2>/dev/null; }  # inlog <userdata> <regexp>

case "$step" in
  install)
    pkg="${1:?package}"
    # shellcheck disable=SC2024  # the install log is the user's own file
    if [ -f /etc/debian_version ]; then
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --allow-downgrades "$pkg" >/tmp/tdesk-install.log 2>&1 || { tail -20 /tmp/tdesk-install.log; ko "apt install $pkg"; exit 1; }
      ok "apt install: $(dpkg-query -W -f '${Package} ${Version}' twake-desktop-ng)"
      dpkg -s fuse3 >/dev/null 2>&1 && ok "fuse3 installed (dependency)" || ko "fuse3 missing"
    else
      # shellcheck disable=SC2024
      sudo dnf install -y -q "$pkg" >/tmp/tdesk-install.log 2>&1 || { tail -20 /tmp/tdesk-install.log; ko "dnf install $pkg"; exit 1; }
      ok "dnf install: $(rpm -q twake-desktop-ng)"
      rpm -q fuse3 >/dev/null 2>&1 && ok "fuse3 installed (dependency)" || ko "fuse3 missing"
    fi
    [ -x /usr/bin/twake-desktop-ng ] && ok "/usr/bin/twake-desktop-ng -> $(readlink -f /usr/bin/twake-desktop-ng)" || ko "/usr/bin/twake-desktop-ng"
    v="$(/usr/bin/twake-sync --version 2>&1)" && ok "/usr/bin/twake-sync: $v" || ko "twake-sync --version: $v"
    [ -f /usr/lib/systemd/user/twake-sync.service ] && ok "unit /usr/lib/systemd/user/twake-sync.service" || ko "unit file missing"
    out="$(systemd-analyze --user verify /usr/lib/systemd/user/twake-sync.service 2>&1)" && ok "systemd-analyze verify" || ko "systemd-analyze verify: $out"
    grep -q '^Name=Twake Desktop NG' /usr/share/applications/twake-desktop-ng.desktop && ok "desktop entry" || ko "desktop entry"
    [ -f /usr/share/icons/hicolor/256x256/apps/twake-desktop-ng.png ] && ok "icons (hicolor)" || ko "icons"
    ;;

  service)
    [ -s "$HOME/.config/tdesk-smoke/tok.json" ] || { ko "no token file"; exit 1; }
    # Never touch twake-sync.service itself: it belongs to the app (or to a demo) on this machine. The packaged
    # unit file runs under another name, unchanged except its environment file (smoke-test settings).
    unit=tdesk-pkg-sync.service
    mkdir -p "$HOME/.config/systemd/user"
    printf 'TWAKE_TOKEN_FILE=%s\nTWAKE_MOUNT=%s\n' "$HOME/.config/tdesk-smoke/tok.json" "$HOME/TwakeDriveNG" > "$HOME/.config/tdesk-smoke/twake-sync.env"
    sed 's#^EnvironmentFile=.*#EnvironmentFile=%h/.config/tdesk-smoke/twake-sync.env#' /usr/lib/systemd/user/twake-sync.service > "$HOME/.config/systemd/user/$unit"
    if ! systemctl --user is-active -q "$unit" && /usr/bin/twake-sync rpc status >/dev/null 2>&1; then
      ko "another twake-sync already serves $SOCK: not starting a second one"; exit 1
    fi
    systemctl --user daemon-reload
    systemctl --user restart "$unit"
    sleep 1; for _ in $(seq 1 60); do /usr/bin/twake-sync rpc status >/dev/null 2>&1 && break; sleep 0.5; done
    [ -S "$SOCK" ] && ok "service $unit: socket $SOCK (mode $(stat -c %a "$SOCK"))" || { ko "no socket $SOCK"; systemctl --user status "$unit" --no-pager | tail -15; exit 1; }
    st="$(/usr/bin/twake-sync rpc status 2>&1)"
    grep -q '"state"' <<<"$st" && ok "rpc status: $(tr -d '\n' <<<"$st" | grep -o '"state": *"[a-z_]*"')" || ko "rpc status: $st"
    ;;

  app)
    unit="${1:?unit}" exe="${2:?exe}" ud="${3:?userdata}" restart="${4:-0}"; shift 4
    systemctl --user stop "$unit" 2>/dev/null; systemctl --user reset-failed "$unit" 2>/dev/null
    for _ in $(seq 1 20); do [ "$(systemctl --user show -p LoadState --value "$unit")" = loaded ] || break; sleep 0.5; done
    # An AppImage that updates itself exits and relaunches the new version as a child: RemainAfterExit keeps the
    # unit active when the first process exits; KillMode=mixed: a stop still ends every process of the unit.
    systemd-run --user --unit="$unit" --collect -p KillMode=mixed -p RemainAfterExit=yes \
      -E TDESK_USER_DATA="$ud" -E TDESK_UPDATE_DELAY_S=3 -E TDESK_UPDATE_INTERVAL_S="${TDESK_UPDATE_INTERVAL_S:-20}" \
      -E TDESK_UPDATE_RESTART="$restart" -- "$exe" "$@" >/dev/null && ok "started $unit: $exe $*" || ko "systemd-run $unit"
    ;;

  check)
    kind="${1:?pkg|appimage}" ud="${2:?userdata}" want="${3:?version}"
    for _ in $(seq 1 30); do inlog "$ud" "\"event\":\"start\".*\"version\":\"$want\"" && break; sleep 1; done
    inlog "$ud" "\"event\":\"start\".*\"version\":\"$want\"" && ok "app started, version $want (app log)" || ko "no start event for $want"
    # The Electron main process: executable of the installed package (deb/rpm) or inside the mounted AppImage,
    # no --type= switch. (Not by cgroup: Chromium moves its main process into its own systemd scope; not by
    # /proc/<pid>/environ: Chromium overwrites it with its process titles.)
    main=""
    for p in $(pgrep -f 'twake-desktop-ng'); do
      exe="$(readlink "/proc/$p/exe")"
      case "$kind:$exe" in "pkg:/opt/Twake Desktop NG/twake-desktop-ng"|appimage:/tmp/.mount_*/twake-desktop-ng) ;; *) continue ;; esac
      grep -q -- '--type=' "/proc/$p/cmdline" 2>/dev/null && continue
      main="$p"; break
    done
    [ -n "$main" ] && ok "main process $main: $(tr '\0' ' ' < /proc/$main/cmdline | cut -c1-120)" || ko "app process not found"
    sleep 2
    items="$(gdbus call --session --dest org.kde.StatusNotifierWatcher --object-path /StatusNotifierWatcher \
      --method org.freedesktop.DBus.Properties.Get org.kde.StatusNotifierWatcher RegisteredStatusNotifierItems 2>/dev/null || true)"
    if [ -z "$items" ]; then
      echo "note: no StatusNotifierWatcher on the session bus (GNOME without the AppIndicator extension): the app shows its Activity window instead of a tray icon"
    else
      found=""
      for it in $(grep -o "'[^']*'" <<<"$items" | tr -d "'"); do
        name="${it%%[@/]*}"
        pid="$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
          --method org.freedesktop.DBus.GetConnectionUnixProcessID "$name" 2>/dev/null | grep -o '[0-9]\+' | tail -1)"
        [ -n "$pid" ] && [ "$pid" = "$main" ] && found="$it"
      done
      [ -n "$found" ] && ok "tray icon registered (StatusNotifierItem $found)" || ko "no tray item owned by pid $main (items: $items)"
    fi
    applog "$ud" | grep -o '"event":"update-[a-z-]*"[^}]*' | tail -3 | sed 's/^/info /'
    ;;

  wait-log)
    ud="${1:?userdata}" ev="${2:?event}" want="${3:?version}" t="${4:-180}"
    for _ in $(seq 1 "$t"); do inlog "$ud" "\"event\":\"$ev\".*\"version\":\"$want\"" && { ok "$ev $want"; exit 0; }; sleep 1; done
    ko "no $ev $want after ${t}s"; applog "$ud" | grep update | tail -5
    ;;

  logs)
    ud="${1:?userdata}"; shift
    echo "### app log ($ud/logs/app.jsonl)"; applog "$ud" | tail -60
    for u in "$@"; do echo "### journalctl --user -u $u"; journalctl --user -u "$u" --no-pager -n 60 -o short-iso 2>/dev/null; done
    ;;

  stop)
    for u in "$@"; do
      systemctl --user stop "$u" 2>/dev/null
      # A self-updated AppImage is relaunched outside the unit (Chromium moves it into its own scope).
      if [ "$u" = tdesk-appimage ]; then
        for p in $(pgrep -f '/tmp/\.mount_twake'); do
          case "$(readlink "/proc/$p/exe")" in /tmp/.mount_twake*/twake-desktop-ng) kill "$p" 2>/dev/null ;; esac
        done
      fi
    done
    ok "stopped $*"
    ;;
  cleanup)
    systemctl --user stop tdesk-pkg-sync.service 2>/dev/null
    rm -rf "$HOME/.config/tdesk-smoke" "$HOME/.cache/tdesk-smoke" "$HOME/.config/systemd/user/tdesk-pkg-sync.service"
    rmdir "$HOME/TwakeDriveNG" 2>/dev/null
    systemctl --user daemon-reload; systemctl --user reset-failed tdesk-pkg-sync.service 2>/dev/null
    ok "smoke-test files removed (package and AppImage kept)"
    ;;
  *) echo "unknown step $step" >&2; exit 2 ;;
esac
exit $fail
