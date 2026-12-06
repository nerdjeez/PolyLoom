// =============================================================================
// dv-middleware — Unit test HERMETIK untuk mediator plan (parser/validator/
// decomposer/pushdown/assembler). Tanpa koneksi jaringan/DBMS: katalog &
// skenario dibaca dari file JSON, assembler diuji dengan baris dummy.
//
// Jalankan: bun test src/mediator/plan.test.ts
// =============================================================================

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { GavCatalog, loadCatalogFromFile } from "../catalog/loader.ts";
import { DvError } from "../contracts/modules.ts";
import type { ApiContext, DvErrorCode } from "../contracts/modules.ts";
import type {
  DataType, Predicate, QueryMetrics, ReadScenario, Scenario, SourceKind,
  Strategy, UnifiedQuery, WriteScenario,
} from "../contracts/types.ts";
import type { PlanSummary } from "../contracts/types.ts";
import { canonicalizeValue, rowsChecksum } from "../util/canonical.ts";
import { assembleResponse } from "./assembler.ts";
import type { DecomposedPlan } from "./decomposer.ts";
import { decomposeQuery } from "./decomposer.ts";
import { parseMutationRequest, parseQueryRequest, QueryParser } from "./parser.ts";
import {
  canPushPredicate, predicateEntity, splitPredicates,
} from "./pushdown.ts";
import {
  deriveFieldTypes, toPredicates, validateQueryRequest, validateUnifiedQuery,
} from "./validator.ts";

// --------------------------------------------------------------- fixtures

const ROOT = join(import.meta.dir, "..", "..");
const catalog = new GavCatalog(loadCatalogFromFile(join(ROOT, "catalog", "gav.catalog.json")));

function loadScenarioJson(id: string): unknown {
  return JSON.parse(readFileSync(join(ROOT, "benchmarks", "scenarios", `${id}.json`), "utf8")) as unknown;
}

const q1 = loadScenarioJson("q1") as ReadScenario;
const q2 = loadScenarioJson("q2") as ReadScenario;
const q3 = loadScenarioJson("q3") as ReadScenario;
const q4 = loadScenarioJson("q4") as ReadScenario;
const w1 = loadScenarioJson("w1") as WriteScenario;

const scenarioMap = new Map<string, Scenario>([
  ["q1", q1], ["q2", q2], ["q3", q3], ["q4", q4], ["w1", w1],
]);

function decompose(
  query: UnifiedQuery,
  strategy: Strategy,
  fieldTypes?: Record<string, DataType>,
): DecomposedPlan {
  return decomposeQuery({
    query,
    strategy,
    catalog,
    maxLimit: 100_000,
    ...(fieldTypes ? { fieldTypes } : {}),
  });
}

function filterFields(predicates: Predicate[]): string[] {
  return predicates.map((predicate) => (predicate as { field: string }).field);
}

function filterOps(predicates: Predicate[]): string[] {
  return predicates.map((predicate) => predicate.op);
}

function scanOf(plan: DecomposedPlan, entity: string, source: SourceKind) {
  const entityPlan = plan.entities.find((candidate) => candidate.id === entity);
  return entityPlan?.scans.find((scan) => scan.source === source);
}

function expectDvError(fn: () => void, code: DvErrorCode, httpStatus: number): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DvError);
    const dvError = error as DvError;
    expect(dvError.code).toBe(code);
    expect(dvError.httpStatus).toBe(httpStatus);
    expect(dvError.message.length).toBeGreaterThan(0);
    return;
  }
  throw new Error(`Diharapkan DvError ${code}/${httpStatus}, tetapi tidak ada yang dilempar`);
}

const expectedTypes = (scenario: ReadScenario): Record<string, DataType> =>
  scenario.expected.fields as Record<string, DataType>;

// ------------------------------------------------------- pushdown helpers

