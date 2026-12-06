# P1 — Panduan Operasional Harness Benchmark (Tahap C)

Panduan ini menjelaskan cara menjalankan lapisan pengukuran **Tahap C** (`dv-middleware`):
matriks `k6` → `raw.jsonl` → `summary.{json,csv,md}`, termasuk orkestrasi CPU pinning,
`tc netem`, dan `drop_caches`. Dokumen ini **operasional** (copy-paste commands), bukan
laporan hasil. Spesifikasi beku ada di
[`docs/P1_CONTRACT.md`](P1_CONTRACT.md), kontrak harness di
[`.run/TAHAP_C_HARNESS_CONTRACT.md`](../.run/TAHAP_C_HARNESS_CONTRACT.md), dan
pemetaan Bab 3 §3.7–§3.8 di §12 dokumen ini.

> **Aturan keras:** **jangan** `docker compose down` (data 4 DBMS tidak memakai *named
> volume*; gunakan `docker compose stop`), jangan mengubah `src/**`, katalog, skenario,
> atau oracle dari workstream ini. Langkah `sudo` (netem, `drop_caches`, `swapoff`)
> **hanya dijalankan user dari terminal**, bukan dari sesi agent.

---

## 0. Peta berkas Tahap C

| Komponen | Berkas | Peran |
|---|---|---|
| Skrip k6 (6 skenario) | `benchmarks/k6/{common,q1,q2,q3,q4,w1,w2}.js` | Beban HTTP ke mediator; mencetak `DV_ITER` per iterasi terukur |
| Runner matriks | `scripts/harness/runner.ts` | Bangun sel (teracak deterministik), jalankan `taskset -c 15 k6 run`, tulis `raw.jsonl` + `meta.json` + sampler |
| Tipe & JSONL | `scripts/harness/{types,jsonl,sampler}.ts` | Skema `IterationRecord`/`RunMetadata`, writer append-only, snapshot `/v1/metrics` + `docker stats` |
| Statistik & summarizer | `scripts/harness/{stats,stats.test,summarize}.ts` | p50/p95/mean/SD/CI95, Mann-Whitney U, Wilcoxon, Kruskal-Wallis, rank-biserial; `summary.{json,csv,md}` |
| Orkestrasi mediator | `orchestration/start_mediator.sh` | `start/stop/status/restart` mediator `taskset -c ${BUN_CPUS}` |
| Entrypoint matriks | `orchestration/run_matrix.sh` | Health check → runner per kombinasi → deteksi `run_id` → summarize → gate correctness |
| Wrapper sudo | `orchestration/sudo_netem.sh`, `orchestration/sudo_dropcaches.sh` | Cek/dry-run + delegasi untuk langkah user ber-sudo |
| CPU map | `scripts/cpu-map.env` | `BUN_CPUS=8-11`, `K6_CPUS=15`, cpuset DBMS |
| Hasil | `results/<run_id>/…` (git-ignored) | `raw.jsonl`, `meta.json`, `k6/*.json`, `summary/*` |

---

## 1. Prasyarat

### 1.1 Host & tool

- Linux Mint 22.2, kernel dengan cgroup v2; CPU map aktif: 6 P-core + 4 E-core (16 thread).
- Bun 1.4.5 (`~/.bun/bin/bun`), k6 **v2.4.0 custom build** (`/usr/bin/k6`), DuckDB CLI
  (`~/.duckdb/cli/latest`), `jq`, `curl`, `taskset`, `ip`/`tc` (iproute2), `ss`.
- Docker Engine + Compose berjalan; PostgreSQL native **dimatikan** (port 5432 dipakai
  kontainer). Lihat [`docs/SETUP_STATUS.md`](SETUP_STATUS.md) §4/§8.
- PATH kanonik untuk semua perintah:
  ```bash
  export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:$PATH"
  cd ~/dv-middleware          # symlink ke ~/test-LateX/experiments
  ```

### 1.2 Stack 4 DBMS

```bash
cd ~/dv-middleware
docker compose ps                                  # 4 kontainer Up (healthy)
bash orchestration/wave2_verify.sh                 # wajib PASS=6 FAIL=0
bun run scripts/verify-db.ts                       # 4/4 [OK]
```

### 1.3 Data & oracle per profil

| Kebutuhan | Smoke | Pilot | Full |
|---|---|---|---|
| SF TPC-H ter-generate | 0.01 | 0.01, 0.1 (opsional) | 0.01, 0.1, 0.5, 1 |
| Manifest load ada | `datasets/manifests/load_sf001.json` | +`load_sf01.json` (opsional) | +`load_sf05.json`, `load_sf1.json` |
| Oracle | `benchmarks/oracles/0.01.json` | +`0.1.json` | +`0.5.json`, `1.json` |
| `dv_etl` (strategi `etl`) | SF0.01 sudah termaterialisasi | +SF0.1 (bila diukur) | +SF0.5/1 |

`run_matrix.sh` **mendeteksi** manifest ini dan me-*skip* kombinasi yang datanya belum
siap dengan pesan actionable (lihat §10.4). SF 0.5/1 belum dimuat pada snapshot Tahap C;
siapkan dengan perintah di §4.4.

### 1.4 Mediator

Mediator adalah proses host Bun di `http://127.0.0.1:8787`, token bearer
**`dv-bench-token`** (header `Authorization: Bearer dv-bench-token`); `/v1/health` publik.
Jangan mengubah kode mediator untuk benchmark. Dinyalakan/dihentikan lewat
`orchestration/start_mediator.sh` (§3.1).

---

## 2. CPU pinning & aturan isolasi

Nilai dari `scripts/cpu-map.env` (sumber tunggal; jangan hard-code di skrip baru):

| Peran | Variable | cpuset | Catatan |
|---|---|---|---|
| PostgreSQL | `PG_CPUS` | `0-3` | 2 P-core (4 thread) |
| MySQL | `MYSQL_CPUS` | `4-7` | 2 P-core (4 thread) |
| **Bun mediator** | `BUN_CPUS` | `8-11` | `taskset` oleh `start_mediator.sh` |
| MongoDB | `MONGO_CPUS` | `12,13` | 2 E-core |
| Redis | `REDIS_CPUS` | `14` | 1 E-core |
| **k6** | `K6_CPUS` | `15` | `taskset` oleh runner |

