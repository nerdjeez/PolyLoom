// =============================================================================
// dv-middleware — Helper SQL bersama untuk wrapper PostgreSQL & MySQL (Wave 1A)
//
// Bagian kontrak beku (docs/TAHAP_B_WAVE12_CONTRACT §4.1) — fungsi murni:
//   quoteIdent, buildScanSql, buildNativeSql, buildWriteSql,
//   buildBeforeImageSql, buildProbeSql, castByType
//
// Tambahan internal (dipakai postgres.ts/mysql.ts dan unit test, tidak dipakai
// modul lain): SqlDriver + createSqlWrapper — satu implementasi penuh antarmuka
// `Wrapper` yang diparameterisasi oleh driver (pg / mysql2). Semua translasi
// global-attribute -> kolom fisik selalu lewat katalog (tidak ada nama kolom
// hard-coded); nilai filter/selalu parameterized ($1.. untuk PG, ? untuk MySQL)
// sehingga tidak ada celah SQL injection dari nilai request.
//
// Konvensi penting:
//   - Nama atribut global = "entity.attribute" (lihat catalog/gav.catalog.json).
//   - Nama tabel: pakai source.schema bila ada; default PG "public", MySQL tanpa
//     schema (pool sudah diikat ke database dv_mysql).
//   - LIMIT/OFFSET di-inline sebagai integer tervalidasi (bukan parameter) agar
//     portabel di prepared statement MySQL; tidak ada input string di sana.
//   - Nilai hasil normalisasi mengikuti §5.1 kontrak: int/bigint/decimal ->
//     number, date -> "YYYY-MM-DD", timestamp -> ISO-8601 UTC.
// =============================================================================

import { splitAttribute } from "../catalog/loader.ts";
import type {
  CatalogLoader, Compensation, ExecContext, MetricsRegistry, SourceExecution, SourceResult,
  WriteResult, WriteStep, Wrapper, WrapperHealth,
} from "../contracts/modules.ts";
import { DvError, internal, invalidRequest, unavailable, unprocessable } from "../contracts/modules.ts";
import type {
  AggregateFn, CatalogAttribute, DataType, JsonValue, Predicate, ProbeResult, RowRecord,
  SqlSourceRef, SourceCapabilities,
} from "../contracts/types.ts";
import { rowBytes } from "../util/canonical.ts";

// =============================================================================
// §1 Tipe dasar & identifier
// =============================================================================

export type SqlFlavor = "postgres" | "mysql";

/** Batas panjang identifier agar tidak ada payload aneh yang lolos ke SQL. */
const MAX_IDENT_LENGTH = 256;
/** Literal LIMIT maksimum MySQL untuk OFFSET tanpa LIMIT (8 byte unsigned max). */
const MYSQL_MAX_LIMIT_LITERAL = "18446744073709551615";

/**
 * Quote identifier mentah (nama tabel/kolom/alias) sesuai dialek.
 * Karakter kutip di-escape ("" di PG, `` di MySQL); karakter kontrol ditolak.
 * Alias proyeksi memakai nama global apa adanya (mis. `customer.customer_id`).
 */
export function quoteIdent(flavor: SqlFlavor, ident: string): string {
  if (typeof ident !== "string" || ident.length === 0) {
    throw invalidRequest("Identifier SQL kosong/tidak valid", { ident: String(ident) });
  }
  if (ident.length > MAX_IDENT_LENGTH) {
    throw invalidRequest(`Identifier SQL terlalu panjang (${ident.length} > ${MAX_IDENT_LENGTH})`);
  }
  if (/[\u0000-\u001f\u007f]/.test(ident)) {
    throw invalidRequest("Identifier SQL mengandung karakter kontrol", { ident });
  }
  if (flavor === "postgres") return `"${ident.replaceAll('"', '""')}"`;
  return `\`${ident.replaceAll("`", "``")}\``;
}

interface TableRef {
  schema?: string;
  table: string;
}

interface SqlColumn extends TableRef {
  /** Nama atribut global "entity.attribute" (label proyeksi). */
  attr: string;
  entity: string;
  type: DataType;
  column: string;
}

interface WriteBinding extends TableRef {
  attr: string;
  entity: string;
  type: DataType;
  column: string;
  value: unknown;
}

// =============================================================================
// §2 Resolusi katalog (atribut global -> tabel/kolom fisik)
// =============================================================================

function entityDef(entity: string, catalog: CatalogLoader) {
  const def = catalog.catalog.entities[entity];
  if (!def) throw invalidRequest(`Entitas "${entity}" tidak ada di katalog`, { entity });
  return def;
}

function attrDef(entity: string, attribute: string, catalog: CatalogLoader): CatalogAttribute {
  const def = entityDef(entity, catalog).attributes[attribute];
  if (!def) throw invalidRequest(`Atribut "${entity}.${attribute}" tidak ada di katalog`, { entity, attribute });
  return def;
}

function sqlRefOf(attribute: CatalogAttribute, flavor: SqlFlavor): SqlSourceRef | null {
  const ref = attribute.sources.find((source): source is SqlSourceRef => source.source === flavor);
  return ref ?? null;
}

/** Resolusi satu atribut global ke kolom fisik di sumber SQL ini. */
function resolveAttrColumn(flavor: SqlFlavor, globalAttr: string, catalog: CatalogLoader): SqlColumn {
  if (typeof globalAttr !== "string" || globalAttr.length === 0) {
    throw invalidRequest("Atribut global harus berupa string tidak kosong");
  }
  const { entity, attribute } = splitAttribute(globalAttr);
  const def = attrDef(entity, attribute, catalog);
  const ref = sqlRefOf(def, flavor);
  if (!ref) {
    throw unprocessable(`Atribut ${globalAttr} tidak tersedia di sumber ${flavor}`, {
      attribute: globalAttr,
      source: flavor,
    });
  }
  return { attr: globalAttr, entity, type: def.type, schema: ref.schema, table: ref.table, column: ref.column };
}

/** Semua atribut entitas yang dimiliki sumber SQL ini (urutan deklarasi katalog). */
function entityColumns(flavor: SqlFlavor, entity: string, catalog: CatalogLoader): SqlColumn[] {
  const def = entityDef(entity, catalog);
  const columns: SqlColumn[] = [];
  for (const [attribute, attr] of Object.entries(def.attributes)) {
    const ref = sqlRefOf(attr, flavor);
    if (!ref) continue;
    columns.push({ attr: `${entity}.${attribute}`, entity, type: attr.type, schema: ref.schema, table: ref.table, column: ref.column });
  }
  return columns;
}

