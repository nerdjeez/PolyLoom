# Progress Implementasi dv-middleware — Snapshot & Analisis Mendalam

> **Snapshot:** 2026-11-30 23:25 WIB · **HEAD:** `40aded5` (parent repo `/home/faziz/test-LateX`, subdir `experiments/` = symlink `~/dv-middleware`)
> **Status satu baris:** Infrastruktur, kontrak/fondasi P1, dan **seluruh pipeline data Tahap A** (generator → loader 4 DBMS → ETL → ground-truth oracle) **selesai & terverifikasi**; **mesin middleware** (mediator, wrapper, saga/outbox, REST API), **harness k6**, dan **pilot/matriks benchmark** **belum dimulai**.
>
> Dokumen ini adalah *snapshot* untuk analisis. Angka RAM/disk/memori kontainer adalah kondisi saat snapshot dan bisa berubah.

---

## 0. Ringkasan Eksekutif

### 0.1 Status per milestone (rencana `docs/P1_PLAN.md` + Tahap A)

| ID | Deliverable | Status | Bukti / catatan |
|---|---|---|---|
| **P1.0** | Infrastruktur: stack 4 DBMS + CPU/RAM pinning + gate 6 kriteria | ✅ **Selesai 100%** | `wave2_verify.sh` **PASS=6 FAIL=0** (2×), 4 kontainer `Up (healthy)`, `RestartCount=0` |
| **P1.1** | Fondasi: kontrak tipe/modul, katalog GAV, skenario Q1–Q4/W1–W2, config, kanonikalisasi, metrics/fault, loader katalog | ✅ **Selesai 100%** | commit **`9a09062`**; katalog lolos fail-fast; `bun check` 0 error |
| **P1.2a** | Mediator core (parser/validator, dekomposer+pushdown, coordinator, hash/nested-loop join, assembler, 5 strategi, API query/catalog/metrics, `app.ts`) | ⛔ **Belum mulai 0%** | `src/mediator/`, `src/exec/`, `src/bench/` kosong; `src/app.ts` tidak ada |
| **P1.2b** | 4 wrapper DBMS (execute/executeNative/write/compensate/probe/health) | ⛔ **Belum mulai 0%** | `src/wrappers/` kosong |
| **P1.2c** | Write-store/admin: SQLite saga/outbox/idempotensi/audit, fault admin, auth | ⛔ **Belum mulai 0%** | `src/store/`, `src/write/` kosong; baru registry fault in-process (`src/runtime/fault.ts`) |
| **P1.3** | Dataset pipeline **Tahap A**: generator TPC-H + sintetis, loader 4 DBMS, ETL `dv_etl`, oracle DuckDB, verifikasi | ✅ **Selesai 100% (scope SF0.01/0.1)** | commit **`40aded5`**; verifikasi independen **104/104 PASS** |
| **P1.4** | Harness k6 (6 skenario) + runner matriks + JSONL + summarizer + script sudo | ⛔ **Belum mulai 0%** | `benchmarks/k6/` & `scripts/harness/` kosong; `orchestration/start_mediator.sh` & `run_matrix.sh` tidak ada |
| **P1.5** | Integrasi E2E, pilot SF0.01/0.1 warm localhost, matriks penuh, analisis statistik | ⛔ **Belum mulai 0%** | Terblokir P1.2–P1.4; `results/` masih kosong |

**Indikasi progres keseluruhan:** 3 dari 7 milestone utama tuntas; ±**5.600 LOC** kode fondasi+pipeline sudah ada & lolos typecheck, sementara estimasi kode yang belum ada (mediator+wrapper+store+API+harness+test) **±7.900–11.100 LOC** → indikasi kasar **±34–42%** dari total pekerjaan implementasi P1 (bukan angka resmi; rincian di §5.3).

### 0.2 Angka kunci (semua terverifikasi pada sesi ini)

| Metrik | Nilai |
|---|---|
| Gate infrastruktur `wave2_verify.sh` | **PASS=6 FAIL=0** (dijalankan sebelum cleanup & sesudah rebuild) |
| Verifikasi Tahap A independen | **104/104 PASS** (`PASS=104 FAIL=0`) |
| Data TPC-H SF0.01 dimuat | **86.805 baris** (8 tabel) |
| Overlay sintetis SF0.01 | **20.000 baris** (4 file, full coverage) |
| Total record dimuat (PG+MySQL+Mongo) | **103.305 baris** + **3.500 key Redis** |
| Tabel `dv_etl` termaterialisasi | **76.675 baris** (1.500 + 15.000 + 60.175) |
| Oracle ground-truth | **8 file** (Q1–Q4 × SF0.01/0.1), semua `rowCount > 0`, sha256 valid |
| Manifest integritas | **24 checksum** file CSV (16 TPC-H + 8 sintetis, 2 SF) |
| Typecheck | `bun check` → **15 file, 0 error** (TypeScript 7.0.2) |
| Commit milestone Tahap A | **`40aded5`** (24 file, +4.231/−1.997) |
| Kontainer | 4/4 healthy, `RestartCount=0`, RAM 169,9 MiB / 646,4 MiB / 333,8 MiB / 5,7 MiB dari limit 2/2/2/1 GiB |
| Host saat snapshot | RAM 15 GiB (8,3 GiB available) · disk `/home` 97 GB bebas · 16 thread |

### 0.3 Titik penting untuk pembacaan analitis

1. **Yang "selesai" bukan hanya dokumen** — Tahap A punya bukti eksekusi nyata: data ada di 4 DBMS, row count cocok dengan sumber CSV, checksum oracle terhitung dengan fungsi kanonikalisasi resmi, dan hasilnya dapat direproduksi dengan perintah di §8.
2. **Yang belum ada adalah inti kontribusi skripsi**: mediator (dekomposisi, pushdown, hash join, 5 strategi), wrapper, konsistensi dua arah (saga/outbox), dan harness pengukuran. Tahap A adalah "bahan bakar + jawaban benar" untuk menguji mesin tersebut.
3. **Ada dua commit dengan pesan identik** di history (`f79ea93` percobaan sebelumnya, `40aded5` rebuild fresh-start). Yang berlaku adalah `40aded5`; lihat §4.10 untuk penjelasan agar tidak salah analisis.
4. **Beberapa dokumen status lama sudah usang** (`docs/SETUP_STATUS_2026-11-30.md` masih menyatakan PostgreSQL "Created", P1 "belum ada"; tabel milestone `docs/P1_PLAN.md` masih menandai P1.0 ⏳). Dokumen ini menggantikannya sebagai snapshot terkini.

---

## 1. Peta Arsitektur Target vs Realita

### 1.1 Diagram komponen target (Bab 3 §3.2) dengan status implementasi

```text
                          ┌─────────────────────────────────────────────┐
   k6 (belum ada) ──────▶ │  REST API mediator — ElysiaJS :8787         │
                          │  /v1/health /catalog /query /mutate         │
                          │  /admin/probe /admin/fault /admin/outbox    │
                          │  /metrics /metrics/reset                    │
                          │  ❌ src/app.ts, src/api/{query,catalog,...} │
                          └────────────────────┬────────────────────────┘
                                               │
                          ┌────────────────────▼────────────────────────┐
                          │  Mediator core                              │
                          │  parser+validator → dekomposer → pushdown   │
                          │  router → coordinator → join (hash/nested)  │
                          │  assembler + checksum → 5 strategi          │
                          │  ❌ src/mediator, src/exec, src/bench       │
                          └───────┬───────────────────────┬────────────┘
                                  │                       │
                ┌─────────────────▼──────┐      ┌─────────▼─────────────┐
                │ Wrapper 4 DBMS         │      │ WriteStore (SQLite)   │
                │ capability + dialek +  │      │ saga/outbox/idempot.  │
                │ execute/native/write/  │      │ audit + fault admin   │
                │ compensate/probe       │      │ ❌ src/store, src/write│
                │ ❌ src/wrappers        │      └───────────────────────┘
                └──┬──────┬──────┬───────┘
                   │      │      │
        ┌──────────▼┐ ┌───▼────┐ ▼──────────┐  ┌──────────────────┐
        │PostgreSQL │ │ MySQL  │ │ MongoDB   │  │ Redis (bind)      │
        │ dv_rel    │ │dv_mysql│ │ dv        │  │ customer:{id}:... │
        │ ✅ data   │ │✅ data │ │✅ data    │  │ ✅ data           │
        │ +dv_etl   │ │        │ │           │  │                   │
        └───────────┘ └────────┘ └───────────┘  └──────────────────┘

      LEGENDA: ✅ tersedia & terverifikasi · ❌ belum ada kode

      Fondasi lintas-komponen yang SUDAH ada (✅):
      src/contracts/{types,modules}.ts (kontrak) · catalog/gav.catalog.json (GAV)
      src/config.ts · src/util/canonical.ts · src/catalog/loader.ts
      src/runtime/{metrics,fault}.ts · src/api/errors.ts · benchmarks/scenarios/*
```