Aturan:

1. Mediator **wajib** `taskset -c 8-11 bun run src/index.ts`; k6 **wajib** `taskset -c 15`.
   Verifikasi: `taskset -cp "$(cat .run/mediator.pid)"` → `current affinity list: 8-11`.
2. Satu run pada satu waktu: jangan menjalankan dua runner/dua k6 paralel, jangan
   membuka workload berat lain saat mengukur (mitigasi validitas internal, Bab 3 §3.8.3).
3. Jangan mengubah `docker-compose.yml`, `mem_limit`, cpuset kontainer, atau versi image
   (Bab 3 §3.9.2, Tabel `tab:lingkungan-perangkat-lunak`).
4. Catat deviasi apa pun (mis. swap host masih aktif → `sudo swapoff -a` saat run) di
   catatan run; `free -m` sebelum/sesudah bila perlu.

---

## 3. CLI skrip orkestrasi

Semua skrip: bash strict mode, `chmod +x`, tidak menyentuh git/docker, tidak
`docker compose down`. `--help`/`-h` selalu tersedia.

### 3.1 `orchestration/start_mediator.sh`

```bash
bash orchestration/start_mediator.sh start      # nyalakan + tunggu /v1/health ≤ 30 dtk
bash orchestration/start_mediator.sh status     # cek PID + health (default tanpa arg)
bash orchestration/start_mediator.sh stop       # SIGTERM → ≤10 dtk → SIGKILL → hapus pidfile
bash orchestration/start_mediator.sh restart    # stop lalu start
```

- Menyalakan `taskset -c ${BUN_CPUS} bun run src/index.ts` di background; log
  `.run/mediator.log`, PID `.run/mediator.pid`.
- `start` idempoten: bila PID hidup **atau** `/v1/health` OK → hanya info (tidak start ganda);
  bila port 8787 dipakai proses lain yang tidak sehat → gagal dengan pesan jelas.
- Gagal sehat ≤30 dtk → exit 1 + `tail` log 30 baris terakhir + proses dibersihkan.
- Variabel opsional: `DV_HEALTH_TIMEOUT` (30), `DV_STOP_TIMEOUT` (10), `DV_BASE_URL`
  (`http://127.0.0.1:8787`), `DV_PROFILE` (`localhost` default; `netem` untuk matriks netem).
- Exit code: `0` = OK/sehat; `1` = gagal/tidak sehat.

### 3.2 `orchestration/run_matrix.sh`

```bash
bash orchestration/run_matrix.sh [smoke|pilot|full] [opsi]
```

| Opsi | Arti | Default |
|---|---|---|
| `--sf <n>[,<n>…]` | override SF | smoke `0.01`; pilot `0.01` (+`0.1` bila termuat); full `0.01,0.1,0.5,1` |
| `--network <localhost\|netem>` | override jaringan | smoke/pilot `localhost`; full keduanya |
| `--cache <warm\|cold>` | override cache OS | smoke/pilot `warm`; full keduanya |
| `--warmup <n>` | iterasi pemanasan dibuang | smoke 2; pilot/full 5 |
| `--iters <n>` | iterasi terukur | smoke 5; pilot/full 10 |
| `--seed <n>` | seed urutan acak sel | 42 |
| `--dry-run` | runner hanya tulis `meta.json` + daftar sel; health & summarize dilewati | — |
| `-h, --help` | bantuan | — |

Perilaku: cek `GET /v1/health` (kecuali `--dry-run`) → untuk tiap kombinasi panggil
`bun run scripts/harness/runner.ts --mode … --sf … --network … --cache … --warmup …
--iters … --seed …` → deteksi `run_id` (stdout `RESULTS_DIR=results/<run_id>` /
`RUN_ID=…`, fallback direktori `results/run-*` terbaru) → panggil
`bun run scripts/harness/summarize.ts --input results/<run_id>/raw.jsonl --out
results/<run_id>/summary` → tampilkan `summary.md` + gate correctness → propagasi exit code.

- Env: `DV_ALLOW_SUDO` (**0** default; lihat §8.2), `DV_BASE_URL`, `BUN_CPUS`, `K6_CPUS`.
- Exit code: `0` semua kombinasi yang dijalankan OK; `1` ada kombinasi gagal/gate gagal/
  semua di-skip; `2` prasyarat belum tersedia (runner/summarizer/bun).
- Profil `full` **tidak** memaksa semua 16 kombinasi berhasil: kombinasi netem/cold/SF
  yang belum siap akan di-skip dengan pesan actionable (staged runbook §4.4).

### 3.3 `orchestration/sudo_netem.sh` (user)

```bash
bash orchestration/sudo_netem.sh status                    # qdisc aktif (tanpa sudo)
bash orchestration/sudo_netem.sh on 2ms 1gbit --check      # cetak perintah saja
bash orchestration/sudo_netem.sh on 2ms 1gbit              # AKTIFKAN (sudo, terminal user)
bash orchestration/sudo_netem.sh off                       # MATIKAN (sudo)
```

Validasi interface `br-dvnet` lebih dulu; delegasi ke `scripts/netem.sh {on|off|status}`.
`--check`/`-n`/`--dry-run` tidak menjalankan sudo/tc apa pun.

### 3.4 `orchestration/sudo_dropcaches.sh` (user, cold run)

```bash
bash orchestration/sudo_dropcaches.sh --check    # validasi pra-syarat, TANPA sudo
bash orchestration/sudo_dropcaches.sh            # sync && echo 3 | sudo tee /proc/sys/vm/drop_caches
```

`--check` hanya menampilkan perintah + memeriksa path `/proc/sys/vm/drop_caches`,
`/proc/sys/vm`, `sync`, `sudo`; **tidak** menjalankan `echo 1 | sudo -n tee …`. Exit 0 bila
pra-syarat lengkap. Dipanggil runner per sel bila `--cache cold` dan user menjalankan
matriks dengan `DV_ALLOW_SUDO=1`.

---

## 4. Menjalankan benchmark (copy-paste)

> Semua perintah dari `cd ~/dv-middleware` dengan
> `export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:$PATH"`.

