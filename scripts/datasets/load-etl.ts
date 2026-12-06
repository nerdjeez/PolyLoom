// =============================================================================
// scripts/datasets/load-etl.ts — materialisasi baseline ETL (strategi S2).
//
//   bun run scripts/datasets/load-etl.ts --sf 0.01
//
// PENTING (koreksi kontrak §3): `dv_etl` adalah SCHEMA di dalam database
// PostgreSQL `dv_rel` — BUKAN database terpisah (PostgreSQL tidak bisa kueri
// lintas database; frozen etl.sql dijalankan lewat endpoint PG database=dv_rel
// dengan `FROM dv_etl.customer_flat`). Skrip ini:
//   1. CREATE SCHEMA IF NOT EXISTS dv_etl
//   2. drop/create staging `dv_etl.stg_*` lalu memuat 8 CSV TPC-H + 4 CSV sintetis
//   3. drop/create + materialisasi `dv_etl.{customer,order,lineitem}_flat` via
//      INSERT ... SELECT (join staging), buat index filter/join, ANALYZE
//   4. verifikasi jumlah baris (flat == staging == kontrak), tulis manifest
//      datasets/manifests/etl_sf<key>.json, lalu hapus tabel staging.
//
// Sifat: IDEMPOTEN (drop & recreate tiap run), streaming, tanpa COPY.
// =============================================================================

import {
  BATCH_SIZES,
  SYNTHETIC_FILES,
  TPCH_TABLES,
  assertCountsMatch,
  closePgPool,
  createLogger,
  createPgPool,
  csvRowBatches,
  displayPath,
  elapsedMs,
  expectedTpchRows,
  flattenRows,
  formatDuration,
  hasHelpArg,
  nowMs,
  parseSfArg,
  pgInsertStatement,
  prepareDatasetFixtures,
  printCountTable,
  withPgTransaction,
  writeEtlManifest,
  type CountRow,
  type DatasetFixtures,
  type EtlManifest,
  type Logger,
  type Sf,
  type SyntheticFile,
  type TpchTable,
} from "./lib.ts";
import { loadConfig } from "../../src/config.ts";
import type { PoolClient as PgPoolClient } from "pg";

type PgPoolHandle = ReturnType<typeof createPgPool>;

const ETL_SCHEMA = "dv_etl";
const FLAT_TABLE_NAMES = ["customer_flat", "order_flat", "lineitem_flat"] as const;
type FlatTable = (typeof FLAT_TABLE_NAMES)[number];

const USAGE = `Penggunaan: bun run scripts/datasets/load-etl.ts --sf <0.01|0.1|0.5|1>

Materialisasi dv_etl (SCHEMA di database dv_rel, bukan database terpisah):
staging 8 CSV TPC-H + 4 CSV sintetis → dv_etl.customer_flat / order_flat /
lineitem_flat (persis kolom yang dipakai etl.sql q1..q4), lalu verifikasi
jumlah baris + manifest datasets/manifests/etl_sf<key>.json.`;

// -----------------------------------------------------------------------------
// DDL staging (skema TPC-H: BIGINT untuk key, NUMERIC(15,2) harga, DATE tanggal)
// -----------------------------------------------------------------------------

