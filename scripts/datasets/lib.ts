// =============================================================================
// scripts/datasets/lib.ts — helper bersama loader dataset dv-middleware
// (TPC-H + overlay sintetis). Dipakai oleh `load-all.ts` dan `load-etl.ts`.
//
// Prinsip desain:
//   * CSV dibaca benar-benar streaming (RFC-4180: field ber-quote, koma/quote/
//     newline di dalam field, CRLF) — tidak pernah membaca seluruh file ke RAM.
//   * Semua koneksi DBMS memakai `loadConfig()` (tanpa credential hardcoded).
//   * Nilai CSV dipertahankan sebagai string mentah; konversi tipe diserahkan ke
//     DBMS (INTEGER/NUMERIC/DATE) sehingga tidak ada pembulatan float di Node.
//   * Jalur (paths) selalu absolut terhadap root proyek (bisa dijalankan dari
//     cwd mana pun).
// =============================================================================

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { MongoClient, type Db } from "mongodb";
import Redis from "ioredis";
import {
  createPool as createMySqlPoolFactory,
  type Pool as MySqlPool,
  type PoolConnection as MySqlConnection,
} from "mysql2/promise";
import { Pool as PgPool, type PoolClient as PgPoolClient } from "pg";

import { loadConfig, mongoUri, postgresUrl, type AppConfig } from "../../src/config.ts";

// -----------------------------------------------------------------------------
// 1. Skala (scale factor), direktori & path
// -----------------------------------------------------------------------------

export const SF_VALUES = ["0.01", "0.1", "0.5", "1"] as const;
export type Sf = (typeof SF_VALUES)[number];
export const DEFAULT_SF: Sf = "0.01";

export const TPCH_TABLES = [
  "customer",
  "orders",
  "lineitem",
  "part",
  "partsupp",
  "supplier",
  "nation",
  "region",
] as const;
export type TpchTable = (typeof TPCH_TABLES)[number];

export const SYNTHETIC_FILES = ["customer_ext", "order_ext", "profiles", "stocks"] as const;
export type SyntheticFile = (typeof SYNTHETIC_FILES)[number];

/** Root proyek (scripts/datasets/lib.ts → ../..). */
export const PROJECT_ROOT: string = resolve(import.meta.dir, "..", "..");

export function fromRoot(...segments: string[]): string {
  return resolve(PROJECT_ROOT, ...segments);
}

/** "0.01" → "001", "0.1" → "01", "0.5" → "05", "1" → "1". */
export function sfKey(sf: Sf): string {
  return sf.replace(".", "");
}

export function isSf(value: string): value is Sf {
  return (SF_VALUES as readonly string[]).includes(value);
}

/** Direktori CSV TPC-H: datasets/tpch_sf<key>/. */
export function tpchDir(sf: Sf): string {
  return fromRoot("datasets", `tpch_sf${sfKey(sf)}`);
}

export function tpchCsvPath(sf: Sf, table: TpchTable): string {
  return resolve(tpchDir(sf), `${table}.csv`);
}

/** Direktori CSV sintetis: datasets/synthetic/sf<key>/. */
export function syntheticDir(sf: Sf): string {
  return fromRoot("datasets", "synthetic", `sf${sfKey(sf)}`);
}

export function syntheticCsvPath(sf: Sf, file: SyntheticFile): string {
  return resolve(syntheticDir(sf), `${file}.csv`);
}

export function manifestsDir(): string {
  return fromRoot("datasets", "manifests");
}

export function loadManifestPath(sf: Sf): string {
  return resolve(manifestsDir(), `load_sf${sfKey(sf)}.json`);
}

export function etlManifestPath(sf: Sf): string {
  return resolve(manifestsDir(), `etl_sf${sfKey(sf)}.json`);
}

/** Path relatif ke root proyek untuk pesan log/error yang ringkas. */
export function displayPath(filePath: string): string {
  const prefix = `${PROJECT_ROOT}/`;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
}

export function hasHelpArg(argv: readonly string[] = process.argv.slice(2)): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

/**
 * Parse argumen `--sf <nilai>` (atau `--sf=<nilai>`), default "0.01".
 * Nilai wajib salah satu dari 0.01|0.1|0.5|1. Argumen tak dikenal = error.
 */
