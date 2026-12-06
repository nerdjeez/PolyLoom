// =============================================================================
// dv-middleware — Eksekutor strategi S1 (native)
// Menjalankan `scenario.nativePlan.steps` apa adanya lewat wrapper
// `executeNative`, memetakan field native -> atribut global (`outputMap`), lalu
// memproses `nativePlan.merge` berurutan (join/filter/project/sort/limit/
// aggregate/redisLookup/distinct) dengan operator exec yang sama seperti
// coordinator federated. Tidak ada SQL/pipeline yang ditulis ulang di sini.
// =============================================================================

import type {
  CatalogLoader, ExecContext, MetricsRegistry, NativeStep, SourceStats, WrapperRegistry,
} from "../contracts/modules.ts";
import type {
  DecomposedSource, JoinSummary, JsonValue, PlanSummary, PushdownSummary, QueryMetrics,
  ReadScenario, RowRecord, ScenarioNativeStep, SourceKind,
} from "../contracts/types.ts";
import { rowBytes, stableStringify } from "../util/canonical.ts";
import { applyFilters, groupAggregate, limitRows, normalizeKey, sortRows } from "../exec/aggregate.ts";
import { hashJoin } from "../exec/hash-join.ts";
import { nestedLoopJoin } from "../exec/nested-loop.ts";
import { bindLookup } from "../exec/bind-lookup.ts";

/** Hasil eksekusi benchmark (native/etl). */
export interface ExecResult {
  rows: RowRecord[];
  plan: PlanSummary;
  metrics: QueryMetrics;
}

/** Dependensi eksekutor bench (subset `QueryDeps`). */
export interface BenchDeps {
  wrappers: WrapperRegistry;
  metrics: MetricsRegistry;
  catalog: CatalogLoader;
}

function zeroPushdown(): PushdownSummary {
  return { predicates: 0, projections: 0, limits: 0, sameSourceJoins: 0, redisLookups: 0 };
}

function currentRssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

/** Terapkan `outputMap` (field native -> atribut global) ke baris hasil sumber. */
export function mapRowsByOutputMap(
  rows: RowRecord[],
  outputMap?: Record<string, string>,
): RowRecord[] {
  const entries = outputMap ? Object.entries(outputMap) : [];
  if (entries.length === 0) return rows.map((row) => ({ ...row }));
  return rows.map((row) => {
    const mapped: RowRecord = {};
    for (const [nativeField, globalAttr] of entries) mapped[globalAttr] = row[nativeField];
    return mapped;
  });
}

