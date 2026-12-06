# Audit `S1 native` — Anomali 9,3–9,6 Detik pada Q2/Q3 SF 0.1

**Tanggal audit:** 2026-12-01 · **Commit basis:** `37a12e3` · **State data:** SF 0.1 (`orders` 150.000, `lineitem` 600.572, `order_ext` 150.000, `customer_ext` 15.000)
**Status:** **DESAIN SADAR (bukan bug)** — tidak ada perubahan kode produksi.

## 1. Latar

Pada hasil benchmark Tahap C/D sebelumnya, strategi **S1 `native`** mencatat latensi p50 **9.331 ms (Q2)** dan **9.609 ms (Q3)** pada SF 0.1,
padahal `rowsScanned`-nya (71.822 dan 133.335 per request) lebih kecil daripada `no_pushdown` (330.000 dan 985.572) yang hanya
603/1.812 ms. Audit dilakukan untuk memastikan ini **bug implementasi** (`src/bench/native.ts`) atau **konsekuensi desain** skenario.

## 2. Metode

- Menjalankan `executeNativePlan` in-process (wrapper asli; mediator HTTP tidak dipakai) untuk Q1–Q4 SF 0.1, dengan warm-up + 2 run terukur.
- Mengukur per fase: **step PostgreSQL**, **step MySQL**, **pipeline MongoDB**, dan **merge ops** (`hashJoin`, `sort`, `limit`, `aggregate`, `redisLookup`).
- Profiling mentah MongoDB (driver langsung) per tahap pipeline: `$match`, `$lookup`, proyeksi; cek `explain` dan jumlah dokumen.
- Verifikasi kebenaran: `meta.checksum` + `rowCount` vs `datasets/oracles/sf01/q1..q4.json`.
- `git diff src/bench/native.ts benchmarks/scenarios/` kosong → tidak ada perubahan kode/skenario.

## 3. Bukti per fase (SF 0.1)

| Skenario | Total | Step PG | Step MySQL | Pipeline Mongo | Merge ops | Checksum vs oracle |
|---|---:|---:|---:|---:|---:|---|
| Q1 | 1,5 ms | 0,6 ms (100 baris) | – | – | 0,1 ms | ✅ 100 baris |
| Q2 | 9.416 ms | 24 ms (5.556 baris) | – | **9.396 ms** (66.266 dok) | 13 ms | ✅ sha256 (100 baris) |
| Q3 | 9.765 ms | 19 ms (5.556) | 237 ms (59.756) | **9.505 ms** (68.023 dok) | 20 ms | ✅ sha256 (55 baris) |
| Q4 (tanpa `$lookup`) | 69,5 ms | 24 ms | – | 42,6 ms (15.000 dok) | 3,5 ms | ✅ 8 baris |

**Atribusi server-side Mongo** (di luar kode harness):

- Q2: `$match` status 67 ms → **+`$lookup` 7.665 ms** (146.151 dok; ≈52 µs/dok) → pipeline penuh 9.331 ms.
- Q3: `$lookup` atas 150.000 dok → pipeline penuh 9.294 ms.
- `explain`: index `customer_ext.customer_id` **dipakai** (1 key/1 dok); tetapi direct index seek 15k = 22 ms (1,5 µs/lookup) vs
  `$lookup` 15k = 769 ms (**≈51 µs/lookup; ~34× overhead** engine INLJ `$lookup` Mongo 7.0). Biaya berskala linear
  (limit 1k = 56,9 ms; 10k = 517,4 ms).
- Bukan N+1/reconnect/double-execution: tepat **1 agregasi Mongo per request**; `MongoClient` singleton (pool-10); normalisasi BSON ~65 ms (0,7%).
- Cross-check skala: native Q2 SF0.01 927,5 ms → SF0.1 9.331,5 ms = **10,06×**, sebanding rasio dokumen `order_ext` (10,0×).

## 4. Kesimpulan

1. **Akar penyebab**: pipeline `$lookup` pada `nativePlan` **beku** Q2/Q3 (Mongo 7.0 INLJ, ±51 µs/dok × ±146–150 rb dokumen),
   bukan overhead eksekutor `src/bench/native.ts` (Q1 native 1,5 ms; Q4 tanpa `$lookup` 69,5 ms; merge client-side ≤20 ms).
2. **Klasifikasi: (b) desain sadar** — `nativePlan` merepresentasikan **integrasi aplikasi konvensional naif**: kueri native per
   sumber + join client-side, apa adanya dari skenario beku. Karena itu S1 `native` adalah **batas atas biaya** (bukan baseline teroptimasi),
   dan anomali ini **bukan** bug maupun kontaminasi `tc netem`.
3. **`rowsScanned` native lebih rendah** dari `no_pushdown` — valid secara metrik — tetapi `$lookup` menggeser biaya ke engine MongoDB,
   sehingga latensi tinggi. Ini justru mendukung argumen bahwa pushdown/dekomposisi mediator (S5) lebih baik untuk kueri lintas sumber.
4. **Keterbatasan yang wajib di-disclose di Bab IV**: biaya spesifik engine `$lookup` Mongo 7.0; single-node; skenario beku.
5. **Future work (bukan bug)**: optimasi hanya mungkin di level skenario (pre-`$match` sebelum `$lookup`, atau join client-side
   fetch-dimension: ±298 ms / 31× lebih cepat) — tidak dilakukan karena skenario dibekukan untuk menjaga validitas perbandingan.

**Catatan pengutipan angka:** kolom `rowsScanned` pada laporan adalah **akumulasi n iterasi** (mis. 718.220 untuk 10 iterasi Q2 native),
sedangkan angka per-request adalah 71.822. Kutip dengan unit yang benar di Bab IV.