export function parseSfArg(argv: readonly string[] = process.argv.slice(2)): Sf {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--sf" || arg === "-s") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Opsi ${arg} butuh nilai. Pilihan: ${SF_VALUES.join(", ")}`);
      }
      raw = value;
      i += 1;
    } else if (arg.startsWith("--sf=")) {
      raw = arg.slice("--sf=".length);
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(`Gunakan --sf <${SF_VALUES.join("|")}> (lihat --help pada skrip pemanggil)`);
    } else {
      throw new Error(`Argumen tidak dikenal: ${arg}. Gunakan --sf <${SF_VALUES.join("|")}>`);
    }
  }
  const value = raw ?? DEFAULT_SF;
  if (!isSf(value)) {
    throw new Error(`Nilai --sf tidak valid: ${JSON.stringify(value)}. Pilihan: ${SF_VALUES.join(", ")}`);
  }
  return value;
}

// -----------------------------------------------------------------------------
// 2. Skema kolom CSV (kontrak §1a/§1b) & ekspektasi jumlah baris
// -----------------------------------------------------------------------------

export const TPCH_COLUMNS: Readonly<Record<TpchTable, readonly string[]>> = {
  customer: ["c_custkey", "c_name", "c_address", "c_nationkey", "c_phone", "c_acctbal", "c_mktsegment", "c_comment"],
  orders: [
    "o_orderkey",
    "o_custkey",
    "o_orderstatus",
    "o_totalprice",
    "o_orderdate",
    "o_orderpriority",
    "o_clerk",
    "o_shippriority",
    "o_comment",
  ],
  lineitem: [
    "l_orderkey",
    "l_partkey",
    "l_suppkey",
    "l_linenumber",
    "l_quantity",
    "l_extendedprice",
    "l_discount",
    "l_tax",
    "l_returnflag",
    "l_linestatus",
    "l_shipdate",
    "l_commitdate",
    "l_receiptdate",
    "l_shipinstruct",
    "l_shipmode",
    "l_comment",
  ],
  part: ["p_partkey", "p_name", "p_mfgr", "p_brand", "p_type", "p_size", "p_container", "p_retailprice", "p_comment"],
  partsupp: ["ps_partkey", "ps_suppkey", "ps_availqty", "ps_supplycost", "ps_comment"],
  supplier: ["s_suppkey", "s_name", "s_address", "s_nationkey", "s_phone", "s_acctbal", "s_comment"],
  nation: ["n_nationkey", "n_name", "n_regionkey", "n_comment"],
  region: ["r_regionkey", "r_name", "r_comment"],
};

export const SYNTHETIC_COLUMNS: Readonly<Record<SyntheticFile, readonly string[]>> = {
  customer_ext: ["customer_id", "email", "segment"],
  order_ext: ["order_id", "customer_id", "status", "history", "updated_at"],
  profiles: ["customer_id", "tier", "channel", "loyalty_score"],
  stocks: ["part_id", "stock", "warehouse"],
};

/** Jumlah baris TPC-H yang diharapkan untuk SF yang sudah diketahui (kontrak §1a). */
export const TPCH_EXPECTED_ROWS: Readonly<Partial<Record<Sf, Readonly<Record<TpchTable, number>>>>> = {
  "0.01": {
    region: 5,
    nation: 25,
    supplier: 100,
    customer: 1_500,
    part: 2_000,
    partsupp: 8_000,
    orders: 15_000,
    lineitem: 60_175,
  },
  "0.1": {
    region: 5,
    nation: 25,
    supplier: 1_000,
    customer: 15_000,
    part: 20_000,
    partsupp: 80_000,
    orders: 150_000,
    lineitem: 600_572,
  },
};

/** Jumlah baris overlay sintetis yang diharapkan untuk SF yang diketahui (kontrak §1b). */
export const SYNTHETIC_EXPECTED_ROWS: Readonly<Partial<Record<Sf, Readonly<Record<SyntheticFile, number>>>>> = {
  "0.01": { customer_ext: 1_500, order_ext: 15_000, profiles: 1_500, stocks: 2_000 },
  "0.1": { customer_ext: 15_000, order_ext: 150_000, profiles: 15_000, stocks: 20_000 },
};

export function expectedTpchRows(sf: Sf): Readonly<Record<TpchTable, number>> | undefined {
  return TPCH_EXPECTED_ROWS[sf];
}