describe("pushdown helpers", () => {
  test("canPushPredicate hanya untuk entity+source pemilik seluruh field", () => {
    const totalPredicate: Predicate = { op: "gt", field: "order.total", value: 300_000 };
    expect(canPushPredicate(totalPredicate, "order", "postgres", catalog)).toBe(true);
    expect(canPushPredicate(totalPredicate, "order", "mongodb", catalog)).toBe(false);
    expect(canPushPredicate(totalPredicate, "customer", "postgres", catalog)).toBe(false);

    const statusPredicate: Predicate = { op: "in", field: "order.status", value: ["paid"] };
    expect(canPushPredicate(statusPredicate, "order", "mongodb", catalog)).toBe(true);
    expect(canPushPredicate(statusPredicate, "order", "postgres", catalog)).toBe(false);
  });

  test("predicateEntity pada predikat komposit & lintas entitas", () => {
    const composite: Predicate = {
      op: "and",
      args: [
        { op: "gt", field: "order.total", value: 1 },
        { op: "lt", field: "order.total", value: 9 },
      ],
    };
    expect(predicateEntity(composite, catalog)).toBe("order");
    expect(canPushPredicate(composite, "order", "postgres", catalog)).toBe(true);

    const crossEntity: Predicate = {
      op: "and",
      args: [
        { op: "gt", field: "order.total", value: 1 },
        { op: "eq", field: "customer.segment", value: "retail" },
      ],
    };
    expect(predicateEntity(crossEntity, catalog)).toBeNull();
    expect(canPushPredicate(crossEntity, "order", "postgres", catalog)).toBe(false);
  });

  test("splitPredicates memisahkan pushed vs post", () => {
    const predicates = toPredicates(q2.unified.where);
    expect(predicates).toHaveLength(3);

    const full = splitPredicates(
      predicates,
      { order: ["postgres", "mongodb"], customer: ["postgres", "mongodb"] },
      catalog,
    );
    expect(full.pushed).toHaveLength(3);
    expect(full.post).toHaveLength(0);

    const partial = splitPredicates(
      predicates,
      { order: ["mongodb"], customer: ["postgres"] },
      catalog,
    );
    expect(partial.pushed).toHaveLength(1);
    expect(partial.post).toHaveLength(2);
  });
});

// ------------------------------------------------------------ decompose Q1

describe("decompose Q1 (single-source customer)", () => {
  test("proposed: filter + orderBy + limit didorong ke scan PostgreSQL", () => {
    const plan = decompose(q1.unified, "proposed", expectedTypes(q1));
    expect(plan.strategy).toBe("proposed");
    expect(plan.mode).toBe("federated");
    expect(plan.entities).toHaveLength(1);

    const customer = plan.entities[0]!;
    expect(customer.id).toBe("customer");
    expect(customer.key).toEqual(["customer.customer_id"]);
    expect(customer.redisLookups).toEqual([]);
    expect(customer.scans).toHaveLength(1);

    const scan = customer.scans[0]!;
    expect(scan.id).toBe("src:postgres:customer:0");
    expect(scan.source).toBe("postgres");
    expect(scan.entity).toBe("customer");
    expect(scan.kind).toBe("scan");
    expect(scan.select).toEqual(q1.unified.select);
    expect(scan.joins).toEqual([]);
    expect(scan.aggregate).toEqual([]);
    expect(scan.groupBy).toEqual([]);
    expect(filterFields(scan.filters)).toEqual(["customer.market_segment", "customer.acctbal"]);
    expect(filterOps(scan.filters)).toEqual(["eq", "gt"]);
    expect(scan.orderBy).toEqual(q1.unified.orderBy!);
    expect(scan.limit).toBe(100);
    expect(scan.offset).toBeUndefined();

    expect(plan.postFilters).toEqual([]);
    expect(plan.joins).toEqual([]);
    expect(plan.aggregate).toBeUndefined();
    expect(plan.orderBy).toEqual(q1.unified.orderBy!);
    expect(plan.limit).toBe(100);
    expect(plan.select).toEqual(q1.unified.select);
    expect(plan.pushdown).toEqual({
      predicates: 2, projections: 1, limits: 1, sameSourceJoins: 0, redisLookups: 0,
    });
    expect(plan.fieldTypes).toEqual(expectedTypes(q1));
    expect(Object.keys(plan.fieldTypes)).toEqual(Object.keys(q1.expected.fields));
  });

  test("no_pushdown: tanpa filter/order/limit di scan; semua ke postFilters", () => {
    const plan = decompose(q1.unified, "no_pushdown", expectedTypes(q1));
    const scan = plan.entities[0]!.scans[0]!;
    expect(scan.filters).toEqual([]);
    expect(scan.orderBy).toEqual([]);
    expect(scan.limit).toBeUndefined();
    expect(scan.offset).toBeUndefined();
    expect(scan.select).toEqual(q1.unified.select);

    expect(plan.postFilters).toHaveLength(2);
    expect(filterFields(plan.postFilters)).toEqual(["customer.market_segment", "customer.acctbal"]);
    expect(plan.pushdown.predicates).toBe(0);
    expect(plan.pushdown.limits).toBe(0);
    expect(plan.pushdown.projections).toBe(1);
    // limit global tetap dibawa ke mediator
    expect(plan.limit).toBe(100);
    expect(plan.orderBy).toEqual(q1.unified.orderBy!);
  });

  test("nested_loop: pushdown sama seperti proposed (tanpa join)", () => {
    const plan = decompose(q1.unified, "nested_loop", expectedTypes(q1));
    expect(plan.strategy).toBe("nested_loop");
    expect(plan.pushdown.predicates).toBe(2);
    expect(plan.pushdown.limits).toBe(1);
    expect(plan.entities[0]!.scans[0]!.limit).toBe(100);
  });
});

