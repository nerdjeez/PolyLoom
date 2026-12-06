// =============================================================================
// dv-middleware — Assembler respons kueri (proyeksi final + checksum)
//
// Aturan (docs/P1_CONTRACT.md §9, TAHAP_B_WAVE12_CONTRACT §4.6/§5.1):
//   - proyeksi mengikuti urutan `select`; field yang tidak ada pada baris -> null;
//   - tiap NILAI dikanonikalisasi via `canonicalizeValue(value, fieldTypes[field])`;
//   - checksum = `rowsChecksum(projectedRows, fieldTypes)` dari src/util/canonical.ts
//     (JANGAN implementasi ulang) — `fieldTypes` WAJIB urutan `scenario.expected.fields`
//     (tidak boleh disortir).
// =============================================================================

import type { ApiContext } from "../contracts/modules.ts";
import type {
  DataType, PlanSummary, QueryMetrics, QueryMeta, QueryResponse, RowRecord, Strategy,
} from "../contracts/types.ts";
import { canonicalizeValue, rowsChecksum } from "../util/canonical.ts";

export interface AssembleInput {
  rows: RowRecord[];
  /** Atribut global hasil, urut sesuai output skenario. */
  select: string[];
  /** Tipe field untuk kanonikalisasi + checksum (urutan dipertahankan). */
  fieldTypes: Record<string, DataType>;
  strategy: Strategy;
  scenario?: string;
  plan: PlanSummary;
  metrics: QueryMetrics;
  ctx: ApiContext;
}

function projectRow(
  row: RowRecord,
  select: string[],
  fieldTypes: Record<string, DataType>,
): RowRecord {
  const projected: RowRecord = {};
  for (const field of select) {
    const type = fieldTypes[field] ?? "string";
    projected[field] = canonicalizeValue(row[field], type);
  }
  return projected;
}

/**
 * Susun `QueryResponse` final: proyeksi sesuai urutan `select`, kanonikalisasi
 * tiap nilai, checksum multiset deterministik, dan `meta` lengkap.
 */
export function assembleResponse(input: AssembleInput): QueryResponse {
  const { rows, select, fieldTypes, strategy, scenario, plan, metrics, ctx } = input;
  const projectedRows = rows.map((row) => projectRow(row, select, fieldTypes));
  const checksum = rowsChecksum(projectedRows, fieldTypes);
  const meta: QueryMeta = {
    requestId: ctx.requestId,
    auditId: ctx.auditId,
    strategy,
    plan,
    metrics,
    rowCount: projectedRows.length,
    checksum,
    // spread menyalin tanpa menyortir -> urutan property fieldTypes dipertahankan
    fieldTypes: { ...fieldTypes },
    ...(scenario !== undefined ? { scenario } : {}),
  };
  return { data: projectedRows, meta };
}
