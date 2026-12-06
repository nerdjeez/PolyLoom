// =============================================================================
// dv-middleware — Unit test hermetic wrapper SQL (Wave 1A)
//
// Tidak ada koneksi jaringan/DB: translasi diuji sebagai fungsi murni dan
// runtime `Wrapper` diuji memakai driver palsu (SqlDriver) yang merekam SQL.
// Katalog nyata dibaca dari catalog/gav.catalog.json (file beku, tanpa DB).
//
// Jalankan: bun test src/wrappers/sql.test.ts
// =============================================================================

import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { GavCatalog, validateCatalog } from "../catalog/loader.ts";
import { loadConfig } from "../config.ts";
import type { ExecContext, SourceExecution, WriteStep } from "../contracts/modules.ts";
import { DvError } from "../contracts/modules.ts";
import type { DvErrorCode } from "../contracts/modules.ts";
import type {
  Catalog, RowRecord,
} from "../contracts/types.ts";
import { InMemoryMetrics } from "../runtime/metrics.ts";
import { rowsChecksum } from "../util/canonical.ts";
import { createMySqlWrapper } from "./mysql.ts";
import { createPostgresWrapper } from "./postgres.ts";
import type { SqlDriver, SqlDriverResult } from "./sql-common.ts";
import {
  buildBeforeImageSql, buildNativeSql, buildProbeSql, buildScanSql, buildWriteSql,
  castByType, createSqlWrapper, quoteIdent,
} from "./sql-common.ts";

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

const CATALOG_PATH = fileURLToPath(new URL("../../catalog/gav.catalog.json", import.meta.url));
const catalog = GavCatalog.fromFile(CATALOG_PATH);

/** Katalog turunan dengan schema eksplisit (uji kualifikasi dv_etl). */
function schemaCatalog(): GavCatalog {
  const raw = JSON.parse(JSON.stringify(catalog.catalog)) as Record<string, unknown>;
  const entities = raw["entities"] as Record<string, unknown>;
  entities["thing"] = {
    key: ["thing_id"],
    attributes: {
      thing_id: {
        type: "int",
        sources: [{ source: "postgres", schema: "dv_etl", table: "thing_flat", column: "thing_id" }],
      },
      label: {
        type: "string",
        sources: [{ source: "postgres", schema: "dv_etl", table: "thing_flat", column: "label" }],
      },
      mongo_only: {
        type: "string",
        sources: [{ source: "mongodb", database: "dv", collection: "thing_ext", path: "label" }],
      },
    },
  };
  return new GavCatalog(validateCatalog(raw) as Catalog);
}

function plan(partial: Partial<SourceExecution> & Pick<SourceExecution, "source" | "entity">): SourceExecution {
  return {
    id: "plan-test",
    kind: "scan",
    select: [],
    filters: [],
    joins: [],
    aggregate: [],
    groupBy: [],
    orderBy: [],
    ...partial,
  };
}

function writeStep(partial: Partial<WriteStep> & Pick<WriteStep, "source" | "entity" | "op">): WriteStep {
  return {
    stepId: "step-test",
    key: {},
    ...partial,
  };
}

function makeCtx(metrics: InMemoryMetrics = new InMemoryMetrics(), overrides: Partial<ExecContext> = {}): ExecContext {
  return {
    requestId: "req-test",
    auditId: "audit-test",
    strategy: "proposed",
    deadlineMs: Date.now() + 10_000,
    metrics,
    ...overrides,
  };
}

/** Driver SQL palsu: merekam query dan mengembalikan hasil terprogram. */
class FakeDriver implements SqlDriver {
  readonly flavor: "postgres" | "mysql";
  readonly queries: { sql: string; params: readonly unknown[] }[] = [];
  closeCalls = 0;
  private readonly handler: (sql: string, params: readonly unknown[]) => Promise<SqlDriverResult>;

  constructor(
    flavor: "postgres" | "mysql",
    handler?: (sql: string, params: readonly unknown[]) => Promise<SqlDriverResult>,
  ) {
    this.flavor = flavor;
    this.handler = handler ?? (async () => ({ rows: [], affectedRows: 0 }));
  }

  async query(sql: string, params: readonly unknown[]): Promise<SqlDriverResult> {
    this.queries.push({ sql, params });
    return this.handler(sql, params);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

function expectDvError(fn: () => unknown, code: DvErrorCode): DvError {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DvError);
  const dvError = caught as DvError;
  expect(dvError.code).toBe(code);
  return dvError;
}

async function expectAsyncDvError(promise: Promise<unknown>, code: DvErrorCode): Promise<DvError> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DvError);
  const dvError = caught as DvError;
  expect(dvError.code).toBe(code);
  return dvError;
}

// -----------------------------------------------------------------------------
// PLAN Q1 (customer, PostgreSQL) — bentuk dekomposisi `proposed` §5.4
// -----------------------------------------------------------------------------
function q1Plan(): SourceExecution {
  return plan({
    id: "customer_pg",
    source: "postgres",
    entity: "customer",
    select: [
      "customer.customer_id", "customer.name", "customer.market_segment",
      "customer.acctbal", "customer.nation_id",
    ],
    filters: [
      { op: "eq", field: "customer.market_segment", value: "BUILDING" },
      { op: "gt", field: "customer.acctbal", value: 1000 },
    ],
    orderBy: [
      { field: "customer.acctbal", direction: "desc" },
      { field: "customer.customer_id", direction: "asc" },
    ],
    limit: 100,
  });
}