### 4.1 Smoke — wajib lulus Wave 2 (10 sel)

SF0.01, localhost, warm; sel = Q1–Q4 × {`proposed`,`no_pushdown`} + `w1` + `w2`;
2 warm-up + 5 iterasi terukur.

```bash
bash orchestration/start_mediator.sh start
bash orchestration/run_matrix.sh smoke
bash orchestration/start_mediator.sh stop
```

Cek cepat: `results/<run_id>/raw.jsonl` ada, semua baris Q1–Q4 `"correctnessOk":true`,
`GATE LULUS` tercetak, `results/<run_id>/summary/summary.{json,csv,md}` ada.

Runner/summarizer bisa juga dipanggil manual (debug satu kombinasi):

```bash
bun run scripts/harness/runner.ts --mode smoke --sf 0.01 --network localhost \
  --cache warm --warmup 2 --iters 5 --seed 42
bun run scripts/harness/summarize.ts \
  --input results/<run_id>/raw.jsonl --out results/<run_id>/summary
```

### 4.2 Pilot — 5 strategi × Q1–Q4 + W1/W2 (22 sel)

SF0.01 (localhost, warm). Bila SF0.1 sudah dimuat (`datasets/manifests/load_sf01.json`),
`run_matrix.sh` otomatis menambahkan SF0.1 ke daftar SF; jika belum, siapkan dulu (boleh
dilewati — pilot tetap jalan untuk SF0.01):

```bash
bun run scripts/datasets/generate.ts --sf 0.1
bun run scripts/datasets/build-oracle.ts --sf 0.1
bun run scripts/datasets/load-all.ts --sf 0.1
bun run scripts/datasets/load-etl.ts --sf 0.1       # untuk strategi etl
```

Jalankan:

```bash
bash orchestration/start_mediator.sh start
bash orchestration/run_matrix.sh pilot --warmup 5 --iters 10 --seed 42
bash orchestration/start_mediator.sh stop
```

### 4.3 Dry-run (validasi antarmuka tanpa k6/DB/mediator)

```bash
bash orchestration/run_matrix.sh smoke --dry-run
bash orchestration/run_matrix.sh pilot --dry-run
bash orchestration/run_matrix.sh full  --dry-run     # hanya meta.json + daftar sel
```

Tidak memerlukan mediator sehat; berguna untuk memastikan matriks 10/22 sel dan
`run_id` terdeteksi sebelum run nyata.

### 4.4 Full — matriks 16 kombinasi (staged, user terminal)

Matriks penuh: SF `{0.01, 0.1, 0.5, 1}` × `{localhost, netem}` × `{warm, cold}`;
per kombinasi 22 sel, warm-up 5 + 10 iterasi terukur. Karena netem/cold butuh langkah
sudo dan profil mediator berbeda, jalankan **bertahap**:

**(a) Siapkan data SF 0.5 & 1** (berat: disk/waktu; sekali saja):

```bash
for sf in 0.5 1; do
  bun run scripts/datasets/generate.ts --sf "$sf"
  bun run scripts/datasets/build-oracle.ts --sf "$sf"
  bun run scripts/datasets/load-all.ts --sf "$sf"
  bun run scripts/datasets/load-etl.ts --sf "$sf"    # opsional, untuk strategi etl
done
```

**(b) Warm + localhost** (seluruh SF):

```bash
bash orchestration/start_mediator.sh start
bash orchestration/run_matrix.sh full --network localhost --cache warm
bash orchestration/start_mediator.sh stop
```

**(c) Warm + netem** (user, terminal — sudo):

```bash
bash orchestration/sudo_netem.sh on 2ms 1gbit
bash orchestration/sudo_netem.sh status                 # pastikan qdisc netem aktif
DV_PROFILE=netem bash orchestration/start_mediator.sh restart
bash orchestration/run_matrix.sh full --network netem --cache warm
# setelah selesai, kembalikan baseline:
bash orchestration/sudo_netem.sh off
bash orchestration/start_mediator.sh restart            # mediator profile localhost lagi
```

**(d) Cold** (user, terminal — `DV_ALLOW_SUDO=1` agar runner boleh memanggil
`sudo_dropcaches.sh` per sel; sudo password diminta sekali/per waktu cache):

```bash
bash orchestration/start_mediator.sh start
DV_ALLOW_SUDO=1 bash orchestration/run_matrix.sh full --network localhost --cache cold
bash orchestration/start_mediator.sh stop
```

Catatan:
- `bash orchestration/run_matrix.sh full` dengan default (`DV_ALLOW_SUDO=0`, netem mati)
  akan menjalankan kombinasi yang feasible dan **skip** sisanya dengan pesan actionable —
  bukan kegagalan fatal.
- Validasi dulu dengan SF kecil (`--sf 0.01`) sebelum cold run penuh (drop_caches
  host-wide memperlambat I/O sementara).
- Jangan menjalankan tahap (b)–(d) bersamaan; satu run pada satu waktu (§2).

### 4.5 Estimasi volume iterasi (bukan waktu)

| Profil | Sel | Iterasi terukur/sel | Total iterasi terukur |
|---|---:|---:|---:|
| smoke | 10 | 5 | 50 (+20 warm-up) |
| pilot | 22 | 10 | 220 (+110 warm-up) |
| full per kombinasi | 22 | 10 | 220 (+110 warm-up) |
| full 16 kombinasi | 352 | 10 | 3.520 (+1.760 warm-up) |

Durasi bergantung mesin & kombinasi; ukur sekali per profil sebelum menjadwalkan run panjang.

---

## 5. Artefak hasil & struktur `raw.jsonl`

### 5.1 Layout `results/<run_id>/`

```text
results/<run_id>/
├── raw.jsonl        # 1 IterationRecord per baris (iterasi TERUKUR saja)
├── meta.json        # RunMetadata (mode, sf, network, cacheMode, seed, CPU map, dll.)
├── k6/<cell>.json   # summary-export k6 per sel (mentah, untuk audit)
└── summary/
    ├── summary.json
    ├── summary.csv
    └── summary.md
```

