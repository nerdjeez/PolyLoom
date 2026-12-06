#!/usr/bin/env bash
# =============================================================================
#  run_matrix.sh — entrypoint terpadu matriks benchmark Tahap C (dv-middleware)
# -----------------------------------------------------------------------------
#  Alur: cek mediator healthy → gate data-state (SF target vs DB) → guard profil
#  jaringan (qdisc netem + profil mediator) → jalankan `scripts/harness/runner.ts`
#  sesuai profil → deteksi `run_id` → jalankan `scripts/harness/summarize.ts` →
#  tampilkan ringkasan. Exit code dipropagasikan dari runner/summarizer.
#
#  Guard Tahap D (urutan: health → data-state → network-profile):
#    * data-state     : PG dv_rel.orders (15000/150000/750000/1500000 untuk
#                       0.01/0.1/0.5/1) + datasets/manifests/active_sf.txt harus
#                       cocok dengan SF yang diminta; mismatch = SKIP/FAIL-FAST
#                       sebelum k6 dan exit non-zero.
#    * network-profile: --network localhost wajib netem OFF & mediator
#                       profile=localhost; --network netem wajib netem ON &
#                       mediator profile=netem. Mismatch = SKIP/FAIL-FAST dengan
#                       perintah actionable (script TIDAK memanggil sudo).
#    * cold+warmup    : --cache cold dengan --warmup > 0 memicu WARNING (cache
#                       tidak murni karena warm-up menghangatkan ulang).
#
#  Profil (posisional, default: smoke — lihat TAHAP_C_HARNESS_CONTRACT.md §2):
#      smoke  SF0.01, localhost, warm; Q1–Q4 × {proposed,no_pushdown} + W1 + W2 (10 sel)
#      pilot  SF0.01 (+0.1 bila sudah dimuat), localhost, warm; 5 strategi × Q1–Q4 + W1/W2
#      full   SF {0.01,0.1,0.5,1} × {localhost,netem} × {warm,cold} (16 kombinasi)
#
#  Pemakaian:
#      bash orchestration/run_matrix.sh smoke
#      bash orchestration/run_matrix.sh pilot --warmup 5 --iters 10 --seed 42
#      bash orchestration/run_matrix.sh full  --dry-run
#      bash orchestration/run_matrix.sh --help
#
#  Opsi:
#      --sf <0.01|0.1|0.5|1|daftar,dipisah,koma>   override SF (full: default 4 nilai)
#      --network <localhost|netem>                 override profil jaringan
#      --cache <warm|cold>                         override mode cache
#      --warmup <n>   iterasi pemanasan dibuang    (smoke 2, pilot/full 5)
#      --iters <n>    iterasi terukur              (smoke 5, pilot/full 10)
#      --seed <n>     seed urutan acak sel         (default 42)
#      --dry-run      diteruskan ke runner (tulis meta + daftar sel, tanpa k6);
#                     health check & summarize dilewati
#
#  Lingkungan:
#      DV_ALLOW_SUDO=0 (default)  → kombinasi cache=cold di-SKIP karena butuh sudo.
#                                   Set 1 dan jalankan dari terminal user agar runner
#                                   boleh memanggil orchestration/sudo_dropcaches.sh
#                                   per sel cold.
#      DV_MAX_CELLS               batasi jumlah sel setelah shuffle (guard scale-up RAM; default 0=semua)
#      DV_BASE_URL                default http://127.0.0.1:8787
#
#  Prinsip keras: TIDAK menjalankan sudo, TIDAK `docker compose` apa pun, TIDAK git.
#  Langkah ber-sudo (netem/cold) disiapkan sebagai pesan actionable untuk user.
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
cd "$ROOT" || { echo "[FAIL] tidak bisa masuk project root: $ROOT" >&2; exit 1; }

# /usr/sbin:/sbin eksplisit agar `tc` & `ip` (iproute2) selalu ditemukan saat
# guard network-profile membaca qdisc — tanpa sudo.
export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:/usr/sbin:/sbin:$PATH"

if [ -f scripts/cpu-map.env ]; then
  # shellcheck disable=SC1091
  . scripts/cpu-map.env
fi
BUN_CPUS="${BUN_CPUS:-8-11}"
K6_CPUS="${K6_CPUS:-15}"

RUNNER="scripts/harness/runner.ts"
SUMMARIZER="scripts/harness/summarize.ts"
RUN_DIR="$ROOT/.run"
BASE_URL="${DV_BASE_URL:-http://127.0.0.1:${DV_PORT:-8787}}"
BASE_URL="${BASE_URL%/}"
HEALTH_URL="$BASE_URL/v1/health"
export DV_ALLOW_SUDO="${DV_ALLOW_SUDO:-0}"
export DV_BASE_URL="$BASE_URL"
export BUN_CPUS K6_CPUS