const Q1_PG_SQL =
  'SELECT "c_custkey" AS "customer.customer_id", "c_name" AS "customer.name", ' +
  '"c_mktsegment" AS "customer.market_segment", "c_acctbal" AS "customer.acctbal", ' +
  '"c_nationkey" AS "customer.nation_id" FROM "public"."customer" ' +
  'WHERE "c_mktsegment" = $1 AND "c_acctbal" > $2 ' +
  'ORDER BY "c_acctbal" DESC, "c_custkey" ASC LIMIT 100';

// -----------------------------------------------------------------------------
// §1 quoteIdent
// -----------------------------------------------------------------------------
describe("quoteIdent", () => {
  test("quote PG/MySQL dasar", () => {
    expect(quoteIdent("postgres", "customer")).toBe('"customer"');
    expect(quoteIdent("mysql", "customer")).toBe("`customer`");
  });

  test("alias global bertitik dipertahankan apa adanya di dalam quote", () => {
    expect(quoteIdent("postgres", "customer.customer_id")).toBe('"customer.customer_id"');
    expect(quoteIdent("mysql", "lineitem.order_id")).toBe("`lineitem.order_id`");
  });

  test("escape karakter kutip (anti injection identifier)", () => {
    expect(quoteIdent("postgres", 'a"b')).toBe('"a""b"');
    expect(quoteIdent("mysql", "a`b")).toBe("`a``b`");
  });

  test("identifier kosong / terlalu panjang / karakter kontrol ditolak", () => {
    expectDvError(() => quoteIdent("postgres", ""), "INVALID_REQUEST");
    expectDvError(() => quoteIdent("mysql", "a".repeat(300)), "INVALID_REQUEST");
    expectDvError(() => quoteIdent("postgres", "a\nb"), "INVALID_REQUEST");
    expectDvError(() => quoteIdent("mysql", "a\u0000b"), "INVALID_REQUEST");
  });
});

