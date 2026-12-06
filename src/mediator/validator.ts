// =============================================================================
// dv-middleware — Validator AST kueri terunifikasi
//
// Tanggung jawab:
//   - `toPredicates(where)`: sugar `{field: value}` (eq) & `{field: {op: value}}`,
//     plus dukungan `and`/`or`/`not` bila muncul pada `where`.
//   - `validateUnifiedQuery(query, catalog, maxLimit?)`: validasi entitas,
//     atribut, join `on` ("a.x = b.y"), select, aggregate/groupBy, orderBy,
//     limit/offset terhadap katalog GAV.
//   - `validateQueryRequest(req, catalog, scenarios)`: resolusi strategi +
//     skenario (native/etl wajib scenario baca; mediator boleh `unified`).
//   - `deriveFieldTypes(query, catalog)`: tipe field hasil (urutan select).
// Semua pelanggaran kontrak dilempar sebagai `DvError` (400/404) dengan pesan jelas.
// =============================================================================

import { splitAttribute } from "../catalog/loader.ts";
import type { CatalogLoader } from "../contracts/modules.ts";
import { invalidRequest, notFound } from "../contracts/modules.ts";
import type {
  CatalogAttribute, DataType, JsonValue, Predicate, PredicateOp, QueryRequest,
  ReadScenario, Scenario, Strategy, UnifiedAggregate, UnifiedQuery,
} from "../contracts/types.ts";
import { AGGREGATE_FNS, PREDICATE_OPS, STRATEGIES } from "../contracts/types.ts";

const DEFAULT_MAX_LIMIT = 100_000;

// ------------------------------------------------------------------- helpers

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPredicateOp(value: string): value is PredicateOp {
  return (PREDICATE_OPS as readonly string[]).includes(value);
}

const ATTRIBUTE_RE = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

/** Format `on` join: satu pasangan ekuivalensi `entity.attribute = entity.attribute`. */
export function parseJoinOn(on: string): { left: string; right: string } {
  if (typeof on !== "string") throw invalidRequest('join "on" harus string berformat "a.x = b.y"');
  const parts = on.split("=");
  if (parts.length !== 2) throw invalidRequest(`join "on" harus tepat satu pasangan ekuivalensi "a.x = b.y", dapat: "${on}"`);
  const left = parts[0]!.trim();
  const right = parts[1]!.trim();
  if (!ATTRIBUTE_RE.test(left) || !ATTRIBUTE_RE.test(right)) {
    throw invalidRequest(`join "on" harus berformat "entity.attribute = entity.attribute", dapat: "${on}"`);
  }
  return { left, right };
}

function splitField(field: string, label: string): { entity: string; attribute: string } {
  if (typeof field !== "string" || field.length === 0) {
    throw invalidRequest(`${label}: atribut global harus string tidak kosong`);
  }
  try {
    return splitAttribute(field);
  } catch {
    throw invalidRequest(`${label}: atribut "${field}" harus berformat "entity.attribute"`);
  }
}

function attributeOf(catalog: CatalogLoader, field: string, label = "atribut"): CatalogAttribute {
  const { entity, attribute } = splitField(field, label);
  const entityDef = catalog.catalog.entities[entity];
  if (!entityDef) throw invalidRequest(`${label}: entitas "${entity}" tidak ada di katalog`);
  const def = entityDef.attributes[attribute];
  if (!def) throw invalidRequest(`${label}: atribut "${field}" tidak ada di katalog`);
  return def;
}

function typeOfAttribute(catalog: CatalogLoader, field: string): DataType {
  return attributeOf(catalog, field).type;
}

function attributeEntity(catalog: CatalogLoader, field: string): string {
  return splitField(field, "atribut").entity;
}

function ensureEntity(catalog: CatalogLoader, entity: string, label: string): void {
  if (typeof entity !== "string" || entity.length === 0) throw invalidRequest(`${label}: nama entitas harus string tidak kosong`);
  if (!catalog.catalog.entities[entity]) throw invalidRequest(`${label}: entitas "${entity}" tidak ada di katalog`);
}