### 1.2 Pemetaan Bab 3 (metodologi) → artefak implementasi

| Subbab Bab 3 | Kebutuhan | Artefak yang ada | Status |
|---|---|---|---|
| §3.2 Arsitektur Wrapper–Mediator | 4 wrapper + mediator + assembler | `src/contracts/modules.ts` (interface `Wrapper`, `QueryService`, dsb.) | 🟡 **kontrak saja**; implementasi 0% |
| §3.3 Pemetaan GAV | katalog entitas→sumber, bind key, kunci join direplikasi | `catalog/gav.catalog.json` (8 entitas, 55 atribut, 8 relasi) + `src/catalog/loader.ts` (validator fail-fast) | ✅ **selesai** |
| §3.4 Dekomposisi & pushdown | AST, predicate ops, aturan pushdown, redis bind | `src/contracts/types.ts` (AST, `UnifiedQuery`, `Predicate`), `SourceExecution` di modules.ts | 🟡 **kontrak saja**; engine 0% |
| §3.5 In-memory hash join | hash build/probe, nested loop, normalisasi kunci | interface `Wrapper`/`SourceExecution`, `MetricsRegistry.recordJoin` | 🟡 **kontrak + metrik**; join engine 0% |
| §3.6 Pertukaran dua arah & konsistensi | saga/kompensasi, outbox, idempotensi, audit, fault injection | `LocalStore`/`WriteService` interfaces, `src/runtime/fault.ts` (implementasi registry), tabel SQLite di kontrak §8 | 🟡 **kontrak + fault registry**; store/service 0% |
| §3.7 Rancangan eksperimen | 6 skenario, 5 strategi, skala SF, 2 profil jaringan | `benchmarks/scenarios/{q1..q4,w1,w2}.json` + `*.oracle.sql`; `src/config.ts` profil localhost/netem | ✅ **definisi beku + oracle**; eksekusi 0% |
| §3.8 Protokol pengukuran | metrik sumber/join/RSS, p50/p95, cold/warm | `src/runtime/metrics.ts` (`InMemoryMetrics`), field `metrics` di kontrak | 🟡 **registry ada**; harness 0% |
| §3.9 Alat & lingkungan | stack 4 DBMS, CPU/RAM pinning, netem, versi terkunci | `docker-compose.yml`, `scripts/cpu-map.env`, `scripts/netem.sh`, `docs/SETUP_STATUS.md` §4 | ✅ **selesai & terverifikasi** |

---

## 2. Lingkungan & Infrastruktur (P1.0 — ✅ SELESAI)

### 2.1 Host

| Item | Nilai |
|---|---|
| OS | Linux Mint 22.2 · kernel `6.14.0-35-generic` |
| CPU | Intel Core i7-12650H — 16 thread (10 core; 6 P-core + 4 E-core) |
| RAM | 15 GiB (snapshot: 8,3 GiB available, swap 8 GiB) |
| Disk | `/home` 359 GB, 97 GB bebas (cukup untuk SF0.5/1) |
| Docker | 29.9.3 · Compose v5.7.1 |
| Runtime | Bun 1.4.5 · TypeScript 7.0.2 (`bun check`) · DuckDB CLI v2.0.1 · k6 v2.4.0 |

### 2.2 Stack Docker (project `dv-middleware`, network `dv-net` / bridge `br-dvnet`)

| Kontainer | Image → versi server | Digest (terkunci) | Port | cpuset | mem limit | Status |
|---|---|---|---|---|---|---|
| `dv-postgres` | `postgres:16-alpine` → **16.16** | `sha256:f2f98726820d…b6d` | 5432 | `0-3` | 2 GiB | healthy |
| `dv-mysql` | `mysql:8.4` → **8.4.13** | `sha256:8c233bad33d5…e00` | 3306 | `4-7` | 2 GiB | healthy |
| `dv-mongo` | `mongo:7.0` → **7.0.48** | `sha256:41e8195b2791…ae1` | 27017 | `12,13` | 2 GiB | healthy |
| `dv-redis` | `redis:7-alpine` → **7.4.12** | `sha256:7f7d30b7fdd0…fbe` | 6379 | `14` | 1 GiB | healthy |

Digest lengkap: `docs/SETUP_STATUS.md` §4. `mem_limit = memswap_limit` (tanpa swap), tuning DBMS sebanding: PG `shared_buffers=1GB`, MySQL `innodb-buffer-pool-size=1G`, Mongo `wiredTigerCacheSizeGB=1`; Redis `--maxmemory 768mb --maxmemory-policy noeviction`.

**Snapshot pemakaian** (`docker stats --no-stream`): PG 169,9 MiB · MySQL 646,4 MiB · Mongo 333,8 MiB · Redis 5,7 MiB. `RestartCount=0` keempatnya. CPU_MAP: PG `0-3`, MySQL `4-7`, mediator Bun `8-11` (taskset), Mongo `12,13`, Redis `14`, k6 `15` (`scripts/cpu-map.env`).

### 2.3 Gate Wave 0 — `orchestration/wave2_verify.sh` (PASS=6/FAIL=0, 2×)

| # | Kriteria | Hasil |
|---|---|---|
| 1 | Versi tool (bun, k6, duckdb, compose) | ✅ bun 1.4.5 · k6 v2.4.0 · duckdb v2.0.1 · compose v5.7.1 |
| 2 | 4 kontainer `Up (healthy)` | ✅ |
| 3 | LIMIT memori tepat 2/2/2/1 GiB (`docker stats` + `HostConfig.Memory` byte) | ✅ 2147483648 ×3 · 1073741824 |
| 4 | Interface bridge `br-dvnet` | ✅ `state UP`, MTU 1500 |
| 5 | `bun run scripts/verify-db.ts` 4/4 DBMS | ✅ PG 10,5 ms · MySQL 10,2 ms · Mongo 24,7 ms · Redis 5,6 ms |
| 6 | Dataset `datasets/tpch_sf001` 8 CSV | ✅ 86.805 baris total |

### 2.4 Catatan operasional kritis

- **PostgreSQL native:** layanan `postgresql` berstatus **`inactive`** tetapi **`enabled`** (auto-start saat boot). Cluster 16 di 5433 & cluster 18 di 5432 sama-sama `down`. Port 5432 saat ini dipegang `dv-postgres`. **Rekomendasi:** jalankan `sudo systemctl disable --now postgresql` sekali dari terminal user agar boot berikutnya tidak bentrok.
- **Tidak ada named volume** untuk data DBMS → **`docker compose down` DILARANG** (menghapus writable layer & seluruh data yang sudah dimuat). Aman: `docker compose stop` / `restart` / `up -d`.
- **Sudo tidak tersedia dari sesi agent** (password). Langkah ber-root (stop/disable PostgreSQL native, `tc netem`, `drop_caches`, `swapoff`) **harus dijalankan user dari terminal** — sudah disediakan `scripts/netem.sh`, langkah runbook di §8.
- Data besar tidak masuk git (lihat §4.2); checkout bersih harus regenerate data via `generate.ts`.

---

## 3. Fondasi P1.1 (✅ SELESAI — commit `9a09062`)

### 3.1 Inventaris file fondasi

