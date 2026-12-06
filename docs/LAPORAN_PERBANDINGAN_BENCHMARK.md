# Laporan Perbandingan Hasil Benchmark `dv-middleware`

> **Snapshot:** 1 Des 2026, 12.14 WIB · **Repo HEAD:** `0e506fa` · **Sumber:** `results/run-*/summary/summary.json`
> **Total run aktif:** **13** (2 smoke, 11 pilot) — **10 valid** + **3 invalid** · **5 run diarsipkan** (tidak dianalisis, §11.4).
> **Guard jaringan:** semua 13 run: label `network` == profil mediator aktual · **Peringatan metodologis:** tidak ada.
> **State DB saat laporan dibuat:** menurut `datasets/manifests/active_sf.txt`: **SF 1** (row count live TIDAK diverifikasi generator — lihat guard data-state di `orchestration/run_matrix.sh`).

---

## 0. Ringkasan Eksekutif

Laporan ini membandingkan **run benchmark aktif** di `results/` (13 run: 2 smoke, 11 pilot).
Run di `results/_archive_invalid/` (5 run) **tidak dianalisis** — lihat §11.4.
Setiap run menyimpan: `meta.json` (provenans), `raw.jsonl` (satu baris per iterasi terukur), dan `summary/{summary.json,csv,md}` (statistik per sel).
Metrik utama: **p50/p95 latensi**, **speedup** relatif terhadap `no_pushdown`/`nested_loop`, **reduksi transfer** (`rowsScanned`, `bytesTransferred`), **RSS**, serta uji non-parametrik (Mann-Whitney U, Kruskal-Wallis, rank-biserial).
**Validitas:** run hanya dianalisis bila lulus gate correctness **dan** label `meta.network` cocok dengan profil mediator aktual (`meta.mediator.healthSnapshot.profile`) — lihat §1/§2.1/§3.3.

**Temuan kunci (angka dihitung dari run valid):**

- **Q1 — pushdown + hash join (S5 `proposed` vs S3 `no_pushdown`)**: speedup median SF0.01 4.78× dan SF0.1 42.12×.
- **Q2 — pushdown + hash join (S5 `proposed` vs S3 `no_pushdown`)**: speedup median SF0.01 1.05× dan SF0.1 1.14×.
- **Q3 — pushdown + hash join (S5 `proposed` vs S3 `no_pushdown`)**: speedup median SF0.01 3.12× dan SF0.1 3.61×.
- **Q4 — pushdown + hash join (S5 `proposed` vs S3 `no_pushdown`)**: speedup median SF0.01 4.63× dan SF0.1 6.88×.
- **S2 `etl` dominan tercepat pada Q2–Q4 SF0.1** (Q2 1.00 vs `proposed` 587.50 ms · Q3 5.00 vs `proposed` 578.07 ms · Q4 1.00 vs `proposed` 55.80 ms); pada Q1 `etl`/`proposed`/`nested_loop` mendekati overhead tetap (HTTP + audit), sehingga materialisasi fisik sulit dikalahkan untuk beban selektif — nilai mediator terletak pada menghindari materialisasi penuh untuk kueri bervariasi.
- **S1 `native` menjadi batas atas biaya di SF0.1** (Q1 1.00 ms · Q2 9572.00 ms · Q3 9822.00 ms · Q4 71.00 ms): langkah native sekuensial + merge client-side, sedangkan Q1 hanya ≈1.00 ms (pushdown penuh satu sumber) — lihat §4.2/§5.
- **Q2** hanya 1.14× lebih cepat dari `no_pushdown` pada SF0.1 (rentang 1.09–1.19×): biaya didominasi scan/filter Mongo (`order_ext` + `customer_ext`) + transfer, bukan join mediator.
- **Replikasi identik (smoke/0.01/localhost/warm)** p50 antar-run (`run-20261130-180809-smoke-localhost-warm` vs `run-20261130-180956-smoke-localhost-warm`) berbeda hingga **29.25%** (median 6.0%) → replikasi & n yang lebih besar wajib sebelum klaim presisi tinggi.
- **Netem (pilot · SF0.1 · netem · warm · n=20 vs `run-20261130-204704-pilot-localhost-warm`)**: latensi baca `proposed` 1.03× vs localhost (median Q1–Q4); W1 tulis 20.00 vs 7.00 ms (2.86×), staleness 12.00 vs 3.00 ms — delay 2 ms terlihat jelas pada jalur tulis (§4.4).
- **Kurva scale-up SF0.01 → SF1 (`proposed`, localhost, warm)**: Q1 0.71→0.82 ms (×1.15) · Q2 57.66→5939.71 ms (×103.01) · Q3 60.75→6589.67 ms (×108.47) · Q4 7.43→626.90 ms (×84.41); speedup vs `no_pushdown` pada SF1: Q1 406.75× · Q4 7.34× — tabel lengkap §4.2b.
- **Batas skalabilitas baseline (bukti empiris keunggulan `proposed`)**: SF0.5: q2__native, q3__native, q3__nested_loop timeout (HTTP 0); 2 percobaan SF1 dihentikan watchdog RAM (8/22 sel, 16/22 sel) — tetap INVALID/tidak dianalisis (§3.1). Sel gagal/tidak dieksekusi dikecualikan dari statistik — klaim kurva hanya memakai sel valid (§4.2b/§9).
- **Integritas set data:** 5 run diarsipkan: 3× Mismatch SF · 2× Kontaminasi netem — tidak dianalisis (§11.4). Di set aktif: 3 run INVALID, 4 run berperingatan.
- **Guard jaringan otomatis:** semua 13 run: label `network` == profil mediator aktual; run dengan mismatch profil dikeluarkan dari seluruh statistik (definisi validitas §1, deteksi §2.1/§3.3).

---

## 1. Provenans, Konfigurasi & Definisi Validitas

| Aspek | Nilai |
|---|---|
| Commit kode saat run | `0b5f542` (2 run) · `37a12e3` (2 run) · `76c1f66` (4 run) · `0e506fa` (5 run) |
| Host | `faziz-Katana-GF66-12UCK` — Linux, i7-12650H (16 thread), RAM 15 GiB |
| Runtime | Bun 1.4.5 · mediator di `taskset -c 8-11` · k6 v2.4.0 di `taskset -c 15` |
| k6 | `k6 v2.4.0 (commit/dd9395906d, go1.26.11, linux/amd64)` (custom build, output console dibungkus logrus; parser runner menanganinya) |
| Stack DBMS | PostgreSQL 16.16 (`dv_rel` + schema `dv_etl`) · MySQL 8.4.13 · MongoDB 7.0.48 · Redis 7.4.12 — health 4/4, `RestartCount=0`, limit 2/2/2/1 GiB |
| Mediator | ElysiaJS `127.0.0.1:8787`, auth bearer, 5 strategi, 6 skenario; oracle SF0.01/0.1 = `datasets/oracles/sf<key>/*.json` |
| Profil baseline | `localhost` (loopback), cache `warm`/`cold`, network `netem` (2 ms / 1 Gbit via `br-dvnet`) |
| Definisi **VALID** | `parseErrors = 0` **dan** `recordsUsed > 0` **dan** dataset terverifikasi (seluruh checksum record baca yang LULUS == oracle SF yang dideklarasikan run) **dan** seluruh sel rencana (`meta.matrix`) terlaksana **dan** `meta.network` == `meta.mediator.healthSnapshot.profile`, serta salah satu: (i) `correctnessFailRows = 0`, atau (ii) kegagalan **hanya** berupa timeout/HTTP-0/503 tanpa checksum pada sel baseline (lihat baris batas baseline) |
| Definisi **INVALID** | run parsial (berhenti sebelum seluruh sel rencana), ATAU checksum baca tidak cocok oracle SF mana pun / cocok oracle SF lain, ATAU label `network` tidak cocok dengan profil mediator aktual; statistik run tidak dipakai dalam laporan (summary mengecualikannya); hanya metrik tulis yang tetap dicantumkan dengan tanda status |
| Batas baseline (guardrail Tahap D) | Jika sel **baseline** (`native`/`no_pushdown`/`nested_loop`) gagal karena timeout klien (HTTP 0, tanpa checksum) pada SF besar, run **tidak** diinvalidasi: sel tersebut dikecualikan dari statistik dan dicatat sebagai **batas skalabilitas baseline** (bukti empiris keunggulan `proposed`) — lihat §4.2b/§9. Run yang dihentikan watchdog RAM sebelum seluruh sel terlaksana tetap **INVALID/PARSIAL** dan tidak dianalisis statistiknya |
| Guard jaringan (Tahap D) | Setiap run dibandingkan: `meta.network` vs `meta.mediator.healthSnapshot.profile`. Mismatch `localhost` vs `netem` → **KONTAMINASI netem**; mismatch `netem` vs selain netem → **PROFIL NETEM TIDAK AKTIF**; mismatch lain → **TIDAK COCOK**. Profil tidak tercatat → peringatan (tidak dapat diverifikasi). |
| Peringatan metodologis | `cacheMode=cold` dengan `warmup>0` ditandai (warm-up menghangatkan ulang cache sehingga mode cold tidak murni) — tidak menginvalidasi, tetapi dicatat di §2.1. |
| Iterasi (warm-up + terukur) | 2+5 (2 run) · 5+10 (2 run) · 5+20 (4 run) · 3+10 (5 run) |
| Sumber angka | `results/<run_id>/summary/summary.json` (dihitung dari `raw.jsonl` oleh `scripts/harness/summarize.ts`) + diagnosa `raw.jsonl` + `meta.json` (provenans & profil mediator) |

**Definisi strategi** (Tabel 3.2/3.3): S1 `native` (kueri native per sumber + merge client-side), S2 `etl` (materialisasi `dv_etl.*`),
S3 `no_pushdown` (dekomposisi tanpa predicate/limit pushdown), S4 `nested_loop` (pushdown penuh + nested loop), S5 `proposed` (pushdown penuh + hash join in-memory).

---

## 2. Inventaris Run Aktif (semua `run_id`)

Pemindaian hanya dari direktori `results/run-*` **langsung**; `results/_archive_invalid/**` diabaikan sepenuhnya (hanya didaftar di §11.4).
Kolom **Profil mediator** = `meta.mediator.healthSnapshot.profile` (profil aktual mediator saat run); kolom **Status jaringan** = hasil perbandingan otomatis label vs profil.

| Run ID | Mode | SF | Network (label) | Profil mediator | Status jaringan | Cache | Warm+Iter | Kelas | Sel (selesai/rencana) | Records used | Correctness fail | Parse error | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `run-20261130-180809-smoke-localhost-warm` | smoke | 0.01 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 2+5 | historis | 10/10 | 50 | 0 | 0 | ✅ VALID |
| `run-20261130-180956-smoke-localhost-warm` | smoke | 0.01 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 2+5 | historis | 10/10 | 50 | 0 | 0 | ✅ VALID |
| `run-20261130-184806-pilot-localhost-warm` | pilot | 0.01 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 5+10 | historis | 22/22 | 220 | 0 | 0 | ✅ VALID |
| `run-20261130-185002-pilot-localhost-warm` | pilot | 0.1 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 5+10 | historis | 22/22 | 220 | 0 | 0 | ✅ VALID |
| `run-20261130-203455-pilot-netem-warm` | pilot | 0.1 | netem | `netem` | ✅ cocok (`netem`) | warm | 5+20 | utama n=20 | 22/22 | 440 | 0 | 0 | ✅ VALID |
| `run-20261130-204704-pilot-localhost-warm` | pilot | 0.1 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 5+20 | utama n=20 | 22/22 | 440 | 0 | 0 | ✅ VALID |
| `run-20261130-205920-pilot-localhost-warm` | pilot | 0.01 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 5+20 | utama n=20 | 22/22 | 440 | 0 | 0 | ✅ VALID |
| `run-20261130-210128-pilot-netem-warm` | pilot | 0.01 | netem | `netem` | ✅ cocok (`netem`) | warm | 5+20 | utama n=20 | 22/22 | 440 | 0 | 0 | ✅ VALID |
| `run-20261201-023634-pilot-localhost-warm` | pilot | 0.5 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 3+10 | scale-up n=10 | 22/22 | 190 | 30 | 0 | ✅ VALID ⚠ |
| `run-20261201-031706-pilot-localhost-warm` | pilot | 1 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 3+10 | scale-up n=10 | 8/22 | 68 | 12 | 0 | ⛔ INVALID |
| `run-20261201-032722-pilot-localhost-warm` | pilot | 1 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 3+10 | scale-up n=10 | 0/22 | ? | ? | ? | ⛔ INVALID |
| `run-20261201-034451-pilot-localhost-warm` | pilot | 1 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 3+10 | scale-up n=10 | 16/22 | 150 | 10 | 0 | ⛔ INVALID |
| `run-20261201-044105-pilot-localhost-warm` | pilot | 1 | localhost | `localhost` | ✅ cocok (`localhost`) | warm | 3+10 | scale-up n=10 | 15/15 | 150 | 0 | 0 | ✅ VALID |

**10 valid** · **3 invalid** · **4 berperingatan**. Detail sel per run: `run-20261130-180809-smoke-localhost-warm` (10 sel) · `run-20261130-180956-smoke-localhost-warm` (10 sel) · `run-20261130-184806-pilot-localhost-warm` (22 sel) · `run-20261130-185002-pilot-localhost-warm` (22 sel) · `run-20261130-203455-pilot-netem-warm` (22 sel) · `run-20261130-204704-pilot-localhost-warm` (22 sel) · `run-20261130-205920-pilot-localhost-warm` (22 sel) · `run-20261130-210128-pilot-netem-warm` (22 sel) · `run-20261201-023634-pilot-localhost-warm` (22 sel) · `run-20261201-031706-pilot-localhost-warm` (8 sel) · `run-20261201-032722-pilot-localhost-warm` (0 sel) · `run-20261201-034451-pilot-localhost-warm` (16 sel) · `run-20261201-044105-pilot-localhost-warm` (15 sel).