`run_id = run-<YYYYMMDD-HHMMSS>-<mode>-<network>-<cache>` (timestamp UTC; mis.
`run-20261130-180204-smoke-localhost-warm`). `results/`, `.run/`, `.data/` ter-ignore
`.gitignore` (raw JSONL tidak di-commit; ringkasan untuk laporan disalin ke `docs/`).

### 5.2 `meta.json` — `RunMetadata` (kontrak §3.3)

Field utama: `runId`, `mode` (`smoke|pilot|full`), `network`, `cacheMode`, `sf`, `seed`,
`createdAt` (ISO UTC), `gitCommit`, `host`, `cpuMap:{bun,k6}`, `warmup`, `iters`,
`k6Version`, `mediator:{baseUrl,health}`, `matrix[]` (sel yang dijalankan, sudah teracak).

### 5.3 `raw.jsonl` — `IterationRecord` (kontrak §3.3, WAJIB persis)

Satu baris JSON per iterasi terukur (warm-up **tidak** dicatat). Bentuk:

```jsonc
{ "runId":"run-20261130-180204-smoke-localhost-warm",
  "cell": { "id":"q1__proposed", "scenario":"q1", "strategy":"proposed",
            "sf":"0.01", "network":"localhost", "cacheMode":"warm" },
  "kind":"read", "iteration":0, "warmup":false,
  "latencyMs":1.8, "httpStatus":200, "correctnessOk":true,
  "rowCount":100, "expectedRowCount":100,
  "checksum":"sha256:…", "expectedChecksum":"sha256:…",
  "metrics": { "rowsScanned":100, "bytesTransferred":15272, "rssMb":52.1 },
  "sampler": { "sourceRows":{"postgres":100,"mysql":0,"mongodb":0,"redis":0},
               "sourceBytes":{…}, "joinMs":0, "assembleMs":0, "queryTotalMs":1.9,
               "redisLookups":{…}, "peakRssMb":52.1,
               "dockerMem":{"dv-postgres":"174.1MiB / 2GiB", …} },
  "extras": { "mutationStatus":null, "probeOk":null, "stalenessMs":null,
              "compensationOk":null, "retryOk":null },
  "error": null, "timestamp":"2026-11-30T18:02:05.000Z" }
```

| Grup | Field | Arti |
|---|---|---|
| Identitas | `runId`, `cell.id` (`<scenario>__<strategy>`), `cell.scenario/strategy/sf/network/cacheMode` | Sel matriks asal baris |
| Iterasi | `kind` (`read|write`), `iteration` (0-based), `warmup` | `warmup:false` untuk baris terukur |
| Baca | `latencyMs`, `httpStatus`, `correctnessOk` | Latensi end-to-end, status HTTP, gate kebenaran |
| Kebenaran baca | `rowCount`, `expectedRowCount`, `checksum`, `expectedChecksum` | Dibandingkan dengan oracle `benchmarks/oracles/<sf>.json` |
| Beban | `metrics.rowsScanned`, `metrics.bytesTransferred`, `metrics.rssMb` | Efektivitas pushdown/transfer, memori |
| Sampler | `sampler.*` | Snapshot `GET /v1/metrics` (rows/bytes per sumber, join/assemble, redis lookups, peak RSS) + `docker stats` **sesudah** sel |
| Tulis | `extras.{mutationStatus,probeOk,stalenessMs,compensationOk,retryOk}` | W1/W2: committed/compensated, probe, staleness, kompensasi, retry |
| Lain | `error`, `timestamp` | Pesan error bila ada; waktu iterasi (ISO UTC) |

Sel tulis: `strategy:"-"`, `checksum`/`rowCount` = `null`; W1 normalnya `httpStatus 201`
+ `mutationStatus:"committed"`; W2 normalnya `httpStatus 503` +
`mutationStatus:"compensated"` + `compensationOk/retryOk`.

### 5.4 Lapisan k6 (`DV_ITER` & logrus)

Skrip k6 mencetak satu baris per iterasi terukur dengan
`console.log("DV_ITER " + JSON.stringify(rec))`. Namun output `console.log()` dibungkus
logrus:

```text
time="2026-12-01T00:00:00Z" level=info msg="DV_ITER {\"kind\":\"read\",…}" source=console
```

Runner mengurai dengan (kontrak §3.2):

```ts
const m = line.match(/msg="(DV_ITER .*)" source=console\s*$/);
const payload = JSON.parse(`"${m[1].slice("DV_ITER ".length)}"`); // unescape Go string
const rec = JSON.parse(payload);
```

`handleSummary()` juga boleh mengembalikan satu baris `stdout: "DV_SUMMARY <json>"`
(tidak dibungkus logrus). Bila `DV_ITER` kosong (log berubah/format beda), runner dapat
menyintesis record agregat dari `--summary-export` dengan flag `--fallback-summary`
(agregat, bukan per iterasi — catat sebagai deviasi di laporan).

---

## 6. Output summarizer (`summary.{json,csv,md}`)

Dipanggil otomatis oleh `run_matrix.sh` setelah runner; bisa manual:

```bash
bun run scripts/harness/summarize.ts \
  --input results/<run_id>/raw.jsonl --out results/<run_id>/summary [--baseline no_pushdown]
```

Sifat: warm-up dan baris `correctnessOk !== true` **dikecualikan** dari statistik dan
dilaporkan sebagai `correctness_fail`; output **tidak pernah** mengandung `NaN`/`Infinity`
(sanitasi; pelanggaran → exit 1). Exit code `0` walau ada `correctness_fail` (dilaporkan),
`1` untuk kegagalan I/O/argumen, `2` argumen salah. Baseline default `no_pushdown`
(`--baseline` bisa `nested_loop`, dll.) untuk rasio/speedup.

### 6.1 `summary.json` (kontrak §3.4)

