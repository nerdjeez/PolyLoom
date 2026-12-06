# dv-middleware — Status Setup & Runtime

**Status keseluruhan:** ✅ **SETUP SELESAI & TERVERIFIKASI** — Wave 2 **6/6 kriteria LULUS**, terakhir diverifikasi **2026-11-29 05:40 WIB**.
**Snapshot dokumen ini:** **2026-11-30 21:45 WIB** (folder proyek sudah direlokasi ke `~/test-LateX/experiments`; stack lama di-`down` saat migrasi; status runtime terakhir 21:31 WIB).
**Host:** `faziz-Katana-GF66-12UCK` · Linux Mint 22.2 · kernel `6.14.0-35-generic` · Intel **i7-12650H** (6 P-core + 4 E-core / 16 thread) · RAM 16 GB (15 GiB usable) · Lexar SSD NM620 **1 TB**.

---

## 1. Status runtime saat ini (snapshot 2026-11-30 21:45 WIB)

| Komponen | State sekarang | Catatan |
|---|---|---|
| 4 kontainer DBMS (`dv-postgres`, `dv-mysql`, `dv-mongo`, `dv-redis`) | **dihapus** (`docker compose down` saat migrasi; DB kosong) | Akan dibuat ulang oleh `docker compose up -d` |
| PostgreSQL native | **`active`** dan **`enabled`**, listen `127.0.0.1:5432` | Auto-start saat boot → **bentrok** dengan port 5432 milik compose sampai di-stop |
| Port 3306 / 27017 / 6379 | bebas | — |
| Network `dv-net` (bridge `br-dvnet`, subnet `172.19.0.0/16`) | **dihapus** (ikut `docker compose down`) | Dibuat ulang otomatis oleh `docker compose up -d` |
| `tc qdisc` pada `br-dvnet` | interface belum ada | netem **OFF**; dibuat ulang saat stack start |
| Middleware Bun / k6 | tidak berjalan | mediator belum diimplementasikan; k6 belum dijalankan |

> **Artinya:** konfigurasi sudah terverifikasi dan lengkap, tetapi environment **belum siap langsung benchmark** — harus dijalankan ulang dulu dengan runbook §2. Setelah migrasi 2026-11-30 21:41, stack lama dibongkar (data DB kosong) dan akan dibuat ulang oleh `docker compose up -d`.

---

## 2. Runbook mengaktifkan kembali (±30 detik)

```bash
# 1) bebaskan port 5432 dari PostgreSQL native (data native TIDAK dihapus)
sudo systemctl stop postgresql

# 2) nyalakan 4 DBMS
cd ~/dv-middleware
docker compose up -d

# 3) verifikasi terpadu 6 kriteria (harus PASS=6 FAIL=0)
bash ~/dv-middleware/orchestration/wave2_verify.sh
```

- Harapan: 4/4 kontainer `Up (healthy)` dalam ±10 detik; 6/6 kriteria PASS.
- **Stop tanpa kehilangan data:** gunakan `docker compose stop` (bukan `down`). Compose belum memakai named volume, jadi `down` akan menghapus writable layer DB beserta data yang sudah di-load.
- `orchestration/wave0_host.sh` **idempoten** — hanya perlu dijalankan ulang jika host di-reinstal/dependensi hilang (apt, k6, Bun, DuckDB, symlink, deps).

---

## 3. Hasil setup terakhir (terverifikasi)

**Wave 0 — Host prep** (dijalankan user via `orchestration/wave0_host.sh`, selesai 2026-11-29 05:38 WIB):
- apt batch: `curl unzip gnupg ca-certificates iproute2 sysstat jq`; **k6 v2.4.0** (repo resmi Grafana).
- PostgreSQL native di-stop (cluster 16/main 5433 & 18/main 5432 down, data utuh); port 5432/3306/27017/6379 bebas.
- **Bun 1.4.5** (`~/.bun`), **DuckDB CLI v2.0.1** (`~/.duckdb` + PATH `~/.bashrc`), deps Bun: `elysia zod pg mysql2 mongodb ioredis` + `@types/pg` (66 paket, `node_modules` 115 MB).
- Extension DuckDB `tpch` ter-cache di `~/.duckdb/extensions/v2.0.1/linux_amd64/`.

**Wave 1 — 3 sub-agent paralel** (2026-11-29 05:39):
- **1A `infra-db-agent`** → `docker-compose.yml`; `docker compose up -d`; 4/4 `Up (healthy)` ±10 detik; network `dv-net`/`br-dvnet`; cpuset & limit terverifikasi nyata (HostConfig + cgroup v2); tanpa warning kernel/cgroup.
- **1B `runtime-bun-agent`** → `scripts/verify-db.ts` (sesuai spesifikasi); deps terverifikasi; `bun build` + `bun check` lulus.
- **1C `bench-data-agent`** → TPC-H SF0.01: **8 CSV / 86.805 baris data** (+ `schema.sql`, `load.sql`); `scripts/netem.sh` & `scripts/env-info.sh` byte-exact & executable.