/** Batas limit efektif: override argumen, lalu maxLimit katalog terkecil, fallback 100000. */
export function resolveMaxLimit(catalog: CatalogLoader, override?: number): number {
  if (override !== undefined) {
    if (!Number.isInteger(override) || override < 1) throw invalidRequest(`maxLimit tidak valid: ${override}`);
    return override;
  }
  const limits = Object.values(catalog.catalog.capabilities ?? {})
    .map((cap) => cap.maxLimit)
    .filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0);
  return limits.length > 0 ? Math.min(...limits) : DEFAULT_MAX_LIMIT;
}

// --------------------------------------------------------------- toPredicates

/**
 * Normalisasi `where` menjadi daftar `Predicate`.
 * - `{field: value}` → `eq`
 * - `{field: {gt: 1, lte: 5}}` → satu predikat per operator (urutan kunci)
 * - `{and: [...]}`, `{or: [...]}`, `{not: {...}}` (bila muncul) → predikat komposit
 * Urutan property JSON dipertahankan agar rencana deterministik.
 */
export function toPredicates(where?: UnifiedQuery["where"]): Predicate[] {
  if (where === undefined || where === null) return [];
  if (!isPlainObject(where)) throw invalidRequest("where harus berupa object {field: value}");
  return whereToPredicates(where);
}

function whereToPredicates(where: Record<string, unknown>): Predicate[] {
  const out: Predicate[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (key === "and" || key === "or") {
      if (!Array.isArray(value)) throw invalidRequest(`where.${key} harus berupa array predikat`);
      if (value.length === 0) throw invalidRequest(`where.${key} tidak boleh kosong`);
      const args = value.map((node, index) => predicateNode(node, `where.${key}[${index}]`));
      out.push({ op: key, args });
      continue;
    }
    if (key === "not") {
      out.push({ op: "not", arg: predicateNode(value, "where.not") });
      continue;
    }
    out.push(...fieldPredicates(key, value));
  }
  return out;
}

function predicateNode(value: unknown, context: string): Predicate {
  if (!isPlainObject(value)) throw invalidRequest(`${context} harus berupa object predikat`);
  const list = whereToPredicates(value);
  if (list.length === 0) throw invalidRequest(`${context} tidak berisi predikat`);
  if (list.length === 1) return list[0]!;
  return { op: "and", args: list };
}

function fieldPredicates(field: string, value: unknown): Predicate[] {
  if (typeof field !== "string" || field.length === 0) throw invalidRequest("where: nama atribut tidak boleh kosong");
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((key) => isPredicateOp(key))) {
      const predicates: Predicate[] = [];
      for (const [op, opValue] of Object.entries(value)) {
        const operator = op as PredicateOp;
        if (operator === "is_null" || operator === "is_not_null") {
          predicates.push({ op: operator, field });
        } else {
          predicates.push({ op: operator, field, value: opValue as JsonValue });
        }
      }
      return predicates;
    }
  }
  return [{ op: "eq", field, value: value as JsonValue }];
}

function walkPredicates(predicate: Predicate, visit: (leaf: Exclude<Predicate, { op: "and" | "or" | "not" }>) => void): void {
  switch (predicate.op) {
    case "and":
    case "or":
      for (const arg of predicate.args) walkPredicates(arg, visit);
      return;
    case "not":
      walkPredicates(predicate.arg, visit);
      return;
    default:
      visit(predicate);
  }
}

// --------------------------------------------------------- validasi nilai op

function assertEqualityValue(field: string, type: DataType, value: unknown, op: PredicateOp): void {
  if (value === null || value === undefined) return;
  switch (type) {
    case "int":
    case "bigint":
    case "decimal": {
      if (typeof value === "number" && Number.isFinite(value)) return;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return;
      throw invalidRequest(`Nilai operator ${op} untuk "${field}" (${type}) harus numerik, dapat: ${JSON.stringify(value)}`);
    }
    case "string": {
      if (typeof value === "string") return;
      throw invalidRequest(`Nilai operator ${op} untuk "${field}" (string) harus string, dapat: ${JSON.stringify(value)}`);
    }
    case "date":
    case "timestamp": {
      if (typeof value === "string" || value instanceof Date) return;
      throw invalidRequest(`Nilai operator ${op} untuk "${field}" (${type}) harus string tanggal, dapat: ${JSON.stringify(value)}`);
    }
    case "boolean": {
      if (typeof value === "boolean") return;
      throw invalidRequest(`Nilai operator ${op} untuk "${field}" (boolean) harus boolean, dapat: ${JSON.stringify(value)}`);
    }
    case "json":
      return;
    default:
      return;
  }
}