// ---------------------------------------------------------------- tabel fisik
function tableIdentity(flavor: SqlFlavor, ref: TableRef): string {
  const schema = flavor === "postgres" ? (ref.schema ?? "public") : (ref.schema ?? "");
  return `${schema}\u0000${ref.table}`;
}

function tableSql(flavor: SqlFlavor, ref: TableRef): string {
  const schema = flavor === "postgres" ? (ref.schema ?? "public") : ref.schema;
  return schema ? `${quoteIdent(flavor, schema)}.${quoteIdent(flavor, ref.table)}` : quoteIdent(flavor, ref.table);
}

/** Pastikan semua referensi menunjuk satu tabel; else 422 (no implicit join). */
function singleTable(flavor: SqlFlavor, refs: TableRef[], context: string): TableRef {
  const first = refs[0];
  if (!first) throw invalidRequest(`${context}: tidak ada atribut untuk menentukan tabel`);
  const identity = tableIdentity(flavor, first);
  for (const ref of refs) {
    if (tableIdentity(flavor, ref) !== identity) {
      throw unprocessable(`${context}: rencana menyentuh lebih dari satu tabel (${first.table} vs ${ref.table})`, {
        first: first.table,
        other: ref.table,
      });
    }
  }
  return first;
}

// =============================================================================
// §3 Normalisasi nilai & cast (§5.1 kontrak)
// =============================================================================

function pad2(value: number): string {
  return `${value}`.padStart(2, "0");
}

/** "YYYY-MM-DD" dari komponen waktu lokal Date (memulihkan nilai DATE driver). */
function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function isLocalMidnight(date: Date): boolean {
  return date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0 && date.getMilliseconds() === 0;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isNumericString(value: string): boolean {
  return /^[+-]?(?:\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value.trim());
}

/**
 * Normalisasi nilai mentah driver SQL -> bentuk kanonik-friendly sesuai
 * DataType katalog (§5.1): int/bigint/decimal -> number, date -> YYYY-MM-DD,
 * timestamp -> ISO-8601 UTC, boolean -> boolean, json -> JSON terparse.
 * Nilai null/undefined tetap null.
 */
export function castByType(value: unknown, type: DataType): JsonValue {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "int":
    case "bigint": {
      const numeric = toFiniteNumber(value);
      return numeric === null ? null : Math.trunc(numeric);
    }
    case "decimal": {
      return toFiniteNumber(value);
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      if (typeof value === "bigint") return value !== 0n;
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["true", "t", "1", "yes", "y", "on"].includes(normalized)) return true;
        if (["false", "f", "0", "no", "n", "off"].includes(normalized)) return false;
        return normalized.length > 0;
      }
      return Boolean(value);
    }
    case "date": {
      if (value instanceof Date) return formatLocalDate(value);
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "") return null;
        if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString().slice(0, 10);
      }
      if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString().slice(0, 10);
      return String(value);
    }
    case "timestamp": {
      if (value instanceof Date) return value.toISOString();
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "") return null;
        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString();
      }
      if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
      return String(value);
    }
    case "json": {
      if (typeof value === "string") {
        try {
          return JSON.parse(value) as JsonValue;
        } catch {
          return value;
        }
      }
      if (typeof value === "number") return Number.isFinite(value) ? value : null;
      if (typeof value === "boolean") return value;
      if (Array.isArray(value) || typeof value === "object") return value as JsonValue;
      return String(value);
    }
    case "string":
    default: {
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
      if (value instanceof Date) return value.toISOString();
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
  }
}

/**
 * Nilai driver untuk dieksekusi native (executeNative) — tanpa tipe katalog:
 * Date (timestamp) -> ISO-8601 UTC, DATE (tengah malam lokal) -> YYYY-MM-DD,
 * bigint -> number, string numerik -> number (agar merge/sort native bekerja),
 * jsonb/object dibiarkan. Ini sengaja generik karena NativeStep tidak membawa
 * informasi tipe (outputMap diterapkan runner bench setelah wrapper).
 */
function normalizeNativeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return isLocalMidnight(value) ? formatLocalDate(value) : value.toISOString();
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    if (value.trim() !== "" && isNumericString(value)) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return numeric;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => normalizeNativeValue(entry));
  return value;
}

// =============================================================================
// §4 Parameterized predicate -> WHERE
// =============================================================================

type ParamSink = (value: unknown, type: DataType, label: string) => string;

/** Cast nilai parameter eksplisit sesuai tipe atribut (tetap parameterized). */
function castParamValue(value: unknown, type: DataType, label: string): unknown {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "int":
    case "bigint": {
      const numeric = toFiniteNumber(value);
      if (numeric === null) {
        throw invalidRequest(`${label} bukan angka valid untuk tipe ${type}`, { value: jsonPreview(value) });
      }
      return Math.trunc(numeric);
    }
    case "decimal": {
      const numeric = toFiniteNumber(value);
      if (numeric === null) {
        throw invalidRequest(`${label} bukan angka valid untuk tipe decimal`, { value: jsonPreview(value) });
      }
      return numeric;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      if (typeof value === "bigint") return value !== 0n;
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["true", "t", "1", "yes", "y", "on"].includes(normalized)) return true;
        if (["false", "f", "0", "no", "n", "off"].includes(normalized)) return false;
      }
      throw invalidRequest(`${label} bukan boolean valid`, { value: jsonPreview(value) });
    }
    case "date": {
      if (value instanceof Date) return formatLocalDate(value);
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
        const parsed = new Date(trimmed);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
      }
      if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString().slice(0, 10);
      throw invalidRequest(`${label} bukan tanggal valid`, { value: jsonPreview(value) });
    }
    case "timestamp": {
      if (value instanceof Date) return value.toISOString();
      if (typeof value === "string") {
        const trimmed = value.trim();
        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString();
      }
      if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
      throw invalidRequest(`${label} bukan timestamp valid`, { value: jsonPreview(value) });
    }
    case "json": {
      return typeof value === "string" ? value : JSON.stringify(value);
    }
    case "string":
    default: {
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
      throw invalidRequest(`${label} tidak dapat dipakai sebagai string`, { value: jsonPreview(value) });
    }
  }
}

