# P1 — Kontrak Implementasi dv-middleware

**Versi:** 1.0 · **Tanggal:** 2026-11-30 · **Status:** dibekukan untuk Wave P1
**Acuan metodologi:** `chapters/03-metodologi.tex` §3.2 (arsitektur), §3.3 (GAV), §3.4 (AST/dekomposisi/pushdown), §3.5 (hash join), §3.6 (saga/outbox), §3.7–§3.8 (skenario, protokol), §3.9 + Tabel 3.2/3.4 (lingkungan). **Jangan mengubah `chapters/`.**

Dokumen ini adalah perjanjian integrasi antar-workstream P1. Semua modul mengimpor tipe dari `src/contracts/types.ts` dan antarmuka dari `src/contracts/modules.ts`. **Jangan menduplikasi definisi tipe.** Perubahan kontrak harus melalui lead + pembaruan dokumen ini.

---

## 1. Keputusan yang sudah disetujui (2026-11-30)

| # | Keputusan |
|---|---|
| D1 | Filter Q2 `order.total > 300000` (≈P96,5, 3,5% baris) sebagai **kalibrasi** pengganti literal Tabel 3.2 `> 1.000.000` yang menghasilkan 0 baris di semua SF (maks `o_totalprice` SF1 = 555.285). Deviasi didokumentasikan. |
| D2 | Profil jaringan: **localhost** = wrapper konek `127.0.0.1` (port published); **netem** = wrapper konek IP container `172.19.0.x` sehingga qdisc `tc netem delay 2ms rate 1gbit` pada `br-dvnet` berlaku. k6→mediator selalu `127.0.0.1:8787`. Asimetri arah (root qdisc bridge menimpa egress host→container) dicatat sebagai batasan validitas. |
| D3 | Strategi 2 (ETL/materialisasi) = tabel PG `dv_etl.*`; Redis = bind lookup (`customer:{id}:profile`, `product:{id}:stock`), bukan full scan. |
| D4 | Scope sesi: implementasi penuh + pilot SF0.01/0.1 warm profil localhost; matriks penuh (SF0.5/1, netem, cold) via runbook. |
| D5 | Auth: bearer token statis (`DV_API_TOKEN`, default `dv-bench-token`), filter sebelum parser; `/v1/health` publik. Bisa dimatikan untuk dev dengan `DV_AUTH_DISABLED=1` (hanya non-benchmark). |
| D6 | Tidak ada perubahan spesifikasi environment (CPU_MAP, RAM cap, versi image) tanpa persetujuan. `docker compose stop` boleh, **`docker compose down` DILARANG** (menghapus writable layer data DB). |
| D7 | Data besar & CSV tidak di-commit; generator + manifest checksum + oracle kecil di-commit. |

---

## 2. Peta modul & kepemilikan (write scope)

| Workstream | File/direktori (write scope) | Isi |
|---|---|---|
| **Lead** | `src/contracts/**`, `src/config.ts`, `src/catalog/**`, `src/util/**`, `src/runtime/**`, `src/app.ts`, `src/index.ts`, `catalog/**`, `benchmarks/scenarios/**`, `docs/**`, `.gitignore`, `README.md` | kontrak, katalog GAV, skenario, kanonikalisasi, metrics/fault runtime, bootstrap HTTP (`app.ts`/`index.ts`), integrasi, commit |
| **A mediator-core** | `src/mediator/**`, `src/exec/**`, `src/api/query.ts`, `src/api/catalog.ts`, `src/api/metrics.ts`, `src/bench/**` | parser/validator, dekomposer, router/pushdown, coordinator, hash/nested-loop, assembler, 5 strategi, native/ETL interpreter, Elysia app |
| **B wrappers** | `src/wrappers/**` | 4 wrapper + capability + translasi dialek + eksekusi native + probe |
| **C write-store-admin** | `src/store/**`, `src/write/**`, `src/api/mutate.ts`, `src/api/admin.ts`, `src/api/auth.ts` | saga/kompensasi, idempotensi, outbox, audit `bun:sqlite` WAL, fault admin, probe |
| **D datasets** | `scripts/datasets/**`, `datasets/manifests/**`, `datasets/README.md`, `orchestration/*dataset*` | generator TPC-H/Northwind/sintetis, loader 4 DBMS, checksum manifest, ETL materialization, oracle |
| **E harness** | `benchmarks/k6/**`, `scripts/harness/**`, `orchestration/start_mediator.sh`, `orchestration/run_matrix.sh`, `orchestration/sudo_*.sh`, `docs/P1_HARNESS.md` | k6 Q1–Q4/W1–W2, runner matriks, JSONL, summarizer |

