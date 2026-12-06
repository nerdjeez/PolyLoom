// =============================================================================
// scripts/datasets/load-all.ts — muat dataset SF terpilih ke 4 DBMS.
//
//   bun run scripts/datasets/load-all.ts --sf 0.01
//
// Target (lihat kontrak Wave-1 §2 + catalog/gav.catalog.json):
//   * PostgreSQL `dv_rel`  : 2 tabel (customer, orders)        — batch INSERT
//   * MySQL `dv_mysql`     : 6 tabel TPC-H                      — batch INSERT
//   * MongoDB `dv`         : customer_ext, order_ext            — insertMany
//   * Redis db 0           : customer:{id}:profile, product:{id}:stock — pipeline HSET
//
// Sifat: IDEMPOTEN (drop & recreate tiap run), streaming (tidak pernah membaca
// satu file CSV penuh ke RAM), dan memverifikasi jumlah baris DB vs CSV vs
// kontrak; manifest ditulis ke datasets/manifests/load_sf<key>.json.
//
// Tahap D (§1.1): setelah SEMUA verifikasi jumlah baris sukses, tulis juga
// datasets/manifests/active_sf.txt (satu baris: SF yang baru aktif) — dipakai
// orchestration/run_matrix.sh sebagai gate data-state sebelum k6.
// =============================================================================

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  BATCH_SIZES,
  TPCH_TABLES,
  assertCountsMatch,
  closeMongo,
  closeMySqlPool,
  closePgPool,
  closeRedis,
  connectMongo,
  connectRedis,
  createLogger,
  createMySqlPool,
  createPgPool,
  csvRowBatches,
  customerProfileKey,
  displayPath,
  dropMongoCollection,
  elapsedMs,
  expectedTpchRows,
  flattenRows,
  formatDuration,
  hasHelpArg,
  manifestsDir,
  mysqlInsertStatement,
  nowMs,
  parseSfArg,
  pgInsertStatement,
  prepareDatasetFixtures,
  printCountTable,
  productStockKey,
  withMySqlTransaction,
  withPgTransaction,
  writeLoadManifest,
  type CountRow,
  type DatasetFixtures,
  type LoadManifest,
  type Logger,
  type Sf,
} from "./lib.ts";
import { loadConfig } from "../../src/config.ts";

type PgPoolHandle = ReturnType<typeof createPgPool>;
type MySqlPoolHandle = ReturnType<typeof createMySqlPool>;
type RedisPipeline = ReturnType<Awaited<ReturnType<typeof connectRedis>>["pipeline"]>;

const PG_TABLES = ["customer", "orders"] as const;
const MYSQL_TABLES = ["lineitem", "part", "partsupp", "supplier", "nation", "region"] as const;
type MysqlTable = (typeof MYSQL_TABLES)[number];

const USAGE = `Penggunaan: bun run scripts/datasets/load-all.ts --sf <0.01|0.1|0.5|1>

Memuat TPC-H + overlay sintetis ke PostgreSQL (dv_rel), MySQL (dv_mysql),
MongoDB (dv) dan Redis db 0. Drop & recreate (idempotent), lalu verifikasi
jumlah baris dan tulis datasets/manifests/load_sf<key>.json. Setelah semua
verifikasi sukses, tulis juga datasets/manifests/active_sf.txt (satu baris SF
aktif) yang dipakai gate data-state orchestration/run_matrix.sh.`;

// -----------------------------------------------------------------------------
// PostgreSQL dv_rel — customer & orders
// -----------------------------------------------------------------------------

const PG_DDL = [
  `CREATE TABLE customer (
     c_custkey INTEGER PRIMARY KEY,
     c_name TEXT,
     c_address TEXT,
     c_nationkey INTEGER,
     c_phone TEXT,
     c_acctbal NUMERIC(15,2),
     c_mktsegment TEXT,
     c_comment TEXT
   )`,
  `CREATE TABLE orders (
     o_orderkey BIGINT PRIMARY KEY,
     o_custkey INTEGER,
     o_orderstatus TEXT,
     o_totalprice NUMERIC(15,2),
     o_orderdate DATE,
     o_orderpriority TEXT,
     o_clerk TEXT,
     o_shippriority INTEGER,
     o_comment TEXT
   )`,
] as const;