```jsonc
{ "runId":"run-…", "generatedAt":"…",
  "cells":[{ "cellId":"q1__proposed", "scenario":"q1", "strategy":"proposed", "kind":"read",
             "n":5, "correctnessOk":true, "p50":1.8, "p95":2.4, "mean":1.9, "stddev":0.2,
             "ci95":[1.7,2.1], "rowsScanned":100, "bytesTransferred":15272,
             "pushdownReductionVsNoPushdown":0.85, "speedupVsNoPushdown":1.4,
             "speedupVsNestedLoop":null, "peakRssMb":52.1,
             "correctnessFail":0, "warmupExcluded":2, "…":"(diagnostik tambahan)" }],
  "tests":[{ "scenario":"q1", "pair":"proposed_vs_no_pushdown", "test":"mann_whitney_u",
             "u":0, "z":-2.6, "p":0.009, "effectSizeRankBiserial":-0.84,
             "direction":"proposed_lebih_cepat", "significant":true }],
  "meta":{ "recordsTotal":50, "recordsUsed":50, "warmupExcluded":20,
           "correctnessFailRows":0, "parseErrors":0, "baseline":"no_pushdown",
           "alpha":0.05, "readCells":8, "writeCells":2, "methods":{…}, "warnings":[…] } }
```

### 6.2 `summary.csv`

Satu baris per sel, kolom datar (siap pivot Excel):
`scenario, strategy, kind, cellId, n, rowsTotal, rowsCorrect, correctnessFail, correctnessOk,
warmupExcluded, p50, p95, mean, stddev, ci95Lo, ci95Hi, rowsScannedSum, rowsScannedMean,
bytesTransferredSum, bytesTransferredMean, rowsScannedRatioVsNoPushdown,
pushdownReductionVsNoPushdown, bytesReductionVsNoPushdown, speedupVsNoPushdown,
speedupVsNestedLoop, peakRssMb, stalenessP50/P95, recoveryP50/P95, probeOkRate,
compensationRate, retryOkRate, duplicateFreeRate, idempotencyOkRate, errorCount`.

### 6.3 `summary.md`

Lima bagian siap salin ke Bab IV:

1. **Perbandingan strategi per skenario (read)** — `n`, p50, p95, mean±SD, CI95,
   status correctness (✅/❌).
2. **Pushdown, transfer data, memori** — rows scanned Σ & per iterasi, bytes transfer,
   rasio rows & reduksi rows/bytes vs baseline, speedup p50 vs baseline & vs `nested_loop`,
   peak RSS.
3. **Uji hipotesis non-parametrik** — `U`/`H`, p-value, effect size rank-biserial, arah,
   signifikan (α = 0.05).
4. **Skenario tulis W1/W2** — p50/p95, staleness, recovery, mutation status,
   compensation/retry/probe rates.
5. **Catatan correctness & integritas** — total/dipakai baris, warm-up dikecualikan,
   `correctness_fail` per sel, parse error.

---

## 7. Gate correctness & cara membaca statistik

### 7.1 Gate correctness (wajib lulus sebelum angka dipakai)

- **Per iterasi baca (Q1–Q4, semua strategi)**: `httpStatus == 200`,
  `checksum == expectedChecksum` (oracle DuckDB), `rowCount == expectedRowCount`.
  Mismatch → `correctnessOk:false` → dikecualikan dari statistik, dihitung
  `correctness_fail`; run **tidak sah**.
- **W1**: `201 committed`, probe PG+Mongo `found===1`, replay key sama → `409 replayed`
  (`idempotencyOk`), `stalenessMs` terukur, record uji dibersihkan.
- **W2**: fault Mongo gagal → `503 compensated`, probe 0 di semua sumber
  (`compensationOk`), retry key+payload sama → `201 committed` & probe tepat 1
  (`retryOk`, `duplicateFree`).
- **Gate otomatis** (`run_matrix.sh` setelah summarize):
  `summary.json .meta.correctnessFailRows > 0` atau `.meta.parseErrors > 0` →
  kombinasi ditandai `FAIL`, exit code run ≠ 0, pesan actionable dicetak.
- Cek manual:
  ```bash
  jq '.meta.correctnessFailRows, .meta.parseErrors, .meta.recordsTotal' \
     results/<run_id>/summary/summary.json
  grep -c '"correctnessOk":false' results/<run_id>/raw.jsonl   # harus 0
  ```

### 7.2 Membaca p-value, effect size, dan pushdown

- **p-value** (dua sisi, α = 0.05): `p < 0.05` → perbedaan signifikan secara statistik;
  `p ≥ 0.05` → belum cukup bukti (bukan berarti sama). Gunakan bersama effect size & CI95,
  bukan p saja. Uji sesuai Bab 3 §3.8.2: **Mann-Whitney U** dua kelompok independen,
  **Wilcoxon signed-rank** berpasangan, **Kruskal-Wallis H** untuk 5 strategi sekaligus.
- **Effect size rank-biserial** `r = 2U₁/(n₁n₂) − 1` (rentang −1…+1). Panduan |r|:
  ±0,1 kecil, ±0,3 sedang, ±0,5 besar (Kerby, 2014). Tanda pada `summary.md`:
  `r` negatif = `proposed` cenderung **lebih cepat** (latensi lebih kecil).
  Laporkan `r` bersama p, bukan hanya "signifikan".
- **CI95**: interval keyakinan 95% untuk mean (t-distribution). CI yang tidak tumpang
  tindih antar strategi mendukung perbedaan praktis; CI lebar (n kecil) → hati-hati.
- **Pushdown** (kolom §6.3 bagian 2):
  - `rowsScanned` & `bytesTransferred` adalah volume yang diproses/di-transfer.
  - `Rasio rows vs baseline` < 1 dan `Reduksi rows/bytes` > 0% → pushdown memfilter
    lebih awal di sumber (semakin besar reduksi semakin baik).
  - `Speedup p50 vs baseline` = p50 baseline ÷ p50 `proposed`; > 1 berarti `proposed`
    lebih cepat, < 1 lebih lambat. `speedupVsNestedLoop` hanya terisi bila strategi
    `nested_loop` ikut diukur pada run tsb.
- **Memori**: `peakRssMb` per sel (RSS mediator + snapshot `docker stats`); bandingkan
  dengan batas kontainer (`2GiB`/`2GiB`/`2GiB`/`1GiB`) dan bahas trade-off hash join.
- **Tulis**: `stalenessMs` (jendela dari respons mutasi sampai probe sukses),
  `recoveryMs` (W2 pemulihan), `compensationRate`, `retryOkRate`, `probeOkRate`,
  `duplicateFreeRate` — laporkan sebagai persentase/median.

### 7.3 Urutan membaca `summary.md` saat menulis Bab IV

