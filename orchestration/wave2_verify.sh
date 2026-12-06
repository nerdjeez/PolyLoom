#!/usr/bin/env bash
# =============================================================================
#  Wave 2 — Verifikasi terpadu dv-middleware (6 kriteria)
#  Dijalankan orchestrator dari sandbox DSH; read-only terhadap DBMS.
#  Output: [PASS]/[FAIL] per kriteria + ringkasan; exit 1 bila ada yang gagal.
# =============================================================================
set -uo pipefail

WS="/home/faziz/test-LateX/experiments"
export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:$PATH"
cd "$WS" || { echo "FATAL: $WS tidak ada"; exit 1; }

PASS=0
FAIL=0
pass() { echo "[PASS] $*"; PASS=$((PASS + 1)); }
fail() { echo "[FAIL] $*"; FAIL=$((FAIL + 1)); }

echo "==============================================================================="
echo " WAVE 2 — VERIFIKASI TERPADU dv-middleware  ($(date -Is))"
echo "==============================================================================="

# ---------------------------------------------------------------- 1) Versi tool
echo
echo "=== [1/6] Versi tool: bun, k6, duckdb, docker compose ==="
C1=1
for spec in "bun|bun --version" "k6|k6 version" "duckdb|duckdb --version" "docker compose|docker compose version"; do
  name="${spec%%|*}"; cmd="${spec#*|}"
  if out=$(eval "$cmd" 2>&1); then
    echo "  [OK]   $name -> $(printf '%s' "$out" | head -1)"
  else
    echo "  [FAIL] $name -> $out"
    C1=0
  fi
done
[ "$C1" = "1" ] && pass "1) bun --version, k6 version, duckdb --version, docker compose version" || fail "1) versi tool"

# ------------------------------------------------------- 2) 4 container healthy
echo
echo "=== [2/6] docker compose ps -> 4 kontainer Up (healthy) ==="
C2=1
PSOUT=$(docker compose ps --format '{{.Name}} | {{.Status}} | {{.Ports}}' 2>&1)
if [ -z "$PSOUT" ]; then
  echo "  (docker compose ps kosong — project belum jalan?)"
  C2=0
else
  printf '%s\n' "$PSOUT" | sed 's/^/  /'
fi
for c in dv-postgres dv-mysql dv-mongo dv-redis; do
  line=$(printf '%s\n' "$PSOUT" | grep "^${c} " || true)
  if [ -z "$line" ]; then
    echo "  [FAIL] $c: tidak ditemukan di docker compose ps"
    C2=0
  elif ! printf '%s' "$line" | grep -q "(healthy)"; then
    echo "  [FAIL] $c: tidak healthy -> $line"
    C2=0
  fi
done
[ "$C2" = "1" ] && pass "2) keempat kontainer Up (healthy)" || fail "2) status healthy kontainer"

# ------------------------------------------------------------- 3) LIMIT memory
echo
echo "=== [3/6] docker stats --no-stream -> LIMIT 2GiB/2GiB/2GiB/1GiB ==="
C3=1
STATS=$(docker stats --no-stream --format '{{.Name}} | {{.MemUsage}} | {{.CPUPerc}}' 2>&1)
printf '%s\n' "$STATS" | sed 's/^/  /'
for pair in "dv-postgres:2GiB" "dv-mysql:2GiB" "dv-mongo:2GiB" "dv-redis:1GiB"; do
  name="${pair%%:*}"; want="${pair#*:}"
  line=$(printf '%s\n' "$STATS" | grep "^${name} " || true)
  if [ -z "$line" ]; then
    echo "  [FAIL] $name: tidak ada di docker stats"
    C3=0
    continue
  fi
  got=$(printf '%s' "$line" | awk -F'|' '{print $2}' | sed 's#.*/ *##; s/[[:space:]]//g')
  if [ "$got" = "$want" ]; then
    echo "  [OK]   $name LIMIT=$got"
  else
    echo "  [FAIL] $name LIMIT='$got' (harap $want)"
    C3=0
  fi