function assertOrderedValue(field: string, type: DataType, value: unknown, op: PredicateOp): void {
  if (value === null || value === undefined) {
    throw invalidRequest(`Operator ${op} untuk "${field}" membutuhkan nilai pembanding`);
  }
  switch (type) {
    case "int":
    case "bigint":
    case "decimal": {
      if (typeof value === "number" && Number.isFinite(value)) return;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return;
      throw invalidRequest(`Nilai operator ${op} untuk "${field}" (${type}) harus numerik, dapat: ${JSON.stringify(value)}`);
    }
    case "string":
    case "date":
    case "timestamp": {
      if (typeof value === "string") return;
      throw invalidRequest(`Nilai operator ${op} untuk "${field}" (${type}) harus string, dapat: ${JSON.stringify(value)}`);
    }
    default:
      throw invalidRequest(`Operator ${op} tidak didukung untuk "${field}" bertipe ${type}`);
  }
}

function validatePredicates(catalog: CatalogLoader, predicates: Predicate[], entityNames: string[]): void {
  for (const predicate of predicates) {
    walkPredicates(predicate, (leaf) => {
      const entity = attributeEntity(catalog, leaf.field);
      attributeOf(catalog, leaf.field, "predikat");
      if (!entityNames.includes(entity)) {
        throw invalidRequest(`Predikat menyebut entitas "${entity}" yang tidak ada di kueri (from/join)`);
      }
      const type = typeOfAttribute(catalog, leaf.field);
      const field = leaf.field;
      switch (leaf.op) {
        case "is_null":
        case "is_not_null":
          return;
        case "in":
        case "not_in": {
          const value = (leaf as { value?: JsonValue }).value;
          if (!Array.isArray(value)) {
            throw invalidRequest(`Operator ${leaf.op} untuk "${field}" membutuhkan array nilai`);
          }
          for (const item of value) assertEqualityValue(field, type, item, leaf.op);
          return;
        }
        case "like": {
          if (type !== "string") throw invalidRequest(`Operator like hanya untuk atribut string, "${field}" bertipe ${type}`);
          if (typeof (leaf as { value?: JsonValue }).value !== "string") {
            throw invalidRequest(`Operator like untuk "${field}" membutuhkan nilai string`);
          }
          return;
        }
        case "gt":
        case "gte":
        case "lt":
        case "lte":
          assertOrderedValue(field, type, (leaf as { value?: JsonValue }).value, leaf.op);
          return;
        case "eq":
        case "ne":
        default:
          assertEqualityValue(field, type, (leaf as { value?: JsonValue }).value, leaf.op);
          return;
      }
    });
  }
}

// -------------------------------------------------------- validasi AST utama