export function expectedSyntheticRows(sf: Sf): Readonly<Record<SyntheticFile, number>> | undefined {
  return SYNTHETIC_EXPECTED_ROWS[sf];
}

/** Ukuran batch default (rentang aman: PG 1.000–2.000, MySQL 2.000–5.000, dsb.). */
export const BATCH_SIZES = {
  postgres: 2_000,
  postgresEtl: 2_000,
  mysql: 3_000,
  mongodb: 2_500,
  redis: 2_000,
} as const;

// -----------------------------------------------------------------------------
// 3. Pembaca CSV streaming RFC-4180
// -----------------------------------------------------------------------------

export interface CsvRecord {
  /** Nomor record fisik (1-based, termasuk baris header). */
  line: number;
  values: string[];
}

export interface CsvReadOptions {
  delimiter?: string;
  quote?: string;
  /** Validasi jumlah kolom tiap record (opsional). */
  expectedFieldCount?: number;
  /** Lewati baris kosong (default true). */
  skipEmptyLines?: boolean;
}

function charCodeOf(value: string, label: string): number {
  if (value.length !== 1) {
    throw new Error(`${label} harus tepat satu karakter, dapat: ${JSON.stringify(value)}`);
  }
  return value.charCodeAt(0);
}

/**
 * Parser CSV inkremental RFC-4180. Tidak menyimpan isi file, hanya carry field
 * yang belum selesai (maksimal panjang satu field). `push()` menerima potongan
 * teks hasil decode stream dan mengembalikan record yang selesai di potongan itu.
 */
export class CsvStreamParser {
  private readonly delimiterCode: number;
  private readonly quoteCode: number;
  private readonly quoteChar: string;
  private inQuotes = false;
  private afterQuote = false;
  private pendingCr = false;
  private field = "";
  private fields: string[] = [];
  private ended = false;

  constructor(options: { delimiter?: string; quote?: string } = {}) {
    this.delimiterCode = charCodeOf(options.delimiter ?? ",", "delimiter");
    this.quoteCode = charCodeOf(options.quote ?? '"', "quote");
    this.quoteChar = String.fromCharCode(this.quoteCode);
  }

  push(text: string): string[][] {
    if (this.ended) throw new Error("CsvStreamParser: push() dipanggil setelah end()");
    const out: string[][] = [];
    const n = text.length;
    let i = 0;

    // `\r` di akhir chunk sebelumnya: telan `\n` bila CRLF terbelah antar chunk.
    if (this.pendingCr) {
      this.pendingCr = false;
      if (n > 0 && text.charCodeAt(0) === 10) i = 1;
    }

    while (i < n) {
      if (this.inQuotes) {
        if (this.afterQuote) {
          this.afterQuote = false;
          if (text.charCodeAt(i) === this.quoteCode) {
            // `""` → satu quote literal, tetap di dalam field ber-quote.
            this.field += this.quoteChar;
            i += 1;
            continue;
          }
          this.inQuotes = false; // quote penutup; proses karakter saat ini di luar quote
        } else {
          const closeAt = text.indexOf(this.quoteChar, i);
          if (closeAt === -1) {
            this.field += text.slice(i);
            i = n;
            break;
          }
          this.field += text.slice(i, closeAt);
          if (closeAt + 1 >= n) {
            // Quote di akhir chunk: belum bisa dibedakan closing vs escaped.
            this.afterQuote = true;
            i = n;
            break;
          }
          if (text.charCodeAt(closeAt + 1) === this.quoteCode) {
            this.field += this.quoteChar;
            i = closeAt + 2;
          } else {
            this.inQuotes = false;
            i = closeAt + 1;
          }
          continue;
        }
      }

      // Mode field tanpa quote: cari delimiter/CR/LF/quote berikutnya sekaligus.
      let j = i;
      while (j < n) {
        const code = text.charCodeAt(j);
        if (
          code === this.delimiterCode ||
          code === 10 /* \n */ ||
          code === 13 /* \r */ ||
          code === this.quoteCode
        ) {
          break;
        }
        j += 1;
      }
      if (j > i) {
        this.field += text.slice(i, j);
        i = j;
        if (i >= n) break;
      }

      const code = text.charCodeAt(i);
      if (code === this.quoteCode) {
        if (this.field.length === 0) {
          this.inQuotes = true;
        } else {
          // Quote liar di tengah field tanpa quote: perlakukan sebagai literal.
          this.field += this.quoteChar;
        }
        i += 1;
        continue;
      }
      if (code === this.delimiterCode) {
        this.fields.push(this.field);
        this.field = "";
        i += 1;
        continue;
      }

      // Akhir record (LF atau CR / CRLF).
      this.fields.push(this.field);
      this.field = "";
      out.push(this.fields);
      this.fields = [];
      if (code === 13) {
        if (i + 1 < n) {
          i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
        } else {
          this.pendingCr = true;
          i = n;
        }
      } else {
        i += 1;
      }
    }
    return out;
  }

