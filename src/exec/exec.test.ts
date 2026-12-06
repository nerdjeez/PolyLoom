// =============================================================================
// dv-middleware — Unit test hermetic modul 1C (bun:test, tanpa jaringan/DB)
//   - hashJoin == nestedLoopJoin (inner & left, duplikat, kunci null, normalisasi)
//   - aggregate/filter/sort/limit/normalizeKey
//   - bindLookup dengan wrapper Redis palsu
//   - executeNativePlan & executeEtlScenario dengan wrapper palsu (mini-plan)
// =============================================================================

import { describe, expect, it } from "bun:test";
import type {
  CatalogLoader, ExecContext, SourceExecution, SourceResult, Wrapper, WrapperRegistry,
} from "../contracts/modules.ts";
import type {
  DataType, ReadScenario, RowRecord, ScenarioNativeStep, SourceKind,
} from "../contracts/types.ts";
import { stableStringify } from "../util/canonical.ts";
import { InMemoryMetrics } from "../runtime/metrics.ts";
import {
  applyFilters, groupAggregate, limitRows, normalizeKey, roundDecimal, sortRows,
} from "./aggregate.ts";
import { hashJoin } from "./hash-join.ts";
import { nestedLoopJoin } from "./nested-loop.ts";
import { bindLookup } from "./bind-lookup.ts";
import { executeNativePlan } from "../bench/native.ts";
import { executeEtlScenario } from "../bench/etl.ts";

// ------------------------------------------------------------------ helpers

function fakeWrapper(kind: SourceKind, overrides: Partial<Wrapper> = {}): Wrapper {
  const base = {
    kind,
    capabilities: {
      kind,
      canScan: false,
      canFilter: false,
      filterOperators: [],
      canProject: true,
      canSort: false,
      canLimit: false,
      canAggregate: [],
      canSameSourceJoin: false,
      canReturning: false,
      canBatchLookup: kind === "redis",
    },
    execute: async (): Promise<SourceResult> => {
      throw new Error("fake execute tidak diimplementasikan");
    },
    executeNative: async (): Promise<SourceResult> => {
      throw new Error("fake executeNative tidak diimplementasikan");
    },
    write: async () => {
      throw new Error("fake write tidak diimplementasikan");
    },
    compensate: async () => {},
    probe: async () => ({ source: kind, found: 0, rows: [], latencyMs: 0 }),
    health: async () => ({ ok: true, latencyMs: 0 }),
    close: async () => {},
  };
  return { ...base, ...overrides } as unknown as Wrapper;
}

const CATALOG_TYPES: Record<string, DataType> = {
  "customer.customer_id": "int",
  "customer.name": "string",
  "customer.acctbal": "decimal",
  "customer.tier": "string",
  "customer.segment": "string",
  "order.order_id": "int",
  "order.total": "decimal",
  "order.priority": "string",
  "revenue": "decimal",
  "order_count": "int",
};

const fakeCatalog = {
  catalog: { entities: {}, relationships: [], capabilities: {}, physical: {} },
  typeOf: (attribute: string): DataType => {
    const type = CATALOG_TYPES[attribute];
    if (!type) throw new Error(`fake catalog: atribut ${attribute} tidak ada`);
    return type;
  },
  sourcesOf: () => [],
  entityOf: (attribute: string) => attribute.slice(0, attribute.indexOf(".")),
  entityKey: () => [],
  redisBindOf: () => null,
} as unknown as CatalogLoader;

function makeRegistry(overrides: Partial<Record<SourceKind, Wrapper>>): WrapperRegistry {
  return {
    postgres: overrides.postgres ?? fakeWrapper("postgres"),
    mysql: overrides.mysql ?? fakeWrapper("mysql"),
    mongodb: overrides.mongodb ?? fakeWrapper("mongodb"),
    redis: overrides.redis ?? fakeWrapper("redis"),
  };
}

function makeExecCtx(strategy: ExecContext["strategy"] = "native"): ExecContext {
  return {
    requestId: "req-test",
    auditId: "audit-test",
    strategy,
    deadlineMs: Date.now() + 60_000,
    metrics: new InMemoryMetrics(),
  };
}