info() { printf '[INFO] %s\n' "$*"; }
ok()   { printf '[OK]   %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
fail() { printf '[FAIL] %s\n' "$*" >&2; }
hdr()  { printf '\n===============================================================================\n %s\n===============================================================================\n' "$*"; }

usage() {
  cat <<'EOF'
Penggunaan: bash orchestration/run_matrix.sh [smoke|pilot|full] [opsi]

Profil (posisional; default smoke):
  smoke   SF0.01 warm localhost : Q1-Q4 x {proposed,no_pushdown} + W1 + W2 (10 sel)
  pilot   SF0.01 (+0.1 bila dimuat) warm localhost : 5 strategi x Q1-Q4 + W1/W2
  full    SF 0.01/0.1/0.5/1 x {localhost,netem} x {warm,cold} (16 kombinasi)

Opsi:
  --sf <0.01|0.1|0.5|1|daftar>   override SF (boleh daftar dipisah koma)
  --network <localhost|netem>    override profil jaringan
  --cache <warm|cold>            override mode cache
  --warmup <n>                   iterasi pemanasan dibuang (smoke 2; pilot/full 5)
  --iters <n>                    iterasi terukur (smoke 5; pilot/full 10)
  --seed <n>                     seed urutan sel (default 42)
  --dry-run                      hanya meta + daftar sel (tanpa k6); skip health/guard/summarize
  -h, --help                     bantuan ini

Guard (Tahap D, hanya non-dry-run):
  data-state     PG dv_rel.orders harus berisi SF yang diminta
                 (0.01=15000, 0.1=150000, 0.5=750000, 1=1500000) dan konsisten
                 dengan datasets/manifests/active_sf.txt. Mismatch => kombinasi
                 SF di-SKIP + exit non-zero, SEBELUM k6:
                   bun run scripts/datasets/load-all.ts --sf <sf>
                   bun run scripts/datasets/load-etl.ts --sf <sf>
  localhost      wajib qdisc netem OFF & mediator profile=localhost, jika tidak:
                   bash orchestration/sudo_netem.sh off && DV_PROFILE=localhost bash orchestration/start_mediator.sh restart
  netem          wajib qdisc netem ON & mediator profile=netem, jika tidak:
                   bash orchestration/sudo_netem.sh on 2ms 1gbit && DV_PROFILE=netem bash orchestration/start_mediator.sh restart
  cold+warmup    --cache cold dengan --warmup > 0 => WARNING (cache tidak murni;
                 pakai --warmup 0 atau restart DBMS sebelum run cold).
  Script TIDAK pernah memanggil sudo; perintah di atas dijalankan user.

Contoh:
  bash orchestration/run_matrix.sh smoke
  bash orchestration/run_matrix.sh smoke --dry-run
  bash orchestration/run_matrix.sh pilot --warmup 5 --iters 10 --seed 42
  bash orchestration/run_matrix.sh full --dry-run
  # seluruh matriks warm localhost (user terminal):
  bash orchestration/run_matrix.sh full --network localhost --cache warm

Lingkungan:
  DV_ALLOW_SUDO=0 (default)  kombinasi cache=cold di-SKIP (butuh sudo drop_caches).
                             Set DV_ALLOW_SUDO=1 saat menjalankan dari terminal user.
  DV_BASE_URL                default http://127.0.0.1:8787
  BUN_CPUS / K6_CPUS         dari scripts/cpu-map.env (mediator 8-11; k6 15)

Catatan:
  * Script ini TIDAK memakai sudo / docker compose / git.
  * netem harus diaktifkan user: bash orchestration/sudo_netem.sh on 2ms 1gbit
    lalu restart mediator: DV_PROFILE=netem bash orchestration/start_mediator.sh restart
  * cold run butuh: DV_ALLOW_SUDO=1 ... (runner memanggil sudo_dropcaches.sh per sel).
EOF
}

# ------------------------------------------------------------- argumen --------
PROFILE="smoke"
SF_OPT=""
NETWORK_OPT=""
CACHE_OPT=""
WARMUP_OPT=""
ITERS_OPT=""
SEED="42"
DRY_RUN=0
PROFILE_SET=0

die_usage() { fail "$*"; usage >&2; exit 1; }

need_value() {
  [ "$2" -ge 2 ] || die_usage "opsi $1 membutuhkan nilai"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help|help|usage) usage; exit 0 ;;
    smoke|pilot|full)
      [ "$PROFILE_SET" = "0" ] || die_usage "profil hanya boleh satu (dapat: $1, sudah: $PROFILE)"
      PROFILE="$1"; PROFILE_SET=1; shift
      ;;
    --sf)
      need_value "$1" "$#"; SF_OPT="$2"; shift 2 ;;
    --sf=*) SF_OPT="${1#--sf=}"; shift ;;
    --network)
      need_value "$1" "$#"; NETWORK_OPT="$2"; shift 2 ;;
    --network=*) NETWORK_OPT="${1#--network=}"; shift ;;
    --cache)
      need_value "$1" "$#"; CACHE_OPT="$2"; shift 2 ;;
    --cache=*) CACHE_OPT="${1#--cache=}"; shift ;;
    --warmup)
      need_value "$1" "$#"; WARMUP_OPT="$2"; shift 2 ;;
    --warmup=*) WARMUP_OPT="${1#--warmup=}"; shift ;;
    --iters)
      need_value "$1" "$#"; ITERS_OPT="$2"; shift 2 ;;
    --iters=*) ITERS_OPT="${1#--iters=}"; shift ;;
    --seed)
      need_value "$1" "$#"; SEED="$2"; shift 2 ;;
    --seed=*) SEED="${1#--seed=}"; shift ;;
    --dry-run|--dry) DRY_RUN=1; shift ;;
    --) shift; break ;;
    -*) die_usage "opsi tidak dikenal: $1" ;;
    *) die_usage "argumen tidak dikenal: $1 (profil harus smoke|pilot|full)" ;;
  esac
done
[ "$#" -eq 0 ] || die_usage "argumen sisa tidak dikenal: $*"

case "$PROFILE" in smoke|pilot|full) ;; *) die_usage "profil tidak valid: $PROFILE" ;; esac

# ------------------------------------------------------- default per profil --
case "$PROFILE" in
  smoke) DEF_WARMUP=2; DEF_ITERS=5 ;;
  pilot) DEF_WARMUP=5; DEF_ITERS=10 ;;
  full)  DEF_WARMUP=5; DEF_ITERS=10 ;;
esac
WARMUP="${WARMUP_OPT:-$DEF_WARMUP}"
ITERS="${ITERS_OPT:-$DEF_ITERS}"

is_int() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }
is_int "$WARMUP" || die_usage "--warmup harus bilangan bulat >= 0 (dapat: '$WARMUP')"
is_int "$ITERS" || die_usage "--iters harus bilangan bulat >= 1 (dapat: '$ITERS')"
is_int "$SEED" || die_usage "--seed harus bilangan bulat (dapat: '$SEED')"
[ "$ITERS" -ge 1 ] || die_usage "--iters minimal 1"

