// =============================================================================
// dv-middleware — Eksekutor strategi S2 (ETL / materialisasi)
// Menjalankan `scenario.etl.sql` native pada PostgreSQL `dv_etl.*` lewat wrapper
// postgres, memetakan hasil ke atribut global (`etl.outputMap`). SQL sudah
// memuat ORDER BY/LIMIT — tidak boleh diubah/ditulis ulang di sini.
// =============================================================================

import type {
  CatalogLoader, ExecContext, MetricsRegistry, WrapperRegistry,
} from "../contracts/modules.ts";
import type {
  DecomposedSource, PlanSummary, QueryMetrics, ReadScenario, RowRecord,
} from "../contracts/types.ts";
import { rowBytes } from "../util/canonical.ts";
import type { ExecResult } from "./native.ts";

export interface EtlBenchDeps {
  wrappers: WrapperRegistry;
  metrics: MetricsRegistry;
  catalog: CatalogLoader;
}

function mapRowsByOutputMap(rows: RowRecord[], outputMap: Record<string, string>): RowRecord[] {
  const entries = Object.entries(outputMap);
  if (entries.length === 0) return rows.map((row) => ({ ...row }));
  return rows.map((row) => {
    const mapped: RowRecord = {};
    for (const [nativeField, globalAttr] of entries) mapped[globalAttr] = row[nativeField];
    return mapped;
  });
}

function currentRssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

/** Eksekusi strategi `etl` (S2): satu SQL native PG yang mengembalikan hasil final. */
export async function executeEtlScenario(
  scenario: ReadScenario,
  deps: EtlBenchDeps,
  ctx: ExecContext,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const sql = scenario.etl?.sql;
  if (typeof sql !== "string" || sql.trim() === "") {
    throw new Error(`[bench:etl] skenario ${scenario.id} tidak memiliki etl.sql`);
  }
  const wrapper = deps.wrappers.postgres;
  if (!wrapper) throw new Error("[bench:etl] wrapper postgres tidak tersedia");

  const execStartedAt = Date.now();
  const result = await wrapper.executeNative({ kind: "sql", sql }, ctx);
  const execMs = Date.now() - execStartedAt;
  const rows = mapRowsByOutputMap(result.rows, scenario.etl?.outputMap ?? {});
  const stats = result.stats;
  const rowsReturned = stats?.rowsReturned ?? rows.length;
  const bytesReturned =
    stats && stats.bytesReturned > 0
      ? stats.bytesReturned
      : rows.reduce((sum, row) => sum + rowBytes(row), 0);
  const latencyMs = stats?.latencyMs ?? execMs;

  const decomposed: DecomposedSource[] = [
    {
      source: "postgres",
      entity: scenario.id,
      rowsReturned,
      bytesReturned,
      latencyMs,
      native: sql,
    },
  ];
  const executionMs = Date.now() - startedAt;
  const metrics: QueryMetrics = {
    rowsScanned: rowsReturned,
    rowsTransferred: rowsReturned,
    bytesTransferred: bytesReturned,
    sourceLatencyMs: { postgres: latencyMs },
    joinMs: 0,
    assembleMs: 0,
    totalMs: executionMs,
    rssMb: currentRssMb(),
  };
  const plan: PlanSummary = {
    strategy: "etl",
    mode: "etl",
    sources: ["postgres"],
    pushdown: { predicates: 0, projections: 0, limits: 0, sameSourceJoins: 0, redisLookups: 0 },
    join: { algorithm: "none", steps: 0 },
    decomposed,
    executionMs,
  };
  return { rows, plan, metrics };
}