// ------------------------------------------------------------ decompose Q2

describe("decompose Q2 (PostgreSQL × MongoDB join)", () => {
  test("proposed: 4 scan, filter per sumber, join key di setiap scan", () => {
    const plan = decompose(q2.unified, "proposed", expectedTypes(q2));
    expect(plan.entities.map((entity) => entity.id)).toEqual(["order", "customer"]);
    expect(plan.entities.map((entity) => entity.scans.length)).toEqual([2, 2]);
    expect(plan.pushdown.projections).toBe(4);
    expect(plan.pushdown.predicates).toBe(3);
    expect(plan.pushdown.limits).toBe(0);
    expect(plan.postFilters).toEqual([]);

    const orderPg = scanOf(plan, "order", "postgres")!;
    const orderMongo = scanOf(plan, "order", "mongodb")!;
    const customerPg = scanOf(plan, "customer", "postgres")!;
    const customerMongo = scanOf(plan, "customer", "mongodb")!;
    expect(orderPg.select).toEqual(["order.order_id", "order.total", "order.customer_id"]);
    expect(orderMongo.select).toEqual(["order.status", "order.order_id"]);
    expect(customerPg.select).toEqual(["customer.customer_id", "customer.name"]);
    expect(customerMongo.select).toEqual([
      "customer.email", "customer.segment", "customer.customer_id",
    ]);

    expect(filterFields(orderPg.filters)).toEqual(["order.total"]);
    expect(filterOps(orderPg.filters)).toEqual(["gt"]);
    expect(orderMongo.filters).toHaveLength(1);
    expect(filterFields(orderMongo.filters)).toEqual(["order.status"]);
    expect(orderMongo.filters[0]!.op).toBe("in");
    expect(customerPg.filters).toEqual([]);
    expect(filterFields(customerMongo.filters)).toEqual(["customer.segment"]);

    // entity key harus tersedia di setiap scan yang memilikinya (merge antar-source)
    for (const scan of plan.entities.flatMap((entity) => entity.scans)) {
      const entityPlan = plan.entities.find((entity) => entity.id === scan.entity)!;
      for (const keyAttr of entityPlan.key) {
        if (catalog.sourcesOf(keyAttr).includes(scan.source)) expect(scan.select).toContain(keyAttr);
      }
    }

    expect(plan.joins).toEqual([
      {
        left: "order",
        right: "customer",
        on: [{ left: "order.customer_id", right: "customer.customer_id" }],
        type: "inner",
      },
    ]);
    // ada join lintas entitas -> orderBy/limit tidak boleh didorong ke scan
    for (const scan of plan.entities.flatMap((entity) => entity.scans)) {
      expect(scan.orderBy).toEqual([]);
      expect(scan.limit).toBeUndefined();
    }
    expect(plan.limit).toBe(100);
    expect(plan.orderBy).toEqual(q2.unified.orderBy!);
    expect(plan.fieldTypes).toEqual(expectedTypes(q2));
  });

  test("no_pushdown: semua predikat menjadi postFilters", () => {
    const plan = decompose(q2.unified, "no_pushdown", expectedTypes(q2));
    expect(plan.entities.flatMap((entity) => entity.scans).every((scan) => scan.filters.length === 0)).toBe(true);
    expect(plan.postFilters).toHaveLength(3);
    expect(filterFields(plan.postFilters)).toEqual([
      "order.total", "customer.segment", "order.status",
    ]);
    expect(plan.pushdown.predicates).toBe(0);
    expect(plan.pushdown.projections).toBe(4);
    expect(plan.limit).toBe(100);
    expect(plan.fieldTypes).toEqual(expectedTypes(q2));
  });
});