# ------------------------------------------------------------- helper I/O ---
health_json() {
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
health_ok() { health_json >/dev/null 2>&1; }

mediator_profile() {
  local body
  body="$(health_json 2>/dev/null || true)"
  [ -n "$body" ] || return 0
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$body" | jq -r '.profile // empty' 2>/dev/null || true
  else
    printf '%s' "$body" | sed -n 's/.*"profile"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'
  fi
}

netem_active() {
  command -v tc >/dev/null 2>&1 || return 1
  tc qdisc show dev "${DV_NETEM_IFACE:-br-dvnet}" 2>/dev/null | grep -q 'netem'
}

iface_exists() {
  command -v ip >/dev/null 2>&1 || return 1
  ip link show "${DV_NETEM_IFACE:-br-dvnet}" >/dev/null 2>&1
}

# --------------------------------------------- data-state (Tahap D §1.1) ----
# Kontrak §1a: jumlah baris `orders` yang diharapkan per SF.
orders_expected_for_sf() {
  case "$1" in
    0.01) echo "15000" ;;
    0.1)  echo "150000" ;;
    0.5)  echo "750000" ;;
    1)    echo "1500000" ;;
    *)    return 1 ;;
  esac
}

# Kebalikan: petakan live count -> SF (untuk pesan "DB berisi SF x").
sf_from_orders_count() {
  case "$1" in
    15000)   echo "0.01" ;;
    150000)  echo "0.1" ;;
    750000)  echo "0.5" ;;
    1500000) echo "1" ;;
    *)       return 1 ;;
  esac
}

# `datasets/manifests/active_sf.txt` — marker SF aktif yang ditulis load-all.ts.
# Dicetak tanpa newline/whitespace; gagal (return 1) bila tidak ada.
active_sf_marker() {
  local file="datasets/manifests/active_sf.txt"
  [ -f "$file" ] || return 1
  head -n 1 "$file" 2>/dev/null | tr -d '[:space:]'
  return 0
}

# Query READ-ONLY jumlah baris `orders` di PostgreSQL dv_rel (tanpa dependency
# baru). Sumber berurutan: (1) bun + driver `pg` proyek; (2) docker exec psql
# pada container PostgreSQL. Mengembalikan angka tanpa newline; exit 1 bila
# tidak bisa diverifikasi. Tidak pernah menulis/mengubah data.
db_orders_count() {
  local count=""

  if command -v bun >/dev/null 2>&1; then
    count="$(bun -e '
      const { Client } = await import("pg");
      const env = (key, fallback) =>
        process.env[key] !== undefined && process.env[key] !== "" ? process.env[key] : fallback;
      const client = new Client({
        host: env("DV_PG_HOST", "127.0.0.1"),
        port: Number(env("DV_PG_PORT", "5432")),
        database: env("DV_PG_DB", "dv_rel"),
        user: env("DV_PG_USER", "admin"),
        password: env("DV_PG_PASSWORD", "password123"),
        connectionTimeoutMillis: 3000,
      });
      try {
        await client.connect();
        const result = await client.query("SELECT count(*)::bigint AS c FROM orders");
        const value = result.rows[0]?.c;
        if (value === undefined || value === null) throw new Error("COUNT(*) orders kosong");
        process.stdout.write(String(value));
      } catch (error) {
        process.stderr.write("pg-count: " + (error?.message ?? error) + "\n");
        process.exitCode = 1;
      } finally {
        await client.end().catch(() => {});
      }
    ' 2>/dev/null)" || count=""
  fi
  count="$(printf '%s' "$count" | tr -d '[:space:]')"
  if is_int "$count"; then printf '%s' "$count"; return 0; fi

  if command -v docker >/dev/null 2>&1; then
    count="$(docker exec "${DV_PG_CONTAINER:-dv-postgres}" psql \
      -U "${DV_PG_USER:-admin}" -d "${DV_PG_DB:-dv_rel}" -tAc 'SELECT count(*) FROM orders' 2>/dev/null)" || count=""
    count="$(printf '%s' "$count" | tr -d '[:space:]')"
    if is_int "$count"; then printf '%s' "$count"; return 0; fi
  fi

  return 1
}

# Live count di-cache satu kali (DB hanya punya satu state aktif), dipakai baik
# untuk gate per-SF maupun pesan. Fungsi sengaja TIDAK dipanggil via command
# substitution agar cache-nya bertahan di shell utama.
DATA_STATE_LIVE_COUNT=""
DATA_STATE_LIVE_TRIED=0

refresh_live_orders_count() {
  if [ "$DATA_STATE_LIVE_TRIED" = "0" ]; then
    DATA_STATE_LIVE_TRIED=1
    DATA_STATE_LIVE_COUNT="$(db_orders_count 2>/dev/null)" || DATA_STATE_LIVE_COUNT=""
  fi
  [ -n "$DATA_STATE_LIVE_COUNT" ]
}

# Gate data-state untuk satu SF. Return: 0 cocok, 1 mismatch (actionable),
# 2 tidak bisa diverifikasi. Pesan actionable dicetak ke stderr.
data_state_gate() {
  local sf="$1" expected count db_sf="" marker=""

  expected="$(orders_expected_for_sf "$sf")" || return 0
  marker="$(active_sf_marker 2>/dev/null)" || marker=""
  if refresh_live_orders_count; then
    count="$DATA_STATE_LIVE_COUNT"
  else
    count=""
  fi

  if [ -z "$count" ]; then
    warn "GATE data-state TIDAK BISA DIVERIFIKASI: jumlah orders di PG dv_rel tidak terbaca (bun+pg & docker exec psql gagal)."
    warn "    Cek manual : docker exec ${DV_PG_CONTAINER:-dv-postgres} psql -U ${DV_PG_USER:-admin} -d ${DV_PG_DB:-dv_rel} -tAc 'SELECT count(*) FROM orders'"
    warn "    Pastikan DB : bun run scripts/datasets/load-all.ts --sf ${sf} && bun run scripts/datasets/load-etl.ts --sf ${sf}"
    return 2
  fi

  db_sf="$(sf_from_orders_count "$count" || true)"
  if [ "$count" != "$expected" ]; then
    warn "GATE data-state GAGAL: DB PostgreSQL ${DV_PG_DB:-dv_rel} berisi SF ${db_sf:-tidak-dikenal} (orders=${count}), bukan SF ${sf} (harus ${expected})."
    warn "    Jalankan: bun run scripts/datasets/load-all.ts --sf ${sf} && bun run scripts/datasets/load-etl.ts --sf ${sf}"
    return 1
  fi

  if [ -n "$marker" ] && [ "$marker" != "$sf" ]; then
    warn "GATE data-state GAGAL: datasets/manifests/active_sf.txt berisi '${marker}', bukan '${sf}' (marker basi / load belum selesai?)."
    warn "    Jalankan: bun run scripts/datasets/load-all.ts --sf ${sf} && bun run scripts/datasets/load-etl.ts --sf ${sf}"
    return 1
  fi

  if [ -n "$marker" ]; then
    info "data-state OK: SF=${sf} (orders=${count}, active_sf.txt=${marker})"
  else
    info "data-state OK: SF=${sf} (orders=${count}, active_sf.txt belum ada)"
  fi
  return 0
}

