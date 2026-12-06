// =============================================================================
// dv-middleware — Unit test hermetic wrapper NoSQL (MongoDB + Redis + registry)
//
// Semua test di sini TANPA jaringan/DBMS: hanya fungsi murni pembangun pipeline
// Mongo, pembangun key lookup Redis, cast nilai, dan penjagaan kontrak wrapper.
// Katalog dibaca dari `catalog/gav.catalog.json` (file lokal) atau katalog
// sintetis kecil untuk menguji path bersarang.
// =============================================================================

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GavCatalog, validateCatalog } from "../catalog/loader.ts";
import { loadConfig } from "../config.ts";
import type { CatalogLoader, ExecContext, SourceExecution } from "../contracts/modules.ts";
import { DvError } from "../contracts/modules.ts";
import type { Catalog, JsonValue, SourceCapabilities, SourceKind } from "../contracts/types.ts";
import { InMemoryMetrics } from "../runtime/metrics.ts";
import {
  buildMongoPipeline,
  buildMongoScan,
  buildMongoWriteDocument,
  buildMongoWriteFilter,
  createMongoWrapper,
  normalizeBsonValue,
  projectMongoRow,
} from "./mongodb.ts";
import { buildRedisLookup, castRedisValue, createRedisWrapper, hashValuesToRow } from "./redis.ts";

const catalogPath = join(import.meta.dir, "../../catalog/gav.catalog.json");
const catalog: CatalogLoader = GavCatalog.fromFile(catalogPath);
const metrics = new InMemoryMetrics();
const ctx: ExecContext = { requestId: "test", auditId: "test", strategy: "proposed", deadlineMs: 0, metrics };

function scanPlan(overrides: Partial<SourceExecution> = {}): SourceExecution {
  const base: SourceExecution = {
    id: "test-scan",
    source: "mongodb",
    entity: "order",
    kind: "scan",
    select: [],
    filters: [],
    joins: [],
    aggregate: [],
    groupBy: [],
    orderBy: [],
  };
  return { ...base, ...overrides };
}

function lookupPlan(
  entity: string,
  keyField: string,
  keys: JsonValue[],
  attrs: string[],
): SourceExecution {
  return {
    ...scanPlan({ source: "redis", entity, kind: "lookup" }),
    lookup: { entity, keyField, keys, attrs },
  };
}

function capabilitiesOf(kind: SourceKind): SourceCapabilities {
  return {
    kind,
    canScan: true,
    canFilter: true,
    filterOperators: ["eq", "ne", "in"],
    canProject: true,
    canSort: true,
    canLimit: true,
    canAggregate: ["count"],
    canSameSourceJoin: false,
    canReturning: false,
    canBatchLookup: false,
  };
}

/** Katalog sintetis kecil untuk atribut dengan path dokumen bersarang. */
function nestedCatalog(): CatalogLoader {
  const raw = {
    catalogVersion: "test-nested",
    gavVersion: "test",
    physical: {
      postgres: { database: "x" },
      mysql: { database: "x" },
      mongodb: { database: "dv" },
      redis: { database: "0" },
    },
    entities: {
      widget: {
        key: ["widget_id"],
        attributes: {
          widget_id: {
            type: "int",
            sources: [{ source: "mongodb", database: "dv", collection: "widget_ext", path: "widget_id" }],
          },
          segment: {
            type: "string",
            sources: [{ source: "mongodb", database: "dv", collection: "widget_ext", path: "meta.segment" }],
          },
        },
      },
    },
    relationships: [],
    capabilities: {
      postgres: capabilitiesOf("postgres"),
      mysql: capabilitiesOf("mysql"),
      mongodb: capabilitiesOf("mongodb"),
      redis: capabilitiesOf("redis"),
    },
  };
  return new GavCatalog(validateCatalog(raw) as Catalog);
}

// ---------------------------------------------------------------- pipeline Mongo