| File | LOC | Isi | Status |
|---|---|---|---|
| `src/contracts/types.ts` | 412 | Tipe domain: `SourceKind`, `DataType`, `Predicate/Operator`, `UnifiedQuery`, `QueryRequest/Response`, `MutationRequest/Response`, `Scenario`, `FaultSpec`, `DvErrorBody`, dll. | ✅ beku |
| `src/contracts/modules.ts` | 325 | **Kontrak integrasi 18+ antarmuka**: `ExecContext`, `SourceExecution`, `SourceJoinExecution`, `NativeStep`, `Wrapper`, `WrapperRegistry`, `CatalogLoader`, `MetricsRegistry`, `FaultRegistry`, `LocalStore`, `QueryDeps/Service`, `WriteDeps/Service`, `Parser`, `DvError` + helper galat | ✅ beku |
| `src/catalog/loader.ts` | 246 | Validator katalog fail-fast + `GavCatalog` (`typeOf`, `sourcesOf`, `entityOf`, `entityKey`, `redisBindOf`) | ✅ implementasi |
| `src/config.ts` | 124 | Env config: 2 profil jaringan, 4 endpoint DBMS, kredensial, token auth, toleransi numerik 1e-5, timeout 60 s, `postgresUrl()`/`mongoUri()` | ✅ implementasi |
| `src/util/canonical.ts` | 156 | Kanonikalisasi nilai + `canonicalRow` + `rowsChecksum` (sha256 multiset) + `hashJson` | ✅ implementasi (dipakai oracle) |
| `src/runtime/metrics.ts` | 117 | `InMemoryMetrics` — counter per sumber, join, redis lookup, request, RSS, uptime | ✅ implementasi (belum dipakai) |
| `src/runtime/fault.ts` | 45 | `InProcessFaultRegistry` — fault `fail`/`slow` per target tulis (W2) | ✅ implementasi (belum dipakai) |
| `src/api/errors.ts` | 46 | `makeApiContext`, `errorBody`, `httpStatusOf`, `bearerToken` (helper plugin HTTP) | ✅ implementasi |
| `catalog/gav.catalog.json` | 853 | Katalog GAV beku | ✅ |
| `benchmarks/scenarios/q1–q4.json` | 433 | 4 skenario baca: unified AST + `nativePlan` + `etl.sql` + `expected.fields` | ✅ beku |
| `benchmarks/scenarios/w1–w2.json` | 111 | 2 skenario tulis (W2 dengan fault Mongo) + template mutasi + probe | ✅ beku |
| `benchmarks/scenarios/*.oracle.sql` | 69 | Ground-truth DuckDB Q1–Q4 | ✅ dipakai & teruji |
| `docs/P1_CONTRACT.md` / `P1_PLAN.md` | 193 / 76 | Kontrak beku + rencana milestone | ⚠️ tabel status di P1_PLAN sudah usang |
| `orchestration/wave2_verify.sh` / `wave0_host.sh` | 150 / 170 | Gate 6 kriteria + prep host idempoten | ✅ |
| `scripts/{cpu-map.env,env-info.sh,netem.sh,verify-db.ts}` | 22/14/25/64 | CPU map, runbook env, netem, verifikasi konektivitas | ✅ |
| `docker-compose.yml` | 119 | 4 service, limit/cpuset/healthcheck/network | ✅ beku |
| `index.ts` (root) | 1 | Stub `Hello via Bun!` | ⚠️ placeholder; `src/index.ts` belum ada |

### 3.2 Katalog GAV — 8 entitas, 55 atribut, 8 relasi, 4 sumber

| Entitas | Key | Jml atribut | Distribusi sumber atribut |
|---|---|---|---|
| `customer` | `customer_id` | 12 | PG core (id, name, address, nation_id, phone, acctbal, market_segment) + MongoDB (`email`, `segment`) + Redis bind (`tier`, `channel`, `loyalty_score`) |
| `order` | `order_id` | 9 | PG core (id, customer_id, total, order_date, priority, core_status) + MongoDB (`status`, `history`, `updated_at`) |
| `lineitem` | `order_id,line_number` | 11 | MySQL (seluruhnya) |
| `part` | `part_id` | 8 | MySQL (6) + Redis bind (`stock`, `warehouse` via `part_id`) |
| `supplier` | `supplier_id` | 6 | MySQL |
| `nation` | `nation_id` | 3 | MySQL |
| `region` | `region_id` | 2 | MySQL |
| `partsupp` | `part_id,supplier_id` | 4 | MySQL |

**Kunci join direplikasi** (Bab 3 §3.7.2): `customer.customer_id` (PG+Mongo), `order.order_id` (PG+Mongo), `order.customer_id` (PG+Mongo) → memungkinkan join satu sumber (mis. `order_ext ⋈ customer_ext` via `$lookup`) dan hash join mediator tanpa menarik atribut berlebih.

**Pola Redis (bind lookup, bukan scan):** `customer:{customer_id}:profile` → hash `tier, channel, loyalty_score`; `product:{part_id}:stock` → hash `stock, warehouse`.

**Capabilities:** PG/MySQL/Mongo = scan/filter/project/sort/limit/aggregate/sameSourceJoin = true, batchLookup = false; Redis = project + batchLookup true, sisanya false (`maxLimit` 100.000 untuk 3 engine).

### 3.3 Skenario beku — apa yang "ditanyakan" ke mediator nanti

| Skenario | Fokus | Sumber | Inti operasi | Oracle |
|---|---|---|---|---|
| Q1 | selective filter 1 sumber | PostgreSQL | `customer` market_segment='BUILDING' & acctbal>1000, ORDER BY acctbal DESC, LIMIT 100 | ✅ |
| Q2 | join 2 sumber | PG × Mongo | `order ⋈ customer`, `total>300000`, segment='retail', status ∈ {paid,shipped}, LIMIT 100 | ✅ |
| Q3 | join 3–4 sumber | PG × MySQL × Mongo × Redis | join multi-kunci + bind lookup `tier` & `stock`, `quantity<=5`, LIMIT 100 | ✅ |
| Q4 | agregasi lintas sumber | PG × Mongo | `GROUP BY segment, priority`, `SUM(total)`/`COUNT(*)`, ORDER BY revenue DESC, LIMIT 10 | ✅ |
| W1 | tulis normal 2 arah | PG + Mongo | insert customer/order, update status, idempotensi + outbox | ❌ (bukan oracle; diuji saat write-path ada) |
| W2 | tulis + fault Mongo | PG + Mongo | fault `mongodb.write` count=1 → kompensasi PG + retry outbox | ❌ |

### 3.4 Kanonikalisasi & checksum (satu-satunya sumber kebenaran pembanding)

`src/util/canonical.ts`: `canonicalizeValue` → int/bigint trunc; **decimal dibulatkan 5 desimal** (toleransi 1e-5); date `YYYY-MM-DD`; timestamp ISO-8601 UTC; json dikunci rekursif; null dipertahankan. `canonicalRow(row, fieldTypes)` → urutan field mengikuti `fieldTypes`. `rowsChecksum(rows, fieldTypes)` = `sha256` dari `rows:<n>\n` + baris kanonik **terurut** → string `sha256:<64hex>`. **Mediator nanti wajib memakai fungsi yang sama** (kontrak §9) → checksum mediator harus persis sama dengan oracle yang sekarang.

### 3.5 Yang belum ada di lapisan fondasi

- `src/app.ts` + `src/index.ts` (bootstrap Elysia) — root `index.ts` hanya stub; mediator belum bisa dijalankan.
- Semua direktori implementasi kosong: `src/mediator/`, `src/exec/`, `src/wrappers/`, `src/store/`, `src/write/`, `src/bench/` (7 antarmuka kontrak belum punya implementasi).
- **Belum ada unit test** (`bun test`) sama sekali; verifikasi saat ini hanya script integrasi + typecheck.
- `src/runtime/{metrics,fault}.ts` sudah jadi tapi belum ada pemanggil — perlu diuji saat mediator/wrapper ada.

---

## 4. Tahap A — Data Pipeline & Ground-Truth Oracle (✅ SELESAI — commit `40aded5`)

### 4.1 Arsitektur pipeline & urutan eksekusi

```text
 DuckDB tpch ext                    scripts/datasets/                    4 DBMS (Docker)
 ───────────────                    ─────────────────                    ───────────────
 dbgen(sf) ──EXPORT CSV──▶ datasets/tpch_sf<key>/*.csv      load-all.ts    ┌─ PostgreSQL dv_rel
                              │  (8 tabel TPC-H)          ──streamed─▶   │   customer, orders
                              ▼                            batch insert  ├─ MySQL dv_mysql
                         generate.ts ──▶ datasets/synthetic/sf<key>/*.csv │   lineitem, part, partsupp,
                              │            (customer_ext, order_ext,      │   supplier, nation, region
                              │             profiles, stocks)             ├─ MongoDB dv
                              │  sha256 manifests                         │   customer_ext, order_ext
                              │                                           └─ Redis db0
                              │                             load-etl.ts        customer:{id}:profile
                              │                          ──staging(K)→ ──▶   product:{id}:stock
                              │                             PG dv_etl SCHEMA
                              │                             customer_flat/order_flat/lineitem_flat
                              ▼
                         build-oracle.ts ──DuckDB──▶ datasets/oracles/sf<key>/q1..q4.json
                                                      (rowCount, sha256, fieldTypes, sampleRows)
                                                      + benchmarks/oracles/<sf>.json (kontrak §10)
                                                      │
                                                      ▼
                              .run/verify_tahap_a.ts  → 104/104 PASS
```

Semua langkah **idempoten**, dijalankan dari root proyek, argumen `--sf 0.01|0.1|0.5|1`.

### 4.2 Layout data & konvensi penamaan (yang dipakai implementasi)

`sfKey(sf) = sf.replace(".", "")` → `0.01→001`, `0.1→01`, `0.5→05`, `1→1`.