function jsonPreview(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

interface PredicateNode {
  op: string;
  field?: unknown;
  value?: unknown;
  args?: Predicate[];
  arg?: Predicate;
}

function requirePredicateValue(node: PredicateNode): unknown {
  if (node.value === undefined) {
    throw invalidRequest(`Predikat ${node.op} pada "${String(node.field)}" membutuhkan value`);
  }
  return node.value;
}

function predicateSql(flavor: SqlFlavor, predicate: Predicate, catalog: CatalogLoader, params: ParamSink): string {
  if (!predicate || typeof predicate !== "object") throw invalidRequest("Predikat tidak valid (bukan object)");
  const node = predicate as unknown as PredicateNode;
  if (node.op === "and" || node.op === "or") {
    const args = node.args;
    if (!Array.isArray(args) || args.length === 0) return node.op === "and" ? "1 = 1" : "1 = 0";
    const joiner = node.op === "and" ? " AND " : " OR ";
    const parts = args.map((arg) => predicateSql(flavor, arg, catalog, params));
    return `(${parts.join(joiner)})`;
  }
  if (node.op === "not") {
    if (!node.arg || typeof node.arg !== "object") throw invalidRequest("Predikat not membutuhkan arg");
    return `(NOT ${predicateSql(flavor, node.arg, catalog, params)})`;
  }
  if (typeof node.field !== "string") throw invalidRequest("Predikat field wajib berupa string entity.attribute");
  const column = resolveAttrColumn(flavor, node.field, catalog);
  const colSql = quoteIdent(flavor, column.column);
  switch (node.op) {
    case "eq": {
      const value = node.value;
      if (value === null || value === undefined) return `${colSql} IS NULL`;
      return `${colSql} = ${params(value, column.type, `predikat ${node.field}`)}`;
    }
    case "ne": {
      const value = node.value;
      if (value === null || value === undefined) return `${colSql} IS NOT NULL`;
      return `${colSql} <> ${params(value, column.type, `predikat ${node.field}`)}`;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const operator = node.op === "gt" ? ">" : node.op === "gte" ? ">=" : node.op === "lt" ? "<" : "<=";
      const value = requirePredicateValue(node);
      return `${colSql} ${operator} ${params(value, column.type, `predikat ${node.field}`)}`;
    }
    case "in":
    case "not_in": {
      const value = node.value;
      if (!Array.isArray(value)) {
        throw invalidRequest(`Predikat ${node.op} pada "${node.field}" membutuhkan array value`);
      }
      if (value.length === 0) return node.op === "in" ? "1 = 0" : "1 = 1";
      const placeholders = value.map((entry) => params(entry, column.type, `predikat ${node.field}`));
      return `${colSql} ${node.op === "in" ? "IN" : "NOT IN"} (${placeholders.join(", ")})`;
    }
    case "like": {
      const value = requirePredicateValue(node);
      return `${colSql} LIKE ${params(value, "string", `predikat ${node.field}`)}`;
    }
    case "is_null":
      return `${colSql} IS NULL`;
    case "is_not_null":
      return `${colSql} IS NOT NULL`;
    default:
      throw invalidRequest(`Operator predikat tidak didukung: "${node.op}"`, { op: node.op });
  }
}

// =============================================================================
// §5 Translasi scan/aggregate -> SELECT
// =============================================================================

interface Projection {
  expr: string;
  out: string;
}

function makeParamSink(flavor: SqlFlavor, params: unknown[]): ParamSink {
  return (value, type, label) => {
    params.push(castParamValue(value, type, label));
    return flavor === "postgres" ? `$${params.length}` : "?";
  };
}

function directionSql(direction: unknown): "ASC" | "DESC" {
  if (direction === "asc") return "ASC";
  if (direction === "desc") return "DESC";
  throw invalidRequest(`Arah orderBy tidak valid: "${String(direction)}" (asc|desc)`);
}

function assertLimitValue(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidRequest(`${name} harus integer >= 0`, { value: jsonPreview(value) });
  }
  return value;
}

function limitOffsetSql(flavor: SqlFlavor, limit: unknown, offset: unknown): string {
  const parsedLimit = assertLimitValue(limit, "limit");
  const parsedOffset = assertLimitValue(offset, "offset");
  let sql = "";
  if (parsedLimit !== undefined) sql += ` LIMIT ${parsedLimit}`;
  if (parsedOffset !== undefined) {
    if (flavor === "mysql" && parsedLimit === undefined) {
      sql += ` LIMIT ${MYSQL_MAX_LIMIT_LITERAL} OFFSET ${parsedOffset}`;
    } else {
      sql += ` OFFSET ${parsedOffset}`;
    }
  }
  return sql;
}

interface ResolvedAggregate {
  expr: string;
  out: string;
  columns: SqlColumn[];
}

function resolveAggregate(
  flavor: SqlFlavor,
  aggregate: { fn: AggregateFn; field?: string; as: string },
  catalog: CatalogLoader,
): ResolvedAggregate {
  if (!aggregate || typeof aggregate !== "object") throw invalidRequest("Agregat tidak valid");
  const out = aggregate.as;
  if (typeof out !== "string" || out.length === 0) throw invalidRequest("Agregat wajib memiliki alias `as`");
  const fn = aggregate.fn;
  const columns: SqlColumn[] = [];
  if (fn === "count") {
    if (!aggregate.field) return { expr: "COUNT(*)", out, columns };
    const column = resolveAttrColumn(flavor, aggregate.field, catalog);
    columns.push(column);
    return { expr: `COUNT(${quoteIdent(flavor, column.column)})`, out, columns };
  }
  if (fn !== "sum" && fn !== "avg" && fn !== "min" && fn !== "max") {
    throw invalidRequest(`Fungsi agregat tidak didukung: "${String(fn)}"`, { fn: String(fn) });
  }
  if (!aggregate.field) throw invalidRequest(`Agregat ${fn} wajib memiliki field`);
  const column = resolveAttrColumn(flavor, aggregate.field, catalog);
  columns.push(column);
  return { expr: `${fn.toUpperCase()}(${quoteIdent(flavor, column.column)})`, out, columns };
}

function aggregateResultType(
  aggregate: { fn: AggregateFn; field?: string },
  catalog: CatalogLoader,
): DataType {
  switch (aggregate.fn) {
    case "count":
      return "int";
    case "sum":
    case "avg":
      return "decimal";
    case "min":
    case "max":
      return aggregate.field ? catalog.typeOf(aggregate.field) : "decimal";
    default:
      return "decimal";
  }
}

/**
 * SQL scan untuk SourceExecution:
 *   SELECT <plan.select -> kolom native AS nama global> FROM <tabel>
 *   WHERE <plan.filters parameterized> [GROUP BY] [ORDER BY] [LIMIT/OFFSET]
 * kind "aggregate" (+plan.aggregate) menghasilkan SELECT groupBy + agregat.
 * kind "lookup" dan pushdown join satu-sumber belum didukung -> DvError.
 */
