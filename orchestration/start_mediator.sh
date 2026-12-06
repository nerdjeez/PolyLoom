#!/usr/bin/env bash
# =============================================================================
#  start_mediator.sh — siklus hidup mediator dv-middleware (Tahap C harness)
# -----------------------------------------------------------------------------
#  Menyalakan mediator Bun (ElysiaJS) dengan CPU pinning eksklusif dari
#  `scripts/cpu-map.env` (default BUN_CPUS=8-11), menyimpan PID di
#  `.run/mediator.pid`, dan menunggu `GET /v1/health` mengembalikan 200.
#
#  Pemakaian:
#      bash orchestration/start_mediator.sh start     # nyalakan + tunggu health
#      bash orchestration/start_mediator.sh status    # cek PID + health (default)
#      bash orchestration/start_mediator.sh stop      # SIGTERM, SIGKILL bila perlu
#      bash orchestration/start_mediator.sh restart   # stop lalu start
#
#  Variabel lingkungan opsional:
#      DV_BASE_URL        default http://127.0.0.1:8787 (atau DV_PORT)
#      DV_HEALTH_TIMEOUT  detik tunggu health saat start (default 30)
#      DV_STOP_TIMEOUT    detik tunggu SIGTERM sebelum SIGKILL (default 10)
#      DV_PROFILE         diteruskan ke mediator (localhost|netem); restart
#                         mediator dengan DV_PROFILE=netem sebelum matriks netem.
#
#  Exit code: 0 sukses/OK, 1 gagal/tidak sehat.
#  Script ini TIDAK menyentuh docker/git dan tidak memakai sudo.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
cd "$ROOT" || { echo "[FAIL] tidak bisa masuk project root: $ROOT" >&2; exit 1; }

# PATH kanonik harness (Bun + DuckDB CLI).
export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:$PATH"

# CPU_MAP eksklusif — mediator WAJIB di-pin ke BUN_CPUS.
if [ -f scripts/cpu-map.env ]; then
  # shellcheck disable=SC1091
  . scripts/cpu-map.env
else
  echo "[WARN] scripts/cpu-map.env tidak ditemukan — memakai default BUN_CPUS=8-11" >&2
fi
BUN_CPUS="${BUN_CPUS:-8-11}"
K6_CPUS="${K6_CPUS:-15}"

RUN_DIR="$ROOT/.run"
LOG_FILE="$RUN_DIR/mediator.log"
PID_FILE="$RUN_DIR/mediator.pid"
BASE_URL="${DV_BASE_URL:-http://127.0.0.1:${DV_PORT:-8787}}"
BASE_URL="${BASE_URL%/}"
PORT_NUM="${BASE_URL##*:}"
HEALTH_URL="$BASE_URL/v1/health"
HEALTH_TIMEOUT="${DV_HEALTH_TIMEOUT:-30}"
STOP_TIMEOUT="${DV_STOP_TIMEOUT:-10}"

info() { printf '[INFO] %s\n' "$*"; }
ok()   { printf '[OK]   %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
fail() { printf '[FAIL] %s\n' "$*" >&2; }

usage() {
  cat <<EOF
Penggunaan: bash orchestration/start_mediator.sh <start|stop|status|restart>

  start    nyalakan mediator: taskset -c ${BUN_CPUS} bun run src/index.ts
           (log .run/mediator.log; PID .run/mediator.pid; tunggu /v1/health ≤ ${HEALTH_TIMEOUT}s)
  stop     SIGTERM PID → tunggu ≤ ${STOP_TIMEOUT}s → SIGKILL → hapus pidfile
  status   cek PID + /v1/health (default bila tanpa argumen); exit 0 hanya bila sehat
  restart  stop lalu start

Lingkungan: DV_BASE_URL=${BASE_URL}  BUN_CPUS=${BUN_CPUS}  DV_PROFILE=${DV_PROFILE:-localhost}
Catatan  : script tidak memakai sudo/docker; mediator adalah proses host Bun.
EOF
}

# ---------------------------------------------------------------- probes -----
health_body() {
  if command -v curl >/dev/null 2>&1; then
    curl -sf --max-time 2 "$HEALTH_URL" 2>/dev/null
    return $?
  fi
  if command -v bun >/dev/null 2>&1; then
    DV_HEALTH_URL="$HEALTH_URL" bun -e '
      const url = process.env.DV_HEALTH_URL;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (!res.ok) process.exit(1);
        process.stdout.write(await res.text());
      } catch { process.exit(1); }
    ' 2>/dev/null
    return $?
  fi
  return 1
}

