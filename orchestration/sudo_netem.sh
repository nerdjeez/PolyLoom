#!/usr/bin/env bash
# =============================================================================
#  sudo_netem.sh — wrapper AMAN untuk `tc netem` pada bridge `br-dvnet`
# -----------------------------------------------------------------------------
#  Memvalidasi keberadaan interface `br-dvnet`, lalu mendelegasikan ke
#  `scripts/netem.sh {on [delay] [rate]|off|status}`. Perintah `on`/`off`
#  MEMBUTUHKAN sudo, jadi langkah ini harus dijalankan USER dari terminal
#  (bukan dari sesi agent yang tidak punya TTY/password sudo).
#
#  Pemakaian:
#      bash orchestration/sudo_netem.sh status                 # cek qdisc (tanpa sudo)
#      bash orchestration/sudo_netem.sh on 2ms 1gbit           # aktifkan (butuh sudo)
#      bash orchestration/sudo_netem.sh off                    # matikan (butuh sudo)
#      bash orchestration/sudo_netem.sh on 2ms 1gbit --check   # cetak perintah saja
#
#  `--check` / `-n` / `--dry-run`: HANYA menampilkan rencana perintah; tidak
#  menjalankan sudo/tc sama sekali.
#
#  Exit code: 0 sukses/OK; 1 gagal (interface tidak ada, perintah netem gagal).
#  Script ini tidak menyentuh docker/git dan tidak pernah `docker compose down`.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
cd "$ROOT" || { echo "[FAIL] tidak bisa masuk project root: $ROOT" >&2; exit 1; }

export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:/usr/sbin:/sbin:$PATH"

IFACE="${DV_NETEM_IFACE:-br-dvnet}"
NETEM_SH="$ROOT/scripts/netem.sh"

info() { printf '[INFO] %s\n' "$*"; }
ok()   { printf '[OK]   %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
fail() { printf '[FAIL] %s\n' "$*" >&2; }

usage() {
  cat <<EOF
Penggunaan: bash orchestration/sudo_netem.sh <on [delay] [rate]|off|status> [--check]

  status                       tampilkan qdisc aktif pada ${IFACE} (tanpa sudo)
  on [delay] [rate]            sudo tc qdisc replace dev ${IFACE} root netem delay <delay> rate <rate>
                               (default: delay=2ms rate=1gbit; butuh sudo → jalankan dari terminal user)
  off                          sudo tc qdisc del dev ${IFACE} root
  --check, -n, --dry-run       hanya cetak perintah yang akan dijalankan (TANPA sudo)

Catatan:
  * Wrapper memvalidasi interface ${IFACE} lebih dulu; bila belum ada, nyalakan stack:
        cd ~/dv-middleware && docker compose up -d
  * Profil netem pada matriks full butuh mediator dijalankan ulang dengan DV_PROFILE=netem:
        DV_PROFILE=netem bash orchestration/start_mediator.sh restart
EOF
}

# ---------------------------------------------------------------- argumen ----
CHECK=0
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    -h|--help|help|usage) usage; exit 0 ;;
    -n|--check|--dry-run) CHECK=1 ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done

CMD="${POSITIONAL[0]:-status}"
DELAY="${POSITIONAL[1]:-2ms}"
RATE="${POSITIONAL[2]:-1gbit}"

case "$CMD" in
  on|off|status) ;;
  *)
    fail "perintah tidak dikenal: $CMD"
    usage >&2
    exit 1
    ;;
esac
if [ "$CMD" = "on" ] && [ "${#POSITIONAL[@]}" -gt 3 ]; then
  fail "terlalu banyak argumen: ${POSITIONAL[*]}"
  usage >&2
  exit 1
fi

# ------------------------------------------------------- validasi prasyarat --
if [ ! -f "$NETEM_SH" ]; then
  fail "$NETEM_SH tidak ditemukan — tidak bisa mendelegasikan netem."
  exit 1
fi
if ! command -v tc >/dev/null 2>&1; then
  fail "tc (iproute2) tidak ditemukan di PATH. Pasang: sudo apt-get install -y iproute2"
  exit 1
fi
if ! command -v ip >/dev/null 2>&1; then
  fail "ip (iproute2) tidak ditemukan di PATH."
  exit 1
