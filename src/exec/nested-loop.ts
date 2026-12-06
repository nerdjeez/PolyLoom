// =============================================================================
// dv-middleware — NESTED LOOP JOIN (strategi baseline S4)
//   Semantik WAJIB identik dengan hashJoin (inner/left, null tidak match, baris
//   kiri di-spread baris kanan) sehingga coordinator dapat menukar algoritma
//   tanpa mengubah hasil. O(N x M); jumlah perbandingan = N x M.
// =============================================================================

import type { MetricsRegistry } from "../contracts/modules.ts";
import type { JoinType, RowRecord } from "../contracts/types.ts";
import type { JoinPair, JoinResult, JoinSide } from "./hash-join.ts";
import { joinKeyOf, rightNullTemplate } from "./hash-join.ts";

/**
 * Nested loop join in-memory. Mengembalikan multiset baris hasil yang sama
 * persis dengan `hashJoin` untuk masukan yang sama (urutan juga sama:
 * kiri-mayor, kanan-minor).
 */
export function nestedLoopJoin(
  leftRows: RowRecord[],
  rightRows: RowRecord[],
  on: JoinPair[],
  type: JoinType,
  metrics?: MetricsRegistry,
): JoinResult {
  const startedAt = Date.now();
  // Nested loop tidak membangun indeks; laporkan sisi estimasi build terkecil
  // agar ringkasan plan konsisten dengan hash join.
  const buildSide: JoinSide = leftRows.length < rightRows.length ? "left" : "right";
  const nullTemplate = type === "left" ? rightNullTemplate(rightRows) : undefined;

  const leftKeys = leftRows.map((row) => joinKeyOf(row, on, "left"));
  const rightKeys = rightRows.map((row) => joinKeyOf(row, on, "right"));

  const rows: RowRecord[] = [];
  let matches = 0;
  for (let i = 0; i < leftRows.length; i += 1) {
    const leftKey = leftKeys[i]!;
    const leftRow = leftRows[i]!;
    let matched = false;
    for (let j = 0; j < rightRows.length; j += 1) {
      const rightKey = rightKeys[j]!;
      if (leftKey === null || rightKey === null || leftKey !== rightKey) continue;
      rows.push({ ...leftRow, ...rightRows[j]! });
      matches += 1;
      matched = true;
    }
    if (!matched && type === "left") {
      rows.push(nullTemplate ? { ...nullTemplate, ...leftRow } : { ...leftRow });
    }
  }

  if (metrics) {
    const buildRows = buildSide === "left" ? leftRows.length : rightRows.length;
    const probeRows = buildSide === "left" ? rightRows.length : leftRows.length;
    metrics.recordJoin("nested_loop", buildRows, probeRows, matches, Date.now() - startedAt);
  }
  return { rows, buildSide, matches };
}
