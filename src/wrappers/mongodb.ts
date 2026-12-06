// =============================================================================
// dv-middleware — Wrapper sumber MongoDB (database `dv`)
//
// Peran (kontrak §4.3): sumber atribut semi-terstruktur `customer_ext`
// {customer_id,email,segment} dan `order_ext` {order_id,customer_id,status,
// history,updated_at}. `execute` menerjemahkan SourceExecution menjadi
// Aggregation Pipeline ($match/$project/$group/$sort/$skip/$limit) dengan path
// dokumen diambil dari katalog GAV. Baris hasil SELALU ber-key atribut global
// (`entity.attribute`) dan BSON `Date` WAJIB dikonversi menjadi string
// ISO-8601 UTC (`updated_at`) agar cocok dengan kanonikalisasi checksum oracle.
//
// Tidak ada koneksi/efek samping saat import: MongoClient dibuat lazy pada
// pemanggilan pertama sehingga unit test tetap hermetic.
// =============================================================================

import { Decimal128, Long, MongoClient, ObjectId, type Document } from "mongodb";
import { splitAttribute } from "../catalog/loader.ts";
import { mongoUri, type AppConfig } from "../config.ts";
import type {
  CatalogLoader,
  Compensation,
  ExecContext,
  NativeStep,
  SourceExecution,
  SourceResult,
  WriteResult,
  WriteStep,
  Wrapper,
  WrapperHealth,
} from "../contracts/modules.ts";
import { DvError, invalidRequest, unprocessable, unavailable } from "../contracts/modules.ts";
import type {
  AggregateFn,
  CatalogAttribute,
  DataType,
  JsonValue,
  MongoSourceRef,
  Predicate,
  PredicateOp,
  RowRecord,
  SourceCapabilities,
} from "../contracts/types.ts";
import { canonicalizeValue, rowBytes } from "../util/canonical.ts";

// ------------------------------------------------------------------ tipe ekspor

/** Satu atribut global yang diproyeksikan dari dokumen Mongo. */
export interface MongoProjectionField {
  /** Key baris hasil: atribut global (atau alias agregat untuk jalur $group). */
  attr: string;
  /** Path dokumen Mongo (dot notation) relatif terhadap root dokumen. */
  path: string;
  /** Alias flat di dalam `$project` (nama field Mongo tidak boleh mengandung "."). */
  alias: string;
  /** Tipe kanonik atribut (untuk cast nilai hasil). */
  type: DataType;
  /** True bila field hanya dibutuhkan `$sort` dan tidak masuk baris hasil. */
  sortOnly?: boolean;
}

/** Hasil translasi SourceExecution → pipeline Mongo (murni, tanpa I/O). */
export interface MongoScanBuild {
  database: string;
  collection: string;
  pipeline: JsonValue[];
  fields: MongoProjectionField[];
}

interface MongoRefResolution {
  global: string;
  def: CatalogAttribute;
  ref: MongoSourceRef;
}

export interface MongoWriteAttribute {
  /** Atribut pendek milik entitas (nama di katalog). */
  attribute: string;
  global: string;
  path: string;
  type: DataType;
  database: string;
  collection: string;
}

const DEFAULT_MONGO_CAPABILITIES: SourceCapabilities = {
  kind: "mongodb",
  canScan: true,
  canFilter: true,
  filterOperators: ["eq", "ne", "gt", "gte", "lt", "lte", "in", "not_in", "like", "is_null", "is_not_null"],
  canProject: true,
  canSort: true,
  canLimit: true,
  canAggregate: ["count", "sum", "avg", "min", "max"],
  canSameSourceJoin: true,
  canReturning: true,
  canBatchLookup: false,
  maxLimit: 100_000,
};

// --------------------------------------------------------------- helper katalog

function attributeNameOf(entity: string, field: string): { entity: string; attribute: string } {
  return field.includes(".") ? splitAttribute(field) : { entity, attribute: field };
}

function entityDefinition(catalog: CatalogLoader, entity: string) {
  const def = catalog.catalog.entities[entity];
  if (!def) throw invalidRequest(`Entitas "${entity}" tidak ada di katalog`);
  return def;
}

/** Resolusi atribut (global maupun pendek) → referensi Mongo (path dokumen). */
function resolveMongoRef(catalog: CatalogLoader, entity: string, field: string): MongoRefResolution {
  const { entity: owner, attribute } = attributeNameOf(entity, field);
  const global = `${owner}.${attribute}`;
  const def = entityDefinition(catalog, owner).attributes[attribute];
  if (!def) throw invalidRequest(`Atribut "${global}" tidak ada di katalog`);
  const ref = def.sources.find((source): source is MongoSourceRef => source.source === "mongodb");
  if (!ref) throw unprocessable(`Atribut "${global}" tidak bersumber MongoDB`);
  return { global, def, ref };
}