| Artefak | Path | Ukuran snapshot | Git |
|---|---|---|---|
| TPC-H SF0.01 (foundation) | `datasets/tpch_sf001/` (8 CSV) | 11 MB | **ignored** (dipertahankan dari P1) |
| TPC-H SF0.1 (generated) | `datasets/tpch_sf01/` (8 CSV) | 105 MB | ignored |
| Overlay sintetis SF0.01 | `datasets/synthetic/sf001/` (4 CSV) | 28 MB (total 2 SF) | ignored |
| Overlay sintetis SF0.1 | `datasets/synthetic/sf01/` (4 CSV) | ↑ | ignored |
| Manifest integritas | `datasets/manifests/*.sha256`, `load_sf001.json`, `etl_sf001.json` | 76 KB | **committed** |
| Oracle per skenario (prompt Tahap A) | `datasets/oracles/sf<key>/q*.json` | 108 KB | **committed** |
| Oracle agregat (kontrak §10) | `benchmarks/oracles/<sf>.json` | kecil | **committed** |

Nama file TPC-H: `customer, orders, lineitem, part, partsupp, supplier, nation, region` + header kolom TPC-H asli (`c_custkey, o_orderkey, l_quantity, p_brand, ps_availqty, s_acctbal, n_name, r_name`, …). Format RFC-4180 (quote, embedded comma/quote), tanggal `YYYY-MM-DD`, desimal `1234.56`.

### 4.3 `generate.ts` (800 LOC) — TPC-H via DuckDB `tpch`

- Mode: `bun run scripts/datasets/generate.ts --sf <0.01|0.1|0.5|1>`.
- Eksekusi TPC-H: `duckdb -c "INSTALL tpch; LOAD tpch; CALL dbgen(sf=<sf>); EXPORT DATABASE '<tmpdir>' (FORMAT CSV, HEADER);"` → 8 CSV dipindah ke `datasets/tpch_sf<key>/`.
- **Idempoten**: jika 8 CSV non-kosong sudah ada → "exists, skip". **`datasets/tpch_sf001` read-only** (tidak pernah ditulis ulang; hanya di-hash untuk manifest).
- Hasil eksekusi nyata:

| Tabel | SF0.01 (foundation) | SF0.1 (dibuat) |
|---|---|---|
| customer | 1.500 | 15.000 |
| orders | 15.000 | 150.000 |
| lineitem | 60.175 | 600.572 |
| part | 2.000 | 20.000 |
| partsupp | 8.000 | 80.000 |
| supplier | 100 | 1.000 |
| nation / region | 25 / 5 | 25 / 5 |
| **Data rows total** | **86.805** | **866.602** |

- Waktu: generate SF0.1 **2,2 s**; SF0.01 (skip TPC-H, hanya sintetis+manifest) **0,17 s**.
- SF0.5/1: didukung secara kode, **belum dijalankan** (alasan: ukuran CSV SF1 ~±1 GB TPC-H; hemat disk/waktu — keputusan scope pilot).

### 4.4 `generate.ts` — overlay sintetis deterministik (dibutuhkan Q2–Q4 & W1–W2)

| File | Kolom | Isi |
|---|---|---|
| `customer_ext.csv` | `customer_id,email,segment` | 1 baris/customer; `segment` ∈ {retail, wholesale, enterprise, public} berbobot; `email` deterministik |
| `order_ext.csv` | `order_id,customer_id,status,history,updated_at` | 1 baris/order; `status` = pemetaan 1:1 `o_orderstatus` (O→paid, F→shipped, P→pending); `history` JSON array; `updated_at` timestamp |
| `profiles.csv` | `customer_id,tier,channel,loyalty_score` | 1 baris/customer (full coverage) |
| `stocks.csv` | `part_id,stock,warehouse` | 1 baris/part (full coverage) |

**Aturan determinisme (documented seed):**
- Hash: **FNV-1a 32-bit** atas seed ASCII.
- `segment = fnv1a32("segment:<id>") % 100` → retail 45 / wholesale 25 / enterprise 20 / public 10.
- `tier = fnv1a32("tier:<id>") % 100` → bronze 40 / silver 30 / gold 20 / platinum 10; `channel` → web 40 / mobile 30 / partner 20 / store 10.
- `loyalty_score = 1 + hash("loyalty:<id>") % 100` (1..100); `stock = hash("stock:<part>") % 1001` (0..1000); `warehouse = WH-{A..E}[hash % 5]`.
- `history = [{"at":"<orderdate>T08:00:00.000Z","event":"created"},{"at":"<orderdate+3d>T09:30:00.000Z","event":"<status>"}]`; `updated_at = orderdate+3d + hash%3540 s` (ISO-8601 UTC).
- Distribusi empiris SF0.1: retail 45,4% / wholesale 24,7% / enterprise 19,8% / public 10,0%; SF0.01: 46,6/24,4/19,5/9,5% — sesuai bobot.

**Implikasi analitis:** overlay ini **menentukan** isi Q2/Q3/Q4 (jumlah baris & checksum). Mengubah bobot/seed = mengubah oracle → **dataset + generator harus dianggap satu versi** (provenance; lihat rekomendasi §7).

### 4.5 `load-all.ts` (612) + `lib.ts` (1.012) — loader 4 DBMS

| Aspek | PostgreSQL `dv_rel` | MySQL `dv_mysql` | MongoDB `dv` | Redis db 0 |
|---|---|---|---|---|
| Data | `customer`, `orders` | `lineitem, part, partsupp, supplier, nation, region` | `customer_ext`, `order_ext` | profil customer + stok part |
| Metode | batch `INSERT` 2.000 baris (parameterized) | multi-row batch **3.000** (budget `max_allowed_packet×0,5` = 33,5 MB) | `insertMany` batch **2.500** `ordered:false` | pipeline **2.000** `HSET` |
| Idempoten | `DROP TABLE IF EXISTS` + `CREATE` | `DROP/CREATE` | drop collection | `FLUSHDB` |
| Indeks | PK + `orders(o_custkey)`, `customer(c_mktsegment,acctbal)` | PK 6 tabel + `lineitem(l_partkey,l_suppkey,l_shipdate)`, `part(p_brand)`, `partsupp(ps_suppkey)` | `customer_id` unique, `segment`; `order_id` unique, `customer_id`, `status` | pola `customer:{id}:profile`, `product:{id}:stock` |
| Hasil | 1.500 / 15.000 | 60.175 / 2.000 / 8.000 / 100 / 25 / 5 | 1.500 / 15.000 | **3.500** key |
| Waktu snapshot | 180 ms | ±1,4 s | 348 ms | 24 ms |
| Verifikasi | count(*) vs CSV | count(*) vs CSV | countDocuments | `DBSIZE` |

- **Efisiensi memori:** CSV dibaca **streaming RFC-4180** (chunk 1 MiB; parser hanya menyimpan field aktif; mendukung quote/koma/newline/CRLF lintas chunk) — tidak pernah memuat file penuh ke RAM. Nilai CSV dipertahankan sebagai string dan cast dilakukan DBMS → tidak ada pembulatan float di Bun.
- **Idempotensi**: seluruh target drop/recreate; aman diulang; manifest ditulis ke `datasets/manifests/load_sf001.json` (counts + `csvRows`).
- **Live type checks (diverifikasi):** PG key `integer/bigint` + non-key nullable (mendukung jalur tulis W1/W2), uang `NUMERIC(15,2)`, tanggal `DATE`; MySQL `utf8mb4`, `DECIMAL(15,2)`, `DATE`, PK + index; Mongo `updated_at` = **BSON `Date`**, `history` = **array/object** (bukan string); Redis sample: `customer:1:profile` = `{tier:"gold",channel:"partner",loyalty_score:"77"}`, `product:1:stock` = `{stock:"475",warehouse:"WH-C"}`.

### 4.6 `load-etl.ts` (506) — baseline ETL `dv_etl` (strategi S2)

**Keputusan penting (PG tidak bisa query lintas database):** `dv_etl` diimplementasikan sebagai **SCHEMA di dalam database `dv_rel`**, bukan database terpisah. Alasannya: frozen `etl.sql` (`FROM dv_etl.customer_flat`) dieksekusi lewat satu endpoint PG (`database=dv_rel`), jadi `dv_etl.*` harus resolve sebagai schema-qualified. Ini konsisten dengan kondisi live dan komentar kontrak D3.

Alur: 12 tabel staging (`dv_etl.stg_*`) ← batched insert dari 8 CSV TPC-H + 4 CSV sintetis → JOIN di dalam PG → 3 tabel flat + 3 indeks → `ANALYZE` → staging dihapus.

