#!/usr/bin/env bun
// =============================================================================
// scripts/datasets/generate.ts — dv-middleware dataset generator (wave-1 agent 1A)
//
// Responsibilities (contract `.run/TAHAP_A_WAVE1_CONTRACT.md` §1):
//
//   1. TPC-H CSV generation (DuckDB `tpch` extension) into
//      `datasets/tpch_sf<sfKey>/` — 8 tables, RFC-4180 CSV with header.
//      Idempotent: when all 8 non-empty CSVs are already present, generation is
//      skipped ("exists, skip"). `datasets/tpch_sf001/` is P1 FOUNDATION data
//      and is READ-ONLY: this script never writes/removes it.
//
//   2. Deterministic synthetic overlay into `datasets/synthetic/sf<sfKey>/`
//      (always regenerated, full coverage, rows sorted ascending by id):
//        customer_ext.csv : customer_id,email,segment
//        order_ext.csv    : order_id,customer_id,status,history,updated_at
//        profiles.csv     : customer_id,tier,channel,loyalty_score
//        stocks.csv       : part_id,stock,warehouse
//
//   3. sha256 manifests in `datasets/manifests/`:
//        tpch_sf<sfKey>.sha256      (hash of the 8 TPC-H CSV file bytes)
//        synthetic_sf<sfKey>.sha256 (hash of the 4 synthetic CSV file bytes)
//      Line format: `<64 lowercase hex><two spaces><path relative to workspace>`,
//      sorted ascending by relative path.
//
// Usage:
//   bun run scripts/datasets/generate.ts --sf 0.01|0.1|0.5|1
//
// Determinism of the synthetic overlay (documented seeds + weights):
//   * Hash primitive: FNV-1a 32-bit (offset basis 0x811c9dc5, prime 0x01000193)
//     over ASCII seed strings — all seeds below are ASCII, so hashing each
//     char code (low 8 bits) is exactly hashing the UTF-8 bytes.
//   * Weighted buckets use `hash % 100` (weights given per 100 rows):
//       segment  seeds `segment:<customer_id>`  retail 45 / wholesale 25 /
//                                              enterprise 20 / public 10
//       tier     seeds `tier:<customer_id>`     bronze 40 / silver 30 /
//                                              gold 20 / platinum 10
//       channel  seeds `channel:<customer_id>`  web 40 / mobile 30 /
//                                              partner 20 / store 10
//     The segment weights are fixed by the contract; tier/channel weights are
//     the deterministic, documented choice of this generator.
//   * loyalty_score = 1 + fnv1a32(`loyalty:<customer_id>`) % 100      -> 1..100
//   * stock         = fnv1a32(`stock:<part_id>`) % 1001               -> 0..1000
//   * warehouse     = ["WH-A".."WH-E"][fnv1a32(`warehouse:<part_id>`) % 5]
//   * email         = `customer<customer_id>@dvbench.example`
//   * order_ext.status = 1:1 map of TPC-H orders.o_orderstatus:
//       O -> paid, F -> shipped, P -> pending
//   * order_ext.history = JSON array (written as one RFC-4180 quoted field):
//       [{"at":"<orderdate>T08:00:00.000Z","event":"created"},
//        {"at":"<orderdate+3d>T09:30:00.000Z","event":"<status>"}]
//   * order_ext.updated_at = <orderdate+3d>T09:30:00.000Z plus a deterministic
//       id-derived offset of fnv1a32(`order-updated:<order_id>`) % 3540 seconds
//       (0..58m59s), emitted as ISO-8601 UTC (UTC Z, millisecond precision).
//
// Reads stream line-by-line (never loads a whole CSV into RAM). TPC-H dbgen
// comments never contain embedded newlines, so a per-line RFC-4180 parse is
// sufficient; quoted commas/quotes are handled by the parser below.
//
// Builtins only: Bun + node:fs/node:readline/node:crypto. No new dependencies.
// =============================================================================

