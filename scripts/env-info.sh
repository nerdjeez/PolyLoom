#!/usr/bin/env bash
set -euo pipefail
BUN_CPUS="8-11"
K6_CPUS="15"

cat <<EOF
=== Benchmark Execution Commands ===
Middleware (Bun) : taskset -c ${BUN_CPUS} bun run src/index.ts
Load Gen (k6)    : taskset -c ${K6_CPUS} k6 run benchmarks/script.js
Netem LAN (4ms)  : ./scripts/netem.sh on 2ms 1gbit
Netem Off        : ./scripts/netem.sh off
Cold Cache Reset : sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
Disable Swap     : sudo swapoff -a   # aktifkan kembali: sudo swapon -a
EOF