  end(): string[][] {
    if (this.ended) throw new Error("CsvStreamParser: end() dipanggil dua kali");
    this.ended = true;
    if (this.inQuotes) {
      if (!this.afterQuote) {
        throw new Error("CSV tidak valid: EOF di dalam field ber-quote (quote penutup hilang)");
      }
      this.afterQuote = false;
      this.inQuotes = false;
    }
    const out: string[][] = [];
    if (this.field.length > 0 || this.fields.length > 0) {
      this.fields.push(this.field);
      this.field = "";
      out.push(this.fields);
      this.fields = [];
    }
    return out;
  }
}

/** Decode file menjadi potongan teks UTF-8 (streaming, buffer 1 MiB). */
async function* decodeFileChunks(filePath: string): AsyncGenerator<string> {
  const stream = createReadStream(filePath, { highWaterMark: 1 << 20 });
  const decoder = new TextDecoder("utf-8");
  let first = true;
  try {
    for await (const chunk of stream) {
      let text = decoder.decode(chunk as Uint8Array, { stream: true });
      if (first) {
        first = false;
        if (text.codePointAt(0) === 0xfe_ff) text = text.slice(1); // buang BOM
      }
      if (text.length > 0) yield text;
    }
    const tail = decoder.decode();
    if (tail.length > 0) yield tail;
  } finally {
    stream.destroy();
  }
}

/**
 * Hasilkan semua record CSV (termasuk baris header) secara streaming.
 * `line` = nomor record fisik (header = 1).
 */
export async function* csvRecords(filePath: string, options: CsvReadOptions = {}): AsyncGenerator<CsvRecord> {
  const parser = new CsvStreamParser({ delimiter: options.delimiter, quote: options.quote });
  const expected = options.expectedFieldCount;
  let line = 0;
  try {
    for await (const text of decodeFileChunks(filePath)) {
      for (const values of parser.push(text)) {
        line += 1;
        if (expected !== undefined && values.length !== expected) {
          throw new Error(
            `${displayPath(filePath)}: baris ${line} punya ${values.length} kolom, diharapkan ${expected}`,
          );
        }
        yield { line, values };
      }
    }
    for (const values of parser.end()) {
      line += 1;
      if (expected !== undefined && values.length !== expected) {
        throw new Error(`${displayPath(filePath)}: baris ${line} punya ${values.length} kolom, diharapkan ${expected}`);
      }
      yield { line, values };
    }
  } catch (error) {
    throw new Error(`Gagal membaca CSV ${displayPath(filePath)}: ${(error as Error).message}`, { cause: error });
  }
}

function isBlankRecord(values: readonly string[]): boolean {
  return values.length === 1 && values[0] === "";
}

/** Baca hanya baris header (stream berhenti setelah record pertama non-kosong). */
export async function csvHeader(filePath: string, options: CsvReadOptions = {}): Promise<string[]> {
  const skipEmpty = options.skipEmptyLines ?? true;
  const first = await firstCsvRecord(filePath, options, skipEmpty);
  return first.values;
}

async function firstCsvRecord(
  filePath: string,
  options: CsvReadOptions,
  skipEmpty: boolean,
): Promise<CsvRecord> {
  for await (const record of csvRecords(filePath, { delimiter: options.delimiter, quote: options.quote })) {
    if (skipEmpty && isBlankRecord(record.values)) continue;
    return record;
  }
  throw new Error(`CSV kosong / tanpa header: ${displayPath(filePath)}`);
}

/** Pastikan header CSV sama persis (urutan & nama) dengan kontrak. */
export async function assertCsvHeader(filePath: string, expected: readonly string[]): Promise<void> {
  const header = await csvHeader(filePath);
  const same = header.length === expected.length && header.every((name, index) => name === expected[index]);
  if (!same) {
    throw new Error(
      `Header CSV tidak sesuai kontrak untuk ${displayPath(filePath)}.\n` +
        `  diharapkan: ${expected.join(",")}\n` +
        `  aktual    : ${header.join(",")}`,
    );
  }
}