export function buildScanSql(
  flavor: SqlFlavor,
  plan: unknown,
  catalog: CatalogLoader,
): { sql: string; params: unknown[] } {
  if (!plan || typeof plan !== "object") throw invalidRequest("SourceExecution tidak valid");
  const execution = plan as SourceExecution;
  assertFlavorSource(flavor, execution.source, "buildScanSql");
  if (execution.kind === "lookup") {
    throw unprocessable(`Wrapper ${flavor} tidak mendukung kind "lookup"`, { source: flavor });
  }
  if (execution.kind !== "scan" && execution.kind !== "aggregate") {
    throw invalidRequest(`Kind SourceExecution tidak valid: "${String(execution.kind)}"`);
  }
  if (Array.isArray(execution.joins) && execution.joins.length > 0) {
    throw unprocessable(`Pushdown join satu-sumber belum didukung wrapper ${flavor}`, {
      joins: execution.joins.length,
    });
  }

  const params: unknown[] = [];
  const param = makeParamSink(flavor, params);
  const tableColumns: SqlColumn[] = [];
  const projections: Projection[] = [];
  const projected = new Set<string>();

  const aggregates = Array.isArray(execution.aggregate) ? execution.aggregate : [];
  const groupBy = Array.isArray(execution.groupBy) ? execution.groupBy : [];
  const select = Array.isArray(execution.select) ? execution.select : [];
  const filters = Array.isArray(execution.filters) ? execution.filters : [];
  const orderBy = Array.isArray(execution.orderBy) ? execution.orderBy : [];
  const aggregateByOut = new Map<string, { fn: AggregateFn; field?: string; as: string }>();
  for (const aggregate of aggregates) {
    if (typeof aggregate.as !== "string" || aggregate.as.length === 0) {
      throw invalidRequest("Agregat wajib memiliki alias `as`");
    }
    aggregateByOut.set(aggregate.as, aggregate);
  }
  const groupBySet = new Set(groupBy);

  // GROUP BY diproyeksikan lebih dulu agar hasil selalu memuat kunci grup.
  const groupColumns: SqlColumn[] = [];
  for (const groupAttr of groupBy) {
    const column = resolveAttrColumn(flavor, groupAttr, catalog);
    groupColumns.push(column);
    tableColumns.push(column);
    if (!projected.has(groupAttr)) {
      projections.push({ expr: quoteIdent(flavor, column.column), out: groupAttr });
      projected.add(groupAttr);
    }
  }

  // Proyeksi select: atribut global, atau alias agregat (bila ada).
  for (const selected of select) {
    if (typeof selected !== "string" || selected.length === 0) {
      throw invalidRequest("Elemen select harus atribut global string");
    }
    if (projected.has(selected)) continue;
    const aggregate = aggregateByOut.get(selected);
    if (aggregate) {
      const resolved = resolveAggregate(flavor, aggregate, catalog);
      tableColumns.push(...resolved.columns);
      projections.push({ expr: resolved.expr, out: selected });
      projected.add(selected);
      continue;
    }
    if (aggregates.length > 0 && !groupBySet.has(selected)) {
      throw invalidRequest(`SELECT ${selected} harus termasuk GROUP BY atau alias agregat`);
    }
    const column = resolveAttrColumn(flavor, selected, catalog);
    tableColumns.push(column);
    projections.push({ expr: quoteIdent(flavor, column.column), out: selected });
    projected.add(selected);
  }

  // Agregat yang belum diproyeksikan lewat select tetap dikeluarkan.
  for (const aggregate of aggregates) {
    if (typeof aggregate.as !== "string") continue;
    if (projected.has(aggregate.as)) continue;
    const resolved = resolveAggregate(flavor, aggregate, catalog);
    tableColumns.push(...resolved.columns);
    projections.push({ expr: resolved.expr, out: aggregate.as });
    projected.add(aggregate.as);
  }

  // Fallback proyeksi: kunci entitas yang tersedia di sumber ini.
  if (projections.length === 0) {
    for (const keyAttr of catalog.entityKey(execution.entity)) {
      if (projected.has(keyAttr)) continue;
      const column = resolveAttrColumn(flavor, keyAttr, catalog);
      tableColumns.push(column);
      projections.push({ expr: quoteIdent(flavor, column.column), out: keyAttr });
      projected.add(keyAttr);
    }
  }
  if (projections.length === 0) {
    throw unprocessable(`Tidak ada atribut ${execution.entity} yang tersedia di sumber ${flavor}`);
  }

  // Kasus agregat murni tanpa kolom (mis. COUNT(*)): tabel diturunkan dari
  // atribut entitas yang dimiliki sumber ini.
  if (tableColumns.length === 0) {
    const entityRefs = entityColumns(flavor, execution.entity, catalog);
    const baseRef = entityRefs[0];
    if (!baseRef) {
      throw unprocessable(`Tidak ada atribut ${execution.entity} yang tersedia di sumber ${flavor}`);
    }
    tableColumns.push(baseRef);
  }

  // WHERE (predikat bisa and/or/not; semua parameterized).
  const whereParts = filters.map((filter) => predicateSql(flavor, filter, catalog, param));

  // ORDER BY: alias agregat, atribut GROUP BY, atau atribut global lain.
  const orderParts: string[] = [];
  for (const order of orderBy) {
    if (!order || typeof order !== "object") throw invalidRequest("orderBy tidak valid");
    const field = order.field;
    if (typeof field !== "string" || field.length === 0) throw invalidRequest("orderBy.field wajib string");
    const direction = directionSql(order.direction);
    let expr: string;
    if (aggregateByOut.has(field)) {
      expr = quoteIdent(flavor, field);
    } else {
      const grouped = groupColumns.find((column) => column.attr === field);
      if (grouped) {
        expr = quoteIdent(flavor, grouped.column);
      } else {
        if (aggregates.length > 0) {
          throw invalidRequest(`ORDER BY ${field} pada kueri agregat harus atribut GROUP BY atau alias agregat`);
        }
        const column = resolveAttrColumn(flavor, field, catalog);
        tableColumns.push(column);
        expr = quoteIdent(flavor, column.column);
      }
    }
    orderParts.push(`${expr} ${direction}`);
  }

  const table = singleTable(flavor, tableColumns, `buildScanSql ${execution.entity}`);
  const projectionSql = projections.map((entry) => `${entry.expr} AS ${quoteIdent(flavor, entry.out)}`).join(", ");
  let sql = `SELECT ${projectionSql} FROM ${tableSql(flavor, table)}`;
  if (whereParts.length > 0) sql += ` WHERE ${whereParts.join(" AND ")}`;
  if (groupColumns.length > 0) {
    sql += ` GROUP BY ${groupColumns.map((column) => quoteIdent(flavor, column.column)).join(", ")}`;
  }
  if (orderParts.length > 0) sql += ` ORDER BY ${orderParts.join(", ")}`;
  sql += limitOffsetSql(flavor, execution.limit, execution.offset);
  return { sql, params };
}