**Run utama Tahap D (clean, n=20):** 4 run `run-20261130-203455-pilot-netem-warm` · `run-20261130-204704-pilot-localhost-warm` · `run-20261130-205920-pilot-localhost-warm` · `run-20261130-210128-pilot-netem-warm`.
**Run scale-up Tahap D (localhost, warm, n=10):** 2 run `run-20261201-023634-pilot-localhost-warm` (SF0.5) · `run-20261201-044105-pilot-localhost-warm` (SF1) — dasar kurva scale-up §4.2b; kegagalan baseline yang terbatas didokumentasikan, bukan diinvalidasi (§1).
**Run historis awal (n=5–10, dipertahankan):** 4 run `run-20261130-180809-smoke-localhost-warm` (n=5) · `run-20261130-180956-smoke-localhost-warm` (n=5) · `run-20261130-184806-pilot-localhost-warm` (n=10) · `run-20261130-185002-pilot-localhost-warm` (n=10) — pembanding awal; bukan acuan utama Bab IV.
Seksi §5 diurutkan run utama lebih dulu; §4.2b memakai run terbaik per SF (lihat tabel).

### 2.1 Peringatan Deteksi Otomatis (Guard Jaringan & Metodologi)

| Run ID | Konfigurasi | Profil aktual | Peringatan |
|---|---|---|---|
| `run-20261201-023634-pilot-localhost-warm` | pilot/0.5/localhost/warm | `localhost` | PERINGATAN BATAS BASELINE (tidak menginvalidasi): 30 record baca gagal pada sel `q2__native`, `q3__native`, `q3__nested_loop` — seluruhnya tanpa checksum (timeout/HTTP-0/503; batas waktu klien k6 ±20 s). Sel gagal dikecualikan dari statistik; run dipertahankan sebagai bukti batas skalabilitas baseline pada SF 0.5 (lihat §4.2b/§9). |
| `run-20261201-031706-pilot-localhost-warm` | pilot/1/localhost/warm | `localhost` | Run TIDAK lengkap: 8/22 sel terlaksana — run dihentikan sebelum selesai (lihat §3.1). |
| `run-20261201-032722-pilot-localhost-warm` | pilot/1/localhost/warm | `localhost` | Penghitung validitas `summary.meta` tidak lengkap; gate correctness dihitung dari diagnosa `raw.jsonl`. |
| `run-20261201-034451-pilot-localhost-warm` | pilot/1/localhost/warm | `localhost` | PERINGATAN BATAS BASELINE (tidak menginvalidasi): 10 record baca gagal pada sel `q3__no_pushdown` — seluruhnya tanpa checksum (timeout/HTTP-0/503; batas waktu klien k6 ±20 s). Sel gagal dikecualikan dari statistik; run tetap dikategorikan PARSIAL (§3.1) dan dipertahankan sebagai bukti batas skalabilitas baseline pada SF 1 (lihat §4.2b/§9). |
| `run-20261201-034451-pilot-localhost-warm` | pilot/1/localhost/warm | `localhost` | Run TIDAK lengkap: 16/22 sel terlaksana — run dihentikan sebelum selesai (lihat §3.1). |

**Aturan deteksi:** (a) `network=localhost` tetapi profil aktual `netem` → **KONTAMINASI netem** (INVALID — 2 ms delay aktif di run berlabel localhost);
(b) `network=netem` tetapi profil aktual bukan `netem` → **PROFIL NETEM TIDAK AKTIF** (INVALID); (c) mismatch label lain → **TIDAK COCOK** (INVALID);
(d) profil mediator tidak tercatat → **PERINGATAN** (tidak dihitung invalid, tetapi tidak dapat diverifikasi);
(e) `cacheMode=cold` dengan `warmup>0` → **PERINGATAN METODOLOGIS** (mode cold tidak murni);
(f) kegagalan baca **hanya** berupa timeout/HTTP-0/503 tanpa checksum pada sel baseline, sedangkan dataset SF terverifikasi dari sel yang lulus → **VALID dengan PERINGATAN BATAS BASELINE** (bukan invalidasi; sel gagal dikecualikan statistik, §1);
(g) run berhenti sebelum seluruh sel rencana (`meta.matrix`) terlaksana → **INVALID/PARSIAL** (statistik tidak dipakai; diagnosis §3.1).

Timeline (UTC, dari `meta.createdAt`):
- `2026-11-30 18:08:09Z` — `run-20261130-180809-smoke-localhost-warm` (smoke/0.01/localhost/warm)
- `2026-11-30 18:09:56Z` — `run-20261130-180956-smoke-localhost-warm` (smoke/0.01/localhost/warm)
- `2026-11-30 18:48:06Z` — `run-20261130-184806-pilot-localhost-warm` (pilot/0.01/localhost/warm)
- `2026-11-30 18:50:03Z` — `run-20261130-185002-pilot-localhost-warm` (pilot/0.1/localhost/warm)
- `2026-11-30 20:34:55Z` — `run-20261130-203455-pilot-netem-warm` (pilot/0.1/netem/warm)
- `2026-11-30 20:47:05Z` — `run-20261130-204704-pilot-localhost-warm` (pilot/0.1/localhost/warm)
- `2026-11-30 20:59:20Z` — `run-20261130-205920-pilot-localhost-warm` (pilot/0.01/localhost/warm)
- `2026-11-30 21:01:28Z` — `run-20261130-210128-pilot-netem-warm` (pilot/0.01/netem/warm)
- `2026-12-01 02:36:34Z` — `run-20261201-023634-pilot-localhost-warm` (pilot/0.5/localhost/warm)
- `2026-12-01 03:17:06Z` — `run-20261201-031706-pilot-localhost-warm` (pilot/1/localhost/warm)
- `2026-12-01 03:27:22Z` — `run-20261201-032722-pilot-localhost-warm` (pilot/1/localhost/warm)
- `2026-12-01 03:44:51Z` — `run-20261201-034451-pilot-localhost-warm` (pilot/1/localhost/warm)
- `2026-12-01 04:41:05Z` — `run-20261201-044105-pilot-localhost-warm` (pilot/1/localhost/warm)

---

## 3. Analisis Validitas Run

### 3.1 Run INVALID

| Run ID | Konfigurasi | Sel (selesai/rencana) | Correctness fail | Records used | Status jaringan | Diagnosis |
|---|---|---|---|---|---|---|
| `run-20261201-031706-pilot-localhost-warm` | pilot/1/localhost/warm | 8/22 | 12 | 68 | ✅ cocok (`localhost`) | INVALID — run PARSIAL/dihentikan dini: 8/22 sel terlaksana; statistik tidak dipakai. Kegagalan tercatat: 10 record baca gagal tanpa checksum (timeout/HTTP-0/503) + 2 record baca dengan checksum tidak cocok oracle. |
| `run-20261201-032722-pilot-localhost-warm` | pilot/1/localhost/warm | 0/22 | ? | ? | ✅ cocok (`localhost`) | INVALID — artefak run tidak lengkap (tidak ditemukan: results/run-20261201-032722-pilot-localhost-warm/summary/summary.json) |
| `run-20261201-034451-pilot-localhost-warm` | pilot/1/localhost/warm | 16/22 | 10 | 150 | ✅ cocok (`localhost`) | INVALID — run PARSIAL/dihentikan dini: 16/22 sel terlaksana; statistik tidak dipakai. Kegagalan tercatat: 10 record baca gagal tanpa checksum (timeout/HTTP-0/503). |

### 3.2 Bukti diagnosis (checksum aktual vs oracle)

Untuk setiap record baca yang gagal, checksum aktual dicocokkan dengan oracle yang tersedia di `datasets/oracles/sf<key>/*.json`; kegagalan tanpa checksum (HTTP 0) dicatat terpisah sebagai timeout. Hasil:

| Run ID | SF dideklarasikan | Record baca gagal | Rincian kegagalan | Checksum aktual cocok dengan | Records used |
|---|---|---|---|---|---|
| `run-20261201-031706-pilot-localhost-warm` | dideklarasikan SF 1 | 12 | ⛔ run parsial 8/22 sel · ⏱ 10 timeout/HTTP-0/503 (tanpa checksum) · ✗ 2 checksum tidak cocok | tak cocok oracle mana pun: 12 | 68 |
| `run-20261201-032722-pilot-localhost-warm` | dideklarasikan SF 1 | 4 | ✗ 4 checksum tidak cocok | tak cocok oracle mana pun: 4 | ? |
| `run-20261201-034451-pilot-localhost-warm` | dideklarasikan SF 1 | 10 | ⛔ run parsial 16/22 sel · ⏱ 10 timeout/HTTP-0/503 (tanpa checksum) | tak cocok oracle mana pun: 10 | 150 |

**Kesimpulan:** tidak ada run *dataset-mismatch* (checksum cocok oracle SF lain) pada set aktif — semua run invalid adalah **run parsial/aborted** (mediator dimatikan watchdog RAM saat sel heavy, §9) dan/atau sisa **bug agregasi desimal pra-perbaikan** pada run SF1 awal (checksum q4 `proposed` tidak cocok oracle mana pun; sudah diperbaiki — lihat `src/exec/aggregate.ts`, diuji ulang pada run SF1 final yang 100% lulus).
Run dengan kegagalan **timeout baseline** pada run lengkap (SF0.5) **tidak** diinvalidasi: sel gagal dikecualikan dari statistik dan run tetap dipakai untuk kurva scale-up (§1, §4.2b). Gate correctness + watchdog RAM bekerja sebagai Quality Control: angka baca dari run parsial/tidak lengkap **tidak pernah** masuk tabel statistik.

**Pelajaran metodologis:** kombinasi SF harus dipastikan lewat *data-state gate* (row count DB == ekspektasi SF) sebelum runner dijalankan — lihat §10; sel heavy baseline pada SF besar perlu penghentian aman (`DV_MAX_CELLS`/watchdog) agar host tidak kehabisan RAM.

### 3.3 Rekap Guard Jaringan & Peringatan

| Status jaringan | Jumlah run | Keterangan |
|---|---|---|
| ✅ cocok | 13 | label `network` == profil mediator aktual |
| ⛔ mismatch | 0 | tidak ada |
| ⚠ tidak dapat diverifikasi | 0 | tidak ada |
| ⚠ cold + warmup>0 | 0 | tidak ada |

**5 run arsip** (`results/_archive_invalid/`) tidak dihitung pada statistik mana pun — daftar & kategori di §11.4.

---

## 4. Perbandingan Lintas-Run

### 4.1 Replikasi Identik — `run-20261130-180809-smoke-localhost-warm` vs `run-20261130-180956-smoke-localhost-warm` (smoke/0.01/localhost/warm)

| Skenario | Strategi | n | p50/p95 run A (`run-20261130-180809-smoke-localhost-warm`) | p50/p95 run B (`run-20261130-180956-smoke-localhost-warm`) | Δ p50 (B−A)/A | Rasio B/A |
|---|---|---|---|---|---|---|
| Q1 | proposed | 5 | 1.094 / 1.252 | 0.774 / 0.827 | -29.3% | 0.71× |
| Q1 | no_pushdown | 5 | 4.330 / 5.153 | 3.629 / 4.536 | -16.2% | 0.84× |
| Q2 | proposed | 5 | 58.821 / 62.537 | 62.116 / 63.542 | 5.6% | 1.06× |
| Q2 | no_pushdown | 5 | 63.860 / 88.631 | 63.978 / 78.891 | 0.2% | 1.00× |
| Q3 | proposed | 5 | 63.361 / 68.234 | 67.421 / 68.105 | 6.4% | 1.06× |
| Q3 | no_pushdown | 5 | 189.855 / 192.365 | 193.187 / 197.827 | 1.8% | 1.02× |
| Q4 | proposed | 5 | 6.990 / 7.411 | 6.987 / 8.511 | -0.0% | 1.00× |
| Q4 | no_pushdown | 5 | 32.040 / 39.444 | 35.266 / 35.997 | 10.1% | 1.10× |

**Interpretasi:** konfigurasi identik tetapi p50 berbeda sampai 29.25% (median 6.00%).
Selisih berasal dari noise host/GC/scheduling, bukan perbedaan konfigurasi → jumlah iterasi harus memadai sebelum klaim signifikansi presisi tinggi; gunakan CI95 (§5) dan effect size (§8).

### 4.2 Skala Data — pilot SF0.01 (n=20) vs SF0.1 (n=20) (localhost, warm, 5 strategi)

