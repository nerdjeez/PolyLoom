// =============================================================================
// dv-middleware — In-memory HASH JOIN (2A/1C)
//   - build = relasi dengan baris lebih sedikit, probe = sisi lainnya
//   - kunci join dinormalisasi `normalizeKey` (null TIDAK pernah match)
//   - inner/left join; baris hasil = row kiri di-spread row kanan
//   - left join: baris kiri tanpa pasangan tetap keluar (atribut kanan null)
//   - metrik join dicatat via MetricsRegistry.recordJoin("hash", ...)
// Kompleksitas O(build + probe + |hasil|), memori O(build).
// =============================================================================

import type { MetricsRegistry } from "../contracts/modules.ts";
import type { JoinType, RowRecord } from "../contracts/types.ts";
import { normalizeKey } from "./aggregate.ts";

export interface JoinPair {
  left: string;
  right: string;
}

export interface JoinResult {
  rows: RowRecord[];
  buildSide: "left" | "right";
  matches: number;
}

export type JoinSide = "left" | "right";

/**
 * Kunci gabungan satu baris untuk sisi join tertentu. Semua komponen harus
 * non-null agar dapat match (SQL: NULL = NULL bukan TRUE).
 */
export function joinKeyOf(row: RowRecord, on: JoinPair[], side: JoinSide): string | null {
  const parts: string[] = [];
  for (const pair of on) {
    const field = side === "left" ? pair.left : pair.right;
    const normalized = normalizeKey(row[field]);
    if (normalized === null) return null;
    parts.push(normalized);
  }
  return JSON.stringify(parts);
}

/** Template atribut sisi kanan bernilai null untuk baris kiri tanpa pasangan. */
export function rightNullTemplate(rightRows: RowRecord[]): RowRecord {
  const template: RowRecord = {};
  for (const row of rightRows) {
    for (const field of Object.keys(row)) template[field] = null;
  }
  return template;
}

function unmatchedLeftRow(leftRow: RowRecord, side: JoinSide, template: RowRecord | undefined): RowRecord {
  if (template && side === "left") return { ...template, ...leftRow };
  return { ...leftRow };
}

/**
 * Hash join in-memory. Mengembalikan multiset baris hasil; urutan keluaran
 * mengikuti urutan baris kiri (deterministik, sama dengan nested loop).
 */
export function hashJoin(
  leftRows: RowRecord[],
  rightRows: RowRecord[],
  on: JoinPair[],
  type: JoinType,
  metrics?: MetricsRegistry,
): JoinResult {
  const startedAt = Date.now();
  const buildSide: JoinSide = leftRows.length < rightRows.length ? "left" : "right";
  const rows: RowRecord[] = [];
  let matches = 0;
  const nullTemplate = type === "left" ? rightNullTemplate(rightRows) : undefined;

  if (buildSide === "right") {
    // Build indeks sisi kanan, probe sisi kiri (urutan kiri dipertahankan).
    const index = new Map<string, RowRecord[]>();
    for (const rightRow of rightRows) {
      const key = joinKeyOf(rightRow, on, "right");
      if (key === null) continue;
      const bucket = index.get(key);
      if (bucket) bucket.push(rightRow);
      else index.set(key, [rightRow]);
    }
    for (const leftRow of leftRows) {
      const key = joinKeyOf(leftRow, on, "left");
      const bucket = key === null ? undefined : index.get(key);
      if (bucket && bucket.length > 0) {
        for (const rightRow of bucket) {
          rows.push({ ...leftRow, ...rightRow });
          matches += 1;
        }
      } else if (type === "left") {
        rows.push(unmatchedLeftRow(leftRow, "left", nullTemplate));
      }
    }
  } else {
    // Build indeks sisi kiri, probe sisi kanan, lalu rekonstruksi urutan kiri
    // agar multiset/urutan keluaran identik dengan jalur nested loop.
    const index = new Map<string, number[]>();
    for (let i = 0; i < leftRows.length; i += 1) {
      const key = joinKeyOf(leftRows[i]!, on, "left");
      if (key === null) continue;
      const bucket = index.get(key);
      if (bucket) bucket.push(i);
      else index.set(key, [i]);
    }
    const matched: RowRecord[][] = leftRows.map(() => []);
    for (const rightRow of rightRows) {
      const key = joinKeyOf(rightRow, on, "right");
      if (key === null) continue;
      const bucket = index.get(key);
      if (!bucket) continue;
      for (const leftIndex of bucket) matched[leftIndex]!.push(rightRow);
    }
    for (let i = 0; i < leftRows.length; i += 1) {
      const leftRow = leftRows[i]!;
      const rightMatches = matched[i]!;
      if (rightMatches.length === 0) {
        if (type === "left") rows.push(unmatchedLeftRow(leftRow, "left", nullTemplate));
        continue;
      }
      for (const rightRow of rightMatches) {
        rows.push({ ...leftRow, ...rightRow });
        matches += 1;
      }
    }
  }

  if (metrics) {
    const buildRows = buildSide === "left" ? leftRows.length : rightRows.length;
    const probeRows = buildSide === "left" ? rightRows.length : leftRows.length;
    metrics.recordJoin("hash", buildRows, probeRows, matches, Date.now() - startedAt);
  }
  return { rows, buildSide, matches };
}
