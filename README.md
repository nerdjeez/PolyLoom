# dv-middleware

Middleware *data virtualization* ringan berbasis arsitektur *wrapper–mediator* untuk integrasi dan pertukaran data dua arah lintas sistem basis data relasional (PostgreSQL, MySQL) dan NoSQL (MongoDB, Redis).

Repositori ini merupakan artefak implementasi dan lingkungan *benchmark* dari skripsi **"Pengembangan Arsitektur Middleware Berbasis Data Virtualization untuk Integrasi dan Pertukaran Data Lintas Sistem Basis Data Relasional dan NoSQL"** (M. Alfarizi Aziz, Program Studi Teknik Informatika, Universitas Sriwijaya).

## Ringkasan Arsitektur

Seluruh komponen mediator dan keempat *wrapper* dijalankan dalam satu proses **Bun** dengan lapisan REST API **ElysiaJS** tanpa ketergantungan pada klaster eksternal maupun *message broker*:

- **Katalog GAV Berversi (`catalog/gav.catalog.json`)**: Memetakan 8 entitas, 55 atribut, dan 8 relasi lintas 4 DBMS.
- **Pemrosesan Kueri & Optimasi**: Parser/validator AST (`zod`), dekomposer kueri, *predicate/projection/limit pushdown*, *in-memory hash join* lintas sumber, serta *batch key-value bind lookup* untuk Redis.
- **Pertukaran Dua Arah**: Pola Saga dengan kompensasi LIFO, *idempotency key*, *local transactional outbox* berbasis `bun:sqlite` (mode WAL), autentikasi *bearer token*, dan *audit log*.
- **Lima Strategi Evaluasi**: `native` (S1), `etl` (S2), `no_pushdown` (S3), `nested_loop` (S4), dan `proposed` (S5).

## Struktur Repositori

Berkas artefak besar (`node_modules/`, `.env`, `datasets/tpch_sf*/`, `results/`, `.data/`) diabaikan melalui `.gitignore` dan dibangkitkan ulang melalui skrip yang tersedia.

```text
dv-middleware/
├── catalog/                  # Katalog GAV deklaratif berversi (gav.catalog.json)
├── src/
│   ├── api/                  # Plugin REST ElysiaJS (query, mutate, catalog, admin, auth)
│   ├── bench/                # Eksekutor baseline native dan ETL
│   ├── catalog/              # Loader dan validator katalog GAV
│   ├── contracts/            # Tipe domain, AST, dan antarmuka modul
│   ├── exec/                 # Hash join, nested loop join, agregasi, bind lookup
│   ├── mediator/             # Parser, validator, dekomposer, pushdown, koordinator
│   ├── runtime/              # Registri metrik dan fault injection
│   ├── store/                # Penyimpanan lokal bun:sqlite (idempotency, outbox, audit)
│   ├── util/                 # Kanonikalisasi hasil dan checksum SHA-256
│   └── wrappers/             # Wrapper PostgreSQL, MySQL, MongoDB, dan Redis
├── benchmarks/               # Definisi skenario (Q1–Q4, W1–W2), skrip k6, dan kontrak oracle
├── scripts/
│   ├── datasets/             # Pipeline generate TPC-H + overlay sintetis, load, ETL, oracle
│   ├── harness/              # Eksekutor benchmark, statistik non-parametrik, dan laporan
│   ├── cpu-map.env           # Pemetaan CPU pinning eksklusif (cpuset/taskset)
│   └── verify-e2e.ts         # Verifikasi end-to-end (baca, tulis Saga, kontrol akses)
├── orchestration/            # Skrip infrastruktur, start/stop mediator, netem, dan matriks
├── docs/                     # Dokumentasi status setup dan ringkasan evaluasi
└── docker-compose.yml        # Orkestrasi 4 kontainer DBMS terisolasi cgroups v2
```

## Prasyarat

Lingkungan uji utama menggunakan Linux (kernel 6.14, RAM 16 GB) dengan perangkat lunak berikut:

