# shellcheck shell=bash
# Twake Desktop NG — reservations of the shared test VMs (ubuntu, fedora, windows), sourced by bin/stream, bin/vm,
# bin/vm-windows, bin/deploy-vms, bin/deploy-windows. Rules: docs/organisation.md § 3.
# One file per VM in $TDESK_RESERVATIONS (default ~/.config/tdesk/reservations/vm-<vm>):
#   owner=<stream or "ben">   since=<epoch>   renewed=<epoch>
# (the former one-line format "<owner> since YYYY-MM-DD HH:MM", written by older checkouts of bin/stream, is still
# read; it carries no renewal, so it is never considered stale: only --force frees it). A reservation not renewed for
# $TDESK_RESERVATION_TTL seconds (default 7200 = 2 h) is stale: anyone may take it. The holder renews it simply by
# running VM commands (res_guard). The caller is $TDESK_STREAM, or the stream of the current worktree's branch
# (stream/<name>; worktree of $TDESK_RES_REPO, default the current directory), or nobody.

TDESK_RES_DIR="${TDESK_RESERVATIONS:-$HOME/.config/tdesk/reservations}"
TDESK_RES_TTL="${TDESK_RESERVATION_TTL:-7200}"
TDESK_VMS="ubuntu fedora windows"
RES_OWNER="" RES_SINCE="" RES_RENEWED="" RES_LEGACY=0

res_valid_name() { [[ "$1" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]]; }
res_valid_vm() { [[ " $TDESK_VMS " == *" $1 "* ]]; }
res_file() { echo "$TDESK_RES_DIR/vm-$1"; }
res_now() { date +%s; }
res_fmt() { date -d "@$1" '+%F %H:%M'; }

# Runs "$@" while holding the reservations' lock (serialises reserve / renew / release).
res_locked() {
  mkdir -p "$TDESK_RES_DIR" && chmod 700 "$TDESK_RES_DIR"
  ( flock -w 10 9 || { echo "reservations: lock busy ($TDESK_RES_DIR/.lock)" >&2; exit 1; }; "$@" ) 9>>"$TDESK_RES_DIR/.lock"
}

# res_read <vm>: fills RES_OWNER, RES_SINCE, RES_RENEWED (epochs); returns 1 when the VM is free.
res_read() {
  local f first k v mtime
  f="$(res_file "$1")"; RES_OWNER="" RES_SINCE="" RES_RENEWED="" RES_LEGACY=0
  [ -s "$f" ] || return 1
  mtime="$(stat -c %Y "$f")"
  first="$(head -1 "$f")"
  if [[ "$first" == owner=* ]]; then
    while IFS='=' read -r k v; do
      case "$k" in owner) RES_OWNER="$v" ;; since) RES_SINCE="$v" ;; renewed) RES_RENEWED="$v" ;; esac
    done < "$f"
  else
    RES_LEGACY=1
    RES_OWNER="${first%% *}"
    RES_SINCE="$(date -d "${first#* since }" +%s 2>/dev/null || true)"
  fi
  [[ "$RES_RENEWED" =~ ^[0-9]+$ ]] || RES_RENEWED="$mtime"
  [[ "$RES_SINCE" =~ ^[0-9]+$ ]] || RES_SINCE="$RES_RENEWED"
  res_valid_name "$RES_OWNER" || RES_OWNER="unknown"
  return 0
}

# After res_read: is the reservation stale (not renewed for TTL seconds)? Never for the legacy format.
res_is_stale() { [ "$RES_LEGACY" = 0 ] && [ $(( $(res_now) - RES_RENEWED )) -ge "$TDESK_RES_TTL" ]; }

# After res_read: one-line description.
res_describe() {
  local s
  s="$RES_OWNER since $(res_fmt "$RES_SINCE"), renewed $(res_fmt "$RES_RENEWED")"
  if [ "$RES_LEGACY" = 1 ]; then s+=" (old format, no renewal: never stale)"; fi
  if res_is_stale; then s+=" (STALE: not renewed for $(( ($(res_now) - RES_RENEWED) / 60 )) min, may be taken)"; fi
  echo "$s"
}