const STAGING_TPCH_DDL: Readonly<Record<TpchTable, string>> = {
  customer: `CREATE TABLE dv_etl.stg_customer (
     c_custkey BIGINT,
     c_name TEXT,
     c_address TEXT,
     c_nationkey INTEGER,
     c_phone TEXT,
     c_acctbal NUMERIC(15,2),
     c_mktsegment TEXT,
     c_comment TEXT
   )`,
  orders: `CREATE TABLE dv_etl.stg_orders (
     o_orderkey BIGINT,
     o_custkey BIGINT,
     o_orderstatus TEXT,
     o_totalprice NUMERIC(15,2),
     o_orderdate DATE,
     o_orderpriority TEXT,
     o_clerk TEXT,
     o_shippriority INTEGER,
     o_comment TEXT
   )`,
  lineitem: `CREATE TABLE dv_etl.stg_lineitem (
     l_orderkey BIGINT,
     l_partkey BIGINT,
     l_suppkey BIGINT,
     l_linenumber BIGINT,
     l_quantity NUMERIC(15,2),
     l_extendedprice NUMERIC(15,2),
     l_discount NUMERIC(15,2),
     l_tax NUMERIC(15,2),
     l_returnflag TEXT,
     l_linestatus TEXT,
     l_shipdate DATE,
     l_commitdate DATE,
     l_receiptdate DATE,
     l_shipinstruct TEXT,
     l_shipmode TEXT,
     l_comment TEXT
   )`,
  part: `CREATE TABLE dv_etl.stg_part (
     p_partkey BIGINT,
     p_name TEXT,
     p_mfgr TEXT,
     p_brand TEXT,
     p_type TEXT,
     p_size INTEGER,
     p_container TEXT,
     p_retailprice NUMERIC(15,2),
     p_comment TEXT
   )`,
  partsupp: `CREATE TABLE dv_etl.stg_partsupp (
     ps_partkey BIGINT,
     ps_suppkey BIGINT,
     ps_availqty BIGINT,
     ps_supplycost NUMERIC(15,2),
     ps_comment TEXT
   )`,
  supplier: `CREATE TABLE dv_etl.stg_supplier (
     s_suppkey BIGINT,
     s_name TEXT,
     s_address TEXT,
     s_nationkey INTEGER,
     s_phone TEXT,
     s_acctbal NUMERIC(15,2),
     s_comment TEXT
   )`,
  nation: `CREATE TABLE dv_etl.stg_nation (
     n_nationkey INTEGER,
     n_name TEXT,
     n_regionkey INTEGER,
     n_comment TEXT
   )`,
  region: `CREATE TABLE dv_etl.stg_region (
     r_regionkey INTEGER,
     r_name TEXT,
     r_comment TEXT
   )`,
};

const STAGING_SYNTHETIC_DDL: Readonly<Record<SyntheticFile, string>> = {
  customer_ext: `CREATE TABLE dv_etl.stg_customer_ext (
     customer_id BIGINT,
     email TEXT,
     segment TEXT
   )`,
  order_ext: `CREATE TABLE dv_etl.stg_order_ext (
     order_id BIGINT,
     customer_id BIGINT,
     status TEXT,
     history TEXT,
     updated_at TEXT
   )`,
  profiles: `CREATE TABLE dv_etl.stg_profiles (
     customer_id BIGINT,
     tier TEXT,
     channel TEXT,
     loyalty_score INTEGER
   )`,
  stocks: `CREATE TABLE dv_etl.stg_stocks (
     part_id BIGINT,
     stock INTEGER,
     warehouse TEXT
   )`,
};

// -----------------------------------------------------------------------------
// DDL tabel hasil materialisasi — kolom & tipe PERSIS kontrak §3
// -----------------------------------------------------------------------------

const FLAT_DDL: Readonly<Record<FlatTable, string>> = {
  customer_flat: `CREATE TABLE dv_etl.customer_flat (
     customer_id INTEGER,
     name TEXT,
     address TEXT,
     nation_id INTEGER,
     phone TEXT,
     acctbal NUMERIC(15,2),
     market_segment TEXT,
     email TEXT,
     segment TEXT,
     tier TEXT,
     channel TEXT,
     loyalty_score INTEGER
   )`,
  order_flat: `CREATE TABLE dv_etl.order_flat (
     customer_id INTEGER,
     customer_name TEXT,
     email TEXT,
     segment TEXT,
     tier TEXT,
     channel TEXT,
     loyalty_score INTEGER,
     order_id BIGINT,
     total NUMERIC(15,2),
     order_date DATE,
     priority TEXT,
     core_status TEXT,
     status TEXT,
     history JSONB,
     updated_at TIMESTAMPTZ
   )`,
  lineitem_flat: `CREATE TABLE dv_etl.lineitem_flat (
     customer_id INTEGER,
     segment TEXT,
     tier TEXT,
     order_id BIGINT,
     status TEXT,
     line_number INTEGER,
     part_id INTEGER,
     part_name TEXT,
     part_brand TEXT,
     quantity NUMERIC(15,2),
     extended_price NUMERIC(15,2),
     discount NUMERIC(15,2),
     tax NUMERIC(15,2),
     return_flag TEXT,
     line_status TEXT,
     ship_date DATE,
     supplier_id INTEGER,
     stock INTEGER,
     warehouse TEXT,
     total NUMERIC(15,2),
     priority TEXT
   )`,
};