// -----------------------------------------------------------------------------
// §2 buildScanSql — proyeksi, filter, sort, limit, aggregate
// -----------------------------------------------------------------------------
describe("buildScanSql", () => {
  test("Q1 PostgreSQL: alias global, predicate parameterized, order by, limit", () => {
    const { sql, params } = buildScanSql("postgres", q1Plan(), catalog);
    expect(sql).toBe(Q1_PG_SQL);
    expect(params).toEqual(["BUILDING", 1000]);
  });

  test("MySQL dialek: backtick + placeholder ? + limit/offset inline", () => {
    const myPlan = plan({
      source: "mysql",
      entity: "lineitem",
      select: ["lineitem.order_id", "lineitem.line_number", "lineitem.quantity"],
      filters: [{ op: "lte", field: "lineitem.quantity", value: 5 }],
      orderBy: [{ field: "lineitem.line_number", direction: "asc" }],
      limit: 10,
      offset: 5,
    });
    const { sql, params } = buildScanSql("mysql", myPlan, catalog);
    expect(sql).toBe(
      "SELECT `l_orderkey` AS `lineitem.order_id`, `l_linenumber` AS `lineitem.line_number`, " +
      "`l_quantity` AS `lineitem.quantity` FROM `lineitem` WHERE `l_quantity` <= ? " +
      "ORDER BY `l_linenumber` ASC LIMIT 10 OFFSET 5",
    );
    expect(params).toEqual([5]);
  });

  test("MySQL offset tanpa limit memakai literal LIMIT maksimum", () => {
    const { sql } = buildScanSql("mysql", plan({
      source: "mysql",
      entity: "part",
      select: ["part.part_id"],
      offset: 3,
    }), catalog);
    expect(sql).toBe("SELECT `p_partkey` AS `part.part_id` FROM `part` LIMIT 18446744073709551615 OFFSET 3");
  });

  test("seluruh operator predikat (eq/ne/gt/gte/lt/lte/in/not_in/like/is_null/is_not_null + and/or/not)", () => {
    const operatorPlan = plan({
      source: "postgres",
      entity: "customer",
      select: ["customer.customer_id"],
      filters: [
        { op: "ne", field: "customer.nation_id", value: 1 },
        { op: "in", field: "customer.nation_id", value: [2, 3] },
        { op: "not_in", field: "customer.nation_id", value: [4] },
        { op: "like", field: "customer.name", value: "Customer%" },
        { op: "is_null", field: "customer.acctbal" },
        { op: "is_not_null", field: "customer.name" },
        { op: "gte", field: "customer.customer_id", value: "5" },
        { op: "lt", field: "customer.acctbal", value: 100 },
        {
          op: "or",
          args: [
            { op: "eq", field: "customer.market_segment", value: "BUILDING" },
            { op: "not", arg: { op: "eq", field: "customer.name", value: "X" } },
          ],
        },
      ],
    });
    const { sql, params } = buildScanSql("postgres", operatorPlan, catalog);
    expect(sql).toBe(
      'SELECT "c_custkey" AS "customer.customer_id" FROM "public"."customer" WHERE ' +
      '"c_nationkey" <> $1 AND "c_nationkey" IN ($2, $3) AND "c_nationkey" NOT IN ($4) AND ' +
      '"c_name" LIKE $5 AND "c_acctbal" IS NULL AND "c_name" IS NOT NULL AND ' +
      '"c_custkey" >= $6 AND "c_acctbal" < $7 AND ' +
      '("c_mktsegment" = $8 OR (NOT "c_name" = $9))',
    );
    // "5" (string) pada atribut int -> parameter number 5.
    expect(params).toEqual([1, 2, 3, 4, "Customer%", 5, 100, "BUILDING", "X"]);
  });

  test("eq null menjadi IS NULL dan ne null menjadi IS NOT NULL", () => {
    const { sql, params } = buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
      select: ["customer.customer_id"],
      filters: [
        { op: "eq", field: "customer.name", value: null },
        { op: "ne", field: "customer.name", value: null },
      ],
    }), catalog);
    expect(sql).toContain('WHERE "c_name" IS NULL AND "c_name" IS NOT NULL');
    expect(params).toEqual([]);
  });

  test("IN kosong menjadi 1 = 0, NOT IN kosong menjadi 1 = 1", () => {
    const { sql } = buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
      select: ["customer.customer_id"],
      filters: [
        { op: "in", field: "customer.nation_id", value: [] },
        { op: "not_in", field: "customer.nation_id", value: [] },
      ],
    }), catalog);
    expect(sql).toContain("WHERE 1 = 0 AND 1 = 1");
  });

  test("aggregate: groupBy + SUM/COUNT dengan alias, GROUP BY, ORDER BY alias", () => {
    const aggregatePlan = plan({
      source: "postgres",
      entity: "order",
      kind: "aggregate",
      select: ["order.priority", "revenue", "order_count"],
      aggregate: [
        { fn: "sum", field: "order.total", as: "revenue" },
        { fn: "count", as: "order_count" },
      ],
      groupBy: ["order.priority"],
      filters: [{ op: "gt", field: "order.total", value: 300000 }],
      orderBy: [{ field: "revenue", direction: "desc" }],
      limit: 5,
    });
    const { sql, params } = buildScanSql("postgres", aggregatePlan, catalog);
    expect(sql).toBe(
      'SELECT "o_orderpriority" AS "order.priority", SUM("o_totalprice") AS "revenue", ' +
      'COUNT(*) AS "order_count" FROM "public"."orders" WHERE "o_totalprice" > $1 ' +
      'GROUP BY "o_orderpriority" ORDER BY "revenue" DESC LIMIT 5',
    );
    expect(params).toEqual([300000]);
  });

  test("aggregate tanpa select/groupBy: hanya ekspresi COUNT(*)", () => {
    const { sql } = buildScanSql("postgres", plan({
      source: "postgres",
      entity: "order",
      kind: "aggregate",
      aggregate: [{ fn: "count", as: "n" }],
    }), catalog);
    expect(sql).toBe('SELECT COUNT(*) AS "n" FROM "public"."orders"');
  });

  test("proyeksi fallback ke kunci entitas bila select kosong", () => {
    const { sql } = buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
    }), catalog);
    expect(sql).toBe('SELECT "c_custkey" AS "customer.customer_id" FROM "public"."customer"');
  });

  test("schema eksplisit dari katalog dipakai (dv_etl)", () => {
    const custom = schemaCatalog();
    const { sql, params } = buildScanSql("postgres", plan({
      source: "postgres",
      entity: "thing",
      select: ["thing.thing_id", "thing.label"],
      filters: [{ op: "eq", field: "thing.label", value: "x" }],
      limit: 1,
    }), custom);
    expect(sql).toBe(
      'SELECT "thing_id" AS "thing.thing_id", "label" AS "thing.label" ' +
      'FROM "dv_etl"."thing_flat" WHERE "label" = $1 LIMIT 1',
    );
    expect(params).toEqual(["x"]);
  });

  test("MySQL tanpa schema: tabel tidak dikualifikasi", () => {
    const { sql } = buildScanSql("mysql", plan({
      source: "mysql",
      entity: "supplier",
      select: ["supplier.supplier_id"],
    }), catalog);
    expect(sql).toBe("SELECT `s_suppkey` AS `supplier.supplier_id` FROM `supplier`");
  });

  test("galat: atribut tidak dimiliki sumber ini -> UNPROCESSABLE", () => {
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
      select: ["customer.email"], // hanya MongoDB
    }), catalog), "UNPROCESSABLE");
  });

  test("galat: atribut/entitas tak dikenal -> INVALID_REQUEST", () => {
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
      select: ["customer.tidak_ada"],
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres",
      entity: "ghost",
      select: ["ghost.x"],
    }), catalog), "INVALID_REQUEST");
  });

  test("galat: plan sumber lain / lookup / join belum didukung", () => {
    expectDvError(() => buildScanSql("postgres", plan({
      source: "mysql",
      entity: "lineitem",
      select: ["lineitem.order_id"],
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
      kind: "lookup",
    }), catalog), "UNPROCESSABLE");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres",
      entity: "customer",
      select: ["customer.customer_id"],
      joins: [{ entity: "order", type: "inner", on: [], select: [], filters: [] }],
    }), catalog), "UNPROCESSABLE");
  });

  test("galat: limit/offset invalid, predikat invalid, agregat invalid", () => {
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres", entity: "customer", select: ["customer.customer_id"], limit: -1,
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres", entity: "customer", select: ["customer.customer_id"], limit: 1.5,
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres", entity: "customer", select: ["customer.customer_id"],
      filters: [{ op: "in", field: "customer.nation_id", value: 1 }],
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres", entity: "order", kind: "aggregate",
      aggregate: [{ fn: "sum", as: "x" }],
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildScanSql("postgres", plan({
      source: "postgres", entity: "order", kind: "aggregate",
      aggregate: [{ fn: "sum", field: "order.total", as: "x" }],
      groupBy: ["order.priority"],
      orderBy: [{ field: "order.total", direction: "desc" }],
    }), catalog), "INVALID_REQUEST");
  });
});

