#!/usr/bin/env bash
# =============================================================================
#  Wave 0 — Host preparation for `dv-middleware` benchmark environment
# -----------------------------------------------------------------------------
#  CARA PAKAI: buka terminal Linux Mint Anda dan jalankan:
#
#      bash /home/faziz/Documents/deepseek-harness/default-workspace/wave0_host.sh
#
#  Script meminta password sudo SEKALI di awal, lalu menjalankan:
#    1. batch apt (curl unzip gnupg ca-certificates iproute2 sysstat jq)
#    2. instal k6 dari repo resmi Grafana (hanya jika belum ada)
#    3. stop PostgreSQL native (port 5432 dibebaskan; DATA TIDAK dihapus)
#    4. struktur ~/dv-middleware + symlink ke workspace DSH (agar Wave 1 bisa menulis)
#    5. instal Bun (~/.bun)
#    6. instal DuckDB CLI (~/.duckdb) + PATH di ~/.bashrc
#    7. dependensi Bun (elysia zod pg mysql2 mongodb ioredis, @types/pg)
#    8. cache extension DuckDB TPC-H
#    9. verifikasi + tulis marker $WS/.wave0-done
#
#  Script IDEMPOTEN — aman dijalankan ulang bila terputus.
# =============================================================================
set -euo pipefail

HOST_USER="$(id -un)"
HOST_HOME="$HOME"
WS="/home/faziz/test-LateX/experiments"
LINK="$HOST_HOME/dv-middleware"
MARKER="$WS/.wave0-done"