/** Materialisasi = join seluruh staging; nilai sintetis identik dengan Mongo/Redis. */
const FLAT_INSERT_SQL: Readonly<Record<FlatTable, string>> = {
  customer_flat: `INSERT INTO dv_etl.customer_flat
     (customer_id, name, address, nation_id, phone, acctbal, market_segment,
      email, segment, tier, channel, loyalty_score)
   SELECT c.c_custkey, c.c_name, c.c_address, c.c_nationkey, c.c_phone, c.c_acctbal, c.c_mktsegment,
          ext.email, ext.segment, p.tier, p.channel, p.loyalty_score
   FROM dv_etl.stg_customer c
   JOIN dv_etl.stg_customer_ext ext ON ext.customer_id = c.c_custkey
   JOIN dv_etl.stg_profiles p ON p.customer_id = c.c_custkey`,
  order_flat: `INSERT INTO dv_etl.order_flat
     (customer_id, customer_name, email, segment, tier, channel, loyalty_score,
      order_id, total, order_date, priority, core_status, status, history, updated_at)
   SELECT o.o_custkey, c.c_name, ext.email, ext.segment, p.tier, p.channel, p.loyalty_score,
          o.o_orderkey, o.o_totalprice, o.o_orderdate, o.o_orderpriority, o.o_orderstatus,
          oe.status, oe.history::jsonb, oe.updated_at::timestamptz
   FROM dv_etl.stg_orders o
   JOIN dv_etl.stg_customer c ON c.c_custkey = o.o_custkey
   JOIN dv_etl.stg_customer_ext ext ON ext.customer_id = o.o_custkey
   JOIN dv_etl.stg_profiles p ON p.customer_id = o.o_custkey
   JOIN dv_etl.stg_order_ext oe ON oe.order_id = o.o_orderkey`,
  lineitem_flat: `INSERT INTO dv_etl.lineitem_flat
     (customer_id, segment, tier, order_id, status, line_number, part_id, part_name, part_brand,
      quantity, extended_price, discount, tax, return_flag, line_status, ship_date, supplier_id,
      stock, warehouse, total, priority)
   SELECT o.o_custkey, ext.segment, p.tier, l.l_orderkey, oe.status, l.l_linenumber, l.l_partkey,
          pt.p_name, pt.p_brand, l.l_quantity, l.l_extendedprice, l.l_discount, l.l_tax,
          l.l_returnflag, l.l_linestatus, l.l_shipdate, l.l_suppkey,
          st.stock, st.warehouse, o.o_totalprice, o.o_orderpriority
   FROM dv_etl.stg_lineitem l
   JOIN dv_etl.stg_orders o ON o.o_orderkey = l.l_orderkey
   JOIN dv_etl.stg_customer_ext ext ON ext.customer_id = o.o_custkey
   JOIN dv_etl.stg_profiles p ON p.customer_id = o.o_custkey
   JOIN dv_etl.stg_order_ext oe ON oe.order_id = l.l_orderkey
   JOIN dv_etl.stg_part pt ON pt.p_partkey = l.l_partkey
   JOIN dv_etl.stg_stocks st ON st.part_id = l.l_partkey`,
};

/** Index filter/join sesuai kontrak §3. */
const FLAT_INDEX_DDL: readonly string[] = [
  `CREATE INDEX ix_customer_flat_marketsegment_acctbal
     ON dv_etl.customer_flat (market_segment, acctbal)`,
  `CREATE INDEX ix_order_flat_total_segment_status_priority
     ON dv_etl.order_flat (total, segment, status, priority)`,
  `CREATE INDEX ix_lineitem_flat_total_segment_quantity_order_line_part
     ON dv_etl.lineitem_flat (total, segment, quantity, order_id, line_number, part_id)`,
];

// -----------------------------------------------------------------------------
// Spesifikasi staging & helper
// -----------------------------------------------------------------------------

interface StagingSpec {
  table: string; // nama tabel staging tanpa schema, mis. "stg_customer"
  ddl: string;
  path: string;
  columns: readonly string[];
  csvRows: number;
}