| Skenario | Strategi | p50/p95 SF0.01 (ms) | p50/p95 SF0.1 (ms) | Rasio latensi SF0.1/SF0.01 | rowsScanned SF0.01 | rowsScanned SF0.1 | Rasio baris |
|---|---|---|---|---|---|---|---|
| Q1 | native | 1.000 / 1.000 | 1.000 / 1.000 | 1.00× | 2000 | 2000 | 1.00× |
| Q1 | etl | 1.000 / 1.000 | 1.000 / 1.000 | 1.00× | 2000 | 2000 | 1.00× |
| Q1 | no_pushdown | 3.607 / 4.770 | 32.376 / 35.257 | 8.98× | 30000 | 300000 | 10.00× |
| Q1 | nested_loop | 0.722 / 0.910 | 0.651 / 0.867 | 0.90× | 2000 | 2000 | 1.00× |
| Q1 | proposed | 0.708 / 1.028 | 0.839 / 1.120 | 1.19× | 2000 | 2000 | 1.00× |
| Q2 | native | 948.000 / 984.650 | 9572.000 / 9690.750 | 10.10× | 140840 | 1436440 | 10.20× |
| Q2 | etl | 1.000 / 1.000 | 1.000 / 1.000 | 1.00× | 2000 | 2000 | 1.00× |
| Q2 | no_pushdown | 61.339 / 71.279 | 696.304 / 732.942 | 11.35× | 660000 | 6600000 | 10.00× |
| Q2 | nested_loop | 59.467 / 68.610 | 675.592 / 707.207 | 11.36× | 347360 | 3470440 | 9.99× |
| Q2 | proposed | 57.661 / 64.963 | 587.504 / 619.196 | 10.19× | 347360 | 3470440 | 9.99× |
| Q3 | native | 987.500 / 1003.250 | 9822.000 / 9920.250 | 9.95× | 263860 | 2666700 | 10.11× |
| Q3 | etl | 1.000 / 2.000 | 5.000 / 5.000 | 5.00× | 1100 | 2000 | 1.82× |
| Q3 | no_pushdown | 197.362 / 211.672 | 2097.924 / 2145.862 | 10.63× | 1973500 | 19711440 | 9.99× |
| Q3 | nested_loop | 65.916 / 74.093 | 1114.057 / 1179.921 | 16.90× | 568200 | 5678840 | 9.99× |
| Q3 | proposed | 60.752 / 74.106 | 578.074 / 605.591 | 9.52× | 568200 | 5678840 | 9.99× |
| Q4 | native | 9.000 / 11.000 | 71.000 / 80.350 | 7.89× | 34060 | 342760 | 10.06× |
| Q4 | etl | 0.000 / 1.000 | 1.000 / 2.000 | — | 160 | 160 | 1.00× |
| Q4 | no_pushdown | 34.112 / 37.679 | 402.375 / 419.411 | 11.80× | 360000 | 3600000 | 10.00× |
| Q4 | nested_loop | 7.648 / 8.536 | 145.373 / 161.608 | 19.01× | 64280 | 645720 | 10.05× |
| Q4 | proposed | 7.427 / 10.064 | 55.805 / 60.343 | 7.51× | 64280 | 645720 | 10.05× |

**Interpretasi:** rasio latensi `proposed` SF0.1/SF0.01 berkisar 1.19–10.19× (median 8.51×) —
sublinear untuk Q1/Q4 karena pushdown+limit, tetapi **Q2/Q3 mendekati linear/masif** karena scan Mongo/MySQL dan transfer hasil antara yang tidak bisa dipangkas mediator.
`etl` umumnya tetap cepat di kedua SF (materialisasi di PG), sedangkan `native` menjadi batas atas biaya karena langkah native sekuensial + merge client-side.

### 4.2b Kurva Scale-Up SF0.01 → 0.1 → 0.5 → 1 (localhost, warm, 5 strategi)

Run terpilih per SF (localhost, warm): SF0.01 (`run-20261130-205920-pilot-localhost-warm`, n=20) · SF0.1 (`run-20261130-204704-pilot-localhost-warm`, n=20) · SF0.5 (`run-20261201-023634-pilot-localhost-warm`, n=10) · SF1 (`run-20261201-044105-pilot-localhost-warm`, n=10). SF0.01/SF0.1 memakai **run utama n=20**; SF0.5/SF1 memakai **run scale-up n=10** (`--warmup 3 --iters 10`). Semua angka p50 dalam ms; sel gagal/tidak dieksekusi **tidak** diimputasi.

**Tabel 4.2b-1 — p50 (ms) per skenario × strategi lintas SF**

| Skenario | Strategi | SF0.01 | SF0.1 | SF0.5 | SF1 | Catatan |
|---|---|---|---|---|---|---|
| Q1 | `native` | 1.00 | 1.00 | 1.00 | 1.00 | — |
| Q1 | `etl` | 1.00 | 1.00 | 0.50 | 1.00 | — |
| Q1 | `no_pushdown` | 3.61 | 32.38 | 155.33 | 332.32 | — |
| Q1 | `nested_loop` | 0.72 | 0.65 | 1.13 | 0.95 | — |
| Q1 | `proposed` | 0.71 | 0.84 | 0.73 | 0.82 | — |
| Q2 | `native` | 948.00 | 9572.00 | ⏱ | — | ⏱ timeout klien: SF0.5; tidak dieksekusi: SF1 |
| Q2 | `etl` | 1.00 | 1.00 | 1.00 | 1.00 | — |
| Q2 | `no_pushdown` | 61.34 | 696.30 | 5204.11 | — | tidak dieksekusi: SF1 |
| Q2 | `nested_loop` | 59.47 | 675.59 | 4969.41 | — | tidak dieksekusi: SF1 |
| Q2 | `proposed` | 57.66 | 587.50 | 2828.90 | 5939.71 | — |
| Q3 | `native` | 987.50 | 9822.00 | ⏱ | — | ⏱ timeout klien: SF0.5; tidak dieksekusi: SF1 |
| Q3 | `etl` | 1.00 | 5.00 | 22.50 | 55.00 | — |
| Q3 | `no_pushdown` | 197.36 | 2097.92 | 11286.32 | — | tidak dieksekusi: SF1 |
| Q3 | `nested_loop` | 65.92 | 1114.06 | ⏱ | — | ⏱ timeout klien: SF0.5; tidak dieksekusi: SF1 |
| Q3 | `proposed` | 60.75 | 578.07 | 2963.42 | 6589.67 | — |
| Q4 | `native` | 9.00 | 71.00 | 767.00 | 706.00 | — |
| Q4 | `etl` | 0.00 | 1.00 | 7.50 | 22.00 | — |
| Q4 | `no_pushdown` | 34.11 | 402.38 | 1905.78 | 4598.71 | — |
| Q4 | `nested_loop` | 7.65 | 145.37 | 3058.68 | — | tidak dieksekusi: SF1 |
| Q4 | `proposed` | 7.43 | 55.80 | 613.93 | 626.90 | — |

Legenda: `⏱` = sel gagal karena timeout klien (HTTP 0, ±20 s) — **batas skalabilitas baseline**; `—` = sel tidak dieksekusi/tidak direncanakan (guard RAM `DV_MAX_CELLS`).

**Tabel 4.2b-2 — speedup `proposed` vs baseline** (p50 baseline ÷ p50 `proposed`; >1 = `proposed` lebih cepat)

| Skenario | Baseline | SF0.01 | SF0.1 | SF0.5 | SF1 |
|---|---|---|---|---|---|
| Q1 | `no_pushdown` | 5.10× | 38.59× | 211.48× | 406.75× |
| Q1 | `nested_loop` | 1.02× | 0.78× | 1.53× | 1.17× |
| Q1 | `etl` | 1.41× | 1.19× | 0.68× | 1.22× |
| Q1 | `native` | 1.41× | 1.19× | 1.36× | 1.22× |
| Q2 | `no_pushdown` | 1.06× | 1.19× | 1.84× | — |
| Q2 | `nested_loop` | 1.03× | 1.15× | 1.76× | — |
| Q2 | `etl` | 0.02× | <0.01× | <0.01× | <0.01× |
| Q2 | `native` | 16.44× | 16.29× | ⏱ | — |
| Q3 | `no_pushdown` | 3.25× | 3.63× | 3.81× | — |
| Q3 | `nested_loop` | 1.08× | 1.93× | ⏱ | — |
| Q3 | `etl` | 0.02× | <0.01× | <0.01× | <0.01× |
| Q3 | `native` | 16.25× | 16.99× | ⏱ | — |
| Q4 | `no_pushdown` | 4.59× | 7.21× | 3.10× | 7.34× |
| Q4 | `nested_loop` | 1.03× | 2.61× | 4.98× | — |
| Q4 | `etl` | — | 0.02× | 0.01× | 0.04× |
| Q4 | `native` | 1.21× | 1.27× | 1.25× | 1.13× |

**Tabel 4.2b-3 — jalur tulis W1/W2 lintas SF** (p50/p95 ms; staleness/recovery p50/p95 ms; rate = fraksi)

| SF | Run | Iterasi | W1 p50/p95 | W1 staleness p50/p95 | W1 probe OK | W2 p50/p95 | W2 recovery p50/p95 | W2 compensation | W2 retry OK |
|---|---|---|---|---|---|---|---|---|---|
| SF0.01 | `run-20261130-205920-pilot-localhost-warm` | n=20 | 6.00 / 6.00 | 3.00 / 3.00 | 100.0% | 4.00 / 5.30 | 3.00 / 4.05 | 100.0% | 100.0% |
| SF0.1 | `run-20261130-204704-pilot-localhost-warm` | n=20 | 7.00 / 7.10 | 3.00 / 6.25 | 100.0% | 4.00 / 4.10 | 3.00 / 4.00 | 100.0% | 100.0% |
| SF0.5 | `run-20261201-023634-pilot-localhost-warm` | n=10 | 6.00 / 7.55 | 3.00 / 3.55 | 100.0% | 4.00 / 8.85 | 7.00 / 16.55 | 100.0% | 100.0% |
| SF1 | `run-20261201-044105-pilot-localhost-warm` | n=10 | 8.00 / 9.55 | 4.00 / 4.55 | 100.0% | 4.00 / 4.55 | 3.00 / 4.00 | 100.0% | 100.0% |

**Interpretasi kurva scale-up:**
- Latensi `proposed` lintas SF (0.01→1): Q1 0.71→0.82 ms (×1.15) · Q2 57.66→5939.71 ms (×103.01) · Q3 60.75→6589.67 ms (×108.47) · Q4 7.43→626.90 ms (×84.41). Q1/Q4 sublinear karena pushdown+limit, sedangkan Q2/Q3 mendekati linear karena scan Mongo/MySQL + transfer hasil antara dan join hash volume besar tidak dapat dipangkas mediator.
- **Batas skalabilitas baseline terdokumentasi empiris:** pada SF0.5 sel `q2__native`, `q3__native`, `q3__nested_loop` gagal 10/10 karena timeout klien ±20 s (HTTP 0, tanpa checksum); pada SF1 juga terdapat bukti tambahan bahwa sel heavy Q3 `no_pushdown` gagal saat percobaan penuh (scan ±2× volume SF0.5 ≈ 10 juta baris & ±1 GB transfer antara per iterasi): 6 iterasi HTTP 503 saat watchdog RAM mematikan mediator + 4 timeout tanpa respons — run tersebut dihentikan dan dikategorikan run parsial (§3.1). Karena itu baseline SF1 yang valid terbatas pada sel murah (Q1 `no_pushdown`/`nested_loop`/`native`/`etl`, Q4 `no_pushdown`/`native`/`etl`) — cukup untuk menunjukkan speedup `proposed` vs `no_pushdown` Q1 406.75× · Q4 7.34× di skala maksimum.
- **Kebenaran lintas skala:** seluruh sel `proposed`/`etl`/`W1`/`W2` pada SF0.5 dan SF1 lulus 100% checksum oracle (SF0.5: 170/170 record baca valid; SF1: 130/130) — klaim kurva tidak dibangun di atas data yang gagal verifikasi.
- **Catatan metode:** SF0.5 dijalankan seed 42 penuh (22 sel direncanakan; 3 sel baseline timeout); SF1 safe-pass memakai seed 53886 + `DV_MAX_CELLS=15` agar 7 sel heavy berada di luar batas eksekusi (deviasi dari seed 42 terdokumentasi sebagai guard RAM). SF0.5/SF1 memakai n=10 per sel; SF0.01/SF0.1 n=20. Provenans: SF0.5 diukur pada mediator pra-perbaikan akumulasi desimal (namun tetap 100% cocok oracle), sedangkan run SF1 final diukur setelah perbaikan `src/exec/aggregate.ts` (penjumlahan desimal eksak) — seluruh checksum SF1 final cocok oracle, sehingga perbandingan waktu tetap valid untuk klaim relatif.

### 4.3 Cache — Cold vs Warm (konfigurasi identik)

(butuh run valid dengan konfigurasi sama tetapi `cacheMode` cold & warm — tidak ada pada set aktif)

### 4.4 Jaringan — localhost vs netem (2 ms / 1 Gbit)

#### 4.4.1 pilot · SF0.1 · netem · warm · n=20 — `run-20261130-203455-pilot-netem-warm` vs `run-20261130-204704-pilot-localhost-warm`

| Skenario | Strategi | localhost p50/p95 (ms) | netem p50/p95 (ms) | Δ p50 netem−localhost | Rasio netem/localhost |
|---|---|---|---|---|---|
| Q1 | native | 1.000 / 1.000 | 3.000 / 3.050 | 200.0% | 3.00× |
| Q1 | etl | 1.000 / 1.000 | 3.000 / 3.000 | 200.0% | 3.00× |
| Q1 | no_pushdown | 32.376 / 35.257 | 30.795 / 36.987 | -4.9% | 0.95× |
| Q1 | nested_loop | 0.651 / 0.867 | 2.960 / 3.136 | 354.6% | 4.55× |
| Q1 | proposed | 0.839 / 1.120 | 2.912 / 3.021 | 247.0% | 3.47× |
| Q2 | native | 9572.000 / 9690.750 | 9550.500 / 9620.800 | -0.2% | 1.00× |
| Q2 | etl | 1.000 / 1.000 | 3.000 / 3.000 | 200.0% | 3.00× |
| Q2 | no_pushdown | 696.304 / 732.942 | 692.524 / 729.285 | -0.5% | 0.99× |
| Q2 | nested_loop | 675.592 / 707.207 | 658.418 / 684.936 | -2.5% | 0.97× |
| Q2 | proposed | 587.504 / 619.196 | 584.827 / 645.444 | -0.5% | 1.00× |
| Q3 | native | 9822.000 / 9920.250 | 9844.000 / 9964.400 | 0.2% | 1.00× |
| Q3 | etl | 5.000 / 5.000 | 7.000 / 8.000 | 40.0% | 1.40× |
| Q3 | no_pushdown | 2097.924 / 2145.862 | 2049.517 / 2088.716 | -2.3% | 0.98× |
| Q3 | nested_loop | 1114.057 / 1179.921 | 1074.308 / 1131.777 | -3.6% | 0.96× |
| Q3 | proposed | 578.074 / 605.591 | 526.402 / 566.523 | -8.9% | 0.91× |
| Q4 | native | 71.000 / 80.350 | 78.000 / 83.100 | 9.9% | 1.10× |
| Q4 | etl | 1.000 / 2.000 | 4.000 / 4.000 | 300.0% | 4.00× |
| Q4 | no_pushdown | 402.375 / 419.411 | 397.304 / 431.195 | -1.3% | 0.99× |
| Q4 | nested_loop | 145.373 / 161.608 | 149.479 / 160.059 | 2.8% | 1.03× |
| Q4 | proposed | 55.805 / 60.343 | 59.692 / 64.265 | 7.0% | 1.07× |