/** Multiset baris (urutan tidak signifikan). */
function multiset(rows: RowRecord[]): string[] {
  return rows.map((row) => stableStringify(row)).sort();
}

const ON_ORDER = [{ left: "order.order_id", right: "order.order_id" }];

// ----------------------------------------------------------------- normalize

describe("normalizeKey", () => {
  it("menyamakan numerik/string, membulatkan decimal 5dp", () => {
    expect(normalizeKey(null)).toBeNull();
    expect(normalizeKey(undefined)).toBeNull();
    expect(normalizeKey(200)).toBe("200");
    expect(normalizeKey("200")).toBe("200");
    expect(normalizeKey("200.000")).toBe("200");
    expect(normalizeKey("  42  ")).toBe("42");
    expect(normalizeKey(1.23456789)).toBe("1.23457");
    expect(normalizeKey(0.1 + 0.2)).toBe("0.3");
  });

  it("menangani boolean, Date, string non-numerik dan objek", () => {
    expect(normalizeKey(true)).toBe("true");
    expect(normalizeKey(false)).toBe("false");
    expect(normalizeKey(new Date("2026-01-02T03:04:05.000Z"))).toBe("2026-01-02T03:04:05.000Z");
    expect(normalizeKey("1-URGENT")).toBe("1-URGENT");
    expect(normalizeKey("Retail")).toBe("Retail");
    expect(normalizeKey({ b: 1, a: 2 })).toBe(normalizeKey({ a: 2, b: 1 }));
  });

  it("roundDecimal membulatkan ke 5 desimal", () => {
    expect(roundDecimal(2.000008)).toBe(2.00001);
    expect(roundDecimal(1 / 3)).toBe(0.33333);
    expect(roundDecimal(Number.NaN)).toBe(0);
  });
});

// --------------------------------------------------------------------- join

describe("hashJoin / nestedLoopJoin", () => {
  const LEFT: RowRecord[] = [
    { "order.order_id": 1, "order.total": 100 },
    { "order.order_id": 2, "order.total": 200 },
    { "order.order_id": 2, "order.total": 250 },
    { "order.order_id": 3, "order.total": 300 },
    { "order.order_id": null, "order.total": 400 },
  ];
  const RIGHT: RowRecord[] = [
    { "order.order_id": "2", "order.status": "paid" },
    { "order.order_id": 4, "order.status": "shipped" },
    { "order.order_id": 2, "order.status": "pending" },
    { "order.order_id": null, "order.status": "paid" },
  ];

  it("inner: multiset sama dengan nested loop, duplikat dipertahankan, null tidak match", () => {
    const hashed = hashJoin(LEFT, RIGHT, ON_ORDER, "inner");
    const looped = nestedLoopJoin(LEFT, RIGHT, ON_ORDER, "inner");
    expect(multiset(hashed.rows)).toEqual(multiset(looped.rows));
    expect(hashed.matches).toBe(4); // 2 baris kiri x 2 baris kanan dengan id=2
    expect(looped.matches).toBe(4);
    expect(hashed.rows).toHaveLength(4);
    // baris kiri di-spread baris kanan
    expect(hashed.rows[0]).toEqual({ "order.order_id": "2", "order.total": 200, "order.status": "paid" });
    // build = sisi lebih kecil (kanan 4 < kiri 5)
    expect(hashed.buildSide).toBe("right");
    expect(looped.buildSide).toBe("right");
  });

  it("left: semua baris kiri keluar, yang tanpa pasangan ber-atribut kanan null", () => {
    const hashed = hashJoin(LEFT, RIGHT, ON_ORDER, "left");
    const looped = nestedLoopJoin(LEFT, RIGHT, ON_ORDER, "left");
    expect(multiset(hashed.rows)).toEqual(multiset(looped.rows));
    expect(hashed.rows).toHaveLength(4 + 3); // 4 pasangan + 3 kiri tanpa pasangan
    const unmatched = hashed.rows.find((row) => row["order.order_id"] === 3);
    expect(unmatched).toEqual({ "order.order_id": 3, "order.total": 300, "order.status": null });
    const nullKey = hashed.rows.find((row) => row["order.order_id"] === null && row["order.total"] === 400);
    expect(nullKey).toEqual({ "order.order_id": null, "order.total": 400, "order.status": null });
    expect(hashed.matches).toBe(4);
  });

  it("build side = relasi lebih kecil; normalisasi kunci lintas tipe", () => {
    const smallLeft = hashJoin([{ k: 1 }], [{ k: 1 }, { k: 2 }], [{ left: "k", right: "k" }], "inner");
    expect(smallLeft.buildSide).toBe("left");
    expect(smallLeft.matches).toBe(1);
    const smallRight = hashJoin([{ k: 1 }, { k: 2 }], [{ k: 1 }], [{ left: "k", right: "k" }], "inner");
    expect(smallRight.buildSide).toBe("right");
    const crossed = hashJoin([{ k: "200" }], [{ k: 200 }], [{ left: "k", right: "k" }], "inner");
    expect(crossed.matches).toBe(1);
    expect(crossed.rows[0]).toEqual({ k: 200 });
    const bothNull = hashJoin([{ k: null }], [{ k: null }], [{ left: "k", right: "k" }], "inner");
    expect(bothNull.matches).toBe(0);
    expect(bothNull.rows).toHaveLength(0);
  });

  it("mencatat metrik join ke MetricsRegistry", () => {
    const metrics = new InMemoryMetrics();
    hashJoin(LEFT, RIGHT, ON_ORDER, "inner", metrics);
    nestedLoopJoin(LEFT, RIGHT, ON_ORDER, "inner", metrics);
    const snapshot = metrics.snapshot();
    expect(snapshot.joins["hash"]?.count).toBe(1);
    expect(snapshot.joins["hash"]?.matches).toBe(4);
    expect(snapshot.joins["nested_loop"]?.count).toBe(1);
    expect(snapshot.joins["nested_loop"]?.matches).toBe(4);
  });
});