# res_write <vm> <owner> <since> <renewed> (atomic; call under res_locked).
res_write() {
  local f tmp; f="$(res_file "$1")"; tmp="$f.tmp.$$"
  printf 'owner=%s\nsince=%s\nrenewed=%s\n' "$2" "$3" "$4" > "$tmp" && mv -f "$tmp" "$f"
}

# The caller's identity: $TDESK_STREAM, else the stream of the current git worktree (branch stream/<name>).
res_caller() {
  local b
  if [ -n "${TDESK_STREAM:-}" ]; then
    if res_valid_name "$TDESK_STREAM"; then echo "$TDESK_STREAM"; else echo "warning: invalid TDESK_STREAM '$TDESK_STREAM' ignored" >&2; fi
    return 0
  fi
  b="$(git -C "${TDESK_RES_REPO:-.}" symbolic-ref --short -q HEAD 2>/dev/null || true)"
  if [[ "$b" == stream/* ]] && res_valid_name "${b#stream/}"; then echo "${b#stream/}"; fi
}

# Renews <vm>'s reservation if <owner> still holds it (at most once a minute: cheap for scripts calling bin/vm
# ssh in loops).
_res_renew() {
  res_read "$1" || return 0
  [ "$RES_OWNER" = "$2" ] || return 0
  [ $(( $(res_now) - RES_RENEWED )) -ge 60 ] || return 0
  res_write "$1" "$2" "$RES_SINCE" "$(res_now)"
}
res_renew() { res_locked _res_renew "$1" "$2"; }

# res_guard <vm>: may the caller act on <vm>? Returns 0 (and renews the caller's reservation) or prints why not
# and returns 3. Free VM: allowed, with a warning (once per process tree). Stale reservation of another stream:
# allowed, with a warning. TDESK_VM_FORCE=1: allowed without check (Ben's emergency switch, warned).
res_guard() {
  local vm="$1" me
  if [ "${TDESK_VM_FORCE:-0}" = 1 ]; then
    if [[ " ${TDESK_RES_WARNED:-} " != *" force-$vm "* ]]; then
      echo "warning: TDESK_VM_FORCE=1: reservation of VM $vm not checked" >&2
      export TDESK_RES_WARNED="${TDESK_RES_WARNED:-} force-$vm"
    fi
    return 0
  fi
  me="$(res_caller)"
  if ! res_read "$vm"; then
    if [[ " ${TDESK_RES_WARNED:-} " != *" $vm "* ]]; then
      echo "warning: VM $vm is not reserved; reserve it before using it: bin/stream vm reserve $vm ${me:-<stream>}" >&2
      export TDESK_RES_WARNED="${TDESK_RES_WARNED:-} $vm"
    fi
    return 0
  fi
  if [ -n "$me" ] && [ "$RES_OWNER" = "$me" ]; then
    export TDESK_STREAM="$me"   # nested scripts (bin/deploy-vms -> bin/vm ssh) inherit the identity
    res_renew "$vm" "$me" || true
    return 0
  fi
  if res_is_stale; then
    if [[ " ${TDESK_RES_WARNED:-} " != *" $vm "* ]]; then
      echo "warning: VM $vm: stale reservation by $RES_OWNER (renewed $(res_fmt "$RES_RENEWED")); take it: bin/stream vm reserve $vm ${me:-<stream>}" >&2
      export TDESK_RES_WARNED="${TDESK_RES_WARNED:-} $vm"
    fi
    return 0
  fi
  echo "refused: VM $vm is reserved by $(res_describe)." >&2
  echo "  you are: ${me:-unidentified} (set TDESK_STREAM=<stream>, or run from the stream's worktree)." >&2
  echo "  wait for its release, or ask Ben (bin/stream vm status; dashboard https://vms.tdesk.dev.sonadresse.com)." >&2
  return 3
}