function assertFlavorSource(flavor: SqlFlavor, source: unknown, context: string): void {
  if (source !== flavor) {
    throw invalidRequest(`${context}: rencana sumber "${String(source)}" tidak boleh dieksekusi wrapper ${flavor}`, {
      planSource: String(source),
      wrapper: flavor,
    });
  }
}

/** SQL mentah untuk executeNative (strategi native/etl); params selalu kosong. */
export function buildNativeSql(flavor: SqlFlavor, sql: string): { sql: string; params: unknown[] } {
  void flavor;
  if (typeof sql !== "string" || sql.trim().length === 0) {
    throw invalidRequest("SQL native kosong/tidak valid");
  }
  if (sql.includes("\u0000")) throw invalidRequest("SQL native mengandung karakter NUL");
  return { sql: sql.trim(), params: [] };
}

// =============================================================================
// §6 Translasi tulis (INSERT/UPDATE/DELETE, before-image, probe, kompensasi)
// =============================================================================

function resolveRecordName(entity: string, name: string, catalog: CatalogLoader): { globalAttr: string; attribute: string } {
  if (typeof name !== "string" || name.length === 0) throw invalidRequest("Nama atribut tulis tidak valid");
  if (name.includes(".")) {
    const parts = splitAttribute(name);
    if (parts.entity !== entity) {
      throw invalidRequest(`Atribut "${name}" bukan milik entitas "${entity}"`, { entity, attribute: name });
    }
    return { globalAttr: name, attribute: parts.attribute };
  }
  return { globalAttr: `${entity}.${name}`, attribute: name };
}

/**
 * Petakan record values/key (nama global "entity.attribute" ATAU nama lokal
 * "attribute") ke kolom fisik sumber ini. Atribut yang hanya dimiliki sumber
 * lain dilewati untuk values (dekomposisi saga membagi per sumber); untuk key
 * hal itu 422 karena kunci tidak bisa dievaluasi di sumber ini.
 */
function resolveWriteBindings(
  flavor: SqlFlavor,
  entity: string,
  record: RowRecord | undefined,
  catalog: CatalogLoader,
  mode: "values" | "key",
): WriteBinding[] {
  if (record === undefined || record === null) {
    if (mode === "key") throw invalidRequest(`Key ${entity} wajib diisi untuk operasi ini`);
    return [];
  }
  if (typeof record !== "object" || Array.isArray(record)) {
    throw invalidRequest(`${mode} ${entity} harus berupa object attribute->value`);
  }
  const bindings: WriteBinding[] = [];
  for (const [name, value] of Object.entries(record)) {
    const { globalAttr, attribute } = resolveRecordName(entity, name, catalog);
    const def = attrDef(entity, attribute, catalog);
    const ref = sqlRefOf(def, flavor);
    if (!ref) {
      if (mode === "key") {
        throw unprocessable(`Atribut key ${globalAttr} tidak tersedia di sumber ${flavor}`, {
          attribute: globalAttr,
          source: flavor,
        });
      }
      continue;
    }
    bindings.push({
      attr: globalAttr,
      entity,
      type: def.type,
      schema: ref.schema,
      table: ref.table,
      column: ref.column,
      value,
    });
  }
  if (bindings.length > 1) {
    const identity = tableIdentity(flavor, bindings[0]!);
    for (const binding of bindings) {
      if (tableIdentity(flavor, binding) !== identity) {
        throw unprocessable(`${mode} ${entity} menyentuh lebih dari satu tabel pada sumber ${flavor}`, {
          first: bindings[0]!.table,
          other: binding.table,
        });
      }
    }
  }
  return bindings;
}

function bindingColumns(flavor: SqlFlavor, bindings: WriteBinding[], params: unknown[], prefix: string): string[] {
  return bindings.map((binding) => {
    params.push(castParamValue(binding.value, binding.type, `${prefix} ${binding.attr}`));
    const placeholder = flavor === "postgres" ? `$${params.length}` : "?";
    return `${quoteIdent(flavor, binding.column)} = ${placeholder}`;
  });
}

function keyWhere(flavor: SqlFlavor, bindings: WriteBinding[], params: unknown[]): string {
  const parts = bindings.map((binding) => {
    params.push(castParamValue(binding.value, binding.type, `key ${binding.attr}`));
    const placeholder = flavor === "postgres" ? `$${params.length}` : "?";
    return `${quoteIdent(flavor, binding.column)} = ${placeholder}`;
  });
  return parts.join(" AND ");
}

function assertWriteStep(flavor: SqlFlavor, step: WriteStep): void {
  if (!step || typeof step !== "object") throw invalidRequest("WriteStep tidak valid");
  if (step.source !== flavor) {
    throw invalidRequest(`WriteStep sumber "${String(step.source)}" tidak boleh dieksekusi wrapper ${flavor}`);
  }
  if (step.op !== "insert" && step.op !== "update" && step.op !== "delete") {
    throw invalidRequest(`Operasi tulis tidak didukung: "${String(step.op)}"`);
  }
}

/**
 * INSERT/UPDATE/DELETE dari WriteStep generik. Nilai global dipetakan ke kolom
 * native via katalog dan selalu parameterized. INSERT/UPDATE memakai subset
 * atribut yang dimiliki sumber ini (atribut sumber lain diabaikan).
 */
export function buildWriteSql(
  flavor: SqlFlavor,
  step: WriteStep,
  catalog: CatalogLoader,
): { sql: string; params: unknown[] } {
  assertWriteStep(flavor, step);
  entityDef(step.entity, catalog);
  const params: unknown[] = [];
  switch (step.op) {
    case "insert": {
      const values = resolveWriteBindings(flavor, step.entity, step.values, catalog, "values");
      if (values.length === 0) {
        throw unprocessable(`INSERT ${step.entity} tidak memiliki atribut yang disimpan di sumber ${flavor}`, {
          entity: step.entity,
          source: flavor,
        });
      }
      const table = singleTable(flavor, values, `INSERT ${step.entity}`);
      const columns = values.map((binding) => quoteIdent(flavor, binding.column));
      const placeholders = values.map((binding) => {
        params.push(castParamValue(binding.value, binding.type, `insert ${binding.attr}`));
        return flavor === "postgres" ? `$${params.length}` : "?";
      });
      return {
        sql: `INSERT INTO ${tableSql(flavor, table)} (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`,
        params,
      };
    }
    case "update": {
      const keyBindings = resolveWriteBindings(flavor, step.entity, step.key, catalog, "key");
      if (keyBindings.length === 0) throw invalidRequest(`UPDATE ${step.entity} wajib memiliki key`);
      const valueBindings = resolveWriteBindings(flavor, step.entity, step.values, catalog, "values");
      if (valueBindings.length === 0) {
        throw unprocessable(`UPDATE ${step.entity} tidak memiliki atribut yang disimpan di sumber ${flavor}`, {
          entity: step.entity,
          source: flavor,
        });
      }
      const table = singleTable(flavor, [...keyBindings, ...valueBindings], `UPDATE ${step.entity}`);
      const sets = bindingColumns(flavor, valueBindings, params, "update");
      const where = keyWhere(flavor, keyBindings, params);
      return { sql: `UPDATE ${tableSql(flavor, table)} SET ${sets.join(", ")} WHERE ${where}`, params };
    }
    case "delete": {
      const keyBindings = resolveWriteBindings(flavor, step.entity, step.key, catalog, "key");
      if (keyBindings.length === 0) throw invalidRequest(`DELETE ${step.entity} wajib memiliki key`);
      const table = singleTable(flavor, keyBindings, `DELETE ${step.entity}`);
      const where = keyWhere(flavor, keyBindings, params);
      return { sql: `DELETE FROM ${tableSql(flavor, table)} WHERE ${where}`, params };
    }
    default:
      throw invalidRequest(`Operasi tulis tidak didukung: "${String(step.op)}"`);
  }
}