// -----------------------------------------------------------------------------
// §3 buildNativeSql
// -----------------------------------------------------------------------------
describe("buildNativeSql", () => {
  test("trim SQL dan params kosong", () => {
    expect(buildNativeSql("postgres", "  SELECT 1 AS ok ;  ")).toEqual({ sql: "SELECT 1 AS ok ;", params: [] });
  });

  test("SQL kosong / bukan string ditolak", () => {
    expectDvError(() => buildNativeSql("mysql", "   "), "INVALID_REQUEST");
    expectDvError(() => buildNativeSql("mysql", 42 as unknown as string), "INVALID_REQUEST");
  });
});

// -----------------------------------------------------------------------------
// §4 buildWriteSql
// -----------------------------------------------------------------------------
describe("buildWriteSql", () => {
  test("INSERT PG: subset atribut sumber ini, atribut Mongo dilewati", () => {
    const { sql, params } = buildWriteSql("postgres", writeStep({
      source: "postgres",
      entity: "customer",
      op: "insert",
      values: {
        customer_id: 900001,
        name: "E2E W1 Customer",
        email: "e2e@dvbench.example", // Mongo-only -> dilewati
        segment: "retail", // Mongo-only -> dilewati
      },
    }), catalog);
    expect(sql).toBe('INSERT INTO "public"."customer" ("c_custkey", "c_name") VALUES ($1, $2)');
    expect(params).toEqual([900001, "E2E W1 Customer"]);
  });

  test("INSERT MySQL: backtick + ?, konversi tipe parameter", () => {
    const { sql, params } = buildWriteSql("mysql", writeStep({
      source: "mysql",
      entity: "lineitem",
      op: "insert",
      values: { order_id: "1", line_number: 2, quantity: 3.5, supplier_id: 4 },
    }), catalog);
    expect(sql).toBe(
      "INSERT INTO `lineitem` (`l_orderkey`, `l_linenumber`, `l_quantity`, `l_suppkey`) VALUES (?, ?, ?, ?)",
    );
    expect(params).toEqual([1, 2, 3.5, 4]);
  });

  test("INSERT order PG: kolom native dipetakan dari atribut global", () => {
    const { sql, params } = buildWriteSql("postgres", writeStep({
      source: "postgres",
      entity: "order",
      op: "insert",
      values: {
        order_id: 9000001,
        customer_id: 900001,
        total: 500000.0,
        order_date: "1996-01-02",
        priority: "1-URGENT",
        core_status: "O",
        status: "paid", // Mongo -> dilewati
        history: [{ event: "created" }], // Mongo -> dilewati
      },
    }), catalog);
    expect(sql).toBe(
      'INSERT INTO "public"."orders" ("o_orderkey", "o_custkey", "o_totalprice", ' +
      '"o_orderdate", "o_orderpriority", "o_orderstatus") VALUES ($1, $2, $3, $4, $5, $6)',
    );
    expect(params).toEqual([9000001, 900001, 500000, "1996-01-02", "1-URGENT", "O"]);
  });

  test("UPDATE PG: SET nilai lalu WHERE key, parameterized", () => {
    const { sql, params } = buildWriteSql("postgres", writeStep({
      source: "postgres",
      entity: "customer",
      op: "update",
      key: { customer_id: 1 },
      values: { name: "Baru", email: "mongo@only" },
    }), catalog);
    expect(sql).toBe('UPDATE "public"."customer" SET "c_name" = $1 WHERE "c_custkey" = $2');
    expect(params).toEqual(["Baru", 1]);
  });

  test("UPDATE MySQL dengan key gabungan (lineitem)", () => {
    const { sql, params } = buildWriteSql("mysql", writeStep({
      source: "mysql",
      entity: "lineitem",
      op: "update",
      key: { order_id: 1, line_number: 2 },
      values: { quantity: 5 },
    }), catalog);
    expect(sql).toBe(
      "UPDATE `lineitem` SET `l_quantity` = ? WHERE `l_orderkey` = ? AND `l_linenumber` = ?",
    );
    expect(params).toEqual([5, 1, 2]);
  });

  test("DELETE PG/MySQL", () => {
    const pgDelete = buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "delete", key: { customer_id: 900001 },
    }), catalog);
    expect(pgDelete.sql).toBe('DELETE FROM "public"."customer" WHERE "c_custkey" = $1');
    expect(pgDelete.params).toEqual([900001]);
    const myDelete = buildWriteSql("mysql", writeStep({
      source: "mysql", entity: "part", op: "delete", key: { part_id: 7 },
    }), catalog);
    expect(myDelete.sql).toBe("DELETE FROM `part` WHERE `p_partkey` = ?");
    expect(myDelete.params).toEqual([7]);
  });

  test("menerima nama atribut global (entity.attribute) maupun lokal", () => {
    const globalNames = buildWriteSql("postgres", writeStep({
      source: "postgres",
      entity: "customer",
      op: "insert",
      values: { "customer.customer_id": 7, "customer.name": "Global" },
    }), catalog);
    expect(globalNames.sql).toBe('INSERT INTO "public"."customer" ("c_custkey", "c_name") VALUES ($1, $2)');
    expect(globalNames.params).toEqual([7, "Global"]);
    const localNames = buildWriteSql("postgres", writeStep({
      source: "postgres",
      entity: "customer",
      op: "insert",
      values: { customer_id: 7, name: "Lokal" },
    }), catalog);
    expect(localNames.params).toEqual([7, "Lokal"]);
  });

  test("galat: update/delete tanpa key, insert kosong, atribut asing", () => {
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "update", values: { name: "x" },
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "delete",
    }), catalog), "INVALID_REQUEST");
    // insert order PG yang hanya memuat atribut Mongo -> tidak ada kolom.
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "order", op: "insert", values: { status: "paid", history: [] },
    }), catalog), "UNPROCESSABLE");
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "insert", values: { tidak_ada: 1 },
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "insert",
      values: { "order.order_id": 1 },
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "mysql", entity: "lineitem", op: "insert", values: { order_id: 1 },
    }), catalog), "INVALID_REQUEST");
    // key yang tidak tersedia di sumber SQL -> 422.
    expectDvError(() => buildWriteSql("postgres", writeStep({
      source: "postgres", entity: "order", op: "delete", key: { status: "paid" },
    }), catalog), "UNPROCESSABLE");
  });
});