// ----------------------------------------------------------------- aggregate

describe("groupAggregate", () => {
  const rows: RowRecord[] = [
    { "customer.segment": "retail", "order.priority": "1-URGENT", revenue: 100.1, order_count: 2 },
    { "customer.segment": "retail", "order.priority": "1-URGENT", revenue: 200.2, order_count: 3 },
    { "customer.segment": "retail", "order.priority": "2-HIGH", revenue: 50.05, order_count: 1 },
    { "customer.segment": "public", "order.priority": "1-URGENT", revenue: 0.1, order_count: 1 },
    { "customer.segment": "public", "order.priority": "1-URGENT", revenue: 0.2, order_count: 1 },
  ];

  it("SUM/COUNT/AVG/MIN/MAX + alias = groupBy + as", () => {
    const out = groupAggregate(
      rows,
      ["customer.segment", "order.priority"],
      [
        { fn: "sum", field: "revenue", as: "revenue" },
        { fn: "sum", field: "order_count", as: "order_count" },
        { fn: "count", as: "rows" },
        { fn: "avg", field: "revenue", as: "avg_revenue" },
        { fn: "min", field: "revenue", as: "min_revenue" },
        { fn: "max", field: "revenue", as: "max_revenue" },
      ],
      CATALOG_TYPES,
    );
    expect(out).toHaveLength(3);
    expect(Object.keys(out[0]!)).toEqual([
      "customer.segment", "order.priority", "revenue", "order_count",
      "rows", "avg_revenue", "min_revenue", "max_revenue",
    ]);
    expect(out[0]).toEqual({
      "customer.segment": "retail",
      "order.priority": "1-URGENT",
      revenue: 300.3, // 100.1 + 200.2 dibulatkan 5dp, bukan 300.30000000000007
      order_count: 5,
      rows: 2,
      avg_revenue: 150.15,
      min_revenue: 100.1,
      max_revenue: 200.2,
    });
    // SUM decimal kecil tetap aman dibulatkan 5dp (0.1+0.2)
    expect(out[2]!["revenue"]).toBe(0.3);
  });

  it("COUNT(field) mengabaikan null; SUM/AVG semua-null -> null; COUNT(*) int", () => {
    const out = groupAggregate(
      [{ g: "a", x: null }, { g: "a", x: 2 }],
      ["g"],
      [
        { fn: "sum", field: "x", as: "s" },
        { fn: "count", field: "x", as: "c" },
        { fn: "avg", field: "x", as: "a" },
        { fn: "count", as: "n" },
      ],
    );
    expect(out[0]).toEqual({ g: "a", s: 2, c: 1, a: 2, n: 2 });
    expect(typeof out[0]!["c"]).toBe("number");
    expect(Number.isInteger(out[0]!["n"])).toBe(true);
    const onlyNull = groupAggregate([{ g: "a", x: null }], ["g"], [{ fn: "sum", field: "x", as: "s" }]);
    expect(onlyNull[0]!["s"]).toBeNull();
  });

  it("tanpa baris: groupBy -> kosong, agregasi global -> satu baris (SQL)", () => {
    expect(groupAggregate([], ["g"], [{ fn: "count", as: "n" }])).toEqual([]);
    expect(groupAggregate([], [], [{ fn: "count", as: "n" }, { fn: "sum", field: "x", as: "s" }])).toEqual([
      { n: 0, s: null },
    ]);
  });

  it("menggabungkan kunci numerik/tanggal yang setara", () => {
    const out = groupAggregate(
      [{ g: 1, v: 1 }, { g: "1", v: 2 }],
      ["g"],
      [{ fn: "sum", field: "v", as: "s" }],
    );
    expect(out).toHaveLength(1);
    expect(out[0]!["s"]).toBe(3);
  });
});

