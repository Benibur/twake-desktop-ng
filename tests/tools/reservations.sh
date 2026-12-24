#!/usr/bin/env bash
# Tests of the VM reservations (bin/lib/reservation.sh, `bin/stream vm …`, the guards of bin/vm, bin/vm-windows,
# bin/deploy-vms, bin/deploy-windows), in a temporary TDESK_RESERVATIONS directory. Never reaches a VM: every
# guarded command tested here is one that must be REFUSED before acting. Usage: tests/tools/reservations.sh
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 2
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export TDESK_RESERVATIONS="$T/res"
unset TDESK_VM_FORCE TDESK_RES_WARNED
fail=0; n=0
ok() { n=$((n + 1)); echo "  ok   $*"; }
ko() { n=$((n + 1)); echo "  FAIL $*"; fail=$((fail + 1)); }
expect() { local want="$1" label="$2"; shift 2; "$@" >"$T/out" 2>&1; local rc=$?
  if [ "$rc" = "$want" ]; then ok "$label"; else ko "$label (exit $rc, want $want): $(tr '\n' ' ' < "$T/out")"; fi; }
field() { sed -n "s/^$2=//p" "$TDESK_RESERVATIONS/vm-$1"; }
S=bin/stream

echo "== reserve / release"
expect 0 "reserve a free VM" env TDESK_STREAM=alpha $S vm reserve fedora alpha
[ "$(field fedora owner)" = alpha ] && ok "file records the owner" || ko "owner field"
expect 3 "another stream cannot reserve it (exit 3)" $S vm reserve fedora beta
grep -q "reserved: alpha since" "$T/out" && ok "refusal names the holder" || ko "refusal message: $(cat "$T/out")"
expect 0 "the holder reserves again (renewal)" $S vm reserve fedora alpha
expect 0 "Ben can reserve (owner \"ben\")" $S vm reserve windows ben
expect 1 "invalid owner name refused" $S vm reserve ubuntu 'Bad Name'
expect 1 "unknown VM refused" $S vm reserve macos alpha
expect 3 "release by another stream refused (exit 3)" $S vm release fedora beta
expect 0 "release --force by another stream" $S vm release fedora beta --force
[ ! -e "$TDESK_RESERVATIONS/vm-fedora" ] && ok "file removed" || ko "file still there"
expect 0 "release of a free VM is a no-op" $S vm release fedora alpha

echo "== expiry (stale after TDESK_RESERVATION_TTL, default 2 h)"
now=$(date +%s)
printf 'owner=alpha\nsince=%s\nrenewed=%s\n' $((now - 9000)) $((now - 7300)) > "$TDESK_RESERVATIONS/vm-ubuntu"
st="$($S vm status)"; grep -q '^ubuntu: alpha since .*STALE' <<<"$st" && ok "status flags the stale reservation" || ko "status: $st"
expect 0 "a stale reservation may be taken" $S vm reserve ubuntu beta
grep -q "stale reservation of alpha taken over" "$T/out" && ok "take-over is reported" || ko "take-over message"
[ "$(field ubuntu owner)" = beta ] && ok "new owner recorded" || ko "owner after take-over"
printf 'owner=alpha\nsince=%s\nrenewed=%s\n' $((now - 100)) $((now - 100)) > "$TDESK_RESERVATIONS/vm-ubuntu"
expect 0 "TTL is configurable (TDESK_RESERVATION_TTL=60)" env TDESK_RESERVATION_TTL=60 $S vm reserve ubuntu beta

echo "== legacy one-line format"
echo "gamma since 2026-12-24 07:41" > "$TDESK_RESERVATIONS/vm-fedora"
touch -d "@$now" "$TDESK_RESERVATIONS/vm-fedora"
st="$($S vm status)"; grep -q '^fedora: gamma since 2026-12-24 07:41' <<<"$st" && ok "legacy file read (owner, since)" || ko "legacy: $st"
expect 3 "legacy reservation still protects" $S vm reserve fedora alpha
touch -d "@$((now - 90000))" "$TDESK_RESERVATIONS/vm-fedora"
expect 3 "legacy reservation is never stale (no renewal info), even when old" $S vm reserve fedora alpha
expect 3 "legacy: VM commands of another stream refused" env TDESK_STREAM=beta $S vm check fedora
expect 0 "legacy: freed with --force" $S vm release fedora alpha --force