// -----------------------------------------------------------------------------
// §5 buildBeforeImageSql & buildProbeSql
// -----------------------------------------------------------------------------
describe("buildBeforeImageSql", () => {
  test("SELECT semua atribut PG milik order, di-alias global, WHERE key", () => {
    const { sql, params } = buildBeforeImageSql("postgres", writeStep({
      source: "postgres",
      entity: "order",
      op: "update",
      key: { order_id: 1 },
      values: { priority: "2-HIGH" },
    }), catalog);
    expect(sql).toBe(
      'SELECT "o_orderkey" AS "order.order_id", "o_custkey" AS "order.customer_id", ' +
      '"o_totalprice" AS "order.total", "o_orderdate" AS "order.order_date", ' +
      '"o_orderpriority" AS "order.priority", "o_orderstatus" AS "order.core_status" ' +
      'FROM "public"."orders" WHERE "o_orderkey" = $1',
    );
    expect(params).toEqual([1]);
  });

  test("delete juga memakai before-image; insert ditolak", () => {
    const { sql } = buildBeforeImageSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "delete", key: { customer_id: 5 },
    }), catalog);
    expect(sql.startsWith('SELECT "c_custkey" AS "customer.customer_id"')).toBe(true);
    expectDvError(() => buildBeforeImageSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "insert", values: { name: "x" },
    }), catalog), "INVALID_REQUEST");
  });

  test("galat: key kosong / entitas tidak ada di sumber", () => {
    expectDvError(() => buildBeforeImageSql("postgres", writeStep({
      source: "postgres", entity: "customer", op: "update", values: { name: "x" },
    }), catalog), "INVALID_REQUEST");
    expectDvError(() => buildBeforeImageSql("postgres", writeStep({
      source: "postgres", entity: "lineitem", op: "delete", key: { order_id: 1, line_number: 1 },
    }), catalog), "UNPROCESSABLE");
  });
});

describe("buildProbeSql", () => {
  test("PG customer: semua atribut milik sumber + LIMIT 10", () => {
    const { sql, params } = buildProbeSql("postgres", "customer", { customer_id: 5 }, catalog);
    expect(sql).toBe(
      'SELECT "c_custkey" AS "customer.customer_id", "c_name" AS "customer.name", ' +
      '"c_address" AS "customer.address", "c_nationkey" AS "customer.nation_id", ' +
      '"c_phone" AS "customer.phone", "c_acctbal" AS "customer.acctbal", ' +
      '"c_mktsegment" AS "customer.market_segment" FROM "public"."customer" ' +
      'WHERE "c_custkey" = $1 LIMIT 10',
    );
    expect(params).toEqual([5]);
  });

  test("menerima key nama global; entity tak dikenal -> INVALID_REQUEST", () => {
    const { params } = buildProbeSql("postgres", "customer", { "customer.customer_id": 5 }, catalog);
    expect(params).toEqual([5]);
    expectDvError(() => buildProbeSql("postgres", "ghost", { ghost_id: 1 }, catalog), "INVALID_REQUEST");
  });

  test("entitas yang tidak dimiliki sumber ini -> UNPROCESSABLE", () => {
    expectDvError(() => buildProbeSql("postgres", "lineitem", { order_id: 1, line_number: 1 }, catalog), "UNPROCESSABLE");
  });
});