// --------------------------------------------------------------------- sort

describe("sortRows / limitRows", () => {
  it("decimal dibandingkan numerik (bukan leksikal), arah desc", () => {
    const rows: RowRecord[] = [
      { a: "x", n: 9.5 }, { a: "y", n: 100.25 }, { a: "z", n: 10 }, { a: "w", n: null },
    ];
    const sorted = sortRows(rows, [{ field: "n", direction: "desc" }], { n: "decimal" });
    expect(sorted.map((row) => row["a"])).toEqual(["y", "z", "x", "w"]);
  });

  it("null selalu di belakang (asc & desc); string asc; tie-break daftar orderBy", () => {
    const rows: RowRecord[] = [
      { a: "b", v: 1, d: "2026-02-01" },
      { a: "a", v: 1, d: "2026-01-15" },
      { a: null, v: 2, d: "2026-03-01" },
      { a: "c", v: 0, d: "2026-01-01" },
    ];
    const byV = sortRows(rows, [{ field: "v", direction: "desc" }], { v: "int" });
    expect(byV.map((row) => row["a"])).toEqual([null, "b", "a", "c"]);
    const byVThenA = sortRows(rows, [
      { field: "v", direction: "desc" },
      { field: "a", direction: "asc" },
    ], { v: "int", a: "string" });
    expect(byVThenA.map((row) => row["a"])).toEqual([null, "a", "b", "c"]);
    const byDate = sortRows(rows, [{ field: "d", direction: "asc" }], { d: "date" });
    expect(byDate.map((row) => row["a"])).toEqual(["c", "a", "b", null]);
  });

  it("limitRows mendukung offset/limit/undefined", () => {
    const rows = [1, 2, 3, 4, 5].map((i) => ({ i }));
    expect(limitRows(rows, 2, 1).map((row) => row["i"])).toEqual([2, 3]);
    expect(limitRows(rows, 2).map((row) => row["i"])).toEqual([1, 2]);
    expect(limitRows(rows, undefined, 2).map((row) => row["i"])).toEqual([3, 4, 5]);
    expect(limitRows(rows)).toHaveLength(5);
  });
});

// ------------------------------------------------------------------- filter