| Tabel flat | Jml kolom | Baris SF0.01 | Fungsi |
|---|---|---|---|
| `dv_etl.customer_flat` | 12 (`customer_id, name, address, nation_id, phone, acctbal, market_segment, email, segment, tier, channel, loyalty_score`) | 1.500 | S2 untuk Q1 |
| `dv_etl.order_flat` | 15 (`customer_id, customer_name, email, segment, tier, channel, loyalty_score, order_id, total, order_date, priority, core_status, status, history JSONB, updated_at TIMESTAMPTZ`) | 15.000 | S2 untuk Q2 & Q4 |
| `dv_etl.lineitem_flat` | 21 (`customer_id, segment, tier, order_id, status, line_number, part_id, part_name, part_brand, quantity, extended_price, discount, tax, return_flag, line_status, ship_date, supplier_id, stock, warehouse, total, priority`) | 60.175 | S2 untuk Q3 |

- Indeks: `customer_flat(market_segment, acctbal)`, `order_flat(total, segment, status, priority)`, `lineitem_flat(total, segment, quantity, order_id, line_number, part_id)` — sudah diverifikasi cocok dengan `WHERE/ORDER` di `etl.sql`.
- Waktu total **2,3 s**; manifest `datasets/manifests/etl_sf001.json`.
- Semua alias kolom yang dipakai frozen `etl.sql` (q1–q4) sudah dicek ada (`EXPLAIN` terhadap schema live oleh 1B, lalu diverifikasi ulang 104-check).

### 4.7 `build-oracle.ts` (1.167) — ground truth DuckDB

**Metode:** (1) baca 12 CSV dengan `read_csv(..., header=true, columns={tipe eksplisit})` — integer BIGINT, uang DECIMAL(15,2), tanggal DATE, teks VARCHAR, `history`/`updated_at` VARCHAR; (2) buat tabel bernama persis `customer, orders, lineitem, part, partsupp, supplier, nation, region, customer_ext, order_ext, profiles, stocks` di DuckDB sementara `.run/`; (3) jalankan `benchmarks/scenarios/q*.oracle.sql` via `duckdb -readonly -json`; (4) **kanonikalisasi dengan `src/util/canonical.ts`** memakai `expected.fields` dari `q*.json`; (5) hitung `rowsChecksum` → sha256; (6) tulis output ganda: **`datasets/oracles/sf<key>/q*.json`** (spesifikasi prompt Tahap A: `{scenario, sf, rowCount, sha256, checksum, fieldTypes, sampleRows}`) **dan** **`benchmarks/oracles/<sf>.json`** (kontrak beku §10: `{sf, generatedAt, duckdbVersion, scenarios:{q*:{checksum,rowCount,fields,durationMs}}}`). Temp DuckDB dihapus setelah run.

**Hasil oracle (semua `rowCount > 0`):**

| SF | Skenario | rowCount | sha256 (64 hex) | durasi |
|---|---|---|---|---|
| 0.01 | Q1 | 100 | `2e253243d196aff0d6f08cf8aadf1154d83f68c1cf0f5cfb6014f6e06e367671` | 33,0 ms |
| 0.01 | Q2 | 100 | `f4ef92b6c1133fb2f8f6ebeda69220c1a1e648cc66e43f703c30abc2544fc364` | 35,2 ms |
| 0.01 | Q3 | **55** | `a21661ce5e5e8e437c30a57da9dbe96bc77985c60d9cc2632a380d4071a72326` | 42,1 ms |
| 0.01 | Q4 | 8 | `68fdcd9dddc4d28504a10faa31a7dfb940f2740e6179f6fed52c193d4c562bcc` | 35,8 ms |
| 0.1 | Q1 | 100 | `15546950b891c42e10d733547868d28211c39f0f830b0b18a4da5eaf59e42c02` | 35,2 ms |
| 0.1 | Q2 | 100 | `aa0a47c21316ed361d0e69a41d542d8bbf0940dd444e295fb8dd247aaf8d3235` | 44,2 ms |
| 0.1 | Q3 | 100 | `3128886183f129f07a20c0fac9ac14e55618d71886ff2246f96f7e736c0a1f20` | 48,5 ms |
| 0.1 | Q4 | 8 | `92ebd3d3228629f3915d06831a76ccf2fcb19fbfe57bacf7a913cde7a1877879` | 36,1 ms |

**Validasi silang kuat:** checksum **Q1 identik dengan referensi percobaan sebelumnya** untuk kedua SF (`2e253243d196…` dan `15546950b891…`, tersimpan di `benchmarks/oracles/0.01.json`/`0.1.json` pada commit `f79ea93`) → jalur `canonical.ts` + DuckDB + pembacaan CSV terbukti menghasilkan ground truth yang sama.

**Catatan analitis Q3 SF0.01 = 55** (percobaan sebelumnya 39): Q3 menyaring `customer.segment='retail'`; penugasan segment di overlay sintetis dibangkitkan ulang secara deterministik oleh generator baru (bobot sama, hash/urutan bisa berbeda) → jumlah baris lolos filter berubah. Ini **bukan bug**, tetapi menunjukkan checksum Q2/Q3/Q4 **peka terhadap versi generator** (lihat §7 R3). Q4 = 8 = 4 segmen × 2 prioritas (sesuai desain), Q2 = 100 (LIMIT saturated), Q1 murni TPC-H (tidak terpengaruh sintetis).

**Contoh `sampleRows` Q4 SF0.01** (5 baris pertama, kanonik): `retail/1-URGENT` revenue 17.068.544,91 (51 order); `retail/2-HIGH` 14.972.903,45 (45); `wholesale/2-HIGH` 8.728.253,42 (26); dst.

### 4.8 Verification Gate — 104/104 PASS

| Kategori | Jumlah check | Status |
|---|---|---|
| Keberadaan & count data sumber (TPC-H + sintetis, SF0.01 & SF0.1) | 6 | ✅ |
| PostgreSQL `dv_rel` (count, indeks, schema `dv_etl`, 3 count, 2 indeks) | 10 | ✅ |
| MySQL `dv_mysql` (6 count + 2 indeks join/PK) | 8 | ✅ |
| MongoDB (2 count + 2 indeks) | 4 | ✅ |
| Redis (DBSIZE + tipe hash bind lookup) | 2 | ✅ |
| Oracle (per SF: header, rowCount, sha256, checksum, sampleRows, fieldTypes, mirror ke kontrak ×4 skenario, Q2/Q4 non-empty, header sf) | 60 | ✅ |
| Manifest (4 sha256 + load + etl) | 6 | ✅ |
| Docker (limit memori + RestartCount/state, 4 kontainer) | 8 | ✅ |
| **Total** | **104** | **✅ 104/104** |

- Catatan kejujuran: run pertama sempat `FAIL=2` karena **bug pada harness** (MySQL `information_schema.statistics` mengembalikan kolom uppercase, harness memakai lowercase) — bukan masalah data; setelah harness diperbaiki → 104/104.
- Harness tersimpan di `.run/verify_tahap_a.ts` (**gitignored**) dan `.run/TAHAP_A_WAVE1_CONTRACT.md` (kontrak kerja 3 sub-agent). **Rekomendasi:** angkat ke `scripts/datasets/verify.ts` agar ikut ter-commit (lihat §7).

### 4.9 Keputusan, deviasi & implikasinya

| # | Keputusan/deviasi | Alasan | Dampak |
|---|---|---|---|
| A1 | `dv_etl` = **schema** di `dv_rel` (bukan database terpisah) | PG tidak bisa query cross-database; frozen `etl.sql` memakai `dv_etl.*` lewat endpoint `dv_rel` | Konsisten dengan mediator S2 nanti; **jangan** buat `CREATE DATABASE dv_etl` |
| A2 | Oracle ditulis **ganda**: `datasets/oracles/…` (prompt) + `benchmarks/oracles/<sf>.json` (kontrak §10) | Dua spesifikasi berbeda lokasi; keduanya dipertahankan | Tidak ada downstream yang bingung; keduanya ter-commit |
| A3 | Nama direktori mengikuti prompt fresh-start (`tpch_sf01`, `synthetic/`, `oracles/`) ≠ percobaan lama (`tpch_sf010`, `synth/`, `oracle/`, `benchmarks/oracles` saja) | Prompt secara eksplisit menyebut path baru | Diff git vs commit lama besar; analisis harus pakai layout baru |
| A4 | MySQL memakai `VARCHAR` (mis. `l_shipinstruct varchar(32)`) bukan `CHAR(n)` TPC-H formal | Fleksibilitas DDL loader; nilai & tipe logis sama | Tidak mempengaruhi hasil/semantik query |
| A5 | Kolom non-key PG nullable | Mendukung tulis W1/W2 (insert parsial) | Sesuai `P1_PLAN` catatan deviasi |
| A6 | SF0.1 **hanya digenerate + oracle**, tidak dimuat ke 4 DBMS (yang dimuat hanya SF0.01) | Scope Wave 2 prompt Tahap A | Matriks SF0.1 nanti perlu `load-all --sf 0.1` + `load-etl --sf 0.1` (sudah didukung) |
| A7 | Q3 SF0.01 = 55 vs 39 (percobaan lama) | Overlay sintetis baru deterministik tapi berbeda dari versi lama | Checksum Q2–Q4 berbeda; **Q1 tetap identik** (validasi kanonik) |
| A8 | CSV/sintetis besar di-ignore git; manifest+oracle kecil di-commit | Kontrak D7 + `.gitignore` diperluas (`datasets/synthetic/`, `datasets/oracles/*.duckdb`) | Checkout bersih harus regenerate data; integritas lewat manifest |
| A9 | `updated_at` Mongo bertipe **BSON Date**, `history` array | Sesuai tipe katalog `timestamp`/`json` | Wrapper Mongo nanti harus meng-canonicalize Date → ISO |