| Metrik jalur tulis | localhost | netem | Δ / rasio |
|---|---|---|---|
| W1 p50 / p95 (ms) | 7.00 / 7.10 | 20.00 / 22.00 | 2.86× |
| W1 staleness p50 / p95 (ms) | 3.00 / 6.25 | 12.00 / 13.05 | 4.00× |
| W2 p50 / p95 (ms) | 4.00 / 4.10 | 9.00 / 9.25 | 2.25× |
| W2 recovery p50 / p95 (ms) | 3.00 / 4.00 | 13.00 / 14.00 | 4.33× |
| Compensation rate | 100.0% | 100.0% | — |
| Retry OK rate | 100.0% | 100.0% | — |

**Interpretasi:** metrik tulis W1/W2 **tidak bergantung pada skala dataset**, sehingga sah dibandingkan lintas profil jaringan; efek netem 2 ms terlihat pada W1 p50 (20.00 vs 7.00 ms, 2.86×) dan staleness.
Untuk baca (Q1–Q4, `proposed`), latensi netem 1.03× localhost (median) — delay 2 ms mendominasi skenario berlatensi rendah.

#### 4.4.2 pilot · SF0.01 · netem · warm · n=20 — `run-20261130-210128-pilot-netem-warm` vs `run-20261130-205920-pilot-localhost-warm`

| Skenario | Strategi | localhost p50/p95 (ms) | netem p50/p95 (ms) | Δ p50 netem−localhost | Rasio netem/localhost |
|---|---|---|---|---|---|
| Q1 | native | 1.000 / 1.000 | 3.000 / 3.000 | 200.0% | 3.00× |
| Q1 | etl | 1.000 / 1.000 | 3.000 / 3.000 | 200.0% | 3.00× |
| Q1 | no_pushdown | 3.607 / 4.770 | 5.744 / 6.060 | 59.3% | 1.59× |
| Q1 | nested_loop | 0.722 / 0.910 | 2.917 / 3.132 | 304.2% | 4.04× |
| Q1 | proposed | 0.708 / 1.028 | 2.965 / 3.101 | 319.1% | 4.19× |
| Q2 | native | 948.000 / 984.650 | 969.000 / 995.400 | 2.2% | 1.02× |
| Q2 | etl | 1.000 / 1.000 | 3.000 / 4.000 | 200.0% | 3.00× |
| Q2 | no_pushdown | 61.339 / 71.279 | 68.060 / 93.989 | 11.0% | 1.11× |
| Q2 | nested_loop | 59.467 / 68.610 | 63.115 / 70.760 | 6.1% | 1.06× |
| Q2 | proposed | 57.661 / 64.963 | 60.787 / 71.189 | 5.4% | 1.05× |
| Q3 | native | 987.500 / 1003.250 | 999.500 / 1039.300 | 1.2% | 1.01× |
| Q3 | etl | 1.000 / 2.000 | 3.000 / 4.000 | 200.0% | 3.00× |
| Q3 | no_pushdown | 197.362 / 211.672 | 205.748 / 225.630 | 4.2% | 1.04× |
| Q3 | nested_loop | 65.916 / 74.093 | 72.930 / 81.153 | 10.6% | 1.11× |
| Q3 | proposed | 60.752 / 74.106 | 69.516 / 73.614 | 14.4% | 1.14× |
| Q4 | native | 9.000 / 11.000 | 16.000 / 18.050 | 77.8% | 1.78× |
| Q4 | etl | 0.000 / 1.000 | 3.000 / 3.000 | — | — |
| Q4 | no_pushdown | 34.112 / 37.679 | 37.531 / 40.237 | 10.0% | 1.10× |
| Q4 | nested_loop | 7.648 / 8.536 | 12.018 / 14.420 | 57.1% | 1.57× |
| Q4 | proposed | 7.427 / 10.064 | 11.580 / 14.752 | 55.9% | 1.56× |

| Metrik jalur tulis | localhost | netem | Δ / rasio |
|---|---|---|---|
| W1 p50 / p95 (ms) | 6.00 / 6.00 | 20.00 / 21.00 | 3.33× |
| W1 staleness p50 / p95 (ms) | 3.00 / 3.00 | 12.50 / 13.05 | 4.17× |
| W2 p50 / p95 (ms) | 4.00 / 5.30 | 8.00 / 9.25 | 2.00× |
| W2 recovery p50 / p95 (ms) | 3.00 / 4.05 | 13.00 / 14.00 | 4.33× |
| Compensation rate | 100.0% | 100.0% | — |
| Retry OK rate | 100.0% | 100.0% | — |

**Interpretasi:** metrik tulis W1/W2 **tidak bergantung pada skala dataset**, sehingga sah dibandingkan lintas profil jaringan; efek netem 2 ms terlihat pada W1 p50 (20.00 vs 6.00 ms, 3.33×) dan staleness.
Untuk baca (Q1–Q4, `proposed`), latensi netem 1.35× localhost (median) — delay 2 ms mendominasi skenario berlatensi rendah.

### 4.5 Konsistensi Pilot vs Full — Konfigurasi Identik

(butuh run pilot & full dengan konfigurasi identik — tidak ada pada set aktif)

---

## 5. Perbandingan 5 Strategi per Run Valid

Kolom `latency` p50/p95 dalam ms; `speedup` = p50(`no_pushdown`) / p50(strategi); `rows↓`/`bytes↓` = reduksi transfer vs `no_pushdown` (fraksi → persen).

### 5.1 `run-20261130-210128-pilot-netem-warm` — pilot · SF0.01 · netem · warm · n=20

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 20 | 3.00 / 3.00 | 2.85 ± 0.37 | [2.68, 3.02] | 1.91× | 0.97× | 93.3% | 95.3% | ✅ |
| Q1 | etl | 20 | 3.00 / 3.00 | 2.95 ± 0.22 | [2.85, 3.05] | 1.91× | 0.97× | 93.3% | 95.3% | ✅ |
| Q1 | no_pushdown | 20 | 5.74 / 6.06 | 5.75 ± 0.16 | [5.68, 5.82] | 1.00× | 0.51× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 20 | 2.92 / 3.13 | 2.92 ± 0.11 | [2.87, 2.97] | 1.97× | 1.00× | 93.3% | 93.4% | ✅ |
| Q1 | proposed | 20 | 2.96 / 3.10 | 2.96 ± 0.09 | [2.91, 3.00] | 1.94× | 0.98× | 93.3% | 93.4% | ✅ |
| Q2 | native | 20 | 969.00 / 995.40 | 971.75 ± 13.76 | [965.31, 978.19] | 0.07× | 0.07× | 78.7% | 62.5% | ✅ |
| Q2 | etl | 20 | 3.00 / 4.00 | 3.05 ± 0.39 | [2.87, 3.23] | 22.69× | 21.04× | 99.7% | 99.2% | ✅ |
| Q2 | no_pushdown | 20 | 68.06 / 93.99 | 72.90 ± 10.88 | [67.81, 77.99] | 1.00× | 0.93× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 20 | 63.12 / 70.76 | 64.05 ± 3.22 | [62.55, 65.56] | 1.08× | 1.00× | 47.4% | 55.8% | ✅ |
| Q2 | proposed | 20 | 60.79 / 71.19 | 62.39 ± 3.99 | [60.52, 64.26] | 1.12× | 1.04× | 47.4% | 55.8% | ✅ |
| Q3 | native | 20 | 999.50 / 1039.30 | 1005.70 ± 18.22 | [997.17, 1014.23] | 0.21× | 0.07× | 86.6% | 85.5% | ✅ |
| Q3 | etl | 20 | 3.00 / 4.00 | 3.10 ± 0.31 | [2.96, 3.24] | 68.58× | 24.31× | 99.9% | 99.9% | ✅ |
| Q3 | no_pushdown | 20 | 205.75 / 225.63 | 207.16 ± 11.27 | [201.88, 212.43] | 1.00× | 0.35× | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 20 | 72.93 / 81.15 | 73.99 ± 3.81 | [72.20, 75.77] | 2.82× | 1.00× | 71.2% | 82.2% | ✅ |
| Q3 | proposed | 20 | 69.52 / 73.61 | 69.89 ± 2.94 | [68.51, 71.27] | 2.96× | 1.05× | 71.2% | 82.2% | ✅ |
| Q4 | native | 20 | 16.00 / 18.05 | 16.10 ± 1.12 | [15.58, 16.62] | 2.35× | 0.75× | 90.5% | 95.4% | ✅ |
| Q4 | etl | 20 | 3.00 / 3.00 | 2.90 ± 0.31 | [2.76, 3.04] | 12.51× | 4.01× | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 20 | 37.53 / 40.24 | 37.73 ± 2.23 | [36.69, 38.77] | 1.00× | 0.32× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 20 | 12.02 / 14.42 | 12.42 ± 0.97 | [11.96, 12.87] | 3.12× | 1.00× | 82.1% | 90.8% | ✅ |
| Q4 | proposed | 20 | 11.58 / 14.75 | 11.96 ± 1.02 | [11.48, 12.43] | 3.24× | 1.04× | 82.1% | 90.8% | ✅ |

**Tercepat per skenario:** Q1: **nested_loop** (2.92 ms) · Q2: **etl** (3.00 ms) · Q3: **etl** (3.00 ms) · Q4: **etl** (3.00 ms).

### 5.2 `run-20261130-205920-pilot-localhost-warm` — pilot · SF0.01 · localhost · warm · n=20

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 20 | 1.00 / 1.00 | 0.90 ± 0.31 | [0.76, 1.04] | 3.61× | 0.72× | 93.3% | 95.3% | ✅ |
| Q1 | etl | 20 | 1.00 / 1.00 | 0.80 ± 0.41 | [0.61, 0.99] | 3.61× | 0.72× | 93.3% | 95.3% | ✅ |
| Q1 | no_pushdown | 20 | 3.61 / 4.77 | 3.66 ± 0.62 | [3.37, 3.95] | 1.00× | 0.20× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 20 | 0.72 / 0.91 | 0.73 ± 0.12 | [0.67, 0.78] | 5.00× | 1.00× | 93.3% | 93.4% | ✅ |
| Q1 | proposed | 20 | 0.71 / 1.03 | 0.72 ± 0.17 | [0.64, 0.80] | 5.10× | 1.02× | 93.3% | 93.4% | ✅ |
| Q2 | native | 20 | 948.00 / 984.65 | 951.65 ± 19.18 | [942.68, 960.62] | 0.06× | 0.06× | 78.7% | 62.5% | ✅ |
| Q2 | etl | 20 | 1.00 / 1.00 | 0.70 ± 0.47 | [0.48, 0.92] | 61.34× | 59.47× | 99.7% | 99.2% | ✅ |
| Q2 | no_pushdown | 20 | 61.34 / 71.28 | 64.39 ± 8.79 | [60.27, 68.50] | 1.00× | 0.97× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 20 | 59.47 / 68.61 | 60.27 ± 5.34 | [57.77, 62.77] | 1.03× | 1.00× | 47.4% | 55.8% | ✅ |
| Q2 | proposed | 20 | 57.66 / 64.96 | 59.14 ± 3.55 | [57.48, 60.80] | 1.06× | 1.03× | 47.4% | 55.8% | ✅ |
| Q3 | native | 20 | 987.50 / 1003.25 | 987.20 ± 14.24 | [980.54, 993.86] | 0.20× | 0.07× | 86.6% | 85.5% | ✅ |
| Q3 | etl | 20 | 1.00 / 2.00 | 1.10 ± 0.31 | [0.96, 1.24] | 197.36× | 65.92× | 99.9% | 99.9% | ✅ |
| Q3 | no_pushdown | 20 | 197.36 / 211.67 | 198.89 ± 8.38 | [194.97, 202.81] | 1.00× | 0.33× | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 20 | 65.92 / 74.09 | 66.48 ± 3.70 | [64.75, 68.21] | 2.99× | 1.00× | 71.2% | 82.2% | ✅ |
| Q3 | proposed | 20 | 60.75 / 74.11 | 62.56 ± 5.50 | [59.99, 65.13] | 3.25× | 1.08× | 71.2% | 82.2% | ✅ |
| Q4 | native | 20 | 9.00 / 11.00 | 9.30 ± 0.73 | [8.96, 9.64] | 3.79× | 0.85× | 90.5% | 95.4% | ✅ |
| Q4 | etl | 20 | 0.00 / 1.00 | 0.40 ± 0.50 | [0.16, 0.64] | — | — | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 20 | 34.11 / 37.68 | 34.77 ± 1.97 | [33.85, 35.70] | 1.00× | 0.22× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 20 | 7.65 / 8.54 | 7.94 ± 1.35 | [7.31, 8.57] | 4.46× | 1.00× | 82.1% | 90.8% | ✅ |
| Q4 | proposed | 20 | 7.43 / 10.06 | 8.13 ± 1.39 | [7.47, 8.78] | 4.59× | 1.03× | 82.1% | 90.8% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (0.71 ms) · Q2: **etl** (1.00 ms) · Q3: **etl** (1.00 ms) · Q4: **etl** (0.00 ms).