function buildStagingSpecs(fixtures: DatasetFixtures): StagingSpec[] {
  const specs: StagingSpec[] = [];
  for (const table of TPCH_TABLES) {
    const fixture = fixtures.tpch[table];
    specs.push({
      table: `stg_${table}`,
      ddl: STAGING_TPCH_DDL[table],
      path: fixture.path,
      columns: fixture.columns,
      csvRows: fixture.rows,
    });
  }
  for (const file of SYNTHETIC_FILES) {
    const fixture = fixtures.synthetic[file];
    specs.push({
      table: `stg_${file}`,
      ddl: STAGING_SYNTHETIC_DDL[file],
      path: fixture.path,
      columns: fixture.columns,
      csvRows: fixture.rows,
    });
  }
  return specs;
}

function qualifiedStaging(table: string): string {
  return `${ETL_SCHEMA}.${table}`;
}

async function loadStaging(
  client: PgPoolClient,
  specs: readonly StagingSpec[],
  log: Logger,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const spec of specs) {
    const startedAt = nowMs();
    let loaded = 0;
    for await (const batch of csvRowBatches(spec.path, BATCH_SIZES.postgresEtl, {
      expectedFieldCount: spec.columns.length,
    })) {
      await client.query(
        pgInsertStatement(qualifiedStaging(spec.table), spec.columns, batch.length),
        flattenRows(batch),
      );
      loaded += batch.length;
    }
    if (loaded !== spec.csvRows) {
      throw new Error(
        `${qualifiedStaging(spec.table)}: ${loaded} baris dimuat tetapi CSV berisi ${spec.csvRows} baris ` +
          `(file berubah saat loading?)`,
      );
    }
    counts[spec.table] = loaded;
    log.info(`staging ${spec.table}: ${loaded} baris dimuat (${formatDuration(elapsedMs(startedAt))})`);
  }
  return counts;
}