### 4.10 Commit, history, dan reproduksibilitas

```text
40aded5 (HEAD) 2026-11-30 23:15  feat(p1-a): dataset generator, 4-DBMS/ETL loader, and DuckDB oracle builder  ← AKTIF (fresh start)
f79ea93        2026-11-30 22:53  feat(p1-a): …  ← percobaan sebelumnya (di-reset oleh Wave 0 sesi ini)
9a09062        2026-11-30 22:23  feat(p1): kontrak tipe/modul, katalog GAV, skenario Q1–Q4/W1–W2, runtime metrics/fault
444c516        2026-11-30 21:43  docs: sinkronkan SETUP_STATUS pasca-relokasi & pembersihan workspace
19908a0        2026-11-30 21:41  Baseline: proposal skripsi + artefak eksperimen dv-middleware
```

- `40aded5`: 24 file, **+4.231 / −1.997** — 5 script ditulis ulang dari nol (4.097 LOC), 8 file oracle baru (datasets/oracles), 3 manifest sha256 baru + 2 manifest JSON diperbarui, 2 manifest lama dihapus, `.gitignore` +2 baris.
- Working tree **bersih** setelah commit; data 143 MB seluruhnya gitignored; 57 file terlacak di `experiments/`.
- **Peringatan analisis:** `git log --oneline` menampilkan dua commit dengan subjek sama. Yang menjadi state saat ini adalah `40aded5`; `f79ea93` adalah artefak sesi sebelumnya yang dihapus oleh *surgical cleanup* Wave 0. Jangan membandingkan artefak data dengan commit lama tanpa memperhatikan perubahan nama path (A3) dan distribusi sintetis (A7).

---

## 5. Gap Analysis — Apa yang Belum Ada

### 5.1 Inventaris modul kosong (semua 0 LOC)

| Direktori/File yang diharapkan | Peran (kontrak) | Isi saat ini |
|---|---|---|
| `src/mediator/*` | parser/validator, dekomposer, pushdown router, coordinator, assembler, 5 strategi, ETL/native interpreter | **kosong** |
| `src/exec/*` | eksekusi hash join / nested loop / batch lookup Redis | **kosong** |
| `src/bench/*` | pembantu jalur native S1 | **kosong** |
| `src/wrappers/*` | 4 wrapper DBMS + kapabilitas + translasi dialek | **kosong** |
| `src/store/*` | SQLite WAL: idempotency/outbox/audit | **kosong** |
| `src/write/*` | WriteService (saga, kompensasi, probe, outbox retry) | **kosong** |
| `src/api/{query,catalog,metrics,auth,mutate,admin}.ts` | 6 plugin Elysia | **hanya `errors.ts`** |
| `src/app.ts`, `src/index.ts` | bootstrap Elysia + entrypoint | **tidak ada** (root `index.ts` stub) |
| `benchmarks/k6/*` | 6 skrip beban Q1–Q4/W1–W2 | **kosong** |
| `scripts/harness/*` | runner matriks, JSONL writer, summarizer | **kosong** |
| `orchestration/{start_mediator,run_matrix,sudo_netem,sudo_dropcaches}.sh` | operasional harness (kontrak E) | **tidak ada** |
| `docs/P1_HARNESS.md`, `datasets/README.md` | dokumentasi wajib workstream D/E | **tidak ada** |
| `*.test.ts` | unit test `bun test` | **tidak ada** |

### 5.2 Grafik dependensi & urutan build yang disarankan

```text
              ┌─────────────────────────────────────────────────────────────┐
              │ SUDAH ADA (input untuk semuanya):                           │
              │ contracts + katalog + config + canonical + scenarios+oracle │
              │ + data 4 DBMS + dv_etl + metrics/fault registry             │
              └───────────────────────────┬─────────────────────────────────┘
                                          │
                     (1) WRAPPERS ◀───────┴────────▶ (2) LOCAL STORE (SQLite)
                     baca: execute/executeNative       idempotency/outbox/audit
                     tulis: write/compensate/probe
                     kesehatan: health/close
                     │                                            │
                     ▼                                            ▼
     (3) MEDIATOR CORE: parser → validator → dekomposer → (4) WRITE SERVICE: saga
         pushdown router → coordinator → join engine        + kompensasi + probe
         (hash/nested) → assembler+checksum                + outbox retry + fault
         + 5 strategi (native/etl/no_pushdown/nested/proposed)
                     │                                            │
                     └───────────────┬────────────────────────────┘
                                     ▼
                     (5) REST API Elysia (9 endpoint) + app.ts/index.ts
                                     │
                                     ▼
                     (6) HARNESS k6 (Q1–Q4, W1–W2) + runner matriks + JSONL
                                     │
                                     ▼
                     (7) PILOT SF0.01/0.1 warm localhost → matriks penuh
```

**Gate kebenaran yang sudah menunggu:** checksum mediator (assembler) untuk Q1–Q4 **harus sama persis** dengan `datasets/oracles/sf<key>/q*.json` / `benchmarks/oracles/<sf>.json` yang sudah ada — inilah kriteria *PASS* utama Tahap B.

### 5.3 Estimasi sisa pekerjaan (kasar, untuk perencanaan)

| Blok | Perkiraan LOC | Dependensi | Acceptance utama |
|---|---|---|---|
| Wrapper 4 DBMS + capability/dialek | 1.200–1.600 | contracts, katalog | health 4/4; query mentah per sumber benar; write/compensate/probe Mini |
| Local store SQLite (saga/outbox/idempotensi/audit) | 600–900 | kontrak §8 | replay idempotensi 409; outbox PENDING→COMMITTED; audit terisi |
| Mediator core (parser, dekomposer, pushdown, coordinator, join, assembler, 5 strategi, interpreter etl/native) | 2.500–3.500 | wrapper + store | Q1–Q4 checksum = oracle; plan/pushdown terukur |
| Write service + admin/auth API | 1.000–1.400 | store + wrapper | W1 sukses; W2 kompensasi 100%, tanpa duplikasi |
| REST API Elysia + app bootstrap | 500–700 | mediator/write | 9 endpoint; auth 403/health publik |
| Unit test (`bun test`) | 800–1.200 | seluruh modul | lulus + typecheck |
| Harness k6 + runner + summarizer + orkestrasi | 1.000–1.500 | API | JSONL lengkap; p50/p95 tersaji |
| Docs (P1_HARNESS, datasets README, update status) | ±300 | — | dokumen konsisten |
| **Total sisa** | **±7.900–11.100** | | |

Dengan basis ±5.600 LOC yang sudah ada (terverifikasi typecheck), total proyek P1 diperkirakan **±13.500–16.700 LOC** → progres implementasi **±34–42%** (indikatif).

---

## 6. Gap terhadap Rancangan Bab 3 (kesiapan eksperimen)