/**
 * SELECT before-image (update/delete) untuk kompensasi: seluruh atribut entitas
 * yang dimiliki sumber ini, di-alias ke nama global, difilter key (parameterized).
 */
export function buildBeforeImageSql(
  flavor: SqlFlavor,
  step: WriteStep,
  catalog: CatalogLoader,
): { sql: string; params: unknown[] } {
  assertWriteStep(flavor, step);
  if (step.op !== "update" && step.op !== "delete") {
    throw invalidRequest(`Before-image hanya tersedia untuk UPDATE/DELETE (dapat "${step.op}")`);
  }
  const keyBindings = resolveWriteBindings(flavor, step.entity, step.key, catalog, "key");
  if (keyBindings.length === 0) throw invalidRequest(`Before-image ${step.entity} wajib memiliki key`);
  const base = singleTable(flavor, keyBindings, `before-image ${step.entity}`);
  const baseIdentity = tableIdentity(flavor, base);
  const columns = entityColumns(flavor, step.entity, catalog).filter(
    (column) => tableIdentity(flavor, column) === baseIdentity,
  );
  if (columns.length === 0) {
    throw unprocessable(`Entitas ${step.entity} tidak memiliki atribut di sumber ${flavor}`, {
      entity: step.entity,
      source: flavor,
    });
  }
  const params: unknown[] = [];
  const projection = columns
    .map((column) => `${quoteIdent(flavor, column.column)} AS ${quoteIdent(flavor, column.attr)}`)
    .join(", ");
  return {
    sql: `SELECT ${projection} FROM ${tableSql(flavor, base)} WHERE ${keyWhere(flavor, keyBindings, params)}`,
    params,
  };
}

/**
 * SELECT probe keberadaan entitas by key: semua atribut milik sumber ini
 * (di-alias global), WHERE key parameterized, maksimal 10 baris.
 */
export function buildProbeSql(
  flavor: SqlFlavor,
  entity: string,
  key: RowRecord,
  catalog: CatalogLoader,
): { sql: string; params: unknown[] } {
  entityDef(entity, catalog);
  const keyBindings = resolveWriteBindings(flavor, entity, key, catalog, "key");
  if (keyBindings.length === 0) throw invalidRequest(`Probe ${entity} wajib memiliki key`);
  const base = singleTable(flavor, keyBindings, `probe ${entity}`);
  const baseIdentity = tableIdentity(flavor, base);
  const columns = entityColumns(flavor, entity, catalog).filter(
    (column) => tableIdentity(flavor, column) === baseIdentity,
  );
  if (columns.length === 0) {
    throw unprocessable(`Entitas ${entity} tidak memiliki atribut di sumber ${flavor}`, {
      entity,
      source: flavor,
    });
  }
  const params: unknown[] = [];
  const projection = columns
    .map((column) => `${quoteIdent(flavor, column.column)} AS ${quoteIdent(flavor, column.attr)}`)
    .join(", ");
  return {
    sql: `SELECT ${projection} FROM ${tableSql(flavor, base)} WHERE ${keyWhere(flavor, keyBindings, params)} LIMIT 10`,
    params,
  };
}

/** DELETE by key (kompensasi tipe "delete"). */
function buildDeleteByKeySql(
  flavor: SqlFlavor,
  entity: string,
  key: RowRecord,
  catalog: CatalogLoader,
): { sql: string; params: unknown[] } {
  entityDef(entity, catalog);
  const keyBindings = resolveWriteBindings(flavor, entity, key, catalog, "key");
  if (keyBindings.length === 0) throw invalidRequest(`Kompensasi delete ${entity} wajib memiliki key`);
  const table = singleTable(flavor, keyBindings, `compensate delete ${entity}`);
  const params: unknown[] = [];
  return {
    sql: `DELETE FROM ${tableSql(flavor, table)} WHERE ${keyWhere(flavor, keyBindings, params)}`,
    params,
  };
}

/**
 * Upsert before-image (kompensasi tipe "restore"):
 *   PG    : INSERT ... ON CONFLICT (pk) DO UPDATE SET col = EXCLUDED.col
 *   MySQL : INSERT ... ON DUPLICATE KEY UPDATE col = VALUES(col)
 * Kolom PK diambil dari katalog entity; nilai hilang pada before diambil dari key.
 */