import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { WriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Paths / contract constants
// ---------------------------------------------------------------------------

const WORKSPACE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

type Sf = "0.01" | "0.1" | "0.5" | "1";

/** sf -> sfKey (contract §1: sfKey = sf.replace(".", "")). */
const SF_KEYS: Readonly<Record<Sf, string>> = {
  "0.01": "001",
  "0.1": "01",
  "0.5": "05",
  "1": "1",
};

interface TpchTable {
  /** DuckDB/base table name; also the CSV file stem. */
  readonly name: string;
  /** Exact contract §1a header line (exact column names/order). */
  readonly header: string;
}

const TPCH_TABLES: readonly TpchTable[] = [
  { name: "customer", header: "c_custkey,c_name,c_address,c_nationkey,c_phone,c_acctbal,c_mktsegment,c_comment" },
  { name: "orders", header: "o_orderkey,o_custkey,o_orderstatus,o_totalprice,o_orderdate,o_orderpriority,o_clerk,o_shippriority,o_comment" },
  { name: "lineitem", header: "l_orderkey,l_partkey,l_suppkey,l_linenumber,l_quantity,l_extendedprice,l_discount,l_tax,l_returnflag,l_linestatus,l_shipdate,l_commitdate,l_receiptdate,l_shipinstruct,l_shipmode,l_comment" },
  { name: "part", header: "p_partkey,p_name,p_mfgr,p_brand,p_type,p_size,p_container,p_retailprice,p_comment" },
  { name: "partsupp", header: "ps_partkey,ps_suppkey,ps_availqty,ps_supplycost,ps_comment" },
  { name: "supplier", header: "s_suppkey,s_name,s_address,s_nationkey,s_phone,s_acctbal,s_comment" },
  { name: "nation", header: "n_nationkey,n_name,n_regionkey,n_comment" },
  { name: "region", header: "r_regionkey,r_name,r_comment" },
];

const SYNTHETIC_FILES: readonly string[] = ["customer_ext.csv", "order_ext.csv", "profiles.csv", "stocks.csv"];

/** Expected TPC-H data row counts (contract §1a); only sf 0.01/0.1 are pinned. */
const EXPECTED_TPCH_ROWS: Readonly<Partial<Record<Sf, Readonly<Record<string, number>>>>> = {
  "0.01": { region: 5, nation: 25, supplier: 100, customer: 1500, part: 2000, partsupp: 8000, orders: 15000, lineitem: 60175 },
  "0.1": { region: 5, nation: 25, supplier: 1000, customer: 15000, part: 20000, partsupp: 80000, orders: 150000, lineitem: 600572 },
};

/** Expected synthetic row counts (contract §1b); only sf 0.01/0.1 are pinned. */
const EXPECTED_SYNTHETIC_ROWS: Readonly<Partial<Record<Sf, Readonly<Record<string, number>>>>> = {
  "0.01": { "customer_ext.csv": 1500, "profiles.csv": 1500, "order_ext.csv": 15000, "stocks.csv": 2000 },
  "0.1": { "customer_ext.csv": 15000, "profiles.csv": 15000, "order_ext.csv": 150000, "stocks.csv": 20000 },
};

// ---------------------------------------------------------------------------
// Deterministic hash + weighted value helpers (documented in the file header)
// ---------------------------------------------------------------------------

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a 32-bit over the seed's bytes (all seeds are ASCII). */
function fnv1a32(seed: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

interface WeightedValue<T extends string> {
  readonly value: T;
  readonly weight: number; // total across all buckets must be 100
}

function pickWeighted<T extends string>(hash: number, buckets: readonly WeightedValue<T>[]): T {
  let roll = hash % 100;
  for (const bucket of buckets) {
    if (roll < bucket.weight) return bucket.value;
    roll -= bucket.weight;
  }
  const last = buckets[buckets.length - 1];
  if (last === undefined) throw new Error("pickWeighted: empty bucket list");
  return last.value;
}

const SEGMENTS: readonly WeightedValue<"retail" | "wholesale" | "enterprise" | "public">[] = [
  { value: "retail", weight: 45 },
  { value: "wholesale", weight: 25 },
  { value: "enterprise", weight: 20 },
  { value: "public", weight: 10 },
];

const TIERS: readonly WeightedValue<"bronze" | "silver" | "gold" | "platinum">[] = [
  { value: "bronze", weight: 40 },
  { value: "silver", weight: 30 },
  { value: "gold", weight: 20 },
  { value: "platinum", weight: 10 },
];

const CHANNELS: readonly WeightedValue<"web" | "mobile" | "partner" | "store">[] = [
  { value: "web", weight: 40 },
  { value: "mobile", weight: 30 },
  { value: "partner", weight: 20 },
  { value: "store", weight: 10 },
];

const WAREHOUSES = ["WH-A", "WH-B", "WH-C", "WH-D", "WH-E"] as const;

const ORDER_STATUS_MAP: Readonly<Record<string, "paid" | "shipped" | "pending">> = {
  O: "paid",
  F: "shipped",
  P: "pending",
};

// Column indexes of the TPC-H CSVs consumed by the synthetic step (contract §1a).
const CUSTOMER_ID_IDX = 0; // customer.c_custkey
const ORDER_ID_IDX = 0; // orders.o_orderkey
const ORDER_CUSTOMER_ID_IDX = 1; // orders.o_custkey
const ORDER_STATUS_IDX = 2; // orders.o_orderstatus
const ORDER_DATE_IDX = 4; // orders.o_orderdate
const PART_ID_IDX = 0; // part.p_partkey

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function log(message: string): void {
  console.log(message);
}

function relToWorkspace(absPath: string): string {
  return relative(WORKSPACE_ROOT, absPath).split("\\").join("/");
}

function ensureToolPath(): void {
  const home = process.env.HOME ?? "";
  const extras = [join(home, ".bun/bin"), join(home, ".duckdb/cli/latest")].filter((p) => p.length > 1 && existsSync(p));
  const current = (process.env.PATH ?? "").split(":").filter((p) => p.length > 0);
  const merged = [...extras.filter((p) => !current.includes(p)), ...current];
  process.env.PATH = merged.join(":");
}

function resolveDuckdbBinary(): string {
  const candidate = Bun.which("duckdb");
  if (candidate !== null) return candidate;
  const home = process.env.HOME ?? "";
  const fallback = join(home, ".duckdb/cli/latest/duckdb");
  if (home.length > 1 && existsSync(fallback)) return fallback;
  throw new Error("duckdb CLI not found in PATH and no fallback at $HOME/.duckdb/cli/latest/duckdb");
}

function parseIntField(fields: readonly string[], index: number, column: string): number {
  const raw = fields[index];
  if (raw === undefined || raw.length === 0) throw new Error(`missing required field ${column}`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`invalid non-negative integer in ${column}: "${raw}"`);
  return value;
}

function assertIsoDate(value: string, column: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`invalid ISO date in ${column}: "${value}"`);
  return value;
}

/** `datePart` + `days`, as `YYYY-MM-DD` (UTC). */
function addDays(datePart: string, days: number): string {
  const ms = Date.parse(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(ms)) throw new Error(`invalid date: "${datePart}"`);
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

function csvField(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** RFC-4180 parse of a single line (TPC-H comments contain no embedded newlines). */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line.charAt(i);
    if (inQuotes) {
      if (char === '"') {
        if (line.charAt(i + 1) === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"' && field.length === 0) {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(field);
      field = "";
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

// ---------------------------------------------------------------------------
// Streamed CSV reading / writing
// ---------------------------------------------------------------------------

/**
 * Streams data rows of a TPC-H CSV (header validated exactly, never buffered
 * whole in RAM). Each yielded item is one parsed row. Blank lines are skipped.
 */
async function* readTpchRows(csvPath: string, expectedHeader: string): AsyncGenerator<string[]> {
  const input = createReadStream(csvPath, { encoding: "utf8" });
  const reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  let lineIndex = 0;
  try {
    for await (const rawLine of reader) {
      const line = lineIndex === 0 ? rawLine.replace(/^\uFEFF/, "") : rawLine;
      lineIndex += 1;
      if (lineIndex === 1) {
        if (line !== expectedHeader) {
          throw new Error(`unexpected CSV header in ${relToWorkspace(csvPath)}\n  expected: ${expectedHeader}\n  actual:   ${line}`);
        }
        continue;
      }
      if (line.length === 0) continue;
      yield parseCsvLine(line);
    }
  } finally {
    reader.close();
  }
}

/** Buffered-with-backpressure CSV writer (header written on construction). */
class CsvWriter {
  private readonly stream: WriteStream;
  private buffer: string;
  private readonly flushThreshold = 1 << 20; // ~1 MiB

  constructor(filePath: string, header: string) {
    this.stream = createWriteStream(filePath, { encoding: "utf8" });
    this.buffer = `${header}\n`;
  }

  async writeRow(fields: readonly (string | number)[]): Promise<void> {
    let line = "";
    for (let i = 0; i < fields.length; i += 1) {
      if (i > 0) line += ",";
      const value = fields[i];
      if (value === undefined) throw new Error("CsvWriter.writeRow: undefined field");
      line += typeof value === "number" ? String(value) : csvField(value);
    }
    this.buffer += `${line}\n`;
    if (this.buffer.length >= this.flushThreshold) await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0) return;
    const chunk = this.buffer;
    this.buffer = "";
    if (!this.stream.write(chunk)) await once(this.stream, "drain");
  }

  async close(): Promise<void> {
    await this.flush();
    this.stream.end();
    await finished(this.stream);
  }
}

// ---------------------------------------------------------------------------
// TPC-H generation step
// ---------------------------------------------------------------------------

function tpchCsvPath(tpchDir: string, table: string): string {
  return join(tpchDir, `${table}.csv`);
}

function hasAllTpchCsvs(tpchDir: string): boolean {
  return TPCH_TABLES.every((table) => {
    const filePath = tpchCsvPath(tpchDir, table.name);
    try {
      return existsSync(filePath) && statSync(filePath).size > 0;
    } catch {
      return false;
    }
  });
}

async function runDuckdb(binary: string, sql: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([binary, "-c", sql], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** Generates the 8 TPC-H CSVs; returns true when generation actually happened. */
async function generateTpch(sf: Sf, sfKey: string, tpchDir: string): Promise<boolean> {
  if (hasAllTpchCsvs(tpchDir)) {
    log(`[tpch] ${relToWorkspace(tpchDir)}/ exists (8 non-empty CSVs), skip generation`);
    return false;
  }
  if (sfKey === "001") {
    // P1 foundation data is read-only for every agent (contract §5) — never recreate it.
    throw new Error(
      `datasets/tpch_sf001/ is read-only P1 foundation data and is missing/incomplete; refusing to (re)generate it`,
    );
  }

  const duckdb = resolveDuckdbBinary();
  const tmpDir = join(WORKSPACE_ROOT, ".run", "dataset-gen", `tpch-sf${sfKey}-${process.pid}-${Date.now()}`);
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });

  const exportDir = tmpDir.replace(/'/g, "''");
  const exportSql = `EXPORT DATABASE '${exportDir}' (FORMAT CSV, HEADER);`;
  const dbgenSql = `CALL dbgen(sf=${sf}); ${exportSql}`;
  const attempts = [`INSTALL tpch; LOAD tpch; ${dbgenSql}`, `LOAD tpch; ${dbgenSql}`];

  log(`[tpch] generating SF${sf} with ${duckdb} -> ${relToWorkspace(tpchDir)}/ (tmp: ${relToWorkspace(tmpDir)})`);
  try {
    let succeeded = false;
    for (let attempt = 0; attempt < attempts.length; attempt += 1) {
      const sql = attempts[attempt];
      if (sql === undefined) break;
      const result = await runDuckdb(duckdb, sql);
      if (result.exitCode === 0) {
        succeeded = true;
        break;
      }
      const isLast = attempt === attempts.length - 1;
      if (isLast) {
        throw new Error(`duckdb TPC-H generation failed (exit ${result.exitCode}):\n${result.stderr.trim()}`);
      }
      log(`[tpch] duckdb attempt ${attempt + 1} failed (exit ${result.exitCode}); retrying with pre-installed extension`);
      log(`[tpch]   stderr: ${result.stderr.trim().slice(0, 500)}`);
    }
    if (!succeeded) throw new Error("duckdb TPC-H generation failed without a usable attempt");

    const exported = TPCH_TABLES.filter((table) => {
      const filePath = tpchCsvPath(tmpDir, table.name);
      return existsSync(filePath) && statSync(filePath).size > 0;
    });
    if (exported.length !== TPCH_TABLES.length) {
      const missing = TPCH_TABLES.filter((table) => !exported.includes(table)).map((table) => table.name);
      throw new Error(`duckdb export is incomplete; missing: ${missing.join(", ")}`);
    }

    // Move only the 8 table CSVs into the dataset dir; schema.sql/load.sql stay in tmp.
    rmSync(tpchDir, { recursive: true, force: true });
    mkdirSync(tpchDir, { recursive: true });
    for (const table of TPCH_TABLES) {
      renameSync(tpchCsvPath(tmpDir, table.name), tpchCsvPath(tpchDir, table.name));
    }
    log(`[tpch] moved 8 CSVs into ${relToWorkspace(tpchDir)}/`);
    return true;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Verification helpers
// ---------------------------------------------------------------------------

function readFirstLine(filePath: string): string {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    return (newline === -1 ? text : text.slice(0, newline)).replace(/\r$/, "").replace(/^\uFEFF/, "");
  } finally {
    closeSync(fd);
  }
}

function validateTpchCsvs(tpchDir: string): void {
  for (const table of TPCH_TABLES) {
    const filePath = tpchCsvPath(tpchDir, table.name);
    if (!existsSync(filePath)) throw new Error(`missing TPC-H CSV: ${relToWorkspace(filePath)}`);
    if (statSync(filePath).size === 0) throw new Error(`empty TPC-H CSV: ${relToWorkspace(filePath)}`);
    const header = readFirstLine(filePath);
    if (header !== table.header) {
      throw new Error(`unexpected header in ${relToWorkspace(filePath)}\n  expected: ${table.header}\n  actual:   ${header}`);
    }
  }
}

/** Data row count of a CSV file (line count minus the header). */
async function countCsvDataRows(filePath: string): Promise<number> {
  let lines = 0;
  const reader = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of reader) {
      void line;
      lines += 1;
    }
  } finally {
    reader.close();
  }
  return Math.max(lines - 1, 0);
}

// ---------------------------------------------------------------------------
// Synthetic overlay step (always regenerated)
// ---------------------------------------------------------------------------

interface SyntheticBuildResult {
  /** Rows written per output file (file name -> data row count). */
  readonly counts: Readonly<Record<string, number>>;
}

async function buildCustomers(tpchDir: string, synthDir: string): Promise<number> {
  const customerExt = new CsvWriter(join(synthDir, "customer_ext.csv"), "customer_id,email,segment");
  const profiles = new CsvWriter(join(synthDir, "profiles.csv"), "customer_id,tier,channel,loyalty_score");
  let count = 0;
  let previousId = -1;
  try {
    for await (const fields of readTpchRows(tpchCsvPath(tpchDir, "customer"), TPCH_TABLES[0]!.header)) {
      const customerId = parseIntField(fields, CUSTOMER_ID_IDX, "customer.c_custkey");
      if (customerId <= previousId) throw new Error(`customer.csv is not sorted ascending by c_custkey (at ${customerId})`);
      previousId = customerId;

      const segment = pickWeighted(fnv1a32(`segment:${customerId}`), SEGMENTS);
      const tier = pickWeighted(fnv1a32(`tier:${customerId}`), TIERS);
      const channel = pickWeighted(fnv1a32(`channel:${customerId}`), CHANNELS);
      const loyaltyScore = 1 + (fnv1a32(`loyalty:${customerId}`) % 100);

      await customerExt.writeRow([customerId, `customer${customerId}@dvbench.example`, segment]);
      await profiles.writeRow([customerId, tier, channel, loyaltyScore]);
      count += 1;
    }
  } finally {
    await customerExt.close();
    await profiles.close();
  }
  return count;
}

async function buildOrders(tpchDir: string, synthDir: string): Promise<number> {
  const orderExt = new CsvWriter(
    join(synthDir, "order_ext.csv"),
    "order_id,customer_id,status,history,updated_at",
  );
  const ordersCsv = tpchCsvPath(tpchDir, "orders");
  const ordersHeader = TPCH_TABLES[1]!.header;
  let count = 0;
  let previousId = -1;
  try {
    for await (const fields of readTpchRows(ordersCsv, ordersHeader)) {
      const orderId = parseIntField(fields, ORDER_ID_IDX, "orders.o_orderkey");
      if (orderId <= previousId) throw new Error(`orders.csv is not sorted ascending by o_orderkey (at ${orderId})`);
      previousId = orderId;

      const customerId = parseIntField(fields, ORDER_CUSTOMER_ID_IDX, "orders.o_custkey");
      const rawStatus = fields[ORDER_STATUS_IDX];
      if (rawStatus === undefined) throw new Error(`missing orders.o_orderstatus for order ${orderId}`);
      const status = ORDER_STATUS_MAP[rawStatus];
      if (status === undefined) throw new Error(`unexpected orders.o_orderstatus "${rawStatus}" for order ${orderId}`);

      const rawDate = fields[ORDER_DATE_IDX];
      if (rawDate === undefined) throw new Error(`missing orders.o_orderdate for order ${orderId}`);
      const orderDate = assertIsoDate(rawDate, "orders.o_orderdate");

      const createdAt = `${orderDate}T08:00:00.000Z`;
      const lastEventAt = `${addDays(orderDate, 3)}T09:30:00.000Z`;
      const lastEventMs = Date.parse(lastEventAt);
      const updatedAtMs = lastEventMs + (fnv1a32(`order-updated:${orderId}`) % 3540) * 1000;
      const updatedAt = new Date(updatedAtMs).toISOString();
      const history = JSON.stringify([
        { at: createdAt, event: "created" },
        { at: lastEventAt, event: status },
      ]);

      await orderExt.writeRow([orderId, customerId, status, history, updatedAt]);
      count += 1;
    }
  } finally {
    await orderExt.close();
  }
  return count;
}

async function buildStocks(tpchDir: string, synthDir: string): Promise<number> {
  const stocks = new CsvWriter(join(synthDir, "stocks.csv"), "part_id,stock,warehouse");
  const partCsv = tpchCsvPath(tpchDir, "part");
  const partHeader = TPCH_TABLES[3]!.header;
  let count = 0;
  let previousId = -1;
  try {
    for await (const fields of readTpchRows(partCsv, partHeader)) {
      const partId = parseIntField(fields, PART_ID_IDX, "part.p_partkey");
      if (partId <= previousId) throw new Error(`part.csv is not sorted ascending by p_partkey (at ${partId})`);
      previousId = partId;

      const stock = fnv1a32(`stock:${partId}`) % 1001;
      const warehouse = WAREHOUSES[fnv1a32(`warehouse:${partId}`) % WAREHOUSES.length];
      if (warehouse === undefined) throw new Error("internal error: warehouse lookup failed");
      await stocks.writeRow([partId, stock, warehouse]);
      count += 1;
    }
  } finally {
    await stocks.close();
  }
  return count;
}

async function generateSynthetic(sf: Sf, tpchDir: string, synthDir: string): Promise<SyntheticBuildResult> {
  mkdirSync(synthDir, { recursive: true });
  log(`[synthetic] generating deterministic overlay for SF${sf} -> ${relToWorkspace(synthDir)}/`);

  const customers = await buildCustomers(tpchDir, synthDir);
  const orders = await buildOrders(tpchDir, synthDir);
  const parts = await buildStocks(tpchDir, synthDir);

  if (customers === 0) throw new Error("synthetic overlay: 0 customer rows (TPC-H customer.csv empty?)");
  if (orders === 0) throw new Error("synthetic overlay: 0 order rows (TPC-H orders.csv empty?)");
  if (parts === 0) throw new Error("synthetic overlay: 0 part rows (TPC-H part.csv empty?)");

  const counts: Record<string, number> = {
    "customer_ext.csv": customers,
    "profiles.csv": customers,
    "order_ext.csv": orders,
    "stocks.csv": parts,
  };

  const expected = EXPECTED_SYNTHETIC_ROWS[sf];
  if (expected !== undefined) {
    for (const [file, expectedRows] of Object.entries(expected)) {
      const actual = counts[file];
      if (actual !== expectedRows) {
        log(`[warn] synthetic ${file}: ${actual} rows (contract expects ${expectedRows} for SF${sf})`);
      }
    }
  }
  return { counts };
}

// ---------------------------------------------------------------------------
// Manifest step (sha256 of file bytes)
// ---------------------------------------------------------------------------

interface ManifestEntry {
  readonly relPath: string;
  readonly absPath: string;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function writeManifest(manifestPath: string, entries: readonly ManifestEntry[]): Promise<void> {
  const sorted = [...entries].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const lines: string[] = [];
  for (const entry of sorted) {
    lines.push(`${await sha256File(entry.absPath)}  ${entry.relPath}`);
  }
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, `${lines.join("\n")}\n`, "utf8");
}

function tpchManifestEntries(tpchDir: string): ManifestEntry[] {
  return TPCH_TABLES.map((table) => {
    const absPath = tpchCsvPath(tpchDir, table.name);
    return { relPath: relToWorkspace(absPath), absPath };
  });
}

function syntheticManifestEntries(synthDir: string): ManifestEntry[] {
  return SYNTHETIC_FILES.map((fileName) => {
    const absPath = join(synthDir, fileName);
    return { relPath: relToWorkspace(absPath), absPath };
  });
}

/** Soft cross-check: sf001 tpch manifest hashes must match foundation stats.json. */
function crossCheckFoundationStats(entries: readonly ManifestEntry[]): void {
  const statsPath = join(WORKSPACE_ROOT, "datasets/tpch_sf001/stats.json");
  if (!existsSync(statsPath)) {
    log("[check] datasets/tpch_sf001/stats.json absent; skipping foundation sha256 cross-check");
    return;
  }
  try {
    const stats = JSON.parse(readFileSync(statsPath, "utf8")) as { tables?: Record<string, { sha256?: string }> };
    const manifestPath = join(WORKSPACE_ROOT, "datasets/manifests/tpch_sf001.sha256");
    const manifest = readFileSync(manifestPath, "utf8");
    let matched = 0;
    for (const table of TPCH_TABLES) {
      const expectedHash = stats.tables?.[table.name]?.sha256;
      if (typeof expectedHash !== "string") continue;
      if (manifest.includes(`${expectedHash}  datasets/tpch_sf001/${table.name}.csv`)) matched += 1;
      else log(`[warn] foundation sha256 mismatch for ${table.name} vs stats.json`);
    }
    if (matched > 0) log(`[check] foundation tpch_sf001 manifest matches stats.json sha256 (${matched}/${TPCH_TABLES.length} tables)`);
  } catch (error) {
    log(`[warn] could not cross-check foundation stats.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// CLI + main
// ---------------------------------------------------------------------------

function parseSfArg(argv: readonly string[]): Sf {
  let raw: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--sf") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("--sf requires a value (0.01|0.1|0.5|1)");
      raw = next;
      i += 1;
    } else if (arg.startsWith("--sf=")) {
      raw = arg.slice("--sf=".length);
    } else {
      throw new Error(`unknown argument "${arg}"\nUsage: bun run scripts/datasets/generate.ts --sf 0.01|0.1|0.5|1`);
    }
  }
  if (raw === null) {
    throw new Error(`missing required argument --sf\nUsage: bun run scripts/datasets/generate.ts --sf 0.01|0.1|0.5|1`);
  }
  if (!Object.prototype.hasOwnProperty.call(SF_KEYS, raw)) {
    throw new Error(`invalid --sf "${raw}" (expected one of 0.01, 0.1, 0.5, 1)`);
  }
  return raw as Sf;
}

async function main(): Promise<void> {
  ensureToolPath();
  const sf = parseSfArg(process.argv.slice(2));
  const sfKey = SF_KEYS[sf];

  const tpchDir = join(WORKSPACE_ROOT, "datasets", `tpch_sf${sfKey}`);
  const synthDir = join(WORKSPACE_ROOT, "datasets", "synthetic", `sf${sfKey}`);
  const manifestsDir = join(WORKSPACE_ROOT, "datasets", "manifests");
  const tpchManifestPath = join(manifestsDir, `tpch_sf${sfKey}.sha256`);
  const syntheticManifestPath = join(manifestsDir, `synthetic_sf${sfKey}.sha256`);

  log(`[start] generate.ts sf=${sf} sfKey=${sfKey} workspace=${WORKSPACE_ROOT}`);

  // 1. TPC-H CSVs (idempotent; foundation tpch_sf001 is never written).
  const generated = await generateTpch(sf, sfKey, tpchDir);
  validateTpchCsvs(tpchDir);
  const tpchCounts: Record<string, number> = {};
  for (const table of TPCH_TABLES) {
    tpchCounts[table.name] = await countCsvDataRows(tpchCsvPath(tpchDir, table.name));
  }
  const expectedTpch = EXPECTED_TPCH_ROWS[sf];
  if (expectedTpch !== undefined) {
    for (const [table, expectedRows] of Object.entries(expectedTpch)) {
      const actual = tpchCounts[table];
      if (actual !== expectedRows) {
        log(`[warn] TPC-H ${table}: ${actual} data rows (contract expects ${expectedRows} for SF${sf})`);
      }
    }
  }

  // 2. Synthetic overlay (always regenerated, deterministic).
  const synthetic = await generateSynthetic(sf, tpchDir, synthDir);
  for (const fileName of SYNTHETIC_FILES) {
    const filePath = join(synthDir, fileName);
    if (!existsSync(filePath)) throw new Error(`synthetic output missing: ${relToWorkspace(filePath)}`);
  }
  // Cross-check: synthetic coverage must equal the TPC-H row counts.
  const coverageChecks: ReadonlyArray<readonly [string, number, number]> = [
    ["customer_ext.csv", synthetic.counts["customer_ext.csv"] ?? -1, tpchCounts["customer"] ?? -1],
    ["profiles.csv", synthetic.counts["profiles.csv"] ?? -1, tpchCounts["customer"] ?? -1],
    ["order_ext.csv", synthetic.counts["order_ext.csv"] ?? -1, tpchCounts["orders"] ?? -1],
    ["stocks.csv", synthetic.counts["stocks.csv"] ?? -1, tpchCounts["part"] ?? -1],
  ];
  for (const [fileName, syntheticRows, tpchRows] of coverageChecks) {
    if (syntheticRows !== tpchRows) {
      throw new Error(`coverage mismatch for ${fileName}: ${syntheticRows} synthetic rows vs ${tpchRows} TPC-H rows`);
    }
  }

  // 3. Manifests.
  await writeManifest(tpchManifestPath, tpchManifestEntries(tpchDir));
  await writeManifest(syntheticManifestPath, syntheticManifestEntries(synthDir));
  if (sfKey === "001") crossCheckFoundationStats(tpchManifestEntries(tpchDir));

  // 4. Summary.
  const summary: string[] = [];
  summary.push("");
  summary.push(`[summary] sf=${sf} (sfKey=${sfKey})`);
  summary.push(`[summary] TPC-H dir: ${relToWorkspace(tpchDir)}/ (${generated ? "generated now" : "exists, skip"})`);
  for (const table of TPCH_TABLES) summary.push(`  tpch.${table.name.padEnd(9)} ${String(tpchCounts[table.name] ?? 0).padStart(8)} rows`);
  summary.push(`[summary] synthetic dir: ${relToWorkspace(synthDir)}/ (deterministic, regenerated)`);
  for (const fileName of SYNTHETIC_FILES) {
    summary.push(`  synthetic.${fileName.padEnd(17)} ${String(synthetic.counts[fileName] ?? 0).padStart(8)} rows`);
  }
  summary.push(`[summary] manifests: ${relToWorkspace(tpchManifestPath)} (8 files), ${relToWorkspace(syntheticManifestPath)} (4 files)`);
  summary.push(`[summary] status: OK`);
  log(summary.join("\n"));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[fatal] ${message}`);
  if (error instanceof Error && error.stack !== undefined) console.error(error.stack);
  process.exit(1);
});