### 5.3 `run-20261130-204704-pilot-localhost-warm` — pilot · SF0.1 · localhost · warm · n=20

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 20 | 1.00 / 1.00 | 0.55 ± 0.51 | [0.31, 0.79] | 32.38× | 0.65× | 99.3% | 99.5% | ✅ |
| Q1 | etl | 20 | 1.00 / 1.00 | 0.80 ± 0.41 | [0.61, 0.99] | 32.38× | 0.65× | 99.3% | 99.5% | ✅ |
| Q1 | no_pushdown | 20 | 32.38 / 35.26 | 32.35 ± 3.65 | [30.64, 34.06] | 1.00× | 0.02× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 20 | 0.65 / 0.87 | 0.69 ± 0.12 | [0.64, 0.75] | 49.73× | 1.00× | 99.3% | 99.3% | ✅ |
| Q1 | proposed | 20 | 0.84 / 1.12 | 0.88 ± 0.20 | [0.79, 0.98] | 38.59× | 0.78× | 99.3% | 99.3% | ✅ |
| Q2 | native | 20 | 9572.00 / 9690.75 | 9577.50 ± 80.83 | [9539.67, 9615.33] | 0.07× | 0.07× | 78.2% | 61.7% | ✅ |
| Q2 | etl | 20 | 1.00 / 1.00 | 0.95 ± 0.22 | [0.85, 1.05] | 696.30× | 675.59× | 100.0% | 99.9% | ✅ |
| Q2 | no_pushdown | 20 | 696.30 / 732.94 | 697.35 ± 23.08 | [686.55, 708.15] | 1.00× | 0.97× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 20 | 675.59 / 707.21 | 676.41 ± 20.75 | [666.70, 686.12] | 1.03× | 1.00× | 47.4% | 56.0% | ✅ |
| Q2 | proposed | 20 | 587.50 / 619.20 | 589.11 ± 16.73 | [581.28, 596.94] | 1.19× | 1.15× | 47.4% | 56.0% | ✅ |
| Q3 | native | 20 | 9822.00 / 9920.25 | 9824.65 ± 65.80 | [9793.85, 9855.45] | 0.21× | 0.11× | 86.5% | 85.4% | ✅ |
| Q3 | etl | 20 | 5.00 / 5.00 | 4.85 ± 0.37 | [4.68, 5.02] | 419.58× | 222.81× | 100.0% | 100.0% | ✅ |
| Q3 | no_pushdown | 20 | 2097.92 / 2145.86 | 2097.09 ± 31.31 | [2082.43, 2111.74] | 1.00× | 0.53× | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 20 | 1114.06 / 1179.92 | 1106.89 ± 52.22 | [1082.45, 1131.33] | 1.88× | 1.00× | 71.2% | 82.1% | ✅ |
| Q3 | proposed | 20 | 578.07 / 605.59 | 580.87 ± 14.06 | [574.29, 587.45] | 3.63× | 1.93× | 71.2% | 82.1% | ✅ |
| Q4 | native | 20 | 71.00 / 80.35 | 72.90 ± 4.59 | [70.75, 75.05] | 5.67× | 2.05× | 90.5% | 95.3% | ✅ |
| Q4 | etl | 20 | 1.00 / 2.00 | 1.40 ± 0.50 | [1.16, 1.64] | 402.38× | 145.37× | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 20 | 402.38 / 419.41 | 402.06 ± 12.57 | [396.17, 407.94] | 1.00× | 0.36× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 20 | 145.37 / 161.61 | 146.10 ± 7.42 | [142.63, 149.58] | 2.77× | 1.00× | 82.1% | 90.7% | ✅ |
| Q4 | proposed | 20 | 55.80 / 60.34 | 56.85 ± 2.70 | [55.58, 58.11] | 7.21× | 2.61× | 82.1% | 90.7% | ✅ |

**Tercepat per skenario:** Q1: **nested_loop** (0.65 ms) · Q2: **etl** (1.00 ms) · Q3: **etl** (5.00 ms) · Q4: **etl** (1.00 ms).

### 5.4 `run-20261130-203455-pilot-netem-warm` — pilot · SF0.1 · netem · warm · n=20

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 20 | 3.00 / 3.05 | 2.95 ± 0.39 | [2.77, 3.13] | 10.27× | 0.99× | 99.3% | 99.5% | ✅ |
| Q1 | etl | 20 | 3.00 / 3.00 | 2.90 ± 0.31 | [2.76, 3.04] | 10.27× | 0.99× | 99.3% | 99.5% | ✅ |
| Q1 | no_pushdown | 20 | 30.80 / 36.99 | 30.54 ± 3.17 | [29.06, 32.03] | 1.00× | 0.10× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 20 | 2.96 / 3.14 | 2.97 ± 0.10 | [2.92, 3.01] | 10.41× | 1.00× | 99.3% | 99.3% | ✅ |
| Q1 | proposed | 20 | 2.91 / 3.02 | 2.92 ± 0.08 | [2.88, 2.96] | 10.58× | 1.02× | 99.3% | 99.3% | ✅ |
| Q2 | native | 20 | 9550.50 / 9620.80 | 9539.80 ± 64.81 | [9509.47, 9570.13] | 0.07× | 0.07× | 78.2% | 61.7% | ✅ |
| Q2 | etl | 20 | 3.00 / 3.00 | 2.90 ± 0.31 | [2.76, 3.04] | 230.84× | 219.47× | 100.0% | 99.9% | ✅ |
| Q2 | no_pushdown | 20 | 692.52 / 729.28 | 698.66 ± 28.99 | [685.09, 712.23] | 1.00× | 0.95× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 20 | 658.42 / 684.94 | 661.97 ± 18.72 | [653.20, 670.73] | 1.05× | 1.00× | 47.4% | 56.0% | ✅ |
| Q2 | proposed | 20 | 584.83 / 645.44 | 590.06 ± 24.10 | [578.78, 601.34] | 1.18× | 1.13× | 47.4% | 56.0% | ✅ |
| Q3 | native | 20 | 9844.00 / 9964.40 | 9850.20 ± 88.49 | [9808.78, 9891.62] | 0.21× | 0.11× | 86.5% | 85.4% | ✅ |
| Q3 | etl | 20 | 7.00 / 8.00 | 7.20 ± 0.41 | [7.01, 7.39] | 292.79× | 153.47× | 100.0% | 100.0% | ✅ |
| Q3 | no_pushdown | 20 | 2049.52 / 2088.72 | 2035.14 ± 48.28 | [2012.55, 2057.74] | 1.00× | 0.52× | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 20 | 1074.31 / 1131.78 | 1079.30 ± 47.30 | [1057.16, 1101.44] | 1.91× | 1.00× | 71.2% | 82.1% | ✅ |
| Q3 | proposed | 20 | 526.40 / 566.52 | 529.34 ± 24.10 | [518.06, 540.62] | 3.89× | 2.04× | 71.2% | 82.1% | ✅ |
| Q4 | native | 20 | 78.00 / 83.10 | 78.65 ± 2.76 | [77.36, 79.94] | 5.09× | 1.92× | 90.5% | 95.3% | ✅ |
| Q4 | etl | 20 | 4.00 / 4.00 | 3.85 ± 0.37 | [3.68, 4.02] | 99.33× | 37.37× | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 20 | 397.30 / 431.20 | 400.69 ± 16.57 | [392.94, 408.44] | 1.00× | 0.38× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 20 | 149.48 / 160.06 | 147.46 ± 10.38 | [142.60, 152.31] | 2.66× | 1.00× | 82.1% | 90.7% | ✅ |
| Q4 | proposed | 20 | 59.69 / 64.26 | 60.45 ± 2.42 | [59.32, 61.58] | 6.66× | 2.50× | 82.1% | 90.7% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (2.91 ms) · Q2: **etl** (3.00 ms) · Q3: **etl** (7.00 ms) · Q4: **etl** (4.00 ms).

### 5.5 `run-20261201-044105-pilot-localhost-warm` — pilot · SF1 · localhost · warm · n=10

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 10 | 1.00 / 1.00 | 0.90 ± 0.32 | [0.67, 1.13] | 332.32× | 0.95× | 99.9% | 100.0% | ✅ |
| Q1 | etl | 10 | 1.00 / 1.00 | 1.00 ± 0.00 | [1.00, 1.00] | 332.32× | 0.95× | 99.9% | 100.0% | ✅ |
| Q1 | no_pushdown | 10 | 332.32 / 353.59 | 336.74 ± 11.24 | [328.70, 344.77] | 1.00× | 0.00× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 10 | 0.95 / 1.04 | 0.93 ± 0.08 | [0.88, 0.99] | 349.07× | 1.00× | 99.9% | 99.9% | ✅ |
| Q1 | proposed | 10 | 0.82 / 0.91 | 0.80 ± 0.10 | [0.72, 0.87] | 406.75× | 1.17× | 99.9% | 99.9% | ✅ |
| Q2 | etl | 10 | 1.00 / 1.00 | 0.90 ± 0.32 | [0.67, 1.13] | — | — | — | — | ✅ |
| Q2 | proposed | 10 | 5939.71 / 6051.72 | 5965.50 ± 55.75 | [5925.62, 6005.38] | — | — | — | — | ✅ |
| Q3 | etl | 10 | 55.00 / 57.00 | 55.10 ± 1.66 | [53.91, 56.29] | — | — | — | — | ✅ |
| Q3 | proposed | 10 | 6589.67 / 6618.02 | 6588.06 ± 27.62 | [6568.30, 6607.82] | — | — | — | — | ✅ |
| Q4 | native | 10 | 706.00 / 728.75 | 708.80 ± 13.82 | [698.91, 718.69] | 6.51× | — | 89.9% | 94.9% | ✅ |
| Q4 | etl | 10 | 22.00 / 22.00 | 21.80 ± 0.42 | [21.50, 22.10] | 209.03× | — | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 10 | 4598.71 / 4869.97 | 4603.21 ± 175.65 | [4477.55, 4728.86] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q4 | proposed | 10 | 626.90 / 658.99 | 627.46 ± 22.30 | [611.51, 643.41] | 7.34× | — | 81.4% | 89.9% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (0.82 ms) · Q2: **etl** (1.00 ms) · Q3: **etl** (55.00 ms) · Q4: **etl** (22.00 ms).

### 5.6 `run-20261201-023634-pilot-localhost-warm` — pilot · SF0.5 · localhost · warm · n=10

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 10 | 1.00 / 1.00 | 0.80 ± 0.42 | [0.50, 1.10] | 155.33× | 1.13× | 99.9% | 99.9% | ✅ |
| Q1 | etl | 10 | 0.50 / 1.00 | 0.50 ± 0.53 | [0.12, 0.88] | 310.66× | 2.25× | 99.9% | 99.9% | ✅ |
| Q1 | no_pushdown | 10 | 155.33 / 160.66 | 155.61 ± 3.38 | [153.19, 158.03] | 1.00× | 0.01× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 10 | 1.13 / 1.28 | 1.07 ± 0.21 | [0.92, 1.22] | 138.01× | 1.00× | 99.9% | 99.9% | ✅ |
| Q1 | proposed | 10 | 0.73 / 0.89 | 0.77 ± 0.08 | [0.71, 0.83] | 211.48× | 1.53× | 99.9% | 99.9% | ✅ |
| Q2 | native | 0 | — / — | — ± — | [—, —] | — | — | — | — | ⛔ |
| Q2 | etl | 10 | 1.00 / 1.00 | 0.80 ± 0.42 | [0.50, 1.10] | 5204.11× | 4969.41× | 100.0% | 100.0% | ✅ |
| Q2 | no_pushdown | 10 | 5204.11 / 5762.26 | 5163.01 ± 475.68 | [4822.72, 5503.29] | 1.00× | 0.95× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 10 | 4969.41 / 5293.97 | 5052.93 ± 148.12 | [4946.98, 5158.89] | 1.05× | 1.00× | 47.1% | 55.7% | ✅ |
| Q2 | proposed | 10 | 2828.90 / 2953.99 | 2838.23 ± 67.30 | [2790.08, 2886.37] | 1.84× | 1.76× | 47.1% | 55.7% | ✅ |
| Q3 | native | 0 | — / — | — ± — | [—, —] | — | — | — | — | ⛔ |
| Q3 | etl | 10 | 22.50 / 23.00 | 22.50 ± 0.53 | [22.12, 22.88] | 501.61× | — | 100.0% | 100.0% | ✅ |
| Q3 | no_pushdown | 10 | 11286.32 / 12258.76 | 11447.92 ± 454.99 | [11122.44, 11773.40] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 0 | — / — | — ± — | [—, —] | — | — | — | — | ⛔ |
| Q3 | proposed | 10 | 2963.42 / 3400.92 | 3048.03 ± 190.26 | [2911.93, 3184.13] | 3.81× | — | 71.1% | 82.0% | ✅ |
| Q4 | native | 10 | 767.00 / 903.20 | 782.60 ± 69.98 | [732.54, 832.66] | 2.48× | 3.99× | 90.3% | 95.2% | ✅ |
| Q4 | etl | 10 | 7.50 / 8.00 | 7.50 ± 0.53 | [7.12, 7.88] | 254.10× | 407.82× | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 10 | 1905.78 / 1994.00 | 1920.07 ± 53.86 | [1881.54, 1958.59] | 1.00× | 1.60× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 10 | 3058.68 / 3426.07 | 3146.24 ± 178.72 | [3018.40, 3274.09] | 0.62× | 1.00× | 81.8% | 90.4% | ✅ |
| Q4 | proposed | 10 | 613.93 / 686.78 | 624.38 ± 41.62 | [594.61, 654.15] | 3.10× | 4.98× | 81.8% | 90.4% | ✅ |

**Tercepat per skenario:** Q1: **etl** (0.50 ms) · Q2: **etl** (1.00 ms) · Q3: **etl** (22.50 ms) · Q4: **etl** (7.50 ms).