| Kebutuhan Bab 3 | Kesiapan | Gap yang tersisa |
|---|---|---|
| 5 strategi eksekusi | **1/5 data-ready** | `native` (S1) & `etl` (S2) sudah punya jalur data/SQL; interpreter ketiganya belum ada. S3 `no_pushdown`, S4 `nested_loop`, S5 `proposed` belum ada kode |
| 6 skenario Q1–Q4/W1–W2 | **definisi + oracle Q1–Q4 siap; W1–W2 definisi siap** | Semua eksekusi menunggu mediator/write-path |
| Skala data | **SF0.01 loaded; SF0.1 data+oracle; SF0.5/1 generator-only** | SF0.1 perlu load untuk matriks; SF0.5/1 belum digenerate; **Northwind belum ada**; **JSON sintetis variasi null belum ada** (overlay sekarang full-coverage tanpa null) |
| Dua profil jaringan (localhost & netem 2 ms/1 Gbps) | config + `netem.sh` siap | Belum pernah dijalankan (butuh sudo user); pengukuran belum ada |
| Ground truth (deep-equality, toleransi 1e-5) | **✅ oracle kanonik siap** (checksum) | Perbandingan mediator vs oracle belum bisa dilakukan |
| Metrik latensi/transfer/RSS/pushdown | registry metrik ada | Belum ada sampling harian/harness; RSS mediator belum diukur |
| Consistency W1/W2 (kompensasi, staleness) | kontrak + fault registry | Endpoint fault, saga, probe, outbox belum ada |
| Protokol pengukuran (warm-up 5, 10–30 iterasi, acak, cold cache) | belum ada | Harness k6/runner belum ada; cold cache butuh sudo |
| Analisis statistik (Wilcoxon/Mann-Whitney/Kruskal-Wallis, p50/p95/CI) | belum ada | Butuh data JSONL dulu |
| Validasi penerjemahan SQL (Northwind) | belum ada dataset | Dataset & loader Northwind belum dibuat (kontrak belum mewajibkan) |

**Deviasi yang wajib tertulis di skripsi (sudah dicatat `P1_PLAN`):** Q2 ambang `300000` vs literal `1.000.000` di Bab 3 (D1); Q4 grouping `segment × priority` (D4); asimetri netem arah (hanya egress host→container); k6 v2.4.0 versi lingkungan non-standar; W1/W2 hanya menyentuh PG+Mongo.

---

## 7. Risk Register & Rekomendasi

| ID | Risiko | Peluang/Dampak | Mitigasi / rekomendasi | Status |
|---|---|---|---|---|
| **R1** | PostgreSQL native `enabled` → auto-start saat boot & merebut port 5432 | Tinggi / Tinggi (stack gagal naik) | `sudo systemctl disable --now postgresql` dari terminal user; dokumentasikan di README | ⚠️ terbuka |
| **R2** | `docker compose down` tanpa named volume → seluruh data 4 DBMS hilang | Sedang / Sangat tinggi | Larangan tertulis (kontrak D6, README); gunakan `stop`; pertimbangkan named volume (butuh persetujuan perubahan environment) | ⚠️ terbuka |
| **R3** | Oracle Q2–Q4 bergantung pada overlay sintetis; perubahan generator → checksum berubah, riwayat tidak reprodusibel | Tinggi / Sedang | **Pin provenance**: tambahkan `inputs: {tpchManifestSha256, syntheticManifestSha256, generatorVersion/commit}` ke `benchmarks/oracles/<sf>.json`; simpan manifest di setiap analisis | 🟡 rekomendasi |
| **R4** | SF0.1 belum dimuat ke DBMS → matriks SF0.1 butuh langkah load + verifikasi ulang | Pasti / Sedang | Jalankan `load-all --sf 0.1` + `load-etl --sf 0.1` + `verify` sebelum matriks SF0.1; perkirakan waktu & disk (MySQL lineitem 600.572 baris) | 🟡 rencana |
| **R5** | Headroom RAM: cap stack 7 GiB vs host available 8,3 GiB; mediator+k6 menambah beban → risiko OOM saat matriks penuh | Sedang / Tinggi | Pantau `docker stats` + `/proc/meminfo`; jalankan skenario serial; pertimbangkan cgroup mediator 8-11 & k6 15; catat `rssMb` metrik | 🟡 monitor |
| **R6** | Belum ada unit test/CI; correctness hanya lewat script integrasi | Sedang / Sedang | Tambahkan `bun test` per modul saat Tahap B; jadikan `bun check` + test sebagai gate commit | 🟡 rekomendasi |
| **R7** | Dua commit "feat(p1-a)" identik subjek; artefak lama masih di history | Rendah / Sedang (analisis keliru) | Dokumen ini §4.10; jangan reset/hapus history; rujuk `40aded5` sebagai state aktif | ✅ terdokumentasi |
| **R8** | Verifikasi & kontrak kerja Wave 1 hanya di `.run/` (gitignored) → hilang bila repo di-checkout bersih | Sedang / Sedang | Angkat harness ke `scripts/datasets/verify.ts` + dokumentasikan kontrak data di `datasets/README.md` | 🟡 rekomendasi |
| **R9** | Sudo tidak tersedia dari sesi agent (netem/drop_caches/stop PG harus user) | Pasti / Sedang | Runbook §8; script `scripts/netem.sh` siap; jadwalkan sesi user untuk matriks | ✅ terdokumentasi |
| **R10** | Deviasi metodologi (threshold Q2, grouping Q4, netem asimetris) bisa dipertanyakan penguji | Sedang / Sedang | Sudah dicatat `P1_PLAN`; pastikan muncul di Bab 3/4 naskah | 🟡 pastikan |
| **R11** | SF0.5/1 belum digenerate; disk 97 GB (cukup), CSV SF1 ~1 GB; MySQL/Mongo load memakan waktu lebih lama | Rendah / Sedang | Generate saat akan dipakai; pantau disk; generator sudah mendukung `--sf 0.5|1` | ✅ terencana |
| **R12** | Dokumen status lama (`SETUP_STATUS_2026-11-30.md`, tabel milestone `P1_PLAN`) usang → misinformasi | Tinggi / Rendah | Gunakan dokumen ini; update `P1_PLAN` tabel milestone pada commit berikutnya | 🟡 rekomendasi |
| **R13** | Kontrak bekerja 3 sub-agent & layout path baru berbeda dari percobaan lama → diff besar mengejutkan | Rendah / Rendah | Pahami A3/A7 (§4.9); manifest & oracle commit sebagai pembanding | ✅ terdokumentasi |

---

## 8. Runbook Reproduksi (sudah terbukti di sesi ini)

```bash
export PATH="$HOME/.bun/bin:$HOME/.duckdb/cli/latest:$PATH"
cd /home/faziz/test-LateX/experiments      # = ~/dv-middleware

# ── 0) Wave 0: stack (langkah stop PostgreSQL native = USER, terminal dengan sudo)
sudo systemctl stop postgresql            # cukup sekali; disarankan juga: disable --now
docker compose up -d
bash orchestration/wave2_verify.sh        # target PASS=6 FAIL=0

# ── 1) Tahap A: data (SF0.01 foundation sudah ada; SF0.1 digenerate)
bun run scripts/datasets/generate.ts --sf 0.1        # 8 CSV SF0.1 + synthetic sf01 + manifests
bun run scripts/datasets/generate.ts --sf 0.01       # synthetic sf001 + manifest (TPC-H skip)

# ── 2) Load pilot SF0.01 ke 4 DBMS + ETL dv_etl
bun run scripts/datasets/load-all.ts --sf 0.01       # → counts 1.500/15.000 + 60.175 dst.; manifest
bun run scripts/datasets/load-etl.ts --sf 0.01       # → dv_etl.* (schema di dv_rel); manifest

# ── 3) Oracle ground truth
bun run scripts/datasets/build-oracle.ts --sf 0.01   # → datasets/oracles/sf001/ + benchmarks/oracles/0.01.json
bun run scripts/datasets/build-oracle.ts --sf 0.1    # → datasets/oracles/sf01/  + benchmarks/oracles/0.1.json

# ── 4) Verifikasi (independen; hati-hati: .run/ tidak ter-commit)
bun run .run/verify_tahap_a.ts                       # target PASS=104 FAIL=0

# ── 5) Inspeksi manual cepat
docker stats --no-stream
for c in dv-postgres dv-mysql dv-mongo dv-redis; do \
  echo "$c $(docker inspect -f '{{.RestartCount}}|{{.State.Status}}' $c)"; done
```

**Jika memuat SF0.1 (untuk matriks nanti):** ulangi langkah 2 dengan `--sf 0.1`, lalu verifikasi kira-kira: PG 15.000/150.000; MySQL 600.572/20.000/80.000/1.000/25/5; Mongo 15.000/150.000; Redis DBSIZE 35.000; `dv_etl` 15.000/150.000/600.572.

---

## 9. Rencana Lanjutan yang Disarankan (Tahap B/C/D)

> Tahap A = data & oracle (selesai). Berikut usulan dekomposisi lanjutan agar progres terukur per commit. Nama "Tahap B/C/D" adalah usulan penomoran, bukan istilah resmi di repo.

### Tahap B — Mesin middleware (mediator + wrapper + write-path + API)