/** Validasi penuh `UnifiedQuery` terhadap katalog. Melempar DvError INVALID_REQUEST 400. */
export function validateUnifiedQuery(query: UnifiedQuery, catalog: CatalogLoader, maxLimit?: number): void {
  const limitCap = resolveMaxLimit(catalog, maxLimit);
  if (!isPlainObject(query)) throw invalidRequest("UnifiedQuery harus berupa object");

  // ---- from + join
  const from = (query as { from?: unknown }).from;
  if (typeof from !== "string" || from.length === 0) throw invalidRequest("UnifiedQuery.from wajib string tidak kosong");
  ensureEntity(catalog, from, "from");
  const entityNames: string[] = [from];
  const known = new Set<string>([from]);

  const joins = query.join ?? [];
  if (!Array.isArray(joins)) throw invalidRequest("join harus berupa array");
  joins.forEach((join, index) => {
    if (!isPlainObject(join)) throw invalidRequest(`join[${index}] harus berupa object`);
    const entity = join.entity as unknown;
    ensureEntity(catalog, entity as string, `join[${index}].entity`);
    const joinEntity = entity as string;
    if (known.has(joinEntity)) throw invalidRequest(`Entitas join ganda: "${joinEntity}"`);
    const on = join.on as unknown;
    if (typeof on !== "string" || on.trim().length === 0) throw invalidRequest(`join[${index}].on wajib berformat "a.x = b.y"`);
    const pair = parseJoinOn(on);
    const leftEntity = attributeEntity(catalog, pair.left);
    const rightEntity = attributeEntity(catalog, pair.right);
    attributeOf(catalog, pair.left, `join[${index}].on`);
    attributeOf(catalog, pair.right, `join[${index}].on`);
    if (leftEntity === rightEntity) {
      throw invalidRequest(`join[${index}].on "${on}" harus menghubungkan dua entitas berbeda`);
    }
    let existingEntity: string;
    if (rightEntity === joinEntity) existingEntity = leftEntity;
    else if (leftEntity === joinEntity) existingEntity = rightEntity;
    else throw invalidRequest(`join[${index}].on "${on}" harus memuat atribut entitas "${joinEntity}"`);
    if (!known.has(existingEntity)) {
      throw invalidRequest(`join[${index}].on "${on}" merujuk entitas "${existingEntity}" yang belum di-join sebelumnya`);
    }
    const leftType = typeOfAttribute(catalog, pair.left);
    const rightType = typeOfAttribute(catalog, pair.right);
    if (leftType !== rightType) {
      throw invalidRequest(`Join "${on}" tidak valid: tipe ${pair.left} (${leftType}) ≠ ${pair.right} (${rightType})`);
    }
    const joinType = join.type as unknown;
    if (joinType !== undefined && joinType !== "inner" && joinType !== "left") {
      throw invalidRequest(`join[${index}].type harus "inner"|"left"`);
    }
    known.add(joinEntity);
    entityNames.push(joinEntity);
  });

  // ---- aggregate & groupBy
  const aggregates = query.aggregate ?? [];
  if (!Array.isArray(aggregates)) throw invalidRequest("aggregate harus berupa array");
  const aliasMap = new Map<string, UnifiedAggregate>();
  aggregates.forEach((aggregate, index) => {
    if (!isPlainObject(aggregate)) throw invalidRequest(`aggregate[${index}] harus berupa object`);
    const fn = aggregate.fn as unknown;
    if (typeof fn !== "string" || !(AGGREGATE_FNS as readonly string[]).includes(fn)) {
      throw invalidRequest(`aggregate[${index}].fn tidak valid: ${String(fn)}`);
    }
    const alias = aggregate.as as unknown;
    if (typeof alias !== "string" || alias.length === 0) throw invalidRequest(`aggregate[${index}].as wajib string tidak kosong`);
    if (alias.includes(".")) throw invalidRequest(`aggregate[${index}].as "${alias}" tidak boleh berformat entity.attribute`);
    if (aliasMap.has(alias)) throw invalidRequest(`Alias agregat ganda: "${alias}"`);
    const field = aggregate.field as unknown;
    const needsField = fn === "sum" || fn === "avg" || fn === "min" || fn === "max";
    if (field === undefined || field === null) {
      if (needsField) throw invalidRequest(`aggregate[${index}] (${String(fn)}) membutuhkan field`);
    } else {
      if (typeof field !== "string" || field.length === 0) throw invalidRequest(`aggregate[${index}].field harus string`);
      const entity = attributeEntity(catalog, field);
      attributeOf(catalog, field, `aggregate[${index}].field`);
      if (!entityNames.includes(entity)) {
        throw invalidRequest(`aggregate[${index}].field "${field}" menyebut entitas "${entity}" yang tidak ada di kueri`);
      }
    }
    aliasMap.set(alias, aggregate as unknown as UnifiedAggregate);
  });

  const groupBy = query.groupBy ?? [];
  if (!Array.isArray(groupBy)) throw invalidRequest("groupBy harus berupa array");
  if (groupBy.length > 0 && aggregates.length === 0) {
    throw invalidRequest("groupBy hanya boleh dipakai bila aggregate didefinisikan");
  }
  if (aggregates.length > 0 && groupBy.length === 0) {
    throw invalidRequest("aggregate membutuhkan groupBy tidak kosong");
  }
  const groupBySet = new Set<string>();
  groupBy.forEach((field, index) => {
    if (typeof field !== "string" || field.length === 0) throw invalidRequest(`groupBy[${index}] harus string tidak kosong`);
    if (groupBySet.has(field)) throw invalidRequest(`groupBy ganda: "${field}"`);
    if (aliasMap.has(field)) throw invalidRequest(`groupBy[${index}] tidak boleh alias agregat: "${field}"`);
    const entity = attributeEntity(catalog, field);
    attributeOf(catalog, field, `groupBy[${index}]`);
    if (!entityNames.includes(entity)) {
      throw invalidRequest(`groupBy[${index}] "${field}" menyebut entitas "${entity}" yang tidak ada di kueri`);
    }
    groupBySet.add(field);
  });

  // ---- select
  const select = query.select as unknown;
  if (!Array.isArray(select) || select.length === 0) throw invalidRequest("select wajib berupa array tidak kosong");
  const seenSelect = new Set<string>();
  select.forEach((field, index) => {
    if (typeof field !== "string" || field.length === 0) throw invalidRequest(`select[${index}] harus string tidak kosong`);
    if (seenSelect.has(field)) throw invalidRequest(`select ganda: "${field}"`);
    seenSelect.add(field);
    if (aliasMap.has(field)) return;
    const entity = attributeEntity(catalog, field);
    attributeOf(catalog, field, `select[${index}]`);
    if (!entityNames.includes(entity)) {
      throw invalidRequest(`select[${index}] "${field}" menyebut entitas "${entity}" yang tidak ada di kueri (from/join)`);
    }
    if (aggregates.length > 0 && !groupBySet.has(field)) {
      throw invalidRequest(`select[${index}] "${field}" harus atribut groupBy atau alias agregat (kueri beragregasi)`);
    }
  });

  // ---- where
  const predicates = toPredicates(query.where);
  validatePredicates(catalog, predicates, entityNames);

  // ---- orderBy
  const orderBy = query.orderBy ?? [];
  if (!Array.isArray(orderBy)) throw invalidRequest("orderBy harus berupa array");
  orderBy.forEach((order, index) => {
    if (!isPlainObject(order)) throw invalidRequest(`orderBy[${index}] harus berupa object`);
    const field = order.field as unknown;
    if (typeof field !== "string" || field.length === 0) throw invalidRequest(`orderBy[${index}].field wajib string tidak kosong`);
    const direction = order.direction as unknown;
    if (direction !== "asc" && direction !== "desc") throw invalidRequest(`orderBy[${index}].direction harus "asc"|"desc"`);
    if (aliasMap.has(field)) return;
    const entity = attributeEntity(catalog, field);
    attributeOf(catalog, field, `orderBy[${index}]`);
    if (!entityNames.includes(entity)) {
      throw invalidRequest(`orderBy[${index}] "${field}" menyebut entitas "${entity}" yang tidak ada di kueri`);
    }
    if (aggregates.length > 0 && !groupBySet.has(field)) {
      throw invalidRequest(`orderBy[${index}] "${field}" harus atribut groupBy atau alias agregat (kueri beragregasi)`);
    }
  });

  // ---- limit & offset
  const limit = query.limit;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      throw invalidRequest(`limit harus integer 1..${limitCap}, dapat: ${String(limit)}`);
    }
    if (limit > limitCap) throw invalidRequest(`limit ${limit} melebihi batas maksimum ${limitCap}`);
  }
  const offset = query.offset;
  if (offset !== undefined) {
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
      throw invalidRequest(`offset harus integer >= 0, dapat: ${String(offset)}`);
    }
  }
}

