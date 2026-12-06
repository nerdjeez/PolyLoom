// =============================================================================
// dv-middleware — Registry metrik runtime (dipakai GET /v1/metrics & harness)
// Direset sebelum setiap kombinasi benchmark agar transfer/RSS atributabel.
// =============================================================================

import type {
  MetricsRegistry, MetricsSnapshot, SourceMetric,
} from "../contracts/modules.ts";
import type { SourceKind, Strategy } from "../contracts/types.ts";

const STARTED = Date.now();

function emptySources(): Record<string, SourceMetric> {
  return {
    postgres: { queries: 0, rowsReturned: 0, bytesReturned: 0, latencyMs: 0 },
    mysql: { queries: 0, rowsReturned: 0, bytesReturned: 0, latencyMs: 0 },
    mongodb: { queries: 0, rowsReturned: 0, bytesReturned: 0, latencyMs: 0 },
    redis: { queries: 0, rowsReturned: 0, bytesReturned: 0, latencyMs: 0 },
  };
}

function emptySnapshot(): MetricsSnapshot {
  return {
    requests: { query: 0, mutate: 0, errors: 0 },
    byStrategy: {},
    sources: emptySources(),
    joins: {},
    redisLookups: { count: 0, keys: 0, hits: 0, latencyMs: 0 },
    rssMb: 0,
    uptimeMs: 0,
  };
}

export class InMemoryMetrics implements MetricsRegistry {
  private state = emptySnapshot();

  recordSource(source: SourceKind, rows: number, bytes: number, latencyMs: number): void {
    const s = this.state.sources[source]!;
    s.queries += 1;
    s.rowsReturned += rows;
    s.bytesReturned += bytes;
    s.latencyMs += latencyMs;
  }

  recordJoin(
    algorithm: "hash" | "nested_loop",
    buildRows: number,
    probeRows: number,
    matches: number,
    latencyMs: number,
  ): void {
    const j = (this.state.joins[algorithm] ??= {
      count: 0, buildRows: 0, probeRows: 0, matches: 0, latencyMs: 0,
    });
    j.count += 1;
    j.buildRows += buildRows;
    j.probeRows += probeRows;
    j.matches += matches;
    j.latencyMs += latencyMs;
  }

  recordRedisLookup(keys: number, hits: number, latencyMs: number): void {
    this.state.redisLookups.count += 1;
    this.state.redisLookups.keys += keys;
    this.state.redisLookups.hits += hits;
    this.state.redisLookups.latencyMs += latencyMs;
  }

  recordRequest(kind: "query" | "mutate", strategy: Strategy, latencyMs: number, ok: boolean): void {
    if (kind === "query") this.state.requests.query += 1;
    else this.state.requests.mutate += 1;
    if (!ok) this.state.requests.errors += 1;
    const s = (this.state.byStrategy[strategy] ??= { count: 0, latencyMs: 0 });
    s.count += 1;
    s.latencyMs += latencyMs;
  }

  snapshot(): MetricsSnapshot {
    const snap = structuredClone(this.state);
    snap.rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    snap.uptimeMs = Date.now() - STARTED;
    return snap;
  }

  reset(): void {
    this.state = emptySnapshot();
  }
}

/** Helper: selisih dua snapshot (dipakai harness per kombinasi). */
export function diffSnapshot(before: MetricsSnapshot, after: MetricsSnapshot) {
  const sources: Record<string, { queries: number; rowsReturned: number; bytesReturned: number; latencyMs: number }> = {};
  for (const src of Object.keys(after.sources)) {
    const a = before.sources[src]!;
    const b = after.sources[src]!;
    sources[src] = {
      queries: b.queries - a.queries,
      rowsReturned: b.rowsReturned - a.rowsReturned,
      bytesReturned: b.bytesReturned - a.bytesReturned,
      latencyMs: b.latencyMs - a.latencyMs,
    };
  }
  return {
    requests: {
      query: after.requests.query - before.requests.query,
      mutate: after.requests.mutate - before.requests.mutate,
      errors: after.requests.errors - before.requests.errors,
    },
    sources,
    redisLookups: {
      count: after.redisLookups.count - before.redisLookups.count,
      keys: after.redisLookups.keys - before.redisLookups.keys,
      hits: after.redisLookups.hits - before.redisLookups.hits,
    },
    rssMb: after.rssMb,
  };
}