// ------------------------------------------------------------ decompose Q3

describe("decompose Q3 (4 sumber + redis bind lookup)", () => {
  test("proposed: 6 scan, 3 join berurutan, 2 redis lookup", () => {
    const plan = decompose(q3.unified, "proposed", expectedTypes(q3));
    expect(plan.entities.map((entity) => entity.id)).toEqual(["order", "customer", "lineitem", "part"]);
    expect(plan.entities.map((entity) => entity.scans.length)).toEqual([2, 2, 1, 1]);
    expect(plan.pushdown.projections).toBe(6);
    expect(plan.pushdown.predicates).toBe(3);
    expect(plan.pushdown.redisLookups).toBe(2);
    expect(plan.postFilters).toEqual([]);

    const orderPg = scanOf(plan, "order", "postgres")!;
    const orderMongo = scanOf(plan, "order", "mongodb")!;
    const customerPg = scanOf(plan, "customer", "postgres")!;
    const customerMongo = scanOf(plan, "customer", "mongodb")!;
    const lineitemScan = scanOf(plan, "lineitem", "mysql")!;
    const partScan = scanOf(plan, "part", "mysql")!;

    expect(filterFields(orderPg.filters)).toEqual(["order.total"]);
    expect(orderMongo.filters).toEqual([]);
    expect(customerPg.filters).toEqual([]);
    expect(filterFields(customerMongo.filters)).toEqual(["customer.segment"]);
    expect(filterFields(lineitemScan.filters)).toEqual(["lineitem.quantity"]);
    expect(lineitemScan.filters[0]!.op).toBe("lte");
    expect(partScan.filters).toEqual([]);
    expect(lineitemScan.select).toEqual([
      "lineitem.line_number", "lineitem.part_id", "lineitem.quantity",
      "lineitem.extended_price", "lineitem.order_id",
    ]);
    expect(partScan.select).toEqual(["part.name", "part.brand", "part.part_id"]);

    const customerPlan = plan.entities.find((entity) => entity.id === "customer")!;
    const partPlan = plan.entities.find((entity) => entity.id === "part")!;
    expect(customerPlan.redisLookups).toEqual([
      { entity: "customer", keyField: "customer.customer_id", attrs: ["customer.tier"] },
    ]);
    expect(partPlan.redisLookups).toEqual([
      { entity: "part", keyField: "part.part_id", attrs: ["part.stock"] },
    ]);

    expect(plan.joins).toHaveLength(3);
    expect(plan.joins.map((join) => join.left)).toEqual(["order", "result", "result"]);
    expect(plan.joins.map((join) => join.right)).toEqual(["customer", "lineitem", "part"]);
    expect(plan.joins[0]!.on).toEqual([{ left: "order.customer_id", right: "customer.customer_id" }]);
    expect(plan.joins[1]!.on).toEqual([{ left: "order.order_id", right: "lineitem.order_id" }]);
    expect(plan.joins[2]!.on).toEqual([{ left: "lineitem.part_id", right: "part.part_id" }]);
    expect(plan.limit).toBe(100);
    expect(plan.orderBy).toHaveLength(3);
    expect(plan.fieldTypes).toEqual(expectedTypes(q3));
  });

  test("no_pushdown: proyeksi tetap, tanpa predicate pushdown", () => {
    const plan = decompose(q3.unified, "no_pushdown", expectedTypes(q3));
    expect(plan.entities.flatMap((entity) => entity.scans).every((scan) => scan.filters.length === 0)).toBe(true);
    expect(plan.postFilters).toHaveLength(3);
    expect(plan.pushdown.predicates).toBe(0);
    expect(plan.pushdown.projections).toBe(6); // proyeksi minimum tetap didorong
    expect(plan.pushdown.redisLookups).toBe(2);
    expect(plan.entities.flatMap((entity) => entity.scans).every((scan) => scan.limit === undefined)).toBe(true);
  });
});

