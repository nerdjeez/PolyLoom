#!/usr/bin/env bash
set -euo pipefail
IFACE="br-dvnet"
CMD="${1:-status}"
DELAY="${2:-2ms}"
RATE="${3:-1gbit}"

ip link show "$IFACE" >/dev/null 2>&1 || { echo "Error: interface $IFACE tidak ditemukan."; exit 1; }

case "$CMD" in
  on)
    sudo tc qdisc replace dev "$IFACE" root netem delay "$DELAY" rate "$RATE"
    echo "[netem] ON -> $IFACE (delay=$DELAY, rate=$RATE)"
    ;;
  off)
    sudo tc qdisc del dev "$IFACE" root 2>/dev/null || true
    echo "[netem] OFF -> $IFACE kembali ke baseline lokal"
    ;;
  status)
    tc qdisc show dev "$IFACE"
    ;;
  *)
    echo "Usage: $0 {on [delay] [rate]|off|status}"; exit 1
    ;;
esac
