# SETUP STATUS — dv-middleware (snapshot 2026-11-30 22:32 WIB)

> Dokumen ini adalah **snapshot titik-waktu** setelah percobaan menyalakan ulang stack dan audit
> read-only. Dokumen kanonik setup tetap `docs/SETUP_STATUS.md` (status setup Wave 0–2, 29 Nov 2026).
> Snapshot ini juga mencatat status fase **P1 (implementasi)** yang belum ada di dokumen kanonik.

**Lokasi proyek:** `/home/faziz/test-LateX/experiments` (symlink `~/dv-middleware`)
**Repo induk:** `/home/faziz/test-LateX` · **HEAD:** `9a09062`
**Host:** `faziz-Katana-GF66-12UCK` · Linux Mint 22.2 · kernel 6.14 · i7-12650H · RAM 16 GB · SSD 1 TB

---

## 1. Ringkasan eksekutif

| Aspek | Status |
|---|---|
| Spesifikasi environment (compose, CPU_MAP, RAM cap, versi image) | ✅ **benar & terverifikasi** (inspect: cpuset `0-3/4-7/12,13/14`, mem 2/2/2/1 GiB, `memswap_limit = mem_limit`, image terkunci) |
| Stack DBMS berjalan | ⚠️ **3 dari 4** — `dv-mysql`, `dv-mongo`, `dv-redis` `Up (healthy)`; `dv-postgres` **Created** (belum start) |
| `wave2_verify.sh` | ⚠️ **PASS=3 FAIL=3** — gagal karena PostgreSQL belum jalan, bukan karena konfigurasi |
| Blocker utama | 🔴 **PostgreSQL native `active` di port 5432** (auto-start `enabled`) → bentrok dengan port compose |
| Implementasi P1 (mediator/dataset/harness) | 🔴 **belum ada** — baru fondasi kontrak (commit `9a09062`) |
| Mediator Bun / k6 | tidak berjalan |
| Netem | OFF (`br-dvnet` UP, qdisc `noqueue`) |

---

## 2. Verifikasi `wave2_verify.sh` (dijalankan 22:32 WIB)

| # | Kriteria | Hasil | Keterangan |
|---|---|---|---|
| 1 | Versi tool | ✅ PASS | bun 1.4.5 · k6 v2.4.0 · duckdb v2.0.1 · compose v5.7.1 |
| 2 | 4 kontainer Up (healthy) | ❌ FAIL | `dv-postgres` tidak ada di `compose ps` (status `Created`) |
| 3 | Limit memori 2/2/2/1 GiB | ❌ FAIL | mysql/mongo/redis OK; PG absen dari `docker stats`. **Inspect byte tetap benar** (2147483648 / 2147483648 / 2147483648 / 1073741824) |
| 4 | Interface `br-dvnet` | ✅ PASS | `state UP`, MTU 1500, qdisc `noqueue` |
| 5 | `verify-db.ts` 4/4 DBMS | ❌ FAIL | MySQL 11.6 ms · MongoDB 23.1 ms · Redis 5.4 ms **OK**; PostgreSQL **"password authentication failed for user admin"** → yang menjawab port 5432 adalah **PostgreSQL native**, bukan kontainer |
| 6 | Dataset TPC-H SF0.01 | ✅ PASS | 8 CSV / 86.805 baris (lineitem 60.175; orders 15.000; customer 1.500; part 2.000; partsupp 8.000; supplier 100; nation 25; region 5) |

**Akar masalah kriteria 2/3/5 satu:** PostgreSQL native (`systemctl is-active postgresql` = `active`,
`is-enabled` = `enabled`) memegang `127.0.0.1:5432`; container `dv-postgres` sudah dibuat dengan
konfigurasi benar tetapi gagal bind port saat `docker compose up -d`.

---

## 3. Docker / runtime