// ------------------------------------------------------------ decompose Q4

describe("decompose Q4 (agregasi lintas sumber)", () => {
  test("proposed: filter di PG, agregasi tetap di mediator", () => {
    const plan = decompose(q4.unified, "proposed", expectedTypes(q4));
    expect(plan.entities.map((entity) => entity.id)).toEqual(["order", "customer"]);
    expect(plan.entities.map((entity) => entity.scans.length)).toEqual([1, 2]);
    expect(plan.pushdown.projections).toBe(3);
    expect(plan.pushdown.predicates).toBe(2);
    expect(plan.pushdown.limits).toBe(0);
    expect(plan.pushdown.redisLookups).toBe(0);
    expect(plan.postFilters).toEqual([]);

    const orderScan = scanOf(plan, "order", "postgres")!;
    expect(orderScan.select).toEqual([
      "order.priority", "order.total", "order.customer_id", "order.order_id",
    ]);
    expect(filterFields(orderScan.filters)).toEqual(["order.total", "order.priority"]);
    expect(filterOps(orderScan.filters)).toEqual(["gt", "in"]);

    const customerPlan = plan.entities.find((entity) => entity.id === "customer")!;
    expect(customerPlan.scans.map((scan) => scan.source)).toEqual(["mongodb", "postgres"]);
    for (const scan of customerPlan.scans) expect(scan.filters).toEqual([]);

    // agregasi TIDAK didorong -> semua scan tanpa orderBy/limit
    expect(orderScan.orderBy).toEqual([]);
    expect(orderScan.limit).toBeUndefined();
    expect(plan.aggregate).toBeDefined();
    expect(plan.aggregate!.groupBy).toEqual(["customer.segment", "order.priority"]);
    expect(plan.aggregate!.aggs).toEqual([
      { fn: "sum", field: "order.total", as: "revenue" },
      { fn: "count", as: "order_count" },
    ]);
    expect(plan.orderBy).toEqual(q4.unified.orderBy!);
    expect(plan.limit).toBe(10);
    expect(plan.fieldTypes).toEqual(expectedTypes(q4));
    expect(plan.joins).toHaveLength(1);
  });

  test("no_pushdown: 2 predikat menjadi postFilters", () => {
    const plan = decompose(q4.unified, "no_pushdown", expectedTypes(q4));
    expect(plan.entities.flatMap((entity) => entity.scans).every((scan) => scan.filters.length === 0)).toBe(true);
    expect(plan.postFilters).toHaveLength(2);
    expect(filterFields(plan.postFilters)).toEqual(["order.total", "order.priority"]);
    expect(plan.pushdown.predicates).toBe(0);
    expect(plan.aggregate).toBeDefined();
  });
});

// ------------------------------------------------------------- assembler