sf_key() {
  case "$1" in
    0.01) echo "001" ;;
    0.1)  echo "01" ;;
    0.5)  echo "05" ;;
    1)    echo "1" ;;
    *)    return 1 ;;
  esac
}

sf_generated() {
  local key
  key="$(sf_key "$1")" || return 1
  [ -f "datasets/manifests/tpch_sf${key}.sha256" ] && return 0
  local n
  n="$(ls -1 "datasets/tpch_sf${key}"/*.csv 2>/dev/null | wc -l | tr -d ' ')"
  [ "$n" -ge 8 ]
}

sf_loaded() {
  local key
  key="$(sf_key "$1")" || return 1
  [ -f "datasets/manifests/load_sf${key}.json" ]
}

# ------------------------------------------------------- daftar & validasi ---
trim() { printf '%s' "$1" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//'; }

split_list() {
  local raw="$1" item
  local -a out=()
  local IFS=','
  for item in $raw; do
    item="$(trim "$item")"
    [ -n "$item" ] && out+=("$item")
  done
  printf '%s\n' "${out[@]}"
}

# SF list
SF_LIST=()
if [ -n "$SF_OPT" ]; then
  while IFS= read -r line; do [ -n "$line" ] && SF_LIST+=("$line"); done < <(split_list "$SF_OPT")
else
  case "$PROFILE" in
    smoke) SF_LIST=("0.01") ;;
    pilot)
      SF_LIST=("0.01")
      sf_loaded "0.1" && SF_LIST+=("0.1")
      ;;
    full) SF_LIST=("0.01" "0.1" "0.5" "1") ;;
  esac
fi
[ "${#SF_LIST[@]}" -gt 0 ] || die_usage "daftar SF kosong"
for sf in "${SF_LIST[@]}"; do
  sf_key "$sf" >/dev/null || die_usage "SF tidak valid: '$sf' (pakai 0.01|0.1|0.5|1)"
done

# NETWORK list
NET_LIST=()
if [ -n "$NETWORK_OPT" ]; then NET_LIST=("$NETWORK_OPT"); else
  case "$PROFILE" in full) NET_LIST=("localhost" "netem") ;; *) NET_LIST=("localhost") ;; esac
fi
for net in "${NET_LIST[@]}"; do
  case "$net" in localhost|netem) ;; *) die_usage "--network tidak valid: '$net' (localhost|netem)" ;; esac
done

# CACHE list
CACHE_LIST=()
if [ -n "$CACHE_OPT" ]; then CACHE_LIST=("$CACHE_OPT"); else
  case "$PROFILE" in full) CACHE_LIST=("warm" "cold") ;; *) CACHE_LIST=("warm") ;; esac
fi
for cache in "${CACHE_LIST[@]}"; do
  case "$cache" in warm|cold) ;; *) die_usage "--cache tidak valid: '$cache' (warm|cold)" ;; esac
done

# ------------------------------------------------------------ statistik -----
TOTAL_OK=0
TOTAL_FAIL=0
TOTAL_SKIP=0
TOTAL_SKIP_MISMATCH=0   # skip karena data-state gate (DB != SF) → exit non-zero
declare -a RESULT_LINES=()

record_ok()   { TOTAL_OK=$((TOTAL_OK + 1)); RESULT_LINES+=("[OK]   $1"); }
record_fail() { TOTAL_FAIL=$((TOTAL_FAIL + 1)); RESULT_LINES+=("[FAIL] $1"); }
record_skip() { TOTAL_SKIP=$((TOTAL_SKIP + 1)); RESULT_LINES+=("[SKIP] $1"); }
record_skip_mismatch() {
  TOTAL_SKIP=$((TOTAL_SKIP + 1))
  TOTAL_SKIP_MISMATCH=$((TOTAL_SKIP_MISMATCH + 1))
  RESULT_LINES+=("[SKIP-DATA] $1")
}

# ------------------------------------------------------------ prasyarat ------
hdr "RUN MATRIX — profile=${PROFILE} sf=${SF_LIST[*]} network=${NET_LIST[*]} cache=${CACHE_LIST[*]}"
info "warmup=${WARMUP} iters=${ITERS} seed=${SEED} dry-run=${DRY_RUN} DV_ALLOW_SUDO=${DV_ALLOW_SUDO}"
info "base-url=${BASE_URL}  bun-cpus=${BUN_CPUS}  k6-cpus=${K6_CPUS}"

if ! command -v bun >/dev/null 2>&1; then
  fail "bun tidak ditemukan di PATH ($PATH). export PATH=\"\$HOME/.bun/bin:\$PATH\""
  exit 2
fi
if [ ! -f "$RUNNER" ]; then
  fail "runner belum tersedia: $RUNNER (milik Wave 1B — harness-runner-agent)."
  fail "Asumsi antarmuka (TAHAP_C_HARNESS_CONTRACT §3):"
  fail "  bun run scripts/harness/runner.ts --mode <smoke|pilot|full> --sf <0.01> \\"
  fail "      --network <localhost|netem> --cache <warm|cold> --warmup N --iters N --seed 42 [--dry-run]"
  fail "  stdout mencetak path 'results/<run_id>'; meta.json + raw.jsonl ditulis di sana."
  fail "Sementara: bash orchestration/run_matrix.sh --help tetap dapat dipakai."
  exit 2