describe("applyFilters", () => {
  const rows: RowRecord[] = [
    { "customer.customer_id": 1, "customer.acctbal": 1500.5, "customer.name": "Alpha", "customer.tier": null },
    { "customer.customer_id": 2, "customer.acctbal": 999.99, "customer.name": "beta", "customer.tier": "gold" },
    { "customer.customer_id": 3, "customer.acctbal": 2000, "customer.name": "Gamma", "customer.tier": "silver" },
    { "customer.customer_id": 4, "customer.acctbal": "2500.75", "customer.name": "delta", "customer.tier": null },
  ];
  const ids = (out: RowRecord[]) => out.map((row) => row["customer.customer_id"]);

  it("operator perbandingan type-aware (decimal string vs number)", () => {
    expect(ids(applyFilters(rows, [{ op: "eq", field: "customer.acctbal", value: "1500.5" }], fakeCatalog))).toEqual([1]);
    expect(ids(applyFilters(rows, [{ op: "gt", field: "customer.acctbal", value: 1000 }], fakeCatalog))).toEqual([1, 3, 4]);
    expect(ids(applyFilters(rows, [{ op: "lte", field: "customer.acctbal", value: 2000 }], fakeCatalog))).toEqual([1, 2, 3]);
    expect(ids(applyFilters(rows, [{ op: "ne", field: "customer.customer_id", value: 2 }], fakeCatalog))).toEqual([1, 3, 4]);
  });

  it("in/not_in/like/is_null/is_not_null + and/or/not", () => {
    expect(ids(applyFilters(rows, [{ op: "in", field: "customer.customer_id", value: [1, 3] }], fakeCatalog))).toEqual([1, 3]);
    expect(ids(applyFilters(rows, [{ op: "not_in", field: "customer.customer_id", value: [1, 3] }], fakeCatalog))).toEqual([2, 4]);
    expect(ids(applyFilters(rows, [{ op: "like", field: "customer.name", value: "A%" }], fakeCatalog))).toEqual([1]);
    expect(ids(applyFilters(rows, [{ op: "like", field: "customer.name", value: "%ta" }], fakeCatalog))).toEqual([2, 4]);
    expect(ids(applyFilters(rows, [{ op: "is_null", field: "customer.tier" }], fakeCatalog))).toEqual([1, 4]);
    expect(ids(applyFilters(rows, [{ op: "is_not_null", field: "customer.tier" }], fakeCatalog))).toEqual([2, 3]);
    expect(ids(applyFilters(rows, [{
      op: "and",
      args: [
        { op: "gt", field: "customer.acctbal", value: 1000 },
        { op: "is_not_null", field: "customer.tier" },
      ],
    }], fakeCatalog))).toEqual([3]);
    expect(ids(applyFilters(rows, [{
      op: "or",
      args: [
        { op: "eq", field: "customer.name", value: "Alpha" },
        { op: "eq", field: "customer.name", value: "beta" },
      ],
    }], fakeCatalog))).toEqual([1, 2]);
    expect(ids(applyFilters(rows, [{
      op: "not",
      arg: { op: "eq", field: "customer.customer_id", value: 1 },
    }], fakeCatalog))).toEqual([2, 3, 4]);
  });

  it("semantik null SQL: perbandingan dengan null tidak lolos", () => {
    const nullTier: RowRecord[] = [{ "customer.tier": null }];
    expect(applyFilters(nullTier, [{ op: "ne", field: "customer.tier", value: "gold" }])).toHaveLength(0);
    expect(applyFilters(nullTier, [{ op: "eq", field: "customer.tier", value: "gold" }])).toHaveLength(0);
  });

  it("tanpa katalog tetap membandingkan string numerik secara numerik", () => {
    expect(ids(applyFilters(rows, [{ op: "gt", field: "customer.acctbal", value: 1000 }]))).toEqual([1, 3, 4]);
  });

  it("daftar predikat kosong mengembalikan baris apa adanya", () => {
    expect(applyFilters(rows, [])).toBe(rows);
  });
});

// ---------------------------------------------------------------- bindLookup