**Wave 2 — verifikasi terpadu** (2026-11-29 05:40 WIB, `orchestration/wave2_verify.sh`):

| # | Kriteria | Hasil |
|---|---|---|
| 1 | `bun --version`, `k6 version`, `duckdb --version`, `docker compose version` | ✅ bun 1.4.5 · k6 v2.4.0 · duckdb v2.0.1 · compose v5.7.1 |
| 2 | `docker compose ps` → 4× Up (healthy) | ✅ `dv-postgres`, `dv-mysql`, `dv-mongo`, `dv-redis` |
| 3 | `docker stats --no-stream` → LIMIT tepat | ✅ 2GiB, 2GiB, 2GiB, 1GiB (byte: 2147483648/2147483648/2147483648/1073741824) |
| 4 | `ip link show br-dvnet` | ✅ `state UP`, MTU 1500 (saat kontainer jalan) |
| 5 | `bun run scripts/verify-db.ts` → 4 DBMS `[OK]`, exit 0 | ✅ PG 17.0 ms · MySQL 14.3 ms · MongoDB 26.5 ms · Redis 5.5 ms |
| 6 | `ls datasets/tpch_sf001/*.csv` | ✅ 8 CSV (lineitem 60.175; orders 15.000; customer 1.500; part 2.000; partsupp 8.000; supplier 100; nation 25; region 5 baris data) |

---

## 4. Versi terkunci & digest (bukti reproduksibilitas)

| Komponen | Versi / tag | Digest / bukti |
|---|---|---|
| Docker Engine | **29.9.3** | `docker version` |
| Docker Compose | **v5.7.1** | `docker compose version` |
| PostgreSQL | `postgres:16-alpine` → server **16.16** | `postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` |
| MySQL | `mysql:8.4` → server **8.4.13** | `mysql@sha256:8c233bad33d520a7aae1c1e619c3a9775f4a1ba2d463d692fada04ec7f40be00` |
| MongoDB | `mongo:7.0` → server **7.0.48** | `mongo@sha256:41e8195b2791692695e1dc9bd21cd51d0a3af05fff8ace9304a5c1acf94f1ae1` |
| Redis | `redis:7-alpine` → server **7.4.12** | `redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe` |
| Bun / ElysiaJS / bun:sqlite | **1.4.5** / **1.4.32** / built-in | `bun --version`; `node_modules` |
| k6 | **v2.4.0** (commit dd9395906d, go1.26.11) | `/usr/bin/k6` |
| DuckDB | **v2.0.1** (Cyanoptera) | `~/.duckdb/cli/latest/duckdb` |
| iproute2 (`ip`/`tc`) | **6.1.0** | `tc -V` |
| Python (analisis) | 3.12.3 — **pandas/scipy/matplotlib belum terpasang** | — |

---

## 5. Artefak & lokasi (satu folder proyek)

- `~/dv-middleware` → symlink ke `/home/faziz/test-LateX/experiments`.
- **Semua artefak kini berada dalam satu folder** `dv-middleware/`:

```text
dv-middleware/
├── docker-compose.yml        # 4 DBMS (project name: dv-middleware)
├── src/                      # mediator (masih stub)
├── benchmarks/               # skrip k6 (masih kosong)
├── scripts/                  # cpu-map.env, verify-db.ts, netem.sh, env-info.sh
├── datasets/tpch_sf001/      # TPC-H SF0.01 (8 CSV + schema.sql/load.sql)
├── orchestration/            # wave0_host.sh (prep host), wave2_verify.sh (6 kriteria)
├── docs/                     # SETUP_STATUS.md (dokumen ini)
├── package.json + bun.lock   # deps Bun
└── node_modules/             # terpasang (115 MB)
```

- ✅ **Relokasi selesai:** folder proyek sudah dipindah ke `~/test-LateX/experiments/` (2026-11-30 21:41 WIB); `~/dv-middleware` sekarang berupa symlink ke folder tersebut.

---

## 6. CPU_MAP aktual (`lscpu -e=CPU,CORE,MAXMHZ`, 6 P-core + 4 E-core / 16 thread)

| Service | CPU (cpuset) | Core | Keterangan |
|---|---|---|---|
| PostgreSQL | `0-3` | core 0–1 | 2 P-core / 4 thread |
| MySQL | `4-7` | core 2–3 | 2 P-core / 4 thread |
| Bun (middleware) | `8-11` | core 4–5 | 2 P-core / 4 thread (`taskset`, belum dijalankan) |
| MongoDB | `12,13` | core 6–7 | 2 E-core / 2 thread |
| Redis | `14` | core 8 | 1 E-core |
| k6 (load gen) | `15` | core 9 | 1 E-core (`taskset`, belum dijalankan) |

Detail: `dv-middleware/scripts/cpu-map.env`.

---

## 7. Output `./scripts/env-info.sh`