fi

# Deteksi dukungan --run-id-out pada runner (opsional; fallback parse stdout).
RUNNER_RUN_ID_OUT=0
RUNNER_HELP="$(bun run "$RUNNER" --help 2>&1 || true)"
if printf '%s' "$RUNNER_HELP" | grep -q -- '--run-id-out'; then
  RUNNER_RUN_ID_OUT=1
  info "runner mendukung --run-id-out (dipakai untuk deteksi run_id)"
else
  info "runner tanpa --run-id-out — run_id dideteksi dari stdout/direktori results"
fi

# Prasyarat summarize (hanya untuk run nyata; dry-run tidak menghasilkan raw.jsonl).
if [ "$DRY_RUN" != "1" ] && [ ! -f "$SUMMARIZER" ]; then
  fail "summarizer belum tersedia: $SUMMARIZER (milik Wave 1C — stats-analyzer-agent)."
  fail "Jalankan runner secara langsung bila hanya ingin data mentah, atau tunggu Wave 1C."
  exit 2
fi

mkdir -p "$RUN_DIR" results

if [ "$DRY_RUN" = "1" ]; then
  warn "dry-run: health check mediator, gate data-state & kelayakan netem/cold dilewati (tidak menjalankan k6)."
else
  if health_ok; then
    ok "mediator healthy di ${BASE_URL} (profile=$(mediator_profile))"
  else
    fail "mediator TIDAK sehat di ${BASE_URL} (GET /v1/health gagal)."
    fail "Nyalakan lebih dulu: bash orchestration/start_mediator.sh start"
    fail "Cek status:        bash orchestration/start_mediator.sh status  (lihat .run/mediator.log)"
    exit 1
  fi
fi

# ------------------------------------------------ gate data-state (1.1) ------
# Urutan guard kontrak §1.2: health (di atas) → data-state (di sini) →
# network-profile (blok berikutnya). Hasil per-SF disimpan agar dipakai
# run_combination_loop tanpa query DB berulang.
DATA_STATE_RC=()
for sf in "${SF_LIST[@]}"; do
  if [ "$DRY_RUN" = "1" ]; then
    gate_rc=0
    data_state_gate "$sf" || gate_rc=$?
    if [ "$gate_rc" -ne 0 ]; then
      warn "[SKIP-PREVIEW] sf=${sf} — data-state mismatch; pada run nyata kombinasi SF ini akan di-SKIP (dry-run tetap lanjut)."
    fi
    DATA_STATE_RC+=("0")   # dry-run: jangan men-skip, cukup preview
    continue
  fi
  gate_rc=0
  data_state_gate "$sf" || gate_rc=$?
  DATA_STATE_RC+=("$gate_rc")
done

# Cari return-code gate data-state untuk SF tertentu (index paralel SF_LIST).
data_state_rc_of() {
  local want="$1" i
  for i in "${!SF_LIST[@]}"; do
    if [ "${SF_LIST[$i]}" = "$want" ]; then printf '%s' "${DATA_STATE_RC[$i]:-0}"; return 0; fi
  done
  printf '0'
}

# ------------------------------------------------- kelayakan kombinasi ------
AVAILABLE_SF=()
for sf in "${SF_LIST[@]}"; do
  if [ "$DRY_RUN" = "1" ]; then
    AVAILABLE_SF+=("$sf"); continue
  fi
  if ! sf_generated "$sf"; then
    warn "SF ${sf} belum dibangkitkan → kombinasi SF ini akan di-SKIP. Siapkan (user):"
    warn "    bun run scripts/datasets/generate.ts --sf ${sf}"
    warn "    bun run scripts/datasets/build-oracle.ts --sf ${sf}"
    continue
  fi
  if ! sf_loaded "$sf"; then
    warn "SF ${sf} belum DIMUAT ke DBMS → kombinasi SF ini akan di-SKIP. Siapkan (user):"
    warn "    bun run scripts/datasets/load-all.ts --sf ${sf}"
    warn "    bun run scripts/datasets/load-etl.ts --sf ${sf}   # bila strategi etl diukur"
    continue
  fi
  AVAILABLE_SF+=("$sf")
done

sf_available() {
  local want="$1" sf
  for sf in "${AVAILABLE_SF[@]:-}"; do [ "$sf" = "$want" ] && return 0; done
  return 1
}

# ------------------------------------- guard network-profile (1.2) ----------
# Symmetric guard: `localhost` menuntut netem OFF + profil mediator localhost;
# `netem` menuntut qdisc netem ON (interface ada) + profil mediator netem.
# Script hanya MEMBACA qdisc/health dan mencetak perintah actionable — TIDAK
# pernah memanggil sudo. Urutan guard: health → data-state → network-profile.
LOCALHOST_FEASIBLE=1
NETEM_FEASIBLE=1
NEED_LOCALHOST=0
NEED_NETEM=0
for net in "${NET_LIST[@]}"; do
  [ "$net" = "localhost" ] && NEED_LOCALHOST=1
  [ "$net" = "netem" ] && NEED_NETEM=1
done
M_PROFILE=""