describe("buildMongoPipeline — scan MongoDB", () => {
  test("q2: filter status ∈ (paid,shipped), proyeksi path katalog, key global", () => {
    const plan = scanPlan({
      entity: "order",
      select: ["order.order_id", "order.customer_id", "order.status"],
      filters: [{ op: "in", field: "order.status", value: ["paid", "shipped"] }],
    });
    const build = buildMongoScan(plan, catalog);
    expect(build.database).toBe("dv");
    expect(build.collection).toBe("order_ext");
    expect(build.pipeline[0]).toEqual({ $match: { status: { $in: ["paid", "shipped"] } } });

    const project = build.pipeline[1] as { $project: Record<string, JsonValue> };
    expect(project.$project._id).toBe(0);
    expect(project.$project.order_id).toBe("$order_id");
    expect(project.$project.customer_id).toBe("$customer_id");
    expect(project.$project.status).toBe("$status");

    // Baris hasil ber-key atribut GLOBAL (bukan path native) dan tanpa _id.
    const row = projectMongoRow(
      { _id: "mongo-internal", order_id: 42, customer_id: 7, status: "paid" },
      build.fields,
    );
    expect(row).toEqual({
      "order.order_id": 42,
      "order.customer_id": 7,
      "order.status": "paid",
    });
    expect(Object.keys(row)).not.toContain("_id");
    // buildMongoPipeline adalah pintasan murni dengan pipeline yang sama.
    expect(buildMongoPipeline(plan, catalog)).toEqual(build.pipeline);
  });

  test("q2/q3: entitas customer scan segment retail + email", () => {
    const plan = scanPlan({
      entity: "customer",
      select: ["customer.customer_id", "customer.email", "customer.segment"],
      filters: [{ op: "eq", field: "customer.segment", value: "retail" }],
    });
    const build = buildMongoScan(plan, catalog);
    expect(build.collection).toBe("customer_ext");
    expect(build.pipeline[0]).toEqual({ $match: { segment: "retail" } });
    const row = projectMongoRow(
      { customer_id: 3, email: "c3@dvbench.example", segment: "retail" },
      build.fields,
    );
    expect(row["customer.segment"]).toBe("retail");
    expect(row["customer.email"]).toBe("c3@dvbench.example");
    expect(row["customer.customer_id"]).toBe(3);
  });

  test("tanpa filter tidak ada $match; sort/skip/limit mendorong urutan", () => {
    const plan = scanPlan({
      entity: "order",
      select: ["order.order_id", "order.status"],
      orderBy: [{ field: "order.order_id", direction: "desc" }],
      limit: 100,
      offset: 20,
    });
    const pipeline = buildMongoPipeline(plan, catalog);
    expect(pipeline.some((stage) => typeof stage === "object" && stage !== null && "$match" in stage)).toBe(false);
    const sortStage = pipeline.find(
      (stage): stage is { $sort: Record<string, 1 | -1> } =>
        typeof stage === "object" && stage !== null && "$sort" in stage,
    )!;
    expect(sortStage.$sort).toEqual({ order_id: -1 });
    expect(pipeline).toContainEqual({ $skip: 20 });
    expect(pipeline).toContainEqual({ $limit: 100 });
  });

  test("key entitas otomatis ikut diproyeksikan bila tidak di-select", () => {
    const plan = scanPlan({ entity: "order", select: ["order.status"] });
    const build = buildMongoScan(plan, catalog);
    expect(build.fields.map((field) => field.attr)).toContain("order.order_id");
  });

  test("path dokumen bersarang (meta.segment) + LIKE dikonversi ke regex", () => {
    const nested = nestedCatalog();
    const plan = scanPlan({
      entity: "widget",
      select: ["widget.widget_id", "widget.segment"],
      filters: [{ op: "like", field: "widget.segment", value: "ret%" }],
    });
    const build = buildMongoScan(plan, nested);
    expect(build.collection).toBe("widget_ext");
    expect(build.pipeline[0]).toEqual({ $match: { "meta.segment": { $regex: "ret.*" } } });
    const project = build.pipeline[1] as { $project: Record<string, JsonValue> };
    expect(project.$project.meta_segment).toBe("$meta.segment");
    expect(project.$project.widget_id).toBe("$widget_id");
    const row = projectMongoRow({ widget_id: 7, meta_segment: "retail" }, build.fields);
    expect(row).toEqual({ "widget.widget_id": 7, "widget.segment": "retail" });
  });

  test("rencana agregat memakai $group + akumulator count", () => {
    const plan = scanPlan({
      entity: "order",
      kind: "aggregate",
      groupBy: ["order.status"],
      aggregate: [{ fn: "count", as: "order_count" }],
    });
    const build = buildMongoScan(plan, catalog);
    const groupStage = build.pipeline.find(
      (stage): stage is { $group: Record<string, JsonValue> } =>
        typeof stage === "object" && stage !== null && "$group" in stage,
    )!;
    expect(groupStage.$group).toEqual({ _id: { status: "$status" }, agg_0: { $sum: 1 } });
    expect(build.fields.map((field) => field.attr)).toContain("order_count");
  });

  test("bentuk scan persis hasil dekomposer q2/q3 (select & filter pushdown)", () => {
    // dekomposer Q2: entity order scan Mongo {order.status, order.order_id}
    const q2Order = buildMongoScan(
      scanPlan({
        entity: "order",
        select: ["order.status", "order.order_id"],
        filters: [{ op: "in", field: "order.status", value: ["paid", "shipped"] }],
      }),
      catalog,
    );
    expect(q2Order.collection).toBe("order_ext");
    expect(q2Order.fields.map((field) => field.attr)).toEqual(["order.status", "order.order_id"]);

    // dekomposer Q3: entity customer scan Mongo {customer.segment, customer.customer_id}
    const q3Customer = buildMongoScan(
      scanPlan({
        entity: "customer",
        select: ["customer.segment", "customer.customer_id"],
        filters: [{ op: "eq", field: "customer.segment", value: "retail" }],
      }),
      catalog,
    );
    expect(q3Customer.collection).toBe("customer_ext");
    expect(q3Customer.pipeline[0]).toEqual({ $match: { segment: "retail" } });
    expect(projectMongoRow({ segment: "retail", customer_id: 8 }, q3Customer.fields)).toEqual({
      "customer.segment": "retail",
      "customer.customer_id": 8,
    });
  });

  test("mismatch sumber/entitas ditolak dengan DvError", () => {
    expect(() => buildMongoPipeline(scanPlan({ entity: "lineitem", select: ["lineitem.quantity"] }), catalog)).toThrow(
      DvError,
    );
    expect(() =>
      buildMongoPipeline(scanPlan({ source: "postgres", entity: "order", select: ["order.order_id"] }), catalog),
    ).toThrow(DvError);
  });
});