| Kontainer | State | Image | cpuset | mem limit | health |
|---|---|---|---|---|---|
| `dv-postgres` | **Created** (belum start) | postgres:16-alpine | `0-3` | 2 GiB | — |
| `dv-mysql` | **Up 26 mnt** | mysql:8.4 | `4-7` | 2 GiB | healthy (RAM 555 MiB) |
| `dv-mongo` | **Up 26 mnt** | mongo:7.0 | `12,13` | 2 GiB | healthy (RAM 160 MiB) |
| `dv-redis` | **Up 26 mnt** | redis:7-alpine | `14` | 1 GiB | healthy (RAM 4,9 MiB) |

- Network `dv-net` (bridge `br-dvnet`) aktif; project name `dv-middleware`.
- `dv-mysql/dv-mongo/dv-redis` **baru dinyalakan** dari percobaan `docker compose up -d` pada sesi
  ini (bukan kondisi 29 Nov). Isi DB masih kosong (hanya system DB) — dataset belum dimuat.
- **Catatan operasional:** jangan `docker compose down` (menghapus writable layer DB);
  `docker compose stop` aman dan tidak menghilangkan data.

---

## 4. Host

| Item | Nilai |
|---|---|
| RAM | 15 GiB total · 7,4 GiB used · **7,9 GiB available** · swap 8 GiB (7,4 MiB terpakai) |
| Disk `/home` | 359G total · 244G used · **97G tersedia** (cukup untuk SF0.5/1) |
| CPU | i7-12650H, 16 thread; CPU_MAP sesuai spesifikasi |
| Sudo dari sesi agent | ❌ tidak tersedia (langkah root harus dijalankan user di terminal) |

---

## 5. Git

| Item | Nilai |
|---|---|
| HEAD | `9a09062 feat(p1): kontrak tipe/modul, katalog GAV, skenario Q1-Q4/W1-W2, runtime metrics/fault` |
| Remote | tidak ada (repo lokal) |
| Commit sebelumnya | `444c516` docs SETUP_STATUS · `19908a0` baseline proposal + artefak |
| **Uncommitted** | `M experiments/.gitignore` · `M experiments/catalog/gav.catalog.json` · `M experiments/docs/P1_CONTRACT.md` · `M experiments/docs/P1_PLAN.md` · `?? experiments/scripts/datasets/` (hanya `lib.ts`, sisa subagent) · `?? experiments/src/api/` (hanya `errors.ts`, buatan lead) |

---

## 6. Isi proyek saat ini (yang ada vs belum)

### Sudah ada (fondasi P1, sebagian ter-commit)

```text
catalog/gav.catalog.json              # 8 entitas GAV, distribusi 4 DBMS, capability, join key direplikasi
benchmarks/scenarios/q1-q4.json       # kueri baca + native plan (S1) + ETL SQL (S2) + tipe checksum
benchmarks/scenarios/w1,w2.json       # alur tulis normal & fault injection
benchmarks/scenarios/*.oracle.sql     # ground truth DuckDB (belum dieksekusi)
src/contracts/{types,modules}.ts      # kontrak AST/katalog/Wrapper/Store/Service
src/config.ts                         # profil localhost/netem, endpoint, token, timeout
src/util/canonical.ts                 # kanonikalisasi + checksum sha256 (toleransi 1e-5)
src/runtime/{metrics,fault}.ts        # registry metrik + fault injection W2
src/catalog/loader.ts                 # validator katalog GAV fail-fast
src/api/errors.ts                     # helper ApiContext + pemetaan galat (uncommitted)
docs/P1_CONTRACT.md, docs/P1_PLAN.md  # kontrak beku + rencana milestone
scripts/{cpu-map.env,verify-db.ts,netem.sh,env-info.sh}
orchestration/{wave0_host.sh,wave2_verify.sh}
datasets/tpch_sf001/                  # SF0.01 8 CSV + schema/load.sql
```

### Belum ada (inti P1)

- ❌ **Mediator**: `src/mediator/*` (parser, dekomposer, pushdown, coordinator, assembler, service),
  `src/exec/*` (hash join, nested loop), `src/bench/*` (native/ETL interpreter),
  `src/api/{query,catalog,metrics}.ts`, `src/app.ts`, `src/index.ts`