describe("assembler", () => {
  const fieldTypes = expectedTypes(q1);
  const select = Object.keys(q1.expected.fields);
  const planSummary: PlanSummary = {
    strategy: "proposed",
    mode: "federated",
    sources: ["postgres"],
    pushdown: { predicates: 2, projections: 1, limits: 1, sameSourceJoins: 0, redisLookups: 0 },
    join: { algorithm: "none", steps: 0 },
    decomposed: [],
    executionMs: 1,
  };
  const metrics: QueryMetrics = {
    rowsScanned: 10,
    rowsTransferred: 2,
    bytesTransferred: 128,
    sourceLatencyMs: { postgres: 1 },
    joinMs: 0,
    assembleMs: 0,
    totalMs: 1,
    rssMb: 32,
  };
  const ctx: ApiContext = {
    requestId: "req-test",
    auditId: "audit-test",
    actor: "tester",
    startedAt: Date.now(),
  };
  const rows = [
    {
      "customer.customer_id": 200,
      "customer.name": "Customer#000000200",
      "customer.market_segment": "BUILDING",
      "customer.acctbal": 9967.600000000001,
      "customer.nation_id": 16,
    },
    {
      // name sengaja hilang -> proyeksi harus null
      "customer.customer_id": 381,
      "customer.market_segment": "BUILDING",
      "customer.acctbal": 9931.71,
      "customer.nation_id": 5,
    },
  ];

  test("proyeksi urut select, nilai dikanonikalisasi, missing -> null", () => {
    const response = assembleResponse({
      rows,
      select,
      fieldTypes,
      strategy: "proposed",
      scenario: "q1",
      plan: planSummary,
      metrics,
      ctx,
    });
    expect(response.data).toHaveLength(2);
    const first = response.data[0]!;
    expect(Object.keys(first)).toEqual(select);
    expect(first["customer.acctbal"]).toBe(9967.6); // decimal dibulatkan 5dp
    expect(first["customer.customer_id"]).toBe(200);
    const second = response.data[1]!;
    expect(second["customer.name"]).toBeNull();
    expect(second["customer.acctbal"]).toBe(9931.71);

    expect(response.meta.requestId).toBe("req-test");
    expect(response.meta.auditId).toBe("audit-test");
    expect(response.meta.strategy).toBe("proposed");
    expect(response.meta.scenario).toBe("q1");
    expect(response.meta.rowCount).toBe(2);
    expect(response.meta.plan).toBe(planSummary);
    expect(response.meta.metrics).toBe(metrics);
  });

  test("checksum == rowsChecksum(proyeksi) dan deterministik (multiset)", () => {
    const response = assembleResponse({
      rows, select, fieldTypes, strategy: "proposed", scenario: "q1", plan: planSummary, metrics, ctx,
    });
    const expectedRows = rows.map((row) => {
      const projected: Record<string, unknown> = {};
      for (const field of select) {
        projected[field] = canonicalizeValue(row[field as keyof typeof row], fieldTypes[field]!);
      }
      return projected;
    });
    expect(response.meta.checksum).toBe(rowsChecksum(expectedRows, fieldTypes));
    expect(response.meta.checksum.startsWith("sha256:")).toBe(true);
    expect(response.meta.checksum).toHaveLength("sha256:".length + 64);

    const shuffled = assembleResponse({
      rows: [rows[1]!, rows[0]!],
      select, fieldTypes, strategy: "proposed", scenario: "q1", plan: planSummary, metrics, ctx,
    });
    expect(shuffled.meta.checksum).toBe(response.meta.checksum);
  });

  test("fieldTypes di meta mempertahankan urutan input (tidak disortir)", () => {
    const unsortedTypes: Record<string, DataType> = {
      "customer.acctbal": "decimal",
      "customer.name": "string",
    };
    const response = assembleResponse({
      rows: [{ "customer.acctbal": 1, "customer.name": "x" }],
      select: ["customer.acctbal", "customer.name"],
      fieldTypes: unsortedTypes,
      strategy: "proposed",
      plan: planSummary,
      metrics,
      ctx,
    });
    expect(Object.keys(response.meta.fieldTypes)).toEqual(["customer.acctbal", "customer.name"]);
    expect(response.meta.fieldTypes).toEqual(unsortedTypes);
    expect(response.meta.scenario).toBeUndefined();
  });
});

// --------------------------------------------------------------- validator

describe("validator — toPredicates (sugar where)", () => {
  test("eq sugar & op map mempertahankan urutan", () => {
    const predicates = toPredicates({
      "customer.market_segment": "BUILDING",
      "customer.acctbal": { gt: 1000 },
    });
    expect(predicates).toEqual([
      { op: "eq", field: "customer.market_segment", value: "BUILDING" },
      { op: "gt", field: "customer.acctbal", value: 1000 },
    ]);
    const multi = toPredicates({ "order.total": { gt: 1, lte: 5 } });
    expect(multi.map((predicate) => predicate.op)).toEqual(["gt", "lte"]);
    expect(toPredicates(undefined)).toEqual([]);
  });

  test("is_null / and / or / not didukung", () => {
    expect(toPredicates({ "order.total": { is_null: true } })).toEqual([
      { op: "is_null", field: "order.total" },
    ]);
    const composite = toPredicates({
      and: [{ "order.total": 1 }, { "order.status": { in: ["paid"] } }],
    });
    expect(composite).toHaveLength(1);
    const node = composite[0]!;
    expect(node.op).toBe("and");
    if (node.op === "and") {
      expect(node.args).toHaveLength(2);
      expect(node.args[0]!.op).toBe("eq");
      expect(node.args[1]!.op).toBe("in");
    }
    const negated = toPredicates({ not: { "order.total": { gt: 1 } } });
    expect(negated[0]!.op).toBe("not");
    expect(() => toPredicates({ and: "bukan-array" as never })).toThrow(DvError);
  });
});