1. Bagian 1 (p50/p95/CI95 per strategi) → tabel latensi utama.
2. Bagian 2 (pushdown/transfer/RSS) → klaim efisiensi pushdown + memori.
3. Bagian 3 (p-value/effect size) → klaim signifikansi & besar efek.
4. Bagian 4 (W1/W2) → konsistensi/kompensasi.
5. Bagian 5 → pastikan 0 correctness_fail sebelum angka dipakai.

---

## 8. Langkah sudo user (netem & cold cache)

Semua langkah di tabel ini dijalankan **user dari terminal** (bukan session agent/sandbox;
`sudo` tidak tersedia di sandbox). Catat waktu & hasilnya di log run.

| Kapan | Perintah (user) | Verifikasi |
|---|---|---|
| Aktifkan netem | `bash orchestration/sudo_netem.sh on 2ms 1gbit` | `bash orchestration/sudo_netem.sh status` → ada `netem delay 2ms rate 1gbit` |
| Matriks netem | `DV_PROFILE=netem bash orchestration/start_mediator.sh restart` | `curl -s localhost:8787/v1/health` → `"profile":"netem"` |
| Matikan netem | `bash orchestration/sudo_netem.sh off` | `tc qdisc show dev br-dvnet` → `noqueue` |
| Cold cache | `bash orchestration/sudo_dropcaches.sh` (atau `DV_ALLOW_SUDO=1 …run_matrix…`) | `--check` exit 0; run tanpa error `[cold]` |
| Cek pra-syarat cold | `bash orchestration/sudo_dropcaches.sh --check` | semua `[OK]`, tanpa sudo dijalankan |
| Tanpa swap (opsional) | `sudo swapoff -a` … `sudo swapon -a` (pulihkan) | `free -m` Swap=0 saat run |

### 8.1 Netem

- `tc netem` dipasang pada root qdisc bridge `br-dvnet`; mediator profil `netem` konek ke
  **IP kontainer** (`172.19.0.x`), bukan published port `127.0.0.1` (docker-proxy bisa
  melewati bridge). k6 tetap memanggil mediator via `127.0.0.1`.
- `DV_PROFILE=netem` wajib di-set saat menyalakan mediator untuk run netem; `run_matrix.sh`
  memeriksa `profile` dari `/v1/health` dan me-skip kombinasi netem bila mismatch.
- Batasan validitas (didokumentasikan di P1_PLAN): qdisc root bridge hanya menimpa
  egress host→container; respons container→host tidak tertunda. Catat di Bab IV.

### 8.2 Cold cache

- Perintah inti: `sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null`
  (drop pagecache + dentries/inodes host-wide). Diulang **sebelum tiap sel** oleh runner
  (bila `--cache cold`), sehingga `DV_ALLOW_SUDO=1` wajib agar runner berani memanggil
  wrapper; default `DV_ALLOW_SUDO=0` → `run_matrix.sh` me-skip kombinasi cold dengan
  pesan actionable.
- Efek: I/O host sementara melambat sampai cache terisi; jangan menjalankan pekerjaan
  berat lain selama cold run. Untuk uji coba, batasi `--sf 0.01 --cache cold`.

---

## 9. Cleanup data uji

### 9.1 Data W1/W2 (wajib setelah run tulis)

Harness hanya boleh menyentuh ID uji khusus: **customer `920001–920100`**,
**order `9200001–9200100`** (JANGAN menyentuh ID E2E `900001`/`900002` atau data
SF0.01 lainnya). Runner melakukan **cleanup defensif** di awal run dan setelah tiap sel
tulis, lalu verifikasi 0 baris. Verifikasi manual (read-only):

```bash
# PostgreSQL: customer + orders (nama tabel sesuai loader)
docker exec dv-postgres psql -U admin -d dv_rel -tAc \
  "SELECT 'customer', count(*) FROM customer WHERE id BETWEEN 920001 AND 920100
   UNION ALL SELECT 'orders', count(*) FROM orders WHERE id BETWEEN 9200001 AND 9200100;"

# MongoDB: customer_ext + order_ext
docker exec dv-mongo mongosh -u admin -p password123 --authenticationDatabase admin dv \
  --quiet --eval 'printjson({customer: db.customer_ext.countDocuments({id:{$gte:920001,$lte:920100}}),
                             order: db.order_ext.countDocuments({id:{$gte:9200001,$lte:9200100}})})'
```

Jika ada sisa (mis. run terhenti paksa), bersihkan hanya rentang tersebut:

```bash
docker exec dv-postgres psql -U admin -d dv_rel -c \
  "DELETE FROM orders WHERE id BETWEEN 9200001 AND 9200100;"
docker exec dv-postgres psql -U admin -d dv_rel -c \
  "DELETE FROM customer WHERE id BETWEEN 920001 AND 920100;"
docker exec dv-mongo mongosh -u admin -p password123 --authenticationDatabase admin dv \
  --quiet --eval 'db.order_ext.deleteMany({id:{$gte:9200001,$lte:9200100}}); db.customer_ext.deleteMany({id:{$gte:920001,$lte:920100}});'
```

Redis tidak ditulis oleh W1/W2 (sesuai Tabel 3.2), jadi tidak perlu cleanup Redis.

### 9.2 Artefak hasil & runtime

```bash
# arsipkan summary yang diperlukan ke docs/ atau tempat lain, lalu:
rm -rf results/run-*            # data run mentah sementara (git-ignored)
: > .run/mediator.log           # bersihkan log mediator lama (opsional)
rm -f .run/mediator.pid         # hanya bila mediator sudah berhenti
```

- `.data/mediator.db` menyimpan idempotency/outbox/audit lokal. **Hanya** reset bila
  perlu (mediator berhenti dulu): `rm -f .data/mediator.db*` — konsekuensi: riwayat
  idempotensi/outbox hilang. Jangan lakukan di tengah run.
- Jangan pernah `docker compose down`; bila stack dihentikan sementara gunakan
  `docker compose stop` (data kontainer tetap).
- Cek kesehatan kontainer & tidak ada restart tak terduga (gate Wave 2):
  ```bash
  docker inspect -f '{{.Name}} RestartCount={{.RestartCount}} Status={{.State.Status}}' \
    dv-postgres dv-mysql dv-mongo dv-redis
  ```