### 5.7 `run-20261130-185002-pilot-localhost-warm` — pilot · SF0.1 · localhost · warm · n=10

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 10 | 1.00 / 1.00 | 0.80 ± 0.42 | [0.50, 1.10] | 27.33× | 0.74× | 99.3% | 99.5% | ✅ |
| Q1 | etl | 10 | 1.00 / 1.00 | 0.90 ± 0.32 | [0.67, 1.13] | 27.33× | 0.74× | 99.3% | 99.5% | ✅ |
| Q1 | no_pushdown | 10 | 27.33 / 28.95 | 27.10 ± 1.46 | [26.06, 28.14] | 1.00× | 0.03× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 10 | 0.74 / 0.79 | 0.74 ± 0.05 | [0.70, 0.77] | 37.03× | 1.00× | 99.3% | 99.3% | ✅ |
| Q1 | proposed | 10 | 0.60 / 0.76 | 0.60 ± 0.11 | [0.52, 0.68] | 45.66× | 1.23× | 99.3% | 99.3% | ✅ |
| Q2 | native | 10 | 9331.50 / 9371.05 | 9331.20 ± 27.84 | [9311.28, 9351.12] | 0.06× | 0.07× | 78.2% | 61.7% | ✅ |
| Q2 | etl | 10 | 1.00 / 1.00 | 0.70 ± 0.48 | [0.35, 1.05] | 603.11× | 627.94× | 100.0% | 99.9% | ✅ |
| Q2 | no_pushdown | 10 | 603.11 / 693.25 | 616.26 ± 48.16 | [581.80, 650.71] | 1.00× | 1.04× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 10 | 627.94 / 687.41 | 639.66 ± 28.82 | [619.05, 660.28] | 0.96× | 1.00× | 47.4% | 56.0% | ✅ |
| Q2 | proposed | 10 | 551.74 / 562.28 | 550.48 ± 8.65 | [544.29, 556.66] | 1.09× | 1.14× | 47.4% | 56.0% | ✅ |
| Q3 | native | 10 | 9609.50 / 9657.65 | 9616.20 ± 29.81 | [9594.88, 9637.52] | 0.19× | 0.10× | 86.5% | 85.4% | ✅ |
| Q3 | etl | 10 | 4.00 / 5.00 | 4.40 ± 0.52 | [4.03, 4.77] | 453.02× | 241.49× | 100.0% | 100.0% | ✅ |
| Q3 | no_pushdown | 10 | 1812.09 / 1849.47 | 1810.66 ± 27.91 | [1790.69, 1830.63] | 1.00× | 0.53× | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 10 | 965.95 / 1118.35 | 1009.33 ± 85.18 | [948.39, 1070.27] | 1.88× | 1.00× | 71.2% | 82.1% | ✅ |
| Q3 | proposed | 10 | 503.45 / 531.12 | 508.53 ± 14.82 | [497.93, 519.13] | 3.60× | 1.92× | 71.2% | 82.1% | ✅ |
| Q4 | native | 10 | 67.00 / 73.55 | 68.30 ± 3.86 | [65.54, 71.06] | 5.17× | 1.97× | 90.5% | 95.3% | ✅ |
| Q4 | etl | 10 | 2.00 / 2.00 | 1.70 ± 0.48 | [1.35, 2.05] | 173.35× | 66.08× | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 10 | 346.70 / 355.84 | 345.87 ± 9.73 | [338.91, 352.83] | 1.00× | 0.38× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 10 | 132.17 / 143.46 | 132.58 ± 8.38 | [126.58, 138.57] | 2.62× | 1.00× | 82.1% | 90.7% | ✅ |
| Q4 | proposed | 10 | 52.95 / 60.30 | 54.33 ± 3.80 | [51.62, 57.05] | 6.55× | 2.50× | 82.1% | 90.7% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (0.60 ms) · Q2: **etl** (1.00 ms) · Q3: **etl** (4.00 ms) · Q4: **etl** (2.00 ms).

### 5.8 `run-20261130-184806-pilot-localhost-warm` — pilot · SF0.01 · localhost · warm · n=10

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | native | 10 | 1.00 / 1.00 | 0.90 ± 0.32 | [0.67, 1.13] | 3.07× | 0.81× | 93.3% | 95.3% | ✅ |
| Q1 | etl | 10 | 1.00 / 1.00 | 1.00 ± 0.00 | [1.00, 1.00] | 3.07× | 0.81× | 93.3% | 95.3% | ✅ |
| Q1 | no_pushdown | 10 | 3.07 / 3.17 | 3.07 ± 0.07 | [3.01, 3.12] | 1.00× | 0.26× | 0.0% | 0.0% | ✅ |
| Q1 | nested_loop | 10 | 0.81 / 1.04 | 0.83 ± 0.13 | [0.74, 0.92] | 3.80× | 1.00× | 93.3% | 93.4% | ✅ |
| Q1 | proposed | 10 | 0.63 / 0.81 | 0.66 ± 0.09 | [0.59, 0.72] | 4.87× | 1.28× | 93.3% | 93.4% | ✅ |
| Q2 | native | 10 | 927.50 / 950.35 | 931.10 ± 12.78 | [921.96, 940.24] | 0.06× | 0.06× | 78.7% | 62.5% | ✅ |
| Q2 | etl | 10 | 1.00 / 1.00 | 0.70 ± 0.48 | [0.35, 1.05] | 57.53× | 56.88× | 99.7% | 99.2% | ✅ |
| Q2 | no_pushdown | 10 | 57.53 / 66.38 | 58.50 ± 5.23 | [54.75, 62.24] | 1.00× | 0.99× | 0.0% | 0.0% | ✅ |
| Q2 | nested_loop | 10 | 56.88 / 60.89 | 57.04 ± 2.58 | [55.19, 58.89] | 1.01× | 1.00× | 47.4% | 55.8% | ✅ |
| Q2 | proposed | 10 | 56.71 / 62.20 | 57.49 ± 3.11 | [55.27, 59.72] | 1.01× | 1.00× | 47.4% | 55.8% | ✅ |
| Q3 | native | 10 | 958.00 / 997.50 | 968.20 ± 18.03 | [955.30, 981.10] | 0.20× | 0.06× | 86.6% | 85.5% | ✅ |
| Q3 | etl | 10 | 1.00 / 1.55 | 1.10 ± 0.32 | [0.87, 1.33] | 194.73× | 60.73× | 99.9% | 99.9% | ✅ |
| Q3 | no_pushdown | 10 | 194.73 / 205.85 | 193.47 ± 9.86 | [186.42, 200.53] | 1.00× | 0.31× | 0.0% | 0.0% | ✅ |
| Q3 | nested_loop | 10 | 60.73 / 65.54 | 61.11 ± 3.33 | [58.73, 63.49] | 3.21× | 1.00× | 71.2% | 82.2% | ✅ |
| Q3 | proposed | 10 | 56.70 / 62.46 | 57.24 ± 2.94 | [55.14, 59.34] | 3.43× | 1.07× | 71.2% | 82.2% | ✅ |
| Q4 | native | 10 | 9.00 / 10.65 | 9.10 ± 1.10 | [8.31, 9.89] | 3.61× | 0.83× | 90.5% | 95.4% | ✅ |
| Q4 | etl | 10 | 1.00 / 1.00 | 0.60 ± 0.52 | [0.23, 0.97] | 32.53× | 7.48× | 100.0% | 100.0% | ✅ |
| Q4 | no_pushdown | 10 | 32.53 / 37.69 | 33.15 ± 2.63 | [31.27, 35.03] | 1.00× | 0.23× | 0.0% | 0.0% | ✅ |
| Q4 | nested_loop | 10 | 7.48 / 9.38 | 7.64 ± 1.12 | [6.84, 8.44] | 4.35× | 1.00× | 82.1% | 90.8% | ✅ |
| Q4 | proposed | 10 | 6.98 / 12.17 | 8.08 ± 2.43 | [6.34, 9.81] | 4.66× | 1.07× | 82.1% | 90.8% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (0.63 ms) · Q2: **etl** (1.00 ms) · Q3: **etl** (1.00 ms) · Q4: **etl** (1.00 ms).

### 5.9 `run-20261130-180956-smoke-localhost-warm` — smoke · SF0.01 · localhost · warm · n=5

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | no_pushdown | 5 | 3.63 / 4.54 | 3.80 ± 0.54 | [3.13, 4.47] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q1 | proposed | 5 | 0.77 / 0.83 | 0.79 ± 0.03 | [0.75, 0.83] | 4.69× | — | 93.3% | 93.4% | ✅ |
| Q2 | no_pushdown | 5 | 63.98 / 78.89 | 67.15 ± 8.97 | [56.01, 78.28] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q2 | proposed | 5 | 62.12 / 63.54 | 60.49 ± 3.43 | [56.23, 64.75] | 1.03× | — | 47.4% | 55.8% | ✅ |
| Q3 | no_pushdown | 5 | 193.19 / 197.83 | 189.38 ± 9.09 | [178.09, 200.67] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q3 | proposed | 5 | 67.42 / 68.10 | 65.16 ± 3.68 | [60.59, 69.72] | 2.87× | — | 71.2% | 82.2% | ✅ |
| Q4 | no_pushdown | 5 | 35.27 / 36.00 | 34.66 ± 1.99 | [32.19, 37.12] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q4 | proposed | 5 | 6.99 / 8.51 | 7.22 ± 0.97 | [6.01, 8.43] | 5.05× | — | 82.1% | 90.8% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (0.77 ms) · Q2: **proposed** (62.12 ms) · Q3: **proposed** (67.42 ms) · Q4: **proposed** (6.99 ms).

### 5.10 `run-20261130-180809-smoke-localhost-warm` — smoke · SF0.01 · localhost · warm · n=5

| Skenario | Strategi | n | p50 / p95 (ms) | mean ± sd | CI95 | Speedup vs no_pushdown | Speedup vs nested_loop | rows↓ | bytes↓ | Correctness |
|---|---|---|---|---|---|---|---|---|---|---|
| Q1 | no_pushdown | 5 | 4.33 / 5.15 | 4.28 ± 0.88 | [3.18, 5.37] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q1 | proposed | 5 | 1.09 / 1.25 | 1.10 ± 0.14 | [0.93, 1.27] | 3.96× | — | 93.3% | 93.4% | ✅ |
| Q2 | no_pushdown | 5 | 63.86 / 88.63 | 69.86 ± 13.64 | [52.93, 86.80] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q2 | proposed | 5 | 58.82 / 62.54 | 59.07 ± 2.99 | [55.36, 62.78] | 1.09× | — | 47.4% | 55.8% | ✅ |
| Q3 | no_pushdown | 5 | 189.85 / 192.37 | 186.96 ± 6.47 | [178.94, 194.99] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q3 | proposed | 5 | 63.36 / 68.23 | 62.90 ± 4.48 | [57.33, 68.46] | 3.00× | — | 71.2% | 82.2% | ✅ |
| Q4 | no_pushdown | 5 | 32.04 / 39.44 | 34.32 ± 4.13 | [29.19, 39.44] | 1.00× | — | 0.0% | 0.0% | ✅ |
| Q4 | proposed | 5 | 6.99 / 7.41 | 7.00 ± 0.32 | [6.60, 7.39] | 4.58× | — | 82.1% | 90.8% | ✅ |

**Tercepat per skenario:** Q1: **proposed** (1.09 ms) · Q2: **proposed** (58.82 ms) · Q3: **proposed** (63.36 ms) · Q4: **proposed** (6.99 ms).

---

## 6. Efektivitas Pushdown & Reduksi Transfer

Reduksi dihitung terhadap strategi `no_pushdown` (S3) yang sengaja tidak mendorong predicate/limit. Nilai bersifat **proporsional terhadap skala** (lihat §4.2).

| Run | SF | Skenario | rows↓ | bytes↓ | rowsScanned | bytesTransferred |
|---|---|---|---|---|---|---|
| `run-20261130-184806-pilot-localhost-warm` | SF0.01 | Q1 | 93.3% | 93.4% | 1000 | 152720 |
| `run-20261130-184806-pilot-localhost-warm` | SF0.01 | Q2 | 47.4% | 55.8% | 173680 | 9010730 |
| `run-20261130-184806-pilot-localhost-warm` | SF0.01 | Q3 | 71.2% | 82.2% | 284100 | 17976490 |
| `run-20261130-184806-pilot-localhost-warm` | SF0.01 | Q4 | 82.1% | 90.8% | 32140 | 1502520 |
| `run-20261130-185002-pilot-localhost-warm` | SF0.1 | Q1 | 99.3% | 99.3% | 1000 | 153750 |
| `run-20261130-185002-pilot-localhost-warm` | SF0.1 | Q2 | 47.4% | 56.0% | 1735220 | 91846390 |
| `run-20261130-185002-pilot-localhost-warm` | SF0.1 | Q3 | 71.2% | 82.1% | 2839420 | 183015780 |
| `run-20261130-185002-pilot-localhost-warm` | SF0.1 | Q4 | 82.1% | 90.7% | 322860 | 15516030 |
| `run-20261130-203455-pilot-netem-warm` | SF0.1 | Q1 | 99.3% | 99.3% | 2000 | 307500 |
| `run-20261130-203455-pilot-netem-warm` | SF0.1 | Q2 | 47.4% | 56.0% | 3470440 | 183692780 |
| `run-20261130-203455-pilot-netem-warm` | SF0.1 | Q3 | 71.2% | 82.1% | 5678840 | 366031560 |
| `run-20261130-203455-pilot-netem-warm` | SF0.1 | Q4 | 82.1% | 90.7% | 645720 | 31032060 |
| `run-20261130-204704-pilot-localhost-warm` | SF0.1 | Q1 | 99.3% | 99.3% | 2000 | 307500 |
| `run-20261130-204704-pilot-localhost-warm` | SF0.1 | Q2 | 47.4% | 56.0% | 3470440 | 183692780 |
| `run-20261130-204704-pilot-localhost-warm` | SF0.1 | Q3 | 71.2% | 82.1% | 5678840 | 366031560 |
| `run-20261130-204704-pilot-localhost-warm` | SF0.1 | Q4 | 82.1% | 90.7% | 645720 | 31032060 |
| `run-20261130-205920-pilot-localhost-warm` | SF0.01 | Q1 | 93.3% | 93.4% | 2000 | 305440 |
| `run-20261130-205920-pilot-localhost-warm` | SF0.01 | Q2 | 47.4% | 55.8% | 347360 | 18021460 |
| `run-20261130-205920-pilot-localhost-warm` | SF0.01 | Q3 | 71.2% | 82.2% | 568200 | 35952980 |
| `run-20261130-205920-pilot-localhost-warm` | SF0.01 | Q4 | 82.1% | 90.8% | 64280 | 3005040 |
| `run-20261130-210128-pilot-netem-warm` | SF0.01 | Q1 | 93.3% | 93.4% | 2000 | 305440 |
| `run-20261130-210128-pilot-netem-warm` | SF0.01 | Q2 | 47.4% | 55.8% | 347360 | 18021460 |
| `run-20261130-210128-pilot-netem-warm` | SF0.01 | Q3 | 71.2% | 82.2% | 568200 | 35952980 |
| `run-20261130-210128-pilot-netem-warm` | SF0.01 | Q4 | 82.1% | 90.8% | 64280 | 3005040 |
| `run-20261201-023634-pilot-localhost-warm` | SF0.5 | Q1 | 99.9% | 99.9% | 1000 | 154410 |
| `run-20261201-023634-pilot-localhost-warm` | SF0.5 | Q2 | 47.1% | 55.7% | 8729710 | 470416450 |
| `run-20261201-023634-pilot-localhost-warm` | SF0.5 | Q3 | 71.1% | 82.0% | 14250710 | 930879220 |
| `run-20261201-023634-pilot-localhost-warm` | SF0.5 | Q4 | 81.8% | 90.4% | 1634430 | 80699320 |
| `run-20261201-044105-pilot-localhost-warm` | SF1 | Q1 | 99.9% | 99.9% | 1000 | 154860 |
| `run-20261201-044105-pilot-localhost-warm` | SF1 | Q2 | — | — | 17649400 | 959467330 |
| `run-20261201-044105-pilot-localhost-warm` | SF1 | Q3 | — | — | 28700670 | 1887293690 |
| `run-20261201-044105-pilot-localhost-warm` | SF1 | Q4 | 81.4% | 89.9% | 3344950 | 170619340 |