```text
=== Benchmark Execution Commands ===
Middleware (Bun) : taskset -c 8-11 bun run src/index.ts
Load Gen (k6)    : taskset -c 15 k6 run benchmarks/script.js
Netem LAN (4ms)  : ./scripts/netem.sh on 2ms 1gbit
Netem Off        : ./scripts/netem.sh off
Cold Cache Reset : sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
Disable Swap     : sudo swapoff -a   # aktifkan kembali: sudo swapon -a
```

---

## 8. Catatan operasional & deviasi

- **Isolasi memori/CPU:** `mem_limit = memswap_limit` (cgroup v2) nyata untuk semua kontainer; total cap stack **7 GiB** (PG 2, MySQL 2, Mongo 2, Redis 1) dari host 15 GiB. Tidak ada warning swap-limit/cgroup.
- **Swap host** 8 GiB masih aktif; bila protokol pengukuran mensyaratkan "tanpa swap", jalankan `sudo swapoff -a` saat run dan catat.
- **Netem belum pernah diaktifkan** (baseline `noqueue`). Catatan metodologis: `tc netem` pada `br-dvnet` hanya memengaruhi trafik yang melewati bridge; mediator (proses host) sebaiknya konek ke **IP container** (`172.19.0.x`) untuk profil netem, bukan lewat published port `127.0.0.1` (docker-proxy bisa melewati bridge).
- **k6 belum pernah dijalankan**; skrip k6/runner matriks belum ada.
- **Mediator belum diimplementasikan** (baru dependensi + stub).
- **Deviasi minor:** healthcheck MongoDB memakai guard `| grep -q 1`; nilai spec lain (port/kredensial/RAM/cpuset/flags) tidak berubah.
- **Peringatan kernel/cgroup:** tidak ada (swap-limit & cpuset didukung penuh).
- **Sandbox DSH:** `sudo` tidak tersedia dari sesi agent (`no_new_privs` + tanpa TTY password) → langkah root (stop PostgreSQL native, `drop_caches`, `netem`, `swapoff`) harus dijalankan user di terminal; `orchestration/wave0_host.sh` sudah dirancang untuk itu.

---

## 9. Pekerjaan lanjutan (belum termasuk setup ini)

Diidentifikasi dari audit read-only 2026-11-30 terhadap naskah skripsi `~/test-LateX` (§3.9.2, Tabel `tab:lingkungan-perangkat-lunak`):
- Implementasi mediator (ElysiaJS REST, 4 wrapper, katalog GAV, AST/dekomposer, pushdown, hash join/nested-loop, 5 level strategi, saga/outbox/idempotency/audit).
- Dataset: TPC-H SF0.1/0.5–1, Northwind, koleksi JSON sintetis + loader ke 4 DBMS sesuai distribusi GAV.
- Harness: skrip k6 Q1–Q4/W1–W2 + runner protokol (5 warm-up dibuang, 10–30 iterasi acak, cold/warm cache, dua profil jaringan) + skema log JSONL.
- Pipeline hasil → statistik (p50/p95/CI95, Wilcoxon/Mann-Whitney/Kruskal-Wallis) → tabel/gambar LaTeX.
- ✅ Repositori artefak kanonik: `~/test-LateX/experiments/` (repo paper sudah `git init` + commit baseline); digest/lock ada di §4.

---

## 10. Riwayat singkat

| Waktu (WIB) | Peristiwa |
|---|---|
| 2026-11-28 22:54 | Sesi dimulai; preflight host; ditemukan sandbox DSH memblokir `sudo` (no_new_privs) & butuh password |
| 2026-11-28 23:03 | `wave0_host.sh` disiapkan; user memilih menjalankannya manual |
| 2026-11-29 05:38 | **Wave 0 selesai** (user menjalankan script sudo) |
| 2026-11-29 05:39 | **Wave 1 selesai** — 1A/1B/1C paralel |
| 2026-11-29 05:40 | **Wave 2 selesai** — 6/6 PASS |
| 2026-11-30 ±18:47 | Host reboot; 4 kontainer `Exited (0)`, PostgreSQL native auto-start |
| 2026-11-30 21:31 | Snapshot status runtime; audit read-only vs paper §3.9.2 (tanpa perubahan file) |
| 2026-11-30 21:35 | **Tidy-up**: root `default-workspace` dibersihkan; semua file pendukung dipindah ke `dv-middleware/{orchestration,docs}`; runbook & dokumen ini disinkronkan; `name: dv-middleware` ditambahkan ke compose |
| 2026-11-30 21:41 | **Relokasi**: folder proyek dipindah ke `~/test-LateX/experiments/`; `~/dv-middleware` symlink diperbarui; stack lama di-`down` (DB kosong); repo paper di-`git init` + commit baseline `19908a0` |
| 2026-11-30 21:42 | **Cleanup**: `default-workspace` dikosongkan (tinggal `README.md` penunjuk); script migrasi dihapus |