---

## 10. Troubleshooting

### 10.1 Mediator down / `/v1/health` gagal

```bash
bash orchestration/start_mediator.sh status
bash orchestration/start_mediator.sh start
tail -n 50 .run/mediator.log
ss -ltnp | grep ':8787'        # port dipakai proses lain?
```
- `start` gagal karena port 8787 dipakai proses non-mediator → hentikan proses tsb atau
  pakai `DV_PORT`/`DV_BASE_URL` konsisten.
- Health 200 tetapi `sources` tidak `ok` → stack DBMS bermasalah:
  `docker compose ps`, `bash orchestration/wave2_verify.sh`.
- Jangan menyalakan mediator kedua saat satu sudah sehat (script mendeteksi & tidak
  start ganda).

### 10.2 Parser `DV_ITER` k6 (logrus) — `raw.jsonl` kosong/0 baris

Gejala: runner selesai tetapi `raw.jsonl` kosong/sedikit, atau `[runner] sel … no_records`.
Penyebab & solusi:
1. Format log k6 bukan `msg="DV_ITER …" source=console` (versi k6 berbeda). Cek
   `k6 version` harus **v2.4.0** (build terkunci) dan lihat `results/<run_id>/k6/<cell>.json`
   / log runner untuk baris mentah.
2. `console.log` k6 tidak tercetak (opsi `--quiet`/`discardResponseBodies` berubah) →
   periksa `DV_ITER` di log k6; bila perlu jalankan ulang dengan `--fallback-summary`
   (agregat, catat sebagai deviasi).
3. Env sel tidak lengkap (`SCENARIO`, `STRATEGY`, `WARMUP_ITERS`, `MEASURED_ITERS`,
   `EXPECTED_CHECKSUM`, `EXPECTED_ROWCOUNT`, `CELL_ID`, `RUN_ID`, `NETWORK`, `CACHE_MODE`,
   `BASE_URL`, `AUTH_TOKEN`) → cek baris `[cpu]`/log runner.
4. `taskset -c 15`/k6 gagal dijalankan → `command -v k6`, cek `DV_K6_BIN`.
5. Sel time-out (`DV_CELL_TIMEOUT_MS`, default internal runner) → naikkan bila SF besar.

Verifikasi cepat satu sel manual (tanpa runner, mediator harus sehat):
```bash
grep -c 'DV_ITER' results/<run_id>/raw.jsonl 2>/dev/null || true
jq -c . results/<run_id>/raw.jsonl | head -1   # harus JSON valid per baris
```

### 10.3 SF0.1 prerequisite (pilot/full)

Gejala: `[WARN] SF 0.1 belum DIMUAT …`, `[SKIP] … dataset SF0.1 belum dimuat`, atau
error tabel kosong saat strategi `etl`. Urutan siapkan data **wajib**:

```bash
bun run scripts/datasets/generate.ts --sf 0.1       # 8 CSV + overlay sintetis + manifest
bun run scripts/datasets/build-oracle.ts --sf 0.1   # benchmarks/oracles/0.1.json
bun run scripts/datasets/load-all.ts --sf 0.1       # PG/MySQL/Mongo/Redis + load_sf01.json
bun run scripts/datasets/load-etl.ts --sf 0.1       # dv_etl.* (strategi etl)
```
Cek: `ls datasets/manifests/` (`tpch_sf01.sha256`, `load_sf01.json`, `etl_sf01.json`) dan
`benchmarks/oracles/0.1.json`. Untuk SF0.5/1 ulangi dengan `--sf 0.5`/`1` (berat).

### 10.4 Kombinasi netem/cold/SF di-skip `run_matrix.sh`

Itu **by design**: pesan `[WARN]` di awal run menyebut penyebab + perintah perbaikan.
Ringkasnya:

| Pesan | Perbaikan |
|---|---|
| `interface br-dvnet tidak ada` | `cd ~/dv-middleware && docker compose up -d` (user; jangan `down`) |
| `qdisc netem belum aktif` | `bash orchestration/sudo_netem.sh on 2ms 1gbit` lalu restart mediator `DV_PROFILE=netem` |
| `mediator profile='localhost', harus 'netem'` | `DV_PROFILE=netem bash orchestration/start_mediator.sh restart` |
| `cache=cold tidak feasible dengan DV_ALLOW_SUDO=0` | jalankan `DV_ALLOW_SUDO=1 bash orchestration/run_matrix.sh … --cache cold` dari terminal user |
| `dataset SF<x> belum dimuat/dibangkitkan` | lihat §10.3 |
| semua di-SKIP → exit 1 | penuhi prasyarat di atas lalu ulangi; bukan kegagalan kode |

### 10.5 Summarizer error / output aneh

- `[summarize] input tidak ditemukan` → `run_id` salah; cek `ls -1dt results/* | head`.
- `NaN/Infinity` (sanitasi gagal, exit 1) → kumpulkan `raw.jsonl` & laporkan ke workstream
  harness; biasanya akibat field `null`/`NaN` dari sel gagal.
- `correctness_fail > 0` → **jangan** pakai angka; periksa oracle vs mediator untuk
  skenario/strategi tersebut (lihat `summary.md` bagian 5).
- `parseErrors > 0` → format `raw.jsonl` tidak sesuai kontrak §3.3; cek writer runner.

### 10.6 Lain-lain

- `bun: command not found` → `export PATH="$HOME/.bun/bin:$PATH"`.
- `Permission denied` saat `bash orchestration/*.sh` → `chmod +x orchestration/*.sh`.
- `taskset` tidak ada / affinity salah → `taskset -cp "$(cat .run/mediator.pid)"`;
  `scripts/cpu-map.env` harus ter-source (script melakukannya otomatis).
- Hasil sangat bervariasi → pastikan tidak ada workload lain, mediator & k6 ter-pin,
  warm run ≥5 warm-up, ulangi run; pertimbangkan mencatat suhu/frekuensi CPU.
- `docker compose` command lain **jangan** dijalankan dari script harness; script hanya
  membaca state (`ps`, `stats`, `inspect`) dan memanggil mediator host.

---