// -----------------------------------------------------------------------------
// §6 castByType (§5.1 kontrak)
// -----------------------------------------------------------------------------
describe("castByType", () => {
  test("null dipertahankan", () => {
    expect(castByType(null, "int")).toBeNull();
    expect(castByType(undefined, "string")).toBeNull();
  });

  test("int/bigint -> number utuh", () => {
    expect(castByType("1500", "int")).toBe(1500);
    expect(castByType("9000001", "bigint")).toBe(9000001);
    expect(castByType(200, "int")).toBe(200);
    expect(castByType(2.9, "int")).toBe(2);
    expect(castByType("bukan angka", "int")).toBeNull();
  });

  test("decimal -> number (NUMERIC string PostgreSQL)", () => {
    expect(castByType("9967.60", "decimal")).toBe(9967.6);
    expect(castByType("172799.49", "decimal")).toBe(172799.49);
    expect(castByType(1234.56, "decimal")).toBe(1234.56);
    expect(castByType("x", "decimal")).toBeNull();
  });

  test("date -> YYYY-MM-DD (Date lokal maupun string)", () => {
    expect(castByType(new Date(1996, 0, 2), "date")).toBe("1996-01-02");
    expect(castByType("1996-01-02", "date")).toBe("1996-01-02");
    expect(castByType("1996-01-02T00:00:00.000Z", "date")).toBe("1996-01-02");
  });

  test("timestamp -> ISO-8601 UTC", () => {
    expect(castByType(new Date("1996-01-02T03:04:05.000Z"), "timestamp")).toBe("1996-01-02T03:04:05.000Z");
    expect(castByType("1996-01-02T03:04:05Z", "timestamp")).toBe("1996-01-02T03:04:05.000Z");
  });

  test("boolean (PG 't'/'f', MySQL 1/0, string)", () => {
    expect(castByType("t", "boolean")).toBe(true);
    expect(castByType("f", "boolean")).toBe(false);
    expect(castByType(1, "boolean")).toBe(true);
    expect(castByType(0, "boolean")).toBe(false);
    expect(castByType("true", "boolean")).toBe(true);
    expect(castByType("false", "boolean")).toBe(false);
    expect(castByType(true, "boolean")).toBe(true);
  });

  test("json: string diparse, objek dipertahankan", () => {
    expect(castByType('{"a":1}', "json")).toEqual({ a: 1 });
    expect(castByType({ a: 1 }, "json")).toEqual({ a: 1 });
    expect(castByType("bukan json", "json")).toBe("bukan json");
  });

  test("string primitif apa adanya; number -> string", () => {
    expect(castByType("Customer#1", "string")).toBe("Customer#1");
    expect(castByType(5, "string")).toBe("5");
    expect(castByType(new Date("1996-01-02T03:04:05.000Z"), "string")).toBe("1996-01-02T03:04:05.000Z");
  });
});

// -----------------------------------------------------------------------------
// §7 Runtime Wrapper (driver palsu) — execute / native / write / compensate / probe
// -----------------------------------------------------------------------------
describe("createSqlWrapper — execute & executeNative", () => {
  test("execute scan: normalisasi tipe, key global, stats, recordSource", async () => {
    const metrics = new InMemoryMetrics();
    const driver = new FakeDriver("postgres", async () => ({
      rows: [{
        "customer.customer_id": 200,
        "customer.name": "Customer#000000200",
        "customer.market_segment": "BUILDING",
        "customer.acctbal": "9967.60",
        "customer.nation_id": 16,
      }],
      affectedRows: 1,
    }));
    const wrapper = createSqlWrapper("postgres", catalog, metrics, driver);
    const ctx = makeCtx(metrics);
    const result = await wrapper.execute(q1Plan(), ctx);
    expect(driver.queries[0]!.sql).toBe(Q1_PG_SQL);
    expect(driver.queries[0]!.params).toEqual(["BUILDING", 1000]);
    expect(result.id).toBe("customer_pg");
    expect(result.source).toBe("postgres");
    expect(result.rows).toEqual([{
      "customer.customer_id": 200,
      "customer.name": "Customer#000000200",
      "customer.market_segment": "BUILDING",
      "customer.acctbal": 9967.6,
      "customer.nation_id": 16,
    }]);
    expect(result.stats.rowsReturned).toBe(1);
    expect(result.stats.bytesReturned).toBeGreaterThan(0);
    expect(result.stats.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.stats.native).toBe(Q1_PG_SQL);
    const snapshot = metrics.snapshot();
    expect(snapshot.sources.postgres!.queries).toBe(1);
    expect(snapshot.sources.postgres!.rowsReturned).toBe(1);
  });

  test("execute kind lookup -> UNPROCESSABLE tanpa query", async () => {
    const driver = new FakeDriver("postgres");
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await expectAsyncDvError(
      wrapper.execute(plan({ source: "postgres", entity: "customer", kind: "lookup" }), makeCtx()),
      "UNPROCESSABLE",
    );
    expect(driver.queries).toHaveLength(0);
  });

  test("execute plan sumber lain -> INVALID_REQUEST", async () => {
    const driver = new FakeDriver("postgres");
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await expectAsyncDvError(
      wrapper.execute(plan({ source: "mysql", entity: "lineitem", select: ["lineitem.order_id"] }), makeCtx()),
      "INVALID_REQUEST",
    );
  });

  test("executeNative: key native tetap, Date/bigint/string numerik dinormalisasi", async () => {
    const metrics = new InMemoryMetrics();
    const driver = new FakeDriver("mysql", async () => ({
      rows: [{
        order_id: "9000001",
        total: "500000.00",
        ship: new Date(1996, 0, 2),
        updated_at: new Date("1996-01-02T03:04:05.000Z"),
        label: "paid",
        empty: null,
      }],
      affectedRows: 1,
    }));
    const wrapper = createSqlWrapper("mysql", catalog, metrics, driver);
    const result = await wrapper.executeNative({ kind: "sql", sql: " SELECT 1 AS order_id " }, makeCtx(metrics));
    expect(result.rows).toEqual([{
      order_id: 9000001,
      total: 500000,
      ship: "1996-01-02",
      updated_at: "1996-01-02T03:04:05.000Z",
      label: "paid",
      empty: null,
    }]);
    expect(driver.queries[0]!.sql).toBe("SELECT 1 AS order_id");
    expect(result.stats.native).toBe("SELECT 1 AS order_id");
    expect(metrics.snapshot().sources.mysql!.rowsReturned).toBe(1);
  });

  test("executeNative kind non-sql / sql kosong ditolak", async () => {
    const driver = new FakeDriver("postgres");
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await expectAsyncDvError(
      wrapper.executeNative({ kind: "mongo", collection: "x" }, makeCtx()),
      "UNPROCESSABLE",
    );
    await expectAsyncDvError(wrapper.executeNative({ kind: "sql", sql: "  " }, makeCtx()), "INVALID_REQUEST");
    expect(driver.queries).toHaveLength(0);
  });

  test("deadline lewat -> UNAVAILABLE", async () => {
    const driver = new FakeDriver("postgres", () => new Promise<SqlDriverResult>(() => { /* tidak pernah selesai */ }));
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await expectAsyncDvError(
      wrapper.execute(q1Plan(), makeCtx(new InMemoryMetrics(), { deadlineMs: Date.now() + 10 })),
      "UNAVAILABLE",
    );
  });

  test("galat driver konektivitas -> UNAVAILABLE, galat query -> INTERNAL", async () => {
    const unavailableDriver = new FakeDriver("postgres", async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    });
    const wrapperUnavailable = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), unavailableDriver);
    await expectAsyncDvError(wrapperUnavailable.execute(q1Plan(), makeCtx()), "UNAVAILABLE");

    const brokenDriver = new FakeDriver("postgres", async () => {
      throw Object.assign(new Error('column "nope" does not exist'), { code: "42703" });
    });
    const wrapperInternal = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), brokenDriver);
    await expectAsyncDvError(wrapperInternal.execute(q1Plan(), makeCtx()), "INTERNAL");
  });
});