Konvensi: impor relatif dengan ekstensi `.ts`; TypeScript strict; tidak ada dependensi baru tanpa persetujuan lead; semua uji memakai `bun test`; typecheck `bun check`.

---

## 3. REST API (ElysiaJS, port 8787)

Auth: header `Authorization: Bearer <token>` untuk semua endpoint kecuali `GET /v1/health`. Token salah/absen → **403**.

| Endpoint | Fungsi |
|---|---|
| `GET /v1/health` | publik: `{status:"ok", catalogVersion, gavVersion, profile, uptimeMs, rssMb}` |
| `GET /v1/catalog` | ringkasan katalog GAV (entities, attributes→sources, capabilities, relationships) |
| `POST /v1/query` | baca: body `QueryRequest` (lihat §4) |
| `POST /v1/mutate` | tulis: body `MutationRequest` |
| `POST /v1/admin/probe` | body `ProbeRequest`; cek keberadaan baris per sumber (staleness/kompensasi) |
| `POST /v1/admin/fault` | body `FaultSpec`; set fault injection (W2) |
| `GET /v1/admin/fault` | status fault |
| `POST /v1/admin/outbox/process` | proses ulang event outbox PENDING (retry saga) |
| `GET /v1/admin/outbox` | statistik outbox/idempotency/audit |
| `GET /v1/metrics` | snapshot metrik turunan (sumber, join, redis lookup, RSS, uptime) |
| `POST /v1/metrics/reset` | reset metrik (dipakai harness sebelum kombinasi) |

Pemetaan galat (`DvError`): 400 INVALID_REQUEST, 403 FORBIDDEN, 404 NOT_FOUND, 409 CONFLICT, 422 UNPROCESSABLE, 503 UNAVAILABLE, 500 INTERNAL. Body galat:
```json
{"error":{"code":"INVALID_REQUEST","message":"...","httpStatus":400,"details":{}},"requestId":"..."}
```

### `POST /v1/query`

```json
{ "strategy": "proposed", "scenario": "q2" }
```
atau kueri terunifikasi langsung:
```json
{ "strategy": "proposed", "unified": { "from":"customer", "where":{...}, "select":[...], "orderBy":[...], "limit":100 } }
```
- `strategy` default `proposed`. `native`/`etl` **wajib** memakai `scenario` (400 bila tidak).
- Respons `QueryResponse` (types.ts): `data[]` + `meta` (requestId, auditId, strategy, plan, metrics, rowCount, checksum, fieldTypes, scenario).
- `checksum` = `sha256:` atas multiset baris terkanonikalisasi (lihat §9), dihitung assembler.

### `POST /v1/mutate`

```json
{ "idempotencyKey":"w1-run1-0", "actor":"k6", "operations":[
    {"entity":"customer","op":"insert","values":{"customer_id":900001,"name":"...","email":"...","segment":"retail"}},
    {"entity":"order","op":"insert","values":{"order_id":9000001,"customer_id":900001,"total":500000.0,"status":"paid"}},
    {"entity":"order","op":"update","key":{"order_id":9000001},"values":{"status":"shipped"}}
]}
```
Semantik idempotensi: `idempotencyKey` sama + body hash sama + status COMMITTED → **409** replay dengan `data.status="replayed"`; status COMPENSATED/FAILED → boleh dieksekusi ulang (attempt baru). Respons sukses **201** `data.status="committed"`. Kegagalan saga: **503** `{data:{status:"compensated",...}}` setelah kompensasi.

### Plugin HTTP (dipakai `src/app.ts` milik lead — signature dibekukan)

```ts
// src/api/query.ts (A)
export function createQueryPlugin(service: QueryService, metrics: MetricsRegistry): (app: Elysia) => Elysia;
// src/api/catalog.ts (A)
export function createCatalogPlugin(service: QueryService): (app: Elysia) => Elysia;
// src/api/metrics.ts (A)
export function createMetricsPlugin(metrics: MetricsRegistry): (app: Elysia) => Elysia;
// src/api/auth.ts (C)
export function createAuthPlugin(opts: { token: string; disabled: boolean }): (app: Elysia) => Elysia;
// src/api/mutate.ts (C)
export function createMutationPlugin(service: WriteService): (app: Elysia) => Elysia;
// src/api/admin.ts (C)
export function createAdminPlugin(deps: { writeService: WriteService; faults: FaultRegistry; metrics: MetricsRegistry }): (app: Elysia) => Elysia;
```
Tiap plugin mengembalikan instance Elysia (pola `app.use(...)`) dan hanya mendaftarkan route miliknya. `createAuthPlugin` diterapkan **sebelum** route lain dan mengembalikan 403 untuk token salah/absen (kecuali `/v1/health`).