describe("validator — validateUnifiedQuery", () => {
  test("q1..q4 lolos validasi", () => {
    expect(() => validateUnifiedQuery(q1.unified, catalog)).not.toThrow();
    expect(() => validateUnifiedQuery(q2.unified, catalog)).not.toThrow();
    expect(() => validateUnifiedQuery(q3.unified, catalog)).not.toThrow();
    expect(() => validateUnifiedQuery(q4.unified, catalog)).not.toThrow();
  });

  test("menolak atribut/entitas tak dikenal (400)", () => {
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, select: [...q1.unified.select, "customer.nope"] }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, from: "ghost" }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, where: { "customer.nope": 1 } }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, orderBy: [{ field: "customer.nope", direction: "asc" }] }, catalog),
      "INVALID_REQUEST", 400,
    );
  });

  test("menolak aturan aggregate/groupBy (400)", () => {
    const { groupBy: _groupBy, ...aggregateWithoutGroupBy } = q4.unified;
    expectDvError(
      () => validateUnifiedQuery(aggregateWithoutGroupBy, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({ ...q4.unified, select: [...q4.unified.select, "order.total"] }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, groupBy: ["customer.market_segment"] }, catalog),
      "INVALID_REQUEST", 400,
    );
  });

  test("menolak join tidak valid (400)", () => {
    expectDvError(
      () => validateUnifiedQuery({
        ...q2.unified,
        join: [{ entity: "customer", on: "order.customer_id customer.customer_id" }],
      }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({
        ...q2.unified,
        join: [{ entity: "customer", on: "order.customer_id = customer.name" }],
      }, catalog),
      "INVALID_REQUEST", 400,
    );
  });

  test("menolak limit/offset/nilai predikat tidak valid (400)", () => {
    expectDvError(() => validateUnifiedQuery({ ...q1.unified, limit: 0 }, catalog), "INVALID_REQUEST", 400);
    expectDvError(() => validateUnifiedQuery({ ...q1.unified, limit: 1.5 }, catalog), "INVALID_REQUEST", 400);
    expectDvError(() => validateUnifiedQuery({ ...q1.unified, limit: 100_001 }, catalog), "INVALID_REQUEST", 400);
    expectDvError(() => validateUnifiedQuery({ ...q1.unified, offset: -1 }, catalog), "INVALID_REQUEST", 400);
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, where: { "customer.acctbal": { gt: "abc" } } }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateUnifiedQuery({ ...q1.unified, where: { "order.status": { in: "paid" } } }, catalog),
      "INVALID_REQUEST", 400,
    );
    expectDvError(() => validateUnifiedQuery({ ...q1.unified, select: [] }, catalog), "INVALID_REQUEST", 400);
  });

  test("deriveFieldTypes == scenario.expected.fields (q1..q4)", () => {
    for (const scenario of [q1, q2, q3, q4]) {
      const derived = deriveFieldTypes(scenario.unified, catalog);
      expect(derived).toEqual(expectedTypes(scenario));
      expect(Object.keys(derived)).toEqual(Object.keys(scenario.expected.fields));
    }
  });
});

describe("validator — validateQueryRequest", () => {
  test("strategi mediator: unified langsung / fallback scenario", () => {
    const direct = validateQueryRequest({ strategy: "proposed", unified: q1.unified }, catalog, scenarioMap);
    expect(direct.query).toEqual(q1.unified);
    expect(direct.scenario).toBeUndefined();

    const viaScenario = validateQueryRequest({ scenario: "q1" }, catalog, scenarioMap);
    expect(viaScenario.query).toEqual(q1.unified);
    expect(viaScenario.scenario).toBe(q1);
  });

  test("native/etl wajib scenario (400) dan scenario harus ada (404)", () => {
    const native = validateQueryRequest({ strategy: "native", scenario: "q2" }, catalog, scenarioMap);
    expect(native.query).toEqual(q2.unified);
    expect(native.scenario).toBe(q2);

    const etl = validateQueryRequest({ strategy: "etl", scenario: "q3" }, catalog, scenarioMap);
    expect(etl.query).toEqual(q3.unified);

    expectDvError(
      () => validateQueryRequest({ strategy: "native" }, catalog, scenarioMap),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateQueryRequest({ strategy: "etl", unified: q1.unified }, catalog, scenarioMap),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateQueryRequest({ strategy: "native", scenario: "q9" }, catalog, scenarioMap),
      "NOT_FOUND", 404,
    );
    expectDvError(
      () => validateQueryRequest({ scenario: "w1" }, catalog, scenarioMap),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => validateQueryRequest({ strategy: "proposed" }, catalog, scenarioMap),
      "INVALID_REQUEST", 400,
    );
  });
});

