#!/bin/bash
# run.sh <adhoc|dev> <command> [max seconds]: runs one command of the trial app through LaunchServices, so that the app
# itself, not the terminal, is the one touching its folder (otherwise macOS asks the user for access).
#   N=<0-9>    account, and port of its fake server: 187N5 for adhoc, 187N6 for dev (default 6)
#   WINDOW=1   with "all": also opens a Finder window on the folder
cd "$(dirname "$0")" || exit 1
V="${1:?adhoc|dev}"; C="${2:?command}"; T="${3:-60}"; port="187${N:-6}5"; [ "$V" = dev ] && port="187${N:-6}6"
mkdir -p logs; O="logs/$V-$C-$port"; rm -f "$O.err"; : > "$O.txt"; run="Twake Spike $V.app/Contents/MacOS/TwakeSpike $C $port"
open -n -g --stdout "$PWD/$O.txt" --stderr "$PWD/$O.err" "$HOME/Applications/Twake Spike $V.app" --args "$C" "$port" ${WINDOW:+window}
sleep 0.7; for ((i = 0; i < T * 5; i++)); do pgrep -f "$run" >/dev/null || break; sleep 0.2; done
pgrep -f "$run" >/dev/null && echo "(still running after $T s)"
cat "$O.txt" "$O.err" 2>/dev/null
