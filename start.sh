#!/usr/bin/env bash
# DSH Movie stack startup (idempotent — anything already running is left alone):
#   1. systemd user services: dsh-postgre (5432) then dsh-synapse (8008)
#   2. DSH server: identity listener 8787 + movie gateway 8788 (pnpm start:web)
#   3. web client: vite dev server 5173 (pnpm dev:web)
# The local ComfyUI engine (:8188) is deliberately NOT started here — its
# lifecycle is owned by server/comfy_start.sh / comfy_stop.sh and by the Supply
# page Connect/Disconnect buttons. Companion: stop.sh.
# The two app processes are daemonized (setsid + nohup); their output lands in
# logs/gateway.log and logs/vite.log. Companion: stop.sh.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$ROOT/logs"
mkdir -p "$LOG_DIR"
FAIL=0

# Reverse-DNS (PTR) stall guard — NO ROOT REQUIRED.
# The gateway's native stack runs synchronous getnameinfo() PTR lookups of this
# machine's OWN private IPs (ZeroTier 10.188.8.149, wifi 192.168.0.120) on the
# main thread at boot. Those IPs have no PTR record and are absent from
# /etc/hosts, so glibc falls through to the public resolvers in /etc/resolv.conf.
# While the Clash-Meta TUN is up (DNS routed `via 198.18.0.2 dev Meta table
# 2022`) each query black-holes for the full 5s timeout x 2 attempts x 2
# nameservers = ~20s per lookup; ~16 lookups = ~320s of frozen event loop. The
# symptom is a slash command (/status, /clear) that clears the input, appears to
# vanish, then fires minutes later once the loop unblocks. RES_OPTIONS is read by
# glibc from the environment (no sudo) and caps each failed lookup at ~1s,
# cutting the freeze ~10x. The PERMANENT fix is to add the own IPs to /etc/hosts
# (sudo) and/or fully quit the Clash-Meta TUN so PTR no longer black-holes.
export RES_OPTIONS="timeout:1 attempts:1"

# Launch-control env for the Comfy backends. dsh-app-boot rejects DSH_* inside
# server/.env, so they are exported here (gitignored server/comfy.env) instead.
if [ -f "$ROOT/server/comfy.env" ]; then
  # shellcheck disable=SC1091
  . "$ROOT/server/comfy.env"
fi

# The cordis core credentials seam resolves `apiKeyEnv` (BAILIAN_API_KEY) from
# the PROCESS environment, while the plugin legs read server/.env from disk by
# themselves. Without exporting .env here the daemonized gateway boots with an
# empty key: every text/router turn fails (boot warm-up FAILED, silent clarify
# turns) even though the key itself is valid on the Bailian host.
if [ -f "$ROOT/server/.env" ]; then
  # shellcheck disable=SC1091
  set -a
  . "$ROOT/server/.env"
  set +a
fi

port_up() { ss -ltn 2>/dev/null | grep -q ":$1 "; }

wait_port() { # $1 port, $2 label, $3 timeout seconds
  local _
  for _ in $(seq 1 "$3"); do
    if port_up "$1"; then echo "  ok   $2 listening on :$1"; return 0; fi
    sleep 1
  done
  echo "  FAIL $2 did not open :$1 within ${3}s — check $LOG_DIR"; FAIL=1; return 1
}

echo "── 1/3 systemd user services (postgres → synapse)"
if ! systemctl --user start dsh-postgre.service; then echo "  FAIL dsh-postgre did not start"; FAIL=1; fi
if ! systemctl --user start dsh-synapse.service; then echo "  FAIL dsh-synapse did not start"; FAIL=1; fi
wait_port 5432 postgres 15
wait_port 8008 synapse 30

echo "── 2/3 DSH server (identity :8787 + gateway :8788)"
if port_up 8788; then
  echo "  skip gateway already running on :8788"
else
  cd "$ROOT" || exit 1
  setsid nohup pnpm start:web >"$LOG_DIR/gateway.log" 2>&1 </dev/null &
  disown
  wait_port 8788 gateway 60
fi

echo "── 3/3 web client (vite :5173)"
if port_up 5173; then
  echo "  skip vite already running on :5173"
else
  cd "$ROOT" || exit 1
  setsid nohup pnpm dev:web >"$LOG_DIR/vite.log" 2>&1 </dev/null &
  disown
  wait_port 5173 vite 60
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "DSH Movie up → http://127.0.0.1:5173 (logs: $LOG_DIR)"
else
  echo "DSH Movie started with failures — inspect $LOG_DIR and re-run ./start.sh"
fi
exit "$FAIL"