// ------------------------------------------------------- derivasi fieldTypes

function aggregateFieldType(aggregate: UnifiedAggregate, catalog: CatalogLoader): DataType {
  switch (aggregate.fn) {
    case "count":
      return "int";
    case "sum":
    case "avg":
      return "decimal";
    case "min":
    case "max":
      return aggregate.field ? typeOfAttribute(catalog, aggregate.field) : "decimal";
    default:
      return "decimal";
  }
}

/**
 * Tipe field hasil sesuai urutan `select`:
 * atribut → tipe katalog; alias agregat → sum/avg decimal, count int, min/max tipe field.
 */
export function deriveFieldTypes(query: UnifiedQuery, catalog: CatalogLoader): Record<string, DataType> {
  const aliasMap = new Map<string, UnifiedAggregate>();
  for (const aggregate of query.aggregate ?? []) aliasMap.set(aggregate.as, aggregate);
  const fieldTypes: Record<string, DataType> = {};
  for (const field of query.select ?? []) {
    const aggregate = aliasMap.get(field);
    fieldTypes[field] = aggregate ? aggregateFieldType(aggregate, catalog) : typeOfAttribute(catalog, field);
  }
  return fieldTypes;
}

// ------------------------------------------------- validasi QueryRequest API

/**
 * Resolusi & validasi `QueryRequest`:
 *   - native/etl WAJIB `scenario` (400 bila tidak) dan skenario harus ada (404) &
 *     bertipe "read" (400);
 *   - strategi mediator memakai `req.unified`, fallback `scenario.unified`;
 *   - hasil selalu divalidasi penuh terhadap katalog.
 */