Terlihat pola konsisten: reduksi terbesar biasanya pada **Q1** (predikat selektif + limit pushdown), **Q4** (filter total/priority + agregasi mediator), dan **Q3** (filter quantity/segment/total).
**Q2** paling kecil reduksinya karena mediator tetap harus mengambil seluruh baris `order_ext`/`customer_ext` yang lolos filter status/segment di sisi Mongo, dan biaya dominan ada pada transfer/scan Mongo.

---

## 7. Jalur Tulis W1/W2 (semua run aktif)

Metrik tulis tidak bergantung pada skala baca; nilai dari run invalid tetap dicantumkan dengan tanda status, tetapi **agregat ringkas dihitung dari run valid saja**.

| Run | Net | Cache | Read valid | W1 p50/p95 (ms) | W1 staleness p50/p95 (ms) | W1 probe OK | W1 idempotensi OK | W2 p50/p95 (ms) | W2 recovery p50/p95 (ms) | Compensation | Retry OK | Bebas duplikasi |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `run-20261130-180809-smoke-localhost-warm` | localhost | warm | ✅ | 7.00 / 7.80 | 3.00 / 3.00 | 100.0% | 100.0% | 4.00 / 4.00 | 4.00 / 4.00 | 100.0% | 100.0% | 100.0% |
| `run-20261130-180956-smoke-localhost-warm` | localhost | warm | ✅ | 6.00 / 7.00 | 3.00 / 3.00 | 100.0% | 100.0% | 3.00 / 4.00 | 3.00 / 3.00 | 100.0% | 100.0% | 100.0% |
| `run-20261130-184806-pilot-localhost-warm` | localhost | warm | ✅ | 5.00 / 8.20 | 2.50 / 3.00 | 100.0% | 100.0% | 4.00 / 4.00 | 3.50 / 4.55 | 100.0% | 100.0% | 100.0% |
| `run-20261130-185002-pilot-localhost-warm` | localhost | warm | ✅ | 9.00 / 12.75 | 5.00 / 6.55 | 100.0% | 100.0% | 3.00 / 4.00 | 2.00 / 3.00 | 100.0% | 100.0% | 100.0% |
| `run-20261130-203455-pilot-netem-warm` | netem | warm | ✅ | 20.00 / 22.00 | 12.00 / 13.05 | 100.0% | 100.0% | 9.00 / 9.25 | 13.00 / 14.00 | 100.0% | 100.0% | 100.0% |
| `run-20261130-204704-pilot-localhost-warm` | localhost | warm | ✅ | 7.00 / 7.10 | 3.00 / 6.25 | 100.0% | 100.0% | 4.00 / 4.10 | 3.00 / 4.00 | 100.0% | 100.0% | 100.0% |
| `run-20261130-205920-pilot-localhost-warm` | localhost | warm | ✅ | 6.00 / 6.00 | 3.00 / 3.00 | 100.0% | 100.0% | 4.00 / 5.30 | 3.00 / 4.05 | 100.0% | 100.0% | 100.0% |
| `run-20261130-210128-pilot-netem-warm` | netem | warm | ✅ | 20.00 / 21.00 | 12.50 / 13.05 | 100.0% | 100.0% | 8.00 / 9.25 | 13.00 / 14.00 | 100.0% | 100.0% | 100.0% |
| `run-20261201-023634-pilot-localhost-warm` | localhost | warm | ✅⚠ | 6.00 / 7.55 | 3.00 / 3.55 | 100.0% | 100.0% | 4.00 / 8.85 | 7.00 / 16.55 | 100.0% | 100.0% | 100.0% |
| `run-20261201-031706-pilot-localhost-warm` | localhost | warm | ⛔ | 7.00 / 8.00 | 4.00 / 4.55 | 100.0% | 100.0% | 4.00 / 4.00 | 4.00 / 4.00 | 100.0% | 100.0% | 100.0% |
| `run-20261201-034451-pilot-localhost-warm` | localhost | warm | ⛔ | 6.50 / 7.00 | 3.00 / 5.10 | 100.0% | 100.0% | 4.00 / 4.00 | 3.00 / 4.00 | 100.0% | 100.0% | 100.0% |
| `run-20261201-044105-pilot-localhost-warm` | localhost | warm | ✅ | 8.00 / 9.55 | 4.00 / 4.55 | 100.0% | 100.0% | 4.00 / 4.55 | 3.00 / 4.00 | 100.0% | 100.0% | 100.0% |

**Ringkas (run valid):** W1 p50 5.00–20.00 ms (staleness p50 2.50–12.50 ms),
W2 p50 3.00–9.00 ms (recovery p50 2.00–13.00 ms);
compensation 100.0%, retry OK 100.0%, bebas duplikasi 100.0%, probe W1 100.0% — saga/outbox stabil lintas profil jaringan & cache.

---

## 8. Uji Statistik Non-Parametrik (run valid)

Mann-Whitney U dua sisi (koreksi tie + kontinuitas, normal approximation) `proposed` vs `no_pushdown` / vs `nested_loop`; Kruskal-Wallis untuk 5 strategi. α=0,05; effect size rank-biserial (negatif = `proposed` lebih cepat).