// --------------------------------------------------- konversi Date → ISO & BSON

describe("normalizeBsonValue — BSON ke bentuk kanonik JSON", () => {
  test("Date → ISO-8601 UTC, termasuk nested & array (history)", () => {
    expect(normalizeBsonValue(new Date("1996-01-05T10:03:00.000Z"))).toBe("1996-01-05T10:03:00.000Z");
    expect(
      normalizeBsonValue({
        updated_at: new Date("1996-01-05T10:03:00.000Z"),
        history: [{ at: new Date("1996-01-02T08:00:00.000Z"), event: "created" }],
      }),
    ).toEqual({
      updated_at: "1996-01-05T10:03:00.000Z",
      history: [{ at: "1996-01-02T08:00:00.000Z", event: "created" }],
    });
    expect(normalizeBsonValue([1n, null])).toEqual([1, null]);
  });

  test("projectMongoRow mengonversi timestamp Mongo Date ke ISO & json dipertahankan", () => {
    const plan = scanPlan({
      entity: "order",
      select: ["order.order_id", "order.updated_at", "order.history"],
    });
    const build = buildMongoScan(plan, catalog);
    const row = projectMongoRow(
      {
        order_id: 5,
        updated_at: new Date("1996-01-05T10:03:00.000Z"),
        history: [{ at: new Date("1996-01-05T10:03:00.000Z"), event: "paid" }],
      },
      build.fields,
    );
    expect(row["order.updated_at"]).toBe("1996-01-05T10:03:00.000Z");
    expect(row["order.history"]).toEqual([{ at: "1996-01-05T10:03:00.000Z", event: "paid" }]);
  });
});

// ------------------------------------------------------------------ lookup Redis