async function countPgTable(pool: PgPoolHandle, qualifiedTable: string): Promise<number> {
  const result = await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM ${qualifiedTable}`);
  const value = result.rows[0]?.c;
  if (typeof value !== "number") {
    throw new Error(`COUNT(*) PostgreSQL untuk ${qualifiedTable} tidak valid: ${String(value)}`);
  }
  return value;
}

function mustGet(map: Readonly<Record<string, number>>, key: string): number {
  const value = map[key];
  if (value === undefined) throw new Error(`Jumlah baris "${key}" tidak tersedia`);
  return value;
}

// -----------------------------------------------------------------------------
// main
// -----------------------------------------------------------------------------

async function main(): Promise<void> {
  if (hasHelpArg()) {
    console.log(USAGE);
    return;
  }
  const startedAt = nowMs();
  const sf = parseSfArg();
  const cfg = loadConfig();
  const log = createLogger("load-etl");

  log.info(`SF ${sf} → PostgreSQL db=${cfg.endpoints.postgres.database} schema=${ETL_SCHEMA}`);
  log.info(`${ETL_SCHEMA} = SCHEMA di database ${cfg.endpoints.postgres.database} (bukan database terpisah)`);

  const fixtures = await prepareDatasetFixtures(sf, log);
  const specs = buildStagingSpecs(fixtures);

  const pool = createPgPool(cfg);
  try {
    // 1) Schema dv_etl (idempoten; tidak pernah CREATE DATABASE).
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${ETL_SCHEMA}`);
    log.info(`pg: schema ${ETL_SCHEMA} siap`);

    // 2) Drop tabel hasil materialisasi lama + sisa staging dari run sebelumnya.
    const dropTargets = [
      ...FLAT_TABLE_NAMES.map((name) => `${ETL_SCHEMA}.${name}`),
      ...specs.map((spec) => qualifiedStaging(spec.table)),
    ];
    await pool.query(`DROP TABLE IF EXISTS ${dropTargets.join(", ")} CASCADE`);

    // 3) Create tabel staging.
    for (const spec of specs) await pool.query(spec.ddl);
    log.info(`pg: ${specs.length} tabel staging dibuat`);

    // 4) Muat semua CSV ke staging dalam satu transaksi (atomic, batched INSERT).
    const stagingCounts = await withPgTransaction(pool, async (client) => loadStaging(client, specs, log));

    // Verifikasi staging TPC-H terhadap kontrak §1a (SF yang diketahui).
    const expectedTpch = expectedTpchRows(sf);
    if (expectedTpch !== undefined) {
      const actual: Record<string, number> = {};
      for (const table of TPCH_TABLES) actual[table] = mustGet(stagingCounts, `stg_${table}`);
      assertCountsMatch(`staging ${ETL_SCHEMA} tidak sesuai kontrak §1a SF ${sf}`, actual, expectedTpch);
    }

    // ANALYZE staging agar planner memilih hash join untuk materialisasi.
    for (const spec of specs) await pool.query(`ANALYZE ${qualifiedStaging(spec.table)}`);

    // 5) Create tabel hasil materialisasi (kolom persis kontrak §3).
    for (const name of FLAT_TABLE_NAMES) await pool.query(FLAT_DDL[name]);

    // 6) Materialisasi lewat join staging (satu transaksi, work_mem lebih besar).
    const insertRowCounts = await withPgTransaction(pool, async (client) => {
      await client.query("SET LOCAL work_mem = '64MB'");
      const rowCounts: Record<string, number | null> = {};
      for (const name of FLAT_TABLE_NAMES) {
        const statementStartedAt = nowMs();
        const result = await client.query(FLAT_INSERT_SQL[name]);
        rowCounts[name] = result.rowCount;
        log.info(
          `${ETL_SCHEMA}.${name}: materialisasi selesai (rowCount=${String(result.rowCount)}), ` +
            `${formatDuration(elapsedMs(statementStartedAt))}`,
        );
      }
      return rowCounts;
    });

    // 7) Index filter/join + ANALYZE.
    for (const indexSql of FLAT_INDEX_DDL) await pool.query(indexSql);
    for (const name of FLAT_TABLE_NAMES) await pool.query(`ANALYZE ${ETL_SCHEMA}.${name}`);
    log.info(`pg: ${FLAT_INDEX_DDL.length} index filter/join dibuat + ANALYZE`);

    // 8) Verifikasi jumlah baris: flat == staging == kontrak.
    const flatCounts: Record<string, number> = {};
    for (const name of FLAT_TABLE_NAMES) flatCounts[name] = await countPgTable(pool, `${ETL_SCHEMA}.${name}`);
    const stagingBaseline: Record<string, number> = {
      customer_flat: mustGet(stagingCounts, "stg_customer"),
      order_flat: mustGet(stagingCounts, "stg_orders"),
      lineitem_flat: mustGet(stagingCounts, "stg_lineitem"),
    };
    assertCountsMatch(
      `${ETL_SCHEMA}: jumlah baris flat != staging (overlay sintetis mungkin tidak full coverage)`,
      flatCounts,
      stagingBaseline,
    );
    for (const name of FLAT_TABLE_NAMES) {
      const inserted = insertRowCounts[name];
      if (typeof inserted === "number" && inserted !== flatCounts[name]) {
        throw new Error(`${ETL_SCHEMA}.${name}: rowCount INSERT (${inserted}) != count(*) (${flatCounts[name]})`);
      }
    }
    if (expectedTpch !== undefined) {
      assertCountsMatch(`kontrak §3: jumlah baris ${ETL_SCHEMA} SF ${sf}`, flatCounts, {
        customer_flat: expectedTpch.customer,
        order_flat: expectedTpch.orders,
        lineitem_flat: expectedTpch.lineitem,
      });
    }

    // 9) Manifest.
    const manifest: EtlManifest = {
      sf,
      generatedAt: new Date().toISOString(),
      counts: flatCounts,
    };
    const manifestPath = await writeEtlManifest(sf, manifest);

    // 10) Bersihkan staging.
    await pool.query(`DROP TABLE IF EXISTS ${specs.map((spec) => qualifiedStaging(spec.table)).join(", ")}`);
    log.info(`pg: ${specs.length} tabel staging dihapus`);

    // Ringkasan.
    const summary: CountRow[] = [];
    for (const name of FLAT_TABLE_NAMES) {
      summary.push({
        label: `${ETL_SCHEMA}.${name}`,
        actual: mustGet(flatCounts, name),
        expected: mustGet(stagingBaseline, name),
      });
    }
    printCountTable(log, `ringkasan ${ETL_SCHEMA} SF ${sf} (flat vs staging)`, summary);
    log.info(`manifest: ${displayPath(manifestPath)}`);
    log.info(`SELESAI dalam ${formatDuration(elapsedMs(startedAt))}`);
  } finally {
    await closePgPool(pool);
  }
}

main().catch((error: unknown) => {
  console.error(`[load-etl] FATAL: ${(error as Error).message}`);
  if (process.env.DV_DEBUG === "1") console.error((error as Error).stack);
  process.exitCode = 1;
});