export function validateQueryRequest(
  req: QueryRequest,
  catalog: CatalogLoader,
  scenarios: Map<string, Scenario>,
): { query: UnifiedQuery; scenario?: Scenario } {
  if (!isPlainObject(req)) throw invalidRequest("QueryRequest harus berupa object");
  const rawStrategy = (req as { strategy?: unknown }).strategy;
  if (rawStrategy !== undefined && (typeof rawStrategy !== "string" || !(STRATEGIES as readonly string[]).includes(rawStrategy))) {
    throw invalidRequest(`strategy tidak valid: ${String(rawStrategy)}`);
  }
  const strategy: Strategy = (rawStrategy as Strategy | undefined) ?? "proposed";
  const needsScenario = strategy === "native" || strategy === "etl";

  const rawScenario = (req as { scenario?: unknown }).scenario;
  let scenario: Scenario | undefined;
  if (rawScenario !== undefined && rawScenario !== null) {
    if (typeof rawScenario !== "string" || rawScenario.trim().length === 0) {
      throw invalidRequest("scenario harus string tidak kosong");
    }
    const found = scenarios.get(rawScenario);
    if (!found) throw notFound(`Skenario "${rawScenario}" tidak ditemukan`);
    if (found.type !== "read") throw invalidRequest(`Skenario "${rawScenario}" bukan skenario baca (type "${found.type}")`);
    scenario = found;
  }

  if (needsScenario) {
    if (!scenario) throw invalidRequest(`Strategi "${strategy}" wajib menyertakan "scenario"`);
    const readScenario = scenario as ReadScenario;
    if (!isPlainObject(readScenario.unified)) throw invalidRequest(`Skenario "${readScenario.id}" tidak memiliki unified query`);
    const query = readScenario.unified;
    validateUnifiedQuery(query, catalog);
    return { query, scenario };
  }

  const rawUnified = (req as { unified?: unknown }).unified;
  let query: UnifiedQuery;
  if (rawUnified !== undefined && rawUnified !== null) {
    if (!isPlainObject(rawUnified)) throw invalidRequest("unified harus berupa object UnifiedQuery");
    query = rawUnified as unknown as UnifiedQuery;
  } else if (scenario) {
    const readScenario = scenario as ReadScenario;
    if (!isPlainObject(readScenario.unified)) throw invalidRequest(`Skenario "${readScenario.id}" tidak memiliki unified query`);
    query = readScenario.unified;
  } else {
    throw invalidRequest('Permintaan kueri mediator wajib menyertakan "unified" (atau "scenario" baca)');
  }
  validateUnifiedQuery(query, catalog);
  return scenario ? { query, scenario } : { query };
}