describe("createSqlWrapper — write & compensate", () => {
  test("write insert: tanpa before-image, rowsAffected dari driver", async () => {
    const driver = new FakeDriver("postgres", async () => ({ rows: [], affectedRows: 1 }));
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    const step = writeStep({
      stepId: "s-cust-insert",
      source: "postgres",
      entity: "customer",
      op: "insert",
      values: { customer_id: 900001, name: "E2E" },
    });
    const result = await wrapper.write(step, makeCtx());
    expect(driver.queries).toHaveLength(1); // hanya INSERT (insert tidak perlu before-image)
    expect(driver.queries[0]!.sql.startsWith("INSERT INTO")).toBe(true);
    expect(result.stepId).toBe("s-cust-insert");
    expect(result.source).toBe("postgres");
    expect(result.entity).toBe("customer");
    expect(result.op).toBe("insert");
    expect(result.rowsAffected).toBe(1);
    expect(result.before).toEqual([]);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.native.startsWith("INSERT INTO")).toBe(true);
  });

  test("write update: before-image global diambil sebelum UPDATE", async () => {
    const driver = new FakeDriver("postgres", async (sql) => {
      if (sql.startsWith("SELECT")) {
        return {
          rows: [{
            "order.order_id": "1",
            "order.customer_id": 10,
            "order.total": "500000.00",
            "order.order_date": new Date(1996, 0, 2),
            "order.priority": "1-URGENT",
            "order.core_status": "O",
          }],
          affectedRows: 1,
        };
      }
      return { rows: [], affectedRows: 1 };
    });
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    const step = writeStep({
      stepId: "s-order-update",
      source: "postgres",
      entity: "order",
      op: "update",
      key: { order_id: 1 },
      values: { priority: "2-HIGH" },
    });
    const result = await wrapper.write(step, makeCtx());
    expect(driver.queries).toHaveLength(2);
    expect(driver.queries[0]!.sql.startsWith("SELECT")).toBe(true);
    expect(driver.queries[1]!.sql.startsWith("UPDATE")).toBe(true);
    expect(result.before).toHaveLength(1);
    expect(result.before[0]).toEqual({
      "order.order_id": 1,
      "order.customer_id": 10,
      "order.total": 500000,
      "order.order_date": "1996-01-02",
      "order.priority": "1-URGENT",
      "order.core_status": "O",
    });
    expect(result.rowsAffected).toBe(1);
    expect(result.native).toContain(" ; ");
  });

  test("compensate delete -> DELETE by key", async () => {
    const driver = new FakeDriver("postgres", async () => ({ rows: [], affectedRows: 1 }));
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await wrapper.compensate(
      { type: "delete", source: "postgres", entity: "customer", key: { customer_id: 900001 } },
      makeCtx(),
    );
    expect(driver.queries[0]!.sql).toBe('DELETE FROM "public"."customer" WHERE "c_custkey" = $1');
    expect(driver.queries[0]!.params).toEqual([900001]);
  });

  test("compensate restore PG -> INSERT ... ON CONFLICT DO UPDATE", async () => {
    const driver = new FakeDriver("postgres", async () => ({ rows: [], affectedRows: 1 }));
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await wrapper.compensate({
      type: "restore",
      source: "postgres",
      entity: "customer",
      key: { customer_id: 900001 },
      before: { "customer.customer_id": 900001, "customer.name": "Restored" },
    }, makeCtx());
    expect(driver.queries[0]!.sql).toBe(
      'INSERT INTO "public"."customer" ("c_custkey", "c_name") VALUES ($1, $2) ' +
      'ON CONFLICT ("c_custkey") DO UPDATE SET "c_name" = EXCLUDED."c_name"',
    );
    expect(driver.queries[0]!.params).toEqual([900001, "Restored"]);
  });

  test("compensate restore MySQL -> ON DUPLICATE KEY UPDATE", async () => {
    const driver = new FakeDriver("mysql", async () => ({ rows: [], affectedRows: 1 }));
    const wrapper = createSqlWrapper("mysql", catalog, new InMemoryMetrics(), driver);
    await wrapper.compensate({
      type: "restore",
      source: "mysql",
      entity: "lineitem",
      key: { order_id: 1, line_number: 2 },
      before: {
        "lineitem.order_id": 1,
        "lineitem.line_number": 2,
        "lineitem.quantity": 5,
      },
    }, makeCtx());
    expect(driver.queries[0]!.sql).toBe(
      "INSERT INTO `lineitem` (`l_orderkey`, `l_linenumber`, `l_quantity`) VALUES (?, ?, ?) " +
      "ON DUPLICATE KEY UPDATE `l_quantity` = VALUES(`l_quantity`)",
    );
    expect(driver.queries[0]!.params).toEqual([1, 2, 5]);
  });

  test("compensate sumber salah / tipe salah ditolak", async () => {
    const driver = new FakeDriver("postgres");
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await expectAsyncDvError(
      wrapper.compensate({ type: "delete", source: "mysql", entity: "customer", key: { customer_id: 1 } }, makeCtx()),
      "INVALID_REQUEST",
    );
    await expectAsyncDvError(
      wrapper.compensate(
        { type: "nope", source: "postgres", entity: "customer", key: { customer_id: 1 } } as never,
        makeCtx(),
      ),
      "UNPROCESSABLE",
    );
    expect(driver.queries).toHaveLength(0);
  });
});

