// =============================================================================
// dv-middleware — Kanonikalisasi hasil & checksum (deep-equality vs oracle)
// Dipakai mediator (assembler) DAN builder oracle (DuckDB) agar checksum
// pembanding identik. Aturan:
//   - field mengikuti urutan deklarasi `fieldTypes` (bukan urutan sumber)
//   - decimal dibulatkan 5 desimal (toleransi numerik 1e-5, Bab 3 §3.8)
//   - date -> "YYYY-MM-DD"; timestamp -> ISO-8601 UTC
//   - null dipertahankan; object JSON dikunci urut secara rekursif
// =============================================================================

import { createHash } from "node:crypto";
import type { DataType, JsonValue, RowRecord } from "../contracts/types.ts";

const NUMERIC_TYPES: ReadonlySet<DataType> = new Set(["int", "bigint", "decimal"]);
export const DECIMAL_PLACES = 5;

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return String(value);
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function roundDecimal(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** DECIMAL_PLACES;
  return Math.round(n * f) / f;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toIsoDate(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") {
    const s = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
  }
  if (typeof value === "number") return new Date(value).toISOString().slice(0, 10);
  return String(value);
}

function toIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  }
  if (typeof value === "number") return new Date(value).toISOString();
  return String(value);
}

/** Ubah nilai mentah dari sumber ke bentuk kanonik untuk perbandingan hasil. */
export function canonicalizeValue(value: unknown, type: DataType): JsonValue {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "int":
    case "bigint":
    case "decimal": {
      const n = toNumber(value);
      if (n === null) return null;
      if (type === "decimal") return roundDecimal(n);
      return Math.trunc(n);
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      if (typeof value === "string") return ["true", "1", "t", "yes"].includes(value.toLowerCase());
      return Boolean(value);
    case "date":
      return toIsoDate(value);
    case "timestamp":
      return toIsoTimestamp(value);
    case "json":
      return canonicalizeJson(value);
    case "string":
    default:
      if (typeof value === "object") return stableStringify(value);
      return String(value);
  }
}

function canonicalizeJson(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeJson((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return String(value);
}

/** Baris kanonik -> string stabil dengan urutan field mengikuti `fieldTypes`. */
export function canonicalRow(row: RowRecord, fieldTypes: Record<string, DataType>): string {
  const parts: string[] = [];
  for (const field of Object.keys(fieldTypes)) {
    const type = fieldTypes[field]!;
    const canonical = canonicalizeValue(row[field], type);
    parts.push(`${JSON.stringify(field)}:${stableStringify(canonical)}`);
  }
  return `{${parts.join(",")}}`;
}

/** Checksum multiset baris (urutan tidak berpengaruh). Toleransi 1e-5 via pembulatan. */
export function rowsChecksum(rows: RowRecord[], fieldTypes: Record<string, DataType>): string {
  const lines = rows.map((row) => canonicalRow(row, fieldTypes)).sort();
  const hash = createHash("sha256");
  hash.update(`rows:${rows.length}\n`);
  for (const line of lines) hash.update(`${line}\n`);
  return `sha256:${hash.digest("hex")}`;
}

/** Hash permintaan (untuk deteksi replay idempotensi). */
export function hashJson(value: unknown): string {
  return `sha256:${createHash("sha256").update(stableStringify(value)).digest("hex")}`;
}

export function isNumericType(type: DataType): boolean {
  return NUMERIC_TYPES.has(type);
}

/** Perkiraan ukuran byte payload baris (untuk metrik transfer). */
export function rowBytes(row: RowRecord): number {
  return Buffer.byteLength(stableStringify(row), "utf8");
}