function tryResolveMongoRef(catalog: CatalogLoader, entity: string, field: string): MongoRefResolution | null {
  try {
    return resolveMongoRef(catalog, entity, field);
  } catch {
    return null;
  }
}

/** Semua atribut global entitas yang tersimpan di koleksi Mongo tertentu. */
function entityMongoAttributes(
  catalog: CatalogLoader,
  entity: string,
  database: string,
  collection: string,
): { global: string; path: string; type: DataType }[] {
  const entityDef = catalog.catalog.entities[entity];
  if (!entityDef) return [];
  const out: { global: string; path: string; type: DataType }[] = [];
  for (const [attribute, def] of Object.entries(entityDef.attributes)) {
    const ref = def.sources.find(
      (source): source is MongoSourceRef =>
        source.source === "mongodb" && source.database === database && source.collection === collection,
    );
    if (ref) out.push({ global: `${entity}.${attribute}`, path: ref.path, type: def.type });
  }
  return out;
}

function entityMongoWriteAttributes(catalog: CatalogLoader, entity: string): MongoWriteAttribute[] {
  const entityDef = catalog.catalog.entities[entity];
  if (!entityDef) return [];
  const out: MongoWriteAttribute[] = [];
  for (const [attribute, def] of Object.entries(entityDef.attributes)) {
    const ref = def.sources.find((source): source is MongoSourceRef => source.source === "mongodb");
    if (!ref) continue;
    out.push({
      attribute,
      global: `${entity}.${attribute}`,
      path: ref.path,
      type: def.type,
      database: ref.database,
      collection: ref.collection,
    });
  }
  return out;
}

// ----------------------------------------------------------- pipeline building

function generateAlias(path: string, used: Set<string>): string {
  const base = path.replace(/[^A-Za-z0-9_]/g, "_") || "field";
  let alias = base;
  let counter = 2;
  while (used.has(alias)) {
    alias = `${base}_${counter}`;
    counter += 1;
  }
  used.add(alias);
  return alias;
}

/** Pastikan semua atribut tujuan berada pada satu koleksi Mongo yang sama. */
function resolveCollection(
  refs: { global: string; ref: MongoSourceRef }[],
): { database: string; collection: string } {
  const first = refs[0];
  if (!first) throw unprocessable("Tidak ada atribut MongoDB yang dapat dipindai");
  for (const item of refs) {
    if (item.ref.database !== first.ref.database || item.ref.collection !== first.ref.collection) {
      throw unprocessable(
        `Atribut ${item.global} berada di ${item.ref.database}.${item.ref.collection}, ` +
          `bukan ${first.ref.database}.${first.ref.collection}`,
      );
    }
  }
  return { database: first.ref.database, collection: first.ref.collection };
}

/** Nilai filter → literal Mongo yang cocok dengan tipe atribut. */
function filterLiteral(value: JsonValue, type: DataType): JsonValue {
  if (value === null) return null;
  if (type === "int" || type === "bigint" || type === "decimal") {
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    return value;
  }
  if (type === "boolean" && typeof value === "string") {
    if (value === "true" || value === "1") return true;
    if (value === "false" || value === "0") return false;
  }
  return value;
}