/**
 * Record data (header dilewati). Jumlah kolom divalidasi terhadap header
 * (atau `expectedFieldCount` bila diberikan). Baris kosong dilewati.
 */
export async function* csvDataRecords(filePath: string, options: CsvReadOptions = {}): AsyncGenerator<CsvRecord> {
  const skipEmpty = options.skipEmptyLines ?? true;
  let headerFields: string[] | null = null;
  let expected = options.expectedFieldCount;
  try {
    for await (const record of csvRecords(filePath, { delimiter: options.delimiter, quote: options.quote })) {
      if (headerFields === null) {
        if (skipEmpty && isBlankRecord(record.values)) continue;
        headerFields = record.values;
        expected = expected ?? headerFields.length;
        continue;
      }
      if (skipEmpty && isBlankRecord(record.values)) continue;
      if (expected !== undefined && record.values.length !== expected) {
        throw new Error(
          `${displayPath(filePath)}: data baris ${record.line} punya ${record.values.length} kolom, diharapkan ${expected}`,
        );
      }
      yield record;
    }
  } catch (error) {
    throw new Error(`Gagal membaca CSV ${displayPath(filePath)}: ${(error as Error).message}`, { cause: error });
  }
  if (headerFields === null) {
    throw new Error(`CSV kosong / tanpa header: ${displayPath(filePath)}`);
  }
}

/**
 * Iterator batch baris CSV (default 1.000). Setiap batch = array `string[]`
 * berisi nilai kolom; batch terakhir boleh lebih kecil.
 */
export async function* csvRowBatches(
  filePath: string,
  batchSize = 1_000,
  options: CsvReadOptions = {},
): AsyncGenerator<string[][]> {
  yield* csvMappedBatches<string[]>(filePath, batchSize, (values) => values, options);
}

