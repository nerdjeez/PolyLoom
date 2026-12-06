// =============================================================================
// dv-middleware — Koordinator eksekusi rencana federasi (Wave 2A)
//
// Menjalankan `DecomposedPlan` (hasil `decomposeQuery`) dengan urutan WAJIB
// kontrak §4.7:
//   1. semua scan entitas paralel (`Promise.all`, `wrapper.execute`, deadline
//      dari `config.queryTimeoutMs`);
//   2. per entitas: merge beberapa scan dengan `hashJoin` pada entity key yang
//      sama (atribut global) SEBELUM bind lookup Redis, lalu jalankan
//      `bindLookup` (wrapper Redis) untuk tiap `redisLookups`;
//   3. join lintas entitas berurutan (`hashJoin` untuk proposed/no_pushdown,
//      `nestedLoopJoin` untuk nested_loop), `current` diperbarui tiap langkah
//      (semantik kiri di-spread kanan → atribut kiri dipertahankan);
//   4. `postFilters` -> `applyFilters`;
//   5. agregasi -> `groupAggregate`;
//   6. `sortRows` + `limitRows`;
//   7. ringkasan `PlanSummary` (mode "federated") + `QueryMetrics`.
//
// Metrik: wrapper sudah mencatat `recordSource`/`recordRedisLookup` dan join
// mencatat `recordJoin` lewat `hashJoin`/`nestedLoopJoin`; koordinator TIDAK
// memanggil ulang recorder tersebut agar tidak dobel. `QueryMetrics` per-respons
// dirakit murni dari `SourceStats` x scan + statistik bind lookup.
// =============================================================================

import type { AppConfig } from "../config.ts";
import type {
  CatalogLoader, ExecContext, MetricsRegistry, SourceExecution, WrapperRegistry,
} from "../contracts/modules.ts";
import { internal } from "../contracts/modules.ts";
import type {
  DecomposedSource, JoinSummary, PlanSummary, QueryMetrics, RowRecord, SourceKind,
} from "../contracts/types.ts";
import { rowBytes } from "../util/canonical.ts";
import {
  applyFilters, bindLookup, groupAggregate, hashJoin, limitRows, nestedLoopJoin, sortRows,
} from "../exec/index.ts";
import type { ExecResult } from "../exec/index.ts";
import type { DecomposedPlan, EntityPlan } from "./decomposer.ts";

/** Dipakai bila `config` pemanggil tidak menyertakan `queryTimeoutMs`. */
const DEFAULT_QUERY_TIMEOUT_MS = 60_000;
/** Epoch ms > 1e11 dianggap deadline absolut (selaras wrapper SQL/Mongo/Redis). */
const ABSOLUTE_DEADLINE_THRESHOLD = 1e11;

/** Dependensi koordinator federasi (kontrak §4.7). */
export interface FederatedDeps {
  wrappers: WrapperRegistry;
  metrics: MetricsRegistry;
  catalog: CatalogLoader;
  config: AppConfig;
}

/** Akumulator metrik per sumber (dari `SourceStats` scan). */
interface SourceAggregate {
  rowsScanned: number;
  rowsReturned: number;
  bytesReturned: number;
  latencyMs: number;
}

interface ScheduledScan {
  entity: EntityPlan;
  scan: SourceExecution;
}

function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 1000) / 1000;
}

function currentRssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

/**
 * Timeout per request dari `config.queryTimeoutMs`. `FederatedDeps.config` bisa
 * berupa subset `AppConfig` (mis. dari QueryDeps), jadi fallback ke env
 * `DV_QUERY_TIMEOUT_MS` lalu default 60 dtk.
 */
function resolveTimeoutMs(config: AppConfig): number {
  const raw = (config as { queryTimeoutMs?: unknown } | undefined)?.queryTimeoutMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  const fromEnv = Number(process.env.DV_QUERY_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_QUERY_TIMEOUT_MS;
}

/**
 * Deadline absolut (epoch ms) untuk seluruh subkueri satu request: batas dari
 * `config.queryTimeoutMs` diinterseksi dengan `ctx.deadlineMs` (bila pemanggil
 * sudah menetapkannya, baik absolut maupun durasi sisa).
 */
function resolveDeadline(ctx: ExecContext, config: AppConfig): number {
  const timeoutMs = resolveTimeoutMs(config);
  let deadline = Date.now() + timeoutMs;
  const raw = ctx.deadlineMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const absolute = raw > ABSOLUTE_DEADLINE_THRESHOLD ? raw : Date.now() + raw;
    if (absolute < deadline) deadline = absolute;
  }
  return deadline;
}