describe("bindLookup", () => {
  it("mengumpulkan kunci distinct, memanggil lookup Redis, dan merge atribut", async () => {
    const rows: RowRecord[] = [
      { "customer.customer_id": 2, "order.order_id": 100 },
      { "customer.customer_id": "4" },
      { "customer.customer_id": 6 },
      { "customer.customer_id": 2 },
      { "customer.customer_id": null },
    ];
    let captured: SourceExecution | undefined;
    const redisWrapper = fakeWrapper("redis", {
      execute: async (plan: SourceExecution): Promise<SourceResult> => {
        captured = plan;
        return {
          id: plan.id,
          source: "redis",
          rows: [
            { "customer.customer_id": 2, "customer.tier": "gold" },
            { "customer.customer_id": 6, "customer.tier": "bronze" },
          ],
          stats: { source: "redis", rowsReturned: 2, bytesReturned: 40, latencyMs: 1, native: "HMGET" },
        };
      },
    });
    const result = await bindLookup(rows, {
      wrapper: redisWrapper,
      entity: "customer",
      keyField: "customer.customer_id",
      attrs: ["tier"],
      ctx: makeExecCtx("proposed"),
    });
    expect(result.keys).toBe(3); // 2, 4, 6 (null tidak menjadi kunci)
    expect(result.hits).toBe(2);
    expect(result.rows[0]!["customer.tier"]).toBe("gold");
    expect(result.rows[1]!["customer.tier"]).toBeNull();
    expect(result.rows[2]!["customer.tier"]).toBe("bronze");
    expect(result.rows[3]!["customer.tier"]).toBe("gold");
    expect(result.rows[4]!["customer.tier"]).toBeNull();
    expect(result.rows[0]!["order.order_id"]).toBe(100); // atribut asli dipertahankan
    expect(captured?.kind).toBe("lookup");
    expect(captured?.source).toBe("redis");
    expect(captured?.lookup?.entity).toBe("customer");
    expect(captured?.lookup?.keyField).toBe("customer.customer_id");
    expect(captured?.lookup?.keys).toEqual(["2", "4", "6"]);
    expect(captured?.lookup?.attrs).toEqual(["customer.tier"]);
  });

  it("tanpa kunci valid tidak memanggil wrapper dan atribut null", async () => {
    let calls = 0;
    const redisWrapper = fakeWrapper("redis", {
      execute: async (): Promise<SourceResult> => {
        calls += 1;
        throw new Error("tidak boleh dipanggil");
      },
    });
    const rows: RowRecord[] = [{ "customer.customer_id": null }, { "order.order_id": 1 }];
    const result = await bindLookup(rows, {
      wrapper: redisWrapper,
      entity: "customer",
      keyField: "customer.customer_id",
      attrs: ["tier"],
      ctx: makeExecCtx(),
    });
    expect(calls).toBe(0);
    expect(result.keys).toBe(0);
    expect(result.hits).toBe(0);
    expect(result.rows[0]!["customer.tier"]).toBeNull();
    expect(result.rows[1]!["customer.tier"]).toBeNull();
  });
});

// ----------------------------------------------------------- native/etl bench

