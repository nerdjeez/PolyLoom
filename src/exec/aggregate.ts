// =============================================================================
// dv-middleware — Operator eksekusi mediator (1C)
//   normalizeKey  : normalisasi kunci join/grup (numeric string == number, decimal
//                   dibulatkan 5dp, Date -> ISO, null tetap null)
//   applyFilters  : post-filter tiga-nilai (SQL: eq/ne/gt/gte/lt/lte/in/not_in/
//                   like/is_null/is_not_null + and/or/not), type-aware via katalog
//   groupAggregate: GROUP BY lintas sumber (SUM/COUNT/AVG/MIN/MAX), SUM/AVG
//                   decimal safe (dibulatkan 5dp di akhir), COUNT integer
//   sortRows      : ORDER BY deterministik (numeric/date/string aware, null di
//                   belakang, tie-break mengikuti daftar orderBy)
//   limitRows     : LIMIT/OFFSET
// Semua fungsi murni (tanpa I/O, tanpa efek samping impor).
// =============================================================================

import type { CatalogLoader } from "../contracts/modules.ts";
import type {
  DataType, JsonValue, Predicate, PredicateOp, RowRecord, UnifiedAggregate, UnifiedOrderBy,
} from "../contracts/types.ts";
import { DECIMAL_PLACES, canonicalizeValue, stableStringify } from "../util/canonical.ts";

const DECIMAL_FACTOR = 10 ** DECIMAL_PLACES;

/** Nilai logika SQL tiga-nilai; `null` = UNKNOWN (baris tidak lolos WHERE). */
type TruthValue = boolean | null;

export function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

/** Bulatkan angka ke 5 desimal (batas toleransi numerik §5.1 / kanonikalisasi). */
export function roundDecimal(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * DECIMAL_FACTOR) / DECIMAL_FACTOR;
}

function normalizeNumeric(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  if (Number.isInteger(value)) return String(value);
  return String(roundDecimal(value));
}

/**
 * Normalisasi nilai menjadi string kunci yang stabil untuk join/grup/bind lookup.
 * - null/undefined -> null (tidak pernah match, semantik SQL)
 * - number/bigint/string numerik -> bentuk numerik (int utuh; decimal 5dp)
 * - Date -> ISO-8601 UTC
 * - boolean -> "true"/"false"
 * - string non-numerik -> apa adanya (case dipertahankan)
 * - object/array -> JSON stabil (urutan kunci dinormalisasi)
 */
export function normalizeKey(value: unknown): string | null {
  if (isNullish(value)) return null;
  if (typeof value === "number") return normalizeNumeric(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "") {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return normalizeNumeric(n);
    }
    return value;
  }
  if (typeof value === "object") return stableStringify(value);
  return String(value);
}

// --------------------------------------------------------------- perbandingan

/** Bentuk yang dapat dibandingkan; null berarti SQL NULL / tidak dapat dibandingkan. */
function comparableOf(value: unknown, type?: DataType): JsonValue | null {
  if (isNullish(value)) return null;
  if (type) return canonicalizeValue(value, type);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.getTime();
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "") {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    return value;
  }
  return stableStringify(value);
}