function emptyAggregate(): SourceAggregate {
  return { rowsScanned: 0, rowsReturned: 0, bytesReturned: 0, latencyMs: 0 };
}

/**
 * Eksekusi `DecomposedPlan` mode "federated" (strategi proposed / no_pushdown /
 * nested_loop). Mengembalikan baris final siap di-assemble beserta plan dan
 * metrik per respons.
 */
export async function executeFederatedPlan(
  plan: DecomposedPlan,
  deps: FederatedDeps,
  ctx: ExecContext,
): Promise<ExecResult> {
  const startedAt = performance.now();
  const execCtx: ExecContext = { ...ctx, deadlineMs: resolveDeadline(ctx, deps.config) };

  // ------------------------------------------------------------------ 1. scan
  const scheduled: ScheduledScan[] = [];
  for (const entity of plan.entities) {
    for (const scan of entity.scans) scheduled.push({ entity, scan });
  }
  if (scheduled.length === 0) {
    throw internal("Rencana federasi tidak memiliki scan entitas");
  }

  const scanResults = await Promise.all(
    scheduled.map(async ({ scan }) => {
      const wrapper = deps.wrappers[scan.source];
      if (!wrapper) throw internal(`Wrapper sumber "${scan.source}" tidak tersedia`);
      const result = await wrapper.execute(scan, execCtx);
      return { entityId: scan.entity, result };
    }),
  );

  const sourceAggregates = new Map<SourceKind, SourceAggregate>();
  const sourceOrder: SourceKind[] = [];
  const decomposed: DecomposedSource[] = [];
  const rowsByEntity = new Map<string, RowRecord[]>();
  const scansByEntity = new Map<string, RowRecord[][]>();

  let rowsScannedTotal = 0;
  let rowsTransferredTotal = 0;
  let bytesTransferredTotal = 0;

  for (const { entityId, result } of scanResults) {
    const stats = result.stats;
    const rowsReturned = stats?.rowsReturned ?? result.rows.length;
    const bytesReturned =
      stats && typeof stats.bytesReturned === "number"
        ? stats.bytesReturned
        : result.rows.reduce((sum, row) => sum + rowBytes(row), 0);
    // Wrapper SQL tidak melaporkan rowsScanned; pakai rowsReturned sebagai
    // proksi sesuai kontrak §4.7 (rowsScanned = Σ rowsReturned).
    const latencyMs = stats?.latencyMs ?? 0;

    let aggregate = sourceAggregates.get(result.source);
    if (!aggregate) {
      aggregate = emptyAggregate();
      sourceAggregates.set(result.source, aggregate);
      if (!sourceOrder.includes(result.source)) sourceOrder.push(result.source);
    }
    aggregate.rowsScanned += rowsReturned;
    aggregate.rowsReturned += rowsReturned;
    aggregate.bytesReturned += bytesReturned;
    aggregate.latencyMs += latencyMs;

    rowsScannedTotal += rowsReturned;
    rowsTransferredTotal += rowsReturned;
    bytesTransferredTotal += bytesReturned;

    decomposed.push({
      source: result.source,
      entity: entityId,
      rowsReturned,
      bytesReturned,
      latencyMs,
      native: stats?.native ?? "",
    });

    const entityScans = scansByEntity.get(entityId);
    if (entityScans) entityScans.push(result.rows);
    else scansByEntity.set(entityId, [result.rows]);
  }

  // -------------------------------------- 2. merge scan per entitas + redis
  let joinMs = 0;
  let joinSteps = 0;
  let redisKeys = 0;
  let redisHits = 0;
  let redisLatencyMs = 0;
  let hasRedisLookup = false;

  for (const entity of plan.entities) {
    const entityScans = scansByEntity.get(entity.id) ?? [];
    let rows: RowRecord[] = entityScans[0] ?? [];
    // Merge multi-scan pada entity key yang sama (atribut global kiri/kanan).
    for (let index = 1; index < entityScans.length; index += 1) {
      const on = entity.key.map((attribute) => ({ left: attribute, right: attribute }));
      const joinStartedAt = performance.now();
      const merged = hashJoin(rows, entityScans[index]!, on, "inner", deps.metrics);
      joinMs += elapsedMs(joinStartedAt);
      rows = merged.rows;
    }
    // Redis bind lookup setelah merge (kunci global sudah lengkap).
    for (const lookup of entity.redisLookups) {
      hasRedisLookup = true;
      const lookupStartedAt = performance.now();
      const bound = await bindLookup(rows, {
        wrapper: deps.wrappers.redis,
        entity: lookup.entity,
        keyField: lookup.keyField,
        attrs: lookup.attrs,
        ctx: execCtx,
      });
      const lookupMs = elapsedMs(lookupStartedAt);
      redisLatencyMs += lookupMs;
      redisKeys += bound.keys;
      redisHits += bound.hits;
      rows = bound.rows;
      decomposed.push({
        source: "redis",
        entity: lookup.entity,
        rowsReturned: bound.hits,
        bytesReturned: 0,
        latencyMs: lookupMs,
        native: JSON.stringify({ keyField: lookup.keyField, attrs: lookup.attrs, keys: bound.keys }),
      });
    }
    rowsByEntity.set(entity.id, rows);
  }

  if (hasRedisLookup && !sourceOrder.includes("redis")) sourceOrder.push("redis");
  rowsScannedTotal += redisKeys;
  rowsTransferredTotal += redisHits;
  if (hasRedisLookup) {
    let redisAggregate = sourceAggregates.get("redis");
    if (!redisAggregate) {
      redisAggregate = emptyAggregate();
      sourceAggregates.set("redis", redisAggregate);
    }
    redisAggregate.rowsScanned += redisKeys;
    redisAggregate.rowsReturned += redisHits;
    redisAggregate.latencyMs += redisLatencyMs;
  }

  // --------------------------------------------------- 3. join lintas entitas
  const firstEntity = plan.entities[0]!;
  let current: RowRecord[] = rowsByEntity.get(firstEntity.id) ?? [];
  const nestedLoop = plan.strategy === "nested_loop";
  for (const step of plan.joins) {
    const leftRows = step.left === "result" ? current : (rowsByEntity.get(step.left) ?? []);
    const rightRows = rowsByEntity.get(step.right) ?? [];
    const joinStartedAt = performance.now();
    const joined = nestedLoop
      ? nestedLoopJoin(leftRows, rightRows, step.on, step.type, deps.metrics)
      : hashJoin(leftRows, rightRows, step.on, step.type, deps.metrics);
    joinMs += elapsedMs(joinStartedAt);
    joinSteps += 1;
    current = joined.rows;
  }

  // -------------------------------------------------- 4-6. post ops mediator
  if (plan.postFilters.length > 0) {
    current = applyFilters(current, plan.postFilters, deps.catalog);
  }
  if (plan.aggregate) {
    current = groupAggregate(
      current,
      plan.aggregate.groupBy,
      plan.aggregate.aggs,
      plan.fieldTypes,
    );
  }
  current = sortRows(current, plan.orderBy, plan.fieldTypes);
  current = limitRows(current, plan.limit, plan.offset);

  // ------------------------------------------------- 7. ringkasan plan/metrik
  const totalMs = elapsedMs(startedAt);
  let algorithm: JoinSummary["algorithm"] = "none";
  if (joinSteps > 0) algorithm = nestedLoop ? "nested_loop" : "hash";
  const join: JoinSummary = joinSteps > 0
    ? { algorithm, buildSide: "smaller", steps: joinSteps }
    : { algorithm: "none", steps: 0 };

  const sourceLatencyMs: QueryMetrics["sourceLatencyMs"] = {};
  for (const [source, aggregate] of sourceAggregates) {
    sourceLatencyMs[source] = elapsedMs0(aggregate.latencyMs);
  }

  const metrics: QueryMetrics = {
    rowsScanned: rowsScannedTotal,
    rowsTransferred: rowsTransferredTotal,
    bytesTransferred: bytesTransferredTotal,
    sourceLatencyMs,
    joinMs: elapsedMs0(joinMs),
    // Assembler milik 1E menghitung checksum di luar koordinator (kontrak: 0).
    assembleMs: 0,
    totalMs,
    rssMb: currentRssMb(),
  };

  const planSummary: PlanSummary = {
    strategy: plan.strategy,
    mode: "federated",
    sources: sourceOrder,
    pushdown: plan.pushdown,
    join,
    decomposed,
    executionMs: totalMs,
  };

  return { rows: current, plan: planSummary, metrics };
}

/** Bulatkan akumulasi latency ke 3 desimal agar payload deterministik. */
function elapsedMs0(value: number): number {
  return Math.round(value * 1000) / 1000;
}