echo "== check / guard (caller identity)"
printf 'owner=alpha\nsince=%s\nrenewed=%s\n' $((now - 600)) $((now - 600)) > "$TDESK_RESERVATIONS/vm-fedora"
expect 0 "holder passes the check" env TDESK_STREAM=alpha $S vm check fedora
r="$(field fedora renewed)"; [ "$r" -ge "$now" ] && ok "the holder's command renewed the reservation" || ko "renewed=$r"
expect 3 "another stream is refused (exit 3)" env TDESK_STREAM=beta $S vm check fedora
grep -q "refused: VM fedora is reserved by alpha" "$T/out" && grep -q "you are: beta" "$T/out" && ok "refusal explains who and how" || ko "message: $(cat "$T/out")"
expect 0 "TDESK_VM_FORCE=1 bypasses (with a warning)" env TDESK_STREAM=beta TDESK_VM_FORCE=1 $S vm check fedora
grep -q "warning: TDESK_VM_FORCE=1" "$T/out" && ok "force is warned" || ko "force warning"
rm -f "$TDESK_RESERVATIONS/vm-windows"
expect 0 "free VM allowed" env TDESK_STREAM=beta $S vm check windows
grep -q "warning: VM windows is not reserved" "$T/out" && ok "free VM: warning suggests reserving" || ko "free warning"
printf 'owner=alpha\nsince=%s\nrenewed=%s\n' $((now - 600)) $((now - 600)) > "$TDESK_RESERVATIONS/vm-fedora"
expect 0 "stale reservation of another stream: allowed" env TDESK_STREAM=beta TDESK_RESERVATION_TTL=60 $S vm check fedora
grep -q "stale reservation by alpha" "$T/out" && ok "stale: warned" || ko "stale warning"
# Unidentified caller (no TDESK_STREAM, not in a stream worktree): sourced library, repo = a non-git directory.
expect 3 "unidentified caller refused on a reserved VM" env -u TDESK_STREAM TDESK_RES_REPO="$T" bash -c '. bin/lib/reservation.sh; res_guard fedora'
grep -q "you are: unidentified" "$T/out" && ok "unidentified is said" || ko "unidentified message"
# Identity inferred from the worktree's branch stream/<name>.
git init -q -b stream/delta "$T/wt" 2>/dev/null || { git init -q "$T/wt" && git -C "$T/wt" checkout -q -b stream/delta; }
printf 'owner=delta\nsince=%s\nrenewed=%s\n' "$now" "$now" > "$TDESK_RESERVATIONS/vm-ubuntu"
expect 0 "caller inferred from branch stream/<name>" env -u TDESK_STREAM TDESK_RES_REPO="$T/wt" bash -c '. bin/lib/reservation.sh; res_guard ubuntu'

echo "== the VM scripts refuse before acting (nothing reaches a VM)"
printf 'owner=alpha\nsince=%s\nrenewed=%s\n' "$now" "$now" | tee "$TDESK_RESERVATIONS/vm-ubuntu" "$TDESK_RESERVATIONS/vm-fedora" > "$TDESK_RESERVATIONS/vm-windows"
for c in "ssh fedora true" "net fedora down" "offline ubuntu on" "offline windows on" "stop ubuntu" "resume fedora" "qmp fedora {}" "rdp-setup ubuntu"; do
  # shellcheck disable=SC2086
  expect 3 "bin/vm $c" env TDESK_STREAM=beta bin/vm $c
done
for c in "ssh echo" "stop" "unlock" "up"; do
  # shellcheck disable=SC2086
  expect 3 "bin/vm-windows $c" env TDESK_STREAM=beta bin/vm-windows $c
done
expect 3 "bin/deploy-vms --vms fedora" env TDESK_STREAM=beta bin/deploy-vms --vms fedora
expect 3 "bin/deploy-windows" env TDESK_STREAM=beta bin/deploy-windows --no-wizard
expect 3 "tests/windows/winps (through bin/vm-windows ssh)" env TDESK_STREAM=beta tests/windows/winps 'echo'
expect 3 "tests/windows/net.sh down" env TDESK_STREAM=beta tests/windows/net.sh down
expect 3 "tests/windows/deploy-dev.sh" env TDESK_STREAM=beta tests/windows/deploy-dev.sh --no-build

echo "== status --json"
$S vm status --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); assert d["vms"]["fedora"]["owner"] == "alpha" and d["vms"]["fedora"]["stale"] is False and d["ttl"] == 7200, d' \
  && ok "valid JSON with owner, since, renewed, stale" || ko "status --json"
rm -f "$TDESK_RESERVATIONS"/vm-*
$S vm status --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); assert all(v is None for v in d["vms"].values()), d' \
  && ok "free VMs are null" || ko "status --json free"

echo; echo "=== reservations: $((n - fail))/$n ok ==="
[ "$fail" = 0 ]