**`run-20261130-180809-smoke-localhost-warm`** (n=5 per sel, 8 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 0.0122 / -1 / ✅ | — | 0.0090 / ✅ |
| Q2 | 0.0367 / -0.84 / ✅ | — | 0.0283 / ✅ |
| Q3 | 0.0122 / -1 / ✅ | — | 0.0090 / ✅ |
| Q4 | 0.0122 / -1 / ✅ | — | 0.0090 / ✅ |

**`run-20261130-180956-smoke-localhost-warm`** (n=5 per sel, 8 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 0.0122 / -1 / ✅ | — | 0.0090 / ✅ |
| Q2 | 0.1437 / -0.6 / — | — | 0.1172 / — |
| Q3 | 0.0122 / -1 / ✅ | — | 0.0090 / ✅ |
| Q4 | 0.0122 / -1 / ✅ | — | 0.0090 / ✅ |

**`run-20261130-184806-pilot-localhost-warm`** (n=10 per sel, 12 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 1.83e-4 / -1 / ✅ | 0.0022 / -0.82 / ✅ | 3.34e-8 / ✅ |
| Q2 | 0.6776 / -0.12 / — | 0.7913 / 0.08 / — | 1.15e-7 / ✅ |
| Q3 | 1.83e-4 / -1 / ✅ | 0.0173 / -0.64 / ✅ | 2.54e-9 / ✅ |
| Q4 | 1.83e-4 / -1 / ✅ | 0.9097 / -0.04 / — | 2.78e-8 / ✅ |

**`run-20261130-185002-pilot-localhost-warm`** (n=10 per sel, 12 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 1.83e-4 / -1 / ✅ | 0.0091 / -0.7 / ✅ | 3.64e-7 / ✅ |
| Q2 | 1.83e-4 / -1 / ✅ | 1.83e-4 / -1 / ✅ | 2.47e-9 / ✅ |
| Q3 | 1.83e-4 / -1 / ✅ | 1.83e-4 / -1 / ✅ | 1.41e-9 / ✅ |
| Q4 | 1.83e-4 / -1 / ✅ | 1.83e-4 / -1 / ✅ | 1.38e-9 / ✅ |

**`run-20261130-203455-pilot-netem-warm`** (n=20 per sel, 12 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 6.79e-8 / -1 / ✅ | 0.1075 / -0.3 / — | 2.58e-11 / ✅ |
| Q2 | 9.17e-8 / -0.99 / ✅ | 4.54e-7 / -0.935 / ✅ | 3.09e-19 / ✅ |
| Q3 | 6.80e-8 / -1 / ✅ | 6.80e-8 / -1 / ✅ | 9.16e-20 / ✅ |
| Q4 | 6.80e-8 / -1 / ✅ | 6.80e-8 / -1 / ✅ | 8.74e-20 / ✅ |

**`run-20261130-204704-pilot-localhost-warm`** (n=20 per sel, 12 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 6.80e-8 / -1 / ✅ | 9.79e-5 / 0.722 / ✅ | 9.19e-12 / ✅ |
| Q2 | 6.80e-8 / -1 / ✅ | 6.80e-8 / -1 / ✅ | 4.03e-19 / ✅ |
| Q3 | 6.80e-8 / -1 / ✅ | 6.80e-8 / -1 / ✅ | 8.83e-20 / ✅ |
| Q4 | 6.80e-8 / -1 / ✅ | 6.80e-8 / -1 / ✅ | 9.93e-20 / ✅ |

**`run-20261130-205920-pilot-localhost-warm`** (n=20 per sel, 12 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 6.79e-8 / -1 / ✅ | 0.6167 / -0.095 / — | 6.85e-13 / ✅ |
| Q2 | 0.0020 / -0.575 / ✅ | 0.3104 / -0.19 / — | 1.15e-16 / ✅ |
| Q3 | 6.80e-8 / -1 / ✅ | 4.16e-4 / -0.655 / ✅ | 3.22e-19 / ✅ |
| Q4 | 6.80e-8 / -1 / ✅ | 0.3793 / -0.165 / — | 3.09e-17 / ✅ |

**`run-20261130-210128-pilot-netem-warm`** (n=20 per sel, 12 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 6.78e-8 / -1 / ✅ | 0.2853 / 0.2 / — | 4.34e-11 / ✅ |
| Q2 | 6.61e-5 / -0.74 / ✅ | 0.0167 / -0.445 / ✅ | 2.33e-17 / ✅ |
| Q3 | 6.80e-8 / -1 / ✅ | 3.75e-4 / -0.66 / ✅ | 3.17e-19 / ✅ |
| Q4 | 6.80e-8 / -1 / ✅ | 0.0018 / -0.58 / ✅ | 3.87e-19 / ✅ |

**`run-20261201-023634-pilot-localhost-warm`** (n=10 per sel, 11 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 1.83e-4 / -1 / ✅ | 0.0017 / -0.84 / ✅ | 2.19e-6 / ✅ |
| Q2 | 1.83e-4 / -1 / ✅ | 1.83e-4 / -1 / ✅ | 2.73e-7 / ✅ |
| Q3 | 1.83e-4 / -1 / ✅ | — | 2.22e-6 / ✅ |
| Q4 | 1.83e-4 / -1 / ✅ | 1.83e-4 / -1 / ✅ | 1.55e-9 / ✅ |

**`run-20261201-044105-pilot-localhost-warm`** (n=10 per sel, 7 uji):

| Skenario | MWU vs no_pushdown (p / r / sig) | MWU vs nested_loop (p / r / sig) | KW 5 strategi (p / sig) |
|---|---|---|---|
| Q1 | 1.83e-4 / -1 / ✅ | 0.0140 / -0.66 / ✅ | 1.22e-7 / ✅ |
| Q2 | — | — | 7.41e-5 / ✅ |
| Q3 | — | — | 1.48e-4 / ✅ |
| Q4 | 1.83e-4 / -1 / ✅ | — | 4.87e-8 / ✅ |

**Catatan:** dengan 4 skenario × 2 uji = 8 uji per run, koreksi Bonferroni α=0,05/8≈0,00625 tetap dapat dipakai; pada n kecil beberapa uji menghasilkan p>0,05.
Uji bersifat *asymptotic*; effect size (mis. −1,00 = seluruh sampel `proposed` lebih kecil) lebih informatif daripada p-value semata bila n terbatas.

---

## 9. Diskusi & Interpretasi

1. **Pushdown + hash join menguntungkan**: S5 `proposed` vs S3 `no_pushdown` signifikan pada 28/30 uji MWU di run localhost valid (§8); arah effect size konsisten menguntungkan `proposed` pada skenario dengan predikat/limit/agregasi.
2. **Q2 adalah kasus terbatas**: sumber dominan adalah scan/filter MongoDB (`order_ext` + `customer_ext`), sedangkan join hash terjadi di mediator setelah transfer; karena itu gain jauh lebih kecil daripada Q1/Q3/Q4.
3. **S2 `etl` cepat pada Q2–Q4 SF0.1** (p50 1.00–5.00 ms) karena semua entitas sudah termaterialisasi di PostgreSQL; pada Q1 (`proposed` 0.84 ms) strategi pushdown mendekati overhead tetap. Kontribusi mediator bukan menggantikan materialisasi, melainkan menghindari materialisasi penuh untuk kueri ad-hoc/bervariasi — argumen ini perlu diekspos di Bab IV.
4. **S1 `native` menjadi batas atas biaya**: Q2/Q3 SF0.1 mencapai 9572.00–9822.00 ms karena langkah per sumber dijalankan sekuensial + merge client-side; ini justru memperkuat motivasi mediator.
5. **Jaringan:** perbandingan baca localhost vs netem tersedia dan valid (§4.4): latensi netem 1.11× localhost (median `proposed`), dan jalur tulis menunjukkan delay 2 ms yang jelas.
6. **Cold cache:** tidak ada pasangan cold/warm pada set aktif; klaim cold/warm harus dibatasi atau ditopang protokol drop buffer/restart DBMS (di luar scope generator).
7. **Variabilitas & replikasi:** dua run dengan konfigurasi identik (`run-20261130-180809-smoke-localhost-warm` vs `run-20261130-180956-smoke-localhost-warm`) berbeda pada p50 `proposed`/`no_pushdown` hingga 29.25% (median 6.0%), menegaskan pentingnya n besar + CI. Klaim perbandingan antar-strategi harus memakai effect size + CI dan jumlah iterasi sesuai rancangan.
8. **Integritas hasil:** 3 run aktif INVALID dikeluarkan dari statistik; 5 run diarsipkan (3× Mismatch SF · 2× Kontaminasi netem) dan tidak dianalisis. Gate correctness + guard jaringan bekerja sebagai mekanisme Quality Control, sekaligus menegaskan perlunya data-state gate di protokol run.
9. **Implikasi untuk Bab IV:** tabel siap-pakai dapat diambil dari §5 (per strategi), §6 (pushdown/transfer), §7 (W1/W2), §8 (statistik), §4.2 (skala SF0.01 vs SF0.1), §4.2b (kurva scale-up SF0.01→0.1→0.5→1), §4.4 (localhost vs netem); laporkan Q1 dalam milidetik absolut dan sertakan keterbatasan cold cache, k6 custom, serta single-node.
10. **Kurva scale-up & batas baseline (Tahap D):** run SF0.5 dan SF1 memperpanjang kurva dari SF0.01/0.1 (§4.2b). `proposed` tetap 100% lulus checksum oracle di semua skala, tetapi baseline `native`/`nested_loop`/`no_pushdown` mencapai batas fisik single-node: pada SF0.5 sel `q2__native`, `q3__native`, `q3__nested_loop` gagal 10/10 karena timeout klien ±20 s; pada SF1 sel heavy (Q2/Q3 baseline + Q4 `nested_loop`) tidak dapat diselesaikan aman — percobaan penuh dihentikan watchdog RAM dan run utama dibatasi 15 sel. Ini adalah **bukti empiris** bahwa baseline tanpa pushdown/streaming tidak layak pada skala besar, sekaligus batas validitas klaim: jangan mengklaim speedup pada sel yang tidak terukur, dan sebutkan n=10 (bukan n=20) untuk SF0.5/SF1 serta cakupan baseline SF1 yang parsial.

---

## 10. Rekomendasi & Langkah Perbaikan

1. **Jaga guard data-state & reverse-netem tetap aktif** di `orchestration/run_matrix.sh`: sebelum kombinasi SF/netem dijalankan, verifikasi row count DB == ekspektasi SF dan profil mediator aktual sesuai label network — mencegah run tidak valid seperti yang diarsipkan di §11.4.
2. **Verifikasi tiap run baru** dengan generator ini: kolom “Profil mediator” & “Status jaringan” (§2) dan seksi §3.3 harus menunjukkan `✅ cocok`; run dengan mismatch otomatis dikeluarkan dari statistik.
3. **Ulangi kombinasi yang belum bersih** setelah memuat data SF yang sesuai:

```bash
# Muat dataset SF yang diminta (idempoten) sebelum run
bun run scripts/datasets/load-all.ts --sf 0.1 && bun run scripts/datasets/load-etl.ts --sf 0.1

# Matriks pilot/full — pastikan label network == profil mediator
DV_PROFILE=localhost bash orchestration/start_mediator.sh restart
bash orchestration/run_matrix.sh pilot --sf 0.1 --network localhost --cache warm --warmup 5 --iters 20 --seed 42

# Netem (hanya bila sudo tersedia) lalu WAJIB dimatikan kembali
bash orchestration/sudo_netem.sh on 2ms 1gbit
DV_PROFILE=netem bash orchestration/start_mediator.sh restart
bash orchestration/run_matrix.sh pilot --sf 0.1 --network netem --cache warm --warmup 5 --iters 20 --seed 42
bash orchestration/sudo_netem.sh off
```

4. **Tingkatkan iterasi** untuk klaim signifikansi: `--warmup 5 --iters 20..30` untuk kelima strategi; simpan `meta.json` (seed/urutan) agar dapat diaudit.
5. **Hindari `--cache cold` dengan warmup>0** (mode cold tidak murni); bila ingin klaim cache, restart kontainer DBMS (bukan `compose down`!) + `drop_caches` sebelum sel, atau dokumentasikan sebagai batasan.
6. **Sel heavy baseline SF1 (Q2/Q3 `native`/`no_pushdown`/`nested_loop`, Q4 `nested_loop`)**: saat ini sengaja tidak dieksekusi pada run utama (guard RAM `DV_MAX_CELLS=15`) dan tidak dapat diselesaikan pada percobaan penuh. Bila ingin melengkapi kurva baseline SF1, jalankan hanya saat headroom RAM host ≥6 GiB dengan watchdog (kill mediator bila `available < 1 GiB`), `DV_CELL_TIMEOUT_MS=300000`, dan ekspektasi dokumentasi: sel-sel ini kemungkinan besar timeout/HTTP 503 — catat sebagai batas, bukan kegagalan dataset.
7. **Sertakan laporan ini sebagai lampiran reproducible**: `results/` di-ignore git; simpan `summary.json/csv/md` per run sebagai artefak eksternal dan catat commit `0e506fa` di Bab IV. Dokumen ini dapat diregenerasi kapan saja dengan `bun run scripts/harness/report.ts`.

---

## 11. Lampiran

### 11.1 Artefak per Run

| Run ID | meta.json | raw.jsonl | summary.json | summary.csv | summary.md |
|---|---|---|---|---|---|
| `run-20261130-180809-smoke-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-180956-smoke-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-184806-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-185002-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-203455-pilot-netem-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-204704-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-205920-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261130-210128-pilot-netem-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261201-023634-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261201-031706-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261201-032722-pilot-localhost-warm` | ✅ | ✅ | — | — | — |
| `run-20261201-034451-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `run-20261201-044105-pilot-localhost-warm` | ✅ | ✅ | ✅ | ✅ | ✅ |

### 11.2 Provenans per Run

| Run ID | createdAt (UTC) | commit | k6 | warm+iter | seed | Sel (selesai/rencana) |
|---|---|---|---|---|---|---|
| `run-20261130-180809-smoke-localhost-warm` | 2026-11-30T18:08:09.275Z | 0b5f542 | k6 v2.4.0 | 2+5 | 42 | 10/10 |
| `run-20261130-180956-smoke-localhost-warm` | 2026-11-30T18:09:56.507Z | 0b5f542 | k6 v2.4.0 | 2+5 | 42 | 10/10 |
| `run-20261130-184806-pilot-localhost-warm` | 2026-11-30T18:48:06.984Z | 37a12e3 | k6 v2.4.0 | 5+10 | 42 | 22/22 |
| `run-20261130-185002-pilot-localhost-warm` | 2026-11-30T18:50:03.001Z | 37a12e3 | k6 v2.4.0 | 5+10 | 42 | 22/22 |
| `run-20261130-203455-pilot-netem-warm` | 2026-11-30T20:34:55.915Z | 76c1f66 | k6 v2.4.0 | 5+20 | 42 | 22/22 |
| `run-20261130-204704-pilot-localhost-warm` | 2026-11-30T20:47:05.015Z | 76c1f66 | k6 v2.4.0 | 5+20 | 42 | 22/22 |
| `run-20261130-205920-pilot-localhost-warm` | 2026-11-30T20:59:20.643Z | 76c1f66 | k6 v2.4.0 | 5+20 | 42 | 22/22 |
| `run-20261130-210128-pilot-netem-warm` | 2026-11-30T21:01:28.542Z | 76c1f66 | k6 v2.4.0 | 5+20 | 42 | 22/22 |
| `run-20261201-023634-pilot-localhost-warm` | 2026-12-01T02:36:34.500Z | 0e506fa | k6 v2.4.0 | 3+10 | 42 | 22/22 |
| `run-20261201-031706-pilot-localhost-warm` | 2026-12-01T03:17:06.850Z | 0e506fa | k6 v2.4.0 | 3+10 | 23348 | 8/22 |
| `run-20261201-032722-pilot-localhost-warm` | 2026-12-01T03:27:22.882Z | 0e506fa | k6 v2.4.0 | 3+10 | 53886 | 0/22 |
| `run-20261201-034451-pilot-localhost-warm` | 2026-12-01T03:44:51.624Z | 0e506fa | k6 v2.4.0 | 3+10 | 53886 | 16/22 |
| `run-20261201-044105-pilot-localhost-warm` | 2026-12-01T04:41:05.434Z | 0e506fa | k6 v2.4.0 | 3+10 | 53886 | 15/15 |

### 11.3 Cara Meregenerasi Dokumen & Statistik

Dokumen ini **diregenerasi otomatis** dari `results/run-*/` (tidak memerlukan koneksi DBMS/mediator):

```bash
bun run scripts/harness/report.ts
```

Ringkasan tiap run dapat dihitung ulang dari `raw.jsonl`:

```bash
bun run scripts/harness/summarize.ts --input results/<run_id>/raw.jsonl --out results/<run_id>/summary
```

Dokumen perbandingan ini digenerate dari `results/<run_id>/summary/summary.json` + diagnosa `raw.jsonl` + `meta.json` pada snapshot 1 Des 2026, 12.14 WIB (Asia/Jakarta).

---

### 11.4 Run Diarsipkan (tidak dianalisis)

Run berikut berada di `results/_archive_invalid/` dan **tidak dianalisis** dalam laporan ini (tidak dihitung pada agregat, tabel strategi, maupun uji statistik). Generator hanya membaca metadata + penghitung validitas ringkasan untuk klasifikasi; statistik sel tidak dibaca ulang.

| Run ID | Konfigurasi | Kategori | Profil mediator | Status jaringan | Alasan arsip |
|---|---|---|---|---|---|
| `run-20261130-185715-pilot-netem-warm` | pilot/0.01/netem/warm | Mismatch SF | `netem` | ✅ cocok (`netem`) | gate correctness menolak seluruh sel baca: correctnessFailRows=200 (recordsUsed=20 = hanya sel tulis) → dataset DB tidak cocok dengan SF yang dideklarasikan run. Profil mediator aktual saat run: `netem` (label network `netem`). |
| `run-20261130-190424-full-localhost-cold` | full/0.01/localhost/cold | Mismatch SF | `netem` | ⛔ KONTAMINASI netem | gate correctness menolak seluruh sel baca: correctnessFailRows=200 (recordsUsed=20 = hanya sel tulis) → dataset DB tidak cocok dengan SF yang dideklarasikan run. Catatan tambahan — KONTAMINASI netem: meta.network="localhost" tetapi profil mediator aktual="netem" — qdisc netem 2 ms aktif saat run berlabel localhost; statistik run dikeluarkan dari laporan. Profil mediator aktual saat run: `netem` (label network `localhost`). |
| `run-20261130-191141-full-localhost-cold` | full/0.1/localhost/cold | Kontaminasi netem | `netem` | ⛔ KONTAMINASI netem | KONTAMINASI netem: meta.network="localhost" tetapi profil mediator aktual="netem" — qdisc netem 2 ms aktif saat run berlabel localhost; statistik run dikeluarkan dari laporan. |
| `run-20261130-191856-full-localhost-warm` | full/0.01/localhost/warm | Mismatch SF | `netem` | ⛔ KONTAMINASI netem | gate correctness menolak seluruh sel baca: correctnessFailRows=200 (recordsUsed=20 = hanya sel tulis) → dataset DB tidak cocok dengan SF yang dideklarasikan run. Catatan tambahan — KONTAMINASI netem: meta.network="localhost" tetapi profil mediator aktual="netem" — qdisc netem 2 ms aktif saat run berlabel localhost; statistik run dikeluarkan dari laporan. Profil mediator aktual saat run: `netem` (label network `localhost`). |
| `run-20261130-192606-full-localhost-warm` | full/0.1/localhost/warm | Kontaminasi netem | `netem` | ⛔ KONTAMINASI netem | KONTAMINASI netem: meta.network="localhost" tetapi profil mediator aktual="netem" — qdisc netem 2 ms aktif saat run berlabel localhost; statistik run dikeluarkan dari laporan. |

**5 run arsip:** 3× Mismatch SF · 2× Kontaminasi netem. Kategori & alasan diturunkan otomatis dari metadata dan penghitung validitas ringkasan; tidak ada statistik run arsip yang dipakai di bagian lain dokumen.

*Jumlah run aktif: 13 (10 valid, 3 invalid, 4 berperingatan) + 5 run arsip. Sumber kebenaran checksum: `datasets/oracles/sf*/*.json`. Hasil lengkap mentah: `results/<run_id>/raw.jsonl` (gitignored).*