done
# verifikasi tambahan: nilai byte dari inspect
for pair in "dv-postgres:2147483648" "dv-mysql:2147483648" "dv-mongo:2147483648" "dv-redis:1073741824"; do
  name="${pair%%:*}"; wantb="${pair#*:}"
  gotb=$(docker inspect -f '{{.HostConfig.Memory}}' "$name" 2>/dev/null || echo "n/a")
  [ "$gotb" = "$wantb" ] && echo "  [OK]   $name HostConfig.Memory=$gotb byte" || echo "  [INFO] $name HostConfig.Memory=$gotb byte (harap $wantb)"
done
[ "$C3" = "1" ] && pass "3) LIMIT memory tepat (2GiB,2GiB,2GiB,1GiB)" || fail "3) LIMIT memory tidak sesuai"

# -------------------------------------------------------- 4) bridge interface
echo
echo "=== [4/6] ip link show br-dvnet ==="
if IPOUT=$(ip link show br-dvnet 2>&1); then
  printf '%s\n' "$IPOUT" | sed 's/^/  /'
  pass "4) interface bridge br-dvnet aktif"
else
  printf '%s\n' "$IPOUT" | sed 's/^/  /'
  fail "4) interface bridge br-dvnet tidak ditemukan"
fi

# --------------------------------------------------------- 5) verify-db.ts run
echo
echo "=== [5/6] bun run scripts/verify-db.ts -> 4 DBMS [OK] (exit 0) ==="
C5=1
if OUT5=$(bun run scripts/verify-db.ts 2>&1); then
  printf '%s\n' "$OUT5" | sed 's/^/  /'
  okcount=$(printf '%s\n' "$OUT5" | grep -c '\[OK\]' || true)
  if [ "$okcount" -eq 4 ]; then
    echo "  [OK]   4/4 DBMS terhubung"
  else
    echo "  [FAIL] hanya $okcount/4 DBMS [OK]"
    C5=0
  fi
else
  printf '%s\n' "$OUT5" | sed 's/^/  /'
  echo "  [FAIL] verify-db.ts exit code != 0"
  C5=0
fi
[ "$C5" = "1" ] && pass "5) verify-db.ts: PostgreSQL, MySQL, MongoDB, Redis [OK]" || fail "5) verify-db.ts gagal"

# ------------------------------------------------------------ 6) dataset TPC-H
echo
echo "=== [6/6] datasets/tpch_sf001/*.csv ==="
C6=1
ls -la datasets/tpch_sf001 2>&1 | sed 's/^/  /'
CSV_COUNT=$(ls datasets/tpch_sf001/*.csv 2>/dev/null | wc -l | tr -d ' ')
echo "  jumlah CSV: $CSV_COUNT (harap >= 8)"
[ "$CSV_COUNT" -ge 8 ] || C6=0
for f in lineitem orders customer nation region part partsupp supplier; do
  if [ -s "datasets/tpch_sf001/${f}.csv" ]; then
    rows=$(wc -l <"datasets/tpch_sf001/${f}.csv" | tr -d ' ')
    echo "  [OK]   ${f}.csv ($rows baris, termasuk header)"
  else
    echo "  [FAIL] ${f}.csv tidak ada / kosong"
    C6=0
  fi
done
[ "$C6" = "1" ] && pass "6) dataset TPC-H SF0.01 lengkap" || fail "6) dataset TPC-H tidak lengkap"

# --------------------------------------------------------------------- ringkas
echo
echo "==============================================================================="
echo " RINGKASAN WAVE 2: PASS=$PASS FAIL=$FAIL"
echo "==============================================================================="
if [ "$FAIL" -gt 0 ]; then
  echo "STATUS: ADA KRITERIA GAGAL"
  exit 1
fi
echo "STATUS: SEMUA 6 KRITERIA LULUS"
exit 0