describe("buildRedisLookup — pola kunci & field hash", () => {
  test("customer tier: customer:{customer_id}:profile + HMGET field tier", () => {
    const build = buildRedisLookup(
      lookupPlan("customer", "customer.customer_id", [1, 2, 3], ["tier"]),
      catalog,
    );
    expect(build.keyPattern).toBe("customer:{customer_id}:profile");
    expect(build.keyField).toBe("customer.customer_id");
    expect(build.fields).toEqual([{ attr: "customer.tier", field: "tier" }]);
    expect(build.keys).toEqual([
      "customer:1:profile",
      "customer:2:profile",
      "customer:3:profile",
    ]);
  });

  test("part stock: product:{part_id}:stock + field stock", () => {
    const build = buildRedisLookup(
      lookupPlan("part", "part.part_id", [10, 20], ["stock"]),
      catalog,
    );
    expect(build.keyPattern).toBe("product:{part_id}:stock");
    expect(build.fields).toEqual([{ attr: "part.stock", field: "stock" }]);
    expect(build.keys).toEqual(["product:10:stock", "product:20:stock"]);
  });

  test("banyak atribut satu pola + kunci duplikat di-dedupe", () => {
    const build = buildRedisLookup(
      lookupPlan("customer", "customer.customer_id", [1, 1, 2], ["customer.tier", "customer.channel"]),
      catalog,
    );
    expect(build.fields).toEqual([
      { attr: "customer.tier", field: "tier" },
      { attr: "customer.channel", field: "channel" },
    ]);
    expect(build.keys).toEqual(["customer:1:profile", "customer:2:profile"]);
  });

  test("bentuk lookup persis hasil dekomposer Q3 (key hasil normalisasi mediator)", () => {
    // bindLookup 1C mengirim keys hasil normalizeKey (string) + attrs global.
    const build = buildRedisLookup(
      lookupPlan("customer", "customer.customer_id", ["370", "781"], ["customer.tier"]),
      catalog,
    );
    expect(build.keyPattern).toBe("customer:{customer_id}:profile");
    expect(build.keyField).toBe("customer.customer_id");
    expect(build.keys).toEqual(["customer:370:profile", "customer:781:profile"]);
    expect(hashValuesToRow(build, "370", ["gold"], catalog)).toEqual({
      "customer.customer_id": 370,
      "customer.tier": "gold",
    });
  });

  test("lookup tanpa plan.lookup / atribut non-Redis → DvError 422", () => {
    expect(() => buildRedisLookup(scanPlan({ source: "redis", entity: "customer", kind: "lookup" }), catalog)).toThrow(
      DvError,
    );
    let error: unknown;
    try {
      buildRedisLookup(lookupPlan("customer", "customer.customer_id", [1], ["customer.email"]), catalog);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DvError);
    expect((error as DvError).code).toBe("UNPROCESSABLE");
    expect((error as DvError).httpStatus).toBe(422);
  });
});

describe("castRedisValue / hashValuesToRow — cast hash string", () => {
  test("cast hash string sesuai tipe katalog", () => {
    expect(castRedisValue("925", "int")).toBe(925);
    expect(castRedisValue("12.50000", "decimal")).toBe(12.5);
    expect(castRedisValue("gold", "string")).toBe("gold");
    expect(castRedisValue("true", "boolean")).toBe(true);
    expect(castRedisValue(null, "string")).toBeNull();
    expect(castRedisValue("1996-01-05T10:03:00Z", "timestamp")).toBe("1996-01-05T10:03:00.000Z");
  });

  test("HMGET → baris (keyField + atribut global), miss = null", () => {
    const customer = buildRedisLookup(
      lookupPlan("customer", "customer.customer_id", [1], ["tier", "channel", "loyalty_score"]),
      catalog,
    );
    const row = hashValuesToRow(customer, 1, ["gold", "mobile", "59"], catalog);
    expect(row).toEqual({
      "customer.customer_id": 1,
      "customer.tier": "gold",
      "customer.channel": "mobile",
      "customer.loyalty_score": 59,
    });

    const part = buildRedisLookup(lookupPlan("part", "part.part_id", [10], ["stock"]), catalog);
    expect(hashValuesToRow(part, 10, ["925"], catalog)).toEqual({ "part.part_id": 10, "part.stock": 925 });
    expect(hashValuesToRow(part, 10, [null], catalog)).toBeNull();
    expect(hashValuesToRow(part, 10, null, catalog)).toBeNull();
  });
});

// --------------------------------------------- jalur tulis Mongo (W1/W2)

