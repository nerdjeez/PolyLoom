# dv-middleware — Benchmark Environment (Artefak Skripsi)

Environment benchmark *single-node* terisolasi untuk skripsi **"Pengembangan Arsitektur Middleware Berbasis Data Virtualization untuk Integrasi dan Pertukaran Data Lintas Sistem Basis Data Relasional dan NoSQL"** (M. Alfarizi Aziz, Teknik Informatika UNSRI).

Lingkungan ini mencakup 4 DBMS (PostgreSQL, MySQL, MongoDB, Redis) + runtime Bun/ElysiaJS, generator data TPC-H (DuckDB), load generator k6, dan utilitas netem — sesuai Bab 3 (metodologi) pada naskah `~/test-LateX`.

## Struktur

```text
dv-middleware/
├── docker-compose.yml        # 4 DBMS; project name: dv-middleware
├── src/                      # mediator ElysiaJS (masih stub)
├── benchmarks/               # skrip k6 Q1–Q4 / W1–W2 (masih kosong)
├── scripts/
│   ├── cpu-map.env           # CPU_MAP eksklusif (cpuset)
│   ├── verify-db.ts          # konektivitas 4 DBMS
│   ├── netem.sh              # tc netem pada br-dvnet
│   └── env-info.sh           # ringkasan perintah benchmark (taskset, netem)
├── datasets/tpch_sf001/      # TPC-H SF0.01 (8 CSV + schema.sql + load.sql)
├── orchestration/
│   ├── wave0_host.sh         # prep host (apt, k6, Bun, DuckDB, symlink) — idempoten
│   └── wave2_verify.sh       # verifikasi terpadu 6 kriteria
├── docs/SETUP_STATUS.md      # status setup + runtime + runbook + versi/digest
├── package.json / bun.lock   # dependensi Bun
└── node_modules/
```

## Cepat mulai

```bash
# 1) bebaskan port 5432 dari PostgreSQL native (data native tidak dihapus)
sudo systemctl stop postgresql

# 2) nyalakan stack
cd ~/dv-middleware
docker compose up -d

# 3) verifikasi 6 kriteria (harus PASS=6 FAIL=0)
bash ~/dv-middleware/orchestration/wave2_verify.sh
```

Hentikan **tanpa kehilangan data**: `docker compose stop` (bukan `down` — belum ada named volume).

## CPU_MAP

| Service | cpuset |
|---|---|
| PostgreSQL | `0-3` |
| MySQL | `4-7` |
| Bun (middleware) | `8-11` (taskset) |
| MongoDB | `12,13` |
| Redis | `14` |
| k6 | `15` (taskset) |

Detail: `scripts/cpu-map.env` · Status & versi terkunci: `docs/SETUP_STATUS.md`.

## Catatan

- Folder ini semula berada di *default workspace* DSH; sudah dirapikan menjadi satu folder proyek.
- ✅ Sudah direlokasi ke repo paper: `~/test-LateX/experiments/` (2026-11-30 21:50 WIB); `~/dv-middleware` tetap symlink ke folder ini.
- Langkah yang butuh root (stop PostgreSQL native, `drop_caches`, `netem`, `swapoff`) dijalankan dari terminal user, bukan dari sesi agent (sandbox).