async function countPgTable(pool: PgPoolHandle, table: string): Promise<number> {
  const result = await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM ${table}`);
  const value = result.rows[0]?.c;
  if (typeof value !== "number") throw new Error(`COUNT(*) PostgreSQL untuk ${table} tidak valid: ${String(value)}`);
  return value;
}

async function loadPostgres(
  cfg: ReturnType<typeof loadConfig>,
  log: Logger,
  fixtures: DatasetFixtures,
): Promise<Record<string, number>> {
  const pool = createPgPool(cfg);
  try {
    log.info(`pg: drop & create tabel ${PG_TABLES.join(", ")}`);
    await pool.query(`DROP TABLE IF EXISTS ${PG_TABLES.join(", ")} CASCADE`);
    for (const statement of PG_DDL) await pool.query(statement);

    const csvCounts: Record<string, number> = {};
    for (const table of PG_TABLES) {
      const fixture = fixtures.tpch[table];
      const startedAt = nowMs();
      let loaded = 0;
      await withPgTransaction(pool, async (client) => {
        for await (const batch of csvRowBatches(fixture.path, BATCH_SIZES.postgres, {
          expectedFieldCount: fixture.columns.length,
        })) {
          await client.query(pgInsertStatement(table, fixture.columns, batch.length), flattenRows(batch));
          loaded += batch.length;
        }
      });
      if (loaded !== fixture.rows) {
        throw new Error(`pg.${table}: ${loaded} baris dimuat tetapi CSV berisi ${fixture.rows} baris (file berubah saat loading?)`);
      }
      csvCounts[table] = loaded;
      log.info(`pg.${table}: ${loaded} baris dimuat (${formatDuration(elapsedMs(startedAt))})`);
    }

    await pool.query("CREATE INDEX ix_orders_o_custkey ON orders (o_custkey)");
    await pool.query("CREATE INDEX ix_customer_mktsegment_acctbal ON customer (c_mktsegment, c_acctbal)");
    await pool.query("ANALYZE customer");
    await pool.query("ANALYZE orders");

    const dbCounts: Record<string, number> = {};
    for (const table of PG_TABLES) dbCounts[table] = await countPgTable(pool, table);
    assertCountsMatch("PostgreSQL dv_rel: jumlah baris DB != CSV", dbCounts, csvCounts);
    return dbCounts;
  } finally {
    await closePgPool(pool);
  }
}

// -----------------------------------------------------------------------------
// MySQL dv_mysql — 6 tabel TPC-H
// -----------------------------------------------------------------------------

const MYSQL_DDL: Readonly<Record<MysqlTable, string>> = {
  lineitem: `CREATE TABLE lineitem (
     l_orderkey BIGINT NOT NULL,
     l_partkey BIGINT,
     l_suppkey BIGINT,
     l_linenumber BIGINT NOT NULL,
     l_quantity DECIMAL(15,2),
     l_extendedprice DECIMAL(15,2),
     l_discount DECIMAL(15,2),
     l_tax DECIMAL(15,2),
     l_returnflag CHAR(1),
     l_linestatus CHAR(1),
     l_shipdate DATE,
     l_commitdate DATE,
     l_receiptdate DATE,
     l_shipinstruct VARCHAR(32),
     l_shipmode VARCHAR(16),
     l_comment VARCHAR(64),
     PRIMARY KEY (l_orderkey, l_linenumber),
     KEY ix_lineitem_l_partkey (l_partkey),
     KEY ix_lineitem_l_suppkey (l_suppkey),
     KEY ix_lineitem_l_shipdate (l_shipdate)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  part: `CREATE TABLE part (
     p_partkey BIGINT NOT NULL,
     p_name VARCHAR(64),
     p_mfgr VARCHAR(32),
     p_brand VARCHAR(16),
     p_type VARCHAR(32),
     p_size INTEGER,
     p_container VARCHAR(16),
     p_retailprice DECIMAL(15,2),
     p_comment VARCHAR(64),
     PRIMARY KEY (p_partkey),
     KEY ix_part_p_brand (p_brand)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  partsupp: `CREATE TABLE partsupp (
     ps_partkey BIGINT NOT NULL,
     ps_suppkey BIGINT NOT NULL,
     ps_availqty BIGINT,
     ps_supplycost DECIMAL(15,2),
     ps_comment VARCHAR(256),
     PRIMARY KEY (ps_partkey, ps_suppkey),
     KEY ix_partsupp_ps_suppkey (ps_suppkey)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  supplier: `CREATE TABLE supplier (
     s_suppkey BIGINT NOT NULL,
     s_name VARCHAR(32),
     s_address VARCHAR(64),
     s_nationkey INTEGER,
     s_phone VARCHAR(20),
     s_acctbal DECIMAL(15,2),
     s_comment VARCHAR(160),
     PRIMARY KEY (s_suppkey)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  nation: `CREATE TABLE nation (
     n_nationkey INTEGER NOT NULL,
     n_name VARCHAR(32),
     n_regionkey INTEGER,
     n_comment VARCHAR(256),
     PRIMARY KEY (n_nationkey)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  region: `CREATE TABLE region (
     r_regionkey INTEGER NOT NULL,
     r_name VARCHAR(32),
     r_comment VARCHAR(256),
     PRIMARY KEY (r_regionkey)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

function mysqlRows(rows: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(rows)) throw new Error("Respons MySQL bukan result set");
  return rows as Array<Record<string, unknown>>;
}

async function mysqlMaxAllowedPacket(pool: MySqlPoolHandle): Promise<number> {
  const [rows] = await pool.query("SHOW VARIABLES LIKE 'max_allowed_packet'");
  const value = Number(mysqlRows(rows)[0]?.["Value"]);
  return Number.isFinite(value) && value > 0 ? value : 4 * 1024 * 1024;
}

async function countMySqlTable(pool: MySqlPoolHandle, table: MysqlTable): Promise<number> {
  const [rows] = await pool.query(`SELECT COUNT(*) AS c FROM \`${table}\``);
  const value = Number(mysqlRows(rows)[0]?.["c"]);
  if (!Number.isFinite(value)) throw new Error(`COUNT(*) MySQL untuk ${table} tidak valid: ${String(value)}`);
  return value;
}

/** Perkiraan byte payload satu baris untuk menghormati max_allowed_packet. */
function estimateRowBytes(values: readonly string[]): number {
  let bytes = 16;
  for (const value of values) bytes += value.length + 8;
  return bytes;
}

/** Pecah satu batch menjadi sub-batch yang aman terhadap max_allowed_packet. */
function splitRowsByByteBudget(rows: readonly (readonly string[])[], budgetBytes: number): string[][][] {
  const batches: string[][][] = [];
  let current: string[][] = [];
  let currentBytes = 0;
  for (const row of rows) {
    const rowBytes = estimateRowBytes(row);
    if (current.length > 0 && currentBytes + rowBytes > budgetBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push([...row]);
    currentBytes += rowBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function loadMysql(
  cfg: ReturnType<typeof loadConfig>,
  log: Logger,
  fixtures: DatasetFixtures,
): Promise<Record<string, number>> {
  const pool = createMySqlPool(cfg);
  try {
    const packetBytes = await mysqlMaxAllowedPacket(pool);
    const byteBudget = Math.max(256 * 1024, Math.floor(packetBytes * 0.5));
    log.info(`mysql: max_allowed_packet=${packetBytes} byte, budget per statement=${byteBudget} byte`);

    log.info(`mysql: drop & create tabel ${MYSQL_TABLES.join(", ")}`);
    await pool.query(`DROP TABLE IF EXISTS ${MYSQL_TABLES.join(", ")}`);
    for (const table of MYSQL_TABLES) await pool.query(MYSQL_DDL[table]);

    const csvCounts: Record<string, number> = {};
    for (const table of MYSQL_TABLES) {
      const fixture = fixtures.tpch[table];
      const startedAt = nowMs();
      let loaded = 0;
      await withMySqlTransaction(pool, async (connection) => {
        for await (const batch of csvRowBatches(fixture.path, BATCH_SIZES.mysql, {
          expectedFieldCount: fixture.columns.length,
        })) {
          for (const chunk of splitRowsByByteBudget(batch, byteBudget)) {
            await connection.query(mysqlInsertStatement(table, fixture.columns, chunk.length), flattenRows(chunk));
          }
          loaded += batch.length;
        }
      });
      if (loaded !== fixture.rows) {
        throw new Error(
          `mysql.${table}: ${loaded} baris dimuat tetapi CSV berisi ${fixture.rows} baris (file berubah saat loading?)`,
        );
      }
      csvCounts[table] = loaded;
      log.info(`mysql.${table}: ${loaded} baris dimuat (${formatDuration(elapsedMs(startedAt))})`);
    }

    await pool.query(`ANALYZE TABLE ${MYSQL_TABLES.join(", ")}`);
    const dbCounts: Record<string, number> = {};
    for (const table of MYSQL_TABLES) dbCounts[table] = await countMySqlTable(pool, table);
    assertCountsMatch("MySQL dv_mysql: jumlah baris DB != CSV", dbCounts, csvCounts);
    return dbCounts;
  } finally {
    await closeMySqlPool(pool);
  }
}

// -----------------------------------------------------------------------------
// MongoDB dv — customer_ext & order_ext
// -----------------------------------------------------------------------------

interface CustomerExtDoc {
  customer_id: number;
  email: string;
  segment: string;
}

interface OrderExtDoc {
  order_id: number;
  customer_id: number;
  status: string;
  history: unknown;
  updated_at: Date;
}

function requireField(values: readonly string[], index: number, label: string): string {
  const value = values[index];
  if (value === undefined) throw new Error(`${label}: kolom #${index + 1} tidak tersedia`);
  return value;
}

function parseIntegerField(values: readonly string[], index: number, label: string): number {
  const raw = requireField(values, index, label);
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${label} bukan integer: ${JSON.stringify(raw)}`);
  return value;
}

async function loadMongo(
  cfg: ReturnType<typeof loadConfig>,
  log: Logger,
  fixtures: DatasetFixtures,
): Promise<Record<string, number>> {
  const handle = await connectMongo(cfg);
  try {
    const { db } = handle;
    log.info("mongo: drop koleksi customer_ext & order_ext");
    await dropMongoCollection(db, "customer_ext");
    await dropMongoCollection(db, "order_ext");

    const startedAt = nowMs();
    const customerExt = db.collection<CustomerExtDoc>("customer_ext");
    const customerFixture = fixtures.synthetic.customer_ext;
    let customerRows = 0;
    for await (const batch of csvRowBatches(customerFixture.path, BATCH_SIZES.mongodb, {
      expectedFieldCount: customerFixture.columns.length,
    })) {
      const docs: CustomerExtDoc[] = batch.map((values) => ({
        customer_id: parseIntegerField(values, 0, "customer_ext.customer_id"),
        email: requireField(values, 1, "customer_ext.email"),
        segment: requireField(values, 2, "customer_ext.segment"),
      }));
      await customerExt.insertMany(docs, { ordered: false });
      customerRows += docs.length;
    }

    const orderExt = db.collection<OrderExtDoc>("order_ext");
    const orderFixture = fixtures.synthetic.order_ext;
    let orderRows = 0;
    for await (const batch of csvRowBatches(orderFixture.path, BATCH_SIZES.mongodb, {
      expectedFieldCount: orderFixture.columns.length,
    })) {
      const docs: OrderExtDoc[] = batch.map((values) => {
        const orderId = parseIntegerField(values, 0, "order_ext.order_id");
        const customerId = parseIntegerField(values, 1, "order_ext.customer_id");
        const historyText = requireField(values, 3, "order_ext.history");
        let history: unknown;
        try {
          history = JSON.parse(historyText);
        } catch (error) {
          throw new Error(`order_ext.history bukan JSON valid (order_id=${orderId}): ${(error as Error).message}`);
        }
        const updatedAtText = requireField(values, 4, "order_ext.updated_at");
        const updatedAt = new Date(updatedAtText);
        if (Number.isNaN(updatedAt.getTime())) {
          throw new Error(`order_ext.updated_at bukan timestamp valid (order_id=${orderId}): ${JSON.stringify(updatedAtText)}`);
        }
        return {
          order_id: orderId,
          customer_id: customerId,
          status: requireField(values, 2, "order_ext.status"),
          history,
          updated_at: updatedAt,
        };
      });
      await orderExt.insertMany(docs, { ordered: false });
      orderRows += docs.length;
    }

    // Index setelah load: unique index sekaligus memvalidasi tidak ada duplikat kunci join.
    await customerExt.createIndex({ customer_id: 1 }, { unique: true, name: "uq_customer_ext_customer_id" });
    await customerExt.createIndex({ segment: 1 }, { name: "ix_customer_ext_segment" });
    await orderExt.createIndex({ order_id: 1 }, { unique: true, name: "uq_order_ext_order_id" });
    await orderExt.createIndex({ customer_id: 1 }, { name: "ix_order_ext_customer_id" });
    await orderExt.createIndex({ status: 1 }, { name: "ix_order_ext_status" });

    const dbCounts: Record<string, number> = {
      customer_ext: await customerExt.countDocuments({}),
      order_ext: await orderExt.countDocuments({}),
    };
    const csvCounts: Record<string, number> = { customer_ext: customerFixture.rows, order_ext: orderFixture.rows };
    if (customerRows !== customerFixture.rows || orderRows !== orderFixture.rows) {
      throw new Error(`mongo: baris dimuat (${customerRows}/${orderRows}) != CSV (${customerFixture.rows}/${orderFixture.rows})`);
    }
    assertCountsMatch("MongoDB dv: jumlah dokumen != CSV sintetis", dbCounts, csvCounts);
    log.info(
      `mongo: ${dbCounts["customer_ext"] ?? 0} customer_ext + ${dbCounts["order_ext"] ?? 0} order_ext ` +
        `(${formatDuration(elapsedMs(startedAt))})`,
    );
    return dbCounts;
  } finally {
    await closeMongo(handle);
  }
}

// -----------------------------------------------------------------------------
// Redis db 0 — profil pelanggan & stok produk
// -----------------------------------------------------------------------------

async function execRedisPipeline(pipeline: RedisPipeline): Promise<void> {
  const results = await pipeline.exec();
  if (results === null) throw new Error("pipeline Redis gagal: exec() mengembalikan null");
  for (const item of results) {
    const error = item[0];
    if (error) throw error;
  }
}

async function loadRedis(
  cfg: ReturnType<typeof loadConfig>,
  log: Logger,
  fixtures: DatasetFixtures,
): Promise<number> {
  const redis = await connectRedis(cfg);
  try {
    log.info(`redis: FLUSHDB pada db ${cfg.endpoints.redis.database}`);
    await redis.flushdb();
    const startedAt = nowMs();

    const profileFixture = fixtures.synthetic.profiles;
    let profiles = 0;
    for await (const batch of csvRowBatches(profileFixture.path, BATCH_SIZES.redis, {
      expectedFieldCount: profileFixture.columns.length,
    })) {
      const pipeline = redis.pipeline();
      for (const values of batch) {
        pipeline.hset(
          customerProfileKey(requireField(values, 0, "profiles.customer_id")),
          "tier",
          requireField(values, 1, "profiles.tier"),
          "channel",
          requireField(values, 2, "profiles.channel"),
          "loyalty_score",
          requireField(values, 3, "profiles.loyalty_score"),
        );
      }
      await execRedisPipeline(pipeline);
      profiles += batch.length;
    }

    const stockFixture = fixtures.synthetic.stocks;
    let stocks = 0;
    for await (const batch of csvRowBatches(stockFixture.path, BATCH_SIZES.redis, {
      expectedFieldCount: stockFixture.columns.length,
    })) {
      const pipeline = redis.pipeline();
      for (const values of batch) {
        pipeline.hset(
          productStockKey(requireField(values, 0, "stocks.part_id")),
          "stock",
          requireField(values, 1, "stocks.stock"),
          "warehouse",
          requireField(values, 2, "stocks.warehouse"),
        );
      }
      await execRedisPipeline(pipeline);
      stocks += batch.length;
    }

    const expectedKeys = fixtures.synthetic.profiles.rows + fixtures.synthetic.stocks.rows;
    const dbsize = await redis.dbsize();
    if (dbsize !== expectedKeys) {
      throw new Error(`Redis DBSIZE=${dbsize} != ${expectedKeys} (profiles ${profiles} + stocks ${stocks})`);
    }
    assertCountsMatch(
      "Redis db0: jumlah key != CSV sintetis",
      { customer_profiles: profiles, product_stocks: stocks },
      { customer_profiles: profileFixture.rows, product_stocks: stockFixture.rows },
    );
    log.info(
      `redis: ${profiles} customer profile + ${stocks} product stock = DBSIZE ${dbsize} ` +
        `(${formatDuration(elapsedMs(startedAt))})`,
    );
    return dbsize;
  } finally {
    await closeRedis(redis);
  }
}

// -----------------------------------------------------------------------------
// main
// -----------------------------------------------------------------------------

function mustGet(map: Readonly<Record<string, number>>, key: string): number {
  const value = map[key];
  if (value === undefined) throw new Error(`Jumlah baris "${key}" tidak tersedia`);
  return value;
}

/**
 * Tulis marker SF aktif (`datasets/manifests/active_sf.txt`, satu baris angka SF)
 * HANYA setelah seluruh load + verifikasi jumlah baris sukses (Tahap D §1.1).
 * Idempoten: menimpa isi lama; direktori dibuat bila perlu.
 */
async function writeActiveSfMarker(sf: Sf, log: Logger): Promise<string> {
  const dir = manifestsDir();
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, "active_sf.txt");
  await writeFile(path, `${sf}\n`, "utf8");
  log.info(`active_sf.txt: SF aktif = ${sf} → ${displayPath(path)} (dipakai gate data-state run_matrix.sh)`);
  return path;
}

async function main(): Promise<void> {
  if (hasHelpArg()) {
    console.log(USAGE);
    return;
  }
  const startedAt = nowMs();
  const sf = parseSfArg();
  const cfg = loadConfig();
  const log = createLogger("load-all");

  log.info(`SF ${sf} → PG db=${cfg.endpoints.postgres.database}`);
  log.info(
    `        MySQL db=${cfg.endpoints.mysql.database} · Mongo db=${cfg.endpoints.mongodb.database} · ` +
      `Redis db=${cfg.endpoints.redis.database}`,
  );
  log.info("mode: drop & recreate (idempoten), batched/streaming");

  const fixtures = await prepareDatasetFixtures(sf, log);

  const pgCounts = await loadPostgres(cfg, log, fixtures);
  const mysqlCounts = await loadMysql(cfg, log, fixtures);
  const mongoCounts = await loadMongo(cfg, log, fixtures);
  const redisKeys = await loadRedis(cfg, log, fixtures);

  // Gabungkan seluruh tabel TPC-H (PG + MySQL) lalu bandingkan dengan kontrak §1a.
  const allTpch: Record<string, number> = {};
  for (const table of PG_TABLES) allTpch[table] = mustGet(pgCounts, table);
  for (const table of MYSQL_TABLES) allTpch[table] = mustGet(mysqlCounts, table);
  const expectedTpch = expectedTpchRows(sf);
  if (expectedTpch !== undefined) assertCountsMatch(`kontrak §1a SF ${sf}`, allTpch, expectedTpch);

  const manifest: LoadManifest = {
    sf,
    generatedAt: new Date().toISOString(),
    counts: {
      postgres: pgCounts,
      mysql: mysqlCounts,
      mongodb: mongoCounts,
      redis: { keys: redisKeys },
    },
    csvRows: allTpch,
  };
  const manifestPath = await writeLoadManifest(sf, manifest);
  // Marker SF aktif ditulis SETELAH manifest + semua verifikasi baris sukses.
  await writeActiveSfMarker(sf, log);

  const summary: CountRow[] = [];
  for (const table of PG_TABLES) {
    summary.push({
      label: `postgres.${table}`,
      actual: mustGet(pgCounts, table),
      expected: fixtures.tpch[table].rows,
    });
  }
  for (const table of MYSQL_TABLES) {
    summary.push({
      label: `mysql.${table}`,
      actual: mustGet(mysqlCounts, table),
      expected: fixtures.tpch[table].rows,
    });
  }
  summary.push({
    label: "mongodb.customer_ext",
    actual: mustGet(mongoCounts, "customer_ext"),
    expected: fixtures.synthetic.customer_ext.rows,
  });
  summary.push({
    label: "mongodb.order_ext",
    actual: mustGet(mongoCounts, "order_ext"),
    expected: fixtures.synthetic.order_ext.rows,
  });
  summary.push({
    label: "redis.keys",
    actual: redisKeys,
    expected: fixtures.synthetic.profiles.rows + fixtures.synthetic.stocks.rows,
  });
  printCountTable(log, `ringkasan SF ${sf} (DB vs CSV)`, summary);
  log.info(`manifest: ${displayPath(manifestPath)}`);
  log.info(`SELESAI dalam ${formatDuration(elapsedMs(startedAt))}`);
}

main().catch((error: unknown) => {
  console.error(`[load-all] FATAL: ${(error as Error).message}`);
  if (process.env.DV_DEBUG === "1") console.error((error as Error).stack);
  process.exitCode = 1;
});