/** Seperti `csvRowBatches`, tetapi tiap baris dipetakan ke tipe T lebih dulu. */
export async function* csvMappedBatches<T>(
  filePath: string,
  batchSize: number,
  map: (values: string[], line: number) => T,
  options: CsvReadOptions = {},
): AsyncGenerator<T[]> {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize harus integer > 0, dapat: ${batchSize}`);
  }
  let batch: T[] = [];
  for await (const record of csvDataRecords(filePath, options)) {
    batch.push(map(record.values, record.line));
    if (batch.length >= batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

/** Hitung baris data CSV (tanpa header) secara streaming. */
export async function countCsvRows(filePath: string, options: CsvReadOptions = {}): Promise<number> {
  let count = 0;
  for await (const _record of csvDataRecords(filePath, options)) {
    count += 1;
  }
  return count;
}

// -----------------------------------------------------------------------------
// 4. Helper file, hash & manifest
// -----------------------------------------------------------------------------

export function fileExists(filePath: string): Promise<boolean> {
  return stat(filePath)
    .then((info) => info.isFile())
    .catch(() => false);
}

export function dirExists(dirPath: string): Promise<boolean> {
  return stat(dirPath)
    .then((info) => info.isDirectory())
    .catch(() => false);
}

export async function requireFile(filePath: string, hint?: string): Promise<void> {
  if (await fileExists(filePath)) return;
  throw new Error(
    `File tidak ditemukan: ${displayPath(filePath)}${hint === undefined ? "" : `\n  petunjuk: ${hint}`}`,
  );
}

export async function requireDir(dirPath: string, hint?: string): Promise<void> {
  if (await dirExists(dirPath)) return;
  throw new Error(
    `Direktori tidak ditemukan: ${displayPath(dirPath)}${hint === undefined ? "" : `\n  petunjuk: ${hint}`}`,
  );
}

/** sha256 file (streaming) — hex lowercase 64 karakter. */
export function sha256File(filePath: string): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (error) => rejectPromise(error));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

export async function ensureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
}

/** Tulis JSON rapi (indent 2 + newline), buat direktori bila perlu. */
export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await ensureDir(dirname(filePath));
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export interface LoadManifest {
  sf: Sf;
  generatedAt: string;
  counts: {
    postgres: Record<string, number>;
    mysql: Record<string, number>;
    mongodb: Record<string, number>;
    redis: { keys: number };
  };
  csvRows: Record<string, number>;
}

export interface EtlManifest {
  sf: Sf;
  generatedAt: string;
  counts: Record<string, number>;
}

export async function writeLoadManifest(sf: Sf, manifest: LoadManifest): Promise<string> {
  const path = loadManifestPath(sf);
  await writeJsonFile(path, manifest);
  return path;
}

export async function writeEtlManifest(sf: Sf, manifest: EtlManifest): Promise<string> {
  const path = etlManifestPath(sf);
  await writeJsonFile(path, manifest);
  return path;
}

// -----------------------------------------------------------------------------
// 5. Logging, waktu & ringkasan jumlah baris
// -----------------------------------------------------------------------------

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Logger deterministik: satu baris per pesan, ber-prefix nama skrip. */
export function createLogger(scope: string): Logger {
  return {
    info: (message) => console.log(`[${scope}] ${message}`),
    warn: (message) => console.warn(`[${scope}] ! ${message}`),
    error: (message) => console.error(`[${scope}] ERROR ${message}`),
  };
}

/** Waktu monotonik dalam milidetik (dipakai untuk durasi log). */
export function nowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export function elapsedMs(startedAtMs: number): number {
  return nowMs() - startedAtMs;
}

/** Format durasi ringkas: "340ms" / "12.3s". */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

export interface CountRow {
  label: string;
  actual: number;
  expected?: number;
}

/** String tabel ringkas: `label  actual=N  expected=M  OK`. */
export function formatCountRows(rows: readonly CountRow[]): string[] {
  const labelWidth = rows.reduce((width, row) => Math.max(width, row.label.length), 1);
  const actualWidth = rows.reduce((width, row) => Math.max(width, String(row.actual).length), 6);
  return rows.map((row) => {
    const actual = String(row.actual).padStart(actualWidth);
    if (row.expected === undefined) return `  ${row.label.padEnd(labelWidth)}  actual=${actual}`;
    const expected = String(row.expected).padStart(actualWidth);
    const status = row.actual === row.expected ? "OK" : "MISMATCH";
    return `  ${row.label.padEnd(labelWidth)}  actual=${actual}  expected=${expected}  ${status}`;
  });
}

export function printCountTable(logger: Logger, title: string, rows: readonly CountRow[]): void {
  logger.info(title);
  for (const line of formatCountRows(rows)) logger.info(line);
}

/** Daftar ketidakcocokan antara jumlah aktual dan harapan (kosong = cocok semua). */
export function countMismatches(
  actual: Readonly<Record<string, number>>,
  expected: Readonly<Record<string, number>>,
): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(expected)) {
    const expectedValue = expected[key];
    const actualValue = actual[key];
    if (expectedValue === undefined) continue;
    if (actualValue === undefined) {
      problems.push(`${key}: tidak ditemukan (diharapkan ${expectedValue})`);
    } else if (actualValue !== expectedValue) {
      problems.push(`${key}: aktual ${actualValue} != harapan ${expectedValue}`);
    }
  }
  return problems;
}

/** Lempar error bila ada jumlah baris yang tidak sesuai. */
export function assertCountsMatch(
  scope: string,
  actual: Readonly<Record<string, number>>,
  expected: Readonly<Record<string, number>>,
): void {
  const problems = countMismatches(actual, expected);
  if (problems.length > 0) {
    throw new Error(`${scope}: verifikasi jumlah baris gagal:\n  - ${problems.join("\n  - ")}`);
  }
}

// -----------------------------------------------------------------------------
// 6. Koneksi DBMS (credential dari loadConfig(), tanpa hardcode)
// -----------------------------------------------------------------------------

export function createPgPool(cfg: AppConfig): PgPool {
  const pool = new PgPool({
    connectionString: postgresUrl(cfg),
    max: 4,
    connectionTimeoutMillis: 10_000,
    application_name: "dv-dataset-loader",
  });
  pool.on("error", (error: Error) => {
    console.error(`[pg] idle client error: ${error.message}`);
  });
  return pool;
}

/** Jalankan fn di dalam transaksi pada satu client khusus (BEGIN/COMMIT/ROLLBACK). */
export async function withPgTransaction<T>(pool: PgPool, fn: (client: PgPoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // diabaikan: koneksi mungkin sudah tidak sehat
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function closePgPool(pool: PgPool | null): Promise<void> {
  if (pool === null) return;
  try {
    await pool.end();
  } catch (error) {
    console.error(`[pg] gagal menutup pool: ${(error as Error).message}`);
  }
}

export function createMySqlPool(cfg: AppConfig): MySqlPool {
  return createMySqlPoolFactory({
    host: cfg.endpoints.mysql.host,
    port: cfg.endpoints.mysql.port,
    user: cfg.mysqlUser,
    password: cfg.mysqlPassword,
    database: cfg.endpoints.mysql.database,
    charset: "utf8mb4",
    waitForConnections: true,
    connectionLimit: 2,
    multipleStatements: false,
    supportBigNumbers: true,
    bigNumberStrings: false,
  });
}

/** Jalankan fn di dalam transaksi MySQL pada satu koneksi khusus. */
export async function withMySqlTransaction<T>(
  pool: MySqlPool,
  fn: (connection: MySqlConnection) => Promise<T>,
): Promise<T> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await fn(connection);
    await connection.commit();
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // diabaikan
    }
    throw error;
  } finally {
    connection.release();
  }
}

export async function closeMySqlPool(pool: MySqlPool | null): Promise<void> {
  if (pool === null) return;
  try {
    await pool.end();
  } catch (error) {
    console.error(`[mysql] gagal menutup pool: ${(error as Error).message}`);
  }
}

export interface MongoHandle {
  client: MongoClient;
  db: Db;
}

export async function connectMongo(cfg: AppConfig): Promise<MongoHandle> {
  const client = new MongoClient(mongoUri(cfg), {
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
  });
  await client.connect();
  return { client, db: client.db(cfg.endpoints.mongodb.database) };
}

export async function closeMongo(handle: MongoHandle | null): Promise<void> {
  if (handle === null) return;
  try {
    await handle.client.close();
  } catch (error) {
    console.error(`[mongo] gagal menutup client: ${(error as Error).message}`);
  }
}

/** Hapus koleksi bila ada; NamespaceNotFound (code 26) diabaikan. */
export async function dropMongoCollection(db: Db, name: string): Promise<void> {
  try {
    await db.collection(name).drop();
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === 26) return;
    throw error;
  }
}

export async function connectRedis(cfg: AppConfig): Promise<Redis> {
  const dbIndex = Number.parseInt(cfg.endpoints.redis.database, 10);
  if (!Number.isInteger(dbIndex) || dbIndex < 0) {
    throw new Error(`DV_REDIS_DB tidak valid: ${cfg.endpoints.redis.database}`);
  }
  const redis = new Redis({
    host: cfg.endpoints.redis.host,
    port: cfg.endpoints.redis.port,
    db: dbIndex,
    password: cfg.redisPassword,
    lazyConnect: true,
    maxRetriesPerRequest: 3,
  });
  await redis.connect();
  return redis;
}

export async function closeRedis(redis: Redis | null): Promise<void> {
  if (redis === null) return;
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

// -----------------------------------------------------------------------------
// 7. Builder SQL batch & kunci Redis (mengikuti katalog GAV)
// -----------------------------------------------------------------------------

/** `INSERT INTO t (c1,...) VALUES ($1,...),($n,...)` untuk batch multi-row PG. */
export function pgInsertStatement(table: string, columns: readonly string[], rowCount: number): string {
  if (rowCount <= 0) throw new Error("pgInsertStatement: rowCount harus > 0");
  if (columns.length === 0) throw new Error("pgInsertStatement: columns kosong");
  const quotedColumns = columns.map((column) => `"${column}"`).join(", ");
  const slots: string[] = [];
  let param = 1;
  for (let row = 0; row < rowCount; row += 1) {
    const rowSlots: string[] = [];
    for (let column = 0; column < columns.length; column += 1) {
      rowSlots.push(`$${param}`);
      param += 1;
    }
    slots.push(`(${rowSlots.join(", ")})`);
  }
  return `INSERT INTO ${table} (${quotedColumns}) VALUES ${slots.join(", ")}`;
}

/** Rata-kan array batch baris → array parameter datar (PG/MySQL). */
export function flattenRows(rows: readonly (readonly string[])[]): string[] {
  const flat: string[] = [];
  for (const row of rows) {
    for (const value of row) flat.push(value);
  }
  return flat;
}

/** `INSERT INTO t (c1,...) VALUES (?,...),(?,...)` untuk batch multi-row MySQL. */
export function mysqlInsertStatement(table: string, columns: readonly string[], rowCount: number): string {
  if (rowCount <= 0) throw new Error("mysqlInsertStatement: rowCount harus > 0");
  if (columns.length === 0) throw new Error("mysqlInsertStatement: columns kosong");
  const quotedColumns = columns.map((column) => `\`${column}\``).join(", ");
  const rowSlots = `(${columns.map(() => "?").join(", ")})`;
  const slots: string[] = [];
  for (let row = 0; row < rowCount; row += 1) slots.push(rowSlots);
  return `INSERT INTO \`${table}\` (${quotedColumns}) VALUES ${slots.join(", ")}`;
}