function buildRestoreSql(
  flavor: SqlFlavor,
  entity: string,
  key: RowRecord,
  before: RowRecord,
  catalog: CatalogLoader,
): { sql: string; params: unknown[] } {
  entityDef(entity, catalog);
  const valueBindings = resolveWriteBindings(flavor, entity, before, catalog, "values");
  if (valueBindings.length === 0) {
    throw unprocessable(`Kompensasi restore ${entity}: before-image tidak memiliki atribut sumber ${flavor}`, {
      entity,
      source: flavor,
    });
  }
  const keyBindings = resolveWriteBindings(flavor, entity, key, catalog, "key");
  // Kolom PK wajib ada; lengkapi dari key bila before-image tidak memuatnya.
  const pkColumns: SqlColumn[] = [];
  const pkAttrs = catalog.entityKey(entity);
  const valueByAttr = new Map(valueBindings.map((binding) => [binding.attr, binding]));
  for (const pkAttr of pkAttrs) {
    const existing = valueByAttr.get(pkAttr);
    if (existing) {
      pkColumns.push({ attr: existing.attr, entity, type: existing.type, schema: existing.schema, table: existing.table, column: existing.column });
      continue;
    }
    const localName = pkAttr.includes(".") ? pkAttr.slice(pkAttr.indexOf(".") + 1) : pkAttr;
    const keyBinding = keyBindings.find((binding) => binding.attr === pkAttr || binding.attr === `${entity}.${localName}`);
    if (!keyBinding) {
      throw unprocessable(`Kompensasi restore ${entity}: kolom kunci ${pkAttr} tidak tersedia di ${flavor}`, {
        entity,
        attribute: pkAttr,
      });
    }
    valueByAttr.set(pkAttr, keyBinding);
    valueBindings.push(keyBinding);
    pkColumns.push({ attr: keyBinding.attr, entity, type: keyBinding.type, schema: keyBinding.schema, table: keyBinding.table, column: keyBinding.column });
  }
  if (pkColumns.length === 0) {
    throw unprocessable(`Kompensasi restore ${entity}: entity tidak memiliki key di katalog`);
  }
  const table = singleTable(flavor, [...valueBindings, ...keyBindings], `compensate restore ${entity}`);
  const params: unknown[] = [];
  const columns = valueBindings.map((binding) => quoteIdent(flavor, binding.column));
  const placeholders = valueBindings.map((binding) => {
    params.push(castParamValue(binding.value, binding.type, `restore ${binding.attr}`));
    return flavor === "postgres" ? `$${params.length}` : "?";
  });
  const pkColSet = new Set(pkColumns.map((column) => column.column));
  const nonPk = valueBindings.filter((binding) => !pkColSet.has(binding.column));
  const insert = `INSERT INTO ${tableSql(flavor, table)} (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`;
  if (flavor === "postgres") {
    const conflict = pkColumns.map((column) => quoteIdent(flavor, column.column)).join(", ");
    if (nonPk.length === 0) return { sql: `${insert} ON CONFLICT (${conflict}) DO NOTHING`, params };
    const updates = nonPk
      .map((binding) => {
        const column = quoteIdent(flavor, binding.column);
        return `${column} = EXCLUDED.${column}`;
      })
      .join(", ");
    return { sql: `${insert} ON CONFLICT (${conflict}) DO UPDATE SET ${updates}`, params };
  }
  if (nonPk.length === 0) {
    const first = valueBindings[0];
    if (!first) throw unprocessable(`Kompensasi restore ${entity}: tidak ada kolom untuk upsert`);
    const column = quoteIdent(flavor, first.column);
    return { sql: `${insert} ON DUPLICATE KEY UPDATE ${column} = ${column}`, params };
  }
  const updates = nonPk
    .map((binding) => {
      const column = quoteIdent(flavor, binding.column);
      return `${column} = VALUES(${column})`;
    })
    .join(", ");
  return { sql: `${insert} ON DUPLICATE KEY UPDATE ${updates}`, params };
}

/** Tipe hasil proyeksi scan (untuk normalisasi baris). */
function outputTypesForPlan(plan: SourceExecution, catalog: CatalogLoader): Record<string, DataType> {
  const types: Record<string, DataType> = {};
  const assign = (attr: string): void => {
    try {
      types[attr] = catalog.typeOf(attr);
    } catch {
      // Alias agregat/bukan atribut katalog: diisi di bawah.
    }
  };
  const select = Array.isArray(plan.select) ? plan.select : [];
  const groupBy = Array.isArray(plan.groupBy) ? plan.groupBy : [];
  const aggregates = Array.isArray(plan.aggregate) ? plan.aggregate : [];
  for (const attr of select) assign(attr);
  for (const attr of groupBy) assign(attr);
  for (const aggregate of aggregates) types[aggregate.as] = aggregateResultType(aggregate, catalog);
  return types;
}

/** Normalisasi satu baris driver memakai peta tipe global-attribute. */
function castRow(row: RowRecord, types: Record<string, DataType>): RowRecord {
  const output: RowRecord = {};
  for (const [key, value] of Object.entries(row)) {
    const type = types[key];
    output[key] = type ? castByType(value, type) : normalizeNativeValue(value);
  }
  return output;
}

// =============================================================================
// §7 Runtime wrapper bersama (dipakai postgres.ts & mysql.ts)
// =============================================================================

/** Hasil eksekusi driver SQL yang sudah seragam antar pg/mysql2. */
export interface SqlDriverResult {
  rows: RowRecord[];
  affectedRows: number;
}

/** Abstraksi driver minimal: pg Pool / mysql2 Pool diadaptasi ke antarmuka ini. */
export interface SqlDriver {
  readonly flavor: SqlFlavor;
  query(sql: string, params: readonly unknown[]): Promise<SqlDriverResult>;
  close(): Promise<void>;
}

const HEALTH_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;

/** Deadline ExecContext bisa absolut (epoch ms) atau durasi sisa (ms). */
function remainingMs(deadlineMs: number | undefined): number {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  const absolute = deadlineMs > 1e11 ? deadlineMs : Date.now() + deadlineMs;
  return absolute - Date.now();
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs)) return promise;
  const budget = Math.max(0, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(unavailable(`${label} melewati batas waktu ${budget}ms`, { timeoutMs: budget }));
    }, budget);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Bungkus galat driver: DvError diteruskan, galat konektivitas -> 503, sisanya 500. */
function asSourceError(source: SqlFlavor, context: string, err: unknown): DvError {
  if (err instanceof DvError) return err;
  const candidate = err as { code?: unknown; errno?: unknown; message?: unknown };
  const code = typeof candidate.code === "string" ? candidate.code : "";
  const message = typeof candidate.message === "string" ? candidate.message : String(err);
  const connectionProblem =
    /^08/.test(code) ||
    /^(57|58|53)/.test(code) ||
    [
      "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH",
      "EPIPE", "EAI_AGAIN", "PROTOCOL_CONNECTION_LOST", "PROTOCOL_SEQUENCE_TIMEOUT",
      "ER_CON_COUNT_ERROR", "ER_ACCESS_DENIED_ERROR",
    ].includes(code) ||
    /connection|connect|socket|terminated|timeout|pool is closed|closed/i.test(message);
  const detail = { source, driverCode: code || null, message: message.slice(0, 500) };
  if (connectionProblem) return unavailable(`[${source}] ${context} gagal: ${message}`, detail);
  return internal(`[${source}] ${context} gagal: ${message}`, detail);
}

function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 1000) / 1000;
}

/**
 * Implementasi penuh antarmuka `Wrapper` yang diparameterisasi driver.
 * postgres.ts/mysql.ts hanya menyediakan driver (Pool) + flavor.
 */