if [ "$DRY_RUN" != "1" ]; then
  M_PROFILE="$(mediator_profile)"
  if [ "$NEED_LOCALHOST" = "1" ]; then
    if netem_active; then
      LOCALHOST_FEASIBLE=0
      warn "network=localhost tidak feasible: qdisc netem MASIH AKTIF pada ${DV_NETEM_IFACE:-br-dvnet}. Kombinasi localhost di-SKIP."
      warn "    Matikan netem & restart mediator localhost (jalankan di terminal user; butuh sudo):"
      warn "    bash orchestration/sudo_netem.sh off && DV_PROFILE=localhost bash orchestration/start_mediator.sh restart"
      warn "    Cek: tc qdisc show dev ${DV_NETEM_IFACE:-br-dvnet} (tanpa sudo)"
    elif [ "$M_PROFILE" != "localhost" ]; then
      LOCALHOST_FEASIBLE=0
      warn "network=localhost tidak feasible: profil mediator aktual='${M_PROFILE:-unknown}', harus 'localhost'. Kombinasi localhost di-SKIP."
      warn "    Matikan netem & restart mediator localhost (jalankan di terminal user; butuh sudo):"
      warn "    bash orchestration/sudo_netem.sh off && DV_PROFILE=localhost bash orchestration/start_mediator.sh restart"
    else
      info "network=localhost feasible: qdisc netem OFF & mediator profile=localhost"
    fi
  fi
  if [ "$NEED_NETEM" = "1" ]; then
    if ! iface_exists; then
      NETEM_FEASIBLE=0
      warn "network=netem tidak feasible: interface ${DV_NETEM_IFACE:-br-dvnet} tidak ada. Kombinasi netem di-SKIP."
      warn "    cd ~/dv-middleware && docker compose up -d     # dari terminal user (bukan docker down)"
    elif ! netem_active; then
      NETEM_FEASIBLE=0
      warn "network=netem tidak feasible: qdisc netem BELUM aktif. Kombinasi netem di-SKIP. Siapkan (user, terminal):"
      warn "    bash orchestration/sudo_netem.sh on 2ms 1gbit && DV_PROFILE=netem bash orchestration/start_mediator.sh restart"
      warn "    Cek: bash orchestration/sudo_netem.sh status"
    elif [ "$M_PROFILE" != "netem" ]; then
      NETEM_FEASIBLE=0
      warn "network=netem tidak feasible: profil mediator aktual='${M_PROFILE:-unknown}', harus 'netem'. Kombinasi netem di-SKIP."
      warn "    Aktifkan netem & restart mediator (jalankan di terminal user; butuh sudo):"
      warn "    bash orchestration/sudo_netem.sh on 2ms 1gbit && DV_PROFILE=netem bash orchestration/start_mediator.sh restart"
    else
      info "network=netem feasible: qdisc netem aktif & mediator profile=netem"
    fi
  fi
fi

# ------------------------------------------------ guard cold + warmup (1.3) -
COLD_FEASIBLE=1
NEED_COLD=0
for cache in "${CACHE_LIST[@]}"; do [ "$cache" = "cold" ] && NEED_COLD=1; done
if [ "$NEED_COLD" = "1" ] && [ "$WARMUP" -gt 0 ]; then
  warn "WARNING cold + warmup=${WARMUP}: warm-up menghangatkan ulang cache sebelum iterasi terukur,"
  warn "        sehingga mode cache=cold TIDAK murni. Sarankan --warmup 0 (atau restart DBMS sebelum run cold)."
fi
if [ "$NEED_COLD" = "1" ] && [ "$DRY_RUN" != "1" ] && [ "${DV_ALLOW_SUDO:-0}" != "1" ]; then
  COLD_FEASIBLE=0
  warn "cache=cold tidak feasible dengan DV_ALLOW_SUDO=0 → kombinasi cold di-SKIP. Siapkan (user, terminal):"
  warn "    DV_ALLOW_SUDO=1 bash orchestration/run_matrix.sh ${PROFILE} --cache cold"
  warn "    # runner memanggil orchestration/sudo_dropcaches.sh sebelum tiap sel cold"
  warn "    # (opsional cek manual: bash orchestration/sudo_dropcaches.sh --check)"
fi