- ❌ **Wrapper**: `src/wrappers/*` (PostgreSQL, MySQL, MongoDB, Redis)
- ❌ **Jalur tulis**: `src/store/sqlite.ts`, `src/write/saga.ts`, `src/api/{auth,mutate,admin}.ts`
- ❌ **Dataset**: generator TPC-H SF0.1/0.5/1, generator sintetis/Northwind, loader 4 DBMS,
  ETL `dv_etl`, oracle builder (5 file)
- ❌ **Harness**: `benchmarks/k6/*`, `scripts/harness/*`, `orchestration/start_mediator.sh` dkk
- ❌ **Hasil benchmark** (JSONL/pilot): belum ada

### Sampah sisa subagent yang terhenti (opsional dibersihkan)

`scripts/datasets/lib.ts`, `datasets/tmp/*` (`t.duckdb`, CSV, `probe*.sql`, `views.sql` — gitignored),
`.run/check-contract.ts`.

---

## 7. Deviasi & risiko yang tercatat

1. **Q2 ambang**: `order.total > 300000` (≈P96,5; 3,5% baris) menggantikan literal Tabel 3.2
   `> 1.000.000` yang menghasilkan 0 baris di semua SF (maks `o_totalprice` SF1 = 555.285;
   distribusi harga TPC-H tidak berubah antar-SF).
2. **Q4 grouping**: `segment × priority` agar `LIMIT 10` bermakna (≥20 grup); bukan hanya `segment`.
3. **Netem arah**: root qdisc `br-dvnet` hanya menimpa egress host→container; respons
   container→host tidak tertunda → dicatat sebagai batasan validitas.
4. **PostgreSQL native `enabled`** → bentrok port akan berulang setiap reboot; runbook stop wajib.
5. RAM host sempat tersisa 4,1 GiB sebelum aplikasi berat ditutup; kini 7,9 GiB available.
   Cap stack 7 GiB → perlu pemantauan saat matriks penuh.

---

## 8. Untuk mencapai "siap eksperimen"

```bash
# A. User, di terminal (satu-satunya langkah yang sesi agent tidak bisa):
sudo systemctl stop postgresql
cd ~/dv-middleware && docker compose up -d
bash orchestration/wave2_verify.sh        # target PASS=6 FAIL=0

# B. Setelah itu (implementasi P1 — belum ada, harus dikerjakan):
#    mediator+wrapper+saga/outbox -> dataset generate+load+oracle -> harness k6+runner
#    -> smoke E2E -> pilot SF0.01/0.1 warm localhost -> commit per milestone

# C. Matriks penuh (user-run, langkah sudo): netem + cold cache + SF0.5/1
```

---

## 9. Riwayat singkat sesi ini (2026-11-30 malam)

| Waktu (WIB) | Peristiwa |
|---|---|
| 21:51 | Sesi dimulai; baca README + SETUP_STATUS + Bab 3 §3.9.2–3.9.3/Tabel 3.2 |
| 21:52 | Snapshot awal: stack mati, PostgreSQL native aktif 5432, RAM available 4,5 GiB |
| 22:05 | Keputusan user: implementasi penuh + pilot; Q2 ambang 300.000; netem via IP container; ETL ke `dv_etl`; Redis bind lookup |
| 22:08–22:23 | P1.1 kontrak + katalog GAV + skenario + kanonikalisasi/metrics/fault → **commit `9a09062`** |
| 22:24 | Percobaan `docker compose up -d`: 3 kontainer naik healthy; `dv-postgres` gagal bind 5432 |
| 22:27–22:32 | 5 subagent P1 dinyalakan (core, wrappers, writestore, datasets, harness) |
| 22:32 | Audit status (snapshot ini) |
| 22:35–23:1x | Kelima subagent **dihentikan runtime** sebelum menyelesaikan/menulis file; tidak ada hasil |
| — | Sesi **dihentikan atas permintaan user**; tidak ada proses yang berjalan |

---

**Dokumen terkait:** `docs/SETUP_STATUS.md` (kanonik Wave 0–2) · `docs/P1_CONTRACT.md` (kontrak beku)
· `docs/P1_PLAN.md` (rencana milestone P1) · `README.md`.