export function createSqlWrapper(
  kind: SqlFlavor,
  catalog: CatalogLoader,
  metrics: MetricsRegistry,
  driver: SqlDriver,
): Wrapper {
  if (!driver || driver.flavor !== kind) {
    throw internal(`Driver SQL untuk ${kind} tidak valid (flavor=${String(driver?.flavor)})`);
  }
  const capabilities: SourceCapabilities | undefined = catalog.catalog.capabilities[kind];
  if (!capabilities) throw internal(`Katalog tidak mendefinisikan capabilities.${kind}`);
  let closed = false;

  const registryFor = (ctx: ExecContext | undefined): MetricsRegistry => {
    const candidate = ctx?.metrics;
    return candidate ?? metrics;
  };

  async function run(
    deadlineMs: number | undefined,
    sql: string,
    params: readonly unknown[],
    context: string,
  ): Promise<{ rows: RowRecord[]; affectedRows: number }> {
    const budget = remainingMs(deadlineMs);
    if (budget <= 0) {
      throw unavailable(`[${kind}] ${context} melewati deadline eksekusi`, { source: kind });
    }
    try {
      return await withTimeout(driver.query(sql, params), budget, `[${kind}] ${context}`);
    } catch (err) {
      throw asSourceError(kind, context, err);
    }
  }

  function report(ctx: ExecContext, rows: number, bytes: number, latencyMs: number): void {
    registryFor(ctx).recordSource(kind, rows, bytes, latencyMs);
  }

  return {
    kind,
    capabilities,

    async execute(plan: SourceExecution, ctx: ExecContext): Promise<SourceResult> {
      const startedAt = performance.now();
      const { sql, params } = buildScanSql(kind, plan, catalog);
      const result = await run(ctx?.deadlineMs, sql, params, `execute ${plan.id}`);
      const types = outputTypesForPlan(plan, catalog);
      const rows = result.rows.map((row) => castRow(row, types));
      const latencyMs = elapsedMs(startedAt);
      const bytesReturned = rows.reduce((total, row) => total + rowBytes(row), 0);
      report(ctx, rows.length, bytesReturned, latencyMs);
      return {
        id: plan.id,
        source: kind,
        rows,
        stats: {
          source: kind,
          rowsReturned: rows.length,
          bytesReturned,
          latencyMs,
          native: sql,
        },
      };
    },

    async executeNative(step, ctx): Promise<SourceResult> {
      const startedAt = performance.now();
      if (!step || step.kind !== "sql") {
        throw unprocessable(`executeNative: kind "${String(step?.kind)}" tidak didukung wrapper ${kind}`, {
          source: kind,
          kind: String(step?.kind),
        });
      }
      const { sql, params } = buildNativeSql(kind, step.sql ?? "");
      const result = await run(ctx?.deadlineMs, sql, params, "executeNative");
      const rows = result.rows.map((row) => {
        const output: RowRecord = {};
        for (const [key, value] of Object.entries(row)) output[key] = normalizeNativeValue(value);
        return output;
      });
      const latencyMs = elapsedMs(startedAt);
      const bytesReturned = rows.reduce((total, row) => total + rowBytes(row), 0);
      report(ctx, rows.length, bytesReturned, latencyMs);
      return {
        id: step.entity ?? "native",
        source: kind,
        rows,
        stats: { source: kind, rowsReturned: rows.length, bytesReturned, latencyMs, native: sql },
      };
    },

    async write(step: WriteStep, ctx: ExecContext): Promise<WriteResult> {
      const startedAt = performance.now();
      const target = buildWriteSql(kind, step, catalog);
      const before: RowRecord[] = [];
      let beforeSql = "";
      if (step.op === "update" || step.op === "delete") {
        const beforeImage = buildBeforeImageSql(kind, step, catalog);
        beforeSql = beforeImage.sql;
        const selected = await run(ctx?.deadlineMs, beforeImage.sql, beforeImage.params, "write before-image");
        const types: Record<string, DataType> = {};
        for (const column of entityColumns(kind, step.entity, catalog)) types[column.attr] = column.type;
        before.push(...selected.rows.map((row) => castRow(row, types)));
      }
      const result = await run(ctx?.deadlineMs, target.sql, target.params, "write");
      return {
        stepId: step.stepId,
        source: kind,
        entity: step.entity,
        op: step.op,
        rowsAffected: result.affectedRows,
        before,
        latencyMs: elapsedMs(startedAt),
        native: beforeSql ? `${beforeSql} ; ${target.sql}` : target.sql,
      };
    },

    async compensate(comp: Compensation, ctx: ExecContext): Promise<void> {
      if (!comp || typeof comp !== "object") throw invalidRequest("Compensation tidak valid");
      if (comp.source !== kind) {
        throw invalidRequest(`Kompensasi sumber "${String(comp.source)}" tidak boleh dieksekusi wrapper ${kind}`);
      }
      if (comp.type === "delete") {
        const { sql, params } = buildDeleteByKeySql(kind, comp.entity, comp.key, catalog);
        await run(ctx?.deadlineMs, sql, params, `compensate delete ${comp.entity}`);
        return;
      }
      if (comp.type === "restore") {
        const { sql, params } = buildRestoreSql(kind, comp.entity, comp.key, comp.before, catalog);
        await run(ctx?.deadlineMs, sql, params, `compensate restore ${comp.entity}`);
        return;
      }
      throw unprocessable(`Tipe kompensasi tidak didukung: "${String((comp as { type?: unknown }).type)}"`);
    },

    async probe(entity: string, key: RowRecord): Promise<ProbeResult["sources"][number]> {
      const startedAt = performance.now();
      entityDef(entity, catalog);
      // Sumber ini tidak menyimpan entitas tersebut -> bukan galat, found 0.
      if (entityColumns(kind, entity, catalog).length === 0) {
        return { source: kind, found: 0, rows: [], latencyMs: elapsedMs(startedAt) };
      }
      const { sql, params } = buildProbeSql(kind, entity, key, catalog);
      const result = await run(undefined, sql, params, `probe ${entity}`);
      const types: Record<string, DataType> = {};
      for (const column of entityColumns(kind, entity, catalog)) types[column.attr] = column.type;
      const rows = result.rows.map((row) => castRow(row, types));
      return { source: kind, found: rows.length, rows, latencyMs: elapsedMs(startedAt) };
    },

    async health(): Promise<WrapperHealth> {
      const startedAt = performance.now();
      try {
        await withTimeout(
          driver.query("SELECT 1 AS ok", []),
          HEALTH_TIMEOUT_MS,
          `[${kind}] health`,
        );
        return { ok: true, latencyMs: elapsedMs(startedAt) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, latencyMs: elapsedMs(startedAt), detail: message };
      }
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await driver.close();
    },
  };
}