## 11. Asumsi antarmuka & catatan integrasi Wave 2

1. **Runner** (`scripts/harness/runner.ts`) menerima
   `--mode smoke|pilot|full --sf <list> --network localhost|netem --cache warm|cold
   --warmup N --iters N --seed N [--dry-run] [--fallback-summary] [--run-id <id>]`;
   menulis `results/<run_id>/{raw.jsonl,meta.json,k6/}` dan mencetak baris terakhir
   `RUN_ID=<id>` serta `RESULTS_DIR=<path>`. `run_matrix.sh` mendeteksi `run_id` dari
   output tsb (fallback: direktori `results/run-*` baru), dan hanya meneruskan
   `--run-id-out` bila flag itu ada di `--help` runner (runner saat ini tidak memilikinya).
2. **Summarizer** (`scripts/harness/summarize.ts`) menerima
   `--input <raw.jsonl> --out <dir> [--baseline <strategi>]`; menulis
   `summary.{json,csv,md}`; `correctness_fail` dilaporkan (exit 0), kegagalan I/O exit ≠ 0.
3. **Cold**: runner memanggil `orchestration/sudo_dropcaches.sh` per sel cold; karena itu
   run_matrix men-skip cold pada `DV_ALLOW_SUDO=0` (default) untuk mencegah panggilan sudo
   dari sesi non-terminal.
4. **Netem**: `run_matrix.sh` memeriksa `tc qdisc` dan `profile` mediator; tidak pernah
   mengaktifkan netem sendiri (langkah user §8).
5. **`run_id`** memakai timestamp UTC (`run-YYYYMMDD-HHMMSS-mode-network-cache`); jangan
   mengandalkan zona waktu lokal saat menyusun tabel.
6. **K6 v2.4.0 custom** (bukan rilis standar) → logrus wrapper adalah perilaku lingkungan
   yang dikunci; perubahan versi k6 harus lewat audit ulang parser (kontrak §3.2).
7. **Baseline statistik** default `no_pushdown`; `speedupVsNestedLoop` null bila
   `nested_loop` tidak diukur (mis. smoke).
8. **Gate Wave 2 (lead/verifier)**: `bun check` 0 error, `bun test` 100% PASS,
   `bash -n orchestration/*.sh` 0 error; smoke nyata menghasilkan `raw.jsonl` dengan
   semua Q1–Q4 `correctnessOk:true`, `summary.{json,csv,md}` tanpa `NaN`/`Infinity`,
   kontainer `RestartCount=0`, dan mediator dihentikan setelah run.

---

## 12. Referensi

### 12.1 Bab 3 naskah (`chapters/03-metodologi.tex`)

- **§3.7 Rancangan Eksperimen dan Variabel Penelitian** (`\label{subsec:rancangan-eksperimen}`):
  - §3.7.1 Variabel Penelitian (`subsubsec:variabel`, Tabel `tab:variabel-penelitian`) —
    variabel bebas: 5 strategi, 6 skenario, SF & profil jaringan; variabel terikat:
    latensi/throughput/memori/transfer/konsistensi; kontrol: satu node, cgroup v2,
    CPU pinning, versi tetap, prosedur warm-up/acak.
  - §3.7.2 Dataset dan Distribusi Entitas (`subsubsec:dataset`) — TPC-H SF 0,01/0,1/0,5–1,
    Northwind, JSON sintetis; distribusi PG/MySQL/Mongo/Redis sesuai GAV.
  - §3.7.3 Matriks Skenario Uji (`subsubsec:skenario`, Tabel `tab:matriks-skenario`) —
    Q1 (single-source filter), Q2 (2-source join), Q3 (3–4 source join),
    Q4 (aggregation/sort/limit), W1 (tulis normal), W2 (tulis + fault injection).
- **§3.8 Protokol Pengukuran, Validitas, dan Analisis Statistik**
  (`\label{subsec:protokol-pengukuran}`):
  - §3.8.1 Prosedur Pengukuran (`subsubsec:prosedur-pengukuran`) — cold run via `sync` +
    `/proc/sys/vm/drop_caches`; warm run 5 warm-up dibuang + 10–30 iterasi terukur;
    urutan kombinasi diacak; metadata versi/commit/konfigurasi dicatat; k6 di CPU 15;
    dua profil jaringan (localhost vs `tc netem` 2 ms/1 Gbps pada `br-dvnet`).
  - §3.8.2 Metrik dan Analisis Statistik (`subsubsec:analisis-statistik`) — p50, p95,
    mean, stddev, CI95; deep-equality/toleransi 1e-5; Wilcoxon signed-rank,
    Mann-Whitney U, Kruskal-Wallis (α = 0,05), effect size rank-biserial.
  - §3.8.3 Ancaman Validitas dan Mitigasi (`subsubsec:validitas`) — dua profil jaringan,
    cpuset eksklusif + mem_limit tanpa swap, tuning memori DBMS sebanding, pengulangan,
    uji non-parametrik, interval kepercayaan.
- **§3.9.2 Perangkat Lunak dan Isolasi Kontainer**
  (`subsubsec:perangkat-lunak`, Tabel `tab:lingkungan-perangkat-lunak`) — versi image,
  cpuset, batas memori, dan konfigurasi memori internal DBMS.

### 12.2 Dokumen proyek

- `docs/P1_CONTRACT.md` §2 (peta modul/workstream), §3 (REST API), §10 (bench & skenario),
  §11 (konvensi operasional).
- `.run/TAHAP_C_HARNESS_CONTRACT.md` §2 (matriks & `run_id`), §3 (kontrak env/JSONL/
  summarize), §4 (aturan W1/W2 & cleanup), §5 (CPU pinning & orkestrasi).
- `docs/SETUP_STATUS.md` §4 (versi terkunci/digest), §6 (CPU_MAP), §8 (catatan
  operasional & sandbox).
- `docs/P1_PLAN.md` — keputusan user (profil netem via IP kontainer, Q2 threshold, dll.).
  Catatan: runbook lama di dokumen itu (`run_matrix.sh --scales/--profile`) sudah
  digantikan CLI di §3.2 dokumen ini.
- `README.md` — struktur proyek, cepat mulai, CPU_MAP, larangan `docker compose down`.