---

## 4. Kueri terunifikasi (AST)

Operator `where`: `eq, ne, gt, gte, lt, lte, in, not_in, like, is_null, is_not_null`; sugar `{field: value}` = eq, `{field: {gt: v}}` = per operator. Atribut selalu `entity.attribute`. Validasi: entitas/atribut ada di katalog; join `on` = satu pasangan ekuivalensi `a.x = b.y`; `select` valid; `orderBy` boleh atribut yang tidak di-`select` (dipakai sortir internal + tie-break LIMIT deterministik); `limit` integer 1..`DV_MAX_LIMIT`; bila `aggregate` ada, `groupBy` wajib dan `select` hanya boleh atribut groupBy atau alias agregat. Tipe agregat: `sum->decimal`, `avg->decimal`, `count->int`, `min/max->tipe field`.

`fieldTypes` pada meta dihitung: atribut select → tipe katalog; alias agregat → aturan di atas. Harness memverifikasi `meta.fieldTypes == scenario.expected.fields`.

---

## 5. Lima strategi eksekusi

| Kode | Perilaku |
|---|---|
| `native` | Jalur khusus benchmark: `scenario.nativePlan` (SQL/pipeline native per sumber + merge client-side teroptimalkan manual). Bukan decomposer. |
| `etl` | `scenario.etl.sql` dieksekusi native di PostgreSQL `dv_etl.*` (materialisasi). |
| `no_pushdown` | Dekomposisi aktif tetapi **tanpa predicate & limit pushdown**: subkueri memindai seluruh relasi dan mengambil seluruh kolom yang dirujuk kueri (proyeksi minimum tetap didorong agar transfer terukur dan mediator tidak OOM pada SF1 — didokumentasikan sebagai deviasi kecil); filter/join/agg/sort/limit dikerjakan mediator. Redis lookup tetap (satu-satunya cara akses Redis). |
| `nested_loop` | Pushdown penuh (predicate/projection/limit, join satu sumber), join lintas sumber = **nested loop**. |
| `proposed` | Pushdown penuh + **in-memory hash join** build/probe + normalisasi kunci. |

Aturan pushdown: predikat didorong hanya bila semua atributnya satu sumber dan operator didukung `capabilities`; join didorong bila kedua sisi satu sumber (`canSameSourceJoin`); `Sort`/`Limit` didorong hanya bila tidak ada join/agregasi lintas sumber (aman: `limit` hanya didorong ke subkueri bila tidak ada join lintas sumber/agregat). Proyeksi: selalu pushdown atribut minimum yang dibutuhkan (select + kunci join + filter + orderBy).

---

## 6. Katalog GAV (`catalog/gav.catalog.json`)

Distribusi entitas sesuai Bab 3 §3.7.2: **PG** = `customer` inti + `orders` inti; **MySQL** = `lineitem, part, partsupp, supplier, nation, region`; **MongoDB** = `customer_ext` (email, segment) + `order_ext` (status, history); **Redis** = `customer:{customer_id}:profile` (hash: tier, channel, loyalty_score) dan `product:{part_id}:stock` (hash: stock, warehouse) — **bind lookup**, bukan sumber scan.

Atribut Redis wajib `bindKey` (atribut entitas yang nilainya mengisi slot kunci) dan hanya boleh dipakai bila bindKey ada di rencana kueri (join/proyeksi). Bila tidak → 422.

**Kunci join direplikasi** (multi-source pada satu atribut) sesuai Bab 3 §3.7.2: `customer.customer_id` di PG `customer.c_custkey` + Mongo `customer_ext.customer_id`; `order.order_id` di PG `orders.o_orderkey` + Mongo `order_ext.order_id`; `order.customer_id` di PG `orders.o_custkey` + Mongo `order_ext.customer_id`. Ini memungkinkan *join pushdown satu sumber* (mis. `order_ext ⋈ customer_ext` via `$lookup`) dan *hash join* mediator pada atribut global yang sama nilainya.

Sintetis overlay deterministik (dibuat oleh workstream D, lihat `scripts/datasets/README`): `customer_ext.segment` ∈ {retail, wholesale, enterprise, public} berbobot; `order_ext.status` = pemetaan 1:1 dari `o_orderstatus` {O→paid, F→shipped, P→pending}; profil & stok **full coverage** (semua customer/part punya dokumen) agar join oracle konsisten.

---

## 7. Hash join & nested loop (mediator)

