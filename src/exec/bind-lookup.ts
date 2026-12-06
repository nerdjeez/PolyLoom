// =============================================================================
// dv-middleware — Bind lookup (Redis enrichment)
//   Kumpulkan distinct kunci ternormalisasi dari baris hasil relasi luar, panggil
//   satu batch lookup pada wrapper Redis (`SourceExecution.kind="lookup"`), lalu
//   tempelkan atribut ke baris asal dengan pencocokan `normalizeKey`.
//   Kunci yang tidak ditemukan -> atribut bernilai null (§4.4/§5.3).
// =============================================================================

import type { ExecContext, SourceExecution, Wrapper } from "../contracts/modules.ts";
import type { JsonValue, RowRecord } from "../contracts/types.ts";
import { normalizeKey } from "./aggregate.ts";

export interface BindLookupOptions {
  wrapper: Wrapper;
  entity: string;
  /** Atribut global bernilai kunci (mis. "customer.customer_id"). */
  keyField: string;
  /** Atribut yang diminta; nama atribut entitas ("tier") atau global ("customer.tier"). */
  attrs: string[];
  ctx: ExecContext;
}

export interface BindLookupResult {
  rows: RowRecord[];
  /** Jumlah kunci distinct yang diminta. */
  keys: number;
  /** Jumlah kunci distinct yang ditemukan. */
  hits: number;
}

function toGlobalAttr(entity: string, attr: string): string {
  const trimmed = attr.trim();
  if (trimmed.includes(".")) return trimmed;
  return entity ? `${entity}.${trimmed}` : trimmed;
}

function shortName(attr: string): string {
  const idx = attr.lastIndexOf(".");
  return idx >= 0 ? attr.slice(idx + 1) : attr;
}

function fieldOf(row: RowRecord, field: string): unknown {
  if (field in row) return row[field];
  const short = shortName(field);
  if (short !== field && short in row) return row[short];
  return null;
}

function attrValueOf(row: RowRecord, attr: string): unknown {
  if (attr in row) return row[attr];
  const short = shortName(attr);
  if (short !== attr && short in row) return row[short];
  return null;
}

/**
 * Redis bind lookup in-memory: tidak melakukan I/O selain satu panggilan
 * `wrapper.execute` (batch). Metrik Redis dicatat oleh wrapper (jangan dobel).
 */
export async function bindLookup(
  rows: RowRecord[],
  opts: BindLookupOptions,
): Promise<BindLookupResult> {
  const attrs = opts.attrs.map((attr) => toGlobalAttr(opts.entity, attr));
  const outRows: RowRecord[] = rows.map((row) => {
    const copy: RowRecord = { ...row };
    for (const attr of attrs) copy[attr] = null;
    return copy;
  });
  if (rows.length === 0) return { rows: outRows, keys: 0, hits: 0 };

  // Distinct kunci ternormalisasi (null tidak pernah menjadi kunci).
  const distinctKeys = new Map<string, JsonValue>();
  for (const row of rows) {
    const key = normalizeKey(fieldOf(row, opts.keyField));
    if (key !== null && !distinctKeys.has(key)) distinctKeys.set(key, key);
  }
  const keys = [...distinctKeys.keys()];
  if (keys.length === 0) return { rows: outRows, keys: 0, hits: 0 };

  const plan: SourceExecution = {
    id: `lookup:${opts.entity}:${opts.keyField}`,
    source: "redis",
    entity: opts.entity,
    kind: "lookup",
    select: [opts.keyField, ...attrs],
    filters: [],
    joins: [],
    aggregate: [],
    groupBy: [],
    orderBy: [],
    lookup: {
      entity: opts.entity,
      keyField: opts.keyField,
      keys: keys as JsonValue[],
      attrs,
    },
  };
  const result = await opts.wrapper.execute(plan, opts.ctx);

  // Indeks hasil lookup per kunci ternormalisasi (pertama menang).
  const byKey = new Map<string, RowRecord>();
  for (const lookupRow of result.rows) {
    const key = normalizeKey(fieldOf(lookupRow, opts.keyField));
    if (key === null) continue;
    if (!byKey.has(key)) byKey.set(key, lookupRow);
  }

  const found = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const key = normalizeKey(fieldOf(rows[i]!, opts.keyField));
    if (key === null) continue;
    const lookupRow = byKey.get(key);
    if (!lookupRow) continue;
    found.add(key);
    const target = outRows[i]!;
    for (const attr of attrs) target[attr] = attrValueOf(lookupRow, attr);
  }
  return { rows: outRows, keys: keys.length, hits: found.size };
}