| Sub-tahap | Isi | Acceptance gate |
|---|---|---|
| **B1 — Wrappers baca** | 4 wrapper: `capabilities`, translasi dialek (`SourceExecution`→SQL/pipeline/Redis pipeline), `execute`, `executeNative`, `health`, `close`; koneksi via `loadConfig()` | Q1 mentah per sumber benar; health 4/4; `bun check` + unit test dasar |
| **B2 — Mediator baca + API** | parser/validator AST, dekomposer & pushdown router (aturan kontrak §5), coordinator, assembler + `rowsChecksum`, strategi `native`/`etl`/`proposed`, plugin `/v1/query`, `/v1/catalog`, `/v1/metrics`, `app.ts`/`index.ts` | Q1 **lulus checksum oracle** (S1 & S5); plan/metrics keluar |
| **B3 — Join & skenario multi-sumber** | hash join build/probe + normalisasi kunci, nested loop, multi-join, Redis bind lookup batch, agregasi/sort/limit lintas sumber, S3/S4 | Q2, Q3, Q4 lulus checksum oracle pada SF0.01 & SF0.1 |
| **B4 — Tulis & konsistensi** | SQLite store (idempotency/outbox/audit), saga + kompensasi LIFO, probe, fault admin, plugin `/mutate`, `/admin/*`, auth bearer; retry outbox | W1 sukses; W2 kompensasi 100%, retry tanpa duplikasi, replay 409 |

### Tahap C — Harness pengukuran

- 6 skrip k6 (Q1–Q4 read + W1–W2 write) memvalidasi `meta.checksum == oracle`, `meta.fieldTypes == expected.fields`, lalu mencatat latensi p50/p95.
- Runner matriks (`orchestration/run_matrix.sh`): strategi × skenario × SF × profil × cold/warm, 5 warm-up + 10–30 iterasi, urutan acak; output JSONL.
- Summarizer + uji statistik (Wilcoxon, Mann-Whitney, Kruskal-Wallis, CI 95%, rank-biserial).
- Script sudo: `start_mediator.sh` (taskset 8-11), `sudo_netem.sh`, `sudo_dropcaches.sh`.

### Tahap D — Pilot & matriks penuh

1. **Pilot:** SF0.01/0.1 warm localhost — kebenaran 100% vs oracle + latensi awal (dipakai untuk validasi harness).
2. **Matriks penuh (user-run):** SF0.5/1, netem 2 ms/1 Gbps, cold cache, 5 strategi × 6 skenario; kumpulkan JSONL → tabel & analisis statistik untuk Bab 4.
3. Update dokumen status (P1_PLAN milestone, SETUP_STATUS, datasets/README, P1_HARNESS) + commit per milestone.

---

## 10. Lampiran

### A. Inventaris repo (57 file terlacak di `experiments/`)

| Kategori | File | Keterangan |
|---|---|---|
| Fondasi TypeScript | `src/**` (8 file, 1.471 LOC) | contracts, config, catalog loader, canonical, runtime metrics/fault, api errors |
| Pipeline dataset | `scripts/datasets/*.ts` (5 file, **4.097 LOC**) | generate 800 · lib 1.012 · load-all 612 · load-etl 506 · build-oracle 1.167 |
| Utilitas | `scripts/verify-db.ts` (64), `scripts/{cpu-map.env,env-info.sh,netem.sh}` | konektivitas, CPU map, netem |
| Katalog & skenario | `catalog/gav.catalog.json` (853), `benchmarks/scenarios/*` (12 file) | GAV + Q1–Q4/W1–W2 + oracle SQL |
| Oracle hasil | `benchmarks/oracles/{0.01,0.1}.json`, `datasets/oracles/sf{001,01}/q*.json` (8 file) | ground truth committed |
| Manifest | `datasets/manifests/*` (6 file: 4 sha256 + load + etl) | 24 checksum CSV |
| Infra | `docker-compose.yml` (119), `orchestration/*.sh` (320) | stack + gate + prep host |
| Docs | `docs/{P1_CONTRACT,P1_PLAN,SETUP_STATUS,SETUP_STATUS_2026-11-30,PROGRESS_IMPLEMENTASI}.md`, `README.md` | kontrak/status/progress (dokumen ini **belum di-commit**) |
| Ignored (tidak commit) | `datasets/tpch_sf001/` (11 MB), `datasets/tpch_sf01/` (105 MB), `datasets/synthetic/` (28 MB), `node_modules`, `.run/`, `results/`, `.data/` | total data 143 MB |

### B. Git history (parent repo `/home/faziz/test-LateX`, branch `main`, tanpa remote)

| Commit | Waktu | Ringkas |
|---|---|---|
| `40aded5` | 2026-11-30 23:15 | **Tahap A fresh-start** (state aktif) — 24 file, +4.231/−1.997 |
| `f79ea93` | 2026-11-30 22:53 | Percobaan Tahap A sebelumnya (di-reset Wave 0; tetap di history) |
| `9a09062` | 2026-11-30 22:23 | Fondasi P1: kontrak, katalog GAV, skenario, config, kanonikalisasi, metrics/fault |
| `444c516` | 2026-11-30 21:43 | Sinkronisasi SETUP_STATUS + pembersihan workspace |
| `19908a0` | 2026-11-30 21:41 | Baseline: proposal skripsi + artefak eksperimen |

### C. Checksum dataset (manifest committed) & oracle

**TPC-H SF0.01** (sha256, potongan 16 hex): customer `d77963630265f4fe`, orders `a474c97f6264888a`, lineitem `c8daa010057bb09d`, part `4420a38dd3644db6`, partsupp `db26c0538743ac0e`, supplier `71ec22f1726161e0`, nation `4d51b7528c77d429`, region `7bdee297f1490af9` (file lengkap: `datasets/manifests/tpch_sf001.sha256`).

**TPC-H SF0.1:** customer `d4efa14ab2a7a283`, orders `86f94185ab586b89`, lineitem `a6f9effe3b5df5dc`, part `8255e8375e07edc3`, partsupp `86aa74985801fc71`, supplier `438f3ddcec6af42d`, nation `4d51b7528c77d429` (= SF0.01, benar — tabel statis), region `7bdee297f1490af9`.

**Sintetis SF0.01:** customer_ext `93454c652001cbc8`, order_ext `43554018e5d5bcb4`, profiles `af2eeecf6871126b`, stocks `2c38d21ff2783261`. **SF0.1:** `ab2be554dc530a96`, `be9f3c9db134f0aa`, `492c4da633e6f186`, `b5b7d6f615a0b4e7`.

**Oracle:** lihat tabel lengkap §4.7 (8 sha256 penuh). `benchmarks/oracles/<sf>.json` memuat checksum per skenario + `fields` + `durationMs`.

### D. Konvensi & glossary

- **SF** = scale factor TPC-H; `sfKey`: `0.01→001`, `0.1→01`, `0.5→05`, `1→1`.
- **GAV** = Global-as-View: entitas global → atribut → sumber fisik (PG/MySQL/Mongo/Redis).
- **S1–S5** = strategi: `native` (kueri native/merge client), `etl` (materialisasi `dv_etl`), `no_pushdown` (dekomposisi tanpa pushdown predicate/limit), `nested_loop` (pushdown penuh + nested loop), `proposed` (pushdown penuh + hash join).
- **`dv_etl`** = **schema** di database `dv_rel` (bukan database terpisah).
- **Checksum** = `sha256` atas `rows:<n>` + baris kanonik terurut (toleransi decimal 5dp = 1e-5).
- **"Data-ready"** = data ada di DBMS/CSV + oracle benar; **bukan** berarti mediator mampu menjawab.
- **Wave 0–2** = fase orkestrasi sesi ini: recovery/cleanup/gate → implementasi paralel → load+oracle+verifikasi+commit.

### E. Dokumen rujukan

| Dokumen | Fungsi |
|---|---|
| `docs/P1_CONTRACT.md` | kontrak beku integrasi (API, AST, 5 strategi, GAV, join, saga, kanonik) |
| `docs/P1_PLAN.md` | rencana milestone + catatan deviasi (⚠️ tabel status usang) |
| `docs/SETUP_STATUS.md` | setup kanonik Wave 0–2 + versi/digest terkunci |
| `docs/SETUP_STATUS_2026-11-30.md` | snapshot lama (sebelum implementasi — usang) |
| `README.md` | struktur & quick start environment |
| `catalog/gav.catalog.json` | sumber kebenaran pemetaan entitas→sumber |
| `benchmarks/scenarios/*.json` + `*.oracle.sql` | definisi skenario & ground truth SQL |
| `datasets/oracles/sf<key>/q*.json` | oracle terhitung (pembanding checksum mediator nanti) |
| naskah `chapters/03-metodologi.tex` §3.2–§3.9 | acuan metodologi (arsitektur, GAV, dekomposisi, join, konsistensi, eksperimen, protokol, lingkungan) |