/** Kunci Redis profil pelanggan (katalog GAV): customer:{customer_id}:profile. */
export function customerProfileKey(customerId: string | number): string {
  return `customer:${String(customerId)}:profile`;
}

/** Kunci Redis stok produk (katalog GAV): product:{part_id}:stock. */
export function productStockKey(partId: string | number): string {
  return `product:${String(partId)}:stock`;
}

// -----------------------------------------------------------------------------
// 8. Preflight dataset: validasi path + header + jumlah baris CSV
// -----------------------------------------------------------------------------

export interface TableFixture {
  path: string;
  columns: readonly string[];
  rows: number;
}

export interface DatasetFixtures {
  tpch: Record<TpchTable, TableFixture>;
  synthetic: Record<SyntheticFile, TableFixture>;
}

/**
 * Validasi seluruh input SF SEBELUM menyentuh DBMS: direktori ada, header persis
 * kontrak §1a/§1b, dan jumlah baris sesuai ekspektasi (bila SF diketahui).
 */
export async function prepareDatasetFixtures(sf: Sf, log: Logger): Promise<DatasetFixtures> {
  const generateHint = `jalankan scripts/datasets/generate.ts --sf ${sf} lebih dulu (workstream dataset-gen)`;
  await requireDir(tpchDir(sf), `direktori CSV TPC-H SF ${sf} belum ada — ${generateHint}`);
  await requireDir(syntheticDir(sf), `direktori overlay sintetis SF ${sf} belum ada — ${generateHint}`);

  const tpch = {} as Record<TpchTable, TableFixture>;
  for (const table of TPCH_TABLES) {
    const path = tpchCsvPath(sf, table);
    await requireFile(path, `CSV TPC-H "${table}" tidak ditemukan — ${generateHint}`);
    await assertCsvHeader(path, TPCH_COLUMNS[table]);
    tpch[table] = { path, columns: TPCH_COLUMNS[table], rows: await countCsvRows(path) };
  }

  const synthetic = {} as Record<SyntheticFile, TableFixture>;
  for (const file of SYNTHETIC_FILES) {
    const path = syntheticCsvPath(sf, file);
    await requireFile(path, `CSV sintetis "${file}.csv" tidak ditemukan — ${generateHint}`);
    await assertCsvHeader(path, SYNTHETIC_COLUMNS[file]);
    synthetic[file] = { path, columns: SYNTHETIC_COLUMNS[file], rows: await countCsvRows(path) };
  }

  const expectedTpchForSf = expectedTpchRows(sf);
  if (expectedTpchForSf !== undefined) {
    const actual: Record<string, number> = {};
    for (const table of TPCH_TABLES) actual[table] = tpch[table].rows;
    assertCountsMatch(
      `CSV TPC-H SF ${sf} tidak sesuai kontrak §1a (regenerate via generate.ts)`,
      actual,
      expectedTpchForSf,
    );
  }
  const expectedSyntheticForSf = expectedSyntheticRows(sf);
  if (expectedSyntheticForSf !== undefined) {
    const actual: Record<string, number> = {};
    for (const file of SYNTHETIC_FILES) actual[file] = synthetic[file].rows;
    assertCountsMatch(
      `CSV sintetis SF ${sf} tidak sesuai kontrak §1b (regenerate via generate.ts)`,
      actual,
      expectedSyntheticForSf,
    );
  }

  log.info("preflight OK: 8 CSV TPC-H + 4 CSV sintetis — header & jumlah baris sesuai kontrak");
  return { tpch, synthetic };
}