# ------------------------------------------------------------ run_id --------
resolve_run_id() {
  local out_file="$1" marker="$2" rid_out="$3" rid=""

  if [ -s "$rid_out" ]; then
    rid="$(tr -d '\r\n' <"$rid_out")"
    rid="${rid#results/}"; rid="${rid%/}"
    rid="$(basename "$rid")"
    if [ -n "$rid" ]; then printf '%s' "$rid"; return 0; fi
  fi

  rid="$(sed -E 's/\x1b\[[0-9;]*m//g' "$out_file" 2>/dev/null \
    | grep -oE 'results/run-[0-9]{8}-[0-9]{6}-[A-Za-z0-9._-]+' 2>/dev/null \
    | tail -n 1 | sed 's#^results/##; s#/$##' || true)"
  [ -n "$rid" ] && { printf '%s' "$rid"; return 0; }

  rid="$(sed -E 's/\x1b\[[0-9;]*m//g' "$out_file" 2>/dev/null \
    | grep -oE 'run-[0-9]{8}-[0-9]{6}-[A-Za-z0-9._-]+' 2>/dev/null \
    | tail -n 1 || true)"
  [ -n "$rid" ] && { printf '%s' "$rid"; return 0; }

  rid="$(sed -E 's/\x1b\[[0-9;]*m//g' "$out_file" 2>/dev/null \
    | grep -oE '"runId"[[:space:]]*:[[:space:]]*"run-[A-Za-z0-9._-]+"' 2>/dev/null \
    | tail -n 1 | sed -E 's/.*"(run-[^"]+)"/\1/' || true)"
  [ -n "$rid" ] && { printf '%s' "$rid"; return 0; }

  # Fallback: direktori results/run-* yang lebih baru dari marker.
  rid="$(find results -maxdepth 1 -mindepth 1 -type d -name 'run-*' -newer "$marker" -printf '%T@ %f\n' 2>/dev/null \
    | sort -n | tail -n 1 | awk '{print $2}' || true)"
  [ -n "$rid" ] && printf '%s' "$rid"
  return 0
}

display_summary() {
  local run_id="$1"
  local summary_dir="results/${run_id}/summary"
  local raw="results/${run_id}/raw.jsonl"

  if [ -f "$raw" ]; then
    info "raw.jsonl: $(wc -l <"$raw" | tr -d ' ') baris iterasi"
  fi
  if [ -f "$summary_dir/summary.json" ] && command -v jq >/dev/null 2>&1; then
    info "summary.json: $(jq -r '"runId=\(.runId) cells=\(.cells|length) tests=\(.tests|length)"' "$summary_dir/summary.json" 2>/dev/null || echo '(gagal parse)')"
  fi
  if [ -f "$summary_dir/summary.md" ]; then
    echo
    echo "---------------------------- summary.md (80 baris pertama) ----------------------------"
    sed -n '1,80p' "$summary_dir/summary.md"
    echo "---------------------------------------------------------------------------------------"
    info "lengkap: results/${run_id}/summary/summary.md"
  else
    warn "summary.md tidak ditemukan di ${summary_dir}"
  fi
}

# ------------------------------------------------- gate kebenaran (Wave 2) --
# Kontrak §3.4: baris dengan correctnessOk!==true dikecualikan dari statistik dan
# dilaporkan sebagai correctness_fail. Gate ini memastikan run TIDAK lolos diam-diam.
correctness_gate() {
  local rid="$1"
  local sjson="results/${rid}/summary/summary.json"
  local raw="results/${rid}/raw.jsonl"
  local fail_rows="" parse_errors="" records=""

  if [ -f "$sjson" ] && command -v jq >/dev/null 2>&1; then
    fail_rows="$(jq -r '.meta.correctnessFailRows // 0' "$sjson" 2>/dev/null || true)"
    parse_errors="$(jq -r '.meta.parseErrors // 0' "$sjson" 2>/dev/null || true)"
    records="$(jq -r '.meta.recordsTotal // 0' "$sjson" 2>/dev/null || true)"
  fi
  if [ -z "$fail_rows" ] && [ -f "$raw" ]; then
    fail_rows="$(grep -cE '"correctnessOk"[[:space:]]*:[[:space:]]*false' "$raw" 2>/dev/null || true)"
  fi
  [ -n "$fail_rows" ] || fail_rows="?"
  [ -n "$parse_errors" ] || parse_errors="?"
  [ -n "$records" ] || records="?"

  echo "[GATE] correctness: records=${records} correctness_fail=${fail_rows} parse_errors=${parse_errors}"

  if [ "$fail_rows" != "0" ] && [ "$fail_rows" != "?" ]; then
    fail "GATE GAGAL: ${fail_rows} row correctnessOk!=true (dikecualikan dari statistik)."
    fail "Periksa results/${rid}/summary/summary.md bagian 5 / summary.json .cells[].correctnessFail."
    fail "Hasil run TIDAK sah untuk laporan; perbaiki oracle/data/mediator lalu ulangi."
    return 1
  fi
  if [ "$parse_errors" != "0" ] && [ "$parse_errors" != "?" ]; then
    fail "GATE GAGAL: ${parse_errors} baris raw.jsonl gagal diparse (cek format DV_ITER/logrus, kontrak §3.2)."
    return 1
  fi
  if [ "$records" = "0" ] || [ "$records" = "?" ]; then
    warn "GATE: jumlah record tidak diketahui/0 — verifikasi manual results/${rid}/raw.jsonl."
  else
    ok "GATE LULUS: ${records} record valid, 0 correctness_fail, 0 parse_error."
  fi
  return 0
}

# -------------------------------------------------------- satu kombinasi -----
run_combo() {
  local sf="$1" net="$2" cache="$3"
  local label="sf=${sf} network=${net} cache=${cache}"
  local stamp log_file marker rid_out rid=""
  stamp="$(date +%Y%m%d-%H%M%S)"
  log_file="$RUN_DIR/run_matrix-${PROFILE}-${stamp}-$$.log"
  marker="$RUN_DIR/.run_matrix_marker.$$.${stamp}"
  rid_out="$RUN_DIR/.run_id_out.$$.${stamp}"

  hdr "KOMBINASI ${label} (profile=${PROFILE})"
  info "runner: bun run ${RUNNER} --mode ${PROFILE} --sf ${sf} --network ${net} --cache ${cache} --warmup ${WARMUP} --iters ${ITERS} --seed ${SEED}$([ "$DRY_RUN" = "1" ] && echo ' --dry-run')"

  local -a cmd=(bun run "$RUNNER" --mode "$PROFILE" --sf "$sf" --network "$net" --cache "$cache" --warmup "$WARMUP" --iters "$ITERS" --seed "$SEED")
  [ "$DRY_RUN" = "1" ] && cmd+=("--dry-run")
  [ "$RUNNER_RUN_ID_OUT" = "1" ] && cmd+=("--run-id-out" "$rid_out")

  : >"$log_file"
  : >"$rid_out"
  touch "$marker"

  local rc=0
  "${cmd[@]}" 2>&1 | tee -a "$log_file"
  rc=${PIPESTATUS[0]}

  rid="$(resolve_run_id "$log_file" "$marker" "$rid_out")"
  rm -f "$marker" "$rid_out"

  if [ -z "$rid" ]; then
    fail "run_id tidak terdeteksi dari output runner (${label}, rc=${rc})."
    fail "Log lengkap: ${log_file}"
    local latest
    latest="$(ls -1dt results/run-* 2>/dev/null | head -n 1 || true)"
    [ -n "$latest" ] && info "direktori hasil terbaru: ${latest}"
    info "Fallback manual: bun run scripts/harness/summarize.ts --input results/<run_id>/raw.jsonl --out results/<run_id>/summary"
    if [ "$rc" -eq 0 ]; then rc=1; fi
    return "$rc"
  fi
  info "run_id=${rid}  → results/${rid}"
  if [ ! -d "results/${rid}" ]; then
    fail "direktori results/${rid} tidak ditemukan (runner selesai rc=${rc})"
    [ "$rc" -eq 0 ] && rc=1
    return "$rc"
  fi

  if [ "$DRY_RUN" = "1" ]; then
    info "dry-run: summarize dilewati (tidak ada data k6). Cek: results/${rid}/meta.json"
    [ -f "results/${rid}/meta.json" ] && info "meta.json ada ($(wc -c <"results/${rid}/meta.json" | tr -d ' ') byte)"
    return "$rc"
  fi

  if [ ! -f "results/${rid}/raw.jsonl" ]; then
    fail "raw.jsonl tidak ada di results/${rid} — runner tidak menulis data iterasi (rc=${rc})."
    fail "Log runner: ${log_file}"
    [ "$rc" -eq 0 ] && rc=1
    return "$rc"
  fi

  info "summarize: bun run ${SUMMARIZER} --input results/${rid}/raw.jsonl --out results/${rid}/summary"
  local sum_rc=0
  bun run "$SUMMARIZER" --input "results/${rid}/raw.jsonl" --out "results/${rid}/summary" 2>&1 | tee -a "$log_file"
  sum_rc=${PIPESTATUS[0]}
  if [ "$sum_rc" -ne 0 ]; then
    fail "summarize gagal (rc=${sum_rc}) untuk results/${rid}/summary; log: ${log_file}"
    [ "$rc" -eq 0 ] && rc="$sum_rc"
    return "$rc"
  fi

  display_summary "$rid"
  local gate_rc=0
  correctness_gate "$rid" || gate_rc=1
  if [ "$gate_rc" -ne 0 ] && [ "$rc" -eq 0 ]; then rc=1; fi
  [ "$rc" -eq 0 ] && ok "kombinasi ${label} selesai (runner rc=0, summarize rc=0, gate lulus)"
  return "$rc"
}

# ------------------------------------------------------------- eksekusi -----
run_combination_loop() {
  local sf net cache rc ds_rc
  for sf in "${SF_LIST[@]}"; do
    if ! sf_available "$sf"; then
      for net in "${NET_LIST[@]}"; do
        for cache in "${CACHE_LIST[@]}"; do
          record_skip "sf=${sf} network=${net} cache=${cache} — dataset SF${sf} belum siap"
          warn "[SKIP] sf=${sf} network=${net} cache=${cache} — dataset SF${sf} belum dimuat/dibangkitkan (lihat pesan di atas)"
        done
      done
      continue
    fi
    ds_rc="$(data_state_rc_of "$sf")"
    if [ "$DRY_RUN" != "1" ] && [ "$ds_rc" != "0" ]; then
      for net in "${NET_LIST[@]}"; do
        for cache in "${CACHE_LIST[@]}"; do
          record_skip_mismatch "sf=${sf} network=${net} cache=${cache} — data-state mismatch (DB != SF${sf})"
          warn "[SKIP] sf=${sf} network=${net} cache=${cache} — data-state gate gagal; runner/k6 TIDAK dijalankan (lihat pesan actionable di atas)"
        done
      done
      continue
    fi
    for net in "${NET_LIST[@]}"; do
      if [ "$net" = "localhost" ] && [ "$LOCALHOST_FEASIBLE" != "1" ]; then
        for cache in "${CACHE_LIST[@]}"; do
          record_skip "sf=${sf} network=localhost cache=${cache} — guard network-profile localhost gagal"
          warn "[SKIP] sf=${sf} network=localhost cache=${cache} — netem/profil mediator tidak sesuai (lihat pesan actionable di atas)"
        done
        continue
      fi
      if [ "$net" = "netem" ] && [ "$NETEM_FEASIBLE" != "1" ]; then
        for cache in "${CACHE_LIST[@]}"; do
          record_skip "sf=${sf} network=netem cache=${cache} — netem belum siap"
          warn "[SKIP] sf=${sf} network=netem cache=${cache} — netem belum aktif (lihat pesan actionable di atas)"
        done
        continue
      fi
      for cache in "${CACHE_LIST[@]}"; do
        if [ "$cache" = "cold" ] && [ "$COLD_FEASIBLE" != "1" ]; then
          record_skip "sf=${sf} network=${net} cache=cold — butuh DV_ALLOW_SUDO=1"
          warn "[SKIP] sf=${sf} network=${net} cache=cold — cold run butuh sudo (DV_ALLOW_SUDO=0)"
          continue
        fi
        if run_combo "$sf" "$net" "$cache"; then
          record_ok "sf=${sf} network=${net} cache=${cache}"
        else
          record_fail "sf=${sf} network=${net} cache=${cache}"
        fi
      done
    done
  done
}

run_combination_loop

# --------------------------------------------------------------- ringkasan --
hdr "RINGKASAN RUN MATRIX — profile=${PROFILE}"
if [ "${#RESULT_LINES[@]}" -gt 0 ]; then
  for line in "${RESULT_LINES[@]}"; do printf '%s\n' "$line"; done
else
  echo "(tidak ada kombinasi yang dijalankan)"
fi
echo
echo "TOTAL: OK=${TOTAL_OK} FAIL=${TOTAL_FAIL} SKIP=${TOTAL_SKIP} (skip-data-state=${TOTAL_SKIP_MISMATCH})"

if [ "$TOTAL_FAIL" -gt 0 ]; then
  fail "ada kombinasi gagal — periksa log di .run/run_matrix-*.log"
  exit 1
fi
if [ "$TOTAL_SKIP_MISMATCH" -gt 0 ]; then
  fail "ada ${TOTAL_SKIP_MISMATCH} kombinasi diminta yang di-SKIP karena data-state mismatch (DB PostgreSQL dv_rel != SF target)."
  fail "Runner/k6 TIDAK dijalankan untuk kombinasi tsb. SF diminta: ${SF_LIST[*]}"
  fail "Reload dataset SF yang diminta lalu ulangi:"
  fail "    bun run scripts/datasets/load-all.ts --sf <sf> && bun run scripts/datasets/load-etl.ts --sf <sf>"
  exit 1
fi
if [ "$TOTAL_OK" -eq 0 ]; then
  fail "tidak ada kombinasi yang berhasil dijalankan (semua di-SKIP)."
  fail "Penuhi prasyarat di atas (mediator healthy, dataset SF, netem/cold) lalu ulangi."
  exit 1
fi
ok "run matrix selesai: ${TOTAL_OK} kombinasi OK, ${TOTAL_SKIP} skip, 0 gagal."
exit 0