// ------------------------------------------------------------------ parser

describe("parser", () => {
  test("parseQueryRequest memetakan payload valid (termasuk join)", () => {
    const parsed = parseQueryRequest({ strategy: "no_pushdown", scenario: "q3", unified: q3.unified });
    expect(parsed.strategy).toBe("no_pushdown");
    expect(parsed.scenario).toBe("q3");
    expect(parsed.unified).toEqual(q3.unified);

    const empty = parseQueryRequest({});
    expect(empty).toEqual({});
    expect(parseQueryRequest({ unified: q1.unified }).unified).toEqual(q1.unified);
  });

  test("parseQueryRequest menolak bentuk salah (400)", () => {
    expectDvError(() => parseQueryRequest({ strategy: "bogus" }), "INVALID_REQUEST", 400);
    expectDvError(() => parseQueryRequest({ scenario: "" }), "INVALID_REQUEST", 400);
    expectDvError(() => parseQueryRequest({ unified: { select: ["a.b"] } }), "INVALID_REQUEST", 400);
    expectDvError(() => parseQueryRequest({ unified: { from: "a", select: "a.b" } }), "INVALID_REQUEST", 400);
    expectDvError(
      () => parseQueryRequest({ unified: { from: "a", select: ["a.b"], limit: 0 } }),
      "INVALID_REQUEST", 400,
    );
    expectDvError(() => parseQueryRequest("bukan object"), "INVALID_REQUEST", 400);
  });

  test("parseMutationRequest memvalidasi idempotencyKey & operations", () => {
    const parsed = parseMutationRequest({ idempotencyKey: "w1-key", ...w1.mutationTemplate });
    expect(parsed.operations).toHaveLength(3);
    expect(parsed.operations[0]!.op).toBe("insert");
    expect(Object.keys(parsed.operations[0]!.values ?? {})).toContain("customer_id");

    const request = parseMutationRequest({
      idempotencyKey: "w1-key",
      actor: "tester",
      operations: [{ entity: "order", op: "update", key: { order_id: "9000001" }, values: { status: "shipped" } }],
    });
    expect(request.idempotencyKey).toBe("w1-key");
    expect(request.actor).toBe("tester");

    expectDvError(() => parseMutationRequest({ idempotencyKey: "", operations: [] }), "INVALID_REQUEST", 400);
    expectDvError(() => parseMutationRequest({ operations: [] }), "INVALID_REQUEST", 400);
    expectDvError(
      () => parseMutationRequest({ idempotencyKey: "k", operations: [{ entity: "customer", op: "upsert" }] }),
      "INVALID_REQUEST", 400,
    );
    expectDvError(
      () => parseMutationRequest({ idempotencyKey: "k", operations: [{ entity: "customer", op: "insert", values: [1] }] }),
      "INVALID_REQUEST", 400,
    );
  });

  test("QueryParser implements Parser (parse/validate/toPredicates)", () => {
    const parser = new QueryParser(catalog);
    const query = parser.parse(q1.unified);
    expect(query).toEqual(q1.unified);
    expect(() => parser.validate(query)).not.toThrow();
    expect(parser.toPredicates(q4.unified.where)).toEqual(toPredicates(q4.unified.where));

    expectDvError(() => parser.validate({ ...q1.unified, from: "ghost" }), "INVALID_REQUEST", 400);

    const structuralParser = new QueryParser();
    expect(() => structuralParser.validate(structuralParser.parse(q2.unified))).not.toThrow();
    expectDvError(
      () => structuralParser.validate({ from: "", select: [] } as unknown as UnifiedQuery),
      "INVALID_REQUEST", 400,
    );
  });

  test("QueryParser.parse menerima QueryRequest yang membungkus unified", () => {
    const parser = new QueryParser(catalog);
    expect(parser.parse({ scenario: "q1", unified: q1.unified })).toEqual(q1.unified);
  });
});