function collectRedisKeys(step: ScenarioNativeStep, stepRows: Map<string, RowRecord[]>): JsonValue[] {
  if (!step.keysFrom) return [];
  const sourceRows = stepRows.get(step.keysFrom.step) ?? [];
  const keys: JsonValue[] = [];
  const seen = new Set<string>();
  for (const row of sourceRows) {
    const key = normalizeKey(row[step.keysFrom.field]);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

function toNativeStep(step: ScenarioNativeStep, stepRows: Map<string, RowRecord[]>): NativeStep | null {
  if (step.kind === "sql") return { kind: "sql", sql: step.sql ?? "" };
  if (step.kind === "mongo") {
    return { kind: "mongo", collection: step.collection, pipeline: step.pipeline };
  }
  const keys = collectRedisKeys(step, stepRows);
  if (keys.length === 0) return null;
  const attrs = (step.attrs ?? []).map((attr) =>
    attr.includes(".") || !step.entity ? attr : `${step.entity}.${attr}`,
  );
  return { kind: "redis", keys, attrs, entity: step.entity };
}

function nativeTextOf(step: ScenarioNativeStep): string {
  if (step.kind === "sql") return step.sql ?? "";
  if (step.kind === "mongo") {
    return JSON.stringify({ collection: step.collection, pipeline: step.pipeline ?? [] });
  }
  return `redis:${step.entity ?? ""}:${(step.attrs ?? []).join(",")}`;
}

function resolveRef(
  ref: string,
  current: RowRecord[],
  stepRows: Map<string, RowRecord[]>,
): RowRecord[] {
  if (ref === "result") return current;
  return stepRows.get(ref) ?? [];
}

function distinctRows(rows: RowRecord[]): RowRecord[] {
  const seen = new Set<string>();
  const out: RowRecord[] = [];
  for (const row of rows) {
    const key = stableStringify(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/**
 * Eksekusi strategi `native` (S1) untuk satu skenario baca.
 * Mengembalikan baris final `result` beserta PlanSummary mode "native" dan
 * QueryMetrics (rowsScanned=rowsTransferred=Σ baris sumber).
 */
export async function executeNativePlan(
  scenario: ReadScenario,
  deps: BenchDeps,
  ctx: ExecContext,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const planDef = scenario.nativePlan;
  if (!planDef) throw new Error(`[bench:native] skenario ${scenario.id} tidak memiliki nativePlan`);
  const fieldTypes = scenario.expected?.fields ?? {};

  const stepRows = new Map<string, RowRecord[]>();
  const decomposed: DecomposedSource[] = [];
  const sources: SourceKind[] = [];
  const sourceLatencyMs: Partial<Record<SourceKind, number>> = {};
  let rowsTransferred = 0;
  let bytesTransferred = 0;
  let stepsMs = 0;

  // 1. Jalankan seluruh langkah native (sekuensial, sesuai urutan skenario).
  for (const step of planDef.steps) {
    if (!sources.includes(step.source)) sources.push(step.source);
    const wrapper = deps.wrappers[step.source];
    if (!wrapper) throw new Error(`[bench:native] wrapper "${step.source}" tidak tersedia`);
    const nativeStep = toNativeStep(step, stepRows);
    let rows: RowRecord[] = [];
    let stats: SourceStats | undefined;
    if (nativeStep) {
      const stepStartedAt = Date.now();
      const result = await wrapper.executeNative(nativeStep, ctx);
      stepsMs += Date.now() - stepStartedAt;
      rows = mapRowsByOutputMap(result.rows, step.outputMap);
      stats = result.stats;
    }
    stepRows.set(step.id, rows);
    const rowsReturned = stats?.rowsReturned ?? rows.length;
    const bytesReturned =
      stats && stats.bytesReturned > 0
        ? stats.bytesReturned
        : rows.reduce((sum, row) => sum + rowBytes(row), 0);
    const latencyMs = stats?.latencyMs ?? 0;
    rowsTransferred += rowsReturned;
    bytesTransferred += bytesReturned;
    sourceLatencyMs[step.source] = (sourceLatencyMs[step.source] ?? 0) + latencyMs;
    decomposed.push({
      source: step.source,
      entity: step.entity ?? step.id,
      rowsReturned,
      bytesReturned,
      latencyMs,
      native: stats?.native ?? nativeTextOf(step),
    });
  }

  // 2. Baris awal `result`: satu langkah -> baris langkah itu; multi-langkah
  //    tanpa join awal -> kosong sampai merge membentuk `result`.
  const firstStep = planDef.steps[0];
  let resultRows: RowRecord[] =
    planDef.steps.length === 1 && firstStep ? (stepRows.get(firstStep.id) ?? []) : [];

  // 3. Proses merge secara berurutan.
  let joinMs = 0;
  let joinSteps = 0;
  let sawHash = false;
  let sawNested = false;
  let hasRedisLookup = false;

  for (const op of planDef.merge) {
    switch (op.op) {
      case "hashJoin":
      case "nestedLoopJoin": {
        const left = resolveRef(op.left, resultRows, stepRows);
        const right = resolveRef(op.right, resultRows, stepRows);
        const joinStartedAt = Date.now();
        const joined =
          op.op === "hashJoin"
            ? hashJoin(left, right, op.on, op.how ?? "inner", deps.metrics)
            : nestedLoopJoin(left, right, op.on, op.how ?? "inner", deps.metrics);
        joinMs += Date.now() - joinStartedAt;
        joinSteps += 1;
        if (op.op === "hashJoin") sawHash = true;
        else sawNested = true;
        resultRows = joined.rows;
        break;
      }
      case "filter": {
        resultRows = applyFilters(resultRows, [op.predicate], deps.catalog);
        break;
      }
      case "project": {
        const fields = op.fields;
        resultRows = resultRows.map((row) => {
          const projected: RowRecord = {};
          for (const field of fields) projected[field] = row[field];
          return projected;
        });
        break;
      }
      case "sort": {
        resultRows = sortRows(resultRows, op.by, fieldTypes);
        break;
      }
      case "limit": {
        resultRows = limitRows(resultRows, op.n);
        break;
      }
      case "aggregate": {
        resultRows = groupAggregate(resultRows, op.groupBy, op.aggs, fieldTypes);
        break;
      }
      case "redisLookup": {
        hasRedisLookup = true;
        const bound = await bindLookup(resultRows, {
          wrapper: deps.wrappers.redis,
          entity: op.entity,
          keyField: op.keysFrom.field,
          attrs: op.attrs,
          ctx,
        });
        resultRows = bound.rows;
        break;
      }
      case "distinct": {
        resultRows = distinctRows(resultRows);
        break;
      }
      default:
        throw new Error(`[bench:native] operator merge tidak dikenal pada skenario ${scenario.id}`);
    }
  }

  if (hasRedisLookup && !sources.includes("redis")) sources.push("redis");
  const lastStep = planDef.steps[planDef.steps.length - 1];
  const finalRows =
    planDef.merge.length > 0
      ? resultRows
      : lastStep
        ? (stepRows.get(lastStep.id) ?? [])
        : [];

  // 4. Ringkasan plan & metrik.
  const executionMs = Date.now() - startedAt;
  let algorithm: JoinSummary["algorithm"] = "none";
  if (sawNested) algorithm = "nested_loop";
  else if (sawHash) algorithm = "hash";
  const join: JoinSummary = { algorithm, steps: joinSteps };
  if (joinSteps > 0) join.buildSide = "smaller";
  const metrics: QueryMetrics = {
    rowsScanned: rowsTransferred,
    rowsTransferred,
    bytesTransferred,
    sourceLatencyMs,
    joinMs,
    assembleMs: Math.max(0, executionMs - stepsMs - joinMs),
    totalMs: executionMs,
    rssMb: currentRssMb(),
  };
  const plan: PlanSummary = {
    strategy: "native",
    mode: "native",
    sources,
    pushdown: zeroPushdown(),
    join,
    decomposed,
    executionMs,
  };
  return { rows: finalRows, plan, metrics };
}