describe("executeNativePlan (S1)", () => {
  const pgRows: RowRecord[] = [
    { order_id: 1, total: "100.5" },
    { order_id: 2, total: "200.25" },
    { order_id: 3, total: "50" },
  ];
  const mongoRows: RowRecord[] = [
    { order_id: 1, status: "paid", segment: "retail" },
    { order_id: 2, status: "shipped", segment: "retail" },
  ];

  function makeDeps() {
    const postgres = fakeWrapper("postgres", {
      executeNative: async (step): Promise<SourceResult> => ({
        id: "pg_orders",
        source: "postgres",
        rows: step.kind === "sql" ? pgRows : [],
        stats: { source: "postgres", rowsReturned: pgRows.length, bytesReturned: 120, latencyMs: 4, native: step.sql ?? "" },
      }),
    });
    const mongodb = fakeWrapper("mongodb", {
      executeNative: async (): Promise<SourceResult> => ({
        id: "mongo_orders",
        source: "mongodb",
        rows: mongoRows,
        stats: { source: "mongodb", rowsReturned: mongoRows.length, bytesReturned: 90, latencyMs: 3, native: "aggregate" },
      }),
    });
    return { wrappers: makeRegistry({ postgres, mongodb }), metrics: new InMemoryMetrics(), catalog: fakeCatalog };
  }

  const steps: ScenarioNativeStep[] = [
    {
      id: "pg_orders",
      source: "postgres",
      kind: "sql",
      sql: "SELECT o_orderkey AS order_id, o_totalprice AS total FROM orders",
      outputMap: { order_id: "order.order_id", total: "order.total" },
    },
    {
      id: "mongo_orders",
      source: "mongodb",
      kind: "mongo",
      collection: "order_ext",
      pipeline: [],
      outputMap: { order_id: "order.order_id", status: "order.status", segment: "customer.segment" },
    },
  ];

  it("join + filter + sort + limit + project; plan/metrics terisi", async () => {
    const scenario: ReadScenario = {
      id: "mini-native",
      title: "mini native",
      type: "read",
      sources: ["postgres", "mongodb"],
      unified: { from: "order", select: ["order.order_id"] },
      nativePlan: {
        steps,
        merge: [
          { op: "hashJoin", left: "pg_orders", right: "mongo_orders", on: ON_ORDER },
          { op: "filter", predicate: { op: "gt", field: "order.total", value: 100 } },
          { op: "sort", by: [{ field: "order.total", direction: "desc" }] },
          { op: "limit", n: 1 },
          { op: "project", fields: ["order.order_id", "order.total", "order.status", "customer.segment"] },
        ],
      },
      etl: { sql: "", outputMap: {} },
      expected: {
        fields: {
          "order.order_id": "int",
          "order.total": "decimal",
          "order.status": "string",
          "customer.segment": "string",
        },
      },
    };
    const result = await executeNativePlan(scenario, makeDeps(), makeExecCtx());
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!["order.order_id"]).toBe(2);
    expect(Number(result.rows[0]!["order.total"])).toBe(200.25);
    expect(result.rows[0]!["order.status"]).toBe("shipped");
    expect(Object.keys(result.rows[0]!)).toEqual([
      "order.order_id", "order.total", "order.status", "customer.segment",
    ]);
    expect(result.plan.strategy).toBe("native");
    expect(result.plan.mode).toBe("native");
    expect(result.plan.sources).toEqual(["postgres", "mongodb"]);
    expect(result.plan.join.algorithm).toBe("hash");
    expect(result.plan.join.steps).toBe(1);
    expect(result.plan.decomposed).toHaveLength(2);
    expect(result.metrics.rowsTransferred).toBe(5);
    expect(result.metrics.rowsScanned).toBe(5);
    expect(result.metrics.bytesTransferred).toBe(210);
    expect(result.metrics.totalMs).toBeGreaterThanOrEqual(0);
  });

  it("aggregate merge lintas sumber (SUM decimal + COUNT int)", async () => {
    const scenario: ReadScenario = {
      id: "mini-agg",
      title: "mini aggregate",
      type: "read",
      sources: ["postgres", "mongodb"],
      unified: { from: "order", select: ["customer.segment"] },
      nativePlan: {
        steps,
        merge: [
          { op: "hashJoin", left: "pg_orders", right: "mongo_orders", on: ON_ORDER },
          {
            op: "aggregate",
            groupBy: ["customer.segment"],
            aggs: [
              { fn: "sum", field: "order.total", as: "revenue" },
              { fn: "count", as: "order_count" },
            ],
          },
          { op: "sort", by: [{ field: "revenue", direction: "desc" }] },
          { op: "limit", n: 10 },
          { op: "project", fields: ["customer.segment", "revenue", "order_count"] },
        ],
      },
      etl: { sql: "", outputMap: {} },
      expected: {
        fields: { "customer.segment": "string", revenue: "decimal", order_count: "int" },
      },
    };
    const result = await executeNativePlan(scenario, makeDeps(), makeExecCtx());
    expect(result.rows).toEqual([{ "customer.segment": "retail", revenue: 300.75, order_count: 2 }]);
  });

  it("redisLookup merge memakai bindLookup (wrapper redis) dan menambah sumber redis", async () => {
    const redisWrapper = fakeWrapper("redis", {
      execute: async (plan: SourceExecution): Promise<SourceResult> => ({
        id: plan.id,
        source: "redis",
        rows: plan.lookup?.keys.map((key) => ({
          "order.order_id": Number(key),
          "order.tier": Number(key) === 2 ? "gold" : "bronze",
        })) ?? [],
        stats: { source: "redis", rowsReturned: 2, bytesReturned: 30, latencyMs: 1, native: "HMGET" },
      }),
    });
    const scenario: ReadScenario = {
      id: "mini-redis",
      title: "mini redis",
      type: "read",
      sources: ["postgres"],
      unified: { from: "order", select: ["order.order_id"] },
      nativePlan: {
        steps: [steps[0]!],
        merge: [
          { op: "redisLookup", entity: "order", keysFrom: { step: "result", field: "order.order_id" }, attrs: ["tier"] },
          { op: "sort", by: [{ field: "order.order_id", direction: "asc" }] },
          { op: "project", fields: ["order.order_id", "order.tier"] },
        ],
      },
      etl: { sql: "", outputMap: {} },
      expected: { fields: { "order.order_id": "int", "order.tier": "string" } },
    };
    const result = await executeNativePlan(
      scenario,
      { wrappers: makeRegistry({ postgres: makeDeps().wrappers.postgres, redis: redisWrapper }), metrics: new InMemoryMetrics(), catalog: fakeCatalog },
      makeExecCtx(),
    );
    expect(result.rows).toHaveLength(3);
    expect(result.rows[0]!["order.tier"]).toBe("bronze");
    expect(result.rows[1]!["order.tier"]).toBe("gold");
    expect(result.plan.sources).toEqual(["postgres", "redis"]);
  });
});

