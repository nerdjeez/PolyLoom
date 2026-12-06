# P1 — Rencana & Status Implementasi

**Mulai:** 2026-11-30 22:00 WIB · **Acuan:** `docs/P1_CONTRACT.md` (kontrak beku) + Bab 3 §3.9.2–3.9.3.
**Prinsip:** tidak mengubah spesifikasi environment (CPU_MAP/RAM/versi image), tidak mengedit `chapters/`, commit per milestone hanya untuk `experiments/`.

## Keputusan user (2026-11-30)

1. Scope: implementasi penuh + pilot SF0.01/0.1 warm (profil localhost); matriks penuh via runbook.
2. Q2: ambang dikalibrasi `order.total > 300000` (≈P96,5; 3,5% baris) — literal 1.000.000 = 0 baris di semua SF.
3. Profil netem: mediator→DBMS via IP container (`172.19.0.x`) saat profil netem; k6→mediator tetap localhost.
4. ETL ke tabel PG `dv_etl.*`; Redis = bind lookup profil/stok.
5. Sudo (stop PG native, netem, drop_caches) dijalankan user dari terminal.

## Milestone

| ID | Deliverable | Acceptance | Status |
|---|---|---|---|
| P1.0 | Verifikasi stack 4 healthy + `wave2_verify.sh` 6/6 | PASS=6 FAIL=0 | ⏳ menunggu user `sudo systemctl stop postgresql` (PG native masih memegang 5432) |
| P1.1 | Kontrak tipe/modul, katalog GAV, skenario Q1–Q4/W1–W2, config, kanonikalisasi, skenario oracle | `bun check` lulus | ✅ selesai (commit `9a09062`) |
| P1.2a | Mediator core (parser/dekomposer/pushdown/coordinator/join/assembler/5 strategi + app) | unit test + typecheck | 🔄 subagent `core` |
| P1.2b | 4 wrapper + capability + translasi dialek | unit test + typecheck | 🔄 subagent `wrappers` |
| P1.2c | Saga/idempotensi/outbox/audit/fault injection | unit test + typecheck + E2E W2 | 🔄 subagent `writestore` |
| P1.3 | Dataset pipeline SF0.01–1, Northwind, JSON sintetis, loader 4 DBMS sesuai GAV, checksum, oracle, ETL | counts/checksum cocok, oracle ter-generate | 🔄 subagent `datasets` |
| P1.4 | Harness k6 + runner matriks + JSONL + summarizer + script sudo | smoke tiap skenario, dry-run JSONL lengkap | 🔄 subagent `harness` |
| P1.5 | Integrasi E2E, pilot SF0.01/0.1 warm localhost, docs, commit | correctness 100% vs oracle, p50/p95 tersaji | ⬜ |

## Catatan deviasi (dokumentasi wajib di skripsi)

- **Ambang Q2** `total > 300000` menggantikan literal 1.000.000 (data TPC-H: maks 555.285 di SF1, distribusi harga tidak berubah antar-SF).
- **Q4 grouping** `segment × priority` (bukan hanya `segment`) agar `LIMIT 10` bermakna (≥20 grup).
- **Netem arah**: root qdisc `br-dvnet` hanya menimpa egress host→container; respons container→host tidak tertunda. Dicatat sebagai batasan validitas.
- **W1/W2** hanya menyentuh PostgreSQL + MongoDB (Redis tidak ditulis), sesuai Tabel 3.2.
- **Skema TPC-H**: kolom non-key dibuat nullable oleh loader untuk mendukung tulis; tipe & nama kolom tetap.
- **k6 v2.4.0** versi lingkungan terkunci (bukan rilis k6 standar) — harness disesuaikan & diuji.

## Runbook singkat

```bash
# 1) user (terminal, sudo):
sudo systemctl stop postgresql
cd ~/dv-middleware && docker compose up -d
bash orchestration/wave2_verify.sh          # harus PASS=6 FAIL=0

# 2) dataset (setelah stack sehat):
bash scripts/datasets/generate_tpch.sh 0.01 0.1 0.5 1
bun run scripts/datasets/load_all.ts --sf 0.01
bun run scripts/datasets/build_oracles.ts --sf 0.01

# 3) mediator + smoke:
bash orchestration/start_mediator.sh
bun run scripts/harness/smoke.ts

# 4) pilot:
bash orchestration/run_matrix.sh --scales 0.01,0.1 --profile localhost

# 5) matriks penuh (user, langkah sudo):
bash orchestration/sudo_netem.sh on 2ms 1gbit
bash orchestration/run_matrix.sh --scales all --profile netem
bash orchestration/sudo_netem.sh off
```

## Tahap A — Dataset, Loader 4 DBMS, ETL & Oracle (2026-11-30 malam)

Status: ✅ **selesai** — `wave2_verify.sh` PASS=6/6; generator TPC-H SF0.01/0.1 + overlay sintetis;
loader 4 DBMS + `dv_etl` untuk SF0.01 (semua row count cocok 100%); oracle DuckDB SF0.01 & SF0.1.

| Artefak | Keterangan |
|---|---|
| `scripts/datasets/lib.ts` | shared helper (path SF, CSV streaming, hash FNV-1a, manifest sha256, view/runner DuckDB) |
| `scripts/datasets/generate.ts` | DuckDB `tpch` → 8 CSV + schema/load/stats/manifest; overlay sintetis deterministik |
| `scripts/datasets/load-all.ts` | PG `COPY` streaming, MySQL batch 2.000, Mongo `insertMany` 3.000, Redis pipeline HSET |
| `scripts/datasets/load-etl.ts` | staging COPY + materialisasi `dv_etl.{customer,order,lineitem}_flat` |
| `scripts/datasets/build-oracle.ts` | DuckDB ground truth → `benchmarks/oracles/<sf>.json` (checksum sha256) |

Perintah: lihat laporan Tahap A pada commit `feat(p1-a)`; matriks SF0.5/1 cukup
`generate.ts --sf 0.5|1` (belum dijalankan agar hemat disk).