function compareComparable(a: JsonValue, b: JsonValue): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  // boolean/number dapat dibandingkan silang (mis. true vs 1).
  const an = typeof a === "boolean" ? (a ? 1 : 0) : typeof a === "number" ? a : null;
  const bn = typeof b === "boolean" ? (b ? 1 : 0) : typeof b === "number" ? b : null;
  if (an !== null && bn !== null) return an === bn ? 0 : an < bn ? -1 : 1;
  const sa = typeof a === "string" ? a : stableStringify(a);
  const sb = typeof b === "string" ? b : stableStringify(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

/** Bandingkan dua nilai (null di belakang) dengan tipe opsional dari katalog/skenario. */
function compareValues(a: unknown, b: unknown, type?: DataType): number {
  const ca = comparableOf(a, type);
  const cb = comparableOf(b, type);
  if (ca === null && cb === null) return 0;
  if (ca === null) return 1;
  if (cb === null) return -1;
  return compareComparable(ca, cb);
}

// ------------------------------------------------------------------- filter

function likeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`, "s");
}

function normalizePredicateValue(value: unknown, type?: DataType): JsonValue | null {
  return comparableOf(value, type);
}

function evalComparison(lhs: JsonValue, op: PredicateOp, rhs: JsonValue): TruthValue {
  const cmp = compareComparable(lhs, rhs);
  switch (op) {
    case "eq": return cmp === 0;
    case "ne": return cmp !== 0;
    case "gt": return cmp > 0;
    case "gte": return cmp >= 0;
    case "lt": return cmp < 0;
    case "lte": return cmp <= 0;
    default: return null;
  }
}

function evalFieldPredicate(
  row: RowRecord,
  pred: Extract<Predicate, { field: string }>,
  type: DataType | undefined,
): TruthValue {
  const rowValue = row[pred.field];
  const op = pred.op;
  if (op === "is_null") return isNullish(rowValue);
  if (op === "is_not_null") return !isNullish(rowValue);
  if (op === "in" || op === "not_in") {
    const lhs = normalizePredicateValue(rowValue, type);
    if (lhs === null) return null;
    const rawList = Array.isArray(pred.value) ? pred.value : pred.value === undefined ? [] : [pred.value];
    let found = false;
    for (const item of rawList) {
      const rhs = normalizePredicateValue(item, type);
      if (rhs === null) continue; // NULL dalam daftar IN tidak membuat true
      if (compareComparable(lhs, rhs) === 0) {
        found = true;
        break;
      }
    }
    return op === "in" ? found : !found;
  }
  if (op === "like") {
    if (isNullish(rowValue)) return null;
    if (pred.value === undefined) return null;
    const pattern = typeof pred.value === "string" ? pred.value : String(pred.value);
    const text = typeof rowValue === "string" ? rowValue : String(rowValue);
    return likeToRegExp(pattern).test(text);
  }
  const lhs = normalizePredicateValue(rowValue, type);
  if (lhs === null) return null;
  const rhs = normalizePredicateValue(pred.value, type);
  if (rhs === null) return null;
  return evalComparison(lhs, op, rhs);
}

function getFieldType(
  field: string,
  catalog: CatalogLoader | undefined,
  cache: Map<string, DataType | undefined>,
): DataType | undefined {
  if (!catalog) return undefined;
  if (cache.has(field)) return cache.get(field);
  let type: DataType | undefined;
  try {
    type = catalog.typeOf(field);
  } catch {
    type = undefined;
  }
  cache.set(field, type);
  return type;
}

function combineAnd(values: TruthValue[]): TruthValue {
  let unknown = false;
  for (const value of values) {
    if (value === false) return false;
    if (value === null) unknown = true;
  }
  return unknown ? null : true;
}

function combineOr(values: TruthValue[]): TruthValue {
  let unknown = false;
  for (const value of values) {
    if (value === true) return true;
    if (value === null) unknown = true;
  }
  return unknown ? null : false;
}

function evalPredicate(
  row: RowRecord,
  pred: Predicate,
  catalog: CatalogLoader | undefined,
  typeCache: Map<string, DataType | undefined>,
): TruthValue {
  switch (pred.op) {
    case "and":
      return combineAnd(pred.args.map((child) => evalPredicate(row, child, catalog, typeCache)));
    case "or":
      return combineOr(pred.args.map((child) => evalPredicate(row, child, catalog, typeCache)));
    case "not": {
      const inner = evalPredicate(row, pred.arg, catalog, typeCache);
      return inner === null ? null : !inner;
    }
    default:
      return evalFieldPredicate(row, pred, getFieldType(pred.field, catalog, typeCache));
  }
}

/**
 * Terapkan predikat (semantik AND antar predikat) ke baris. Type-aware bila
 * `catalog` diberikan (mis. kolom decimal dibandingkan secara numerik).
 */
export function applyFilters(
  rows: RowRecord[],
  predicates: Predicate[],
  catalog?: CatalogLoader,
): RowRecord[] {
  if (!predicates || predicates.length === 0) return rows;
  const typeCache = new Map<string, DataType | undefined>();
  const out: RowRecord[] = [];
  for (const row of rows) {
    let keep = true;
    for (const pred of predicates) {
      if (evalPredicate(row, pred, catalog, typeCache) !== true) {
        keep = false;
        break;
      }
    }
    if (keep) out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------- agregasi

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const DECIMAL_UNIT = 100_000; // 5 desimal — sesuai kanonikalisasi (src/util/canonical.ts)
const MAX_EXACT_DECIMAL = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Penjumlahan desimal EKSAK via integer scaling 1e5 (BigInt) untuk menghindari
 * galat floating-point akumulatif. Pada SF 0.5/1, SUM(total) mencapai miliaran
 * dengan ribuan suku: akumulasi `number` naif dapat menyimpang > 5e-5 sehingga
 * checksum kanonik (5 desimal) menjadi tidak deterministik terhadap urutan baris
 * (bug ditemukan pada SF1 q4 proposed). Return `null` bila di luar rentang aman
 * atau ada nilai non-finite → pemanggil memakai fallback float lama.
 */
function exactDecimalSum(values: readonly number[]): number | null {
  let total = 0n;
  for (const value of values) {
    if (!Number.isFinite(value)) return null;
    const scaled = value * DECIMAL_UNIT;
    if (!Number.isFinite(scaled) || Math.abs(scaled) > Number.MAX_SAFE_INTEGER) return null;
    total += BigInt(Math.round(scaled));
    if (total > MAX_EXACT_DECIMAL || total < -MAX_EXACT_DECIMAL) return null;
  }
  return roundDecimal(Number(total) / DECIMAL_UNIT);
}

function aggregateValue(
  rows: RowRecord[],
  agg: UnifiedAggregate,
  types: Record<string, DataType> | undefined,
): unknown {
  if (agg.fn === "count") {
    if (!agg.field) return rows.length;
    let count = 0;
    for (const row of rows) if (!isNullish(row[agg.field])) count += 1;
    return count;
  }
  const field = agg.field;
  if (field === undefined) return null;
  const type = types?.[field];
  const raw: unknown[] = [];
  const numbers: number[] = [];
  for (const row of rows) {
    const value = row[field];
    if (isNullish(value)) continue;
    raw.push(value);
    const numeric = toFiniteNumber(value);
    if (numeric !== null) numbers.push(numeric);
  }
  switch (agg.fn) {
    case "sum": {
      if (numbers.length === 0) return null;
      const exact = exactDecimalSum(numbers);
      if (exact !== null) return exact;
      let sum = 0;
      for (const n of numbers) sum += n;
      return roundDecimal(sum);
    }
    case "avg": {
      if (numbers.length === 0) return null;
      const exact = exactDecimalSum(numbers);
      if (exact !== null) return roundDecimal(exact / numbers.length);
      let sum = 0;
      for (const n of numbers) sum += n;
      return roundDecimal(sum / numbers.length);
    }
    case "min": {
      if (raw.length === 0) return null;
      let best = raw[0]!;
      for (let i = 1; i < raw.length; i += 1) {
        const candidate = raw[i]!;
        if (compareValues(candidate, best, type) < 0) best = candidate;
      }
      return best;
    }
    case "max": {
      if (raw.length === 0) return null;
      let best = raw[0]!;
      for (let i = 1; i < raw.length; i += 1) {
        const candidate = raw[i]!;
        if (compareValues(candidate, best, type) > 0) best = candidate;
      }
      return best;
    }
    default:
      return null;
  }
}

/**
 * GROUP BY + agregasi. Kunci output = `groupBy` (nilai asli baris pertama)
 * diikuti alias agregat. Kunci grup dinormalisasi (null = satu grup).
 */
export function groupAggregate(
  rows: RowRecord[],
  groupBy: string[],
  aggs: UnifiedAggregate[],
  types?: Record<string, DataType>,
): RowRecord[] {
  const groups = new Map<string, { keys: unknown[]; rows: RowRecord[] }>();
  for (const row of rows) {
    const key = JSON.stringify(groupBy.map((field) => normalizeKey(row[field])));
    let group = groups.get(key);
    if (!group) {
      group = { keys: groupBy.map((field) => row[field] ?? null), rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  // Agregasi tanpa GROUP BY selalu menghasilkan satu baris (SQL), termasuk saat kosong.
  if (groupBy.length === 0 && groups.size === 0) {
    groups.set("[]", { keys: [], rows: [] });
  }
  const out: RowRecord[] = [];
  for (const group of groups.values()) {
    const result: RowRecord = {};
    for (let i = 0; i < groupBy.length; i += 1) {
      result[groupBy[i]!] = group.keys[i] ?? null;
    }
    for (const agg of aggs) {
      result[agg.as] = aggregateValue(group.rows, agg, types);
    }
    out.push(result);
  }
  return out;
}

// ----------------------------------------------------------------- urutan

/**
 * Sort deterministik. Tipe field diambil dari `types` bila ada (decimal ->
 * numerik, date/timestamp -> string ISO); null/undefined selalu di belakang
 * apa pun arahnya; tie-break mengikuti urutan `orderBy` berikutnya.
 */
export function sortRows(
  rows: RowRecord[],
  orderBy: UnifiedOrderBy[],
  types?: Record<string, DataType>,
): RowRecord[] {
  const sorted = rows.slice();
  if (!orderBy || orderBy.length === 0) return sorted;
  sorted.sort((left, right) => {
    for (const term of orderBy) {
      const a = left[term.field];
      const b = right[term.field];
      const aNull = isNullish(a);
      const bNull = isNullish(b);
      if (aNull || bNull) {
        if (aNull && bNull) continue;
        return aNull ? 1 : -1;
      }
      const cmp = compareValues(a, b, types?.[term.field]);
      if (cmp !== 0) return term.direction === "desc" ? -cmp : cmp;
    }
    return 0;
  });
  return sorted;
}

/** LIMIT/OFFSET terhadap baris (offset default 0; limit undefined = tanpa batas). */
export function limitRows(rows: RowRecord[], limit?: number, offset?: number): RowRecord[] {
  const start = offset !== undefined && Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  if (limit === undefined || limit === null || !Number.isFinite(limit)) {
    return start > 0 ? rows.slice(start) : rows.slice();
  }
  const count = Math.max(0, Math.trunc(limit));
  return rows.slice(start, start + count);
}