describe("buildMongoWriteDocument / buildMongoWriteFilter — dokumen tulis", () => {
  test("insert customer: hanya atribut MongoDB, atribut PostgreSQL diabaikan", () => {
    const { doc, attributes } = buildMongoWriteDocument(catalog, "customer", {
      customer_id: 900001,
      name: "Bench Customer",
      address: "Jl. Benchmark",
      nation_id: 15,
      phone: "25-000",
      acctbal: 1234.56,
      market_segment: "BUILDING",
      email: "w1@dvbench.example",
      segment: "retail",
    });
    expect(doc).toEqual({ customer_id: 900001, email: "w1@dvbench.example", segment: "retail" });
    expect(attributes.map((attribute) => attribute.attribute).sort()).toEqual([
      "customer_id",
      "email",
      "segment",
    ]);
  });

  test("insert order: history array objek dipertahankan, total (PG) diabaikan", () => {
    const { doc } = buildMongoWriteDocument(catalog, "order", {
      order_id: 9000001,
      customer_id: 900001,
      total: 500000,
      order_date: "1996-01-02",
      priority: "1-URGENT",
      core_status: "O",
      status: "paid",
      history: [{ event: "created", source: "w1" }],
    });
    expect(doc).toEqual({
      order_id: 9000001,
      customer_id: 900001,
      status: "paid",
      history: [{ event: "created", source: "w1" }],
    });
  });

  test("key/values boleh memakai nama global maupun pendek", () => {
    expect(buildMongoWriteFilter(catalog, "order", { "order.order_id": 9000001 })).toEqual({ order_id: 9000001 });
    expect(buildMongoWriteFilter(catalog, "customer", { customer_id: "900001" })).toEqual({ customer_id: 900001 });
    expect(buildMongoWriteDocument(catalog, "order", { "order.status": "shipped" }).doc).toEqual({
      status: "shipped",
    });
  });

  test("timestamp ISO string → BSON Date (agar updated_at tetap Date)", () => {
    const { doc } = buildMongoWriteDocument(catalog, "order", {
      updated_at: "1996-01-05T10:03:00.000Z",
    });
    expect(doc.updated_at instanceof Date).toBe(true);
    expect((doc.updated_at as Date).toISOString()).toBe("1996-01-05T10:03:00.000Z");
  });

  test("entitas tanpa atribut Mongo → filter kosong (langkah tidak dikirim)", () => {
    expect(buildMongoWriteFilter(catalog, "lineitem", { line_number: 1 })).toEqual({});
    expect(buildMongoWriteDocument(catalog, "lineitem", { quantity: 5 }).doc).toEqual({});
  });
});

// ---------------------------------------------------------- penjagaan kontrak

describe("penjagaan kontrak wrapper", () => {
  test("MongoDB menolak kind lookup (422) tanpa membuka koneksi", async () => {
    const wrapper = createMongoWrapper(loadConfig(), catalog, metrics);
    let error: unknown;
    try {
      await wrapper.execute(
        lookupPlan("customer", "customer.customer_id", [1], ["tier"]),
        ctx,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DvError);
    expect((error as DvError).code).toBe("UNPROCESSABLE");
    expect((error as DvError).httpStatus).toBe(422);
    expect(wrapper.kind).toBe("mongodb");
    expect(wrapper.capabilities.canScan).toBe(true);
  });

  test("Redis menolak scan/filter (422) tanpa membuka koneksi", async () => {
    const wrapper = createRedisWrapper(loadConfig(), catalog, metrics);
    let error: unknown;
    try {
      await wrapper.execute(scanPlan({ source: "redis", entity: "customer", kind: "scan" }), ctx);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DvError);
    expect((error as DvError).code).toBe("UNPROCESSABLE");
    expect(wrapper.kind).toBe("redis");
    expect(wrapper.capabilities.canScan).toBe(false);
    expect(wrapper.capabilities.canBatchLookup).toBe(true);
  });
});

// ------------------------------------------------------------------- registry

const sqlWrappersReady =
  existsSync(join(import.meta.dir, "postgres.ts")) && existsSync(join(import.meta.dir, "mysql.ts"));

describe("createWrapperRegistry", () => {
  test.skipIf(!sqlWrappersReady)("merakit empat wrapper dengan kind yang benar", async () => {
    const { createWrapperRegistry, closeWrapperRegistry } = await import("./index.ts");
    const registry = createWrapperRegistry(loadConfig(), catalog, metrics);
    expect(Object.keys(registry).sort()).toEqual(["mongodb", "mysql", "postgres", "redis"]);
    expect(registry.postgres.kind).toBe("postgres");
    expect(registry.mysql.kind).toBe("mysql");
    expect(registry.mongodb.kind).toBe("mongodb");
    expect(registry.redis.kind).toBe("redis");
    expect(typeof registry.mongodb.execute).toBe("function");
    expect(typeof registry.redis.execute).toBe("function");
    expect(typeof closeWrapperRegistry).toBe("function");
    // Menutup registry tanpa pernah terkoneksi harus selesai cepat & tanpa throw.
    await expect(closeWrapperRegistry(registry)).resolves.toBeUndefined();
  });
});