health_ok() { health_body >/dev/null 2>&1; }

print_health() {
  local body
  body="$(health_body 2>/dev/null || true)"
  [ -n "$body" ] || return 0
  if command -v jq >/dev/null 2>&1; then
    printf '[INFO] health: %s\n' "$(printf '%s' "$body" | jq -c '{status,catalogVersion,profile,uptimeMs,rssMb}' 2>/dev/null || printf '%s' "$body")"
  else
    printf '[INFO] health: %s\n' "$(printf '%s' "$body" | head -c 240)"
  fi
}

read_pid() {
  [ -f "$PID_FILE" ] || return 0
  local p
  p="$(tr -dc '0-9' <"$PID_FILE" 2>/dev/null || true)"
  [ -n "$p" ] && printf '%s' "$p"
  return 0
}

pid_alive() {
  local p="${1:-}"
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null
}

port_listener() {
  ss -ltnp 2>/dev/null | grep -E ":${PORT_NUM}[[:space:]]" | head -n 1 || true
}

tail_log() {
  [ -f "$LOG_FILE" ] || return 0
  warn "tail -n 30 .run/mediator.log:"
  tail -n 30 "$LOG_FILE" | sed 's/^/    /' >&2 || true
}

wait_health() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if health_ok; then return 0; fi
    sleep 0.5
  done
  health_ok
}

# --------------------------------------------------------------- actions -----
cmd_start() {
  mkdir -p "$RUN_DIR"

  local pid
  pid="$(read_pid)"

  if pid_alive "$pid"; then
    if health_ok; then
      ok "mediator sudah berjalan & sehat (PID $pid, $BASE_URL)"
      print_health
      return 0
    fi
    info "mediator PID $pid hidup tetapi health belum OK — menunggu ≤ ${HEALTH_TIMEOUT}s…"
    if wait_health; then
      ok "mediator sehat (PID $pid, $BASE_URL)"
      print_health
      return 0
    fi
    fail "mediator PID $pid hidup tetapi /v1/health tidak OK setelah ${HEALTH_TIMEOUT}s"
    tail_log
    return 1
  fi

  if [ -f "$PID_FILE" ]; then
    warn "pidfile basi (PID '${pid:-kosong}' tidak hidup) — dibersihkan"
    rm -f "$PID_FILE"
  fi

  if health_ok; then
    warn "/v1/health OK tetapi tanpa pidfile — mediator dinyalakan di luar script ini; TIDAK start ganda."
    print_health
    return 0
  fi

  if ! command -v bun >/dev/null 2>&1; then
    fail "bun tidak ditemukan di PATH ($PATH). Jalankan: export PATH=\"\$HOME/.bun/bin:\$PATH\""
    return 1
  fi
  if ! command -v taskset >/dev/null 2>&1; then
    fail "taskset tidak ditemukan (butuh util-linux/iproute2)."
    return 1
  fi

  local busy
  busy="$(port_listener)"
  if [ -n "$busy" ]; then
    fail "port ${PORT_NUM} sudah dipakai proses lain, tetapi bukan mediator yang sehat:"
    printf '    %s\n' "$busy" >&2
    fail "hentikan proses tersebut atau ganti DV_PORT lalu ulangi."
    return 1
  fi

  : >>"$LOG_FILE"
  printf '\n===== mediator start %s (BUN_CPUS=%s, DV_PROFILE=%s) =====\n' \
    "$(date -Is)" "$BUN_CPUS" "${DV_PROFILE:-localhost}" >>"$LOG_FILE"

  info "start: taskset -c ${BUN_CPUS} bun run src/index.ts >> .run/mediator.log 2>&1 &"
  # nohup: proses tetap hidup walau shell pemanggil (terminal/agent) selesai.
  nohup taskset -c "$BUN_CPUS" bun run src/index.ts >>"$LOG_FILE" 2>&1 &
  local new_pid=$!
  printf '%s\n' "$new_pid" >"$PID_FILE"
  info "PID $new_pid ditulis ke .run/mediator.pid; menunggu /v1/health ≤ ${HEALTH_TIMEOUT}s…"

  if wait_health; then
    ok "mediator sehat di ${BASE_URL} (PID $new_pid, CPU ${BUN_CPUS})"
    print_health
    return 0
  fi

  fail "mediator gagal sehat setelah ${HEALTH_TIMEOUT}s (PID $new_pid)"
  if ! pid_alive "$new_pid"; then
    fail "proses mediator sudah mati"
  else
    warn "membersihkan proses yang gagal start (SIGTERM PID $new_pid)"
    kill -TERM "$new_pid" 2>/dev/null || true
    sleep 1
    if pid_alive "$new_pid"; then kill -KILL "$new_pid" 2>/dev/null || true; fi
  fi
  rm -f "$PID_FILE"
  tail_log
  return 1
}