say()  { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[WARN] %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m[FAIL] %s\033[0m\n' "$*" >&2; }

if [ "$HOST_USER" = "root" ]; then
  echo "ERROR: jalankan sebagai user biasa (faziz), JANGAN sebagai root/sudo." >&2
  echo "  bash $0" >&2
  exit 1
fi

rm -f "$MARKER"

say "0/9  Otorisasi sudo (masukkan password SEKALI)"
sudo -v

# Jaga timestamp sudo tetap hidup selama script berjalan (timeout default 15 menit).
if sudo -n true 2>/dev/null; then
  ( while sleep 45; do sudo -n true 2>/dev/null || exit 0; done ) &
  SUDO_KEEPALIVE=$!
  trap 'kill "$SUDO_KEEPALIVE" 2>/dev/null || true' EXIT
fi

say "1/9  Batch apt: paket dasar host"
export DEBIAN_FRONTEND=noninteractive
if ! sudo apt-get update -qq; then
  warn "apt-get update tidak tuntas (mungkin ada repo pihak ketiga yang offline) — lanjut pakai cache"
fi
sudo apt-get install -y -qq curl unzip gnupg ca-certificates iproute2 sysstat jq

say "2/9  k6 (repo resmi Grafana — hanya jika belum terpasang)"
if ! command -v k6 >/dev/null 2>&1; then
  sudo install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://dl.k6.io/key.gpg | sudo gpg --dearmor --yes -o /etc/apt/keyrings/k6-archive-keyring.gpg
  sudo chmod 0644 /etc/apt/keyrings/k6-archive-keyring.gpg
  echo "deb [signed-by=/etc/apt/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
    | sudo tee /etc/apt/sources.list.d/k6.list >/dev/null
  if ! sudo apt-get update -qq -o Dir::Etc::sourcelist="sources.list.d/k6.list" \
        -o Dir::Etc::sourceparts="-" -o APT::Get::List-Cleanup="0"; then
    warn "update repo k6 gagal langsung — coba update penuh"
    sudo apt-get update -qq || true
  fi
  sudo apt-get install -y -qq k6
fi
printf 'k6: '; k6 version

say "3/9  Hentikan PostgreSQL native (port 5432 bebas; data TIDAK dihapus)"
sudo systemctl stop postgresql 2>/dev/null || true
sleep 1
PG_BUSY=0
for p in 5432 3306 27017 6379; do
  if ss -tulpn 2>/dev/null | grep -qE ":${p}[[:space:]]"; then
    echo "  port ${p}: MASIH DIPAKAI"
    ss -tulpn 2>/dev/null | grep -E ":${p}[[:space:]]" | sed 's/^/    /'
    if [ "$p" = "5432" ]; then PG_BUSY=1; fi
  else
    echo "  port ${p}: FREE"
  fi
done
pg_lsclusters 2>/dev/null | sed 's/^/  /' || true
if [ "$PG_BUSY" = "1" ]; then
  fail "port 5432 masih dipakai setelah stop PostgreSQL native"
  exit 1
fi

say "4/9  Struktur direktori + symlink ~/dv-middleware -> workspace"
mkdir -p "$WS"/{src,scripts,datasets,benchmarks}
if [ -L "$LINK" ]; then
  ln -sfn "$WS" "$LINK"
elif [ -e "$LINK" ]; then
  if rmdir "$LINK" 2>/dev/null; then
    ln -s "$WS" "$LINK"
  else
    fail "$LINK sudah ada dan bukan direktori kosong; pindahkan dulu lalu ulangi."
    exit 1
  fi
else
  ln -s "$WS" "$LINK"
fi
echo "  $LINK -> $(readlink -f "$LINK")"

say "5/9  Bun runtime"
export BUN_INSTALL="$HOST_HOME/.bun"
if [ ! -x "$BUN_INSTALL/bin/bun" ]; then
  curl -fsSL https://bun.sh/install | bash
fi
export PATH="$BUN_INSTALL/bin:$PATH"
command -v bun >/dev/null || { fail "bun tidak ditemukan setelah instalasi"; exit 1; }
printf 'bun: '; bun --version

say "6/9  DuckDB CLI + PATH"
mkdir -p "$HOST_HOME/.local/bin"
DUCKDB_BIN="$HOST_HOME/.duckdb/cli/latest/duckdb"
if [ ! -x "$DUCKDB_BIN" ]; then
  curl -fsSL https://install.duckdb.org | sh
fi
if [ ! -x "$DUCKDB_BIN" ]; then
  fail "duckdb binary tidak ditemukan di $DUCKDB_BIN"
  exit 1
fi
if ! grep -qF '.duckdb/cli/latest' "$HOST_HOME/.bashrc" 2>/dev/null; then
  printf '\n# DuckDB CLI\nexport PATH="$HOME/.duckdb/cli/latest:$PATH"\n' >> "$HOST_HOME/.bashrc"
  echo "  PATH DuckDB ditambahkan ke ~/.bashrc"
fi
printf 'duckdb: '; "$DUCKDB_BIN" --version

say "7/9  Dependensi Bun (backend Elysia)"
cd "$LINK"
if [ ! -f package.json ]; then bun init -y >/dev/null; fi
bun add elysia zod pg mysql2 mongodb ioredis
bun add -d @types/pg

say "8/9  Cache extension DuckDB TPC-H (~/.duckdb/extensions)"
"$DUCKDB_BIN" -c "INSTALL tpch; LOAD tpch; SELECT 42 AS tpch_ok;" >/dev/null
echo "  extension tpch siap"

say "9/9  Verifikasi akhir Wave 0"
{
  echo "wave0_completed_at=$(date -Is)"
  echo "host=$(hostname)"
  echo "user=$HOST_USER"
  echo "link=$(readlink -f "$LINK")"
  echo "postgres_service=$(systemctl is-active postgresql 2>/dev/null || true)"
  echo "pg_clusters:"
  pg_lsclusters 2>/dev/null | sed 's/^/  /' || true
  echo "ports:"
  for p in 5432 3306 27017 6379; do
    if ss -tulpn 2>/dev/null | grep -qE ":${p}[[:space:]]"; then
      echo "  ${p}:busy"
    else
      echo "  ${p}:free"
    fi
  done
  echo "k6=$(k6 version 2>&1 | head -1)"
  echo "bun=$(bun --version)"
  echo "duckdb=$("$DUCKDB_BIN" --version 2>&1 | head -1)"
  echo "docker=$(docker --version 2>&1 | head -1)"
  echo "docker_compose=$(docker compose version 2>&1 | head -1)"
} | tee "$MARKER"

echo
echo "=== WAVE 0 SELESAI — silakan lanjutkan ke agent (Wave 1 & 2) ==="
