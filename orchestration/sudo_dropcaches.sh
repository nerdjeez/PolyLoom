#!/usr/bin/env bash
# =============================================================================
#  sudo_dropcaches.sh — reset page cache/dentry untuk COLD RUN (Tahap C)
# -----------------------------------------------------------------------------
#  Perintah inti (butuh root):
#
#      sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
#
#  Langkah ini menyiapkan kondisi *cold cache* pada matriks `full` (cache=cold).
#  Karena butuh sudo, script ini dijalankan USER dari terminal — bukan dari sesi
#  agent. Runner harness memanggil script ini sebelum sel bila cache=cold dan
#  `DV_ALLOW_SUDO=1` (lihat orchestration/run_matrix.sh).
#
#  Pemakaian:
#      bash orchestration/sudo_dropcaches.sh            # jalankan sync + drop_caches (butuh sudo)
#      bash orchestration/sudo_dropcaches.sh --check    # validasi saja, TIDAK menjalankan sudo
#      bash orchestration/sudo_dropcaches.sh -h         # bantuan
#
#  Mode `--check` (alias `-n`, `--dry-run`):
#    * menampilkan perintah yang akan dijalankan,
#    * memvalidasi keberadaan/permission path `/proc/sys/vm/drop_caches`,
#    * TIDAK menjalankan `echo 1 | sudo -n tee /proc/sys/vm/drop_caches`
#      maupun perintah sudo lain (hanya inspeksi path & tools).
#
#  Exit code: 0 sukses/pra-syarat lengkap; 1 gagal (path tidak ada, sudo/sync
#  tidak tersedia, atau perintah drop_caches gagal).
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
cd "$ROOT" || { echo "[FAIL] tidak bisa masuk project root: $ROOT" >&2; exit 1; }

export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:/usr/sbin:/sbin:$PATH"

DROP_FILE="/proc/sys/vm/drop_caches"
MODE="run" # run | check

info() { printf '[INFO] %s\n' "$*"; }
ok()   { printf '[OK]   %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
fail() { printf '[FAIL] %s\n' "$*" >&2; }

usage() {
  cat <<'EOF'
Penggunaan: bash orchestration/sudo_dropcaches.sh [--check]

  (tanpa argumen)  Jalankan: sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
                   BUTUH sudo → jalankan dari terminal user (untuk cold run).
  --check, -n, --dry-run
                   Validasi pra-syarat + tampilkan perintah; TIDAK menjalankan sudo.
  -h, --help       Bantuan ini.

Catatan:
  * `echo 3` = drop pagecache + dentries/inodes (cold cache untuk seluruh host).
  * Matriks full (cache=cold) memanggil ini sebelum tiap sel; pastikan
    DV_ALLOW_SUDO=1 saat menjalankan run_matrix.sh dari terminal user.
  * Dampak: sementara memperlambat I/O host sampai cache terisi kembali.
EOF
}

case "${1:-}" in
  -h|--help|help|usage) usage; exit 0 ;;
  -n|--check|--dry-run) MODE="check" ;;
  "") MODE="run" ;;
  *)
    fail "argumen tidak dikenal: $1"
    usage >&2
    exit 1
    ;;
esac

# ------------------------------------------------------------- mode check ----
check_step() {
  local label="$1"
  shift
  local rc=0
  "$@" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then
    ok "$label"
    return 0
  fi
  fail "$label"
  return 1
}

cmd_check() {
  local FAILS=0

  echo "============================================================================="
  echo " COLD RUN — cek pra-syarat drop_caches (mode --check, tanpa sudo)"
  echo "============================================================================="
  echo
  echo "Perintah yang AKAN dijalankan (tidak sekarang):"
  echo "    sync && echo 3 | sudo tee ${DROP_FILE} >/dev/null"
  echo

  check_step "kernel menyediakan ${DROP_FILE}" test -e "$DROP_FILE" || FAILS=$((FAILS + 1))
  check_step "path ${DROP_FILE} dapat ditulisi root (mode owner-only, via sudo)" \
    sh -c "[ -e '${DROP_FILE}' ] && [ ! -d '${DROP_FILE}' ]" || FAILS=$((FAILS + 1))
  check_step "direktori /proc/sys/vm ada" test -d /proc/sys/vm || FAILS=$((FAILS + 1))
  check_step "perintah sync tersedia" command -v sync || FAILS=$((FAILS + 1))
  check_step "perintah sudo tersedia" command -v sudo || FAILS=$((FAILS + 1))

  if [ -e "$DROP_FILE" ] && command -v stat >/dev/null 2>&1; then
    local attrs
    attrs="$(stat -c 'mode=%A (%a) owner=%U:%G' "$DROP_FILE" 2>/dev/null || true)"
    [ -n "$attrs" ] && info "atribut path: ${attrs} — tulis membutuhkan root (sudo)"
  fi

  echo
  info "status user: $(id -un) (uid=$(id -u))"
  if [ "$(id -u)" = "0" ]; then
    warn "user root: penulisan drop_caches bisa langsung, tetapi mode --check tetap tidak menulis."
  else
    info "user non-root: jalankan mode run dari terminal untuk memicu prompt sudo."
  fi

  echo
  echo "TIDAK dijalankan (sesuai mode --check):"
  echo "    echo 1 | sudo -n tee ${DROP_FILE}"
  echo "    echo 3 | sudo tee ${DROP_FILE} >/dev/null"
  echo
  echo "============================================================================="
  if [ "$FAILS" -gt 0 ]; then
    fail "pra-syarat cold run belum lengkap (${FAILS} masalah) — lihat [FAIL] di atas."
    return 1
  fi
  ok "pra-syarat cold run lengkap. Jalankan dari terminal user:"
  ok "    bash orchestration/sudo_dropcaches.sh"
  return 0
}

# --------------------------------------------------------------- mode run ----
cmd_run() {
  if [ ! -e "$DROP_FILE" ]; then
    fail "${DROP_FILE} tidak ada — kernel/container tidak mendukung drop_caches."
    exit 1
  fi
  if ! command -v sync >/dev/null 2>&1; then
    fail "perintah sync tidak ditemukan."
    exit 1
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    fail "perintah sudo tidak ditemukan — jalankan sebagai user dengan sudo."
    exit 1
  fi

  info "menjalankan cold-cache reset (sync + drop_caches 3) — butuh password sudo bila belum ter-cache:"
  echo "    sync && echo 3 | sudo tee ${DROP_FILE} >/dev/null"

  set +e
  sync
  echo 3 | sudo tee "$DROP_FILE" >/dev/null
  RC=$?
  set -e

  if [ "$RC" -ne 0 ]; then
    fail "drop_caches gagal (exit ${RC})."
    fail "Kemungkinan sebab: tidak ada TTY/password sudo, atau session agent tanpa hak root."
    fail "Jalankan manual di terminal user: bash ${ROOT}/orchestration/sudo_dropcaches.sh"
    exit "$RC"
  fi

  # Bukti pendukung (read-only, tanpa sudo).
  if command -v free >/dev/null 2>&1; then
    info "memori setelah drop (free -m):"
    free -m | sed 's/^/    /'
  fi
  ok "cold-cache reset selesai: page cache + dentries/inodes dibuang (nilai ${DROP_FILE} kembali 0)."
}

case "$MODE" in
  check) cmd_check ;;
  run)   cmd_run ;;
esac