- **Docker Engine** & **Docker Compose** (v5.7+)
- **Bun** (v1.4.5+)
- **DuckDB CLI** (v2.0.1+, untuk pembangkitan TPC-H dan *ground-truth oracle*)
- **k6** (v2.4.0+, untuk *load testing*)
- **iproute2** (`tc netem`, opsional untuk simulasi latensi jaringan)

## Memulai Cepat (*Clean Clone*)

### 1. Instalasi Dependensi & Konfigurasi

```bash
git clone <url-repositori> dv-middleware
cd dv-middleware
bun install
```

Siapkan berkas `.env` sesuai konfigurasi koneksi 4 DBMS dan token autentikasi pada `src/config.ts`.

### 2. Menyalakan Infrastruktur Basis Data

Jika host memiliki layanan PostgreSQL *native* yang menggunakan port `5432`, hentikan sementara terlebih dahulu:

```bash
sudo systemctl stop postgresql
docker compose up -d
bash orchestration/wave2_verify.sh
```

Pastikan verifikasi infrastruktur menghasilkan `PASS=6 FAIL=0`.

> **Penting:** Gunakan `docker compose stop` saat menghentikan kontainer agar data tidak hilang. Jangan gunakan `docker compose down` karena kontainer tidak menggunakan *named volume*.

### 3. Membangkitkan Dataset, ETL, dan Oracle

Contoh pemuatan skala fungsional (`SF 0.01`, ganti nilai `--sf` ke `0.1`, `0.5`, atau `1` sesuai kebutuhan):

```bash
bun run scripts/datasets/generate.ts --sf 0.01
bun run scripts/datasets/build-oracle.ts --sf 0.01
bun run scripts/datasets/load-all.ts --sf 0.01
bun run scripts/datasets/load-etl.ts --sf 0.01
```

### 4. Menjalankan Middleware & Verifikasi

```bash
# Menyalakan mediator (profil localhost, port 8787)
DV_PROFILE=localhost bash orchestration/start_mediator.sh start
curl -sf http://127.0.0.1:8787/v1/health

# Typecheck, unit test, dan verifikasi end-to-end
bun check
bun test
bun run scripts/verify-e2e.ts
```

## Menjalankan Benchmark

```bash
# Contoh menjalankan matriks pada profil localhost
DV_PROFILE=localhost bash orchestration/run_matrix.sh

# Mengaktifkan/mematikan simulasi jaringan tc netem (2 ms / 1 Gbps pada br-dvnet)
sudo bash orchestration/sudo_netem.sh on
sudo bash orchestration/sudo_netem.sh off
```

Pastikan `sudo_netem.sh off` dijalankan kembali setelah pengujian profil *netem* selesai.

## Alokasi CPU & Memori

Setiap komponen diisolasi pada core CPU eksklusif (`scripts/cpu-map.env`) dan batas memori keras `cgroups v2` tanpa *swap* (`mem_limit = memswap_limit`):

| Komponen | CPU (`cpuset`/`taskset`) | Batas RAM | Tuning Internal |
| :--- | :--- | :--- | :--- |
| PostgreSQL (`dv-postgres`) | `0-3` | 2 GiB | `shared_buffers=1GB`, `work_mem=32MB` |
| MySQL (`dv-mysql`) | `4-7` | 2 GiB | `innodb_buffer_pool_size=1G` |
| Mediator Bun (`dv-middleware`) | `8-11` | Host | *In-memory hash join* + SQLite WAL |
| MongoDB (`dv-mongo`) | `12,13` | 2 GiB | `wiredTigerCacheSizeGB=1` |
| Redis (`dv-redis`) | `14` | 1 GiB | `maxmemory=768mb`, `noeviction` |
| Load Generator (`k6`) | `15` | Ringan | Eksekusi skenario Q1–Q4 & W1–W2 |

## Menghentikan Layanan

```bash
sudo bash orchestration/sudo_netem.sh off
bash orchestration/start_mediator.sh stop
docker compose stop
```