fi

IFACE_OK=0
if ip link show "$IFACE" >/dev/null 2>&1; then
  IFACE_OK=1
  info "interface ${IFACE} ditemukan"
else
  fail "interface ${IFACE} TIDAK ditemukan."
  fail "Nyalakan stack DBMS lebih dulu (user, dari terminal): cd ~/dv-middleware && docker compose up -d"
fi

# ------------------------------------------------------------- mode check ----
plan() {
  echo
  echo "=== RENCANA ${CMD} (mode --check: tidak ada sudo yang dijalankan) ==="
  echo "# prasyarat : ip link show ${IFACE}"
  case "$CMD" in
    on)
      echo "# delegasi  : bash ${NETEM_SH} on ${DELAY} ${RATE}"
      echo "sudo tc qdisc replace dev ${IFACE} root netem delay ${DELAY} rate ${RATE}"
      ;;
    off)
      echo "# delegasi  : bash ${NETEM_SH} off"
      echo "sudo tc qdisc del dev ${IFACE} root"
      ;;
    status)
      echo "# delegasi  : bash ${NETEM_SH} status"
      echo "tc qdisc show dev ${IFACE}    # status tidak butuh sudo"
      ;;
  esac
  echo
  echo "Jalankan perintah di atas dari terminal user Anda (password sudo diminta)."
  if [ "$CMD" != "status" ]; then
    echo "Untuk mematikan setelah selesai: bash orchestration/sudo_netem.sh off"
  fi
}

if [ "$CHECK" = "1" ]; then
  [ "$IFACE_OK" = "1" ] || { plan; fail "--check: interface ${IFACE} belum ada, perintah on/off pasti gagal."; exit 1; }
  plan
  echo
  ok "--check selesai: perintah netem ${CMD} ditampilkan, TIDAK dijalankan."
  exit 0
fi

# -------------------------------------------------------- eksekusi delegasi --
if [ "$CMD" = "status" ]; then
  info "qdisc pada ${IFACE} (tanpa sudo):"
  tc qdisc show dev "$IFACE" 2>/dev/null || true
  if tc qdisc show dev "$IFACE" 2>/dev/null | grep -q 'netem'; then
    ok "status: netem AKTIF pada ${IFACE}"
    exit 0
  fi
  ok "status: netem TIDAK aktif (baseline lokal) pada ${IFACE}"
  exit 0
fi

# on/off → butuh sudo. Delegasikan ke scripts/netem.sh (yang memanggil sudo);
# bila dijalankan dari terminal user, sudo akan meminta password secara interaktif.
info "perintah '${CMD}' membutuhkan sudo — jalankan dari terminal user."
info "delegasi: bash ${NETEM_SH} ${CMD} ${DELAY} ${RATE}"

set +e
bash "$NETEM_SH" "$CMD" "$DELAY" "$RATE"
RC=$?
set -e

if [ "$RC" -ne 0 ]; then
  fail "netem ${CMD} gagal (exit ${RC})."
  fail "Kemungkinan sebab: sudo tanpa TTY/password, atau interface ${IFACE} berubah."
  fail "Jalankan manual di terminal user: bash ${ROOT}/orchestration/sudo_netem.sh ${CMD} ${DELAY} ${RATE}"
  exit "$RC"
fi

# Verifikasi keadaan akhir tanpa sudo.
QOUT="$(tc qdisc show dev "$IFACE" 2>/dev/null || true)"
printf '%s\n' "$QOUT" | sed 's/^/    /'
if [ "$CMD" = "on" ]; then
  if printf '%s' "$QOUT" | grep -q 'netem'; then
    ok "netem ON pada ${IFACE} (delay=${DELAY}, rate=${RATE})"
  else
    fail "perintah on selesai tetapi qdisc netem tidak terlihat pada ${IFACE}"
    exit 1
  fi
else
  if printf '%s' "$QOUT" | grep -q 'netem'; then
    fail "perintah off selesai tetapi qdisc netem masih ada pada ${IFACE}"
    exit 1
  fi
  ok "netem OFF pada ${IFACE} (baseline lokal kembali)"
fi