- **Build/probe**: build = relasi estimasi kardinalitas lebih kecil (pakai `rows.length`), probe = lainnya; hash key = normalisasi (`normalizeKey`): integer string→number, decimal→rounded 5dp, date→ISO, string case dipertahankan untuk kunci; `null` **tidak** match (semantik SQL); kunci gabungan = `JSON.stringify([k1,k2])`.
- **Inner join** default; `left` didukung (baris kanan null) — dipakai bila perlu.
- **Nested loop**: bandingkan semua pasangan dengan predikat ekuivalensi; ukur jumlah perbandingan ke `metrics.recordJoin("nested_loop",...)`.
- Multi-join: urutan join sesuai `join[]` (kiri→kanan); join per-entitas dijalankan sebelum join antar-entitas.
- Redis bind lookup: kumpulkan kunci unik (maks 1 batch) → `MGET`/pipeline HMGET per kunci → tempelkan atribut ke baris (key tidak ditemukan → `null`).

---

## 8. Saga / outbox / idempotensi / audit (bun:sqlite WAL, `DV_SQLITE_PATH`)

Skema tabel (Tabel 3.5 metodologi):
```sql
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('IN_PROGRESS','COMMITTED','COMPENSATED','FAILED')),
  attempts INTEGER NOT NULL DEFAULT 1, response_json TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY, aggregate TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('PENDING','COMMITTED','COMPENSATED','FAILED')),
  retry_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_logs (
  log_id TEXT PRIMARY KEY, actor TEXT NOT NULL, operation TEXT NOT NULL, source TEXT NOT NULL,
  before_value TEXT, after_value TEXT, created_at TEXT NOT NULL);
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
```
Alur mutasi: (1) cek idempotensi (BEGIN transaksi SQLite); (2) dekomposisi operasi→langkah per sumber (urut deterministik: postgres, mysql, mongodb, redis); (3) eksekusi berurutan, setiap hasil `before` disimpan sebagai kompensasi; (4) gagal → kompensasi terbalik (LIFO) + outbox COMPENSATED + audit + status COMPENSATED + 503; (5) sukses → outbox COMMITTED per langkah + audit + status COMMITTED + 201. `POST /v1/admin/outbox/process`: ambil saga PENDING (payload = `MutationRequest` + idempotencyKey), coba jalankan ulang saga penuh secara idempoten (cek status/outbox). W2: fault `mongodb.write` count=1 → Mongo step pertama gagal, PG langkah sebelumnya dikompensasi.
Audit mencatat `before_value`/`after_value` per langkah + operasi validasi/auth saat kueri (ringkas: actor, operation, source, ringkasan request).

---

## 9. Kanonikalisasi & checksum (`src/util/canonical.ts`)

`canonicalizeValue`: int/bigint→trunc, decimal→bulat 5 desimal, date→`YYYY-MM-DD`, timestamp→ISO UTC, json→objek rekursif berkunci urut, string→string, null→null. `canonicalRow` mengurutkan field sesuai urutan `fieldTypes`; `rowsChecksum` = sha256 dari `rows:<n>` + baris kanonik terurut. Dipakai mediator **dan** oracle (harus identik). `hashJson` untuk request hash idempotensi. Builder oracle D **wajib** mengimpor file ini.

---

## 10. Bench & skenario

`benchmarks/scenarios/q1..q4.json` (read) + `w1/w2.json` (write) sudah dibekukan (lead). Field `nativePlan` (S1), `etl` (S2), `expected.fields` (tipe checksum). Oracle ground-truth: `benchmarks/scenarios/<id>.oracle.sql` dieksekusi DuckDB oleh workstream D → `benchmarks/oracles/<sf>.json` (`{sf, generatedAt, scenarios:{q1:{checksum,rowCount}}, ...}`). K6 membandingkan `meta.checksum` mediator dengan checksum oracle.

Batas waktu: subkueri dibatasi `DV_QUERY_TIMEOUT_MS` (default 60000) total request; kegagalan → 503.

---

## 11. Konvensi operasional

- Mediator dijalankan `taskset -c 8-11 bun run src/index.ts` (workstream E: `orchestration/start_mediator.sh`); k6 `taskset -c 15`.
- Jangan mengubah `docker-compose.yml`; jangan `docker compose down`; jangan menghentikan PostgreSQL native (itu tugas user via sudo).
- DBMS stack: 4 kontainer compose project `dv-middleware` (PG 16.16, MySQL 8.4.13, Mongo 7.0.48, Redis 7.4.12), network `dv-net`/`br-dvnet`.
- Uji unit `bun test`; typecheck `bun check` harus lulus sebelum workstream dinyatakan selesai.
- Jangan commit; lead yang melakukan commit per milestone. Jangan menulis ke `chapters/`, `reference/`, atau file milik workstream lain.