cmd_stop() {
  local pid
  pid="$(read_pid)"

  if ! pid_alive "$pid"; then
    if [ -f "$PID_FILE" ]; then
      warn "pidfile basi (PID '${pid:-kosong}' tidak hidup) — dihapus"
      rm -f "$PID_FILE"
    fi
    if health_ok; then
      warn "/v1/health masih OK tetapi PID tidak dikenal — TIDAK membunuh proses milik pihak lain."
      warn "Hentikan manual (mis. 'kill <pid>') atau lewat terminal yang menjalankannya."
      return 1
    fi
    info "mediator tidak berjalan (tidak ada proses untuk dihentikan)"
    return 0
  fi

  info "SIGTERM PID $pid (graceful shutdown mediator)…"
  kill -TERM "$pid" 2>/dev/null || true

  local ticks=0
  local max_ticks=$((STOP_TIMEOUT * 10))
  while pid_alive "$pid" && [ "$ticks" -lt "$max_ticks" ]; do
    sleep 0.1
    ticks=$((ticks + 1))
  done

  if pid_alive "$pid"; then
    warn "tidak berhenti setelah ${STOP_TIMEOUT}s — SIGKILL PID $pid"
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.3
  fi

  rm -f "$PID_FILE"

  if [ -n "$(port_listener)" ]; then
    warn "proses mediator berhenti tetapi port ${PORT_NUM} masih dipakai:"
    port_listener | sed 's/^/    /' >&2 || true
    return 1
  fi

  ok "mediator berhenti (PID $pid) — port ${PORT_NUM} bebas"
  return 0
}

cmd_status() {
  local pid
  pid="$(read_pid)"

  if pid_alive "$pid"; then
    if health_ok; then
      ok "status: RUNNING & HEALTHY — PID $pid, ${BASE_URL}, BUN_CPUS=${BUN_CPUS}, K6_CPUS=${K6_CPUS}"
      print_health
      return 0
    fi
    warn "status: RUNNING (PID $pid) tetapi /v1/health TIDAK OK"
    tail_log
    return 1
  fi

  if health_ok; then
    warn "status: /v1/health OK tetapi tanpa pidfile — proses berjalan di luar script ini"
    print_health
    return 1
  fi

  info "status: mediator TIDAK berjalan (pidfile: ${PID_FILE}, ada: $([ -f "$PID_FILE" ] && echo ya || echo tidak))"
  return 1
}

cmd_restart() {
  if ! cmd_stop; then
    fail "restart dibatalkan: mediator lama tidak bisa dihentikan dengan aman."
    return 1
  fi
  cmd_start
}

# ---------------------------------------------------------------- dispatch ---
ACTION="${1:-status}"
case "$ACTION" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  status)  cmd_status ;;
  restart) cmd_restart ;;
  -h|--help|help|usage) usage ;;
  *)
    fail "argumen tidak dikenal: $ACTION"
    usage >&2
    exit 1
    ;;
esac