describe("createSqlWrapper — probe / health / close", () => {
  test("probe: rows global, found = jumlah baris, LIMIT 10", async () => {
    const driver = new FakeDriver("postgres", async () => ({
      rows: [{
        "customer.customer_id": "7",
        "customer.name": "Customer#000000007",
        "customer.address": "addr",
        "customer.nation_id": 5,
        "customer.phone": "25-000-000-0000",
        "customer.acctbal": "711.56",
        "customer.market_segment": "BUILDING",
      }],
      affectedRows: 1,
    }));
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    const result = await wrapper.probe("customer", { customer_id: 7 });
    expect(driver.queries[0]!.sql.endsWith("LIMIT 10")).toBe(true);
    expect(result.source).toBe("postgres");
    expect(result.found).toBe(1);
    expect(result.rows[0]!["customer.customer_id"]).toBe(7);
    expect(result.rows[0]!["customer.acctbal"]).toBe(711.56);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("probe entitas yang tidak dimiliki sumber -> found 0 tanpa query", async () => {
    const driver = new FakeDriver("postgres");
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    const result = await wrapper.probe("lineitem", { order_id: 1, line_number: 1 });
    expect(result.source).toBe("postgres");
    expect(result.found).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(driver.queries).toHaveLength(0);
  });

  test("health: sukses / gagal tidak melempar", async () => {
    const healthy = new FakeDriver("postgres", async () => ({ rows: [{ ok: 1 }], affectedRows: 1 }));
    const healthyWrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), healthy);
    const healthOk = await healthyWrapper.health();
    expect(healthOk.ok).toBe(true);
    expect(healthOk.latencyMs).toBeGreaterThanOrEqual(0);

    const broken = new FakeDriver("postgres", async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
    });
    const brokenWrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), broken);
    const health = await brokenWrapper.health();
    expect(health.ok).toBe(false);
    expect(health.detail).toContain("ECONNREFUSED");
  });

  test("close idempoten memanggil driver.close sekali", async () => {
    const driver = new FakeDriver("postgres");
    const wrapper = createSqlWrapper("postgres", catalog, new InMemoryMetrics(), driver);
    await wrapper.close();
    await wrapper.close();
    expect(driver.closeCalls).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// §8 Factory wrapper asli (Pool lazy; tanpa koneksi jaringan saat dibuat)
// -----------------------------------------------------------------------------
describe("factory wrapper PostgreSQL/MySQL (tanpa koneksi)", () => {
  test("createPostgresWrapper: kind, capabilities katalog, close tanpa konek", async () => {
    const wrapper = createPostgresWrapper(loadConfig(), catalog, new InMemoryMetrics());
    expect(wrapper.kind).toBe("postgres");
    expect(wrapper.capabilities.canScan).toBe(true);
    expect(wrapper.capabilities.canAggregate).toContain("sum");
    await wrapper.close();
  });

  test("createMySqlWrapper: kind, capabilities katalog, close tanpa konek", async () => {
    const wrapper = createMySqlWrapper(loadConfig(), catalog, new InMemoryMetrics());
    expect(wrapper.kind).toBe("mysql");
    expect(wrapper.capabilities.canScan).toBe(true);
    expect(wrapper.capabilities.canReturning).toBe(false);
    await wrapper.close();
  });

  test("katalog beku: fieldTypes oracle q1 dapat dihitung dari baris hasil cast", () => {
    // Sanity hermetic: baris typed -> checksum kanonik (tanpa DB).
    const rows: RowRecord[] = [{
      "customer.customer_id": 200,
      "customer.name": "Customer#000000200",
      "customer.market_segment": "BUILDING",
      "customer.acctbal": 9967.6,
      "customer.nation_id": 16,
    }];
    const checksum = rowsChecksum(rows, {
      "customer.customer_id": "int",
      "customer.name": "string",
      "customer.market_segment": "string",
      "customer.acctbal": "decimal",
      "customer.nation_id": "int",
    });
    expect(checksum.startsWith("sha256:")).toBe(true);
    expect(checksum).toBe(rowsChecksum(rows, {
      "customer.customer_id": "int",
      "customer.name": "string",
      "customer.market_segment": "string",
      "customer.acctbal": "decimal",
      "customer.nation_id": "int",
    }));
  });
});