/** Terjemahan SQL LIKE ("%" = .*, "_" = .) menjadi regex Mongo. */
function likeToRegexSource(pattern: string): string {
  let out = "";
  for (const ch of pattern) {
    if (ch === "%") out += ".*";
    else if (ch === "_") out += ".";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

type FilterResolver = (field: string) => MongoRefResolution;
type FilterCollectionGuard = (field: string) => void;

type FieldPredicate = { op: PredicateOp; field: string; value?: JsonValue };

function buildMongoPredicate(predicate: Predicate, resolve: FilterResolver): JsonValue {
  if ("args" in predicate) {
    const args = predicate.args.map((arg) => buildMongoPredicate(arg, resolve));
    if (args.length === 1) return args[0]!;
    return { [predicate.op === "and" ? "$and" : "$or"]: args };
  }
  if ("arg" in predicate) {
    // $nor dengan satu elemen = negasi predikat tersebut.
    return { $nor: [buildMongoPredicate(predicate.arg, resolve)] };
  }
  return buildMongoFieldPredicate(predicate as FieldPredicate, resolve);
}

function buildMongoFieldPredicate(predicate: FieldPredicate, resolve: FilterResolver): JsonValue {
  const { ref, def } = resolve(predicate.field);
  const path = ref.path;
  const type = def.type;
  const raw = ("value" in predicate ? predicate.value : undefined) as JsonValue | undefined;

  switch (predicate.op) {
    case "eq":
      return { [path]: raw === undefined ? null : filterLiteral(raw, type) };
    case "ne":
      return { [path]: { $ne: raw === undefined ? null : filterLiteral(raw, type) } };
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (raw === undefined) throw invalidRequest(`Predikat ${predicate.op} pada ${predicate.field} butuh value`);
      const op = { gt: "$gt", gte: "$gte", lt: "$lt", lte: "$lte" }[predicate.op];
      return { [path]: { [op]: filterLiteral(raw, type) } };
    }
    case "in":
    case "not_in": {
      if (!Array.isArray(raw)) throw invalidRequest(`Predikat ${predicate.op} pada ${predicate.field} butuh array`);
      const values = raw.map((item) => filterLiteral(item, type));
      return { [path]: { [predicate.op === "in" ? "$in" : "$nin"]: values } };
    }
    case "like": {
      if (typeof raw !== "string") throw invalidRequest(`Predikat like pada ${predicate.field} butuh string`);
      return { [path]: { $regex: likeToRegexSource(raw) } };
    }
    case "is_null":
      return { [path]: null };
    case "is_not_null":
      return { [path]: { $ne: null } };
    default: {
      const unreachable: never = predicate.op;
      throw unprocessable(`Operator predikat tidak dikenal: ${String(unreachable)}`);
    }
  }
}

function collectPredicateFields(predicate: Predicate, out: string[]): void {
  if ("args" in predicate) {
    for (const arg of predicate.args) collectPredicateFields(arg, out);
    return;
  }
  if ("arg" in predicate) {
    collectPredicateFields(predicate.arg, out);
    return;
  }
  out.push((predicate as FieldPredicate).field);
}

function buildMongoMatchStage(
  filters: Predicate[],
  resolve: FilterResolver,
  guardCollection: FilterCollectionGuard,
): JsonValue | null {
  if (filters.length === 0) return null;
  for (const filter of filters) {
    const fields: string[] = [];
    collectPredicateFields(filter, fields);
    for (const field of fields) guardCollection(field);
  }
  const parts = filters.map((filter) => buildMongoPredicate(filter, resolve));
  if (parts.length === 1) return parts[0]!;
  return { $and: parts };
}

function aggregateOutputType(fn: AggregateFn, fieldType: DataType | null): DataType {
  if (fn === "count") return "int";
  if (fn === "sum" || fn === "avg") return "decimal";
  return fieldType ?? "string";
}

function assertSameCollection(item: MongoRefResolution, database: string, collection: string): void {
  if (item.ref.database !== database || item.ref.collection !== collection) {
    throw unprocessable(
      `Atribut ${item.global} berada di ${item.ref.database}.${item.ref.collection}, bukan ${database}.${collection}`,
    );
  }
}

/** Cabang scan: $match → $project → $sort → $skip → $limit. */
function buildScanPipeline(
  plan: SourceExecution,
  catalog: CatalogLoader,
  entity: string,
  usedAliases: Set<string>,
): MongoScanBuild {
  const requested = [...new Set(plan.select)];
  const resolved: (MongoRefResolution & { alias: string })[] = [];
  const fields: MongoProjectionField[] = [];
  const pushAttribute = (field: string): void => {
    const resolution = resolveMongoRef(catalog, entity, field);
    if (resolved.some((item) => item.global === resolution.global)) return;
    const alias = generateAlias(resolution.ref.path, usedAliases);
    resolved.push({ ...resolution, alias });
    fields.push({ attr: resolution.global, path: resolution.ref.path, alias, type: resolution.def.type });
  };
  for (const field of requested) pushAttribute(field);
  if (resolved.length === 0) {
    for (const keyAttribute of entityDefinition(catalog, entity).key) pushAttribute(`${entity}.${keyAttribute}`);
  }
  if (resolved.length === 0) {
    throw unprocessable(`Tidak ada atribut MongoDB yang dapat dipindai untuk entitas "${entity}"`);
  }
  const { database, collection } = resolveCollection(resolved);

  // Entity key wajib ikut untuk merge antar-source (mis. order_id, customer_id).
  for (const keyAttribute of entityDefinition(catalog, entity).key) {
    const globalKey = `${entity}.${keyAttribute}`;
    if (resolved.some((item) => item.global === globalKey)) continue;
    const resolution = tryResolveMongoRef(catalog, entity, globalKey);
    if (!resolution) continue;
    if (resolution.ref.database !== database || resolution.ref.collection !== collection) continue;
    const alias = generateAlias(resolution.ref.path, usedAliases);
    resolved.push({ ...resolution, alias });
    fields.push({ attr: resolution.global, path: resolution.ref.path, alias, type: resolution.def.type });
  }

  const stage: JsonValue[] = [];
  const resolveFilter: FilterResolver = (field) => resolveMongoRef(catalog, entity, field);
  const guardCollection: FilterCollectionGuard = (field) => assertSameCollection(resolveFilter(field), database, collection);
  const matchStage = buildMongoMatchStage(plan.filters, resolveFilter, guardCollection);
  if (matchStage) stage.push({ $match: matchStage });

  // Sort: resolve alias field yang sudah diproyeksikan, atau tambahkan field sort-only.
  const sortSpec: Record<string, 1 | -1> = {};
  for (const order of plan.orderBy) {
    const wanted = order.field.includes(".") ? order.field : `${entity}.${order.field}`;
    let field = fields.find((item) => item.attr === wanted || item.attr === order.field);
    if (!field) {
      const resolution = resolveMongoRef(catalog, entity, order.field);
      assertSameCollection(resolution, database, collection);
      const alias = generateAlias(`${resolution.ref.path}_sort`, usedAliases);
      field = {
        attr: resolution.global,
        path: resolution.ref.path,
        alias,
        type: resolution.def.type,
        sortOnly: true,
      };
      fields.push(field);
    }
    sortSpec[field.alias] = order.direction === "desc" ? -1 : 1;
  }

  const project: Record<string, JsonValue> = { _id: 0 };
  for (const field of fields) project[field.alias] = `$${field.path}`;
  stage.push({ $project: project });

  if (Object.keys(sortSpec).length > 0) stage.push({ $sort: sortSpec });
  if (plan.offset !== undefined && plan.offset > 0) stage.push({ $skip: plan.offset });
  if (plan.limit !== undefined && plan.limit >= 0) stage.push({ $limit: plan.limit });

  return { database, collection, pipeline: stage, fields };
}

/** Cabang agregat: $match → $group → $project → $sort → $skip → $limit. */
function buildAggregatePipeline(
  plan: SourceExecution,
  catalog: CatalogLoader,
  entity: string,
  usedAliases: Set<string>,
): MongoScanBuild {
  const groupResolved: (MongoRefResolution & { alias: string })[] = [];
  for (const field of plan.groupBy) {
    const resolution = resolveMongoRef(catalog, entity, field);
    groupResolved.push({ ...resolution, alias: generateAlias(resolution.ref.path, usedAliases) });
  }
  const aggResolved: { agg: SourceExecution["aggregate"][number]; resolution: MongoRefResolution | null; accumulator: string }[] = [];
  plan.aggregate.forEach((agg, index) => {
    if (agg.fn === "count" && agg.field === undefined) {
      aggResolved.push({ agg, resolution: null, accumulator: `agg_${index}` });
      return;
    }
    if (agg.field === undefined) throw invalidRequest(`Agregat ${agg.fn} pada ${plan.id} butuh field`);
    aggResolved.push({
      agg,
      resolution: resolveMongoRef(catalog, entity, agg.field),
      accumulator: `agg_${index}`,
    });
  });

  const refs = [
    ...groupResolved.map((item) => ({ global: item.global, ref: item.ref })),
    ...aggResolved
      .filter((item): item is typeof item & { resolution: MongoRefResolution } => item.resolution !== null)
      .map((item) => ({ global: item.resolution.global, ref: item.resolution.ref })),
  ];
  const { database, collection } = resolveCollection(refs);

  const stage: JsonValue[] = [];
  const resolveFilter: FilterResolver = (field) => resolveMongoRef(catalog, entity, field);
  const guardCollection: FilterCollectionGuard = (field) => assertSameCollection(resolveFilter(field), database, collection);
  const matchStage = buildMongoMatchStage(plan.filters, resolveFilter, guardCollection);
  if (matchStage) stage.push({ $match: matchStage });

  const groupId: Record<string, JsonValue> = {};
  for (const item of groupResolved) groupId[item.alias] = `$${item.ref.path}`;
  const accumulators: Record<string, JsonValue> = {};
  const fields: MongoProjectionField[] = groupResolved.map((item) => ({
    attr: item.global,
    path: item.ref.path,
    alias: item.alias,
    type: item.def.type,
  }));
  for (const item of aggResolved) {
    const { agg, resolution, accumulator } = item;
    let expression: JsonValue;
    if (agg.fn === "count" && agg.field === undefined) {
      expression = { $sum: 1 };
    } else {
      const resolutionNotNull = resolution!;
      assertSameCollection(resolutionNotNull, database, collection);
      const source = `$${resolutionNotNull.ref.path}`;
      expression =
        agg.fn === "sum" ? { $sum: source }
        : agg.fn === "avg" ? { $avg: source }
        : agg.fn === "min" ? { $min: source }
        : { $max: source };
    }
    accumulators[accumulator] = expression;
    fields.push({
      attr: agg.as,
      path: accumulator,
      alias: accumulator,
      type: aggregateOutputType(agg.fn, resolution?.def.type ?? null),
    });
  }
  const groupById: JsonValue = groupResolved.length === 0 ? null : groupId;
  stage.push({ $group: { _id: groupById, ...accumulators } });

  const project: Record<string, JsonValue> = { _id: 0 };
  for (const item of groupResolved) project[item.alias] = `$_id.${item.alias}`;
  for (const item of aggResolved) project[item.accumulator] = `$${item.accumulator}`;
  stage.push({ $project: project });

  const sortSpec: Record<string, 1 | -1> = {};
  for (const order of plan.orderBy) {
    const wanted = order.field.includes(".") ? order.field : `${entity}.${order.field}`;
    const field = fields.find((item) => item.attr === wanted || item.attr === order.field);
    if (!field) throw invalidRequest(`orderBy "${order.field}" bukan atribut group/agregat pada ${plan.id}`);
    sortSpec[field.alias] = order.direction === "desc" ? -1 : 1;
  }
  if (Object.keys(sortSpec).length > 0) stage.push({ $sort: sortSpec });
  if (plan.offset !== undefined && plan.offset > 0) stage.push({ $skip: plan.offset });
  if (plan.limit !== undefined && plan.limit >= 0) stage.push({ $limit: plan.limit });

  return { database, collection, pipeline: stage, fields };
}

/**
 * Bangun rencana scan Mongo (koleksi + pipeline + proyeksi) dari SourceExecution.
 * Murni: tidak menyentuh jaringan sehingga dapat diuji hermetic.
 */
export function buildMongoScan(plan: SourceExecution, catalog: CatalogLoader): MongoScanBuild {
  if (plan.source !== "mongodb") {
    throw invalidRequest(`Rencana "${plan.id}" bukan untuk sumber MongoDB (source=${plan.source})`);
  }
  if (plan.joins.length > 0) {
    throw unprocessable("Join pushdown ke MongoDB belum didukung (same-source join tidak dipakai dekomposer)");
  }
  const entity = plan.entity;
  entityDefinition(catalog, entity);
  const usedAliases = new Set<string>();
  return plan.aggregate.length > 0
    ? buildAggregatePipeline(plan, catalog, entity, usedAliases)
    : buildScanPipeline(plan, catalog, entity, usedAliases);
}

/** Pipeline Mongo murni untuk SourceExecution (dipakai unit test). */
export function buildMongoPipeline(plan: SourceExecution, catalog: CatalogLoader): JsonValue[] {
  return buildMongoScan(plan, catalog).pipeline;
}

// -------------------------------------------------------- konversi nilai hasil

/**
 * Normalisasi nilai BSON → bentuk JSON: `Date` → ISO-8601 UTC (wajib untuk
 * `updated_at`), long/decimal → number, ObjectId → hex string, rekursif.
 */
export function normalizeBsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return Number(value);
  if (value instanceof ObjectId) return value.toHexString();
  if (value instanceof Decimal128) {
    const asNumber = Number(value.toString());
    return Number.isFinite(asNumber) ? asNumber : value.toString();
  }
  if (value instanceof Long) return value.toNumber();
  if (Buffer.isBuffer(value)) return value.toString("base64");
  if (Array.isArray(value)) return value.map((item) => normalizeBsonValue(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = normalizeBsonValue(item);
    return out;
  }
  return value;
}

/** Ubah satu dokumen hasil `$project` menjadi baris ber-key atribut global. */
export function projectMongoRow(doc: Record<string, unknown>, fields: MongoProjectionField[]): RowRecord {
  const row: RowRecord = {};
  for (const field of fields) {
    if (field.sortOnly) continue;
    const raw = Object.prototype.hasOwnProperty.call(doc, field.alias) ? doc[field.alias] : null;
    row[field.attr] = canonicalizeValue(normalizeBsonValue(raw), field.type);
  }
  return row;
}

// ------------------------------------------------------------- error & deadline

function remainingBudgetMs(ctx: ExecContext | null): number {
  const raw: unknown = ctx?.deadlineMs;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0; // 0 = tanpa batas
  // deadline bisa berupa epoch absolut (koordinator) atau durasi sisa (ms).
  return raw > 1e12 ? Math.max(0, raw - Date.now()) : raw;
}

async function withDeadline<T>(work: Promise<T>, ctx: ExecContext | null, label: string): Promise<T> {
  const budget = remainingBudgetMs(ctx);
  if (budget === 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(unavailable(`${label}: melewati batas waktu ${budget}ms`)), budget);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function asDvError(err: unknown, label: string): DvError {
  if (err instanceof DvError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/timed?\s*out|timeout|deadline/i.test(message)) return unavailable(`${label}: timeout (${message})`);
  return unavailable(`${label}: ${message}`);
}

// --------------------------------------------------------------- helper tulis

function setDocPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cursor: Record<string, unknown> = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index]!;
    const next = cursor[key];
    if (typeof next !== "object" || next === null || Array.isArray(next)) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

function writeLiteral(value: unknown, type: DataType): unknown {
  if (value === null || value === undefined) return null;
  if (type === "date" || type === "timestamp") {
    if (value instanceof Date) return value;
    if (typeof value === "string") {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    if (typeof value === "number") return new Date(value);
    return value;
  }
  if (type === "int" || type === "bigint" || type === "decimal") {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    return value;
  }
  if (type === "boolean" && typeof value === "string") return value === "true" || value === "1";
  return value;
}

/**
 * Filter dokumen Mongo dari key global (menerima nama global maupun pendek).
 * Atribut non-Mongo diabaikan; path mengikuti katalog.
 */
export function buildMongoWriteFilter(
  catalog: CatalogLoader,
  entity: string,
  key: RowRecord | undefined,
): Record<string, unknown> {
  const attributes = entityMongoWriteAttributes(catalog, entity);
  const filter: Record<string, unknown> = {};
  if (!key) return filter;
  for (const [name, rawValue] of Object.entries(key)) {
    const { attribute } = attributeNameOf(entity, name);
    const match = attributes.find((item) => item.attribute === attribute);
    if (!match) continue;
    setDocPath(filter, match.path, writeLiteral(rawValue, match.type));
  }
  return filter;
}

/**
 * Dokumen Mongo untuk insert/restore dari RowRecord atribut global (atau nama
 * pendek). `history` (json) dipertahankan sebagai array objek; timestamp/date
 * string dikonversi ke BSON Date.
 */
export function buildMongoWriteDocument(
  catalog: CatalogLoader,
  entity: string,
  record: RowRecord | undefined,
  extra?: RowRecord,
): { doc: Record<string, unknown>; attributes: MongoWriteAttribute[] } {
  const attributes = entityMongoWriteAttributes(catalog, entity);
  const doc: Record<string, unknown> = {};
  const used: MongoWriteAttribute[] = [];
  const assign = (source: RowRecord | undefined): void => {
    if (!source) return;
    for (const [name, value] of Object.entries(source)) {
      const { attribute } = attributeNameOf(entity, name);
      const match = attributes.find((item) => item.attribute === attribute);
      if (!match) continue; // atribut milik sumber lain (mis. PostgreSQL) diabaikan
      setDocPath(doc, match.path, writeLiteral(value, match.type));
      if (!used.some((item) => item.attribute === match.attribute)) used.push(match);
    }
  };
  assign(record);
  assign(extra);
  return { doc, attributes: used };
}

// ---------------------------------------------------------------- wrapper factory

export function createMongoWrapper(
  config: AppConfig,
  catalog: CatalogLoader,
  metrics: { recordSource(source: "mongodb", rows: number, bytes: number, latencyMs: number): void },
): Wrapper {
  const defaultDatabase = config.endpoints.mongodb.database;
  const capabilities = catalog.catalog.capabilities.mongodb ?? DEFAULT_MONGO_CAPABILITIES;

  let clientPromise: Promise<MongoClient> | null = null;

  function getClient(): Promise<MongoClient> {
    if (!clientPromise) {
      const client = new MongoClient(mongoUri(config), {
        serverSelectionTimeoutMS: 5_000,
        connectTimeoutMS: 5_000,
        maxPoolSize: 10,
      });
      clientPromise = client.connect().catch(async (error: unknown) => {
        clientPromise = null;
        await client.close().catch(() => undefined);
        throw asDvError(error, "Koneksi MongoDB gagal");
      });
    }
    return clientPromise;
  }

  async function collectionOf(database: string, collection: string) {
    const client = await getClient();
    return client.db(database || defaultDatabase).collection(collection);
  }

  function sortOnlyProjection(
    attributes: { global: string; path: string; type: DataType }[],
  ): { project: Record<string, JsonValue>; fields: MongoProjectionField[] } {
    const usedAliases = new Set<string>();
    const fields: MongoProjectionField[] = attributes.map((attribute) => ({
      attr: attribute.global,
      path: attribute.path,
      alias: generateAlias(attribute.path, usedAliases),
      type: attribute.type,
    }));
    const project: Record<string, JsonValue> = { _id: 0 };
    for (const field of fields) project[field.alias] = `$${field.path}`;
    return { project, fields };
  }

  async function beforeRows(
    database: string,
    collection: string,
    attributes: { global: string; path: string; type: DataType }[],
    filter: Record<string, unknown>,
    ctx: ExecContext | null,
    limit = 10,
  ): Promise<RowRecord[]> {
    if (attributes.length === 0) return [];
    const target = await collectionOf(database, collection);
    const { project, fields } = sortOnlyProjection(attributes);
    const pipeline = [{ $match: filter }, { $project: project }, { $limit: limit }] as unknown as Document[];
    const docs = await withDeadline(target.aggregate(pipeline).toArray(), ctx, "mongodb.before-image");
    return docs.map((doc) => projectMongoRow(doc as Record<string, unknown>, fields));
  }

  const wrapper: Wrapper = {
    kind: "mongodb",
    capabilities,

    async execute(plan: SourceExecution, ctx: ExecContext): Promise<SourceResult> {
      if (plan.kind === "lookup") {
        throw unprocessable("MongoDB tidak mendukung bind lookup (kind=lookup); gunakan wrapper Redis");
      }
      const build = buildMongoScan(plan, catalog);
      const startedAt = performance.now();
      try {
        const collection = await collectionOf(build.database, build.collection);
        const docs = await withDeadline(
          collection.aggregate(build.pipeline as unknown as Document[]).toArray(),
          ctx,
          `mongodb.execute[${plan.id}]`,
        );
        const rows = docs.map((doc) => projectMongoRow(doc as Record<string, unknown>, build.fields));
        const latencyMs = performance.now() - startedAt;
        const bytesReturned = rows.reduce((sum, row) => sum + rowBytes(row), 0);
        metrics.recordSource("mongodb", rows.length, bytesReturned, latencyMs);
        return {
          id: plan.id,
          source: "mongodb",
          rows,
          stats: {
            source: "mongodb",
            rowsReturned: rows.length,
            bytesReturned,
            rowsScanned: docs.length,
            latencyMs,
            native: JSON.stringify({ collection: build.collection, pipeline: build.pipeline }),
          },
        };
      } catch (error) {
        throw asDvError(error, `mongodb.execute[${plan.id}]`);
      }
    },

    async executeNative(step: NativeStep, ctx: ExecContext): Promise<SourceResult> {
      if (step.kind !== "mongo") {
        throw unprocessable(`Langkah native ${step.kind} tidak didukung wrapper MongoDB`);
      }
      if (!step.collection) throw invalidRequest("Langkah native Mongo wajib memuat collection");
      const pipeline = (step.pipeline ?? []) as unknown as Document[];
      const startedAt = performance.now();
      try {
        const collection = await collectionOf(defaultDatabase, step.collection);
        const docs = await withDeadline(collection.aggregate(pipeline).toArray(), ctx, "mongodb.executeNative");
        const rows: RowRecord[] = docs.map((doc) => {
          const normalized = normalizeBsonValue(doc) as Record<string, unknown>;
          delete normalized._id; // `_id` internal tidak pernah menjadi key baris
          return normalized;
        });
        const latencyMs = performance.now() - startedAt;
        const bytesReturned = rows.reduce((sum, row) => sum + rowBytes(row), 0);
        metrics.recordSource("mongodb", rows.length, bytesReturned, latencyMs);
        return {
          id: `native-mongo-${step.collection}`,
          source: "mongodb",
          rows,
          stats: {
            source: "mongodb",
            rowsReturned: rows.length,
            bytesReturned,
            rowsScanned: docs.length,
            latencyMs,
            native: JSON.stringify({ collection: step.collection, pipeline: step.pipeline ?? [] }),
          },
        };
      } catch (error) {
        throw asDvError(error, "mongodb.executeNative");
      }
    },

    async write(step: WriteStep, ctx: ExecContext): Promise<WriteResult> {
      const startedAt = performance.now();
      const entity = step.entity;
      entityDefinition(catalog, entity);
      const { doc: valueDoc, attributes: valueAttributes } = buildMongoWriteDocument(catalog, entity, step.values, step.key);
      const filter = buildMongoWriteFilter(catalog, entity, step.key);

      // Koleksi ditentukan dari atribut yang benar-benar ditulis/di-key.
      const attributes = entityMongoWriteAttributes(catalog, entity);
      const referenced = attributes.filter((attribute) =>
        step.op === "insert" ? valueAttributes.some((used) => used.attribute === attribute.attribute) : true,
      );
      if (referenced.length === 0) {
        throw unprocessable(`Langkah ${step.op} ${entity} tidak memuat atribut MongoDB`);
      }
      const database = referenced[0]!.database;
      const collection = referenced[0]!.collection;

      try {
        if (step.op === "insert") {
          if (Object.keys(valueDoc).length === 0) throw invalidRequest(`Insert ${entity}: tidak ada nilai MongoDB`);
          const target = await collectionOf(database, collection);
          const result = await withDeadline(target.insertOne(valueDoc), ctx, "mongodb.insert");
          const latencyMs = performance.now() - startedAt;
          return {
            stepId: step.stepId,
            source: "mongodb",
            entity,
            op: "insert",
            rowsAffected: result.acknowledged ? 1 : 0,
            before: [],
            latencyMs,
            native: `insertOne ${database}.${collection}`,
          };
        }

        if (Object.keys(filter).length === 0) {
          throw invalidRequest(`${step.op} ${entity} butuh key atribut MongoDB`);
        }
        const beforeAttributes = entityMongoAttributes(catalog, entity, database, collection);
        const before = await beforeRows(database, collection, beforeAttributes, filter, ctx);

        if (step.op === "update") {
          if (Object.keys(valueDoc).length === 0) throw invalidRequest(`Update ${entity}: tidak ada nilai MongoDB`);
          const target = await collectionOf(database, collection);
          const result = await withDeadline(target.updateOne(filter, { $set: valueDoc }), ctx, "mongodb.update");
          const latencyMs = performance.now() - startedAt;
          return {
            stepId: step.stepId,
            source: "mongodb",
            entity,
            op: "update",
            rowsAffected: result.matchedCount,
            before,
            latencyMs,
            native: `updateOne ${database}.${collection}`,
          };
        }

        const target = await collectionOf(database, collection);
        const result = await withDeadline(target.deleteOne(filter), ctx, "mongodb.delete");
        const latencyMs = performance.now() - startedAt;
        return {
          stepId: step.stepId,
          source: "mongodb",
          entity,
          op: "delete",
          rowsAffected: result.deletedCount,
          before,
          latencyMs,
          native: `deleteOne ${database}.${collection}`,
        };
      } catch (error) {
        throw asDvError(error, `mongodb.write[${step.op} ${entity}]`);
      }
    },

    async compensate(comp: Compensation, ctx: ExecContext): Promise<void> {
      const entity = comp.entity;
      const attributes = entityMongoWriteAttributes(catalog, entity);
      if (attributes.length === 0) throw unprocessable(`Entitas ${entity} tidak punya koleksi MongoDB`);
      const database = attributes[0]!.database;
      const collection = attributes[0]!.collection;
      const filter = buildMongoWriteFilter(catalog, entity, comp.key);
      try {
        const target = await collectionOf(database, collection);
        if (comp.type === "delete") {
          if (Object.keys(filter).length === 0) throw invalidRequest(`Kompensasi delete ${entity} butuh key`);
          await withDeadline(target.deleteMany(filter), ctx, "mongodb.compensate.delete");
          return;
        }
        if (Object.keys(filter).length === 0) throw invalidRequest(`Kompensasi restore ${entity} butuh key`);
        if (!comp.before || Object.keys(comp.before).length === 0) return; // tidak ada before-image
        const { doc } = buildMongoWriteDocument(catalog, entity, comp.before, comp.key);
        if (Object.keys(doc).length === 0) return;
        await withDeadline(target.replaceOne(filter, doc, { upsert: true }), ctx, "mongodb.compensate.restore");
      } catch (error) {
        throw asDvError(error, `mongodb.compensate[${comp.type} ${entity}]`);
      }
    },

    async probe(
      entity: string,
      key: RowRecord,
    ): Promise<{ source: "mongodb"; found: number; rows: RowRecord[]; latencyMs: number }> {
      const startedAt = performance.now();
      const attributes = entityMongoWriteAttributes(catalog, entity);
      if (attributes.length === 0) {
        return { source: "mongodb", found: 0, rows: [], latencyMs: performance.now() - startedAt };
      }
      const database = attributes[0]!.database;
      const collection = attributes[0]!.collection;
      const filter = buildMongoWriteFilter(catalog, entity, key);
      if (Object.keys(filter).length === 0) {
        return { source: "mongodb", found: 0, rows: [], latencyMs: performance.now() - startedAt };
      }
      try {
        const target = await collectionOf(database, collection);
        const projection = entityMongoAttributes(catalog, entity, database, collection);
        const rows = await beforeRows(database, collection, projection, filter, null);
        const found = await withDeadline(
          target.countDocuments(filter, { limit: 1_000 }),
          null,
          "mongodb.probe",
        );
        return { source: "mongodb", found, rows, latencyMs: performance.now() - startedAt };
      } catch (error) {
        throw asDvError(error, `mongodb.probe[${entity}]`);
      }
    },

    async health(): Promise<WrapperHealth> {
      const startedAt = performance.now();
      try {
        const client = await getClient();
        await client.db(defaultDatabase).admin().ping();
        return { ok: true, latencyMs: performance.now() - startedAt };
      } catch (error) {
        return {
          ok: false,
          latencyMs: performance.now() - startedAt,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async close(): Promise<void> {
      const pending = clientPromise;
      clientPromise = null;
      if (!pending) return;
      try {
        const client = await pending;
        await client.close();
      } catch {
        // koneksi yang gagal dibuka tidak perlu ditutup lagi
      }
    },
  };

  return wrapper;
}