describe("executeEtlScenario (S2)", () => {
  it("menjalankan etl.sql via wrapper postgres dan memetakan outputMap", async () => {
    const etlRows: RowRecord[] = [
      { customer_id: 1, acctbal: "42.5" },
      { customer_id: 2, acctbal: "99.25" },
    ];
    const postgres = fakeWrapper("postgres", {
      executeNative: async (step): Promise<SourceResult> => ({
        id: "etl",
        source: "postgres",
        rows: step.kind === "sql" ? etlRows : [],
        stats: { source: "postgres", rowsReturned: 2, bytesReturned: 64, latencyMs: 7, native: step.sql ?? "" },
      }),
    });
    const scenario: ReadScenario = {
      id: "mini-etl",
      title: "mini etl",
      type: "read",
      sources: ["postgres"],
      unified: { from: "customer", select: ["customer.customer_id"] },
      nativePlan: { steps: [], merge: [] },
      etl: {
        sql: "SELECT customer_id, acctbal FROM dv_etl.customer_flat ORDER BY customer_id LIMIT 2",
        outputMap: { customer_id: "customer.customer_id", acctbal: "customer.acctbal" },
      },
      expected: { fields: { "customer.customer_id": "int", "customer.acctbal": "decimal" } },
    };
    const result = await executeEtlScenario(
      scenario,
      { wrappers: makeRegistry({ postgres }), metrics: new InMemoryMetrics(), catalog: fakeCatalog },
      makeExecCtx("etl"),
    );
    expect(result.rows).toEqual([
      { "customer.customer_id": 1, "customer.acctbal": "42.5" },
      { "customer.customer_id": 2, "customer.acctbal": "99.25" },
    ]);
    expect(result.plan.strategy).toBe("etl");
    expect(result.plan.mode).toBe("etl");
    expect(result.plan.sources).toEqual(["postgres"]);
    expect(result.plan.decomposed).toHaveLength(1);
    expect(result.metrics.rowsTransferred).toBe(2);
    expect(result.metrics.bytesTransferred).toBe(64);
  });
});
